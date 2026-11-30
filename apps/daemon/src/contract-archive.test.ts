import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { VirtualClock } from "@kernelbrand/cognition-core";
import { defineDynamicContract, DynamicContractConflictError, ExtensionCoreHost, type ExtensionPackageDefinition } from "@kernelbrand/extension-core";
import type { KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import { CoordinatorStorageMutator } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { createContractArchiveLedger } from "./runtime-storage-ports.js";

const contract = defineDynamicContract({
  kind: "perception_event",
  namespace: "fixture.observation",
  name: "gesture",
  version: 1,
  jsonSchema: { type: "object", properties: { magnitude: { type: "number" } } },
  parse: raw => raw
});

const manifest: KernelBrandExtensionManifest = {
  manifest_version: "2.0.0",
  extension_id: "fixture.archived",
  display_name: "Gesture declaration",
  author: "fixture",
  version: "1",
  carrier_kind: "native_code_plugin",
  facets: [],
  contracts: { defines: [{ kind: contract.kind, namespace: contract.namespace, name: contract.name, version: 1 }] },
  permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
};

const originalPackage: ExtensionPackageDefinition = {
  manifest,
  activate(scope) {
    scope.registerDynamicContract(contract);
  }
};

it("upgrades a legacy archive and preserves canonical contract identity across SQLite restarts", () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-contract-archive-"));
  const path = join(root, "archive.sqlite");
  try {
    const legacyDb = new DatabaseSync(path);
    legacyDb.exec(`
      CREATE TABLE dynamic_contract_ledger (
        contract_key TEXT PRIMARY KEY, plane TEXT NOT NULL, contract_id TEXT NOT NULL,
        version INTEGER NOT NULL, origin_package_id TEXT NOT NULL, description TEXT,
        json_schema TEXT NOT NULL, archived_at_ms INTEGER NOT NULL
      )
    `);
    legacyDb.prepare("INSERT INTO dynamic_contract_ledger VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(contract.id, contract.kind, `${contract.namespace}.${contract.name}`, contract.version, manifest.extension_id,
        null, JSON.stringify({ properties: { magnitude: { type: "number" } }, type: "object" }), 100);
    legacyDb.close();

    const clock = new VirtualClock({ targetInstance: "sandbox:test", initialVirtualTsMs: 100 });
    function open() {
      const storage = new CoordinatorStorageMutator(path);
      const ledger = createContractArchiveLedger(() => storage, clock);
      return { storage, ledger, host: new ExtensionCoreHost({ contractArchiveLedger: ledger }) };
    }
    {
      const { storage, ledger, host } = open();
      using db = storage;
      expect(ledger.getArchivedContract(contract.id)).toMatchObject({ tier: null, schemaFingerprint: contract.schemaFingerprint });
      expect(db.getArchivedDynamicContractRecord(contract.id)).toMatchObject({ tier: null, schema_fingerprint: contract.schemaFingerprint });
      expect(host.listDynamicContracts()).toEqual([]);
      expect(host.listDynamicContracts(undefined, { includeArchived: true })).toMatchObject([{
        id: contract.id, tier: "emergent_custom", lifecycleStatus: "dormant_archived", holders: []
      }]);
      expect(host.mountPackage(originalPackage).status).toBe("active");
      expect(db.getArchivedDynamicContractRecord(contract.id)).toMatchObject({
        tier: "shared_community", schema_fingerprint: contract.schemaFingerprint
      });
    }
    {
      const { storage, host } = open();
      using db = storage;
      const before = db.getArchivedDynamicContractRecord(contract.id);
      expect(host.listDynamicContracts(undefined, { includeArchived: true })).toMatchObject([{
        id: contract.id, tier: "shared_community", lifecycleStatus: "dormant_archived", holders: []
      }]);
      expect(() => host.validateDynamicContractPayload(contract.kind, contract.namespace, contract.name, 1, {})).toThrow("unavailable");
      const conflict = { ...contract, jsonSchema: { type: "object", required: ["other"] } };
      expect(() => host.registerExternalDynamicContract("peer.fixture", conflict)).toThrow(DynamicContractConflictError);
      expect(host.mountPackage({
        manifest: { ...manifest, extension_id: "fixture.conflict" },
        activate: scope => { scope.registerDynamicContract(conflict); }
      }).status).toBe("faulted_isolated");
      expect(db.getArchivedDynamicContractRecord(contract.id)).toEqual(before);
      expect(host.mountPackage(originalPackage).status).toBe("active");
      expect(host.listDynamicContracts()).toMatchObject([{ id: contract.id, tier: "shared_community" }]);

      db.sqlite.exec(`
        CREATE TRIGGER simulate_archive_failure BEFORE INSERT ON dynamic_contract_ledger
        WHEN NEW.contract_id = 'fixture.observation.blocked'
        BEGIN SELECT RAISE(ABORT, 'archive write failed'); END
      `);
      const failed = host.mountPackage({
        manifest: { ...manifest, extension_id: "fixture.archive-failure" },
        activate(scope) {
          scope.registerDynamicContract({ ...contract, name: "other" });
          scope.registerDynamicContract({ ...contract, name: "blocked" });
        }
      });
      expect(failed.status).toBe("faulted_isolated");
      expect(failed.lastError).toContain("archive write failed");
      expect(db.listArchivedDynamicContractRecords()).toEqual([before]);
      expect(host.listDynamicContracts()).toMatchObject([{ id: contract.id }]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
