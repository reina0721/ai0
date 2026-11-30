import { KernelBrandExtensionManifestSchema, ReferenceBookYamlSchema } from "@kernelbrand/protocol";
import manifestJson from "../kernelbrand.extension.json" with { type: "json" };
import {
  cognitionContextContributorFacet,
  consoleConfigSchemaFacet,
  defineExtensionPackage,
  extensionAssetCodecFacet
} from "@kernelbrand/sdk";
import {
  distillSillyTavernCard,
  simulateLorebookActivation,
  type LorebookSimEntry
} from "./card-codec.js";
import { simulateLorebookEntries } from "@kernelbrand/sdk/character-card";

export * from "./card-codec.js";

const manifest = KernelBrandExtensionManifestSchema.parse(manifestJson);

export default defineExtensionPackage({
  manifest,
  activate(scope, config) {
    scope.contributeFacet(consoleConfigSchemaFacet, { fields: manifest.console_contributions?.config_fields ?? [] });
    scope.contributeFacet(extensionAssetCodecFacet, {
      format: "sillytavern.card",
      target: "kernelbrand.distilled-card.v1",
      decode(input) {
        if (typeof input === "string" || input instanceof Uint8Array) return distillSillyTavernCard(input);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Expected character card");
        return distillSillyTavernCard(input as Record<string, unknown>);
      }
    });
    scope.contributeFacet(extensionAssetCodecFacet, {
      format: "kernelbrand.lorebook.simulation",
      target: "kernelbrand.lorebook.activated.v1",
      decode(input) {
        const body = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
        const entries = Array.isArray(body.entries) ? body.entries as LorebookSimEntry[] : [];
        return simulateLorebookActivation(entries, String(body.utterance ?? ""));
      }
    });
    const maxDepth = Number(config.max_recursive_depth ?? 3);
    const tokenBudget = Number(config.default_token_budget ?? 240);
    scope.contributeFacet(cognitionContextContributorFacet, {
      priority: 10,
      contributeToBlackboard(snapshot, maxTokens, turnInput) {
        const identity = snapshot.D5_IDENTITY_NARRATIVE as Record<string, unknown> | undefined;
        const working = snapshot.D1_WORKING_TURN as { recent_turns?: { role: string; text: string }[] } | undefined;
        const book = ReferenceBookYamlSchema.safeParse(
          identity?.reference_book ?? identity?.lorebook ?? config.reference_book ?? config.lorebook
        );
        const currentText = turnInput?.text ?? working?.recent_turns?.findLast(turn => turn.role === "user")?.text ?? "";
        if (!book.success || !currentText) return null;
        const hits = simulateLorebookEntries(book.data.entries, currentText, maxDepth, Math.min(maxTokens, tokenBudget));
        return hits.length ? { slot_id: "slot.lorebook_triggered", text: hits.map(hit => hit.content).join("\n") } : null;
      }
    });
  }
});
