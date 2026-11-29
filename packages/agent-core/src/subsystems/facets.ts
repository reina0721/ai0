import { defineFacetPoint } from "@ai0/extension-core";
import {
  agentContextCompactorContract,
  agentContextContributorContract,
  agentEmbeddingAdapterContract,
  agentExecutionGuardContract,
  agentImageGenerationAdapterContract,
  agentModelAdapterContract,
  agentSandboxDriverContract,
  agentSkillManualContract,
  agentSpeechAdapterContract,
  agentToolProviderContract,
  agentTranscriptionAdapterContract
} from "@ai0/protocol";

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
export const agentSandboxDriverFacet = defineFacetPoint(agentSandboxDriverContract);

export type {
  AgentContextCompactor,
  AgentEmbeddingAdapter,
  AgentExecutionGuard,
  AgentExecutionGuardDecision,
  AgentImageGenerationAdapter,
  AgentModelAdapter,
  AgentSandboxDriver,
  AgentSkillManual,
  AgentSpeechAdapter,
  AgentToolProvider,
  AgentTranscriptionAdapter
} from "@ai0/protocol";
