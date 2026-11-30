import { observeHomeostasis } from "./observation.js";
import { KernelBrandExtensionManifestSchema } from "@kernelbrand/protocol";
import manifestJson from "../kernelbrand.extension.json" with { type: "json" };
import {
  cognitionProposalPolicyFacet,
  cognitionResponseContractFacet,
  cognitionStateDynamicsFacet,
  consoleConfigSchemaFacet,
  stateObservationContract,
  defineExtensionPackage
} from "@kernelbrand/sdk";
import { COMPANION_HOMEOSTASIS_DESCRIPTORS } from "./dynamics.js";
import { companionResponseContract } from "./response-contract.js";

export * from "./dynamics.js";
export * from "./response-contract.js";

const manifest = KernelBrandExtensionManifestSchema.parse(manifestJson);

export default defineExtensionPackage({
  manifest,
  activate(scope, config) {
    const moodMinutes = Number(config.mood_half_life_minutes);
    const moodHalfLifeMs = Number.isFinite(moodMinutes) && moodMinutes >= 5 ? moodMinutes * 60_000 : 24 * 3_600_000;
    scope.contributeFacet(consoleConfigSchemaFacet, { fields: manifest.console_contributions?.config_fields ?? [] });
    scope.provideService(stateObservationContract, input => observeHomeostasis(input, moodHalfLifeMs));
    scope.contributeFacet(cognitionResponseContractFacet, companionResponseContract);
    scope.contributeFacet(cognitionStateDynamicsFacet, {
      descriptors: COMPANION_HOMEOSTASIS_DESCRIPTORS.map((descriptor) =>
        descriptor.id === "mood_baseline_val"
          ? { ...descriptor, halfLifeMs: moodHalfLifeMs }
          : descriptor
      )
    });
    scope.contributeFacet(cognitionProposalPolicyFacet, {
      domain: "D5_IDENTITY_NARRATIVE",
      review(proposal) {
        const text = JSON.stringify(proposal.payload ?? "");
        if (/missed_login|login_streak|guilt_trip|cold_violence/iu.test(text)) {
          return { action: "reject", reason: "DARK_PATTERN_PUNISHMENT_REJECTED" };
        }
        return { action: "allow" };
      }
    });
  }
});
