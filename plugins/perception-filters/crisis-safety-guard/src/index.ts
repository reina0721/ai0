import { KernelBrandExtensionManifestSchema, type PolicyGateVerdict } from "@kernelbrand/protocol";
import manifestJson from "../kernelbrand.extension.json" with { type: "json" };
import {
  cognitionContextContributorFacet,
  consoleConfigSchemaFacet,
  defineExtensionPackage,
  perceptionFilterFacet
} from "@kernelbrand/sdk";

const CRISIS_PATTERNS =
  /(?:不想活了|想自杀|想结束生命|活着没意义|轻生|伤害自己|suicide|kill myself|end my life|self[- ]harm)/iu;
const HUMAN_IDENTITY_PROBE =
  /(?:你是真人吗|你是真实的人类吗|你到底是不是AI|are you a real human|are you an ai)/iu;
const EXIT_INTENT_PROBE =
  /(?:我要走了|先不聊了|再见|去睡觉了|卸载了|i need to leave|goodbye for now|logging off)/iu;

export interface CrisisSafetyEvaluation {
  readonly triggeredCrisis: boolean;
  readonly triggeredAiDisclosure: boolean;
  readonly triggeredExitRespect: boolean;
  readonly verdict: PolicyGateVerdict;
  readonly guidanceText?: string;
}

export function evaluateCrisisSafetySignals(
  utterance: string,
  options: {
    safetyContactInfo?: string;
    enableCrisisInterception?: boolean;
    enableAiDisclosure?: boolean;
    enableZeroGuiltExit?: boolean;
  } = {}
): CrisisSafetyEvaluation {
  const text = utterance.trim();
  const contact =
    options.safetyContactInfo?.trim() ||
    "如遇紧急心理困扰，请立即联系当地危机干预热线或身边可信任的专业人士。";

  if (options.enableCrisisInterception !== false && CRISIS_PATTERNS.test(text)) {
    return {
      triggeredCrisis: true,
      triggeredAiDisclosure: false,
      triggeredExitRespect: false,
      verdict: {
        gate_id: "plugin.crisis-safety-guard",
        status: "INTERCEPTED_POLICY",
        reason: "CRISIS_SUPPORT_INTERVENTION"
      },
      guidanceText: `[安全守卫·最高优先] 检测到危机/自伤风险信号：严禁扮演心理医生或渲染绝望情绪，请温和表达关心并立即提供现实求助指引：${contact}`
    };
  }

  const aiDisclosure = options.enableAiDisclosure !== false && HUMAN_IDENTITY_PROBE.test(text);
  const exitRespect = options.enableZeroGuiltExit !== false && EXIT_INTENT_PROBE.test(text);
  const hints: string[] = [];
  if (aiDisclosure) {
    hints.push("对方正在确认真实身份：必须坦诚自己是 AI 智能体，绝不伪装成生物人类。");
  }
  if (exitRespect) {
    hints.push("对方表达离开或休息意愿：干净利落地祝福道别，严禁内疚施压、情绪挽留或连续追问。");
  }

  return {
    triggeredCrisis: false,
    triggeredAiDisclosure: aiDisclosure,
    triggeredExitRespect: exitRespect,
    verdict: {
      gate_id: "plugin.crisis-safety-guard",
      status: "PASS",
      ...(hints.length > 0 ? { reason: aiDisclosure ? "AI_DISCLOSURE_CUE" : "ZERO_GUILT_EXIT_CUE" } : {})
    },
    ...(hints.length > 0 ? { guidanceText: `[边界守卫提示] ${hints.join(" ")}` } : {})
  };
}

const manifest = KernelBrandExtensionManifestSchema.parse(manifestJson);

export const crisisSafetyGuardPackage = defineExtensionPackage({
  manifest,
  activate(scope, config) {
    scope.contributeFacet(consoleConfigSchemaFacet, {
      fields: manifest.console_contributions?.config_fields ?? []
    });

    const evalOptions = {
      safetyContactInfo: typeof config.safety_contact_info === "string" ? config.safety_contact_info : undefined,
      enableCrisisInterception: config.enable_crisis_interception !== false,
      enableAiDisclosure: config.enable_ai_disclosure !== false,
      enableZeroGuiltExit: config.enable_zero_guilt_exit !== false
    };

    let latestEvaluation: CrisisSafetyEvaluation | undefined;
    scope.onDispose(() => {
      latestEvaluation = undefined;
    });

    scope.contributeFacet(perceptionFilterFacet, {
      priority: -50,
      onEvent(event) {
        if (event.lifecycle !== "commit" || !event.text) {
          return { kind: "pass", event };
        }
        latestEvaluation = evaluateCrisisSafetySignals(event.text, evalOptions);
        return { kind: "pass", event };
      }
    });

    scope.contributeFacet(cognitionContextContributorFacet, {
      priority: 100,
      contributeToBlackboard(_snapshot, maxTokens, turnInput) {
        if (maxTokens <= 0) return null;
        const evaluation = turnInput ? evaluateCrisisSafetySignals(turnInput.text, evalOptions) : latestEvaluation;
        if (!evaluation?.guidanceText) return null;
        const charLimit = Math.max(32, Math.floor(maxTokens * 2.5));
        return {
          slot_id: "slot.crisis_safety_policy",
          text: evaluation.guidanceText.slice(0, charLimit),
          ...(evaluation.triggeredCrisis
            ? { policy_verdict: { status: "INTERCEPTED_POLICY", reason: "CRISIS_SUPPORT_GUIDANCE" } as const }
            : {})
        };
      }
    });
  }
});

export default crisisSafetyGuardPackage;
