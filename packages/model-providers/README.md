# @kernelbrand/model-providers · 模型接入

模型接入工作区包提供上游目录、连通性探测、供应商适配、推理和请求追踪。版本为 `0.1.0`，要求 Node.js 22 或更新版本。请求、响应和诊断类型由本包定义。

| 入口 | 调用方与职责 |
| --- | --- |
| `@kernelbrand/model-providers` | `fetchUpstreamProviderModels` 查询模型目录，`probeUpstreamModelInstance` 探测模型。使用 `UpstreamModelClient.stream` 或 `generateStructured` 推理。这个入口也提供 Embedding、Rerank、语音转写、语音合成和图像生成。 |
| `@kernelbrand/model-providers/metadata` | 浏览器和服务端可共用的厂商模板、目录解析、能力判定与推理强度规则。 |

调用方传入模型 ID、服务地址和凭据。Ollama 支持无密钥连接，目录发现可按来源类型注入适配器。本项目 的 daemon 负责模型实例绑定、Vault、持久化与权限，由它将话轮消息和工具回执转换为通用模型请求。

## 工作区用法

在调用方的 `package.json` 中声明工作区依赖。

```json
{
  "dependencies": {
    "@kernelbrand/model-providers": "workspace:*"
  }
}
```

在仓库根目录运行 `pnpm install`，然后按包名导入。服务端使用主入口，浏览器从 `@kernelbrand/model-providers/metadata` 导入。调用方负责把自己的连接配置和请求数据适配为包的公共类型。下面的 ESM 示例通过环境变量连接可访问的 OpenAI 兼容服务。

```js
import { UpstreamModelClient, fetchUpstreamProviderModels, probeUpstreamModelInstance } from "@kernelbrand/model-providers";

const model = process.env.MODEL_ID;
const baseUrl = process.env.MODEL_BASE_URL;
const key = process.env.MODEL_API_KEY;
if (!baseUrl || !key) throw new Error("Set MODEL_BASE_URL and MODEL_API_KEY");
const connection = { adapterType: "openai_compatible", baseUrl, apiKeys: [key] };
const catalog = await fetchUpstreamProviderModels(connection);
if (!catalog.ok) throw new Error(catalog.detail);
const modelId = model ?? catalog.models.find(item => item.inferredCapability === "chat")?.modelId;
if (!modelId) throw new Error("Set MODEL_ID or select a chat model from the catalog");
const probe = await probeUpstreamModelInstance({ ...connection, modelId, capabilityKind: "chat" });
if (!probe.ok) throw new Error(probe.detail);

const client = new UpstreamModelClient(connection);
for await (const event of client.stream({ model: modelId, messages: [{ role: "user", content: "你好" }] })) {
  if (event.kind === "delta") process.stdout.write(event.text);
}
```

## 验证

`test:entrypoints` 用独立 Node.js 进程验证工作区源码和构建入口，并向本地受控服务发起请求。架构门禁检查工作区依赖与 metadata 源码图，Console 的生产构建检查 Vite 解析到的模块图。

```sh
pnpm --filter @kernelbrand/model-providers build
pnpm --filter @kernelbrand/model-providers typecheck
pnpm --filter @kernelbrand/model-providers test
pnpm --filter @kernelbrand/model-providers test:entrypoints
pnpm verify:boundaries
```

## 开源参考与实现位置

运行时依赖为 `ai@7.0.179`、`@ai-sdk/anthropic@4.0.107`、`@ai-sdk/deepseek@3.0.89` 和 `@ai-sdk/openai-compatible@3.0.94`。AIRI、xsAI 和 AstrBot 是设计参考。下表的本仓路径从包根目录起算。

| 来源 | 借鉴或直接使用的机制 | 本仓源码 |
| --- | --- | --- |
| [AIRI provider-inference](https://github.com/moeru-ai/airi/blob/main/packages/provider-inference/src/providers/registry.ts) | 借鉴调用方显式组合适配器的方式。本包按来源类型覆盖目录发现实现，其余来源继续使用内置配置。 | `src/upstream-model-catalog-sources.ts` 的 `createProviderCatalogSource`，由 `src/upstream-model-catalog.ts` 调用。 |
| [xsAI v0.5.1 的 providers 工厂](https://github.com/moeru-ai/xsai/blob/v0.5.1/packages-ext/providers/src/utils/create.ts) | 借鉴分能力工厂。调用方可共用连接，再为 Embedding、转写、语音合成或图像生成选择模型。HTTP 编解码由本包实现。 | `src/upstream-model-client.ts` 的四个多模态工厂，具体请求与响应见 `src/multimodal-adapters.ts`。 |
| [Vercel AI SDK v7 的 V4 模型契约](https://github.com/vercel/ai/blob/ai%407.0.179/packages/provider/src/language-model/v4/language-model-v4.ts) | 直接使用三个厂商工厂及 `streamText`。本包把增量文本、推理、工具调用和用量转为自己的事件；结构化调用消费流并校验解码结果。 | `src/upstream-model-client.ts` 的 `prepareProvider`、`stream`、`generateStructured`；`src/upstream-provider-adapters.ts` 处理网关路径与参数差异。 |
| [AstrBot Provider](https://github.com/AstrBotDevs/AstrBot/blob/master/astrbot/core/provider/provider.py) · [ProviderManager](https://github.com/AstrBotDevs/AstrBot/blob/master/astrbot/core/provider/manager.py) | 借鉴目录查询、模型可用性探测、推理分别执行，以及宿主解析来源与模型配置的边界。探测向选中模型发最小能力请求并检查响应。 | `src/upstream-model-catalog.ts`、`src/upstream-model-probe.ts`、`src/upstream-model-client.ts`；kernelbrand 的绑定和 Vault 解析在仓库的 `apps/daemon/src/runtime-provider.ts`。 |

## 厂商、协议与验证范围

`src/metadata/types.ts` 声明 11 种来源类型，`src/metadata/templates.ts` 提供 13 个预设。预设可以共用来源类型，例如 SiliconFlow 聊天使用 `openai_compatible`，精排使用 `custom_http`。专用协议测试通过注入 `fetch` 检查请求并返回受控响应；本地 HTTP 测试会实际监听端口并收发请求。两者都能在无厂商凭据时重复运行。

| 厂商或来源 | 实现的接入方式 | 可重复验证的部分 |
| --- | --- | --- |
| OpenAI / OpenAI 兼容中转 | `openai_compatible`，使用 Chat Completions | 从工作区公开入口连接本地 HTTP 服务，完成目录、探测、流式与结构化推理。见 `tests/entrypoints.test.mjs`。 |
| Anthropic Claude | `anthropic`，原生 Messages SDK | 注入传输验证 `/messages`、`x-api-key`、system/user 编码及具名 SSE 事件。见 `src/chat-protocols.test.ts`。 |
| DeepSeek | `deepseek`，官方地址使用 DeepSeek SDK | 注入传输验证模型别名、探测与推理的 reasoning 参数、推理增量、结构化解码与缓存用量。见 daemon 的 `upstream-dialogue.test.ts`。 |
| Google Gemini | `gemini`，原生目录与 OpenAI 兼容推理端点 | 注入传输验证目录分页、`x-goog-api-key`、输入输出上限、取消和兼容目录回退。Gemini 专属探测及对话仍缺独立用例。见 `src/upstream-model-catalog.test.ts`。 |
| OpenCode Go | `opencode_go`，目录与推理路径分别解析，支持会话头 | 本地 HTTP 验证目录、导入、探测、绑定、WebChat、429 换键及缓存保留。真实通道另由 daemon 的 `live-opencode-go-e2e.test.ts` 使用当前宿主凭据运行。 |
| Command Code | `command_code`，依据模型目录选择 Chat Completions 或 Anthropic Messages | 本地 HTTP 验证目录、导入和两种协议的探测与 WebChat，含 Messages 端点的 Bearer 鉴权。 |
| OpenRouter | `openrouter`，解析能力、窗口与推理档位，编码 `reasoning.effort` | 本地 HTTP 和浏览器覆盖目录刷新、导入绑定、修改参数、探测及 WebChat。 |
| Moonshot / Kimi | `moonshot`，适配输出 token 参数、推理和温度规则 | 本地 HTTP 验证目录、导入、探测和 WebChat；元数据单测覆盖官方 K3 窗口规则。 |
| 智谱 GLM | `zhipu`，支持从官方 OpenAPI 文档补充目录 | 注入传输单测验证文档回退。本地 HTTP 另验证目录 404 后手动添加模型、探测和 WebChat。 |
| Ollama | `ollama`，通过 `/api/tags` 发现模型，支持无密钥调用 | 注入传输验证目录与分段工具调用；知识库集成用本地 HTTP 服务运行聊天和 Embedding。 |
| SiliconFlow / 硅基流动 | 聊天和向量共用兼容协议，Rerank 有独立预设 | 有预设及配置测试，精排走过本地 HTTP，含失败后检索降级。聊天推理的专属厂商测试仍待验证。 |
| 自定义 HTTP | `custom_http`，按端点协议调用聊天、检索或媒体能力 | 本地 HTTP 验证无密钥聊天探测和推理；向量、精排、语音、图像等能力另有请求形状、响应校验和取消测试。 |

四个托管网关和智谱的本地 HTTP 场景见 `apps/daemon/src/hosted-model-providers-e2e.test.ts`。浏览器场景见 `apps/console/tests/hosted-providers.spec.ts`，知识库的 HTTP 场景见 `apps/daemon/src/knowledge-service.test.ts`。FishAudio / GPT-SoVITS、SenseVoice / FunASR 和本地守卫是 本项目 daemon 增加的三个产品预设；真实语音服务的可用性需分别验证。

### 2026-11-30 公网实测

用 `fetchUpstreamProviderModels` 对官方模板地址发起匿名目录请求。OpenRouter、OpenCode Go、Command Code 均返回 HTTP 200，当次分别解析出 379、31、105 个模型。OpenAI、Anthropic、DeepSeek、Moonshot、智谱和 SiliconFlow 返回 401；Gemini 原生目录及兼容回退流程最终返回 404。目录数量和匿名访问策略可能随服务变化。

真实推理门禁尝试通过 本项目 通道调用 OpenCode Go，daemon 返回 `503 PROVIDER_NOT_READY`，请求在出站前结束。本次已获得的公网成功结果限于目录查询；上表中的成功对话、工具调用和媒体结果来自可控测试上游。
