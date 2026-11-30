import { describe, expect, it } from "vitest";

describe("architecture boundaries", () => {
  it("accepts the repository topology and dependency boundaries", async () => {
    const verifier = new URL("../../../scripts/verify-architecture-boundaries.mjs", import.meta.url);
    const { verifyArchitectureBoundaries } = await import(/* @vite-ignore */ verifier.href);
    expect(await verifyArchitectureBoundaries()).toEqual([]);
  }, 30_000);

  it("checks imports reachable from the browser metadata entry", async () => {
    const module = new URL("../../../scripts/architecture/model-providers-boundaries.mjs", import.meta.url);
    const { checkModelMetadataGraph } = await import(/* @vite-ignore */ module.href);
    const manifest = {
      dependencies: { zod: "3.24.4", "@ai-sdk/anthropic": "4.0.107" },
      exports: {
        "./metadata": {
          development: "./src/metadata/index.ts",
          types: "./dist/metadata/index.d.ts",
          default: "./dist/metadata/index.js"
        }
      }
    };
    const sources: Record<string, string> = {
      "index.ts": 'export * from "./helpers.js";',
      "helpers.ts": 'import { z } from "zod"; export const ReasoningEffortSchema = z.enum(["low"]);'
    };
    const check = () => checkModelMetadataGraph(
      "packages/model-providers",
      manifest,
      async (file: string) => sources[file.split(/[\\/]/u).at(-1)!]!
    );
    expect(await check()).toEqual([]);

    sources["helpers.ts"] = [
      'export * from "./nested.js";',
      'export type { ProviderAdapterType } from "@kernelbrand/protocol";',
      'export type { Config } from "@ai-sdk/anthropic";',
      'export * from "../upstream-model-client.js";',
      'export * from "undeclared-metadata-helper";'
    ].join("\n");
    sources["nested.ts"] = 'export { createHash } from "node:crypto";';
    expect(await check()).toEqual(expect.arrayContaining([
      expect.stringContaining('src/metadata/helpers.ts uses dependency "@kernelbrand/protocol"'),
      expect.stringContaining('src/metadata/helpers.ts uses dependency "@ai-sdk/anthropic"'),
      expect.stringContaining('src/metadata/helpers.ts uses dependency "../upstream-model-client.js"'),
      expect.stringContaining('src/metadata/helpers.ts uses dependency "undeclared-metadata-helper"'),
      expect.stringContaining('src/metadata/nested.ts uses dependency "node:crypto"')
    ]));

    manifest.exports["./metadata"].default = "./dist/index.js";
    expect(await check()).toEqual([expect.stringContaining("package.json must expose ./metadata")]);
  });

  it("rejects model package dependencies and API that would require the kernelbrand workspace", async () => {
    const packageBoundary = new URL("../../../scripts/architecture/model-providers-boundaries.mjs", import.meta.url);
    const { modelProvidersImportViolation, modelProvidersManifestViolations } = await import(/* @vite-ignore */ packageBoundary.href);
    const ownership = new URL("../../../scripts/architecture/ownership.mjs", import.meta.url);
    const { findOwnershipViolations } = await import(/* @vite-ignore */ ownership.href);
    const manifest = { dependencies: { ai: "7.0.179" } };
    const directory = "packages/model-providers";
    const file = directory + "/src/client.ts";
    expect(modelProvidersManifestViolations(manifest)).toEqual([]);
    expect(modelProvidersManifestViolations({
      ...manifest,
      devDependencies: { "@kernelbrand/protocol": "0.1.0", "hidden-local-dependency": "file:../other" }
    })).toHaveLength(2);
    expect(modelProvidersImportViolation(directory, file, "ai", manifest, true)).toBeUndefined();
    expect(modelProvidersImportViolation(directory, file, "node:crypto", manifest, true)).toBeUndefined();
    expect(modelProvidersImportViolation(directory, file, "../metadata/index.js", manifest, true)).toBeUndefined();
    expect(modelProvidersImportViolation(directory, file, "@kernelbrand/protocol", manifest, true)).toContain("workspace package");
    expect(modelProvidersImportViolation(directory, file, "../../protocol/src/index.js", manifest, true)).toContain("outside");
    expect(modelProvidersImportViolation(directory, file, "undeclared-sdk", manifest, true)).toContain("published dependency");
    expect(findOwnershipViolations(file, "export interface Client { asModelAdapter(): AgentModelAdapter }")).toEqual([
      "includes an kernelbrand Agent transport type or adapter in model-providers"
    ]);
  });
});
