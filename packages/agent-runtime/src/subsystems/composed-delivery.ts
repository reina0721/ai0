import { resolveTurnActiveTaint, type AgentRunResult } from "@kernelbrand/agent-core";
import type { AuthoritativeStateCoordinator, SessionGraphEngine } from "@kernelbrand/cognition-core";
import type { ExpressionCore, RealizerVocabularyNegotiator, StreamingExpressionSessionResult } from "@kernelbrand/expression-core";
import type { ExtensionHostView } from "@kernelbrand/extension-core";
import type { PerceptionCore } from "@kernelbrand/perception-core";
import { sameAgentToolScope, TaintLevelSchema, type AgentToolScope, type TaintLevel } from "@kernelbrand/protocol";
import type { AdmittedAgentObservation, AgentDeliveryOutcome } from "./composed-agent.js";
import { DEFAULT_SESSION_ID } from "./composed-turn.js";

export class ComposedDelivery {
  constructor(private readonly options: {
    expression: ExpressionCore;
    perception: PerceptionCore;
    negotiator: RealizerVocabularyNegotiator;
    coordinator: AuthoritativeStateCoordinator;
    sessionGraph: SessionGraphEngine;
    executionHost: ExtensionHostView;
    replayScope(observation: AdmittedAgentObservation): AgentToolScope | undefined;
    bypass: boolean;
  }) {}

  createStreamingSession(obs: AdmittedAgentObservation, enabled: boolean) {
    const useLiveStreaming =
      enabled && !this.options.bypass && this.options.negotiator.hasChannel(obs.channelId);
    return useLiveStreaming
      ? this.options.expression.createStreamingSession({
          intentId: `intent_${obs.eventId}`,
          correlationEventId: obs.eventId,
          audienceScope: obs.audienceScope,
          preferredChannelId: obs.channelId,
          onChunkDispatched: (dispatch) => {
            if (dispatch.status === "dispatched" && dispatch.envelope.fallback_text) {
              this.options.perception.recordOutboundUtteranceForEchoGuard(dispatch.envelope.fallback_text);
            }
          }
        })
      : undefined;
  }

  finishStreaming(
    eventId: string,
    session: ReturnType<ExpressionCore["createStreamingSession"]>
  ): void {
    this.lastStreamingByEvent.set(eventId, session.finish());
  }

  private readonly lastStreamingByEvent = new Map<string, StreamingExpressionSessionResult>();

  recordTurnInSessionGraph(
    sessionId: string,
    obs: AdmittedAgentObservation,
    result: AgentRunResult,
    assistantText: string,
    initialTaint = obs.taintLevel
  ): void {
    const session = this.options.sessionGraph.ensureSession(sessionId, {
      channelId: obs.channelId,
      audienceScope: obs.audienceScope
    });
    const lastManifest = result.steps.at(-1);
    const watermark = result.replayTaint && TaintLevelSchema.options.indexOf(result.replayTaint) >
      TaintLevelSchema.options.indexOf(initialTaint) ? result.replayTaint : initialTaint;
    const activeTaint = resolveTurnActiveTaint({ host: this.options.executionHost, initialTaint: watermark }, result.rounds);
    const scope = this.options.replayScope(obs);
    const summarized = result.historyCompaction;
    const shadowedCheckpointIds = scope && summarized && session.headCheckpointId
      ? this.options.sessionGraph.getCheckpointLineage(sessionId, undefined, 80)
          .filter(node => node.replay && sameAgentToolScope(node.replay.scope, { ...scope, sessionId: node.sessionId }) &&
            summarized.coveredSourceEventIds.includes(node.replay.sourceEventId))
          .map(node => node.checkpointId)
      : [];
    const compaction = summarized && session.headCheckpointId && shadowedCheckpointIds.length > 0 &&
      shadowedCheckpointIds.length === summarized.coveredSourceEventIds.length
      ? { anchorCheckpointId: session.headCheckpointId, shadowedCheckpointIds, summary: summarized.summary }
      : undefined;
    const replayRounds = result.replayRounds?.map((round, index, all) =>
      index === all.length - 1 && !round.receipts.length ? { ...round, text: assistantText } : round
    ) ?? (assistantText ? [{ text: assistantText, receipts: [] }] : []);
    this.options.sessionGraph.appendTurnCheckpoint({
      sessionId,
      stateRev: this.options.coordinator.getSnapshot().state_rev,
      userText: obs.text,
      assistantText,
      rounds: result.rounds,
      ...(scope ? {
        replay: {
          version: 1 as const,
          ...(lastManifest && { executionRunId: lastManifest.stepId.slice(0,lastManifest.stepId.lastIndexOf("/")) }),
          sourceEventId: obs.eventId,
          scope,
          ...(compaction ? { compaction } : {}),
          turn: {
            sourceEventId: obs.eventId,
            ...(obs.text ? { user: obs.text } : {}),
            userRole: obs.replayUserRole ?? (obs.principalTrust === "owner_verified" ? "user" : "untrusted_observation"),
            rounds: replayRounds,
            taint: activeTaint
          }
        }
      } : {}),
      ...(lastManifest?.contextProvenance
        ? {
            contextProvenance: {
              memoryIds: lastManifest.contextProvenance.memoryIds,
              sourceEventIds: lastManifest.contextProvenance.eventIds,
              dynamicContractIds: obs.dynamicContractId ? [obs.dynamicContractId] : []
            }
          }
        : {}),
      taintWatermark: activeTaint
    });
  }

  observeFeedbackAndExpress(
    result: AgentRunResult,
    obs: AdmittedAgentObservation,
    initialTaint?: TaintLevel
  ): AgentDeliveryOutcome {
    const sessionId = obs.sessionId ?? DEFAULT_SESSION_ID;
    const streamed = this.lastStreamingByEvent.get(obs.eventId);
    this.lastStreamingByEvent.delete(obs.eventId);

    const rawText =
      typeof result.output === "string"
        ? result.output
        : result.output !== undefined
          ? JSON.stringify(result.output)
          : (result.rounds.at(-1)?.text ?? "");

    if (streamed) {
      const finalText = streamed.cleanUtterance || rawText;
      if (result.stopReason !== "suspended_for_approval") {
        this.recordTurnInSessionGraph(sessionId, obs, result, finalText, initialTaint);
      }
      const lastDispatch =
        streamed.dispatches.at(-1) ??
        this.options.expression.negotiateAndRecord(
          {
            intentId: `intent_${obs.eventId}`,
            correlationEventId: obs.eventId,
            intent: "communicate",
            utterance: finalText,
            deliveryConstraints: { audienceScope: obs.audienceScope }
          },
          obs.channelId
        );
      return {
        mode: "realizer_negotiated",
        text: finalText,
        output: result.output ?? finalText,
        dispatch: lastDispatch,
        streamingDispatches: streamed.dispatches,
        strippedMarkers: streamed.strippedMarkers
      };
    }

    if (this.options.bypass || !this.options.negotiator.hasChannel(obs.channelId)) {
      if (result.stopReason !== "suspended_for_approval") {
        this.recordTurnInSessionGraph(sessionId, obs, result, rawText, initialTaint);
      }
      return {
        mode: "headless_passthrough",
        text: rawText,
        output: result.output ?? rawText
      };
    }

    const dispatch = this.options.expression.negotiateAndRecord(
      {
        intentId: `intent_${obs.eventId}`,
        correlationEventId: obs.eventId,
        intent: "communicate",
        utterance: rawText,
        deliveryConstraints: { audienceScope: obs.audienceScope }
      },
      obs.channelId
    );
    if (dispatch.status === "dispatched" && dispatch.envelope.fallback_text) {
      this.options.perception.recordOutboundUtteranceForEchoGuard(dispatch.envelope.fallback_text);
    }
    if (result.stopReason !== "suspended_for_approval") {
      this.recordTurnInSessionGraph(sessionId, obs, result, rawText, initialTaint);
    }
    return {
      mode: "realizer_negotiated",
      text: rawText,
      output: result.output ?? rawText,
      dispatch
    };
  }
}
