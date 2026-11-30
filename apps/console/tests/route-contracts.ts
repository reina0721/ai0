import type { Locator } from "@playwright/test";

type Probe =
  | { selector: string; enabled?: boolean }
  | { role: "button" | "heading" | "table" | "link"; name: string; enabled?: boolean };

interface RouteContract {
  heading: string | RegExp;
  probe: Probe;
}

// Each route has its own browser-visible affordance or loaded record, independently of the router's channel metadata.
export const ROUTE_CONTRACTS: Record<string, RouteContract> = {
  "system.workspace": { heading: "开发工作区", probe: { role: "heading", name: "开发工作区" } },
  "overview.dashboard": { heading: "仪表盘", probe: { selector: "[data-open-onboarding]", enabled: true } },
  "overview.conversations": { heading: "会话管理", probe: { selector: "[data-trigger-sleep-run]", enabled: true } },
  "config.profiles": { heading: "配置文件 (Profiles)", probe: { selector: "[data-create-profile]", enabled: true } },
  "config.routing": { heading: "会话路由规则 (UMO)", probe: { selector: "[data-test-umo-route]", enabled: true } },
  "config.blackboard": { heading: "上下文黑板编排", probe: { selector: "[data-budget-preset]", enabled: true } },
  "config.persona": { heading: "角色设定与契约", probe: { selector: "[data-character-name]", enabled: true } },
  "config.distiller": { heading: "角色卡导入蒸馏", probe: { selector: "[data-distill-preview]" } },
  "config.lorebooks": { heading: "世界书", probe: { selector: 'input[aria-label="模拟对话文本"]', enabled: true } },
  "config.homeostasis": { heading: "作息与情绪特征", probe: { role: "heading", name: "24 小时作息活力曲线" } },
  "capabilities.memory": { heading: "记忆图谱与隐私擦除", probe: { role: "button", name: "刷新" } },
  "capabilities.sleep": { heading: "睡眠整理与演化", probe: { selector: "[data-trigger-sleep-run]", enabled: true } },
  "capabilities.relationship": { heading: "关系状态与里程碑", probe: { role: "button", name: "解除未解张力" } },
  "capabilities.events": { heading: "原始事件与语料", probe: { role: "button", name: "刷新" } },
  "capabilities.knowledge": { heading: "知识库", probe: { role: "button", name: "新建知识库", enabled: true } },
  "capabilities.multimodal": { heading: "语音与多模态", probe: { role: "button", name: "管理语音服务提供商", enabled: true } },
  "capabilities.agents": { heading: "子代理与任务", probe: { selector: '[aria-label="任务目标"]' } },
  "capabilities.extensions": { heading: "已安装插件", probe: { selector: 'input[aria-label="过滤已安装插件"]', enabled: true } },
  "capabilities.extensions.market": { heading: "扩展市场", probe: { selector: 'input[aria-label="搜索扩展市场"]' } },
  "capabilities.extensions.mcp": { heading: "MCP 服务", probe: { selector: "[data-add-mcp-server]" } },
  "capabilities.extensions.skills": { heading: "技能 (Skills)", probe: { selector: "[data-create-skill-btn]" } },
  "capabilities.extensions.automation": { heading: "指令与自动化", probe: { selector: 'input[aria-label="搜索斜杠指令"]' } },
  "integrations.providers": { heading: "服务提供商", probe: { selector: "[data-add-provider]", enabled: true } },
  "integrations.platforms": { heading: "消息平台与交互通道", probe: { selector: "[data-add-platform]", enabled: true } },
  "system.observability": { heading: "链路追踪与日志", probe: { selector: 'input[aria-label="搜索轨迹"]', enabled: true } },
  "system.sandbox": { heading: "沙盒实验与回归评测", probe: { role: "button", name: "切换到沙盒", enabled: true } },
  "system.simulator": { heading: "协议模拟器", probe: { selector: 'textarea[aria-label="模拟文本"]', enabled: true } },
  "system.settings": { heading: "灵魂实例与导出", probe: { selector: '[data-export-pack="kernelbrandpack"]', enabled: true } },
  "system.storage": { heading: "数据与存储", probe: { role: "heading", name: "数据目录" } },
  "system.security": { heading: "安全认证与外观", probe: { selector: '[data-set-appearance="dark"]', enabled: true } },
  "system.compliance": { heading: "权限矩阵与合规护栏", probe: { role: "heading", name: "三维工具与动作授权矩阵" } }
};

export const ROUTE_VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900, appearance: "light", theme: "sakura-pink" },
  { name: "mobile", width: 390, height: 844, appearance: "dark", theme: "astral-blue" }
] as const;

export function routeProbe(main: Locator, probe: Probe): Locator {
  if ("selector" in probe) return main.locator(probe.selector).first();
  return main.getByRole(probe.role, { name: probe.name, exact: true }).first();
}
