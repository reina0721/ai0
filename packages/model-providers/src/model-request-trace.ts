import { createHash, randomUUID } from "node:crypto";
import type { PromptFragmentSource, StructuredRequestTrace, UpstreamStreamRequest } from "./upstream-model-contracts.js";

export const requestFingerprint = (value: unknown): string =>
  createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");

export interface ModelTraceField {
  id: string;
  content: string;
  group?: "tool" | "output";
}

export interface ModelRequestAssembly {
  fragments: Array<Omit<PromptFragmentSource, "text"> & { fingerprint?: string }>;
  outputContract?: string;
  outputSchemaFingerprint?: string;
  fields: Array<{ id: string; fingerprint: string }>;
}

export interface ModelRequestRecord<Prepared = never> {
  stepId: string;
  model: string;
  prepared?: Prepared;
  assembly: Prepared | ModelRequestAssembly;
  attempts: Array<{
    number: number;
    provider: string;
    preparedFingerprint?: string;
    serializedFingerprint?: string;
    fields: Array<{ pointer: string; fingerprint: string; sourceIds: string[] }>;
    modelFields?: Record<string, unknown>;
    recordedAt?: number;
  }>;
}

type ModelTraceRegistration<Prepared> = {
  stepId: string;
  model: string;
} & ({ kind: "prepared"; assembly: Prepared } | { kind: "wire"; assembly: ModelRequestAssembly });

export type ModelTraceLease<Prepared = never> = (
  registration: ModelTraceRegistration<Prepared>,
  logical: readonly ModelTraceField[],
  provider: string,
  send?: typeof fetch
) => typeof fetch;

interface JournalEntry<Prepared> {
  registration: ModelTraceRegistration<Prepared>;
  prepared?: Prepared;
  attempts: ModelRequestRecord<Prepared>["attempts"];
}

const modelFields = new Set(["model", "system", "messages", "prompt", "tools", "tool_choice", "response_format",
  "output_config", "thinking", "reasoning", "reasoning_effort", "temperature", "max_tokens", "max_completion_tokens"]);

function describeWire(payload: Record<string, unknown>, logical: readonly ModelTraceField[]) {
  const fields: ModelRequestRecord["attempts"][number]["fields"] = [];
  const selected = Object.fromEntries(Object.entries(payload).filter(([key]) => modelFields.has(key)));
  function visit(value: unknown, pointer: string) {
    if (value !== null && typeof value === "object" && Object.keys(value).length) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1"));
      }
    } else {
      const sources = logical.filter(item => {
        if (typeof value !== "string" || !item.content) return false;
        if (item.group === "tool") return pointer.startsWith("/tools/") && value === item.content;
        if (item.group === "output") return pointer.startsWith("/response_format/") && value === item.content;
        if (!/^\/(?:messages\/\d+\/content(?:\/|$)|system(?:\/|$)|prompt(?:\/|$))/.test(pointer)) return false;
        return value.includes(item.content) || value.includes(JSON.stringify(item.content).slice(1, -1));
      });
      const sourceIds = sources.map(item => item.id);
      fields.push({ pointer, fingerprint: requestFingerprint(value), sourceIds });
    }
  }
  visit(selected, "");
  return { fields, selected };
}

/** Local process journal for requests and optional cloneable caller preparation. */
export class ModelRequestJournal<Prepared = never> {
  private readonly records = new Map<string, JournalEntry<Prepared>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private generation = 0;

  constructor(private readonly options: { captureBodies?: boolean; ttlMs?: number; maxSteps?: number; now?: () => number } = {}) {
    if (!Number.isSafeInteger(options.maxSteps ?? 128) || (options.maxSteps ?? 128) < 1) throw new RangeError("Invalid maxSteps");
    if (!Number.isFinite(options.ttlMs ?? 1) || (options.ttlMs ?? 1) <= 0) throw new RangeError("Invalid trace TTL");
  }

  lease(): ModelTraceLease<Prepared> {
    const generation = this.generation;
    const owned = new WeakSet<JournalEntry<Prepared>>();
    return (registration, logical, provider, send) => {
      const { stepId, model } = registration;
      const previous = this.records.get(stepId);
      let entry: JournalEntry<Prepared> = { registration, attempts: [] };
      if (previous && owned.has(previous)) {
        // The driver and transport observe the same logical step, including transport retries.
        if (registration.kind === "prepared" && previous.registration.kind === "wire") {
          previous.prepared = registration.assembly;
          previous.registration = { ...previous.registration, model };
        } else {
          if (registration.kind === "wire" && previous.registration.kind === "prepared") {
            previous.prepared = previous.registration.assembly;
          }
          previous.registration = registration;
        }
        entry = previous;
      } else if (this.generation === generation) {
        this.remove(stepId);
        owned.add(entry);
        this.records.set(stepId, entry);
        while (this.records.size > (this.options.maxSteps ?? 128)) this.remove(this.records.keys().next().value!);
        const ttl = Math.min(this.options.ttlMs ?? 86_400_000, 86_400_000);
        this.timers.set(stepId, setTimeout(() => this.remove(stepId), ttl).unref());
      }
      return async (url, init) => {
        if (this.records.get(stepId) === entry) {
          let body: unknown;
          let serializedFingerprint: string | undefined;
          try {
            const serialized = init?.body ?? (url instanceof Request ? await url.clone().text() : undefined);
            if (typeof serialized === "string") {
              serializedFingerprint = requestFingerprint(serialized);
              body = JSON.parse(serialized, (key, value: unknown) => {
                if (typeof value === "string" && (/^data:[^;,]+;base64,/i.test(value) || key === "data" && /^[A-Za-z0-9+/=]+$/.test(value) && value.length > 8)) {
                  return "[binary:" + requestFingerprint(value) + "]";
                }
                return value;
              });
            }
          } catch { /* Preserve transport behaviour for unsupported bodies. */ }
          if (this.records.get(stepId) === entry) {
            const { fields, selected } = describeWire(body && typeof body === "object" ? body as Record<string, unknown> : {}, logical);
            const prepared = registration.kind === "prepared" ? registration.assembly : entry.prepared;
            const preparedFingerprint = prepared && typeof prepared === "object" && "fingerprint" in prepared &&
              typeof prepared.fingerprint === "string" ? prepared.fingerprint : undefined;
            entry.attempts.push({ number: entry.attempts.length + 1, provider, fields, serializedFingerprint, preparedFingerprint, recordedAt: this.options.now?.(),
              ...(this.options.captureBodies ? { modelFields: selected } : {}) });
          }
        }
        return (send ?? globalThis.fetch)(url, init);
      };
    };
  }

  has(stepId: string) { return this.records.has(stepId); }

  read(stepId: string): ModelRequestRecord<Prepared> | undefined {
    const entry = this.records.get(stepId);
    if (!entry) return undefined;
    return structuredClone({
      stepId,
      model: entry.registration.model,
      assembly: entry.registration.assembly,
      attempts: entry.attempts,
      ...(entry.prepared !== undefined ? { prepared: entry.prepared } : {})
    });
  }

  clear() {
    this.generation++;
    for (const stepId of this.records.keys()) this.remove(stepId);
  }

  private remove(stepId: string) {
    clearTimeout(this.timers.get(stepId));
    this.timers.delete(stepId);
    this.records.delete(stepId);
  }
}

export function traceStreamRequest(
  lease: ModelTraceLease, request: UpstreamStreamRequest, provider: string, model: string, send: typeof fetch
) {
  const logical: ModelTraceField[] = request.messages.map((message, index) => ({
    id: `message/${index}`,
    content: message.role === "tool" ? message.result
      : typeof message.content === "string" ? message.content : JSON.stringify(message.content)
  }));
  return lease({
    kind: "wire", stepId: request.traceStepId ?? randomUUID(), model,
    assembly: {
      fields: logical.map(({ id, content }) => ({ id, fingerprint: requestFingerprint(content) })),
      fragments: [],
      outputSchemaFingerprint: request.outputSchema && requestFingerprint(request.outputSchema)
    }
  }, logical, provider, send);
}

export function traceStructuredRequest(lease: ModelTraceLease | undefined, provider: string, model: string,
  request: { system: string; observation: string; trace?: StructuredRequestTrace; outputSchema?: Readonly<Record<string, unknown>> },
  send?: typeof fetch) {
  if (!lease) return undefined;
  const logical = [{ id: "system", content: request.system }, { id: "observation", content: request.observation }];
  const fields = logical.map(item => ({ id: item.id, fingerprint: requestFingerprint(item.content) }));
  const fragments = (request.trace?.fragments ?? []).map(({ text, ...source }) => {
    if (text && (request[source.field].includes(text) || request[source.field].includes(JSON.stringify(text).slice(1, -1)))) {
      logical.push({ id: source.id, content: text });
    }
    return { ...source, ...(text === undefined ? {} : { fingerprint: requestFingerprint(text) }) };
  });
  return lease({ kind: "wire", stepId: request.trace?.stepId ?? randomUUID(), model,
    assembly: { fields, fragments, outputContract: request.trace?.outputContract,
      outputSchemaFingerprint: request.outputSchema && requestFingerprint(request.outputSchema) } }, logical, provider, send);
}
