import { expect, it } from "vitest";
import { HOSTED_CHAT_PROVIDER_TEMPLATES, integratedProviderBaseUrl, isIntegratedProvider, PROVIDER_VENDOR_TEMPLATES } from "./templates.js";

it("offers unique remote provider presets with the same base URLs as their adapters", () => {
  expect(new Set(PROVIDER_VENDOR_TEMPLATES.map((entry) => entry.id)).size).toBe(PROVIDER_VENDOR_TEMPLATES.length);
  for (const { adapterType, defaultBaseUrl } of HOSTED_CHAT_PROVIDER_TEMPLATES) {
    expect(isIntegratedProvider(adapterType)).toBe(true);
    if (isIntegratedProvider(adapterType)) expect(integratedProviderBaseUrl(adapterType)).toBe(defaultBaseUrl);
  }
});
