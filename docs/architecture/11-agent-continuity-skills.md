# Agent Harness VIII–XI 实施与验收

本阶段把运行的生命周期延伸到子会话、后台触发和交付。上层通过同一组协议记录任务来源、工具权限、文件基线及模型实耗。CLI 与 Daemon 共用运行时，工作区文件、Git、LSP 和网页转换留在各自扩展内。[前置能力与迁移](10-agent-workspace-tools.md)

## 架构决策

| 批次 | 决策和责任 | 交付给使用方的证据 |
|---|---|---|
| VIII | `protocol` 定义子代理 Profile 与结果，`agent-runtime` 负责父子身份、收件箱、恢复、深度，工作区插件管理独立副本 | 子会话 ID、经过校验的结构化结果、模型用量及可审阅的 `changeSetId` |
| IX | `agent-core` 汇总供应商实耗并在步骤边界熔断。SQLite 保存日程、领取状态和来源。Daemon 验证 Webhook，工作区插件采集文件事实 | 步骤与运行用量、原线程定时回复、独立外部会话、带 SHA-256 的交付物和行数统计 |
| X | 只读 Git、LSP 跨文件重命名、Markdown 提取及标准 MCP 发现均由扩展实现 | 可核对的提交与行归属、审批前差异、章节链接、带外部来源的 Prompt |
| XI | SDK 解析并发现开放标准 Skill，宿主按文件版本授信，运行时分开裁决用户和模型调用 | 已激活技能、实际读取的参考文件、来源、版本和权限 |

### VIII · 子智能体

`agent.delegate_subagent` 接受 `profileId`、`outputSchema`、`maxDepth`、`workspaceIsolation`。扩展以 `agent.subagent_profile@1` 注册角色的开发者指令、可选模型包、工具、网络和步数约束。每层委派取父授权与子请求的交集。默认深度为 2。运行中的子会话从下一步读入消息；已完成的子会话可由直接父会话发送新消息，或通过 `resumeSubagentId` 继续。SQLite 宿主从已结算的会话记录恢复。[协议与结果](../../packages/protocol/src/agent/subagent-mailbox.ts) · [运行时](../../packages/agent-runtime/src/subsystems/continuable-subagents.ts)

并行写任务指定 `workspaceIsolation: "isolated"`。Git 工作区创建 detached worktree，非 Git 目录使用受限副本。复制父工作区当前可见内容，因此未提交编辑也属于比较基线。子任务结算后提取差异，由父会话或 Owner 通过已有的 inspect/apply 流程审阅和批准。子任务结束负责释放副本。Owner 私聊 WebChat 在 Agent Studio「上下文黑板编排」启用「允许 Owner 私聊 WebChat 委派子智能体」，涉及工作区的工具还需满足当前实例的工作区授权。[隔离实现](../../plugins/agent-tools/workspace-tools/src/subagent-workspace.ts) · [真实工作区与重启验收](../../apps/daemon/src/continuable-subagents.test.ts)

### IX · 用量、调度、Webhook 与交付

模型 finish 事件可报告输入、输出、缓存读取和推理 Token。总用量为输入加输出，缓存读取和推理分别属于对应侧的子集。步骤清单保留自身用量，子树与父树共享预算，重复结算同一步不会重复扣量。CLI 用 `--max-run-tokens` 设置上限，Daemon 从 `agentStudio.maxRunTokens` 读取配额，Owner 可在 Console 的上下文黑板配置中调整。当前已发出的请求可能让结算值越过上限。达到上限后，运行以 `budget_exceeded` 收敛；设置了配额且调用方未报告有效实耗时，同样停止继续派发。异步子任务在父回复以后才结算的费用可从子任务结果核对。[账本](../../packages/agent-core/src/kernel/token-usage.ts) · [计量测试](../../packages/agent-core/src/token-budget-ledger.test.ts)

日程通过 `agent.schedule_create/list/update/delete` 管理。一次任务用 `after` 或 `at`，周期任务用 `every`、`daily` 或五字段 `cron`。例如，创建工作日上午九点的任务，可传下列参数。

```json
{"title":"构建检查","prompt":"读取本次构建结果","rule":{"kind":"cron","expression":"0 9 * * 1-5","timeZone":"Asia/Shanghai"}}
```

绝对本地时间落在夏令时缺口或重复小时，需要调整时间或提供明确 UTC 偏移。周期规则跳过缺失时刻，重复小时选择较早的一次。宿主重启后按 SQLite 记录领取到期任务，回复沿用原会话和线程。Webhook 使用 Owner 管理接口 `/api/admin/v1/runtime/webhooks` 配置来源、Vault 密钥、匹配字段和允许的工具。外部发送方对原始请求字节签名，将 `sha256=<hex>` 放入 `X-KernelBrand-Signature-256`，发送到 `POST /protocol/v0/webhooks/:sourceId`。验证通过的载荷进入独立会话，权限取允许清单中的只读工具，初始污点为 `untrusted_external`。[调度与重启](../../apps/daemon/src/schedule-restart.test.ts) · [Webhook 验收](../../apps/daemon/src/webhook-ingress.test.ts)

Owner 可以输入 `@relative/path#L10-L50`，含空格的路径用双引号包住。校验通过的 UTF-8 片段进入观察通道并携带来源与摘要。模型通过 `agent.present_deliverable` 登记现有文件。结算时复核文件，CLI 和 WebChat 显示相对路径、SHA-256 和实际工作树变更。Owner 在主控台「链路追踪与日志」中打开对应回合，也能核对相同的实耗和交付记录。统计比较话轮开始与结束时允许访问的内容，覆盖工作区中已有的未提交编辑。文件量、读取字节、二进制或计算上限影响统计时，界面标明部分覆盖。[工作区证据](../../plugins/agent-tools/workspace-tools/src/file-mentions.ts) · [生产入口验收](../../apps/daemon/src/workspace-turn-evidence.test.ts) · [浏览器核对交付记录](../../apps/console/tests/webchat.spec.ts)

### X · 扩展工具

| 工具 | 调用与返回 |
|---|---|
| `workspace.git_log / git_show / git_blame` | 在关闭任意命令执行时仍可按路径、作者与时间查询。show 支持提交或 `HEAD:path`；blame 返回行号、作者、提交及说明。输出有大小上限。 |
| `workspace.lsp_rename_preview` | 传入 `path, line, column, newName`。坐标自 1 开始，列为 UTF-16。服务端编辑经过 URI、版本、范围和重叠检查，生成可 inspect/apply 的多文件预览。 |
| `web.fetch_url` | HTML 解析保留标题、围栏代码、表格和绝对 URL。可传 `sectionQuery` 选取标题子树。链接表与章节匹配状态分别返回。每一跳使用本次验证的公网地址连接，TLS 仍校验原始主机名。 |
| `mcp.list_servers_and_tools / mcp.get_prompt` | 按服务能力分页枚举工具、资源、模板和 Prompt，按名称与字符串参数读取 Prompt。返回的消息作为有来源的外部工具结果。 |
| `util.summarize_data` | 对 JSON 表格计算列缺失数、数值范围；对日志文本统计行数与各严重度数量。 |

启用 Node 环境代理后，`web.fetch_url` 按每跳目标检查代理配置和 `NO_PROXY`。需要经过代理的目标会在 DNS 查询前被拒绝，因为代理可能自行解析目标地址。匹配直连规则的目标仍需通过公网地址校验。[本地 HTTP、TLS 与路由验收](../../plugins/agent-tools/web-tools/src/pinned-http.test.ts)

网页正文按 `maxBytes` 的 UTF-8 字节预算输出。单条链接地址最多 2 KiB，正文中的链接标记与回执链接表分别受 64 KiB 和 16 KiB 上限约束，也受本次 `maxBytes` 约束。超限链接保留可见文字，相关回执标记为 `truncated`。[Markdown 展开与字节边界](../../plugins/agent-tools/web-tools/src/html-to-markdown.test.ts)

验收使用临时真实 Git 仓库、内置 TypeScript 服务及 stdio MCP 服务。[Git](../../plugins/agent-tools/workspace-tools/src/git-history-tools.test.ts) · [LSP](../../plugins/agent-tools/workspace-tools/src/lsp-tools.test.ts) · [网页](../../plugins/agent-tools/web-tools/src/html-to-markdown.test.ts) · [MCP 协议](https://modelcontextprotocol.io/specification/2025-11-25/server/prompts)

### XI · Skills

发现优先级为项目 `.kernelbrand/skills`、项目 `.agents/skills`、用户 `.agents/skills`、实例及内置技能。支持开放标准的 `name + description`、多行 YAML、列表、元数据及原有 本项目 字段。项目级技能默认是外部观察。Owner 可通过 CLI 的 `--skill-grants` 提供按文件路径及 SHA-256 绑定的授权，Daemon 使用工作区扩展配置 `workspace_skill_grants_json`。修改正文后旧摘要失效。技能声明的工具限制与宿主权限取交集。[开放规范](https://agentskills.io/specification) · [加载与授信测试](../../packages/sdk/src/open-skill-compat.test.ts)

CLI 和 Owner 私聊 WebChat 支持 `/<skill-name> 参数`。用户直调与模型激活分别受 `user-invocable` 和 `disable-model-invocation` 控制。激活结果列出可用的相对资源。通过 `agent.read_skill_resource({packageId,path})` 按需读取二级材料；读取时重查目录边界、可见性、激活状态和授权。七项通用技能覆盖代码工程、研究综合、架构审查、根因调试、并行规划、技能与扩展创作、核验交付。[技能目录](../../plugins/skills-and-mcp) · [CLI 联合验收](../../apps/daemon/src/open-skill-cli.test.ts) · [WebChat 验收](../../apps/daemon/src/webchat-skills.test.ts)

## 恢复时各层如何对账

| 发生的事件 | 恢复依据与使用方可见结果 |
|---|---|
| 父会话给子 Agent 发来两封信 | 收件箱保存消息 ID 和原始顺序。进入模型请求后记录 `enteredRequestAtMs`，后续步骤沿用已接纳的上下文。模型首步被拒时，两封信保持待收。冷恢复还要复核直接父会话、当前授权和来源事件。[收件箱验收](../../apps/daemon/src/subagent-mailbox.test.ts) |
| 两个子任务修改同一个父工作区文件 | 各自的 `changeSetId` 记录分离时的文件基线。批准第一份后，第二份应用前会发现父文件摘要已变化，返回冲突并保留第一份修改。[并行工作树验收](../../apps/daemon/src/continuable-subagents.test.ts) |
| 两个宿主同时看见到期日程 | SQLite 根据日程 ID、修订号和当前领取令牌原子更新。只有领取方可以结算该次投递。宿主重新打开实例后，从持久化的到期时间继续处理。[SQLite 领取与结算](../../packages/storage/src/kernel/sqlite/schedule-queries.ts) |
| 提问挂起后，Owner 改变了工作区或被引用的文件 | 恢复时对照检查点记录的工作区身份和文件摘要，在实际模型出站前重验权限。旧记录如含文件内容，必须能核实其来源和摘要才可回放。[交付物与恢复测试](../../packages/agent-runtime/src/deliverables-and-mentions.test.ts) |

## 放行与复验

在仓库根目录运行 `pnpm verify:boundaries`、`pnpm build`、`pnpm typecheck`、`pnpm test:local` 及 `pnpm verify:composition-browser`。供应商公共入口使用 `pnpm --filter @kernelbrand/model-providers test:entrypoints`。复验 Owner 场景时，可在已配置模型的 CLI 中输入 `/codebase-architecture-review @packages/agent-core/src/kernel/turn-runtime.ts`；浏览器场景验证定时投递、跨重启答复、Token 与交付物在刷新后的可见性。真实付费供应商的发布门禁与凭据要求沿用上一阶段的说明。

