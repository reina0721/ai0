import { type AudienceScope, type ChannelRunStage, type SensorModality, type VenueType } from "@ai0/protocol";
import { type InstanceConsoleStudioConfig } from "@ai0/storage";

export class InstanceNotAwakenedError extends Error {
  readonly code = "INSTANCE_NOT_AWAKENED";
  constructor() {
    super("No .agent instance has been instantiated or selected yet.");
    this.name = "InstanceNotAwakenedError";
  }
}

export interface ChannelTurnExecutionOptions {
  eventId?: string;
  signal?: AbortSignal;
  onStage?: (stage: ChannelRunStage) => void;
  onReasoning?: (delta: string | null) => void;
  deferDeliveryReceipt?: boolean;
  preview?: InstanceConsoleStudioConfig;
}

export interface ChannelTurnInput {
  principalId?: string;
  thread?: string;
  channel_id?: string;
  text: string;
  venue_type?: VenueType;
  audience_scope?: AudienceScope;
  modality?: SensorModality;
  mode?: "live" | "sandbox";
}
