import { type AgentToolScope, type ApprovalResumeDecision, type AudienceScope, type ChannelRunStage, type SensorModality, type SuspendedTurnCheckpoint, type TaintLevel, type VenueType } from "@kernelbrand/protocol";
import { type InstanceConsoleStudioConfig } from "@kernelbrand/storage";

export class InstanceNotAwakenedError extends Error {
  readonly code = "INSTANCE_NOT_AWAKENED";
  constructor() {
    super("No .agent instance has been instantiated or selected yet.");
    this.name = "InstanceNotAwakenedError";
  }
}

export class ChannelTurnSuspended extends Error {
  constructor(readonly checkpoint: SuspendedTurnCheckpoint) {
    super("Channel turn is waiting for a human response");
  }
}

export interface ChannelTurnExecutionOptions {
  eventId?: string;
  signal?: AbortSignal;
  onStage?: (stage: ChannelRunStage) => void;
  onToolScope?: (scope: AgentToolScope) => void;
  onReasoning?: (delta: string | null) => void;
  deferDeliveryReceipt?: boolean;
  enableUserQuestions?: boolean;
  enableOwnerWorkspaceTools?: boolean;
  greetingIndex?: number;
  greetingRevision?: string;
  scheduledOrigin?: { taint: TaintLevel; sourceEventId: string; scheduleId: string };
  replayScheduledEvent?: boolean;
  resume?: { checkpointId: string; decision: ApprovalResumeDecision };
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
