import { CHANNEL_PROTOCOL_PATH } from "@kernelbrand/gateway";
import type { ChannelDirectory, PlatformChannelInstance } from "@kernelbrand/protocol";
import { channelBridgeFacet } from "@kernelbrand/sdk";
import { selected } from "./admin-handler-context.js";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

export function channelDirectory(runtime: KernelBrandDaemonRuntime, target: Parameters<typeof selected>[1]): ChannelDirectory {
  const { extensions } = selected(runtime, target);
  const websocketSessions = new Set(runtime.duplexPeerBus.listConnectedPeers().map(peer => peer.sessionId));
  return {
    registered_channels: extensions.listFacets(channelBridgeFacet).map(({ packageId, implementation }) => ({
      channel_id: implementation.channel_id,
      plugin_id: packageId,
      display_name: extensions.getPackage(packageId)?.manifest.display_name ?? packageId,
      protocol_path: implementation.protocol_path
    })),
    active_sessions: runtime.channelGateway.listConnections(target).map(session => ({
      ...session,
      transport: websocketSessions.has(session.session_id) ? "websocket" : "http"
    }))
  };
}

export function channelEndpoints(runtime: KernelBrandDaemonRuntime) {
  return { websocket_path: runtime.duplexPeerBus.wsPath, http_path: CHANNEL_PROTOCOL_PATH };
}

export function isExternalClient(platform: PlatformChannelInstance) {
  return platform.adapterKind === "protocol_v0_ws" && platform.authMode === "scoped_token" && !platform.builtinPluginId;
}

export function isBuiltinChannelRecord(platform: PlatformChannelInstance) {
  return platform.authMode === "local_builtin" && Boolean(platform.builtinPluginId) &&
    (platform.adapterKind === "builtin_webchat" || platform.adapterKind === "builtin_terminal");
}
