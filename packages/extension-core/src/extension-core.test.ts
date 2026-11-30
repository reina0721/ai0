import { describe, expect, it, vi } from "vitest";
import type { KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import { defineFacetPoint, ExtensionComposition, ExtensionCoreHost, sortFacetsByPriority, type ExtensionPackageDefinition } from "./index.js";

const point = defineFacetPoint<{ priority?: number; run(): string }>({
  owner: "agent", name: "test_hook", version: 1,
  parse(raw) {
    const facet = raw as { priority?: number; run?: unknown } | null;
    if (typeof facet?.run !== "function") throw new TypeError("Invalid hook");
    return facet as { priority?: number; run(): string };
  }
});
const other = defineFacetPoint({ owner: "console", name: "surface", version: 1, parse: String });

function manifest(id: string, facets = [point.id, other.id]): KernelBrandExtensionManifest {
  return {
    manifest_version: "2.0.0", extension_id: id, display_name: id, version: "1", author: "test",
    carrier_kind: "native_code_plugin", facets,
    permissions: {
      read_blackboard_domains: ["D1_WORKING_TURN"], propose_mutation_domains: ["D4_COMMITMENTS_TASKS"],
      max_audience_scope: "group:team", network_access: false
    }
  };
}

function definition(id: string, cleanup: () => void, priority = 0): ExtensionPackageDefinition {
  return {
    manifest: manifest(id),
    activate(scope, config) {
      scope.contributeFacet(point, { priority, run: () => String(config.text ?? id) });
      scope.contributeFacet(other, id);
      return cleanup;
    }
  };
}

describe("facet contracts and composition", () => {
  it("derives a stable facet ID and rejects invalid versions and implementations", () => {
    expect(point).toMatchObject({ id: "agent.test_hook", version: 1 });
    expect(Object.isFrozen(point)).toBe(true);
    expect(() => point.parse({ run: "invalid" })).toThrow("Invalid hook");
    expect(() => defineFacetPoint({ ...point, version: 0 })).toThrow("Invalid facet version");
  });

  it("acquires a contribution when the owner mounts and releases it when the owner disposes", async () => {
    const composition = new ExtensionComposition();
    const accept = vi.fn(() => release);
    const release = vi.fn();
    const contribution = composition.mount("contributor", scope => scope.contribute(other, "available"));
    try {
      await contribution.ready();
      expect(accept).not.toHaveBeenCalled();
      const owner = composition.mount(other.owner, scope => { scope.define(other, accept); });
      await owner.ready();
      await expect.poll(() => accept.mock.calls.length).toBe(1);
      expect(accept).toHaveBeenCalledWith("available");
      await owner.dispose();
      await expect.poll(() => release.mock.calls.length).toBe(1);
    } finally {
      await composition.dispose();
    }
  });
});

describe("ExtensionCoreHost", () => {
  it("activates multiple facets and orders middleware by priority and package ID", () => {
    const host = new ExtensionCoreHost();
    for (const [id, priority] of [["z", 0], ["a", 0], ["m", -1]] as const) {
      host.registerPackage(definition(id, vi.fn(), priority));
    }
    expect(host.listFacets(other)).toHaveLength(3);
    expect(sortFacetsByPriority(host.listFacets(point)).map(entry => host.invokeFacet(entry, facet => facet.run())))
      .toEqual(["m", "a", "z"]);
  });

  it("reloads with optimistic revisions, disposes old facets and preserves disabled configuration", () => {
    const host = new ExtensionCoreHost();
    const cleanup = vi.fn();
    host.mountPackage(definition("first", cleanup));
    const [previous] = host.listFacets(point);
    expect(host.hotReloadPackage("first", { text: "changed" }, 0)).toBe(1);
    expect(host.configurePackage.bind(host, "first", {}, 0)).toThrow(/revision conflict/i);
    expect(() => host.hotReloadPackage("first", {}, 0)).toThrow(/revision conflict/i);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(host.invokeFacet(previous!, facet => facet.run())).toBeUndefined();
    host.setPackageEnabled("first", false);
    expect(host.configurePackage("first", { text: "disabled configuration" }, 1)).toBe(2);
    expect(host.listFacets(point)).toHaveLength(0);
    expect(host.listFacets(other)).toHaveLength(0);
    host.setPackageEnabled("first", true);
    expect(host.invokeFacet(host.listFacets(point)[0]!, facet => facet.run())).toBe("disabled configuration");
    expect(host.listFacets(other)).toHaveLength(1);
    expect(host.unmountPackage("first")).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(host.getPackage("first")).toBeUndefined();
    expect(host.listFacets(point)).toHaveLength(0);
    expect(host.listFacets(other)).toHaveLength(0);
  });

  it("cleans partial activation and isolates synchronous and asynchronous hook faults", async () => {
    const host = new ExtensionCoreHost();
    const cleanup = vi.fn();
    host.mountPackage(definition("sibling", vi.fn()));
    const failed = host.mountPackage({
      manifest: manifest("partial", [point.id]),
      activate(scope) {
        scope.onDispose(cleanup);
        scope.contributeFacet(point, { run: () => "partial" });
        scope.contributeFacet(other, "undeclared");
      }
    });
    expect(failed).toMatchObject({ status: "faulted_isolated", lastError: /contribution denied/i });
    expect(cleanup).toHaveBeenCalledOnce();
    for (const method of ["invokeFacet", "invokeFacetAsync"] as const) {
      host.mountPackage(definition(method, cleanup));
      const entry = host.listFacets(point).find(item => item.packageId === method)!;
      expect(await host[method](entry, () => { throw new Error("hook failed"); })).toBeUndefined();
      expect(host.getPackage(method)).toMatchObject({ status: "faulted_isolated", lastError: "hook failed" });
    }
    expect(host.listFacets(other).map(entry => entry.packageId)).toEqual(["sibling"]);
    expect(cleanup).toHaveBeenCalledTimes(3);
  });

  it("discards in-flight results and failures after a reload", async () => {
    const host = new ExtensionCoreHost();
    host.mountPackage(definition("first", vi.fn()));
    const [entry] = host.listFacets(point);
    let reject!: (reason: unknown) => void;
    let resolve!: (value: string) => void;
    const failed = host.invokeFacetAsync(entry!, () => new Promise<never>((_, fail) => { reject = fail; }));
    const succeeded = host.invokeFacetAsync(entry!, () => new Promise<string>(done => { resolve = done; }));
    host.configurePackage("first", {}, 0);
    reject(new Error("old generation"));
    resolve("old result");
    expect(await failed).toBeUndefined();
    expect(await succeeded).toBeUndefined();
    expect(host.getPackage("first")?.status).toBe("active");
  });

  it("enforces declared permissions and revokes them at disable", () => {
    const host = new ExtensionCoreHost();
    host.mountPackage(definition("first", vi.fn()));
    expect(host.allowsReadDomain("first", "D1_WORKING_TURN")).toBe(true);
    expect(host.allowsReadDomain("first", "D2_CONTINUOUS_STATES")).toBe(false);
    expect(host.allowsProposeDomain("first", "D4_COMMITMENTS_TASKS")).toBe(true);
    expect(host.allowsProposeDomain("first", "D1_WORKING_TURN")).toBe(false);
    expect(host.allowsAudienceScope("first", "only_owner")).toBe(true);
    expect(host.allowsAudienceScope("first", "group:team")).toBe(true);
    expect(host.allowsAudienceScope("first", "group:other")).toBe(false);
    expect(host.allowsAudienceScope("first", "public_all")).toBe(false);
    expect(host.allowsNetworkAccess("first")).toBe(false);
    host.setPackageEnabled("first", false);
    expect(host.allowsReadDomain("first", "D1_WORKING_TURN")).toBe(false);
  });

  it("supports AIRI 5-state readiness, persistent contract archive ledger, semantic bridges, and Kits", async () => {
    const ledgerMap = new Map<string, import("./index.js").ArchivedDynamicContractRecord>();
    const ledger: import("./index.js").ContractArchiveLedgerPort = {
      saveContracts: records => {
        for (const record of records) ledgerMap.set(record.id, structuredClone(record));
      },
      getArchivedContract: (id) => ledgerMap.get(id),
      listArchivedContracts: (kind) =>
        [...ledgerMap.values()].filter((item) => !kind || item.kind === kind)
    };
    const host = new ExtensionCoreHost({ contractArchiveLedger: ledger });

    const reqManifest: KernelBrandExtensionManifest = {
      ...manifest("needs.key", [other.id]),
      console_contributions: {
        config_fields: [{ key: "api_token", label: "API Token", type: "secret", required: true }]
      }
    };
    const announced = host.announcePackage(reqManifest);
    expect(announced.status).toBe("config_needed");
    expect(announced.missingConfigKeys).toEqual(["api_token"]);

    const stillNeeded = host.mountPackage(
      {
        manifest: reqManifest,
        activate(scope) {
          scope.contributeFacet(other, "ready");
        }
      },
      {}
    );
    expect(stillNeeded.status).toBe("config_needed");
    expect(host.listFacets(other)).toHaveLength(0);

    host.configurePackage("needs.key", { api_token: "sk-live-123" }, stillNeeded.rev);
    expect(host.getPackage("needs.key")?.status).toBe("active");
    expect(host.listFacets(other)).toHaveLength(1);

    // Spawn emergent contracts + bridge + Kit
    host.mountPackage({
      manifest: {
        ...manifest("vision.producer", []),
        contracts: {
          defines: [{ kind: "perception_event", namespace: "vision", name: "frown", version: 1 }]
        }
      },
      activate(scope) {
        scope.registerDynamicContract({
          kind: "perception_event",
          namespace: "vision",
          name: "frown",
          version: 1,
          jsonSchema: {
            type: "object",
            required: ["furrowDepth"],
            properties: { furrowDepth: { type: "number", minimum: 0, maximum: 1 } }
          },
          parse: (raw) => {
            const obj = raw as { furrowDepth?: unknown };
            if (typeof obj?.furrowDepth !== "number") throw new Error("bad furrowDepth");
            return { furrowDepth: obj.furrowDepth };
          }
        });
        scope.provideKit({
          contract: {
            kitId: "vision:detect_cue",
            version: 1,
            kind: "service",
            inputJsonSchema: { type: "object", required: ["frameId"], properties: { frameId: { type: "string" } } },
            outputJsonSchema: { type: "object", required: ["furrowDepth"], properties: { furrowDepth: { type: "number" } } }
          },
          invoke: async (inp: { frameId: string }) => ({ furrowDepth: inp.frameId === "f1" ? 0.8 : 0.1 })
        });
      }
    });

    host.mountPackage({
      manifest: {
        ...manifest("affect.bridge", []),
        contracts: {
          defines: [{ kind: "perception_event", namespace: "affect", name: "facial_tension", version: 1 }]
        }
      },
      activate(scope) {
        scope.registerDynamicContract({
          kind: "perception_event",
          namespace: "affect",
          name: "facial_tension",
          version: 1,
          jsonSchema: {
            type: "object",
            required: ["tensionScore"],
            properties: { tensionScore: { type: "number" } }
          },
          parse: (raw) => raw as { tensionScore: number }
        });
        scope.registerDynamicContractBridge({
          from: { kind: "perception_event", namespace: "vision", name: "frown", version: 1 },
          to: { kind: "perception_event", namespace: "affect", name: "facial_tension", version: 1 },
          bridge: (src: { furrowDepth: number }) => ({ tensionScore: Math.round(src.furrowDepth * 100) })
        });
      }
    });

    const kitOut = await host.invokeKit<{ frameId: string }, { furrowDepth: number }>("vision:detect_cue", 1, {
      frameId: "f1"
    });
    expect(kitOut).toEqual({ furrowDepth: 0.8 });

    const scopedDeny = host.createScopedView({ deniedPackages: ["vision.producer"] });
    await expect(scopedDeny.invokeKit("vision:detect_cue", 1, { frameId: "f1" })).rejects.toThrow(/unavailable/i);

    const bridged = host.bridgeDynamicContractPayload<{ tensionScore: number }>(
      { kind: "perception_event", namespace: "vision", name: "frown", version: 1 },
      { kind: "perception_event", namespace: "affect", name: "facial_tension", version: 1 },
      { furrowDepth: 0.75 }
    );
    expect(bridged).toEqual({ tensionScore: 75 });

    // Unmount producer -> contract transitions to dormant_archived, historical replay still validates!
    host.unmountPackage("vision.producer");
    expect(host.listDynamicContracts("perception_event").map((c) => c.id)).toEqual([
      "perception_event:affect.facial_tension@1"
    ]);
    const withArchived = host.listDynamicContracts("perception_event", { includeArchived: true });
    expect(withArchived.find((c) => c.name === "frown")?.lifecycleStatus).toBe("dormant_archived");
    expect(
      host.validateDynamicContractPayload(
        "perception_event",
        "vision",
        "frown",
        1,
        { furrowDepth: 0.5 },
        { allowArchived: true }
      )
    ).toEqual({ furrowDepth: 0.5 });
    expect(() =>
      host.validateDynamicContractPayload(
        "perception_event",
        "vision",
        "frown",
        1,
        { furrowDepth: "not-a-number" },
        { allowArchived: true }
      )
    ).toThrow(/archived dynamic contract/i);
  });
});
