import { KernelBrandExtensionManifestSchema } from "@kernelbrand/protocol";
import manifestJson from "../kernelbrand.extension.json" with { type: "json" };
import { cognitionAttentionArbitratorFacet, consoleConfigSchemaFacet, defineExtensionPackage, expressionIntentDecoratorFacet } from "@kernelbrand/sdk";

const manifest = KernelBrandExtensionManifestSchema.parse(manifestJson);

export default defineExtensionPackage({
  manifest,
  activate(scope, config) {
    scope.contributeFacet(consoleConfigSchemaFacet, { fields: manifest.console_contributions?.config_fields ?? [] });
    const windowMs = Number(config.focus_hysteresis_window_ms ?? 4000);
    const gazeLeadMs = Number(config.gaze_lead_ms ?? 180);
    scope.contributeFacet(cognitionAttentionArbitratorFacet, {
      arbitrate(params) {
        const ranked = [...params.candidates].sort((a, b) =>
          Number(Boolean(b.preferred)) - Number(Boolean(a.preferred)) || b.salience - a.salience);
        const urgent = ranked.filter(candidate => candidate.urgent_priority).sort((a, b) => b.salience - a.salience)[0];
        const current = ranked.find(candidate => candidate.channel_id === params.current_channel_id);
        const locked = current && params.now_ts_ms - params.last_switch_ts_ms < (params.hysteresis_ms ?? windowMs);
        const selected = urgent ?? (locked ? current : ranked[0]);
        const selectedId = selected?.channel_id ?? null;
        const actions = (params.rules ?? []).flatMap(rule => (params.events ?? []).some(event =>
          event.event_type === rule.when.event_type &&
          (!rule.when.channel_id || rule.when.channel_id === event.channel_id) &&
          (!rule.if?.selected_channel_id || rule.if.selected_channel_id === selectedId) &&
          (rule.if?.min_salience === undefined || (selected?.salience ?? -Infinity) >= rule.if.min_salience)
        ) ? [{ ...rule.then }] : []);
        return { selected_channel_id: selectedId, switched: selectedId !== params.current_channel_id, actions };
      }
    });
    scope.contributeFacet(expressionIntentDecoratorFacet, {
      decorate(intent, channel) {
        const canGaze = channel.capabilities.embodiment_surface?.supported_tokens.some(token =>
          token.kind === "nonverbal" && token.semanticAction === "gaze");
        return canGaze && intent.attentionTarget
          ? { ...intent, expressiveStance: { ...intent.expressiveStance, gaze_lead_ms: gazeLeadMs } }
          : intent;
      }
    });

  }
});
