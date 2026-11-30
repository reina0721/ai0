import { expect, it } from "vitest";
import { ProviderSourceSchema } from "@kernelbrand/protocol";
import { HOSTED_CHAT_PROVIDER_TEMPLATES } from "@kernelbrand/model-providers/metadata";

it("round-trips hosted provider catalogs alongside entries saved without protocol metadata", () => {
  for (const template of HOSTED_CHAT_PROVIDER_TEMPLATES) {
    const discoveredModels = [
      { modelId: "legacy-model", inferredCapability: "chat" },
      { modelId: "claude-model", inferredCapability: "chat", chatProtocol: "anthropic_messages", supportsTemperature: false }
    ];
    const source = ProviderSourceSchema.parse({
      id: template.id,
      label: template.label,
      vendor: template.vendor,
      adapterType: template.adapterType,
      supportedCapabilities: template.supportedCapabilities,
      baseUrl: template.defaultBaseUrl,
      discoveredModels
    });

    expect(source.adapterType).toBe(template.adapterType);
    expect(source.discoveredModels).toEqual(discoveredModels);
    expect(ProviderSourceSchema.parse(JSON.parse(JSON.stringify(source)))).toEqual(source);
  }
});
