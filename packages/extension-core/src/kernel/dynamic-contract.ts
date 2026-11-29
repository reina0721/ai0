export type DynamicContractKind =
  | "perception_event"
  | "cognition_protocol"
  | "agent_capability"
  | "expression_protocol";

export type DynamicContractTier =
  | "emergent_custom"
  | "shared_community"
  | "core_promoted";

export type DynamicContractLifecycleStatus =
  | "active"
  | "dormant_archived";

export interface DynamicContractDescriptor<TPayload = unknown> {
  readonly kind: DynamicContractKind;
  readonly namespace: string;
  readonly name: string;
  readonly version: number;
  readonly tier?: DynamicContractTier;
  readonly description?: string;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  parse(raw: unknown): TPayload;
}

export interface DefinedDynamicContract<TPayload = unknown> extends DynamicContractDescriptor<TPayload> {
  readonly id: string;
  readonly schemaFingerprint: string;
}

export interface DynamicContractSnapshot {
  readonly id: string;
  readonly kind: DynamicContractKind;
  readonly namespace: string;
  readonly name: string;
  readonly version: number;
  readonly tier: DynamicContractTier;
  readonly lifecycleStatus: DynamicContractLifecycleStatus;
  readonly description?: string;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly schemaFingerprint: string;
  readonly originPackageId: string;
  readonly holders: readonly string[];
}

export interface ArchivedDynamicContractRecord {
  readonly id: string;
  readonly kind: DynamicContractKind;
  readonly namespace: string;
  readonly name: string;
  readonly version: number;
  readonly tier: DynamicContractTier | null;
  readonly description?: string;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly schemaFingerprint: string;
  readonly originPackageId: string;
}

/**
 * Persistent archive ledger port for open-world dynamic contracts:
 * Prevents dangling historical events/checkpoints when all runtime holder plugins unload.
 */
export interface ContractArchiveLedgerPort {
  saveContracts(records: readonly ArchivedDynamicContractRecord[]): void;
  getArchivedContract(id: string): ArchivedDynamicContractRecord | undefined;
  listArchivedContracts(kind?: DynamicContractKind): readonly ArchivedDynamicContractRecord[];
}

export interface DynamicContractMigration<TFrom = unknown, TTo = unknown> {
  readonly kind: DynamicContractKind;
  readonly namespace: string;
  readonly name: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  migrate(payload: TFrom): TTo;
}

export interface DynamicContractCoordinates {
  readonly kind: DynamicContractKind;
  readonly namespace: string;
  readonly name: string;
  readonly version: number;
}

/**
 * Semantic / structural bridge between differently-named emergent contracts
 * (e.g. bridging `vision.frown@1` -> `affect.facial_tension@1` without coupling either author).
 */
export interface DynamicContractBridge<TSource = unknown, TTarget = unknown> {
  readonly from: DynamicContractCoordinates;
  readonly to: DynamicContractCoordinates;
  readonly description?: string;
  bridge(payload: TSource): TTarget;
}

/**
 * Distilled AIRI `Kit` cross-transport capability contract:
 * Serializable JSON-Schema input/output boundaries bindable identically in-process or over WebSocket/IPC.
 */
export interface KitContractDescriptor<TInput = unknown, TOutput = unknown> {
  readonly kitId: string;
  readonly version: number;
  readonly kind: "tool_provider" | "service" | "perception_source" | "actuator";
  readonly description?: string;
  readonly capabilityRisk?: "read_only_safe" | "low_read_and_scoped_write" | "high_side_effect_privileged";
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  readonly outputJsonSchema: Readonly<Record<string, unknown>>;
  parseInput?(raw: unknown): TInput;
  parseOutput?(raw: unknown): TOutput;
}

export interface DefinedKitContract<TInput = unknown, TOutput = unknown>
  extends KitContractDescriptor<TInput, TOutput> {
  readonly schemaFingerprint: string;
}

export class DynamicContractConflictError extends Error {
  readonly code = "DYNAMIC_CONTRACT_CONFLICT";
  constructor(
    readonly contractId: string,
    readonly existingHolders: readonly string[]
  ) {
    super(
      `Dynamic contract schema conflict for ${contractId} (already held by ${existingHolders.join(", ")})`
    );
    this.name = "DynamicContractConflictError";
  }
}

const VALID_CONTRACT_KINDS = new Set<DynamicContractKind>([
  "perception_event",
  "cognition_protocol",
  "agent_capability",
  "expression_protocol"
]);

const NAMESPACE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const KIT_ID_PATTERN = /^[a-z][a-z0-9_.-]*(?::[a-z0-9_.-]+)*$/;

export function canonicalizeSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSchemaValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      if (record[k] !== undefined) {
        out[k] = canonicalizeSchemaValue(record[k]);
      }
    }
    return out;
  }
  return value;
}

export function computeDynamicSchemaFingerprint(jsonSchema: Readonly<Record<string, unknown>>): string {
  const canonical = JSON.stringify(canonicalizeSchemaValue(jsonSchema));
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < canonical.length; i++) {
    const code = canonical.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code;
    h2 = Math.imul(h2, 0x0100019d) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${canonical.length}`;
}

export function validateJsonSchemaStructural(
  schema: Readonly<Record<string, unknown>>,
  value: unknown
): boolean {
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) return false;
  if (Object.hasOwn(schema, "const") && !Object.is(schema.const, value)) return false;

  const expectedTypes =
    typeof schema.type === "string"
      ? [schema.type]
      : Array.isArray(schema.type)
        ? schema.type
        : undefined;
  if (expectedTypes) {
    const ok = expectedTypes.some((expected) => {
      if (expected === "null") return value === null;
      if (expected === "array") return Array.isArray(value);
      if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
      if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
      if (expected === "number") return typeof value === "number" && Number.isFinite(value);
      if (expected === "string") return typeof value === "string";
      if (expected === "boolean") return typeof value === "boolean";
      return true;
    });
    if (!ok) return false;
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    if (!value.every((item) => validateJsonSchemaStructural(schema.items as Record<string, unknown>, item))) {
      return false;
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !Object.hasOwn(rec, req)) return false;
      }
    }
    const properties =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : undefined;
    if (properties) {
      for (const [propKey, propSchema] of Object.entries(properties)) {
        if (
          Object.hasOwn(rec, propKey) &&
          propSchema &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
        ) {
          if (!validateJsonSchemaStructural(propSchema as Record<string, unknown>, rec[propKey])) {
            return false;
          }
        }
      }
      if (schema.additionalProperties === false) {
        for (const propKey of Object.keys(rec)) {
          if (!Object.hasOwn(properties, propKey)) return false;
        }
      }
    }
  }
  return true;
}

export function formatDynamicContractId(
  kind: DynamicContractKind,
  namespace: string,
  name: string,
  version: number
): string {
  return `${kind}:${namespace}.${name}@${version}`;
}

export function defineDynamicContract<TPayload>(
  descriptor: DynamicContractDescriptor<TPayload>
): DefinedDynamicContract<TPayload> {
  if (!descriptor || !VALID_CONTRACT_KINDS.has(descriptor.kind)) {
    throw new TypeError("Invalid dynamic contract kind");
  }
  if (!NAMESPACE_PATTERN.test(descriptor.namespace)) {
    throw new TypeError(`Invalid dynamic contract namespace: ${descriptor.namespace}`);
  }
  if (!NAME_PATTERN.test(descriptor.name)) {
    throw new TypeError(`Invalid dynamic contract name: ${descriptor.name}`);
  }
  if (!Number.isSafeInteger(descriptor.version) || descriptor.version < 1) {
    throw new TypeError("Dynamic contract version must be a positive integer");
  }
  if (
    !descriptor.jsonSchema ||
    typeof descriptor.jsonSchema !== "object" ||
    Array.isArray(descriptor.jsonSchema)
  ) {
    throw new TypeError("Dynamic contract requires a plain object jsonSchema");
  }
  if (typeof descriptor.parse !== "function") {
    throw new TypeError("Dynamic contract requires a parse(raw) validator function");
  }

  const id = formatDynamicContractId(
    descriptor.kind,
    descriptor.namespace,
    descriptor.name,
    descriptor.version
  );
  const clonedSchema = structuredClone(descriptor.jsonSchema);
  const schemaFingerprint = computeDynamicSchemaFingerprint(clonedSchema);

  return Object.freeze({
    kind: descriptor.kind,
    namespace: descriptor.namespace,
    name: descriptor.name,
    version: descriptor.version,
    ...(descriptor.tier !== undefined ? { tier: descriptor.tier } : {}),
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    jsonSchema: Object.freeze(clonedSchema),
    parse: descriptor.parse.bind(descriptor),
    id,
    schemaFingerprint
  });
}

export function defineDynamicContractMigration<TFrom, TTo>(
  migration: DynamicContractMigration<TFrom, TTo>
): DynamicContractMigration<TFrom, TTo> {
  if (!migration || !VALID_CONTRACT_KINDS.has(migration.kind)) {
    throw new TypeError("Invalid dynamic contract migration kind");
  }
  if (!NAMESPACE_PATTERN.test(migration.namespace) || !NAME_PATTERN.test(migration.name)) {
    throw new TypeError(`Invalid dynamic contract migration target: ${migration.namespace}.${migration.name}`);
  }
  if (
    !Number.isSafeInteger(migration.fromVersion) ||
    migration.fromVersion < 1 ||
    !Number.isSafeInteger(migration.toVersion) ||
    migration.toVersion < 1 ||
    migration.fromVersion === migration.toVersion
  ) {
    throw new TypeError("Dynamic contract migration requires distinct positive integer versions");
  }
  if (typeof migration.migrate !== "function") {
    throw new TypeError("Dynamic contract migration requires a migrate(payload) function");
  }
  return Object.freeze({
    kind: migration.kind,
    namespace: migration.namespace,
    name: migration.name,
    fromVersion: migration.fromVersion,
    toVersion: migration.toVersion,
    migrate: migration.migrate.bind(migration)
  });
}

function validateCoordinates(coords: DynamicContractCoordinates, label: string): void {
  if (!coords || !VALID_CONTRACT_KINDS.has(coords.kind)) {
    throw new TypeError(`Invalid dynamic contract bridge ${label} kind`);
  }
  if (!NAMESPACE_PATTERN.test(coords.namespace) || !NAME_PATTERN.test(coords.name)) {
    throw new TypeError(`Invalid dynamic contract bridge ${label} coordinates: ${coords.namespace}.${coords.name}`);
  }
  if (!Number.isSafeInteger(coords.version) || coords.version < 1) {
    throw new TypeError(`Invalid dynamic contract bridge ${label} version`);
  }
}

export function defineDynamicContractBridge<TSource, TTarget>(
  bridgeSpec: DynamicContractBridge<TSource, TTarget>
): DynamicContractBridge<TSource, TTarget> {
  validateCoordinates(bridgeSpec.from, "from");
  validateCoordinates(bridgeSpec.to, "to");
  if (
    formatDynamicContractId(
      bridgeSpec.from.kind,
      bridgeSpec.from.namespace,
      bridgeSpec.from.name,
      bridgeSpec.from.version
    ) ===
    formatDynamicContractId(
      bridgeSpec.to.kind,
      bridgeSpec.to.namespace,
      bridgeSpec.to.name,
      bridgeSpec.to.version
    )
  ) {
    throw new TypeError("Dynamic contract bridge requires distinct source and target contracts");
  }
  if (typeof bridgeSpec.bridge !== "function") {
    throw new TypeError("Dynamic contract bridge requires a pure bridge(payload) function");
  }
  return Object.freeze({
    from: Object.freeze({ ...bridgeSpec.from }),
    to: Object.freeze({ ...bridgeSpec.to }),
    ...(bridgeSpec.description !== undefined ? { description: bridgeSpec.description } : {}),
    bridge: bridgeSpec.bridge.bind(bridgeSpec)
  });
}

export function defineKitContract<TInput, TOutput>(
  descriptor: KitContractDescriptor<TInput, TOutput>
): DefinedKitContract<TInput, TOutput> {
  if (!descriptor || !KIT_ID_PATTERN.test(descriptor.kitId)) {
    throw new TypeError(`Invalid Kit contract identifier: ${descriptor?.kitId}`);
  }
  if (!Number.isSafeInteger(descriptor.version) || descriptor.version < 1) {
    throw new TypeError("Kit contract version must be a positive integer");
  }
  if (
    !descriptor.inputJsonSchema ||
    typeof descriptor.inputJsonSchema !== "object" ||
    Array.isArray(descriptor.inputJsonSchema) ||
    !descriptor.outputJsonSchema ||
    typeof descriptor.outputJsonSchema !== "object" ||
    Array.isArray(descriptor.outputJsonSchema)
  ) {
    throw new TypeError("Kit contract requires plain object inputJsonSchema and outputJsonSchema");
  }

  const inputSchema = structuredClone(descriptor.inputJsonSchema);
  const outputSchema = structuredClone(descriptor.outputJsonSchema);
  const schemaFingerprint = computeDynamicSchemaFingerprint({
    in: inputSchema,
    out: outputSchema,
    v: descriptor.version
  });

  const parseInput =
    descriptor.parseInput?.bind(descriptor) ??
    ((raw: unknown): TInput => {
      if (!validateJsonSchemaStructural(inputSchema, raw)) {
        throw new Error(`Kit ${descriptor.kitId}@${descriptor.version} input schema validation failed`);
      }
      return raw as TInput;
    });

  const parseOutput =
    descriptor.parseOutput?.bind(descriptor) ??
    ((raw: unknown): TOutput => {
      if (!validateJsonSchemaStructural(outputSchema, raw)) {
        throw new Error(`Kit ${descriptor.kitId}@${descriptor.version} output schema validation failed`);
      }
      return raw as TOutput;
    });

  return Object.freeze({
    kitId: descriptor.kitId,
    version: descriptor.version,
    kind: descriptor.kind,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.capabilityRisk !== undefined ? { capabilityRisk: descriptor.capabilityRisk } : {}),
    inputJsonSchema: Object.freeze(inputSchema),
    outputJsonSchema: Object.freeze(outputSchema),
    parseInput,
    parseOutput,
    schemaFingerprint
  });
}
