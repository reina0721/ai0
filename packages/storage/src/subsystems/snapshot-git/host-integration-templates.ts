import type { PlatformAdapterKind } from "@ai0/protocol";

export interface PlatformAdapterTemplate {
  readonly adapterKind: PlatformAdapterKind;
  readonly label: string;
  readonly defaultEndpoint: string;
  readonly defaultAudienceCeiling: "only_owner" | "group:default" | "public_all";
  readonly description: string;
}

export const PLATFORM_ADAPTER_TEMPLATES: readonly PlatformAdapterTemplate[] = Object.freeze([
  {
    adapterKind: "protocol_v0_ws",
    label: "外部 Protocol v0 通道客户端",
    defaultEndpoint: "ws://127.0.0.1:4173/protocol/v0/channel",
    defaultAudienceCeiling: "only_owner",
    description: "通过标准 Protocol v0 接入任意自研桌面端、游戏 Mod 或移动客户端"
  },
  {
    adapterKind: "qq_onebot",
    label: "QQ (OneBot v11 / NapCat)",
    defaultEndpoint: "ws://127.0.0.1:3001",
    defaultAudienceCeiling: "group:default",
    description: "通过 OneBot v11 反向/正向 WebSocket 桥接 QQ 私聊与群聊"
  },
  {
    adapterKind: "telegram",
    label: "Telegram Bot",
    defaultEndpoint: "https://api.telegram.org",
    defaultAudienceCeiling: "only_owner",
    description: "通过 Bot API 接入 Telegram 私聊与群组会话"
  },
  {
    adapterKind: "discord",
    label: "Discord Bot",
    defaultEndpoint: "wss://gateway.discord.gg",
    defaultAudienceCeiling: "public_all",
    description: "接入 Discord 频道与私信（公开频道默认强制社交面具隔离）"
  },
  {
    adapterKind: "feishu",
    label: "飞书 / Lark 机器人",
    defaultEndpoint: "https://open.feishu.cn/open-apis",
    defaultAudienceCeiling: "group:default",
    description: "面向团队协作场景接入飞书群聊与单聊"
  },
  {
    adapterKind: "desktop_channel",
    label: "桌面伴侣 / Live2D 通道",
    defaultEndpoint: "ws://127.0.0.1:4173/protocol/v0/channel",
    defaultAudienceCeiling: "only_owner",
    description: "支持桌面窗口感知、视线先行与三锚点微表情渲染的本地具身载体"
  },
  {
    adapterKind: "webhook",
    label: "通用 HTTP Webhook",
    defaultEndpoint: "http://127.0.0.1:8080/webhook",
    defaultAudienceCeiling: "public_all",
    description: "标准 HTTP 回调接入任意第三方消息网关"
  }
]);
