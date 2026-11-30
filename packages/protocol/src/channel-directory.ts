import type { PlatformChannelInstance } from "./control-plane/orthogonal-config.js";
import type { AudienceScope, SensorModality, VenueType } from "./core-v0/primitives.js";

export interface ChannelDirectory {
  readonly registered_channels: readonly {
    readonly channel_id: string;
    readonly plugin_id: string;
    readonly display_name: string;
    readonly protocol_path?: string;
  }[];
  readonly active_sessions: readonly {
    readonly session_id: string;
    readonly channel_id: string;
    readonly venue_type: VenueType;
    readonly audience_scope: AudienceScope;
    readonly modality?: SensorModality;
    readonly last_active_ts_ms: number;
    readonly transport: "websocket" | "http";
  }[];
}

export interface ChannelIntegrations extends ChannelDirectory {
  readonly platforms: readonly PlatformChannelInstance[];
  readonly external_client: {
    readonly websocket_path: string;
    readonly http_path: string;
  };
}
