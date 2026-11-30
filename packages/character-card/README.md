# @kernelbrand/character-card

处理可交换的角色资产。输入一张卡，即可在内存中校验、编辑、转换成 本项目 蓝图，或生成可再次导入的文件。宿主将实例配置、会话和记忆分开存放。[协议定义](../protocol/src/character-card.ts) · [磁盘适配器](../storage/src/subsystems/snapshot-git/blueprint-store.ts)

## 读、改、导出

```ts
import { CharacterLibrary, parseCharacterCardV3, patchCharacterCard, serializeCharacterCard } from "@kernelbrand/character-card";

const library = new CharacterLibrary();
const source = parseCharacterCardV3({
  name: "澄",
  personality: "先核对证据，再给结论。",
  extensions: { "example.voice": { pace: 1.1 } }
});
library.save("research-guide", source);
const edited = patchCharacterCard(source, { data: { name: "澄·研究员" } });
library.save("research-guide", edited);
const markdown = serializeCharacterCard(edited, { format: "markdown" });
const restored = parseCharacterCardV3(markdown);
```

`CharacterLibrary` 以稳定 ID 提供 `get`、`list`、`save` 和 `delete`。同名角色可共存，改名后沿用原 ID。每个目录默认持有自己的内存数据，读出和保存返回的对象都可独立修改。宿主可注入同步 `CharacterCardStore` 适配器，将目录映射到自己的存储空间；kernelbrand 的宿主管理 API 使用文件适配器并原子替换角色卡文件。

| 入口 | 能力 |
|---|---|
| `@kernelbrand/character-card` | 对象、JSON、带 YAML 前置元数据的 Markdown 和 UTF-8 文本字节。可读取 CCv3 3.0、支持的旧卡和 本项目 蓝图。文本导出支持 JSON 和 Markdown。 |
| `@kernelbrand/character-card/node` | 在文本编解码基础上读取 PNG 中的 `ccv3` 或旧 `chara` 元数据。`serializeCharacterCardPng(card, imageBytes)` 将卡写入已有头像，保留原图像数据和其他元数据。 |
| `@kernelbrand/sdk/character-card` | 扩展作者通过 SDK 使用可移植入口。 |

`patchCharacterCard` 返回新卡。补丁按对象键合并，显式提供的数组整体替换。编辑器只提交自己拥有的字段，原卡中的第三方命名空间、素材描述和世界书条目可以随卡往返。`parseCharacterCardV3` 负责格式校验，宿主导入策略单独调用 `sanitizeCharacterCardV3` 或 `sanitizeAgentBlueprint`。

## 来源卡与当前身份

在 Console 的角色库可以新建空白卡、审阅导入文件或编辑自己的卡。只需填写名称即可保存；核心人格预览会随字段编辑实时更新。创建实例时选择已保存的卡，同一张卡可以用于多个实例。之后在「当前实例角色卡」保存的修改只作用于该实例。

`blueprintFromCharacterCardV3` 和 `blueprintToCharacterCardV3` 连接角色卡与中立蓝图。`projectCharacterIdentity` 接受两种资产，按系统提示、描述、性格、场景生成实例的核心提示。历史后指令继续保存在角色资产中。蓝图中的聚合指令与原角色字段一致时，投影保留这些字段的顺序。用户编辑了聚合指令后，投影使用蓝图中的新值。导入旧版 Studio 蓝图模板时，编解码器将其已知工作台字段放入 `extensions["kernelbrand.studio.v1"]`。

Owner 可通过 `GET /api/admin/v1/instances/{instanceId}/export-card` 取回创建该实例时的来源卡。加上 `?view=current` 则读取该实例当前的完整角色卡。Studio 字段编辑保留用户未修改的字段和第三方扩展。兼容入口收到对旧聚合提示的直接编辑时，将用户输入保存为 `system_prompt`，同时清空参与聚合的旧文本字段。独立的 `post_history_instructions` 仍随卡导出。

`distillSillyTavernCard` 使用相同的卡片解析、身份投影和净化规则，同时提取样本、世界书和净化记录。现有扩展可通过 `toDistilledSillyTavernCardV1` 发布兼容回执，宿主使用 `fromDistilledSillyTavernCardV1` 读取既有第三方扩展回执。

## 会话上下文

`projectCharacterContext` 接收实例当前卡、Studio 编辑覆盖与宿主已授权的真实对话消息。由宿主提供当前分支中已交付的角色消息数、仍可读的历史条目命中、当前开场白索引。角色包返回有来源事件和修订标识的世界书条目、分组示例、身份字段及历史后指令。Studio 通过同一匹配器用草稿模拟首轮。用户可在 WebChat 空会话选择开场白，界面读取文本，匹配器读取索引。作者备注继续在编辑和导出中使用。

- **世界书**按较新的可见用户及助手消息匹配，在宿主上限和书级预算内按优先级选取，再按插入顺序呈现。标准卡可使用选择性副关键词、大小写、常驻、递归和条目位置。正则匹配第一个主模式，采用有界 RE2 语法。单个模式最多 256 个字符，编译后的程序最多 512 条指令。扫描最多检查最新 128 条消息，每条取末尾 8192 个 UTF-16 单元。递归默认最多三跳，调用方最多可提高到八跳。
- **装饰器**支持聊天消息深度、身份字段位置、组合关键词、回合计数、命中后的继续或停止、开场白选项、上下文压力优先退出及 `@@@` 回退。WebChat 以有来源的参考资料发送词条，`@@role assistant` 使用助手示例消息，`@@role system` 保留角色标记并经观察消息承载。深度 0 放在本轮对话末尾。按 token 定位的 `instruct_*` 使用其聊天兼容回退。用户图标条件只在调用方提供图标时参与匹配，未提供时可使用回退。`@@disable_ui_prompt` 只影响卡片自己的对应指令，是否生效取决于该条目是否进入最终请求。[CCv3 世界书与装饰器](https://github.com/kwaroran/character-card-spec-v3/blob/main/SPEC_V3.md#decorators)
- **对话示例与历史后指令**用于已授权的私聊。成组示例在真实历史之前发送，按说话者保留，预算紧张时可完整移出一组。历史后指令作为有来源的角色指导放在真实话轮和已配对工具回执之后。流式与专用结构化生成共用这套顺序。在 Anthropic Messages 中，位于对话开头或末尾的卡片助手台词以带 `assistant_reference` 标记的用户内容块承载，避免被当成本轮回复的预填文本。对话中间的助手示例仍使用原生助手角色。[消息组装](../../apps/daemon/src/channel-character-context.ts) · [出站测试](../../apps/daemon/src/hosted-model-providers-e2e.test.ts)

## 设计来源

AIRI 的 `ccc` 将卡片定义、编解码与导出分开。上层的角色 store 按 ID 管理角色，从指定卡的系统提示、描述、性格和场景生成身份文本，还可附加角色的表现指令。聊天开始时，`sessionSystemPrompt(sessionId)` 先找到该会话的角色，再组合格式规则、角色身份，以及启用的角色记忆索引与适用的 recipe。这样，同一张角色卡可以服务多个会话，角色身份也无需逐条写入聊天历史。[CCC 源码](https://github.com/moeru-ai/airi/tree/3c360cbd6226907e05f183e3c5e962557fd41dbe/packages/ccc/src) · [角色身份](https://github.com/moeru-ai/airi/blob/3c360cbd6226907e05f183e3c5e962557fd41dbe/packages/stage-ui/src/stores/modules/airi-card.ts#L143-L160) · [会话上下文](https://github.com/moeru-ai/airi/blob/3c360cbd6226907e05f183e3c5e962557fd41dbe/packages/stage-ui/src/stores/chat.ts#L310-L317)

本项目 在实例边界取角色身份。用角色卡创建实例时，storage 将蓝图的身份投影写入该实例的 Studio 配置。渠道推理编译请求时从该配置取得身份，有核心提示时以 `studio.identity` 为来源写入 `developer_frame`。两个实例从同一张卡创建后可以分别修改人格。角色卡包解析卡片并投影会话字段，记忆检索、历史回放和工具授权由运行时处理。[实例创建](../storage/src/subsystems/snapshot-git/blueprint-store.ts) · [渠道推理](../../apps/daemon/src/channel-inference.ts) · [Owner 导出测试](../../apps/daemon/src/instance-lifecycle.test.ts)
