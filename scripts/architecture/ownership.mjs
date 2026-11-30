import ts from "typescript";

const retiredProviderNames = new Set(["deriveLegacyProvidersProjection", "ProviderInstance", "ProviderInstanceSchema", "migrateHostInfrastructureToV2"]);
const modelProvidersSymbols = new Set([
  "UpstreamModelClient", "LlmProviderConfig", "fetchUpstreamProviderModels",
  "probeUpstreamModelInstance", "registeredModelTransport", "ModelRequestJournal",
  "ModelTraceLease", "tracePreparedRequest", "traceStructuredRequest", "ModelContextLimitError",
  "getEffectiveModelContextWindow", "planContextWindow", "inferModelCapabilities",
  "ProviderNotConfiguredError", "UpstreamInferenceError"
]);
const productModelSymbols = new Set([
  "AgentContentPart", "AgentMessageContent", "AgentRequestMessage", "AgentToolAdvertisement",
  "AgentToolCall", "AgentModelAdapter", "AgentModelEvent", "AgentEmbeddingAdapter",
  "AgentTranscriptionAdapter", "AgentSpeechAdapter", "AgentImageGenerationAdapter",
  "AgentStepManifest", "PreparedAgentRequest", "ChannelTokenUsage", "ProviderSource", "ModelInstance",
  "asModelAdapter"
]);

export function findOwnershipViolations(file, source) {
  if (!file.includes("/src/")) return [];
  const plugin = file.startsWith("plugins/agent-tools/");
  const daemon = file.startsWith("apps/daemon/");
  const agentCore = file.startsWith("packages/agent-core/");
  const modelProviders = file.startsWith("packages/model-providers/");
  const hostConfig = file === "packages/protocol/src/control-plane/orthogonal-config.ts" ||
    file.startsWith("packages/storage/src/subsystems/snapshot-git/host-");
  const messages = new Set();
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isIdentifier(node) && retiredProviderNames.has(node.text)) {
      messages.add("reintroduces the retired provider projection");
    }
    if (agentCore && ts.isIdentifier(node) && modelProvidersSymbols.has(node.text)) {
      messages.add("returns model transport API ownership to agent-core");
    }
    if (modelProviders && ts.isIdentifier(node) && productModelSymbols.has(node.text)) {
      messages.add("includes an kernelbrand Agent transport type or adapter in model-providers");
    }
    if (hostConfig && node.name?.text === "providers" &&
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isPropertySignature(node) || ts.isPropertyAccessExpression(node))) {
      messages.add("reintroduces the retired provider projection");
    }
    if (daemon && ts.isStringLiteralLike(node) && /^companion\./u.test(node.text)) {
      messages.add("reads a companion state key from the daemon");
    }
    if (plugin && (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name?.getText(tree) === "zodValueSchema") {
      messages.add("defines a local copy of the SDK schema adapter");
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...messages];
}
