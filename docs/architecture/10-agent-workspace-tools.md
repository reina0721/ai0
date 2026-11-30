# Agent 工具的执行边界与行为验证

后续的子智能体、调度与用量、扩展工具及开放 Skills 已纳入[第十一章实施与验收](11-agent-continuity-skills.md)。

Agent、独立 CLI 和 Console 使用工作区扩展注册的同一组工具。运行目标从宿主入口确定。会话、主体、受众与实例随执行上下文传递，工具参数只描述本次操作。Owner 管理请求通过网关鉴权。工作区扩展默认关闭，配置根目录后提供导航与读取，写入与终端分别受扩展设置控制。

| 批次及能力 | 借鉴的实现与本项目采用的机制 | 实现与回归用例 |
|---|---|---|
| 一 · 子 Agent 信箱 | [AIRI 会话编排](https://github.com/moeru-ai/airi/blob/3c360cbd6226907e05f183e3c5e962557fd41dbe/packages/core-agent/src/runtime/chat-orchestrator-runtime.ts)按会话管理待处理输入。[Codex 输入队列](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/input_queue.rs)将输入交付与模型请求边界关联。本项目 在下一步请求接纳新消息，并向发送方记录接纳时间。 | [后台任务](../../packages/agent-runtime/src/subsystems/composed-background-tasks.ts) · [运行时测试](../../packages/agent-runtime/src/agent-runtime-dip.test.ts) · [信箱浏览器测试](../../apps/console/tests/subagent-mailbox.spec.ts) |
| 一 · 审批恢复 | 延伸 本项目 已有的 StepJournal 和 Owner 决策接口。SQLite 按创建时间、检查点 ID 稳定分页，游标绑定实例、目标和会话。列表只读取待办摘要。 | [查询](../../apps/daemon/src/pending-approvals.ts) · [重启与目标隔离](../../apps/daemon/src/pending-approvals.test.ts) · [变更审批重启](../../apps/daemon/src/workspace-approval-review.test.ts) |
| 一 · 动态契约归档 | [AIRI 插件宿主](https://github.com/moeru-ai/airi/blob/3c360cbd6226907e05f183e3c5e962557fd41dbe/packages/plugin-sdk/src/plugin-host/core.ts)将声明、挂载和权限生命周期分开。本项目 保存注册时的规范化身份，由当前宿主裁定在线权限。 | [契约目录](../../packages/extension-core/src/subsystems/extension-contract-directory.ts) · [SQLite 适配](../../apps/daemon/src/runtime-storage-ports.ts) · [归档测试](../../apps/daemon/src/contract-archive.test.ts) |
| 一 · MCP 分页 | 按 [MCP 分页契约](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination) 和 [Go SDK 客户端](https://github.com/modelcontextprotocol/go-sdk/blob/main/mcp/client.go)的迭代方式惰性获取下一页。调用方可在匹配 schema 后停止，探测与桥接则遍历整个目录。 | [共享迭代器](../../packages/sdk/src/mcp-pagination.ts) · [迭代器测试](../../packages/sdk/src/mcp-pagination.test.ts) · [CLI 与 daemon 集成测试](../../apps/daemon/src/carrier-projections.test.ts) |
| 二 · 长结果续读 | [OpenCode truncation](https://github.com/anomalyco/opencode/blob/v1.2.13/packages/opencode/src/tool/truncation.ts)将长工具结果保存在模型单步上下文之外。本项目 保存投影后的内容，以作用域、污点和来源引用约束逐页续读与撤销。 | [压缩与分页](../../packages/agent-core/src/subsystems/context-compactor.ts) · [持久化](../../packages/storage/src/kernel/sqlite/artifact-queries.ts) · [重启与遗忘测试](../../apps/daemon/src/tool-result-artifacts.test.ts) |
| 二 · 多文件编辑 | [VS Code WorkspaceEdit](https://code.visualstudio.com/api/references/vscode-api#WorkspaceEdit)统一表示文本与文件操作。[Codex 补丁执行](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/apply-patch/src/lib.rs)提供明确的应用结果。本项目 增加基线复核、工作区写锁、落盘日志与逆序恢复。 | [变更计划](../../plugins/agent-tools/workspace-tools/src/workspace-change-plan.ts) · [事务](../../plugins/agent-tools/workspace-tools/src/workspace-transaction.ts) · [故障注入](../../plugins/agent-tools/workspace-tools/src/workspace-transaction.test.ts) |
| 三 · 交互终端 | [Codex PTY](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/utils/pty/src/lib.rs)与 [OpenCode Node PTY](https://github.com/anomalyco/opencode/blob/8caa5125adb979bca8120741331195a22c82feb9/packages/core/src/pty/pty.node.ts)提供进程句柄、输入输出与调整尺寸的抽象。本项目 给宿主与 Docker 会话共用归属检查、游标和回收逻辑。 | [进程后端](../../plugins/agent-tools/workspace-tools/src/terminal-process.ts) · [会话生命周期](../../plugins/agent-tools/workspace-tools/src/terminal-sessions.ts) · [真实后端测试](../../plugins/agent-tools/workspace-tools/src/terminal-sessions.test.ts) |
| 三 · 语言服务 | [OpenCode LSP 客户端](https://github.com/anomalyco/opencode/blob/v1.4.0/packages/opencode/src/lsp/client.ts)通过 JSON-RPC 初始化服务器并同步文档。[TypeScript Language Server](https://github.com/typescript-language-server/typescript-language-server/blob/bd67fe306b97e4e8bbb1660c1d4d6a35a04fde61/src/commands/tsserverRequests.ts)将请求交给 TypeScript 服务处理。本项目 随插件提供 TS/JS 服务器，通过标准 LSP 查询固定版本编译器的语法及语义诊断。 | [适配器与客户端](../../plugins/agent-tools/workspace-tools/src/lsp-tools.ts) · [TypeScript 服务器](../../plugins/agent-tools/workspace-tools/src/lsp-ts-server.ts) · [双文件导航与诊断](../../plugins/agent-tools/workspace-tools/src/lsp-tools.test.ts) |

## 开发工作区

在 Console 的「插件与扩展」启用工作区环境工具箱并设置工作区根目录。「调试与系统 → 开发工作区」会显示已启用的操作。代码导航使用从 1 开始的行号与 UTF-16 列号。宿主终端直接对配置的工作区操作。Docker 使用已安装的镜像和独立工作副本。停止容器并预览后，用户可以逐文件核对差异，再确认写回。其他程序可观察到多文件提交的中间态。恢复遇到外部编辑会报告冲突路径并保留日志。[工作区配置与 Docker 测试夹具](../../plugins/agent-tools/workspace-tools/README.md)

独立 CLI 的交互审批会显示挂起的工具调用。工作区写回会按原会话取出已保存的差异，收到明确批准才恢复。无交互输入的单次命令遇到审批返回退出码 2。Console 的待办可从数据库读取，在模型离线时也能查看。[CLI 验收](../../apps/daemon/src/cli-tool-approval.test.ts) · [浏览器从诊断到确认写回](../../apps/console/tests/workspace-developer.spec.ts)

## 四 · 多轮历史、压缩与溢出恢复

CLI 与 WebChat 在结算时保存模型可见的用户消息、助理消息及工具调用与投影回执。WebChat 回放前核对渠道、线程、主体、受众和投递回执。回放使用实际送达的回复前缀，撤回或失去授权的来源退出后续请求。分支摘要绑定锚点和覆盖的检查点，原节点继续用于审计。[生产入口回归](../../apps/daemon/src/hosted-model-providers-e2e.test.ts) · [作用域与分支测试](../../packages/agent-runtime/src/session-surface-projection.test.ts)

每步按供应商窗口估算提示、工具、媒体和输出预留。窗口紧张时先裁剪较早的工具回执，再压缩历史。首次请求在任何公开增量之前遭遇上下文超限时，可用更小输入重试当前步骤一次。调向沿用已接纳的快照，前步已执行的工具沿用结算记录。[压缩与重试测试](../../packages/agent-core/src/context-compaction-overflow.test.ts)

迁移先读取兼容格式，再从已核实的事件、线程、受众、步骤日志及交付记录回填旧 WebChat 文本。旧检查点的原始工具 JSON 用于审计。测试夹具由提交 `d14b346` 的 SQLite schema 生成。[上一版本数据库迁移验收](../../apps/daemon/src/legacy-harness-migration.test.ts)

## 五 · 在途调向、提问与恢复

对在途 WebChat 运行提交 `POST /api/channel-runs/:id/steer`，新约束从下一模型步骤生效。原运行的 `/inputs` 接受 `followup`、`steer`、`inject`。跟进创建后续话轮，注入携带宿主来源及污点，空闲时进入队列。重复调用计数、工具截止时间和分批派发的污点检查在执行时生效。[会话调向](../../packages/agent-runtime/src/steering.test.ts) · [运行时守卫](../../packages/agent-core/src/agent-bindings.test.ts)

当 `agent.ask_user` 提出问题，Owner 在 CLI 终端或 Console 待办回答。SQLite 保存问题、稳定选项 ID、原作用域、已结算回执和恢复决策。相同回答可以重试，冲突答案返回冲突。在 WebChat 中，恢复的回复沿用原运行及投递回执。Owner 确认计划后，后续命令仍走各自的审批流程。[重启与并发答复](../../apps/daemon/src/channel-interactions.test.ts) · [Console 问答](../../apps/console/tests/runtime-approvals.spec.ts)

Owner 可对已结算检查点提交 `POST /api/admin/v1/runtime/compensations/:checkpointId`，请求体包含原 `sessionId` 和 `confirm: true`。宿主核实来源、工具身份和当前授权，按逆序调用已实现的补偿，记录每项结果。结果不确定的调用保留待对账状态。[补偿实现](../../apps/daemon/src/compensate-checkpoint.ts) · [重复提交验收](../../apps/daemon/src/harness-settlement.test.ts)

## 六 · 后台作业和会话上下文

如需在 WebChat 使用宿主命令，在 Console「插件与扩展」中启用「工作区环境工具箱」及其 `agent.tool_provider` 权限，设置 `workspace_root`，打开 `enable_command_execution`，再在 `owner_webchat_tools` 填入 `workspace.run_command`。同一字段可用英文逗号分隔多个完整工具名，例如 `workspace.run_command, workspace.list_directory`。留空保持原有只读授权。保存后，从当前实例的正式环境打开 Owner 私聊 WebChat，并使用 `direct_inline` 路由。模型发起命令时，在 Console「待办」审批这一次命令。命令返回的作业可在原 WebChat 会话中查询或等待。双速模式的 W1 继续使用只读权限。[WebChat 调向、重启恢复、后台命令审批与投递回执验收](../../apps/daemon/src/webchat-workspace-jobs.test.ts)

启用命令后，已获准的 `workspace.run_command` 可用 `runInBackground: true` 启动作业并返回 `jobId`。在同一实例、目标环境和会话内，Agent 可用 `agent.list_jobs`、`agent.read_job`、`agent.wait_job` 或 `agent.cancel_job` 处理作业。运行期间保留最近 256 KiB，结算后保留最近 64 KiB。关闭 Owner 会话资源可调用 `POST /api/admin/v1/runtime/sessions/:sessionId/close`，作业、终端和语言服务器按完整作用域清理。Daemon 重启后仍可查询状态、已结算的输出尾部和模型消费游标。已退出宿主的未结算作业显示为中断，仍由另一个宿主执行的作业显示为运行中。Console 的「子代理与任务 → 后台作业」按会话 ID 查看状态和剩余输出，使用独立观察游标。 [作业实现](../../packages/agent-runtime/src/subsystems/background-jobs.ts) · [归档测试](../../apps/daemon/src/background-job-archive.test.ts) · [浏览器和 API 验收](../../apps/console/tests/background-jobs.spec.ts)

启用工作区扩展后，从根目录发现 `AGENTS.md`，缺少时读取 `CLAUDE.md`。访问文件时也会读取关联目录的指令。文件内容默认以不可信观察进入模型请求。Owner 可在 `trusted_workspace_instruction` 中配置包含规范根路径、根指令文件名和 SHA-256 的 JSON 对象。只有内容仍与授权摘要一致的根指令会进入 `developer_frame`。 [指令发现](../../plugins/agent-tools/workspace-tools/src/workspace-instructions.ts) · [宿主授权](../../apps/daemon/src/workspace-instruction-grant.ts)

`agent.search_sessions` 通过 FTS5 查找当前主体获准访问的对话检查点。使用 `agent.read_session_snapshot` 读取对应文本，查询和读取按相同的实例、目标和受众约束裁决。 [检索与范围测试](../../packages/storage/src/session-search.test.ts)

独立 CLI 默认只在进程内保留对话。要跨进程续接，在工作区之外选一个 SQLite 文件，传入 `--history-db <路径>` 和可选的 `--session <名称>`。使用同一工作区和会话名继续对话，使用不同会话名时仍可检索同一工作区中授权的历史。每次只由一个 CLI 进程打开该文件。使用 `--trust-root-instructions AGENTS.md:<SHA-256>` 授信指定版本，用 `--lsp-config <路径>` 读取受信任的 stdio 配置数组。 [CLI 验收](../../apps/daemon/src/agent-cli.test.ts)

## 七 · 命令、搜索、媒体和语言服务

`workspace.run_command` 在命令结算后返回独立的 stdout、stderr 和退出码。前台结果每路保留最多 128 KiB，超限时保留首尾并标出省略字节数。较长的投影可通过 `agent.read_tool_result` 续读。 `command_timeout_ms` 始终是硬上限。新安装的上限为 300 秒，无参命令默认 15 秒。已保存的旧工作区配置沿用既有上限和无参超时。 [非零退出与续读](../../apps/daemon/src/tool-result-artifacts.test.ts) · [配置迁移测试](../../apps/daemon/src/workspace-command-settings.test.ts)

Docker 命令在离线副本中运行，默认结束后释放副本。启用工作区写入并指定 `previewChanges: true` 可得到 `preview.changeSetId`，后台命令结算也会返回这一引用。用 `workspace.inspect_changes` 审阅差异，经明确批准后由 `workspace.apply_changes` 写回。 [真实 Docker 验收](../../plugins/agent-tools/workspace-tools/src/terminal-sessions.test.ts)

`workspace.search_files` 支持字面量、JavaScript 正则、大小写配置和匹配行上下文。ripgrep 与异步回退共享工作区路径及 `.gitignore` 规则。`workspace.read_media` 通过作用域媒体引用读取工作区内至多 5 MiB 的图片或 PDF，媒体输入取决于所选模型的能力。 [搜索测试](../../plugins/agent-tools/workspace-tools/src/workspace-execution.test.ts) · [媒体实现](../../plugins/agent-tools/workspace-tools/src/read-media.ts)

TS/JS 语言服务继续随扩展提供。Owner 可用 `lsp_servers_json` 配置受信任的本地 stdio 可执行文件及项目根标记。 `workspace.lsp_symbols` 用给定源文件选择项目并查询跨文件符号。 [配置示例](../../plugins/agent-tools/workspace-tools/README.md) · [gopls 验收](../../plugins/agent-tools/workspace-tools/src/lsp-tools.test.ts)

扩展升级时，从旧 manifest 移除 `agent.sandbox_driver@1`，清理对应 SDK 导入。Host 与离线 Docker 执行由工作区工具共享，插件继续通过 `agent.tool_provider@1` 提供自定义工具。第 12 条架构门禁根据当前契约检查 SDK 对称性，13 条架构规则都保留。[扩展兼容说明](../../plugins/agent-tools/workspace-tools/README.md)

发布前可用 `pnpm test:live-media` 验证媒体读取。通过进程环境提供 `KERNELBRAND_LIVE_MEDIA_API_KEY` 和 `KERNELBRAND_LIVE_MEDIA_MODEL`。 `KERNELBRAND_LIVE_MEDIA_PROVIDER` 默认 `anthropic`，也支持 `openai-compatible`，并接受可选的 `KERNELBRAND_LIVE_MEDIA_BASE_URL`。选择已开通工具调用、图片和 PDF 的模型。测试在只读临时工作区创建带随机图形的 PNG 和带随机验证码的有效 PDF，通过 CLI 实际调用 `workspace.read_media`，核对发出的两份媒体和模型回答。认证失败只报告 HTTP 状态。 [真实上游入口](../../apps/daemon/src/live-media-e2e.test.ts)

可用 `pnpm exec vitest run apps/daemon/src/cli-media-http.test.ts` 在无凭据时复测。该测试验证 Anthropic Messages 和 Chat Completions 的真实 HTTP 出站请求、工具回执配对与媒体内容。 [本地 HTTP 验收](../../apps/daemon/src/cli-media-http.test.ts)

## 十一 · 开放技能和附属资源

独立 CLI 和正式环境的 Owner 私聊 WebChat 都可输入 `/codebase-architecture-review @packages/agent-core/src/kernel/turn-runtime.ts`。技能正文在当前会话生效。文件提及沿用工作区读取权限。当前手册的附属资料由 `agent.read_skill_resource` 按相对路径读取。查看 [技能载体、发现顺序与授权边界](05-eight-dimension-extension-system.md#23-五类载体与配置)。

独立 CLI 可指定 `--skill-grants <JSON 文件>`，文件内容为 `[{ "path": ".agents/skills/example/SKILL.md", "sha256": "<SHA-256>" }]`。WebChat 从工作区环境工具箱的 `workspace_skill_grants_json` 读取形如 `{ "root": "<规范根路径>", "skills": [...] }` 的配置。更新技能正文后，需要用新 SHA-256 重新授信并激活。[独立 CLI 的 Git、引用、交付与用量验收](../../apps/daemon/src/open-skill-cli.test.ts) · [WebChat 授信与会话隔离](../../apps/daemon/src/webchat-skills.test.ts)

## 发布验收

| 放行点 | 可复验的依据 |
|---|---|
| 兼容升级 | 使用上一版本的数据库夹具启动新 Daemon，恢复旧审批，核对可回放的交付前缀、FTS 和撤回。[迁移用例](../../apps/daemon/src/legacy-harness-migration.test.ts) |
| Owner 工作区长任务 | 正式环境 Owner 私聊下验收调向、提问、命令审批、后台作业和原运行交付。用实际进程的非零退出码及两个输出流核对模型收到的结果。[同一 WebChat 运行的验收](../../apps/daemon/src/webchat-workspace-jobs.test.ts) |
| 宿主与工具 | Windows 和 Unix 上验证进程树终止，确认 Docker 修改通过预览批准写回，使用实际 stdio 服务器验证跨文件导航及诊断。[进程树](../../plugins/agent-tools/workspace-tools/tests/process-tree.test.mjs) · [工作区浏览器验收](../../apps/console/tests/workspace-developer.spec.ts) · [LSP](../../plugins/agent-tools/workspace-tools/src/lsp-tools.test.ts) |
| 源码和界面 | 顺序执行 `pnpm verify:boundaries`、`pnpm build`、`pnpm typecheck`、`pnpm --filter @kernelbrand/model-providers test:entrypoints`、`pnpm test:local` 和 `pnpm verify:composition-browser`。 |
| 真实上游 | OpenCode Go 探测使用 `KERNELBRAND_LIVE_OPENCODE_GO_API_KEY` 和 `KERNELBRAND_LIVE_OPENCODE_GO_MODEL`。媒体链路使用上文的模型与凭据。分别执行 `pnpm test:live-provider` 和 `pnpm test:live-media` 后完成发布验收。 |
