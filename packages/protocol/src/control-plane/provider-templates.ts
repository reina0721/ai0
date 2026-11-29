import type { ProviderAdapterType, ProviderCapabilityKind } from "./orthogonal-config.js";

export interface ProviderVendorTemplate {
  readonly id: string;
  readonly label: string;
  readonly vendor: string;
  readonly capabilityKind: ProviderCapabilityKind;
  readonly supportedCapabilities: readonly ProviderCapabilityKind[];
  readonly adapterType: ProviderAdapterType;
  readonly defaultBaseUrl: string;
  readonly defaultModels: readonly string[];
  readonly requiresApiKey: boolean;
  readonly description: string;
}
