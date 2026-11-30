# Daemon 薄宿主运行时装配

`@kernelbrand/daemon` 是纯粹的薄宿主接线层（Thin Wiring Host），不包含任何特定人设策略单体目录。`createDefaultDaemonRuntime(options)` 负责将七个分层有状态包（`@kernelbrand/extension-core`、`@kernelbrand/agent-core`、`@kernelbrand/perception-core`、`@kernelbrand/cognition-core`、`@kernelbrand/expression-core`、`@kernelbrand/storage`、`@kernelbrand/gateway`）与 `plugins/` 下的可插拔扩展装配为完整运行时。[装配入口](src/index.ts)

| 宿主模块 | 职责 |
| --- | --- |
| 话轮协调与呈现 | 连接 `@kernelbrand/cognition-core` 协调器/黑板、`@kernelbrand/perception-core` 覆盖桶与 `@kernelbrand/expression-core` 协商器。[话轮协调](src/turn-coordinator.ts) · [具身呈现](src/embodied-presentation.ts) |
| 四层权威推理适配 | 将黑板与输入严格隔离到 `system_invariant`、`developer_frame`、`untrusted_observation` 与 `user` 四个通道，支持多步工具调用与结构化输出收敛。[推理适配](src/channel-inference.ts) · [通道路由](src/channel-runs.ts) |
| 插件与多态载体加载 | 扫描 `plugins/`、`SKILL.md`、MCP 与 `.flow.yaml`，委托 `@kernelbrand/sdk` 的 `mountCarrierProjections` 挂载切面。[加载器](src/plugin-loader.ts) · [载体投影接线](src/carrier-projections.ts) |
| 管理面与回归回放 | 为 Owner 控制台提供管理路由、资产脱敏导出与黄金回归场景回放。[管理处理器](src/admin-handlers.ts) · [资产脱敏](src/asset-bundler.ts) · [回归回放](src/scenario-runner.ts) |

## 验证

```bash
pnpm exec vitest run apps/daemon
```
