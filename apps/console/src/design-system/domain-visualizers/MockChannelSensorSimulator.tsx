import type { ReactElement } from "react";
import {
  computeSpokenCharOffsetFromAudioMs,
  type ControlSignal,
  type DeliveryReceipt,
  type HandshakeManifest,
  type PerceptionEnvelope
} from "@kernelbrand/protocol";

import { RippleButton } from "../primitives/RippleButton.js";
import { StatusBadge } from "../primitives/StatusBadge.js";

export interface MockChannelSensorSimulatorProps {
  channelId?: string;
  draftText?: string;
  expressionText?: string;
  alignmentMs?: readonly number[];
  playedAudioMs?: number;
  onHandshake?: (manifest: HandshakeManifest) => void;
  onPerception?: (envelope: PerceptionEnvelope) => void;
  onBargeIn?: (event: { receipt: DeliveryReceipt; control: ControlSignal }) => void;
}

export function MockChannelSensorSimulator(props: MockChannelSensorSimulatorProps): ReactElement {
  const channelId = props.channelId ?? "mock.protocol-v0.channel";
  const text = props.draftText ?? "A simulated sensory event arrived.";
  const utterance = props.expressionText ?? "Streaming speech that can be interrupted.";
  const alignment = props.alignmentMs ?? Array.from({ length: Array.from(utterance).length }, (_, index) => index * 52);
  const playedMs = props.playedAudioMs ?? 420;
  const handshake = (): void => props.onHandshake?.({
    protocol_version: "0.1.0", channel_id: channelId, channel_kind: "custom.mock_simulator", display_name: "Mock Channel",
    venue_type: "private_1on1", current_audience: { scope: "only_owner", member_count: 1 }, latency_budget_ms: 1_200,
    capabilities: { sensors: ["text", "typing_activity"], supported_extensions: [], expression_vocabulary: {}, actuators: [] }, auth_token: "simulated"
  } as HandshakeManifest);
  const inject = (): void => props.onPerception?.({
    event_id: `mock-${Date.now()}`, timestamp: new Date().toISOString(), actor: { platform_uid: "simulator", display_name: "Mock Channel" },
    lifecycle: "commit", modality: "text", summary_text: text, confidence: 1, persistence_hint: "ephemeral_blackboard", extensions: {}
  } as PerceptionEnvelope);
  const interrupt = (): void => {
    const offset = computeSpokenCharOffsetFromAudioMs(alignment, playedMs);
    const receipt = { intent_id: "mock-intent", chunk_seq: 0, status: "interrupted", spoken_char_offset: offset, played_audio_ms: playedMs } as DeliveryReceipt;
    const control = { signal_type: "barge_in_cancel", target_intent_id: "mock-intent", payload: { spoken_char_offset: offset, unsaid_remainder: Array.from(utterance).slice(offset).join("") } } as ControlSignal;
    props.onBargeIn?.({ receipt, control });
  };

  return <section className="mock-channel-sensor-simulator" aria-label="Mock channel sensor simulator">
    <header><div><strong>Protocol v0 simulator</strong><span>{channelId}</span></div><StatusBadge tone="sandbox">Sandbox only</StatusBadge></header>
    <p>Handshake and inject a committed perception without mounting a real channel.</p>
    <div className="mock-channel-sensor-simulator__actions">
      <RippleButton onClick={handshake}>Send kernelbrand.handshake</RippleButton>
      <RippleButton onClick={inject}>Inject perception</RippleButton>
    </div>
    <div className="mock-channel-sensor-simulator__barge-in">
      <span>Speech cursor: {playedMs}ms · character {computeSpokenCharOffsetFromAudioMs(alignment, playedMs)}</span>
      <RippleButton onClick={interrupt}>Barge-in interrupt</RippleButton>
    </div>
  </section>;
}
