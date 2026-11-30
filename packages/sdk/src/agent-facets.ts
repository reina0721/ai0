import { defineFacetPoint, defineServiceContract } from "@kernelbrand/extension-core";
import {
  agentContextCompactorContract,
  agentContextContributorContract,
  agentEmbeddingAdapterContract,
  agentExecutionGuardContract,
  agentImageGenerationAdapterContract,
  agentModelAdapterContract,
  agentSkillManualContract,
  agentSpeechAdapterContract,
  agentSubagentProfileContract,
  agentToolProviderContract,
  agentTranscriptionAdapterContract,
  TaskExecutorInputSchema,
  TaskExecutorReceiptSchema,
  type ExtensionServiceRef
} from "@kernelbrand/protocol";

export const agentModelAdapterFacet = defineFacetPoint(agentModelAdapterContract);
export const agentEmbeddingAdapterFacet = defineFacetPoint(agentEmbeddingAdapterContract);
export const agentTranscriptionAdapterFacet = defineFacetPoint(agentTranscriptionAdapterContract);
export const agentSpeechAdapterFacet = defineFacetPoint(agentSpeechAdapterContract);
export const agentImageGenerationAdapterFacet = defineFacetPoint(agentImageGenerationAdapterContract);
export const agentContextContributorFacet = defineFacetPoint(agentContextContributorContract);
export const agentContextCompactorFacet = defineFacetPoint(agentContextCompactorContract);
export const agentToolProviderFacet = defineFacetPoint(agentToolProviderContract);
export const agentSkillManualFacet = defineFacetPoint(agentSkillManualContract);
export const agentExecutionGuardFacet = defineFacetPoint(agentExecutionGuardContract);
export const agentSubagentProfileFacet = defineFacetPoint(agentSubagentProfileContract);

/** Publish this service under the extension's own namespace and select its provider in the sub-agent profile. */
export function taskExecutorContract(ref: ExtensionServiceRef) {
  return defineServiceContract({
    ...ref,
    access: "explicit",
    parseInput: (input) => TaskExecutorInputSchema.parse(input),
    parseOutput: (result) => TaskExecutorReceiptSchema.parse(result)
  });
}

export type {
  AgentToolProvider as SdkAgentToolProvider,
  AgentSkillManual as SdkAgentSkillManual,
  AgentContextCompactor,
  AgentContextContributor,
  AgentEmbeddingAdapter,
  AgentExecutionGuard,
  AgentExecutionGuardDecision,
  AgentImageGenerationAdapter,
  AgentModelAdapter,
  AgentOutputProfile,
  AgentSpeechAdapter,
  AgentSubagentProfile,
  AgentToolDefinition,
  AgentTranscriptionAdapter,
  PreparedAgentRequest
} from "@kernelbrand/protocol";
