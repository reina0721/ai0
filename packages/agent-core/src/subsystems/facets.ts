import { defineFacetPoint } from "@kernelbrand/extension-core";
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
  agentTranscriptionAdapterContract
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

export type {
  AgentContextCompactor,
  AgentEmbeddingAdapter,
  AgentExecutionGuard,
  AgentExecutionGuardDecision,
  AgentImageGenerationAdapter,
  AgentModelAdapter,
  AgentSkillManual,
  AgentSpeechAdapter,
  AgentSubagentProfile,
  AgentToolProvider,
  AgentTranscriptionAdapter
} from "@kernelbrand/protocol";
