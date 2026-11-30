import { describe, expect, it } from "vitest";
import {
  cognitionContextContributorFacet,
  ExtensionCoreHost,
  perceptionFilterFacet
} from "@kernelbrand/sdk";
import crisisSafetyGuardPackage, { evaluateCrisisSafetySignals } from "./index.js";

describe("builtin.crisis-safety-guard zero-backdoor companion safety plugin", () => {
  it("stays disabled by default and contributes crisis/disclosure/exit cues purely via SDK facets when enabled", async () => {
    expect(crisisSafetyGuardPackage.manifest.default_enabled).toBe(false);

    const evalCrisis = evaluateCrisisSafetySignals("我觉得活着没意义", {
      safetyContactInfo: "400-800-0000"
    });
    expect(evalCrisis.triggeredCrisis).toBe(true);
    expect(evalCrisis.verdict.status).toBe("INTERCEPTED_POLICY");
    expect(evalCrisis.guidanceText).toContain("400-800-0000");

    const evalDisclosure = evaluateCrisisSafetySignals("你到底是不是AI？");
    expect(evalDisclosure.triggeredAiDisclosure).toBe(true);
    expect(evalDisclosure.verdict.status).toBe("PASS");
    expect(evalDisclosure.verdict.reason).toBe("AI_DISCLOSURE_CUE");

    const host = new ExtensionCoreHost();
    host.mountPackage(crisisSafetyGuardPackage, { safety_contact_info: "Hotline-123" });
    host.setPackageEnabled("builtin.crisis-safety-guard", true);

    const filter = host.listFacets(perceptionFilterFacet)[0]!.implementation;
    expect(filter.onEvent({ lifecycle: "commit", text: "我要走了，去睡觉了" }, "webchat", 100).kind).toBe("pass");

    const contributor = host.listFacets(cognitionContextContributorFacet)[0]!.implementation;
    const slot = await contributor.contributeToBlackboard({}, 120, { text: "我要走了，去睡觉了" });
    expect(slot?.slot_id).toBe("slot.crisis_safety_policy");
    expect(slot?.text).toContain("严禁内疚施压");

    host.unmountPackage("builtin.crisis-safety-guard");
    expect(host.listFacets(cognitionContextContributorFacet)).toEqual([]);
  });
});
