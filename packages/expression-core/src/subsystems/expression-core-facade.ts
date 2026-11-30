import type { DynamicContractSnapshot, ExtensionCoreHost, ExtensionHostView } from "@kernelbrand/extension-core";
import type {
  AudienceScope,
  CommunicativeIntentEnvelope,
  DeliveryReceipt,
  ExpressionVocabulary,
  InteractionChannel,
  NegotiatedIntentDispatch
} from "@kernelbrand/protocol";
import { InteractionOpportunityPool, type ExpressionClockPort } from "../kernel/opportunities.js";
import {
  SentenceChunkSegmenter,
  StreamingMarkerSplitter,
  type ParsedStreamSegment
} from "../kernel/streaming-marker-splitter.js";
import { GroundingReceiptTracker, type RecoveredInterruption } from "./grounding.js";
import {
  bindActuatorDelivery,
  RealizerVocabularyNegotiator,
  type EmbodiedPresentationStyle,
  type PresentationRenderer
} from "./realizer.js";

export interface ExpressionCoreOptions {
  readonly host?: ExtensionHostView;
  readonly clock?: ExpressionClockPort;
  readonly style?: Readonly<EmbodiedPresentationStyle>;
  readonly renderer?: PresentationRenderer;
  readonly coalesceDuplicateWindowMs?: number;
}

export interface StreamingExpressionSessionResult {
  readonly dispatches: readonly NegotiatedIntentDispatch[];
  readonly strippedMarkers: readonly { tag: string; value: string }[];
  readonly cleanUtterance: string;
}

/**
 * Cohesive ExpressionCore uniting lifecycle, `StreamingMarkerSplitter` + `SentenceChunkSegmenter`,
 * dynamic extension/protocol loading, privacy-fenced vocabulary negotiation,
 * outbound duplicate coalescing, and four-stage `silenced -> done` delivery grounding receipts.
 */
export class ExpressionCore {
  readonly host?: ExtensionHostView;
  readonly negotiator: RealizerVocabularyNegotiator;
  readonly grounding: GroundingReceiptTracker;
  readonly opportunities?: InteractionOpportunityPool;

  private readonly clock?: ExpressionClockPort;
  private readonly coalesceDuplicateWindowMs: number;
  private readonly recentDispatches = new Map<
    string,
    { signature: string; atMs: number; dispatch: NegotiatedIntentDispatch }
  >();
  private active = true;
  private hostRevisionCounter = 0;
  private unsubscribeHost?: () => void;

  constructor(options: ExpressionCoreOptions = {}) {
    this.host = options.host;
    this.clock = options.clock;
    this.coalesceDuplicateWindowMs = Math.max(0, options.coalesceDuplicateWindowMs ?? 0);
    this.negotiator = new RealizerVocabularyNegotiator(options.host, options.style, options.renderer);
    this.grounding = new GroundingReceiptTracker(options.host);
    if (options.clock) {
      this.opportunities = new InteractionOpportunityPool(options.clock);
    }
    const maybeCoreHost = options.host as Partial<ExtensionCoreHost> | undefined;
    if (typeof maybeCoreHost?.onDidChange === "function") {
      this.unsubscribeHost = maybeCoreHost.onDidChange(() => {
        this.hostRevisionCounter += 1;
        this.recentDispatches.clear();
      });
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  get observedHostChanges(): number {
    return this.hostRevisionCounter;
  }

  start(): void {
    this.active = true;
  }

  stop(): void {
    this.active = false;
  }

  dispose(): void {
    this.active = false;
    this.unsubscribeHost?.();
    this.unsubscribeHost = undefined;
  }

  mountChannel(channel: InteractionChannel): void {
    this.negotiator.mount(channel);
  }

  unmountChannel(channelId: string): void {
    this.negotiator.unmount(channelId);
    this.recentDispatches.delete(channelId);
  }

  mountMediaVocabulary(channelId: string, vocabulary: ExpressionVocabulary): void {
    this.negotiator.mountMediaVocabulary(channelId, vocabulary);
  }

  listDynamicProtocols(): readonly DynamicContractSnapshot[] {
    return this.host?.listDynamicContracts("expression_protocol") ?? [];
  }

  negotiateAndRecord(
    intent: CommunicativeIntentEnvelope,
    preferredChannelId?: string
  ): NegotiatedIntentDispatch & { coalesced?: boolean } {
    if (!this.active) {
      throw new Error("ExpressionCore is stopped");
    }
    const dispatch = this.negotiator.negotiate(intent, preferredChannelId);
    if (dispatch.status === "dispatched") {
      if (this.coalesceDuplicateWindowMs > 0 && this.clock) {
        const nowMs = this.clock.nowMs();
        const sig = JSON.stringify([
          dispatch.channelId,
          intent.intent,
          intent.utterance ?? "",
          intent.deliveryConstraints.audienceScope
        ]);
        const prior = this.recentDispatches.get(dispatch.channelId);
        if (prior && prior.signature === sig && nowMs - prior.atMs <= this.coalesceDuplicateWindowMs) {
          return { ...structuredClone(prior.dispatch), coalesced: true };
        }
        this.recentDispatches.set(dispatch.channelId, {
          signature: sig,
          atMs: nowMs,
          dispatch: structuredClone(dispatch)
        });
      }
      this.grounding.recordGenerated(dispatch.envelope);
    }
    return dispatch;
  }

  /**
   * Creates a live streaming expression session (distilled from AIRI's `llm-marker-parser` + streaming speech pipeline):
   * Splits inline `<|ACT:...|> / <|CUE:...|>` markers from literal text, segments clauses incrementally,
   * negotiates vocabulary per clause, and records every chunk in `GroundingReceiptTracker` for `silenced -> done` settlement.
   */
  createStreamingSession(params: {
    readonly intentId: string;
    readonly correlationEventId: string;
    readonly audienceScope: AudienceScope;
    readonly preferredChannelId?: string;
    readonly minClauseChars?: number;
    readonly onChunkDispatched?: (dispatch: NegotiatedIntentDispatch, chunkSeq: number) => void;
  }) {
    if (!this.active) throw new Error("ExpressionCore is stopped");
    const splitter = new StreamingMarkerSplitter();
    const segmenter = new SentenceChunkSegmenter(params.minClauseChars ?? 8);
    const dispatches: NegotiatedIntentDispatch[] = [];
    const strippedMarkers: Array<{ tag: string; value: string }> = [];
    let pendingCue: string | undefined;
    let pendingGesture: string | undefined;
    let chunkSeq = 0;
    let cleanUtterance = "";

    const emitClause = (clauseText: string, isFinal: boolean) => {
      cleanUtterance += clauseText;
      const intent: CommunicativeIntentEnvelope = {
        intent: "communicate",
        intentId: params.intentId,
        correlationEventId: params.correlationEventId,
        utterance: clauseText,
        ...(pendingCue || pendingGesture
          ? {
              expressiveStance: {
                ...(pendingCue ? { semanticCue: pendingCue } : {}),
                ...(pendingGesture ? { gestureIntent: pendingGesture } : {})
              }
            }
          : {}),
        deliveryConstraints: { audienceScope: params.audienceScope }
      };
      pendingCue = undefined;
      pendingGesture = undefined;

      const negotiated = this.negotiator.negotiate(intent, params.preferredChannelId);
      if (negotiated.status === "dispatched") {
        const seq = chunkSeq++;
        const chunkedEnvelope = {
          ...negotiated.envelope,
          chunk_seq: seq,
          is_final: isFinal
        };
        const chunkDispatch: NegotiatedIntentDispatch = {
          ...negotiated,
          envelope: chunkedEnvelope
        };
        this.grounding.recordGenerated(chunkedEnvelope);
        dispatches.push(chunkDispatch);
        params.onChunkDispatched?.(chunkDispatch, seq);
      } else {
        dispatches.push(negotiated);
      }
    };

    const handleParsed = (segments: readonly ParsedStreamSegment[], flushClauses: boolean) => {
      for (const seg of segments) {
        if (seg.kind === "marker") {
          strippedMarkers.push({ tag: seg.tag, value: seg.value });
          const upper = seg.tag.toUpperCase();
          if (upper === "CUE" || upper === "EMOTION" || upper === "STANCE") {
            pendingCue = seg.value;
          } else if (upper === "ACT" || upper === "GESTURE") {
            pendingGesture = seg.value;
          }
        } else {
          const clauses = segmenter.push(seg.text);
          for (const clause of clauses) {
            emitClause(clause, false);
          }
        }
      }
      if (flushClauses) {
        const tailClauses = segmenter.flush();
        for (let i = 0; i < tailClauses.length; i++) {
          emitClause(tailClauses[i]!, i === tailClauses.length - 1);
        }
      }
    };

    return {
      pushDelta(textDelta: string): void {
        handleParsed(splitter.push(textDelta), false);
      },
      finish(): StreamingExpressionSessionResult {
        handleParsed(splitter.flush(), true);
        // Mark last dispatched envelope as final if segments ended cleanly on punctuation earlier
        const lastIdx = dispatches.length - 1;
        if (lastIdx >= 0 && dispatches[lastIdx]!.status === "dispatched" && !dispatches[lastIdx]!.envelope.is_final) {
          const updatedLast: NegotiatedIntentDispatch = {
            ...dispatches[lastIdx]!,
            envelope: { ...dispatches[lastIdx]!.envelope, is_final: true }
          };
          dispatches[lastIdx] = updatedLast;
        }
        return {
          dispatches,
          strippedMarkers,
          cleanUtterance
        };
      }
    };
  }

  receiveReceipt(receipt: DeliveryReceipt): RecoveredInterruption | undefined {
    return this.grounding.receive(receipt);
  }

  bindActuator(packageId: string, channelId: string, permits: (actuatorId: string) => boolean) {
    if (!this.host) {
      throw new Error("ExtensionHostView is required to bind actuator delivery");
    }
    return bindActuatorDelivery(this.host, packageId, channelId, permits);
  }
}
