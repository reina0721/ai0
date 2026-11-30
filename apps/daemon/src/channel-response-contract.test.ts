import { expect, it } from "vitest";
import { createDefaultConsoleStudioConfig } from "@kernelbrand/storage";
import { type AgentModelAdapter, type KernelBrandExtensionManifest } from "@kernelbrand/protocol";
import { agentModelAdapterFacet, cognitionResponseContractFacet, ExtensionCoreHost } from "@kernelbrand/sdk";
import { UpstreamModelClient } from "@kernelbrand/model-providers";
import { channelInference, selectResponseContract, type DialogueSynthesisInput } from "./channel-inference.js";

const manifest = (id: string, facets: KernelBrandExtensionManifest["facets"]): KernelBrandExtensionManifest => ({
  manifest_version: "2.0.0",
  extension_id: id,
  display_name: id,
  version: "1",
  author: "third-party",
  carrier_kind: "native_code_plugin",
  facets,
  permissions: {
    read_blackboard_domains: [],
    propose_mutation_domains: [],
    max_audience_scope: "only_owner",
    network_access: false
  }
});

const dialogueInput: DialogueSynthesisInput = {
  userText: "6*7",
  stepId: "review",
  compiledBlackboardText: "",
  personaName: "",
  venueType: "private_1on1",
  audienceScope: "only_owner",
  socialMaskActive: false,
  stateValence: 0,
  computeEnergy: 1,
  throttledDowngraded: false,
  recalledMemorySnippets: [],
  routedModelId: "test"
};

it("selects an unseen response format from an SDK plugin with its model, permission ceiling and lifetime", async () => {
  const host = new ExtensionCoreHost();
  const studio = createDefaultConsoleStudioConfig();
  studio.agentStudio.responseContract = "reviews.answer";
  let wire: Parameters<AgentModelAdapter["model"]>[0] | undefined;
  host.mountPackage({
    manifest: manifest("independent.model", [agentModelAdapterFacet.id]),
    activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, {
        capabilities: { tools: true, structuredOutput: true },
        async *model(request) {
          wire = request;
          yield { kind: "delta", text: '{"answer":"42"}' };
          yield { kind: "finish" };
        }
      });
    }
  });
  host.mountPackage({
    manifest: manifest("independent.projection", [cognitionResponseContractFacet.id]),
    activate(scope) {
      scope.contributeFacet(cognitionResponseContractFacet, {
        id: "reviews.answer",
        version: "2",
        instructions: "Use the answer field.",
        schema: { type: "object", required: ["answer"] },
        parse: JSON.parse,
        toOutput: (value) => ({ surface_utterance: String((value as { answer: string }).answer) }),
        stateImpulses: () => ({ unrelated: 0.5 })
      });
    }
  });
  expect(() => selectResponseContract(host, "reviews.answer", "public_all")).toThrow("unavailable");
  const run = channelInference({
    studio,
    host,
    modelPackageId: "independent.model",
    response: selectResponseContract(host, "reviews.answer", "only_owner"),
    upstream: new UpstreamModelClient(),
    sandboxFallback: false
  });
  const result = await run(dialogueInput);
  expect(result.surface_utterance).toBe("42");
  expect(result.projectStateImpulses?.({ unrelated: 0.1 })).toEqual({});
  expect(wire?.output?.schema).toMatchObject({ required: ["answer"] });
  expect(wire?.messages.flatMap((message) => (message.role === "developer_frame" ? [message.content] : []))).toContain(
    "Use the answer field."
  );
  expect(JSON.stringify(wire?.messages)).not.toMatch(/theatrical_subtext|computeEnergy/);
  host.unmountPackage("independent.projection");
  expect(() => selectResponseContract(host, "reviews.answer", "only_owner")).toThrow("unavailable");
});

it.each([
  ['{"surface_utterance":"正文","provider_used":"fake","model_used":"fake"}', "正文"],
  ['{"surface_utterance":"正文"}', '{"surface_utterance":"正文"}'],
  ["普通文本", "普通文本"],
  ['```json\n{"surface_utterance":"正文","provider_used":"fake","model_used":"fake"}\n```',
   '```json\n{"surface_utterance":"正文","provider_used":"fake","model_used":"fake"}\n```']
])("projects standard dialogue while preserving free-form output (%s)", async (raw, expected) => {
  const host = new ExtensionCoreHost();
  host.mountPackage({
    manifest: manifest("independent.model", [agentModelAdapterFacet.id]),
    activate(scope) {
      scope.contributeFacet(agentModelAdapterFacet, {
        capabilities: { tools: true, structuredOutput: false },
        async *model() {
          yield { kind: "delta", text: raw };
          yield { kind: "finish" };
        }
      });
    }
  });
  const run = channelInference({
    studio: createDefaultConsoleStudioConfig(),
    host,
    modelPackageId: "independent.model",
    upstream: new UpstreamModelClient(),
    sandboxFallback: false
  });
  expect(await run(dialogueInput)).toMatchObject({
    surface_utterance: expected,
    provider_used: "independent.model",
    model_used: "test"
  });
});
