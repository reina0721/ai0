# @kernelbrand/extension-core · 扩展微内核与服务目录（L0 Kernel + L1 Subsystems）

`@kernelbrand/extension-core` 采用双层微内核分层：
- `./kernel`（L0 不可约内核）：`defineFacetPoint`、`defineServiceContract` 与基于 Cordis Fiber 的 `ExtensionComposition` 组合生命周期原语。[L0 入口](src/kernel/index.ts)
- `./subsystems`（L1 治理子系统）：`ExtensionCoreHost`（包级权限、配置版本 `rev` 与异常隔离）、`ServiceDirectory`（支持双边静态输入/输出契约校验，即使原契约定义者未挂载也可由活跃替代提供方满足依赖）与 `extensionAssetCodecFacet`。[L1 入口](src/subsystems/index.ts)

## 验证

```sh
pnpm exec vitest run packages/extension-core
```

## 本轮动态契约验证计划

沿用[字幕校勘案例](../../docs/architecture/09-universal-agent-contracts.md)。在版本 `e2e9530` 上，模型工具和直接工作流都能读到 500 ms 重叠，关闭一个入口后，其他入口仍可使用。该测试使用服务契约。黄金剧本则用固定时钟和脚本模型执行预先编排的事件。两者作为本轮对照。[字幕组合测试](../../apps/daemon/src/capability-composition.test.ts) · [黄金剧本](../../apps/daemon/src/scenario-runner.ts)

| 顺序 | 要回答的问题 | 验收与决策 |
| --- | --- | --- |
| 1. 声明与授权 | 扩展作者可以定义新业务含义。谁决定这个定义何时对某个实例生效？ | 本地激活和远端扩展接入都经宿主核对发布者、声明范围与版本。热加载可以新增声明。普通业务事件只引用已接纳的版本。检查未接纳的输入到达后，活动目录与归档均保持原状。再用一个核心已采纳的契约验证，撤权后的旧绑定失效。 |
| 2. 消费者与含义 | 求交工作流需要“算法算出重叠”，复核记录需要“某人接受这次重叠”。二者如何使用同一个计算结果？ | 两个独立装配的消费者各自声明需求，复用清单里的 `contracts.consumes`。在这个案例中写明确切的源时间轴、区间、毫秒单位和证据来源。两端都能取得 500 ms；只有取得相应复核事件的一端能记为已确认。换提供方、撤下复核入口，分别检查仍能成立的结论。若已有契约标识、版本和显式转换足以区分两者，就把这些约定留在扩展内。 |
| 3. 归档与决策回放 | 重启后能否认出同一契约，并解释当时为什么接纳或拒绝这一条结果？ | 在临时实例中通过正常入口产生一条字幕记录并重启 daemon。先比对登记与读回的契约标识、指纹、来源和等级，再重新挂载同一版本。对仍获准保留的记录，固定绑定、解析与转换版本，离线核对原裁决和回执，检查外部调用次数为零。缺失的旧实现与已遗忘的证据分别记明可复核到哪一步。 |

实验沿用现有职责。字幕服务计算区间，复核者作出接受决定，显示端提供交付回执，宿主选择绑定并裁定权限。契约进入 `core_promoted` 要有核心采纳记录；单独核对采纳前后同一调用者的权限，以验证等级变化不会扩大授权。

当前代码有两处会直接影响验收。远端扩展已有专门的契约声明入口，可在该入口核对宿主授权。归档读回与首次登记采用不同的指纹算法，读回时还会重设等级，应在增加回放设施前检查一次完整的重启往返。[远端声明](../gateway/src/subsystems/duplex-peer-bus.ts) · [归档读取](../../apps/daemon/src/index.ts) · [登记指纹](src/kernel/dynamic-contract.ts)

以三个实验的实际结果更新决策记录，写明运行入口、通过范围、失败反例与未验证部分。若两个消费者必须共同区分某种事实，而扩展契约与显式桥接都会记错，记录这个反例后再提议修改公共契约。AIRI 的语音分层记录提供了一个范例，给出了按输入轨迹验证的时序规则、设备端负责打断的理由，以及待验证的远端策略失联行为。[AIRI 语音分层决策](https://github.com/moeru-ai/airi/blob/main/docs/ai/adr/2026-10-16-voice-input-layers.md)
