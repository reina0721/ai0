import {
  Ai0ExtensionManifestSchema,
  type Ai0ExtensionManifest,
  type AudienceScope,
  type ExtensionLifecycleStatus,
  type ExtensionServiceRef,
  type StateDomain
} from "@ai0/protocol";
import { ExtensionComposition } from "../kernel/composition.js";
import {
  defineDynamicContract,
  defineDynamicContractBridge,
  defineDynamicContractMigration,
  defineKitContract,
  DynamicContractConflictError,
  formatDynamicContractId,
  validateJsonSchemaStructural,
  type ArchivedDynamicContractRecord,
  type ContractArchiveLedgerPort,
  type DefinedDynamicContract,
  type DefinedKitContract,
  type DynamicContractBridge,
  type DynamicContractCoordinates,
  type DynamicContractDescriptor,
  type DynamicContractKind,
  type DynamicContractMigration,
  type DynamicContractSnapshot,
  type DynamicContractTier,
  type KitContractDescriptor
} from "../kernel/dynamic-contract.js";
import type { FacetPoint } from "../kernel/facet-point.js";
import { ServiceBindingError, type ServiceContract, type ServiceStatus } from "../kernel/service-contract.js";
import { ScopedExtensionView, type ScopedExtensionPolicy } from "./scoped-view.js";
import { ServiceDirectory, type ServiceActivation, type ServiceActivationScope } from "./service-directory.js";

export type PackageConfig = Readonly<Record<string, unknown>>;

export interface KitProviderHandler<TInput = unknown, TOutput = unknown> {
  readonly contract: KitContractDescriptor<TInput, TOutput>;
  invoke(input: TInput, context: { audience: AudienceScope; signal?: AbortSignal }): TOutput | Promise<TOutput>;
}

export interface ExtensionActivationScope extends ServiceActivationScope {
  contributeFacet<T>(point: FacetPoint<T>, implementation: T): void;
  registerDynamicContract<T>(contract: DynamicContractDescriptor<T>): DefinedDynamicContract<T>;
  registerDynamicContractMigration<TFrom, TTo>(migration: DynamicContractMigration<TFrom, TTo>): void;
  registerDynamicContractBridge<TSource, TTarget>(bridge: DynamicContractBridge<TSource, TTarget>): void;
  provideKit<TInput, TOutput>(handler: KitProviderHandler<TInput, TOutput>): DefinedKitContract<TInput, TOutput>;
  onDispose(dispose: () => void): void;
}

export interface ExtensionPackageDefinition {
  manifest: Ai0ExtensionManifest;
  activate?(scope: ExtensionActivationScope, config: PackageConfig): void | (() => void);
}

export interface FacetRegistration<T> {
  readonly packageId: string;
  readonly facetId: string;
  readonly generation: number;
  readonly implementation: T;
}

export interface ExtensionPackageState {
  manifest: Ai0ExtensionManifest;
  config: PackageConfig;
  enabled: boolean;
  rev: number;
  status: ExtensionLifecycleStatus;
  missingConfigKeys?: readonly string[];
  lastError?: string;
  serviceBindings?: (ServiceStatus & { service: ExtensionServiceRef })[];
}

interface MountedPackage extends ExtensionPackageState {
  activate: ExtensionPackageDefinition["activate"];
  services?: ServiceActivation;
  fiberHandle?: ReturnType<ExtensionComposition["mount"]>;
  registrations: {
    point: FacetPoint<unknown>;
    raw: unknown;
    declared: unknown;
    generation: number;
    binding?: string;
    views: WeakMap<FacetPoint<unknown>, FacetRegistration<unknown>>;
  }[];
  disposers: (() => void)[];
}

export function sortFacetsByPriority<T extends { priority?: number }>(facets: readonly FacetRegistration<T>[]) {
  return [...facets].sort(
    (a, b) =>
      (a.implementation.priority ?? 0) - (b.implementation.priority ?? 0) ||
      (a.packageId < b.packageId ? -1 : a.packageId > b.packageId ? 1 : 0)
  );
}

export interface ExtensionHostChangeEvent {
  readonly packageId: string;
  readonly reason:
    | "announced"
    | "mounted"
    | "unmounted"
    | "enabled_changed"
    | "configured"
    | "config_needed"
    | "faulted_isolated"
    | "service_updated"
    | "contract_spawned"
    | "contract_withdrawn"
    | "kit_updated";
  readonly contractId?: string;
  readonly kitId?: string;
}

export interface DynamicContractQueryOptions {
  readonly includeArchived?: boolean;
}

export interface DynamicContractValidationOptions {
  readonly allowArchived?: boolean;
}

export interface ActiveKitSnapshot {
  readonly kitId: string;
  readonly version: number;
  readonly kind: KitContractDescriptor["kind"];
  readonly providerPackageId: string;
  readonly description?: string;
  readonly capabilityRisk?: KitContractDescriptor["capabilityRisk"];
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  readonly outputJsonSchema: Readonly<Record<string, unknown>>;
}

export interface ExtensionHostView {
  listPackages(): ExtensionPackageState[];
  getPackage(id: string): ExtensionPackageState | undefined;
  listFacets<T>(point: FacetPoint<T>): readonly FacetRegistration<T>[];
  invokeFacet<T, R>(entry: FacetRegistration<T>, invoke: (implementation: T) => R): R | undefined;
  invokeFacetAsync<T, R>(entry: FacetRegistration<T>, invoke: (implementation: T) => R | Promise<R>): Promise<R | undefined>;
  leaseFacet<T>(entry: FacetRegistration<T>): { signal: AbortSignal; dispose(): void };
  bindService<I, O>(
    contract: ServiceContract<I, O>,
    providerPackageId: string,
    audience?: AudienceScope
  ): (input: I, signal?: AbortSignal) => Promise<O>;
  listKits(): readonly ActiveKitSnapshot[];
  invokeKit<TInput = unknown, TOutput = unknown>(
    kitId: string,
    version: number,
    input: TInput,
    options?: { audience?: AudienceScope; signal?: AbortSignal; providerPackageId?: string }
  ): Promise<TOutput>;
  listDynamicContracts(kind?: DynamicContractKind, options?: DynamicContractQueryOptions): readonly DynamicContractSnapshot[];
  getDynamicContract(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    options?: DynamicContractQueryOptions
  ): DynamicContractSnapshot | undefined;
  validateDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T;
  coerceDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    fromVersion: number,
    targetVersion: number,
    payload: unknown
  ): T;
  bridgeDynamicContractPayload<T = unknown>(
    from: DynamicContractCoordinates,
    to: DynamicContractCoordinates,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T;
  allowsReadDomain(id: string, domain: StateDomain): boolean;
  allowsProposeDomain(id: string, domain: StateDomain): boolean;
  allowsAudienceScope(id: string, audience: AudienceScope, facet?: string): boolean;
  allowsNetworkAccess(id: string): boolean;
  createScopedView(policy: ScopedExtensionPolicy): ExtensionHostView;
}

interface ActiveDynamicContractEntry {
  contract: DefinedDynamicContract<unknown>;
  originPackageId: string;
  holders: Set<string>;
  parsersByPackage: Map<string, (raw: unknown) => unknown>;
}

interface ActiveDynamicMigrationEntry {
  migration: DynamicContractMigration<unknown, unknown>;
  packageId: string;
}

interface ActiveDynamicBridgeEntry {
  bridge: DynamicContractBridge<unknown, unknown>;
  packageId: string;
}

interface ActiveKitEntry {
  contract: DefinedKitContract<unknown, unknown>;
  packageId: string;
  invoke: (input: unknown, context: { audience: AudienceScope; signal?: AbortSignal }) => unknown | Promise<unknown>;
}

export interface ExtensionCoreHostOptions {
  readonly contractArchiveLedger?: ContractArchiveLedgerPort;
}

function findMissingRequiredConfigKeys(manifest: Ai0ExtensionManifest, config: PackageConfig): string[] {
  const fields = manifest.console_contributions?.config_fields;
  if (!fields || fields.length === 0) return [];
  const missing: string[] = [];
  for (const field of fields) {
    if (!field.required) continue;
    const val = config[field.key] ?? field.default;
    if (val === undefined || val === null || (typeof val === "string" && val.trim().length === 0)) {
      missing.push(field.key);
    }
  }
  return missing;
}

function resolveEffectiveContractTier(
  declaredTier: DynamicContractTier | undefined,
  manifest: Ai0ExtensionManifest,
  holderCount: number
): DynamicContractTier {
  if (declaredTier) return declaredTier;
  const isPureContractPackage =
    manifest.facets.length === 0 && Boolean(manifest.contracts?.defines && manifest.contracts.defines.length > 0);
  if (isPureContractPackage || holderCount > 1) return "shared_community";
  return "emergent_custom";
}

export class ExtensionCoreHost implements ExtensionHostView {
  readonly composition = new ExtensionComposition();
  private readonly contractArchiveLedger?: ContractArchiveLedgerPort;
  private readonly archivedFallbackContracts = new Map<string, ArchivedDynamicContractRecord>();
  private readonly packages = new Map<string, MountedPackage>();
  private readonly transitioning = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly services = new ServiceDirectory();
  private readonly dynamicContracts = new Map<string, ActiveDynamicContractEntry>();
  private readonly dynamicMigrations = new Map<string, ActiveDynamicMigrationEntry>();
  private readonly dynamicBridges = new Map<string, ActiveDynamicBridgeEntry>();
  private readonly activeKits = new Map<string, ActiveKitEntry[]>();
  private readonly issued = new WeakMap<
    FacetRegistration<unknown>,
    { registration: MountedPackage["registrations"][number]; binding: string }
  >();
  private readonly revoked = new Set<() => void>();
  private readonly listeners = new Set<(event: ExtensionHostChangeEvent) => void>();
  private generation = 0;

  constructor(options: ExtensionCoreHostOptions = {}) {
    this.contractArchiveLedger = options.contractArchiveLedger;
    for (const archived of options.contractArchiveLedger?.listArchivedContracts() ?? []) {
      this.archivedFallbackContracts.set(archived.id, structuredClone(archived));
    }
  }

  /**
   * Distilled AIRI readiness stage 1 (`announced`):
   * Registers a discovered manifest before activation so host onboarding / diagnostics can inspect config gaps.
   */
  announcePackage(manifestInput: Ai0ExtensionManifest, initialConfig: PackageConfig = {}): ExtensionPackageState {
    const manifest = Ai0ExtensionManifestSchema.parse(manifestInput);
    const id = manifest.extension_id;
    if (this.packages.has(id)) throw new Error(`Package already registered: ${id}`);
    const missing = findMissingRequiredConfigKeys(manifest, initialConfig);
    const pkg: MountedPackage = {
      manifest,
      activate: undefined,
      config: structuredClone(initialConfig),
      rev: (this.revisions.get(id) ?? -1) + 1,
      enabled: false,
      status: missing.length > 0 ? "config_needed" : "announced",
      ...(missing.length > 0 ? { missingConfigKeys: missing } : {}),
      registrations: [],
      disposers: []
    };
    this.transition(id, missing.length > 0 ? "config_needed" : "announced", () => {
      this.packages.set(id, pkg);
      this.revisions.set(id, pkg.rev);
    });
    return this.snapshot(pkg);
  }

  registerPackage(definition: ExtensionPackageDefinition, config: PackageConfig = {}) {
    return this.mountPackage(definition, config);
  }

  mountPackage(definition: ExtensionPackageDefinition, config: PackageConfig = {}) {
    const manifest = Ai0ExtensionManifestSchema.parse(definition.manifest);
    const id = manifest.extension_id;
    const existing = this.packages.get(id);
    if (existing && existing.status !== "announced" && existing.status !== "config_needed") {
      throw new Error(`Package already mounted: ${id}`);
    }
    const mergedConfig = existing ? { ...existing.config, ...structuredClone(config) } : structuredClone(config);
    const pkg: MountedPackage = {
      manifest,
      activate: definition.activate,
      config: mergedConfig,
      rev: (this.revisions.get(id) ?? -1) + 1,
      enabled: true,
      status: "configured",
      registrations: [],
      disposers: []
    };
    const missing = findMissingRequiredConfigKeys(manifest, mergedConfig);
    if (missing.length > 0) {
      pkg.status = "config_needed";
      pkg.missingConfigKeys = missing;
      this.transition(id, "config_needed", () => {
        this.packages.set(id, pkg);
        this.revisions.set(id, pkg.rev);
      });
      return this.snapshot(pkg);
    }
    this.transition(id, "mounted", () => {
      this.packages.set(id, pkg);
      this.revisions.set(id, pkg.rev);
      this.start(pkg);
    });
    return this.snapshot(pkg);
  }

  unmountPackage(id: string): boolean {
    const pkg = this.packages.get(id);
    if (!pkg) return false;
    this.transition(id, "unmounted", () => {
      this.packages.delete(id);
      this.stop(pkg, "disabled");
    });
    return true;
  }

  setPackageEnabled(id: string, enabled: boolean): void {
    const pkg = this.require(id);
    if (pkg.enabled === enabled && pkg.status !== "faulted_isolated" && pkg.status !== "announced") return;
    this.transition(id, "enabled_changed", () => {
      pkg.enabled = enabled;
      if (enabled) {
        const missing = findMissingRequiredConfigKeys(pkg.manifest, pkg.config);
        if (missing.length > 0) {
          pkg.status = "config_needed";
          pkg.missingConfigKeys = missing;
        } else {
          pkg.missingConfigKeys = undefined;
          this.start(pkg);
        }
      } else {
        this.stop(pkg, "disabled");
      }
    });
  }

  hotReloadPackage(id: string, config: PackageConfig, expectedRev: number): number {
    return this.configurePackage(id, config, expectedRev);
  }

  configurePackage(id: string, config: PackageConfig, expectedRev: number): number {
    const pkg = this.require(id);
    if (pkg.rev !== expectedRev) {
      throw new Error(`Extension revision conflict: expected ${expectedRev}, current ${pkg.rev}`);
    }
    const nextConfig = structuredClone(config);
    const missing = findMissingRequiredConfigKeys(pkg.manifest, nextConfig);
    this.transition(id, missing.length > 0 ? "config_needed" : "configured", () => {
      pkg.config = nextConfig;
      this.revisions.set(id, ++pkg.rev);
      this.stop(pkg, missing.length > 0 ? "config_needed" : "configured");
      pkg.missingConfigKeys = missing.length > 0 ? missing : undefined;
      if (pkg.enabled && missing.length === 0) {
        this.start(pkg);
      }
    });
    return pkg.rev;
  }

  listPackages(): ExtensionPackageState[] {
    return [...this.packages.values()].map((pkg) => this.snapshot(pkg));
  }

  getPackage(id: string): ExtensionPackageState | undefined {
    const pkg = this.packages.get(id);
    return pkg && this.snapshot(pkg);
  }

  setServiceAccess(consumer: string, ref: ExtensionServiceRef, allowed: boolean): void {
    this.services.setAccess(consumer, ref, allowed);
    this.notifyRevocations();
    this.emitChange({ packageId: consumer, reason: "service_updated" });
  }

  selectServiceProvider(ref: ExtensionServiceRef, packageId?: string): void {
    this.services.select(ref, packageId);
    this.notifyRevocations();
    this.emitChange({ packageId: packageId ?? ref.owner, reason: "service_updated" });
  }

  onDidChange(listener: (event: ExtensionHostChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  createScopedView(policy: ScopedExtensionPolicy): ExtensionHostView {
    return new ScopedExtensionView(this, policy);
  }

  bindService<I, O>(
    contract: ServiceContract<I, O>,
    providerPackageId: string,
    audience: AudienceScope = "only_owner"
  ) {
    return this.services.bindForHost(contract, providerPackageId, audience);
  }

  listKits(): readonly ActiveKitSnapshot[] {
    const out: ActiveKitSnapshot[] = [];
    for (const entries of this.activeKits.values()) {
      for (const item of entries) {
        const pkg = this.packages.get(item.packageId);
        if (pkg && pkg.status !== "active") continue;
        out.push({
          kitId: item.contract.kitId,
          version: item.contract.version,
          kind: item.contract.kind,
          providerPackageId: item.packageId,
          ...(item.contract.description !== undefined ? { description: item.contract.description } : {}),
          ...(item.contract.capabilityRisk !== undefined ? { capabilityRisk: item.contract.capabilityRisk } : {}),
          inputJsonSchema: structuredClone(item.contract.inputJsonSchema),
          outputJsonSchema: structuredClone(item.contract.outputJsonSchema)
        });
      }
    }
    return out;
  }

  async invokeKit<TInput = unknown, TOutput = unknown>(
    kitId: string,
    version: number,
    input: TInput,
    options: { audience?: AudienceScope; signal?: AbortSignal; providerPackageId?: string } = {}
  ): Promise<TOutput> {
    options.signal?.throwIfAborted();
    const key = `${kitId}@${version}`;
    const candidates = (this.activeKits.get(key) ?? []).filter((entry) => {
      if (options.providerPackageId && entry.packageId !== options.providerPackageId) return false;
      const pkg = this.packages.get(entry.packageId);
      if (pkg && pkg.status !== "active") return false;
      const aud = options.audience ?? "only_owner";
      if (pkg && !this.allowsAudienceScope(entry.packageId, aud)) return false;
      return true;
    });
    const target = candidates[0];
    if (!target) {
      throw new Error(`Kit unavailable or unauthorized: ${key}`);
    }
    const validatedIn = target.contract.parseInput!(structuredClone(input));
    const rawOut = await target.invoke(validatedIn, {
      audience: options.audience ?? "only_owner",
      ...(options.signal ? { signal: options.signal } : {})
    });
    options.signal?.throwIfAborted();
    return target.contract.parseOutput!(structuredClone(rawOut)) as TOutput;
  }

  /**
   * Registers an out-of-process peer Kit (e.g. from `/protocol/v0/ws` remote peer session)
   * with automatic revocation disposal when the peer disconnects.
   */
  registerExternalPeerKit<TInput = unknown, TOutput = unknown>(
    peerOwnerId: string,
    handler: KitProviderHandler<TInput, TOutput>
  ): () => void {
    const defined = defineKitContract(handler.contract);
    const key = `${defined.kitId}@${defined.version}`;
    const list = this.activeKits.get(key) ?? [];
    const entry: ActiveKitEntry = {
      contract: defined as DefinedKitContract<unknown, unknown>,
      packageId: peerOwnerId,
      invoke: handler.invoke as ActiveKitEntry["invoke"]
    };
    list.push(entry);
    this.activeKits.set(key, list);
    this.emitChange({ packageId: peerOwnerId, reason: "kit_updated", kitId: key });
    return () => {
      const current = this.activeKits.get(key);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) this.activeKits.delete(key);
      this.emitChange({ packageId: peerOwnerId, reason: "kit_updated", kitId: key });
    };
  }

  /**
   * Registers a dynamic contract announced by an out-of-process peer over `/protocol/v0/ws`
   * and returns an automatic withdrawal disposer bound to the peer's connection lifetime.
   */
  registerExternalDynamicContract<T = unknown>(
    peerOwnerId: string,
    descriptor: DynamicContractDescriptor<T>
  ): () => void {
    const defined = defineDynamicContract(descriptor);
    let entry = this.dynamicContracts.get(defined.id);
    const newlySpawned = !entry;
    if (entry && entry.contract.schemaFingerprint !== defined.schemaFingerprint) {
      throw new Error(
        `Dynamic contract schema conflict for ${defined.id}: peer ${peerOwnerId} fingerprint mismatches existing`
      );
    }
    if (!entry) {
      entry = {
        contract: defined as DefinedDynamicContract<unknown>,
        originPackageId: peerOwnerId,
        holders: new Set([peerOwnerId]),
        parsersByPackage: new Map([[peerOwnerId, defined.parse as (raw: unknown) => unknown]])
      };
      this.dynamicContracts.set(defined.id, entry);
    } else {
      entry.holders.add(peerOwnerId);
      entry.parsersByPackage.set(peerOwnerId, defined.parse as (raw: unknown) => unknown);
    }
    const archivedRecord: ArchivedDynamicContractRecord = {
      id: defined.id,
      kind: defined.kind,
      namespace: defined.namespace,
      name: defined.name,
      version: defined.version,
      tier: defined.tier ?? (entry.holders.size > 1 ? "shared_community" : "emergent_custom"),
      ...(defined.description !== undefined ? { description: defined.description } : {}),
      jsonSchema: structuredClone(defined.jsonSchema),
      schemaFingerprint: defined.schemaFingerprint,
      originPackageId: entry.originPackageId
    };
    this.archivedFallbackContracts.set(defined.id, archivedRecord);
    this.contractArchiveLedger?.saveContract(archivedRecord);
    if (newlySpawned) {
      this.emitChange({ packageId: peerOwnerId, reason: "contract_spawned", contractId: defined.id });
    }
    return () => {
      const current = this.dynamicContracts.get(defined.id);
      if (!current || !current.holders.has(peerOwnerId)) return;
      current.holders.delete(peerOwnerId);
      current.parsersByPackage.delete(peerOwnerId);
      if (current.holders.size === 0) {
        this.dynamicContracts.delete(defined.id);
        this.emitChange({ packageId: peerOwnerId, reason: "contract_withdrawn", contractId: defined.id });
      } else if (current.originPackageId === peerOwnerId) {
        current.originPackageId = [...current.holders][0]!;
      }
    };
  }

  listDynamicContracts(
    kind?: DynamicContractKind,
    options: DynamicContractQueryOptions = {}
  ): readonly DynamicContractSnapshot[] {
    const snapshots: DynamicContractSnapshot[] = [];
    const seenIds = new Set<string>();
    for (const entry of this.dynamicContracts.values()) {
      if (kind !== undefined && entry.contract.kind !== kind) continue;
      if (entry.holders.size === 0) continue;
      const originManifest = this.packages.get(entry.originPackageId)?.manifest;
      const tier = originManifest
        ? resolveEffectiveContractTier(entry.contract.tier, originManifest, entry.holders.size)
        : (entry.contract.tier ?? (entry.holders.size > 1 ? "shared_community" : "emergent_custom"));
      seenIds.add(entry.contract.id);
      snapshots.push({
        id: entry.contract.id,
        kind: entry.contract.kind,
        namespace: entry.contract.namespace,
        name: entry.contract.name,
        version: entry.contract.version,
        tier,
        lifecycleStatus: "active",
        ...(entry.contract.description !== undefined ? { description: entry.contract.description } : {}),
        jsonSchema: structuredClone(entry.contract.jsonSchema),
        schemaFingerprint: entry.contract.schemaFingerprint,
        originPackageId: entry.originPackageId,
        holders: [...entry.holders]
      });
    }

    if (options.includeArchived) {
      const archivedRecords = [
        ...this.archivedFallbackContracts.values(),
        ...(this.contractArchiveLedger?.listArchivedContracts(kind) ?? [])
      ];
      for (const rec of archivedRecords) {
        if (seenIds.has(rec.id)) continue;
        if (kind !== undefined && rec.kind !== kind) continue;
        seenIds.add(rec.id);
        snapshots.push({
          id: rec.id,
          kind: rec.kind,
          namespace: rec.namespace,
          name: rec.name,
          version: rec.version,
          tier: rec.tier,
          lifecycleStatus: "dormant_archived",
          ...(rec.description !== undefined ? { description: rec.description } : {}),
          jsonSchema: structuredClone(rec.jsonSchema),
          schemaFingerprint: rec.schemaFingerprint,
          originPackageId: rec.originPackageId,
          holders: []
        });
      }
    }
    return snapshots;
  }

  getDynamicContract(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    options: DynamicContractQueryOptions = {}
  ): DynamicContractSnapshot | undefined {
    const id = formatDynamicContractId(kind, namespace, name, version);
    return this.listDynamicContracts(kind, options).find((c) => c.id === id);
  }

  validateDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    payload: unknown,
    options: DynamicContractValidationOptions = {}
  ): T {
    const id = formatDynamicContractId(kind, namespace, name, version);
    const entry = this.dynamicContracts.get(id);
    if (entry && entry.holders.size > 0) {
      const firstActiveParser = entry.parsersByPackage.values().next().value;
      if (!firstActiveParser) {
        throw new Error(`Dynamic contract has no active validator: ${id}`);
      }
      return firstActiveParser(structuredClone(payload)) as T;
    }

    if (options.allowArchived) {
      const archived =
        this.archivedFallbackContracts.get(id) ?? this.contractArchiveLedger?.getArchivedContract(id);
      if (archived) {
        const cloned = structuredClone(payload);
        if (!validateJsonSchemaStructural(archived.jsonSchema, cloned)) {
          throw new Error(`Payload failed archived dynamic contract schema validation: ${id}`);
        }
        return cloned as T;
      }
    }

    throw new Error(`Dynamic contract unavailable: ${id}`);
  }

  coerceDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    fromVersion: number,
    targetVersion: number,
    payload: unknown
  ): T {
    if (fromVersion === targetVersion) {
      return this.validateDynamicContractPayload<T>(kind, namespace, name, targetVersion, payload);
    }

    const prefix = `${kind}:${namespace}.${name}:`;
    const adjacency = new Map<number, Array<{ toVersion: number; migrate: (val: unknown) => unknown }>>();
    for (const [migKey, entry] of this.dynamicMigrations.entries()) {
      if (!migKey.startsWith(prefix)) continue;
      const list = adjacency.get(entry.migration.fromVersion) ?? [];
      list.push({
        toVersion: entry.migration.toVersion,
        migrate: entry.migration.migrate
      });
      adjacency.set(entry.migration.fromVersion, list);
    }

    const queue: Array<{ ver: number; steps: Array<{ toVersion: number; migrate: (val: unknown) => unknown }> }> = [
      { ver: fromVersion, steps: [] }
    ];
    const visited = new Set<number>([fromVersion]);
    let foundPath: Array<{ toVersion: number; migrate: (val: unknown) => unknown }> | undefined;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const edge of adjacency.get(curr.ver) ?? []) {
        const nextSteps = [...curr.steps, edge];
        if (edge.toVersion === targetVersion) {
          foundPath = nextSteps;
          break;
        }
        if (!visited.has(edge.toVersion)) {
          visited.add(edge.toVersion);
          queue.push({ ver: edge.toVersion, steps: nextSteps });
        }
      }
      if (foundPath) break;
    }

    if (!foundPath) {
      throw new Error(
        `No dynamic contract migration path for ${kind}:${namespace}.${name} from v${fromVersion} to v${targetVersion}`
      );
    }

    let current: unknown = structuredClone(payload);
    if (this.getDynamicContract(kind, namespace, name, fromVersion, { includeArchived: true })) {
      current = this.validateDynamicContractPayload(kind, namespace, name, fromVersion, current, {
        allowArchived: true
      });
    }
    for (const hop of foundPath) {
      current = hop.migrate(structuredClone(current));
      if (this.getDynamicContract(kind, namespace, name, hop.toVersion)) {
        current = this.validateDynamicContractPayload(kind, namespace, name, hop.toVersion, current);
      }
    }
    return this.validateDynamicContractPayload<T>(kind, namespace, name, targetVersion, current);
  }

  bridgeDynamicContractPayload<T = unknown>(
    from: DynamicContractCoordinates,
    to: DynamicContractCoordinates,
    payload: unknown,
    options: DynamicContractValidationOptions = {}
  ): T {
    const sourceId = formatDynamicContractId(from.kind, from.namespace, from.name, from.version);
    const targetId = formatDynamicContractId(to.kind, to.namespace, to.name, to.version);
    if (sourceId === targetId) {
      return this.validateDynamicContractPayload<T>(
        to.kind,
        to.namespace,
        to.name,
        to.version,
        payload,
        options
      );
    }

    const edges = new Map<string, Array<{ toId: string; toCoords: DynamicContractCoordinates; fn: (v: unknown) => unknown }>>();
    for (const entry of this.dynamicBridges.values()) {
      const fId = formatDynamicContractId(
        entry.bridge.from.kind,
        entry.bridge.from.namespace,
        entry.bridge.from.name,
        entry.bridge.from.version
      );
      const tId = formatDynamicContractId(
        entry.bridge.to.kind,
        entry.bridge.to.namespace,
        entry.bridge.to.name,
        entry.bridge.to.version
      );
      const list = edges.get(fId) ?? [];
      list.push({ toId: tId, toCoords: entry.bridge.to, fn: entry.bridge.bridge });
      edges.set(fId, list);
    }

    const queue: Array<{ id: string; steps: Array<{ toCoords: DynamicContractCoordinates; fn: (v: unknown) => unknown }> }> = [
      { id: sourceId, steps: [] }
    ];
    const visited = new Set<string>([sourceId]);
    let foundSteps: Array<{ toCoords: DynamicContractCoordinates; fn: (v: unknown) => unknown }> | undefined;

    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const edge of edges.get(curr.id) ?? []) {
        const nextSteps = [...curr.steps, { toCoords: edge.toCoords, fn: edge.fn }];
        if (edge.toId === targetId) {
          foundSteps = nextSteps;
          break;
        }
        if (!visited.has(edge.toId)) {
          visited.add(edge.toId);
          queue.push({ id: edge.toId, steps: nextSteps });
        }
      }
      if (foundSteps) break;
    }

    if (!foundSteps) {
      throw new Error(`No dynamic contract bridge registered from ${sourceId} to ${targetId}`);
    }

    let current: unknown = this.validateDynamicContractPayload(
      from.kind,
      from.namespace,
      from.name,
      from.version,
      payload,
      options
    );
    for (const step of foundSteps) {
      current = step.fn(structuredClone(current));
    }
    return this.validateDynamicContractPayload<T>(
      to.kind,
      to.namespace,
      to.name,
      to.version,
      current,
      options
    );
  }

  /** End pending work immediately when this exact registration or one of its declared bindings expires. */
  leaseFacet<T>(entry: FacetRegistration<T>): { signal: AbortSignal; dispose(): void } {
    const controller = new AbortController();
    const check = () => {
      if (this.livePackage(entry)) return;
      this.revoked.delete(check);
      controller.abort(new Error("Extension registration revoked: " + entry.packageId));
    };
    this.revoked.add(check);
    check();
    return {
      signal: controller.signal,
      dispose: () => {
        this.revoked.delete(check);
      }
    };
  }

  private notifyRevocations() {
    for (const check of [...this.revoked]) check();
  }

  listFacets<T>(point: FacetPoint<T>): readonly FacetRegistration<T>[] {
    const result: FacetRegistration<T>[] = [];
    for (const pkg of this.packages.values()) {
      if (pkg.status !== "active") continue;
      const binding = pkg.services?.facetBinding(point.id);
      if (binding === undefined) continue;
      for (const registration of pkg.registrations) {
        if (registration.point.id !== point.id || registration.point.version !== point.version) continue;
        if (registration.binding !== binding) {
          registration.binding = binding;
          registration.generation = ++this.generation;
          registration.views = new WeakMap();
        }
        let entry = registration.views.get(point) as FacetRegistration<T> | undefined;
        if (!entry) {
          try {
            entry = Object.freeze({
              packageId: pkg.manifest.extension_id,
              facetId: point.id,
              generation: registration.generation,
              implementation: point === registration.point ? (registration.declared as T) : point.parse(registration.raw)
            });
          } catch (error) {
            this.isolate(pkg, error);
            break;
          }
          registration.views.set(point, entry);
          this.issued.set(entry, { registration, binding });
        }
        result.push(entry);
      }
    }
    return result.filter((entry) => this.livePackage(entry));
  }

  invokeFacet<T, R>(entry: FacetRegistration<T>, invoke: (implementation: T) => R): R | undefined {
    const pkg = this.livePackage(entry);
    if (!pkg) return undefined;
    try {
      const result = invoke(entry.implementation);
      return this.livePackage(entry) ? result : undefined;
    } catch (error) {
      if (!(error instanceof ServiceBindingError) && this.livePackage(entry)) {
        this.transition(entry.packageId, "faulted_isolated", () => this.isolate(pkg, error));
      }
      return undefined;
    }
  }

  async invokeFacetAsync<T, R>(
    entry: FacetRegistration<T>,
    invoke: (implementation: T) => R | Promise<R>
  ): Promise<R | undefined> {
    const pkg = this.livePackage(entry);
    if (!pkg) return undefined;
    try {
      const result = await invoke(entry.implementation);
      return this.livePackage(entry) ? result : undefined;
    } catch (error) {
      if (!(error instanceof ServiceBindingError) && this.livePackage(entry)) {
        this.isolate(pkg, error);
        this.emitChange({ packageId: entry.packageId, reason: "faulted_isolated" });
      }
      return undefined;
    }
  }

  allowsReadDomain(id: string, domain: StateDomain): boolean {
    return this.permissions(id)?.read_blackboard_domains.includes(domain) === true;
  }

  allowsProposeDomain(id: string, domain: StateDomain): boolean {
    return this.permissions(id)?.propose_mutation_domains.includes(domain) === true;
  }

  allowsAudienceScope(id: string, audience: AudienceScope, facet?: string): boolean {
    const ceiling = this.permissions(id)?.max_audience_scope;
    return (
      ceiling !== undefined &&
      (audience === "only_owner" || audience === ceiling || ceiling === "public_all") &&
      this.packages.get(id)?.services?.allowsAudience(audience, facet) === true
    );
  }

  allowsNetworkAccess(id: string): boolean {
    return this.permissions(id)?.network_access === true;
  }

  private emitChange(event: ExtensionHostChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Listener errors must never destabilize host transitions.
      }
    }
  }

  private transition(id: string, reason: ExtensionHostChangeEvent["reason"], update: () => void): void {
    if (this.transitioning.has(id)) throw new Error(`Package lifecycle is already changing: ${id}`);
    this.transitioning.add(id);
    try {
      update();
    } finally {
      this.transitioning.delete(id);
      this.notifyRevocations();
      this.emitChange({ packageId: id, reason });
    }
  }

  private permissions(id: string) {
    const pkg = this.packages.get(id);
    return pkg?.status === "active" ? pkg.manifest.permissions : undefined;
  }

  private snapshot({
    manifest,
    config,
    status,
    enabled,
    rev,
    missingConfigKeys,
    lastError,
    services
  }: MountedPackage): ExtensionPackageState {
    lastError ??= services?.effectError;
    return structuredClone({
      manifest,
      config,
      status: status === "active" && services?.waiting() ? "waiting_dependencies" : status,
      enabled,
      rev,
      ...(missingConfigKeys && missingConfigKeys.length > 0 ? { missingConfigKeys } : {}),
      ...(lastError === undefined ? {} : { lastError }),
      ...(services?.dependencies.size ? { serviceBindings: services.diagnostics() } : {})
    });
  }

  private require(id: string): MountedPackage {
    const pkg = this.packages.get(id);
    if (!pkg) throw new Error(`Unknown package: ${id}`);
    return pkg;
  }

  private livePackage(entry: FacetRegistration<unknown>) {
    const pkg = this.packages.get(entry.packageId);
    const view = this.issued.get(entry);
    return pkg?.status === "active" &&
      view &&
      pkg.registrations.includes(view.registration) &&
      pkg.services?.facetBinding(view.registration.point.id) === view.binding
      ? pkg
      : undefined;
  }

  private start(pkg: MountedPackage): void {
    const generation = ++this.generation;
    const services = this.services.prepare(pkg.manifest, generation);
    const registrations: MountedPackage["registrations"] = [];
    const stagedContracts: DefinedDynamicContract<unknown>[] = [];
    const stagedMigrations: DynamicContractMigration<unknown, unknown>[] = [];
    const stagedBridges: DynamicContractBridge<unknown, unknown>[] = [];
    const stagedKits: Array<{
      contract: DefinedKitContract<unknown, unknown>;
      invoke: ActiveKitEntry["invoke"];
    }> = [];
    const disposers: MountedPackage["disposers"] = [];
    let activating = true;
    const dispose = (cleanup: () => void) => {
      if (!activating) throw new Error("Extension activation has ended");
      disposers.push(cleanup);
    };
    pkg.lastError = undefined;
    try {
      const fiberHandle = this.composition.mount(pkg.manifest.extension_id, (cordisScope) => {
        cordisScope.effect(() => () => {
          // Cordis fiber cleanup linked to package lifecycle
        });
      });
      const cleanup = pkg.activate?.(
        {
          defineService: services.defineService.bind(services),
          provideService: services.provideService.bind(services),
          consumeService: services.consumeService.bind(services),
          whenServiceAvailable: services.whenServiceAvailable.bind(services),
          contributeFacet(point, implementation) {
            if (!activating || !pkg.manifest.facets.includes(point.id)) {
              throw new Error(`Facet contribution denied: ${point.id}`);
            }
            registrations.push({
              point,
              raw: implementation,
              declared: point.parse(implementation),
              generation,
              views: new WeakMap()
            });
          },
          registerDynamicContract: <T>(rawContract: DynamicContractDescriptor<T>): DefinedDynamicContract<T> => {
            if (!activating) {
              throw new Error("Extension activation has ended");
            }
            const defined = defineDynamicContract(rawContract);
            const existing = this.dynamicContracts.get(defined.id);
            if (existing && existing.contract.schemaFingerprint !== defined.schemaFingerprint) {
              throw new DynamicContractConflictError(defined.id, [...existing.holders]);
            }
            const archived =
              this.archivedFallbackContracts.get(defined.id) ??
              this.contractArchiveLedger?.getArchivedContract(defined.id);
            if (archived && archived.schemaFingerprint !== defined.schemaFingerprint) {
              throw new DynamicContractConflictError(defined.id, [archived.originPackageId]);
            }
            const stagedDup = stagedContracts.find((item) => item.id === defined.id);
            if (stagedDup && stagedDup.schemaFingerprint !== defined.schemaFingerprint) {
              throw new DynamicContractConflictError(defined.id, [pkg.manifest.extension_id]);
            }
            if (!stagedDup) {
              stagedContracts.push(defined as DefinedDynamicContract<unknown>);
            }
            return defined;
          },
          registerDynamicContractMigration: <TFrom, TTo>(rawMigration: DynamicContractMigration<TFrom, TTo>): void => {
            if (!activating) {
              throw new Error("Extension activation has ended");
            }
            const validated = defineDynamicContractMigration(rawMigration);
            stagedMigrations.push(validated as DynamicContractMigration<unknown, unknown>);
          },
          registerDynamicContractBridge: <TSource, TTarget>(
            rawBridge: DynamicContractBridge<TSource, TTarget>
          ): void => {
            if (!activating) {
              throw new Error("Extension activation has ended");
            }
            const validated = defineDynamicContractBridge(rawBridge);
            stagedBridges.push(validated as DynamicContractBridge<unknown, unknown>);
          },
          provideKit: <TInput, TOutput>(
            handler: KitProviderHandler<TInput, TOutput>
          ): DefinedKitContract<TInput, TOutput> => {
            if (!activating) {
              throw new Error("Extension activation has ended");
            }
            const defined = defineKitContract(handler.contract);
            stagedKits.push({
              contract: defined as DefinedKitContract<unknown, unknown>,
              invoke: handler.invoke as ActiveKitEntry["invoke"]
            });
            return defined;
          },
          onDispose: dispose
        },
        structuredClone(pkg.config)
      );
      if (cleanup) dispose(cleanup);
      pkg.fiberHandle = fiberHandle;
      pkg.registrations = registrations;
      pkg.disposers = disposers;
      pkg.status = "active";
      pkg.services = services;
      for (const defined of stagedContracts) {
        let entry = this.dynamicContracts.get(defined.id);
        const newlySpawned = !entry || entry.holders.size === 0;
        if (!entry) {
          entry = {
            contract: defined,
            originPackageId: pkg.manifest.extension_id,
            holders: new Set([pkg.manifest.extension_id]),
            parsersByPackage: new Map([[pkg.manifest.extension_id, defined.parse]])
          };
          this.dynamicContracts.set(defined.id, entry);
        } else {
          entry.holders.add(pkg.manifest.extension_id);
          entry.parsersByPackage.set(pkg.manifest.extension_id, defined.parse);
        }
        const archivedRecord: ArchivedDynamicContractRecord = {
          id: defined.id,
          kind: defined.kind,
          namespace: defined.namespace,
          name: defined.name,
          version: defined.version,
          tier: resolveEffectiveContractTier(defined.tier, pkg.manifest, entry.holders.size),
          ...(defined.description !== undefined ? { description: defined.description } : {}),
          jsonSchema: structuredClone(defined.jsonSchema),
          schemaFingerprint: defined.schemaFingerprint,
          originPackageId: entry.originPackageId
        };
        this.archivedFallbackContracts.set(defined.id, archivedRecord);
        this.contractArchiveLedger?.saveContract(archivedRecord);

        if (newlySpawned) {
          this.emitChange({
            packageId: pkg.manifest.extension_id,
            reason: "contract_spawned",
            contractId: defined.id
          });
        }
      }
      for (const mig of stagedMigrations) {
        const migKey = `${mig.kind}:${mig.namespace}.${mig.name}:${mig.fromVersion}->${mig.toVersion}`;
        this.dynamicMigrations.set(migKey, {
          migration: mig,
          packageId: pkg.manifest.extension_id
        });
      }
      for (const br of stagedBridges) {
        const brKey = `${formatDynamicContractId(br.from.kind, br.from.namespace, br.from.name, br.from.version)}=>${formatDynamicContractId(br.to.kind, br.to.namespace, br.to.name, br.to.version)}:${pkg.manifest.extension_id}`;
        this.dynamicBridges.set(brKey, {
          bridge: br,
          packageId: pkg.manifest.extension_id
        });
      }
      for (const kit of stagedKits) {
        const kitKey = `${kit.contract.kitId}@${kit.contract.version}`;
        const list = this.activeKits.get(kitKey) ?? [];
        list.push({
          contract: kit.contract,
          packageId: pkg.manifest.extension_id,
          invoke: kit.invoke
        });
        this.activeKits.set(kitKey, list);
      }
      this.services.publish(services);
    } catch (error) {
      pkg.disposers = disposers;
      this.isolate(pkg, error);
    } finally {
      activating = false;
      services.seal();
    }
  }

  private stop(pkg: MountedPackage, status: MountedPackage["status"]): void {
    const pkgId = pkg.manifest.extension_id;
    pkg.status = status;
    this.services.withdraw(pkgId);
    if (pkg.fiberHandle) {
      const handle = pkg.fiberHandle;
      pkg.fiberHandle = undefined;
      void handle.dispose().catch(() => undefined);
    }
    for (const [migKey, entry] of [...this.dynamicMigrations.entries()]) {
      if (entry.packageId === pkgId) {
        this.dynamicMigrations.delete(migKey);
      }
    }
    for (const [brKey, entry] of [...this.dynamicBridges.entries()]) {
      if (entry.packageId === pkgId) {
        this.dynamicBridges.delete(brKey);
      }
    }
    for (const [kitKey, entries] of [...this.activeKits.entries()]) {
      const remaining = entries.filter((item) => item.packageId !== pkgId);
      if (remaining.length === 0) this.activeKits.delete(kitKey);
      else this.activeKits.set(kitKey, remaining);
    }
    for (const [contractId, entry] of [...this.dynamicContracts.entries()]) {
      if (!entry.holders.has(pkgId)) continue;
      entry.holders.delete(pkgId);
      entry.parsersByPackage.delete(pkgId);
      if (entry.holders.size === 0) {
        this.dynamicContracts.delete(contractId);
        this.emitChange({
          packageId: pkgId,
          reason: "contract_withdrawn",
          contractId
        });
      } else if (entry.originPackageId === pkgId) {
        entry.originPackageId = [...entry.holders][0]!;
      }
    }
    pkg.services = undefined;
    pkg.registrations = [];
    for (const dispose of pkg.disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch (error) {
        pkg.lastError ??= error instanceof Error ? error.message : String(error);
      }
    }
  }

  private isolate(pkg: MountedPackage, error: unknown): void {
    pkg.lastError = error instanceof Error ? error.message : String(error);
    this.stop(pkg, "faulted_isolated");
    this.notifyRevocations();
  }
}
