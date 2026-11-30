export interface ProductConfigOptions {
  root?: string;
  env?: Readonly<Record<string, string | undefined>>;
}
export interface ProductConfig {
  readonly name: string;
  readonly id: string;
  readonly envPrefix: string;
  readonly codeName: string;
  readonly projectRoot: string;
  readonly dataDir: string;
  readonly dataDirSource: "environment" | "dotenv" | "default";
}
export const buildMarker: string;
export function loadProductConfig(options?: ProductConfigOptions): ProductConfig;
export function loadProductEnvironment(options?: ProductConfigOptions): Record<string, string | undefined>;
