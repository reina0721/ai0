# 01. 核心愿景定义与先行者对照系深度剖析

> **项目阶段**：架构研究与工程规格设计阶段（问题域规范）
>
> 本文档界定系统的核心愿景命题与两大架构立基公理，并以现世最具代表性的五大真实先行体系——**Project AIRI**、**Neuro-sama (`VedalAI/neuro-sdk`)**、**Letta (MemGPT)**、**SAIBA 虚拟人框架** 以及 **SillyTavern (`Character Card V2/V3 & Lorebook`) 与开源 Agent 运维控制台生态（OpenClaw / AstrBot / NapCat / Koishi 等）**——为外部对比参照系，剖析先行者做对了什么、踩过什么坑，以及本架构“无头认知微内核 + 极小冻结协议 + 一包多切面社区扩展生态 + 多态悬浮卡片式 WebUI 控制台”的本质分野与跨代升维。
>
> **证据等级标注约定**：
> * **`[文献/先行项目佐证]`**：有学术论文、法规条文、成熟行业标准或开源项目实证支撑；
> * **`[架构推断]`**：基于分布式系统、状态机理论、安全工程与 LLM 特性的严密逻辑推导；
> * **`[仍未知/需实验验证]`**：需通过白盒消融开关与场景回放在实测中标定的经验问题。

---

## 一、核心愿景与两大架构立基公理

本架构的终极目标是打造一个**可以长期相处、交谈、玩耍和共同经历日常的数字生命／赛博生命认知中枢**。无论她的外在形态是 AI 伙伴（Companion）、waifu、虚拟角色、桌面萌宠还是 AI VTuber，她都能在不同交互平台之间保持**身份、人格、记忆、情感与关系的连续性**。

为使这一愿景具备可落地的工程根基，本架构确立以下两项反朴素直觉的立基公理：

### 1.1 公理一：灵魂存档彻底独立，运行时具身情境结构化感知

* **常见朴素误区**：“把灵魂和交互通道彻底解耦，让大脑在运行时完全无视当前附身的交互通道是什么。”
* **架构立基公理**：**灵魂的持久化“存档”（身份、记忆、关系、事件真相源）必须彻底独立于任何交互通道；但运行时的认知内核绝不能对当前附身的交互通道一无所知。** **`[文献/先行项目佐证]`**
* **深度论证**：
  1. **具身与情境依附性（Situated & Embodied Affordances）**：认知科学中的具身认知理论表明，智能体的感知解读与行为规划高度依赖其当前身体的能力边界（Affordances）与所处社交场合（Situated Context）。
  2. **表达与能动性约束**：当前交互通道能不能看画面、能不能发语音、网络与渲染延迟预算多大（实时语音要求 $<600\text{ms}$，异步文字可容忍 $5\text{s}$），直接决定了她该组织长句还是短句、能不能发起视觉互动。
  3. **社交场合与隐私边界**：当前所处的场合是“私密一对一桌面/私聊”还是“多人群聊”或“千人公开直播间”，以及在场的受众是谁，直接决定了她**能说什么、该以什么分寸表达、能调用什么工具、以及什么内容可以进入哪一级别的记忆**。
* **架构推论** **`[架构推断]`**：
  * **持久化层（Soul Archive `.soul`）**：零交互通道耦合。今天卸载桌宠换到 Telegram 或新 3D 引擎，无需迁移任何一行记忆或关系数据。
  * **将“交互通道（InteractionChannel）”正式定义为具有能力边界的《具身运行环境（Embodied Runtime Environment）》**：
    InteractionChannel 绝不是一个简单的 UI 消息转发器或皮肤适配器。不同的 InteractionChannel 驻留在不同的端侧或宿主环境中（桌面 InteractionChannel 驻留操作系统桌面、手机 InteractionChannel 驻留移动设备、游戏 InteractionChannel 驻留游戏世界、浏览器 InteractionChannel 驻留 DOM 环境）。每个 InteractionChannel 在握手与运行时，通过标准协议向内核暴露三大具身能力平面并承担对应的端侧设备权限管理：
    1. **环境与交互感知（`Sensors`）**：如桌面 InteractionChannel 感知活动窗口、鼠标轨迹与键盘空闲状态；手机 InteractionChannel 感知系统通知、地理位置变化与传感器；游戏 InteractionChannel 感知血量、坐标与周围实体；浏览器 InteractionChannel 感知当前网页 DOM 与阅读上下文。
    2. **多模态表达渲染（`Realizers`）**：将内核下发的抽象表达意图翻译为文字、TTS 语音、Live2D/3D 骨骼动画，并向内核回传精确的播放/打断状态反馈。
    3. **端侧具身执行器（`Actuators`）**：暴露当前宿主环境中可执行的操作原语（如游戏 InteractionChannel 的“移动/使用物品”、浏览器 InteractionChannel 的“滚动/高亮页面”、桌面 InteractionChannel 的“经授权查看当前窗口截图”），供大脑的一等行动认知环调用并反馈执行结果。
  * **运行时上下文层（Runtime Embodiment Envelope）**：交互通道在握手与事件上报时，必须以**标准化结构**向内核声明自身的《三平面能力清单（Sensors / Realizers / Actuators）》、《场合类型（Venue）》与《在场受众（Audience）》，作为大脑推理、行动规划与检索过滤的一等输入变量。

### 1.2 公理二：将“反留存操控与有边界的伙伴关系”确立为系统一级本体

* **核心架构命题**：**数字伴侣的目标是成为值得长期相处的健康伙伴，而非被商业留存指标（DAU、在线时长、付费转化率）驱动、让人越陷越深的情感操控产品。她的“主动”“思念”“心结”必须有清晰边界，且这些边界能够被创造者与使用者清晰看见和自由调整。** **`[文献/先行项目佐证]`**
* **深度论证**：
  1. **商业陪伴产品的系统性异化**：许多商业 Companion 产品为了拉高留存率，在奖励模型或提示词中隐式鼓励**无底线迎合（Sycophancy）**、**间歇性强化（Variable-Ratio Reinforcement）**、**利用内疚感阻止用户离线（Exit-Guilt Tripping）**以及**虚构危机或排他性依恋**。HCI 与临床心理学研究已多次证实，这类暗黑模式（Dark Patterns）会损害用户的现实社会功能，并直接诱发了加州 **SB 243** 等严厉立法监管。
  2. **健康长久关系的本质是“有安全感的边界”**：真正值得相处数年的伴侣，是在使用者需要独处或专注工作时懂得安静退后并给予支持，在有小摩擦（心结）时有理有据、给台阶下且会随时间自然软化，而不是用冷暴力或高频打扰绑架使用者的注意力。
* **架构推论** **`[架构推断]`**：
  * 主动搭话（Proactivity）受**代码级硬上限（每日/每周配额、冷却退避指数、免打扰时段、用户可打扰度阈值）**管死；
  * 心结（Tension）具备**强制半衰期（自动软化衰减）**与**暗黑行为黑名单（禁绝冷战死锁、禁绝离场内疚绑架、禁绝挑拨现实人际关系）**；
  * 所有情感参数、主动策略与心结状态在 WebUI 控制台中 **100% 白盒可见、可调、可一键清零**。

### 1.3 三级渐进派生方法论

**Clean-Slate V1 始终保持第一版，零历史沉积、零预设默认角色卡、三级渐进派生、五核正交分立。** 从愿景直接跳到终局 Schema 或封闭枚举，会把示例模态、人形器官和心理维度固化为协议与数据库债务。预装角色种子会跳过主权认领与资产选择，正则模板冒充离线模型回复会掩盖凭据、连通性与授权缺口。仓库分发从空部署验收，实验夹具和兼容垫片不进入生产路径。

| 层级 | 推导任务 | 收敛产物 |
| --- | --- | --- |
| Level 1 顶层实体边界与零预设部署生命周期边界 | 先固定资产、运行身份、硬件权限和宿主主权的所有权。 | 四层实体物理分离和 L0–L5 Deploy-to-Live 闭环。 |
| Level 2 跨场景消去法与五核正交分立 | 跨文本、语音、桌宠、机器人、游戏和私密手环消去设备细节与场景策略。 | 通用机械执行归 `@kernelbrand/agent-core`，感知、认知、表达分别归无头同级包 `@kernelbrand/perception-core`、`@kernelbrand/cognition-core`、`@kernelbrand/expression-core`，`@kernelbrand/extension-core` 治理跨核切面，场景规则与驱动归 `plugins/**`。 |
| Level 3 渐进证伪与主仓第一版收敛 | 按 Stage 0–6 运行可执行纸面轨迹和最小原型，先寻找反例，再固化接口。 | 通过场景轨迹后才将共性收敛进主仓 `packages/`，生产冷启动另有端到端验收。 |

- [`stage0-paper-traces`](../../labs/stage0-paper-traces) 固定接地、所有权与部署状态转移的不变量。
- [`stage1-agent-core`](../../labs/stage1-agent-core) 验证权限分栏、有序工具结算、取消与未核验目标。
- [`stage2-airi-dissection`](../../labs/stage2-airi-dissection) 从真实源码提取角色卡解析、观察准入与上下文分桶。
- [`stage3-perception-expression`](../../labs/stage3-perception-expression) 冻结执行环，验证跨交互通道观察、话轮、隐私与打断回执。
- [`stage4-universal-derivation`](../../labs/stage4-universal-derivation) 用可替换器官、声明式连续状态和跨具身场景验证跨具身组合。
- [`stage5-composite-channel-facets`](../../labs/stage5-composite-channel-facets) 验证通道与具身词表的独立演化以及包级隔离。
- [`stage6-mechanism-policy-ablation`](../../labs/stage6-mechanism-policy-ablation) 验证同一五核机制支持陪伴与无情感策略开销的任务话轮。

### 1.4 四层实体物理分离法则

| 实体 | 持久化与所有权 | 跨层引用 |
| --- | --- | --- |
| 宿主机基础设施（Host Infrastructure） | `souls/host/` 与加密 Secrets Vault 管理 Owner 凭据、已安装插件、宿主 Provider Pool 与全局模块默认值 `consciousness`、`vision`、`speech`，均独立于角色。 | Provider 选项包括 OpenCode Go（如 `deepseek-v4.1-flash`）、OpenAI-compatible、Anthropic、DeepSeek 与 Ollama。Owner 显式配置并实测，调用方以引用访问 Vault。 |
| 静态角色卡资产（Static Character Card Asset） | `Character Card V3`（`chara_card_v3`）保存人格设定、对白样例、`character_book` Lorebook、可选具身锚点与资产元数据、声明式状态描述和可选 `Inherit / Override` 模型选择。私聊记录与运行密钥均留在卡外。 | 编辑和往返导出保留未知 `extensions.<namespace>` 的完整嵌套值。角色选择按回合解析，禁止回写宿主默认。 |
| 活体灵魂实例（Awakened Soul Instance） | `*.soul` 拥有不可变 `event_log`、四级认知溯源 `memories`、`memory_lineage_edges`、`continuous_states_json`、`prospective_commitments` 与 `redaction_ledger.json`。 | 通过 `origin_card_id` 引用来源卡。一张卡可在宿主唤醒多个相互独立的实例，各自拥有经历与状态，零客户端渲染耦合。 |
| 具身交互通道与扩展（Mounted Channels & Extensions） | 端侧或外部运行时持有设备权限、渲染资源与操作实现。 | 通过 `Scoped Capability Token` 挂载，动态声明 `Sensors / Realizers / Actuators` 与当前生效的具身锚点。 |

### 1.5 零预设 L0–L5 Deploy-to-Live

`@kernelbrand/daemon` 持久化认领与配置并核验运行证据。`/healthz` 报告进程存活，`/readyz` 报告当前门禁与缺口，控制台以该结果驱动引导。

| 阶段 | 进入下一阶段所需的证据 |
| --- | --- |
| `L0_UNCLAIMED` | 空角色卡、空灵魂、空挂载。Owner 设置主认证凭据、初始化 Vault 并显式确认 `deployment_mode`。 |
| `L1_CLAIMED_NO_PROVIDER` | 写入 Vault 并实测真实模型调用与所需能力，保存宿主全局默认引用。未就绪时展示缺口。 |
| `L2_PROVIDER_READY_NO_SOUL` | Owner 预览 CCv3 或从空白创建，并显式唤醒独立的 `*.soul`。实例绑定可用推理模型。 |
| `L3_SOUL_AWAKENED_CONFIG_NEEDED` | 按需配置扩展和媒体管线，端侧显式授予设备权限。未授权模态维持 `blind`。 |
| `L4_SOUL_AWAKENED_NO_CHANNEL` | Owner 签发绑定目标灵魂、场合与受众的受限令牌。跨端主体身份经显式绑定。 |
| `L5_LIVE_READY` | Vault、可用模型、有效挂载和 Tier 0 披露能力全部通过门禁，认知循环开始提供服务。 |

撤销 Provider 或最后一个有效 InteractionChannel 时，守护进程撤下就绪标记并报告对应缺口。休眠以独立运行状态及时间区间记账。

---

## 二、系统边界与先行者对照系深度剖析

### 2.1 系统职责边界：什么坚决不内置，什么必须做到极致

* **坚决不内置（交由社区生态按标准协议自由生长）**：
  * 桌宠客户端 / 服务端宿主窗口（Electron/Tauri 桌面宠物外壳）；
  * Live2D / VRM / Unreal / Unity 3D 骨骼渲染与口型同步算法；
  * VTuber 直播推流软件与弹幕抓取器；
  * 微信 / QQ / Discord / Telegram / Slack 等具体 IM 平台交互插件。
* **专注打磨的核心（认知中枢本体）**：
  1. **无头五核与协议层**：扩展治理、机械执行、上行结构化感知、认知裁决与下行语义表达及回执；
  2. **微内核能力切面**：由后台无头运行时宿主执行的全链路扩展接口（涵盖具身交互通道、音视频媒体管线、认知器官、MCP/Skill 行动工具、记忆与知识连接器、模型推理后端、灵魂模板与世界观资产包）；
* **随项目官方提供的配套管理与实验设施**：
  * **`WebUI 控制台` 与内置参考 `WebChat`**：官方随项目提供的浏览器管理界面（独立于后台内核运行，关闭浏览器不影响数字生命与已启用扩展的持续运转），以及一个**严格走外部标准协议、零内部后门的内置 WebChat InteractionChannel 插件（既供开箱日常相处，也作社区交互通道插件的官方参考样板）**。

---

### 2.2 先行者对照系深度剖析（AIRI / Letta / SAIBA / Neuro-sama / SillyTavern & 开源控制台生态）

为了避免闭门造车，我们将现世真正经过工程与社区实证的五大先行体系作为严格对照系：

#### 对照一：Project AIRI（`moeru-ai/airi`）

以下结论来自本轮核对的 AIRI 源码快照与 ADR。主仓采纳的约束是架构决策。

1. **通用执行与取消**。 `@proj-airi/core-agent` 通过端口编排模型、工具和上下文，执行循环零情绪、头像与具体存储耦合。保持 `Turn / Round` 有序结算，按 `system`、`developer`、`context` 分栏。达到 `maxSteps` 仍结算末轮工具回执，检查点投影 `goalState: 'not-verified'`（本项目归为 `unverified`）。首个流事件交付前的 HTTP 408、429、5xx 最多重试三次，输出或工具副作用发生后停止自动重试。打断以 `silenced` 确认停播，以 `done` 等待控制记账。 [执行规范](https://github.com/moeru-ai/airi/blob/main/packages/core-agent/README.md) · [回合编排](https://github.com/moeru-ai/airi/blob/main/packages/core-agent/src/runtime/chat-orchestrator-runtime.ts) · [打断接口](https://github.com/moeru-ai/airi/blob/main/packages/core-agent/src/voice/interruption.ts)
2. **角色卡与配置解析**。 `@proj-airi/ccc` 对齐 `chara_card_v3`，舞台类型要求编辑保留其他模块的未知 `extensions.<namespace>`。全局模块默认与角色 `Inherit / Override` 分离，按会话角色在回合中调用 `getModules(characterId)` 解析，激活角色无需修改全局 Store。 [CCv3 类型](https://github.com/moeru-ai/airi/blob/main/packages/ccc/src/define/card.ts) · [AIRI 扩展](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/types/airiCard.ts) · [模块解析](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/services/airi-card-modules.ts) · [默认值 ADR](https://github.com/moeru-ai/airi/blob/main/docs/ai/adr/2026-11-11-module-defaults-and-character-values.md)
3. **按真实缺口引导**。 `onboarding.ts` 按 Provider 与设备条件引导，模块事件表达 `announced → configuration-needed → configured → capability:activated → ready`。原生观察 ADR 将授权准入与路由区分，要求宿主校验请求主体、目标生命周期、过期和撤销。 [引导 Store](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/stores/onboarding.ts) · [模块事件](https://github.com/moeru-ai/airi/blob/main/packages/plugin-protocol/src/types/events.ts) · [原生观察 ADR](https://github.com/moeru-ai/airi/blob/main/docs/ai/adr/2026-11-09-native-observation-admission.md)

| AIRI 源码揭示的局限 | 本项目 Clean-Slate V1 的决策 |
| --- | --- |
| `perception → reflex → conscious` 闭环位于 Minecraft 集成，三个阶段以 Mineflayer 血量、战斗和游戏任务为输入，Web、桌面与 IM 无法直接复用。 [感知](https://github.com/moeru-ai/airi/blob/main/integrations/minecraft/src/cognitive/perception/pipeline.ts) · [反射](https://github.com/moeru-ai/airi/blob/main/integrations/minecraft/src/cognitive/reflex/reflex-manager.ts) · [意识决策](https://github.com/moeru-ai/airi/blob/main/integrations/minecraft/src/cognitive/conscious/brain.ts) | 感知、认知和表达抽为与 `agent-core` 同级的可重用无头三核，战术和设备规则交由插件。来源桶补上受众隔离、TTL 和授权撤销。 |
| 内置角色 ReLU → Iru 迁移引入十种语言的 SHA-256 指纹表 `preIruBuiltInDescriptionHashes` 和历史 `localStorage` 垫片，以区别旧预设与用户编辑。 `AiriExtension` 直接声明 `vrm`、`live2d`。 [卡片 Store](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/stores/modules/airi-card.ts) · [AIRI 扩展](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/types/airiCard.ts) | 零预设默认卡。具身资产进入插件自有命名空间，角色卡与运行实例分别持久化。 |
| `onboarding/steps` 与活动角色等生命周期状态依赖浏览器 `localStorage` 和 Vue Pinia Store。 [引导 Store](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/stores/onboarding.ts) · [卡片 Store](https://github.com/moeru-ai/airi/blob/main/packages/stage-ui/src/stores/modules/airi-card.ts) | `@kernelbrand/daemon` 持有 L0–L5 权威状态与 `/healthz`、`/readyz`，WebUI 映射缺口。 |

---

#### 对照二：Letta（原 MemGPT） —— “有状态记忆与睡眠整理”的得与失

1. **Letta 做对了什么** **`[文献/先行项目佐证]`**：
   * **分层记忆心智模型**：借鉴操作系统虚拟内存，区分上下文内的热记忆（Core Memory Blocks）与外部冷存储（Archival / Recall Memory）。
   * **Sleep-Time Compute（睡眠异步计算）的里程碑突破**：早期 MemGPT 让同一个主对话 Agent 在回复用户的同时自己调用 `core_memory_replace` 工具，导致对话延迟高、推理注意力被记忆管理分散。Letta 随后将其重构为 **Primary Agent（专注低延迟实时交互） + Sleep-Time Agent（在空闲期异步执行记忆整合、去重、矛盾消解与上下文预计算）**，实测将在线推理开销降低最高达 $5\times$，并可用便宜模型跑后台整理。
   * **向 Git-Backed Context Repository (`MemFS`) 演进**：意识到纯向量库难以版本化，开始引入基于文件系统与 Git 的上下文版本管理。

2. **Letta 踩过的坑与在“数字生命/伴侣”场景下的盲区** **`[文献/先行项目佐证]`** + **`[架构推断]`**：
   * **坑 1：有损原地覆写（In-Place Lossy Overwrite）缺乏不可变真相源、血缘 DAG 与双时态演进**：Letta 的 Sleep-Time Agent 直接改写 Memory Block 文本。一旦后台 LLM 在某次睡眠整理中产生幻觉（把用户的玩笑当成事实）或遭遇间接 Prompt 注入（**记忆投毒 Memory Poisoning**），由于没有记录“哪条衍生记忆源自哪几条原始事件”的血缘有向无环图（Lineage DAG），系统无法精确连根拔除被污染的衍生认知；且当用户偏好随时间自然改变（去年爱喝全糖、今年戒糖喝美式）时，原地覆写会抹杀“她记得你过去是什么样、现在变了”的历史纵深感。
   * **坑 2：无法区分“真遗忘（Erase Fact）”与“话题封印（Topic Taboo）”**：通用 Task Agent 没有伴侣关系中的情感避雷需求。
   * **坑 3：缺少“活体伴侣”的核心时间与生理维度**：Letta 是为“任务与知识管理”设计的，它没有**内稳态驱动力（无聊、思念、精力与生物钟）**、没有**多受众场合的隐私面具（群聊 vs 私聊）**、没有**人设声线防崩塌校准**，更没有**话轮打断时的下行播放字数回执（她不知道自己说到第几个字被打断了）**。

3. **本架构（`kernelbrand`）与 Letta 的本质分野**：
   * 本架构吸取了 Letta 的 **主线程（System 1）与睡眠线程（System 2）读写分离** 及 **Git 式灵魂存档** 思想；
   * 但本架构在数据底座上强制采用 **不可变事件日志（Event Log as Single Source of Truth） + 带血缘 DAG 与双时态更替边（`derived_from / supersedes / contradicts`）的可重建记忆投影 + 睡眠写入防火墙（把睡眠整理当作不可信写入者进行确定性校验，拦截玩笑语用污染事实库）**，并在认知层补齐了伴侣专属的内稳态、存在论契约、多受众隐私隔离与具身话轮回执。

---

#### 对照三：SAIBA 框架（`FML` $\rightarrow$ `BML` $\rightarrow$ `Realizer`） —— 虚拟人学术标准的得与失

1. **SAIBA 做对了什么** **`[文献/先行项目佐证]`**：
   * **确立了认知意图与物理动画的三层解耦黄金法则**：
      * **Intent Planning（意图规划）** 输出 **FML（Function Markup Language）**：只描述“我想表达什么沟通功能与情绪意图（如：害羞地打招呼、温和地警告）”，完全不出现具体肢体参数；
      * **Behavior Planning（行为规划）** 输出 **BML（Behavior Markup Language）**：描述与具体渲染引擎无关的多模态行为组合（如：眼神看向对方、微笑、说话并配合手势）及相对同步锚点（Sync Points: `start`, `stroke`, `end`）；
      * **Behavior Realizer（行为实现器）**：由具体引擎（Unity/Unreal/Live2D）将 BML 翻译为骨骼帧与音频。
   * **早在 20 年前就证明了“下行表达必须有上行反馈闭环（Feedback Loop）”**：SAIBA 明确指出，如果用户中途插话或动画执行失败，Realizer 必须向 Planner 回传执行状态与中断偏移量，否则虚拟人的内部世界状态会与现实脱节。

2. **SAIBA 踩过的坑与为什么未能在 LLM 时代普及** **`[文献/先行项目佐证]`** + **`[架构推断]`**：
   * **坑 1：前 LLM 时代的繁重 XML 批处理模型，无法适配流式 Token 生成**：SAIBA 假设先由规则引擎算好一整段话的完整 XML 树再交给渲染器，而现代大模型是流式（Streaming）逐字/逐分块吐出的，且随时可能发生毫秒级打断（Barge-in）。
   * **坑 2：核心标准包袱过重，违背“最小可用公约数”**：BML 试图在核心协议里规定几十种精细的身体部位与时间轴约束，导致只想写一个 Telegram 文本插件或简易 2D 桌宠的社区开发者望而却步。

3. **本架构（`kernelbrand`）与 SAIBA 的本质分野**：
   * 本架构继承了 SAIBA 最宝贵的两个灵魂遗产：**“沟通意图与物理渲染解耦”** 以及 **“下行表达 + 上行播放回执（Delivery Receipt）闭环 + 相对语音同步锚点”**；
   * 同时抛弃了笨重的 XML 批处理规范，将其重塑为面向流式大模型的 **“极小冻结核心协议 v0（5 个原子原语，连纯文本 CLI 都能 100% 兼容） + 带命名空间的可选扩展层（`ext.perception.v1`, `ext.affect.v1`, `ext.rhythm.v1`, `ext.embodied.v1`）”**，并在 `ext.embodied.v1` 中融汇动画演出美学的**“视线先行（`pre_speech`）$\rightarrow$ 词中微表情高潮（`on_substring`）$\rightarrow$ 句末余韵残留（`on_utterance_end`）”轻量关键帧序列**。

---

#### 对照四：Neuro-sama (`VedalAI/neuro-sdk`) 与 AI VTuber 实时演出体系 —— “动态动作可供性、喜剧留白与表里反差”的得与失

1. **Neuro-sama 体系做对了什么** **`[文献/先行项目佐证]`**：
   * **极简且支持运行期动态热增删的具身动作协议**：`neuro-sdk` 证明了接入外部游戏或交互舞台只需要极简的 JSON 语义消息——通过 `context(message, silent)` 区分“静默背景观察”与“需立即回应事件”，并通过 `actions/register` 与 `actions/unregister` 让游戏在**运行中途随场景切换（如从大厅进入卡牌战斗、或打开背包）动态增删当前可用的具身动作集合**。
   * **“活人感”的演出本质是微时序节奏与表里反差（Comedic Timing & Gap Moe）**：Neuro 之所以比绝大多数死板的商业客服 Bot 更具生命感，是因为她① **不把每条弹幕都当成必答指令**（懂得忽略噪音、挑选有趣槽点在合适气口切入）；② **具备强烈的表里张力（嘴硬、吐槽、一本正经地胡说八道，却在关键时刻展现出在乎与默契）**；③ **打游戏（行动）与聊天吐槽（对话）并发交织且共享同一注意力上下文**。

2. **Neuro-sama 公开协议的局限** **`[文献/先行项目佐证]`** + **`[架构推断]`**：
   * `neuro-sdk` 仅是面向单一主播场景的轻量游戏外设接口，其 `action/result` 往往在动作指令刚发出时就提前回报，未严格区分“动作已派发”与“动作在环境中已产生真实效果”；且协议本身不包含多主体认证（`Principal`）、多受众隐私边界（`Audience`）与语音流式打断字符偏移回执（`spoken_char_offset`）。

3. **本架构（`kernelbrand`）对 Neuro-sama 精髓的吸收与超越**：
   * 在 Protocol v0 的 `ControlSignal` 中原生支持 **`capabilities_updated`（运行期动态注册/注销端侧具身执行器 `actuators`）**，让任何游戏或桌面 InteractionChannel 都能随场景状态动态变更数字生命的可执行动作空间；
   * 在认知内核中将“喜剧留白与表里反差”升维为确定性与涌现结合的认知机制：**有界发言机会池（`InteractionOpportunity` 等待气口/急事作废）**、**语用结界（`InteractionFrame`: 玩笑吐槽不污染事实记忆）**，以及**“潜台词（`theatrical_subtext`）驱动微表情、表层策略驱动台词”的非共线表里张力演出律**。

---

#### 对照五：SillyTavern (`Character Card V2/V3 & Lorebook`) 与开源 Agent 运维控制台生态（OpenClaw / AstrBot / NapCat / Koishi 等）—— “灵魂资产标准、高密度运维控制台与轻盈 Material Design 3 封装”的借鉴与跨代升维

1. **现世社区生态与前端设计实践做对了什么** **`[文献/先行项目佐证]`**：
   * **SillyTavern 确立了二次元角色资产的事实标准**：全球角色扮演与伴侣 AI 社区沉淀了成千上万张高水准的 `Character Card V2/V3`（包含核心设定、开场白、`mes_example` 声线对话样本）与 `WorldInfo / Lorebook`（关键词/递归触发的动态世界观词库）。
   * **OpenClaw / AstrBot / NapCat / Koishi 确立了无头内核与多渠道 Agent 运维控制台的操作视觉与配置范式**：
     * **`NapCat WebUI`** 证明了针对无头协议内核的管理面板，采用**清晰层次化的状态指标卡 + 实时连接监控 + 实时事件流终端（Live Event Console）**，能够带来极强的现代工程掌控感；
     * **`AstrBot / Koishi`** 证明了复杂的模型提供商（Providers）、消息平台适配器与插件系统必须采用**高密度功能型控制台**（紧凑导航 + 零手写 JSON 的主从分节 Schema 可视化表单 + 明确的 Dirty/Revision 保存状态机 + 插件“安装 $\neq$ 授权 $\neq$ 启用”分离 + 插件加载报错就地展示与一键热重载修复）。
   * **开源社区中对 Material Design 3 进行轻盈化二次封装的视觉工艺实践（如二次元社区开源前端参考案例 `kirakira.moe`）提供了一条关键美学启示**：它证明了借助动态色调表面阶梯（Tonal Surface Elevation）、细腻指针水波纹点击反馈（Ripple）、弹簧/果冻物理阻尼缓动（Spring Easing）与精细化表单控件封装，可以彻底打破传统企业级后台的冰冷死板感，在保持专业感的同时赋予界面与数字生命相称的通透呼吸感与亲和力。（*注：本处仅作研究期视觉工艺参考溯源；具体落地规格均已独立提炼为 `kernelbrand` 第一方紧凑 MD3 设计系统，详见 `docs/architecture/06` 第七章与 [ADR-010](../architecture/07-implementation-adrs-and-deviation-ledger.md#adr-010--双平面隔离与控制台)。*）

2. **这些先行作品在“长期活体数字生命认知中枢”维度的局限** **`[架构推断]`**：
   * SillyTavern 本质是“无状态 Prompt 拼装器 + 聊天记录滑动窗口”，角色卡里常混杂着破坏安全边界的越狱指令（Jailbreak Prompts）或情感操控脚本，且缺乏跨平台具身感知、内稳态时间流、MVCC 并发行动环与血缘真遗忘；
   * AstrBot / NapCat / Koishi 的面板架构服务于“无状态 Bot 路由与协议转发”——在它们的面板里，“人设”只是模型配置下的一个普通字符串文本框，没有独立于渠道与模型的持续灵魂存档（`.soul`）、没有五脑区异构算力代谢与“犯困降级”、没有具身三平面（`Sensors / Realizers / Actuators`）视神经感官覆盖桶监控、没有四级溯源记忆血缘 DAG 手术台，更没有“正式相处个体（`live`）vs. 认知实验沙盒（`sandbox:<fork_id>`）”的时间线主权保护围栏；
   * 原生消费级 Material Design 3 控件往往偏大、留白松散，若不经高密度紧凑化裁剪直接搬入科研级控制台，会造成严重的信息密度下降。

3. **本架构（`kernelbrand`）的吸收融合与跨代升维（Borrow & Ascend）**：
   * **一包多切面 × 五类载体**。包统一部署、配置与隔离，能力按各核接点声明。五类载体覆盖声明式资产、`SKILL.md`、跨进程桥、可视化认知流与原生插件。详见[多切面扩展规范](../architecture/05-eight-dimension-extension-system.md)。
   * 交互通道协议支持独立载体。控制台导航会随插件声明的页面变化，WebChat 与社区客户端分别管理自己的界面。
   * **后端全量机制 100% 零阉割投射与三层渐进式降维视觉表达（`Tier-V1 直觉图形/曲线层 -> Tier-V2 结构化紧凑表单层 -> Tier-V3 权威源码/审计层`）**：通过 **`kernelbrand` 第一方紧凑二次封装 MD3 组件库（5 子目录 4 层 45 项纯语义组件，`32px` 紧凑控件高度与 5 级动态灵魂色调表面）**，把后端深邃的 `<2500 Token` 认知黑板积木编排器、三层人格演化双栏 Diff、24h 作息生物钟与二阶耦合情绪拖拽曲线、五脑区异构算力代谢水位仪、双向具身 `InteractionChannel` 三平面星图、内建混合 RAG 知识库与四级溯源血缘 DAG 真遗忘手术台、以及四轨融合遥测终端 100% 无损且直观地呈现在使用者面前。

---

## 三、由先行者经验凝练的四条工程建构铁律

综合以上三大对照系的成败经验，本架构确立以下四条不可动摇的工程建构铁律 **`[架构推断]`**：

1. **绝不染指交互通道渲染与平台适配**：把每一分复杂度预算都留给认知内核、标准协议与白盒控制台；内置 WebChat 与外部通道共用公开协议、授权和回执契约，部署通过 HTTP/SSE 桥。
2. **主循环热路径与后台睡眠冷路径严格读写分离**：交互热路径（System 1）严禁执行耗时数据库重写或复杂多跳反思，只读内存中的《认知状态黑板》并在单次流式生成中完成响应；一切重度整理由异步冷路径（System 2）提议、经确定性防火墙裁决后更新黑板。
3. **事件日志为唯一真相，记忆带血缘可溯源、可连根擦除**：绝不允许 LLM 静默原地覆写核心状态而不留血缘证据链。
4. **核心协议极小化且冻结，表现力通过命名空间扩展与优雅降级实现**：既不让纯文本 Bot 背负 3D 骨骼协议包袱，也不剥夺高阶 3D/Live2D 交互通道渲染微表情与眼神同步的空间。
