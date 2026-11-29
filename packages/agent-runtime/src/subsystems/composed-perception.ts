import { randomUUID } from "node:crypto";
import type { VirtualClock } from "@ai0/cognition-core";
import type { ExtensionHostView } from "@ai0/extension-core";
import { subscribePerceptionSource, type PerceptionCore } from "@ai0/perception-core";
import type { AudienceScope, PerceptionEnvelope, PrincipalTrust, TaintLevel } from "@ai0/protocol";
import type { AdmittedAgentObservation, PrincipalIdentityBinder, UniversalAgentEvent } from "./composed-agent.js";

export class ComposedPerception {
  private readonly sourceUnsubscribers: Array<() => void> = [];

  constructor(private readonly options: {
    host: ExtensionHostView;
    clock: VirtualClock;
    core: PerceptionCore;
    identityBinder: PrincipalIdentityBinder;
    bypass: boolean;
    ingest(event: UniversalAgentEvent): void;
  }) {}

  async connectPerceptionSource(
    packageId: string,
    audience: AudienceScope = "only_owner",
    sourceKey?: string
  ): Promise<() => void> {
    const controller = new AbortController();
    const stop = await subscribePerceptionSource(
      this.options.host,
      packageId,
      audience,
      controller.signal,
      (admitted) => {
        this.options.ingest({
          channelId: `source:${admitted.source}`,
          principalId: admitted.source,
          principalTrust: "environment_sensor",
          audienceScope: admitted.audience,
          taintLevel: "untrusted_external",
          lifecycle: "commit",
          text: admitted.content,
          nowMs: this.options.clock.nowMs()
        });
      },
      sourceKey
    );
    const dispose = () => {
      controller.abort();
      stop();
    };
    this.sourceUnsubscribers.push(dispose);
    return dispose;
  }

  async perceiveEvent(input: UniversalAgentEvent, nowMs: number) {
    const channelId = input.channelId ?? "channel.headless";
    const boundSubject = input.externalSubjectId
      ? this.options.identityBinder.resolve(channelId, input.externalSubjectId)
      : undefined;
    const principalId = boundSubject?.principalId ?? input.principalId ?? "owner:local";
    const principalTrust: PrincipalTrust = boundSubject?.principalTrust ?? input.principalTrust ?? "owner_verified";
    const audienceScope: AudienceScope = input.audienceScope ?? "only_owner";
    const taintLevel: TaintLevel =
      input.taintLevel ?? (principalTrust === "owner_verified" ? "trusted_owner" : "untrusted_external");
    const eventId = input.eventId ?? `evt_${randomUUID()}`;

    if (this.options.bypass && input.rawPayload === undefined && !input.dynamicEventContract) {
      if (input.lifecycle === "retract") {
        return { observations: [], cancelledChannelId: channelId };
      }
      return {
        observations: [
          {
            eventId,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.includeSessionHistory !== undefined
              ? { includeSessionHistory: input.includeSessionHistory }
              : {}),
            channelId,
            principalId,
            principalTrust,
            toolScopeAuthorized: Boolean(input.sessionId && (boundSubject || (input.principalId && input.principalTrust))),
            audienceScope,
            taintLevel,
            ...(input.interactionFrame ? { interactionFrame: input.interactionFrame } : {}),
            ...(input.contentParts !== undefined ? { contentParts: input.contentParts } : {}),
            text: input.text ?? "",
            observedAtMs: nowMs
          }
        ]
      };
    }

    const rawRecord =
      typeof input.rawPayload === "object" && input.rawPayload !== null && !Array.isArray(input.rawPayload)
        ? (input.rawPayload as Record<string, unknown>)
        : input.rawPayload !== undefined
          ? { rawPayload: input.rawPayload }
          : {};

    const envelope: PerceptionEnvelope = {
      event_id: eventId,
      timestamp: new Date(nowMs).toISOString(),
      lifecycle: input.lifecycle ?? "commit",
      actor: {
        platform_uid: input.externalSubjectId ?? principalId,
        display_name: principalId
      },
      modality: (input.modality ?? "text") as PerceptionEnvelope["modality"],
      summary_text: input.text ?? "",
      confidence: 1,
      persistence_hint: "permanent",
      extensions: {
        ...rawRecord,
        ...(input.dynamicEventContract ? { "ai0.dynamic_event": input.dynamicEventContract } : {})
      }
    };

    const { frame, disposition } = await this.options.core.transduceAndIngestEnvelope(envelope, {
      eventId,
      channelId,
      principalId,
      principalTrust,
      audienceScope,
      taintLevel,
      trustedGrant: principalTrust === "owner_verified",
      ...(input.interactionFrame ? { interactionFrame: input.interactionFrame } : {}),
      bypassFilters: this.options.bypass
    });

    if (disposition.kind === "neutral_retract") {
      return { observations: [], cancelledChannelId: channelId };
    }
    if (disposition.kind !== "pass" && disposition.kind !== "observe") {
      return { observations: [] };
    }
    const text = disposition.event?.text ?? frame.interpretation.primaryCue ?? input.text ?? "";
    return {
      observations: [
        {
          eventId: disposition.admission.eventId,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.includeSessionHistory !== undefined
            ? { includeSessionHistory: input.includeSessionHistory }
            : {}),
          channelId: disposition.admission.channelId,
          principalId: disposition.admission.principalId,
          principalTrust: disposition.admission.principalTrust,
          toolScopeAuthorized: Boolean(input.sessionId && (boundSubject || (input.principalId && input.principalTrust))),
          audienceScope: disposition.admission.audienceScope,
          taintLevel: disposition.admission.taintLevel,
          ...(disposition.admission.interactionFrame
            ? { interactionFrame: disposition.admission.interactionFrame }
            : {}),
          ...(disposition.admission.dynamicContractId
            ? { dynamicContractId: disposition.admission.dynamicContractId }
            : {}),
          ...(input.contentParts !== undefined ? { contentParts: input.contentParts } : {}),
          provenance: structuredClone(frame.provenance),
          text,
          observedAtMs: nowMs
        }
      ]
    };
  }

  flushPerception(nowMs: number): AdmittedAgentObservation[] {
    if (this.options.bypass) return [];
    return this.options.core.flushDue(nowMs).map((flushed) => ({
      eventId: flushed.admission.eventId,
      channelId: flushed.admission.channelId,
      principalId: flushed.admission.principalId,
      principalTrust: flushed.admission.principalTrust,
      audienceScope: flushed.admission.audienceScope,
      taintLevel: flushed.admission.taintLevel,
      ...(flushed.admission.interactionFrame ? { interactionFrame: flushed.admission.interactionFrame } : {}),
      ...(flushed.admission.dynamicContractId ? { dynamicContractId: flushed.admission.dynamicContractId } : {}),
      ...(flushed.event.frame ? { provenance: structuredClone(flushed.event.frame.provenance) } : {}),
      text: flushed.event.text ?? flushed.event.frame?.interpretation.primaryCue ?? "",
      observedAtMs: nowMs
    }));
  }

  stop(): void {
    for (const dispose of this.sourceUnsubscribers.splice(0)) {
      dispose();
    }
  }
}
