import { z } from "zod";
import { AudienceScopeSchema } from "./audience.js";
import { GroundingTruthStageSchema, RealizerAffordanceDescriptorSchema } from "../expression/index.js";
import { BodyAnchorDescriptorSchema, SensorAffordanceDescriptorSchema, UniversalObservationFrameSchema } from "../perception/index.js";

export const ProtocolVersionSchema = z.literal("0.1.0");
export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;

export const VenueTypeSchema = z.enum([
  "private_1on1",
  "group_chat",
  "public_livestream",
  "local_ambient"
]);
export type VenueType = z.infer<typeof VenueTypeSchema>;

export { AudienceScopeSchema, type AudienceScope } from "./audience.js";

export const WellKnownChannelKindSchema = z.enum([
  "webchat",
  "desktop_stage",
  "im_bridge",
  "game_embodied",
  "hardware_iot",
  "cli"
]);
export type WellKnownChannelKind = z.infer<typeof WellKnownChannelKindSchema>;

const CustomChannelKindSchema = z
  .string()
  .regex(/^custom\..+$/)
  .refine(
    (channelKind): channelKind is `custom.${string}` => channelKind.startsWith("custom.")
  );

export const ChannelKindSchema = z.union([
  WellKnownChannelKindSchema,
  CustomChannelKindSchema
]);
export type ChannelKind = z.infer<typeof ChannelKindSchema>;

export const WellKnownSensorModalitySchema = z.enum([
  "text",
  "audio_transcript",
  "vad_activity",
  "typing_activity",
  "tactile",
  "window_focus",
  "game_state",
  "visual_semantic"
]);
export type WellKnownSensorModality = z.infer<
  typeof WellKnownSensorModalitySchema
>;

const OpenSensorModalitySchema = z
  .string()
  .min(1)
  .refine((value) => !value.endsWith(".") && (!value.startsWith("custom.") || value.length > "custom.".length));

export const SensorModalitySchema = z.union([WellKnownSensorModalitySchema, OpenSensorModalitySchema]);
export type SensorModality = z.infer<typeof SensorModalitySchema>;

export const ExpressionVocabularySchema = z.object({
  expression_tags: z.array(z.string()).optional(),
  semantic_actions: z.array(z.string()).optional(),
  haptic_cues: z.array(z.string()).optional(),
  facial_expressions: z.array(z.string()).optional(),
  gesture_intents: z.array(z.string()).optional(),
  voice_emotion_tags: z.array(z.string()).optional()
});
export type ExpressionVocabulary = z.infer<
  typeof ExpressionVocabularySchema
>;

export const ActuatorDeclarationSchema = z.object({
  actuator_id: z.string(),
  description: z.string(),
  parameters_json_schema: z.record(z.unknown()),
  requires_local_user_consent: z.boolean()
});
export type ActuatorDeclaration = z.infer<
  typeof ActuatorDeclarationSchema
>;

export const EmbodimentSurfaceDescriptorSchema = z.object({
  surface_id: z.string().min(1),
  supported_tokens: z.array(RealizerAffordanceDescriptorSchema).default([])
}).nullable().optional();
export type EmbodimentSurfaceDescriptor = z.infer<typeof EmbodimentSurfaceDescriptorSchema>;

export const HandshakeManifestSchema = z.object({
  protocol_version: ProtocolVersionSchema,
  channel_id: z.string(),
  channel_kind: ChannelKindSchema,
  display_name: z.string(),
  venue_type: VenueTypeSchema,
  current_audience: z.object({
    scope: AudienceScopeSchema,
    member_count: z.number(),
    description: z.string().optional()
  }),
  latency_budget_ms: z.number(),
  capabilities: z.object({
    supports_card_assets: z.boolean().optional(),
    embodiment_anchors: z.array(z.string()).optional(),
    body_anchors: z.array(BodyAnchorDescriptorSchema).optional(),
    sensor_affordances: z.array(SensorAffordanceDescriptorSchema).optional(),
    embodiment_surface: EmbodimentSurfaceDescriptorSchema,
    sensors: z.array(SensorModalitySchema),
    supported_extensions: z.array(z.string()),
    expression_vocabulary: ExpressionVocabularySchema.optional(),
    actuators: z.array(ActuatorDeclarationSchema)
  }),
  auth_token: z.string()
});
export type HandshakeManifest = z.infer<typeof HandshakeManifestSchema>;

export const InteractionChannelSchema = HandshakeManifestSchema.omit({ auth_token: true });
export type InteractionChannel = z.infer<typeof InteractionChannelSchema>;

export const HandshakeAckSchema = z.object({
  session_id: z.string(),
  accepted_version: ProtocolVersionSchema,
  enforced_venue_type: VenueTypeSchema,
  max_audience_privacy_ceiling: AudienceScopeSchema,
  entity_nature: z.string().min(1),
  server_virtual_ts_ms: z.number()
});
export type HandshakeAck = z.infer<typeof HandshakeAckSchema>;

export const PerceptionEnvelopeSchema = z.object({
  event_id: z.string(),
  timestamp: z.string(),
  actor: z.object({
    platform_uid: z.string(),
    display_name: z.string()
  }),
  lifecycle: z.enum(["activity", "interim", "commit", "retract"]),
  modality: SensorModalitySchema,
  summary_text: z.string(),
  confidence: z.number().min(0).max(1),
  sustained_ms: z.number().optional(),
  frame: UniversalObservationFrameSchema.optional(),
  persistence_hint: z.enum(["permanent", "ephemeral_blackboard"]),
  extensions: z.record(z.unknown())
});
export type PerceptionEnvelope = z.infer<typeof PerceptionEnvelopeSchema>;

export const ExpressionEnvelopeSchema = z.object({
  intent_id: z.string(),
  correlation_event_id: z.string(),
  chunk_seq: z.number(),
  is_final: z.boolean(),
  action_type: z.enum(["speak", "explicit_silence", "invoke_actuator", "request_observation"]),
  attention_target: z.string().optional(),
  expressive_stance: z.record(z.unknown()).optional(),
  delivery_constraints: z.record(z.unknown()).optional(),
  observation_request: z.record(z.unknown()).optional(),
  fallback_text: z.string(),
  silence_reason: z
    .enum([
      "listening_wait_for_more",
      "not_addressed_in_group",
      "respecting_user_focus",
      "emotional_pause"
    ])
    .optional(),
  actuator_invocation: z
    .object({
      actuator_id: z.string(),
      arguments: z.record(z.unknown())
    })
    .optional(),
  extensions: z.record(z.unknown())
});
export type ExpressionEnvelope = z.infer<typeof ExpressionEnvelopeSchema>;

export const DeliveryReceiptSchema = z.object({
  intent_id: z.string(),
  chunk_seq: z.number(),
  status: z.enum([
    "rendered",
    "playing",
    "completed",
    "interrupted",
    "degraded",
    "failed"
  ]),
  grounding_stage: GroundingTruthStageSchema.optional(),
  interruption_boundary: z.enum(["silenced", "done"]).optional(),
  spoken_char_offset: z.number().int().nonnegative().optional(),
  played_audio_ms: z.number().optional(),
  playback_cursor: z.object({ unit: z.string().min(1), position: z.number().finite().nonnegative() }).optional(),
  interrupted_by_event_id: z.string().optional(),
  degraded_extensions: z.array(z.string()).optional(),
  actuator_outcome: z
    .object({
      success: z.boolean(),
      result_summary: z.string(),
      data: z.record(z.unknown()).optional(),
      error_code: z.string().optional()
    })
    .optional()
});
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

export const ControlSignalSchema = z.object({
  signal_type: z.enum([
    "barge_in_cancel",
    "audience_changed",
    "capabilities_updated",
    "focus_shifted",
    "policy_break_reminder",
    "safety_intervention_notice",
    "custom_control"
  ]),
  target_intent_id: z.string().optional(),
  active_focus_channel_id: z.string().optional(),
  payload: z.record(z.unknown()).optional()
});
export type ControlSignal = z.infer<typeof ControlSignalSchema>;

export const RemoteKitRegistrationParamsSchema = z.object({
  kit_id: z.string().min(1),
  kind: z.enum(["tool_provider", "service", "perception_source", "actuator"]),
  version: z.number().int().positive().default(1),
  description: z.string().optional(),
  input_json_schema: z.record(z.unknown()).default({ type: "object" }),
  output_json_schema: z.record(z.unknown()).default({ type: "object" }),
  capability_risk: z.enum(["read_only_safe", "low_read_and_scoped_write", "high_side_effect_privileged"]).optional()
});
export type RemoteKitRegistrationParams = z.infer<typeof RemoteKitRegistrationParamsSchema>;

export const RemoteKitInvokeParamsSchema = z.object({
  kit_id: z.string().min(1),
  call_id: z.string().min(1),
  input: z.unknown(),
  audience_scope: AudienceScopeSchema.default("only_owner")
});
export type RemoteKitInvokeParams = z.infer<typeof RemoteKitInvokeParamsSchema>;

export const RemoteContractAnnounceParamsSchema = z.object({
  kind: z.enum(["perception_event", "cognition_protocol", "agent_capability", "expression_protocol"]),
  namespace: z.string().min(1),
  name: z.string().min(1),
  version: z.number().int().positive(),
  description: z.string().optional(),
  json_schema: z.record(z.unknown())
});
export type RemoteContractAnnounceParams = z.infer<typeof RemoteContractAnnounceParamsSchema>;

export const ProtocolRpcMethodSchema = z.enum([
  "kernelbrand.handshake",
  "kernelbrand.perception",
  "kernelbrand.expression",
  "kernelbrand.receipt",
  "kernelbrand.control",
  "kernelbrand.kit_register",
  "kernelbrand.kit_invoke",
  "kernelbrand.contract_announce"
]);
export type ProtocolRpcMethod = z.infer<typeof ProtocolRpcMethodSchema>;

export const JsonRpcIdSchema = z.union([
  z.string(),
  z.number().finite(),
  z.null()
]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export type JsonRpcValue =
  | null
  | boolean
  | number
  | string
  | JsonRpcValue[]
  | { [key: string]: JsonRpcValue };

export const JsonRpcValueSchema: z.ZodType<JsonRpcValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(JsonRpcValueSchema),
    z.record(JsonRpcValueSchema)
  ])
);

const ProtocolRpcRequestBaseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema
});

const ProtocolRpcNotificationBaseSchema = z.object({
  jsonrpc: z.literal("2.0")
});

function createProtocolRpcRequestSchema<
  Method extends ProtocolRpcMethod,
  Params extends z.ZodTypeAny
>(method: Method, params: Params) {
  return ProtocolRpcRequestBaseSchema.extend({
    method: z.literal(method),
    params
  }).strict();
}

function createProtocolRpcNotificationSchema<
  Method extends ProtocolRpcMethod,
  Params extends z.ZodTypeAny
>(method: Method, params: Params) {
  return ProtocolRpcNotificationBaseSchema.extend({
    method: z.literal(method),
    params
  }).strict();
}

export const ProtocolRpcRequestSchema = z.discriminatedUnion("method", [
  createProtocolRpcRequestSchema("kernelbrand.handshake", HandshakeManifestSchema),
  createProtocolRpcRequestSchema("kernelbrand.perception", PerceptionEnvelopeSchema),
  createProtocolRpcRequestSchema("kernelbrand.expression", ExpressionEnvelopeSchema),
  createProtocolRpcRequestSchema("kernelbrand.receipt", DeliveryReceiptSchema),
  createProtocolRpcRequestSchema("kernelbrand.control", ControlSignalSchema),
  createProtocolRpcRequestSchema("kernelbrand.kit_register", RemoteKitRegistrationParamsSchema),
  createProtocolRpcRequestSchema("kernelbrand.kit_invoke", RemoteKitInvokeParamsSchema),
  createProtocolRpcRequestSchema("kernelbrand.contract_announce", RemoteContractAnnounceParamsSchema)
]);
export type ProtocolRpcRequest = z.infer<typeof ProtocolRpcRequestSchema>;

export const ProtocolRpcNotificationSchema = z.discriminatedUnion("method", [
  createProtocolRpcNotificationSchema(
    "kernelbrand.handshake",
    HandshakeManifestSchema
  ),
  createProtocolRpcNotificationSchema(
    "kernelbrand.perception",
    PerceptionEnvelopeSchema
  ),
  createProtocolRpcNotificationSchema(
    "kernelbrand.expression",
    ExpressionEnvelopeSchema
  ),
  createProtocolRpcNotificationSchema("kernelbrand.receipt", DeliveryReceiptSchema),
  createProtocolRpcNotificationSchema("kernelbrand.control", ControlSignalSchema),
  createProtocolRpcNotificationSchema("kernelbrand.kit_register", RemoteKitRegistrationParamsSchema),
  createProtocolRpcNotificationSchema("kernelbrand.kit_invoke", RemoteKitInvokeParamsSchema),
  createProtocolRpcNotificationSchema("kernelbrand.contract_announce", RemoteContractAnnounceParamsSchema)
]);
export type ProtocolRpcNotification = z.infer<
  typeof ProtocolRpcNotificationSchema
>;

export const ProtocolRpcSuccessResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema,
    result: JsonRpcValueSchema
  })
  .strict();
export type ProtocolRpcSuccessResponse = z.infer<
  typeof ProtocolRpcSuccessResponseSchema
>;

export const ProtocolRpcErrorResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema,
    error: z.object({
      code: z.number().int(),
      message: z.string(),
      data: JsonRpcValueSchema.optional()
    })
  })
  .strict();
export type ProtocolRpcErrorResponse = z.infer<
  typeof ProtocolRpcErrorResponseSchema
>;

export const ProtocolRpcMessageSchema = z.union([
  ProtocolRpcRequestSchema,
  ProtocolRpcNotificationSchema,
  ProtocolRpcSuccessResponseSchema,
  ProtocolRpcErrorResponseSchema
]);
export type ProtocolRpcMessage = z.infer<typeof ProtocolRpcMessageSchema>;

/**
 * Returns the number of character-start timestamps at or before the played time.
 * The timestamp array is expected to be monotonically increasing.
 */
export const ProvenanceStampSchema = z.object({
  packageId: z.string().optional(),
  generation: z.number().int().nonnegative().optional(),
  sourceEventId: z.string().optional(),
  channelId: z.string().optional(),
  principalId: z.string().optional(),
  principalTrust: z.string().optional(),
  taintLevel: z.enum(["trusted_owner", "semi_trusted_friend", "untrusted_external"]).optional(),
  dynamicContractId: z.string().optional()
});
export type ProvenanceStamp = z.infer<typeof ProvenanceStampSchema>;

export const PrincipalChannelBindingSchema = z.object({
  channelId: z.string().min(1),
  externalSubjectId: z.string().min(1),
  principalId: z.string().min(1),
  principalTrust: z.enum([
    "owner_verified",
    "bound_friend",
    "stranger",
    "environment_sensor",
    "tool_output"
  ])
});
export type PrincipalChannelBinding = z.infer<typeof PrincipalChannelBindingSchema>;

export function computeSpokenCharOffsetFromAudioMs(
  charOffsetTimestampsMs: ReadonlyArray<number>,
  playedAudioMs: number
): number {
  const clampedPlayedAudioMs = Math.max(0, playedAudioMs);
  let lowerBound = 0;
  let upperBound = charOffsetTimestampsMs.length;

  while (lowerBound < upperBound) {
    const midpoint = lowerBound + Math.floor((upperBound - lowerBound) / 2);
    const timestamp = charOffsetTimestampsMs[midpoint];

    if (timestamp !== undefined && timestamp <= clampedPlayedAudioMs) {
      lowerBound = midpoint + 1;
    } else {
      upperBound = midpoint;
    }
  }

  return lowerBound;
}
