import {
  KernelBrandExtensionManifestSchema,
  type KernelBrandExtensionManifest,
  type AudienceScope,
  type ExtensionLifecycleStatus,
  type ExtensionServiceRef,
  type StateDomain
} from "@kernelbrand/protocol";
import { ExtensionComposition } from "../kernel/composition.js";
import type {
  ContractArchiveLedgerPort,
  DefinedDynamicContract,
  DefinedKitContract,
  DynamicContractBridge,
  DynamicContractCoordinates,
  DynamicContractDescriptor,
  DynamicContractKind,
  DynamicContractMigration,
  DynamicContractSnapshot,
  KitContractDescriptor
} from "../kernel/dynamic-contract.js";
import type { FacetPoint } from "../kernel/facet-point.js";
import { ServiceBindingError, type ServiceContract, type ServiceStatus } from "../kernel/service-contract.js";
import { ScopedExtensionView, type ScopedExtensionPolicy } from "./scoped-view.js";
import { ExtensionContractDirectory } from "./extension-contract-directory.js";
import { ServiceDirectory, type ServiceActivation, type ServiceActivationScope } from "./service-directory.js";

export type PackageConfig = Readonly<Record<string, unknown>>;
type ExtensionCleanup = () => void | Promise<void>;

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
  onDispose(dispose: ExtensionCleanup): void;
}

export interface ExtensionPackageDefinition {
  manifest: KernelBrandExtensionManifest;
  activate?(scope: ExtensionActivationScope, config: PackageConfig): void | ExtensionCleanup;
}

export interface FacetRegistration<T> {
  readonly packageId: string;
  readonly facetId: string;
  readonly generation: number;
  readonly implementation: T;
}

export interface ExtensionPackageState {
  manifest: KernelBrandExtensionManifest;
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
  disposers: ExtensionCleanup[];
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

export interface ExtensionCoreHostOptions {
  readonly contractArchiveLedger?: ContractArchiveLedgerPort;
}

function findMissingRequiredConfigKeys(manifest: KernelBrandExtensionManifest, config: PackageConfig): string[] {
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

export class ExtensionCoreHost implements ExtensionHostView {
  readonly composition = new ExtensionComposition();
  private readonly contracts: ExtensionContractDirectory;
  private readonly packages = new Map<string, MountedPackage>();
  private readonly transitioning = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly services = new ServiceDirectory();
  private readonly issued = new WeakMap<
    FacetRegistration<unknown>,
    { registration: MountedPackage["registrations"][number]; binding: string }
  >();
  private readonly revoked = new Set<() => void>();
  private readonly listeners = new Set<(event: ExtensionHostChangeEvent) => void>();
  private readonly pendingDisposals = new Set<Promise<void>>();
  private disposal?: Promise<void>;
  private generation = 0;

  constructor(options: ExtensionCoreHostOptions = {}) {
    this.contracts = new ExtensionContractDirectory(options.contractArchiveLedger, {
      getPackage: (id) => this.packages.get(id),
      allowsAudienceScope: (id, audience) => this.allowsAudienceScope(id, audience),
      emitChange: (event) => this.emitChange(event)
    });
  }

  /**
   * Distilled AIRI readiness stage 1 (`announced`):
   * Registers a discovered manifest before activation so host onboarding / diagnostics can inspect config gaps.
   */
  announcePackage(manifestInput: KernelBrandExtensionManifest, initialConfig: PackageConfig = {}): ExtensionPackageState {
    const manifest = KernelBrandExtensionManifestSchema.parse(manifestInput);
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
    const manifest = KernelBrandExtensionManifestSchema.parse(definition.manifest);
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

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    let resolveDisposal!: () => void;
    let rejectDisposal!: (error: unknown) => void;
    this.disposal = new Promise<void>((resolve, reject) => {
      resolveDisposal = resolve;
      rejectDisposal = reject;
    });
    try {
      for (const id of this.packages.keys()) this.unmountPackage(id);
      void Promise.all([this.composition.dispose(), ...this.pendingDisposals]).then(() => resolveDisposal(), rejectDisposal);
    } catch (error) {
      rejectDisposal(error);
    }
    return this.disposal;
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
    return this.contracts.listKits();
  }

  invokeKit<TInput = unknown, TOutput = unknown>(
    kitId: string,
    version: number,
    input: TInput,
    options?: { audience?: AudienceScope; signal?: AbortSignal; providerPackageId?: string }
  ): Promise<TOutput> {
    return this.contracts.invokeKit<TInput, TOutput>(kitId, version, input, options);
  }

  registerExternalPeerKit<TInput = unknown, TOutput = unknown>(
    peerOwnerId: string,
    handler: KitProviderHandler<TInput, TOutput>
  ): () => void {
    return this.contracts.registerExternalPeerKit(peerOwnerId, handler);
  }

  registerExternalDynamicContract<T = unknown>(
    peerOwnerId: string,
    descriptor: DynamicContractDescriptor<T>
  ): () => void {
    return this.contracts.registerExternalDynamicContract(peerOwnerId, descriptor);
  }

  listDynamicContracts(kind?: DynamicContractKind, options?: DynamicContractQueryOptions): readonly DynamicContractSnapshot[] {
    return this.contracts.listDynamicContracts(kind, options);
  }

  getDynamicContract(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    options?: DynamicContractQueryOptions
  ): DynamicContractSnapshot | undefined {
    return this.contracts.getDynamicContract(kind, namespace, name, version, options);
  }

  validateDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    version: number,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T {
    return this.contracts.validateDynamicContractPayload<T>(kind, namespace, name, version, payload, options);
  }

  coerceDynamicContractPayload<T = unknown>(
    kind: DynamicContractKind,
    namespace: string,
    name: string,
    fromVersion: number,
    targetVersion: number,
    payload: unknown
  ): T {
    return this.contracts.coerceDynamicContractPayload<T>(kind, namespace, name, fromVersion, targetVersion, payload);
  }

  bridgeDynamicContractPayload<T = unknown>(
    from: DynamicContractCoordinates,
    to: DynamicContractCoordinates,
    payload: unknown,
    options?: DynamicContractValidationOptions
  ): T {
    return this.contracts.bridgeDynamicContractPayload<T>(from, to, payload, options);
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
    const disposers: MountedPackage["disposers"] = [];
    let activating = true;
    const contractActivation = this.contracts.prepareLocal(pkg.manifest, () => activating);
    const dispose = (cleanup: ExtensionCleanup) => {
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
          ...contractActivation.scope,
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
      contractActivation.publish();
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
    this.contracts.withdrawLocal(pkgId);
    pkg.services = undefined;
    pkg.registrations = [];
    for (const dispose of pkg.disposers.splice(0).reverse()) {
      try {
        const pending = dispose();
        if (pending) {
          const tracked = pending
            .catch(error => { pkg.lastError ??= error instanceof Error ? error.message : String(error); })
            .finally(() => this.pendingDisposals.delete(tracked));
          this.pendingDisposals.add(tracked);
        }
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
