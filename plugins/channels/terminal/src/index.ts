import { KernelBrandExtensionManifestSchema, type InteractionChannel } from "@kernelbrand/protocol";
import { channelBridgeFacet, defineChannelPlugin, expressionRealizerFacet, perceptionIngressFacet } from "@kernelbrand/sdk";
import manifestJson from "../kernelbrand.extension.json" with { type: "json" };

export default defineChannelPlugin({
  manifest: KernelBrandExtensionManifestSchema.parse(manifestJson),
  activate(scope) {
    const channel: InteractionChannel = {
      protocol_version: "0.1.0", channel_id: "builtin.terminal.default", channel_kind: "cli",
      display_name: "终端文字交互通道", venue_type: "private_1on1",
      current_audience: { scope: "only_owner", member_count: 1 }, latency_budget_ms: 1200,
      capabilities: { embodiment_surface: null, sensors: ["text"], supported_extensions: [], actuators: [] }
    };
    scope.contributeFacet(channelBridgeFacet, { channel_id: channel.channel_id, protocol_path: "/protocol/v0/channel" });
    scope.contributeFacet(perceptionIngressFacet, channel);
    scope.contributeFacet(expressionRealizerFacet, { channel });
  }
});
