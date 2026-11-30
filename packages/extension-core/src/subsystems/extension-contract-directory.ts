import type { KernelBrandExtensionManifest, AudienceScope } from "@kernelbrand/protocol";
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
import type {
  ActiveKitSnapshot,
  DynamicContractQueryOptions,
  DynamicContractValidationOptions,
  ExtensionActivationScope,
  ExtensionHostChangeEvent,
  ExtensionPackageState,
  KitProviderHandler
} from "./extension-host.js";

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

function resolveEffectiveContractTier(
  declaredTier: DynamicContractTier | undefined,
  manifest: KernelBrandExtensionManifest | undefined,
  holderCount: number
): DynamicContractTier {
  if (declaredTier) return declaredTier;
  const isPureContractPackage =
    manifest?.facets.length === 0 && Boolean(manifest.contracts?.defines?.length);
  if (isPureContractPackage || holderCount > 1) return "shared_community";
  return "emergent_custom";
}

export class ExtensionContractDirectory {
  private readonly archivedFallbackContracts = new Map<string, ArchivedDynamicContractRecord>();
  private readonly dynamicContracts = new Map<string, ActiveDynamicContractEntry>();
  private readonly dynamicMigrations = new Map<string, ActiveDynamicMigrationEntry>();
  private readonly dynamicBridges = new Map<string, ActiveDynamicBridgeEntry>();
  private readonly activeKits = new Map<string, ActiveKitEntry[]>();

  constructor(
    private readonly contractArchiveLedger: ContractArchiveLedgerPort | undefined,
    private readonly host: {
      getPackage(id: string): ExtensionPackageState | undefined;
      allowsAudienceScope(id: string, audience: AudienceScope): boolean;
      emitChange(event: ExtensionHostChangeEvent): void;
    }
  ) {}

  private getArchivedContract(id: string): ArchivedDynamicContractRecord | undefined {
    return this.contractArchiveLedger
      ? this.contractArchiveLedger.getArchivedContract(id)
      : this.archivedFallbackContracts.get(id);
  }

  private checkDynamicContractIdentity(defined: DefinedDynamicContract<unknown>): void {
    const existing = this.dynamicContracts.get(defined.id);
    if (existing && existing.contract.schemaFingerprint !== defined.schemaFingerprint) {
      throw new DynamicContractConflictError(defined.id, [...existing.holders]);
    }
    const archived = this.getArchivedContract(defined.id);
    if (archived && archived.schemaFingerprint !== defined.schemaFingerprint) {
      throw new DynamicContractConflictError(defined.id, [archived.originPackageId]);
    }
  }

  private archiveContracts(records: readonly ArchivedDynamicContractRecord[]): void {
    if (records.length === 0) return;
    if (this.contractArchiveLedger) {
      this.contractArchiveLedger.saveContracts(records);
      return;
    }
    for (const record of records) this.archivedFallbackContracts.set(record.id, record);
  }

  private describeArchive(
    defined: DefinedDynamicContract<unknown>,
    holderId: string,
    manifest?: KernelBrandExtensionManifest
  ): ArchivedDynamicContractRecord {
    const entry = this.dynamicContracts.get(defined.id);
    const originPackageId = entry?.originPackageId ?? holderId;
    const originManifest = entry ? this.host.getPackage(originPackageId)?.manifest : manifest;
    const holderCount = entry && !entry.holders.has(holderId) ? entry.holders.size + 1 : entry?.holders.size ?? 1;
    const tier = resolveEffectiveContractTier((entry?.contract ?? defined).tier, originManifest, holderCount);
    return {
      id: defined.id,
      kind: defined.kind,
      namespace: defined.namespace,
      name: defined.name,
      version: defined.version,
      tier,
      ...(defined.description !== undefined ? { description: defined.description } : {}),
      jsonSchema: structuredClone(defined.jsonSchema),
      schemaFingerprint: defined.schemaFingerprint,
      originPackageId
    };
  }

  listKits(): readonly ActiveKitSnapshot[] {
    const out: ActiveKitSnapshot[] = [];
    for (const entries of this.activeKits.values()) {
      for (const item of entries) {
        const pkg = this.host.getPackage(item.packageId);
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
      const pkg = this.host.getPackage(entry.packageId);
      if (pkg && pkg.status !== "active") return false;
      const aud = options.audience ?? "only_owner";
      if (pkg && !this.host.allowsAudienceScope(entry.packageId, aud)) return false;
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
    this.host.emitChange({ packageId: peerOwnerId, reason: "kit_updated", kitId: key });
    return () => {
      const current = this.activeKits.get(key);
      if (!current) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) current.splice(idx, 1);
      if (current.length === 0) this.activeKits.delete(key);
      this.host.emitChange({ packageId: peerOwnerId, reason: "kit_updated", kitId: key });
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
    this.checkDynamicContractIdentity(defined);
    let entry = this.dynamicContracts.get(defined.id);
    const newlySpawned = !entry;
    this.archiveContracts([this.describeArchive(defined, peerOwnerId)]);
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
    if (newlySpawned) {
      this.host.emitChange({ packageId: peerOwnerId, reason: "contract_spawned", contractId: defined.id });
    }
    return () => {
      const current = this.dynamicContracts.get(defined.id);
      if (!current || !current.holders.has(peerOwnerId)) return;
      current.holders.delete(peerOwnerId);
      current.parsersByPackage.delete(peerOwnerId);
      if (current.holders.size === 0) {
        this.dynamicContracts.delete(defined.id);
        this.host.emitChange({ packageId: peerOwnerId, reason: "contract_withdrawn", contractId: defined.id });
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
      const originManifest = this.host.getPackage(entry.originPackageId)?.manifest;
      const tier = resolveEffectiveContractTier(entry.contract.tier, originManifest, entry.holders.size);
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
      const archivedRecords = this.contractArchiveLedger
        ? this.contractArchiveLedger.listArchivedContracts(kind)
        : this.archivedFallbackContracts.values();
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
          tier: rec.tier ?? "emergent_custom",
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
      const archived = this.getArchivedContract(id);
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

  prepareLocal(manifest: KernelBrandExtensionManifest, isActivating: () => boolean): {
    scope: Pick<ExtensionActivationScope, "registerDynamicContract" | "registerDynamicContractMigration" | "registerDynamicContractBridge" | "provideKit">;
    publish(): void;
  } {
    const stagedContracts: DefinedDynamicContract<unknown>[] = [];
    const stagedMigrations: DynamicContractMigration<unknown, unknown>[] = [];
    const stagedBridges: DynamicContractBridge<unknown, unknown>[] = [];
    const stagedKits: Array<{
      contract: DefinedKitContract<unknown, unknown>;
      invoke: ActiveKitEntry["invoke"];
    }> = [];
    const scope: Pick<ExtensionActivationScope, "registerDynamicContract" | "registerDynamicContractMigration" | "registerDynamicContractBridge" | "provideKit"> = {
      registerDynamicContract: <T>(rawContract: DynamicContractDescriptor<T>): DefinedDynamicContract<T> => {
        if (!isActivating()) {
          throw new Error("Extension activation has ended");
        }
        const defined = defineDynamicContract(rawContract);
        this.checkDynamicContractIdentity(defined);
        const stagedDup = stagedContracts.find((item) => item.id === defined.id);
        if (stagedDup && stagedDup.schemaFingerprint !== defined.schemaFingerprint) {
          throw new DynamicContractConflictError(defined.id, [manifest.extension_id]);
        }
        if (!stagedDup) {
          stagedContracts.push(defined as DefinedDynamicContract<unknown>);
        }
        return defined;
      },
      registerDynamicContractMigration: <TFrom, TTo>(rawMigration: DynamicContractMigration<TFrom, TTo>): void => {
        if (!isActivating()) {
          throw new Error("Extension activation has ended");
        }
        const validated = defineDynamicContractMigration(rawMigration);
        stagedMigrations.push(validated as DynamicContractMigration<unknown, unknown>);
      },
      registerDynamicContractBridge: <TSource, TTarget>(
        rawBridge: DynamicContractBridge<TSource, TTarget>
      ): void => {
        if (!isActivating()) {
          throw new Error("Extension activation has ended");
        }
        const validated = defineDynamicContractBridge(rawBridge);
        stagedBridges.push(validated as DynamicContractBridge<unknown, unknown>);
      },
      provideKit: <TInput, TOutput>(
        handler: KitProviderHandler<TInput, TOutput>
      ): DefinedKitContract<TInput, TOutput> => {
        if (!isActivating()) {
          throw new Error("Extension activation has ended");
        }
        const defined = defineKitContract(handler.contract);
        stagedKits.push({
          contract: defined as DefinedKitContract<unknown, unknown>,
          invoke: handler.invoke as ActiveKitEntry["invoke"]
        });
        return defined;
      },
    };
    return {
      scope,
      publish: () => {
        const records = stagedContracts.map(defined => {
          this.checkDynamicContractIdentity(defined);
          return this.describeArchive(defined, manifest.extension_id, manifest);
        });
        this.archiveContracts(records);
        for (const defined of stagedContracts) {
          let entry = this.dynamicContracts.get(defined.id);
          const newlySpawned = !entry || entry.holders.size === 0;
          if (!entry) {
            entry = {
              contract: defined,
              originPackageId: manifest.extension_id,
              holders: new Set([manifest.extension_id]),
              parsersByPackage: new Map([[manifest.extension_id, defined.parse]])
            };
            this.dynamicContracts.set(defined.id, entry);
          } else {
            entry.holders.add(manifest.extension_id);
            entry.parsersByPackage.set(manifest.extension_id, defined.parse);
          }

          if (newlySpawned) {
            this.host.emitChange({
              packageId: manifest.extension_id,
              reason: "contract_spawned",
              contractId: defined.id
            });
          }
        }
        for (const mig of stagedMigrations) {
          const migKey = `${mig.kind}:${mig.namespace}.${mig.name}:${mig.fromVersion}->${mig.toVersion}`;
          this.dynamicMigrations.set(migKey, {
            migration: mig,
            packageId: manifest.extension_id
          });
        }
        for (const br of stagedBridges) {
          const brKey = `${formatDynamicContractId(br.from.kind, br.from.namespace, br.from.name, br.from.version)}=>${formatDynamicContractId(br.to.kind, br.to.namespace, br.to.name, br.to.version)}:${manifest.extension_id}`;
          this.dynamicBridges.set(brKey, {
            bridge: br,
            packageId: manifest.extension_id
          });
        }
        for (const kit of stagedKits) {
          const kitKey = `${kit.contract.kitId}@${kit.contract.version}`;
          const list = this.activeKits.get(kitKey) ?? [];
          list.push({
            contract: kit.contract,
            packageId: manifest.extension_id,
            invoke: kit.invoke
          });
          this.activeKits.set(kitKey, list);
        }
      }
    };
  }

  withdrawLocal(pkgId: string): void {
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
        this.host.emitChange({
          packageId: pkgId,
          reason: "contract_withdrawn",
          contractId
        });
      } else if (entry.originPackageId === pkgId) {
        entry.originPackageId = [...entry.holders][0]!;
      }
    }
  }
}
