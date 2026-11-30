import {
  ControlSignalSchema,
  DeliveryReceiptSchema,
  ExpressionEnvelopeSchema,
  HandshakeAckSchema,
  HandshakeManifestSchema,
  PerceptionEnvelopeSchema,
  ProtocolRpcMessageSchema,
  RemoteContractAnnounceParamsSchema,
  RemoteKitInvokeParamsSchema,
  RemoteKitRegistrationParamsSchema,
  type ControlSignal,
  type DeliveryReceipt,
  type ExpressionEnvelope,
  type HandshakeAck,
  type HandshakeManifest,
  type JsonRpcValue,
  type PerceptionEnvelope,
  type RemoteContractAnnounceParams,
  type RemoteKitInvokeParams,
  type RemoteKitRegistrationParams
} from "@kernelbrand/protocol";

/**
 * Transport-agnostic full-duplex wire port (distilled from AIRI's `@proj-airi/server-sdk`):
 * Works over browser/Node standard WebSocket, Electron IPC, MessagePort, or deterministic test channels.
 */
export interface DuplexPeerWireTransport {
  send(rawJsonFrame: string): void;
  onMessage(listener: (rawJsonFrame: string) => void): () => void;
  onClose?(listener: (reason?: string) => void): () => void;
  close(): void;
}

export interface KernelBrandPeerClientOptions {
  readonly transport: DuplexPeerWireTransport;
  readonly manifest: HandshakeManifest;
  readonly requestTimeoutMs?: number;
}

export interface KernelBrandPeerClient {
  readonly isConnected: boolean;
  readonly sessionAck?: HandshakeAck;
  connect(signal?: AbortSignal): Promise<HandshakeAck>;
  sendPerception(envelope: PerceptionEnvelope): Promise<JsonRpcValue>;
  sendReceipt(receipt: DeliveryReceipt): Promise<JsonRpcValue>;
  sendControl(signalFrame: ControlSignal): Promise<JsonRpcValue>;
  announceDynamicContract(contract: RemoteContractAnnounceParams): Promise<JsonRpcValue>;
  registerKit<TInput = unknown, TOutput = unknown>(
    spec: RemoteKitRegistrationParams,
    handler: (input: TInput, meta: { callId: string; audienceScope: string }) => TOutput | Promise<TOutput>
  ): Promise<() => void>;
  invokeRemoteKit<TOutput = unknown>(params: RemoteKitInvokeParams): Promise<TOutput>;
  onExpression(listener: (envelope: ExpressionEnvelope) => void): () => void;
  onControl(listener: (signal: ControlSignal) => void): () => void;
  onStreamEvent(listener: (event: Readonly<Record<string, unknown>>) => void): () => void;
  close(): void;
}

export function wrapWebSocketTransport(ws: {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { data?: unknown; reason?: string }) => void): void;
  removeEventListener(type: string, listener: (ev: { data?: unknown; reason?: string }) => void): void;
}): DuplexPeerWireTransport {
  return {
    send: (frame) => ws.send(frame),
    onMessage(listener) {
      const handler = (ev: { data?: unknown }) => {
        if (typeof ev.data === "string") listener(ev.data);
      };
      ws.addEventListener("message", handler);
      return () => ws.removeEventListener("message", handler);
    },
    onClose(listener) {
      const handler = (ev: { reason?: string }) => listener(ev.reason);
      ws.addEventListener("close", handler);
      return () => ws.removeEventListener("close", handler);
    },
    close: () => ws.close()
  };
}

export function createKernelBrandPeerClient(options: KernelBrandPeerClientOptions): KernelBrandPeerClient {
  const timeoutMs = Math.max(250, options.requestTimeoutMs ?? 15_000);
  const validatedManifest = HandshakeManifestSchema.parse(options.manifest);
  let nextRpcId = 1;
  let connected = false;
  let ackSnapshot: HandshakeAck | undefined;

  const pendingRequests = new Map<
    string | number,
    { resolve: (val: JsonRpcValue) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const kitHandlers = new Map<
    string,
    (input: unknown, meta: { callId: string; audienceScope: string }) => unknown | Promise<unknown>
  >();
  const expressionListeners = new Set<(envelope: ExpressionEnvelope) => void>();
  const controlListeners = new Set<(signal: ControlSignal) => void>();
  const streamListeners = new Set<(event: Readonly<Record<string, unknown>>) => void>();

  const rejectAllPending = (reason: string) => {
    for (const [, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    pendingRequests.clear();
  };

  const unsubscribeMessage = options.transport.onMessage((rawFrame) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawFrame);
    } catch {
      return;
    }

    if (
      typeof parsedJson === "object" &&
      parsedJson !== null &&
      "type" in parsedJson &&
      (parsedJson as { type?: unknown }).type === "kernelbrand.stream_event" &&
      "event" in parsedJson
    ) {
      const ev = (parsedJson as { event: Readonly<Record<string, unknown>> }).event;
      for (const listener of [...streamListeners]) listener(ev);
      return;
    }

    const rpcCheck = ProtocolRpcMessageSchema.safeParse(parsedJson);
    if (!rpcCheck.success) return;
    const msg = rpcCheck.data;

    if ("result" in msg && msg.id !== null) {
      const pending = pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRequests.delete(msg.id);
        pending.resolve(msg.result);
      }
      return;
    }

    if ("error" in msg && msg.id !== null) {
      const pending = pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        pendingRequests.delete(msg.id);
        pending.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      }
      return;
    }

    if ("method" in msg) {
      if (msg.method === "kernelbrand.expression") {
        const env = ExpressionEnvelopeSchema.parse(msg.params);
        for (const listener of [...expressionListeners]) listener(env);
        if ("id" in msg && msg.id !== null) {
          options.transport.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { received: true } }));
        }
      } else if (msg.method === "kernelbrand.control") {
        const ctrl = ControlSignalSchema.parse(msg.params);
        for (const listener of [...controlListeners]) listener(ctrl);
        if ("id" in msg && msg.id !== null) {
          options.transport.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      } else if (msg.method === "kernelbrand.kit_invoke" && "id" in msg && msg.id !== null) {
        const callSpec = RemoteKitInvokeParamsSchema.parse(msg.params);
        const handler = kitHandlers.get(callSpec.kit_id);
        if (!handler) {
          options.transport.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Remote Kit handler not found: ${callSpec.kit_id}` }
            })
          );
          return;
        }
        void Promise.resolve()
          .then(() =>
            handler(callSpec.input, {
              callId: callSpec.call_id,
              audienceScope: callSpec.audience_scope
            })
          )
          .then((output) => {
            options.transport.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: (output ?? null) as JsonRpcValue
              })
            );
          })
          .catch((error) => {
            options.transport.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: error instanceof Error ? error.message : String(error) }
              })
            );
          });
      }
    }
  });

  const unsubscribeClose = options.transport.onClose?.((reason) => {
    connected = false;
    rejectAllPending(reason ?? "Peer transport closed");
  });

  const sendRpcRequest = (method: string, params: unknown, signal?: AbortSignal): Promise<JsonRpcValue> => {
    signal?.throwIfAborted();
    const id = nextRpcId++;
    return new Promise<JsonRpcValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error(`Peer RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      pendingRequests.set(id, { resolve, reject, timer });
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            if (pendingRequests.delete(id)) {
              clearTimeout(timer);
              reject(signal.reason instanceof Error ? signal.reason : new Error("Peer RPC aborted"));
            }
          },
          { once: true }
        );
      }
      options.transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  };

  return {
    get isConnected() {
      return connected;
    },
    get sessionAck() {
      return ackSnapshot;
    },
    async connect(signal?: AbortSignal): Promise<HandshakeAck> {
      const rawAck = await sendRpcRequest("kernelbrand.handshake", validatedManifest, signal);
      const parsedAck = HandshakeAckSchema.parse(rawAck);
      ackSnapshot = parsedAck;
      connected = true;
      return parsedAck;
    },
    sendPerception(envelope) {
      return sendRpcRequest("kernelbrand.perception", PerceptionEnvelopeSchema.parse(envelope));
    },
    sendReceipt(receipt) {
      return sendRpcRequest("kernelbrand.receipt", DeliveryReceiptSchema.parse(receipt));
    },
    sendControl(signalFrame) {
      return sendRpcRequest("kernelbrand.control", ControlSignalSchema.parse(signalFrame));
    },
    announceDynamicContract(contract) {
      return sendRpcRequest("kernelbrand.contract_announce", RemoteContractAnnounceParamsSchema.parse(contract));
    },
    async registerKit(spec, handler) {
      const validated = RemoteKitRegistrationParamsSchema.parse(spec);
      kitHandlers.set(validated.kit_id, handler as (input: unknown, meta: { callId: string; audienceScope: string }) => unknown);
      await sendRpcRequest("kernelbrand.kit_register", validated);
      return () => {
        kitHandlers.delete(validated.kit_id);
      };
    },
    async invokeRemoteKit<TOutput = unknown>(params: RemoteKitInvokeParams): Promise<TOutput> {
      const validated = RemoteKitInvokeParamsSchema.parse(params);
      const result = await sendRpcRequest("kernelbrand.kit_invoke", validated);
      return result as TOutput;
    },
    onExpression(listener) {
      expressionListeners.add(listener);
      return () => expressionListeners.delete(listener);
    },
    onControl(listener) {
      controlListeners.add(listener);
      return () => controlListeners.delete(listener);
    },
    onStreamEvent(listener) {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    close() {
      connected = false;
      unsubscribeMessage();
      unsubscribeClose?.();
      rejectAllPending("Peer client closed");
      options.transport.close();
    }
  };
}
