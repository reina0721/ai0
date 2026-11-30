import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { VirtualClock, type IVirtualClock } from "@kernelbrand/cognition-core";
import { validateJsonSchemaStructural, type ExtensionCoreHost } from "@kernelbrand/extension-core";
import type { DebounceBatch } from "@kernelbrand/perception-core";
import {
  ControlSignalSchema,
  DeliveryReceiptSchema,
  ExpressionEnvelopeSchema,
  HandshakeManifestSchema,
  PerceptionEnvelopeSchema,
  ProtocolRpcMessageSchema,
  RemoteContractAnnounceParamsSchema,
  RemoteKitInvokeParamsSchema,
  RemoteKitRegistrationParamsSchema,
  type AudienceScope,
  type ControlSignal,
  type ExpressionEnvelope,
  type HandshakeAck,
  type JsonRpcValue,
  type RemoteContractAnnounceParams,
  type RemoteKitInvokeParams,
  type RemoteKitRegistrationParams,
  type VenueType
} from "@kernelbrand/protocol";
import { enforceAudienceScope } from "../kernel/audience-ceiling.js";
import type { ChannelProtocolGateway, GatewayPerceptionEnvelope, InterruptionRecord } from "./channel-ws-server.js";
import type { ScopedCapabilityClaims } from "../kernel/capability-token.js";

export const DUPLEX_PEER_WS_PATH = "/protocol/v0/ws";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/**
 * Transport-agnostic full-duplex wire port for server-side peer sessions.
 */
export interface ServerPeerWireTransport {
  send(rawJsonFrame: string): void;
  onMessage(listener: (rawJsonFrame: string) => void): () => void;
  onClose?(listener: (reason?: string) => void): () => void;
  close(): void;
}

export interface ConnectedDuplexPeerInfo {
  readonly connectionId: string;
  readonly sessionId: string;
  readonly channelId: string;
  readonly venueType: VenueType;
  readonly target: "live" | "sandbox";
  readonly maxAudienceCeiling: AudienceScope;
  readonly principalId: string;
  readonly connectedAtMs: number;
}

export interface DuplexPeerBusOptions {
  readonly gateway: ChannelProtocolGateway;
  readonly secretKey: string;
  readonly extensionHost?: ExtensionCoreHost;
  readonly clock?: IVirtualClock;
  readonly requestTimeoutMs?: number;
  readonly wsPath?: string;
  readonly validateHandshake?: (claims: ScopedCapabilityClaims) => void;
  readonly onCommittedPerception?: (
    peer: ConnectedDuplexPeerInfo,
    batch: DebounceBatch,
    envelope: GatewayPerceptionEnvelope
  ) => void | Promise<void>;
  readonly onControlSignal?: (peer: ConnectedDuplexPeerInfo, signal: ControlSignal) => void | Promise<void>;
  readonly onDeliveryInterruption?: (peer: ConnectedDuplexPeerInfo, interruption: InterruptionRecord) => void;
}

/**
 * Creates a deterministic in-memory pair of full-duplex wire transports (`{ client, server }`)
 * for zero-socket testing or in-process sidecar bridging.
 */
export function createInMemoryDuplexTransportPair(): {
  readonly client: ServerPeerWireTransport;
  readonly server: ServerPeerWireTransport;
} {
  const clientMsg = new Set<(frame: string) => void>();
  const serverMsg = new Set<(frame: string) => void>();
  const clientClose = new Set<(reason?: string) => void>();
  const serverClose = new Set<(reason?: string) => void>();
  let closed = false;

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const fn of [...clientClose]) fn(reason);
    for (const fn of [...serverClose]) fn(reason);
  };

  return {
    client: {
      send(frame) {
        if (closed) return;
        queueMicrotask(() => {
          if (!closed) for (const fn of [...serverMsg]) fn(frame);
        });
      },
      onMessage(fn) {
        clientMsg.add(fn);
        return () => clientMsg.delete(fn);
      },
      onClose(fn) {
        clientClose.add(fn);
        return () => clientClose.delete(fn);
      },
      close: () => closeBoth("Client closed")
    },
    server: {
      send(frame) {
        if (closed) return;
        queueMicrotask(() => {
          if (!closed) for (const fn of [...clientMsg]) fn(frame);
        });
      },
      onMessage(fn) {
        serverMsg.add(fn);
        return () => serverMsg.delete(fn);
      },
      onClose(fn) {
        serverClose.add(fn);
        return () => serverClose.delete(fn);
      },
      close: () => closeBoth("Server closed")
    }
  };
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.from([0x81, len]);
    return Buffer.concat([header, payload]);
  }
  if (len < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function wrapRfc6455UpgradeSocket(socket: Duplex): ServerPeerWireTransport {
  const msgListeners = new Set<(frame: string) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let recvBuffer = Buffer.alloc(0);
  let closed = false;

  const emitClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const fn of [...closeListeners]) fn(reason);
  };

  socket.on("data", (chunk: Buffer) => {
    recvBuffer = Buffer.concat([recvBuffer, chunk]);
    while (recvBuffer.length >= 2) {
      const byte0 = recvBuffer[0]!;
      const byte1 = recvBuffer[1]!;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (recvBuffer.length < 4) return;
        payloadLen = recvBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (recvBuffer.length < 10) return;
        payloadLen = Number(recvBuffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (recvBuffer.length < offset + maskBytes + payloadLen) return;

      const maskKey = masked ? recvBuffer.subarray(offset, offset + 4) : undefined;
      offset += maskBytes;
      const rawPayload = Buffer.from(recvBuffer.subarray(offset, offset + payloadLen));
      recvBuffer = recvBuffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < rawPayload.length; i++) {
          rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        }
      }

      if (opcode === 0x08) {
        // Close frame
        try {
          socket.write(Buffer.from([0x88, 0x00]));
          socket.end();
        } catch {
          // ignore
        }
        emitClose("Peer sent WebSocket CLOSE");
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        const pongHeader = Buffer.from([0x8a, rawPayload.length < 126 ? rawPayload.length : 0]);
        socket.write(rawPayload.length < 126 ? Buffer.concat([pongHeader, rawPayload]) : pongHeader);
        continue;
      }
      if (opcode === 0x01) {
        const text = rawPayload.toString("utf8");
        for (const fn of [...msgListeners]) fn(text);
      }
    }
  });

  socket.on("close", () => emitClose("Socket closed"));
  socket.on("error", (err) => emitClose(err.message));

  return {
    send(rawJsonFrame: string) {
      if (closed || socket.destroyed) return;
      socket.write(encodeWsTextFrame(rawJsonFrame));
    },
    onMessage(listener) {
      msgListeners.add(listener);
      return () => msgListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (closed) return;
      try {
        socket.write(Buffer.from([0x88, 0x00]));
        socket.end();
      } catch {
        // ignore
      }
      emitClose("Server closed WebSocket");
    }
  };
}

interface ActivePeerEntry {
  readonly connectionId: string;
  readonly transport: ServerPeerWireTransport;
  info?: ConnectedDuplexPeerInfo;
  readonly disposers: Array<() => void>;
  readonly pendingOutboundRpc: Map<
    string | number,
    { resolve: (val: JsonRpcValue) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >;
  nextOutboundId: number;
}

/**
 * Full-Duplex Peer Bus (`/protocol/v0/ws`, distilled from AIRI's `server-runtime` + `plugin-sdk` Kits):
 * Multiplexes `kernelbrand.handshake`, `kernelbrand.perception`, `kernelbrand.receipt`, `kernelbrand.control`, `kernelbrand.kit_register`,
 * `kernelbrand.kit_invoke`, `kernelbrand.contract_announce`, and server-pushed `kernelbrand.expression` / `kernelbrand.stream_event`
 * over WebSocket or IPC transports with ScopedCapabilityToken ceiling enforcement and automatic cleanup.
 */
export class DuplexPeerBus {
  readonly clock: IVirtualClock;
  readonly wsPath: string;
  private readonly peers = new Map<string, ActivePeerEntry>();
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: DuplexPeerBusOptions) {
    this.clock = options.clock ?? options.gateway.clock ?? new VirtualClock({ targetInstance: "live" });
    this.wsPath = options.wsPath ?? DUPLEX_PEER_WS_PATH;
    this.requestTimeoutMs = Math.max(250, options.requestTimeoutMs ?? 15_000);
  }

  listConnectedPeers(): readonly ConnectedDuplexPeerInfo[] {
    const out: ConnectedDuplexPeerInfo[] = [];
    for (const peer of this.peers.values()) {
      if (peer.info) out.push({ ...peer.info });
    }
    return out;
  }

  /**
   * Attaches RFC 6455 WebSocket `upgrade` handling at `this.wsPath` (default `/protocol/v0/ws`)
   * onto any Node `http.Server` without external npm dependencies.
   */
  attachToHttpServer(server: Server): () => void {
    const onUpgrade = (req: IncomingMessage, socket: Duplex) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== this.wsPath) return;

      const wsKey = req.headers["sec-websocket-key"];
      if (typeof wsKey !== "string" || !wsKey.trim()) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }

      const accept = createHash("sha1")
        .update(wsKey.trim() + WS_MAGIC_GUID)
        .digest("base64");

      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n"
        ].join("\r\n")
      );

      const transport = wrapRfc6455UpgradeSocket(socket);
      this.connectTransport(transport);
    };

    server.on("upgrade", onUpgrade);
    return () => {
      server.off("upgrade", onUpgrade);
    };
  }

  /**
   * Connects any `ServerPeerWireTransport` (WebSocket, IPC, or in-memory test pair) to the bus.
   */
  connectTransport(transport: ServerPeerWireTransport): { readonly connectionId: string; disconnect(): void } {
    const connectionId = `peer_${randomUUID()}`;
    const entry: ActivePeerEntry = {
      connectionId,
      transport,
      disposers: [],
      pendingOutboundRpc: new Map(),
      nextOutboundId: 1
    };
    this.peers.set(connectionId, entry);

    const cleanup = (reason = "Peer disconnected") => {
      if (!this.peers.has(connectionId)) return;
      this.peers.delete(connectionId);
      if (entry.info) this.options.gateway.disconnectSession(entry.info.sessionId);
      for (const [, pending] of entry.pendingOutboundRpc) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      entry.pendingOutboundRpc.clear();
      for (const dispose of entry.disposers.splice(0).reverse()) {
        try {
          dispose();
        } catch {
          // isolate cleanup errors
        }
      }
    };

    const unsubMsg = transport.onMessage((rawFrame) => {
      void this.handleIncomingFrame(entry, rawFrame);
    });
    const unsubClose = transport.onClose?.((reason) => cleanup(reason)) ?? (() => {});
    entry.disposers.push(unsubMsg, unsubClose);

    return {
      connectionId,
      disconnect: () => {
        cleanup("Server disconnected peer");
        transport.close();
      }
    };
  }

  async sendExpressionToChannel(channelId: string, expression: ExpressionEnvelope): Promise<number> {
    const validated = await this.options.gateway.dispatchExpression(ExpressionEnvelopeSchema.parse(expression));
    let deliveredCount = 0;
    for (const peer of this.peers.values()) {
      if (peer.info?.channelId !== channelId) continue;
      peer.transport.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "kernelbrand.expression",
          params: validated
        })
      );
      deliveredCount += 1;
    }
    return deliveredCount;
  }

  broadcastStreamEvent(channelId: string | undefined, event: Readonly<Record<string, unknown>>): number {
    let sent = 0;
    const serialized = JSON.stringify({ type: "kernelbrand.stream_event", event });
    for (const peer of this.peers.values()) {
      if (!peer.info) continue;
      if (channelId && peer.info.channelId !== channelId) continue;
      peer.transport.send(serialized);
      sent += 1;
    }
    return sent;
  }

  sendControlToChannel(channelId: string, signal: ControlSignal): number {
    const validated = ControlSignalSchema.parse(signal);
    let sent = 0;
    for (const peer of this.peers.values()) {
      if (peer.info?.channelId !== channelId) continue;
      peer.transport.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "kernelbrand.control",
          params: validated
        })
      );
      sent += 1;
    }
    return sent;
  }

  closeAll(): void {
    for (const peer of [...this.peers.values()]) {
      if (peer.info) this.options.gateway.disconnectSession(peer.info.sessionId);
      peer.transport.close();
    }
    this.peers.clear();
  }

  private sendPeerRpcRequest(peer: ActivePeerEntry, method: string, params: unknown): Promise<JsonRpcValue> {
    const id = `srv_${peer.nextOutboundId++}`;
    return new Promise<JsonRpcValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        peer.pendingOutboundRpc.delete(id);
        reject(new Error(`Outbound peer RPC timeout on ${method}`));
      }, this.requestTimeoutMs);
      peer.pendingOutboundRpc.set(id, { resolve, reject, timer });
      peer.transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private sendRpcResult(peer: ActivePeerEntry, id: string | number | null | undefined, result: JsonRpcValue): void {
    if (id === undefined || id === null) return;
    peer.transport.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private sendRpcError(
    peer: ActivePeerEntry,
    id: string | number | null | undefined,
    code: number,
    message: string
  ): void {
    if (id === undefined || id === null) return;
    peer.transport.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  private async handleIncomingFrame(peer: ActivePeerEntry, rawFrame: string): Promise<void> {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawFrame);
    } catch {
      this.sendRpcError(peer, null, -32700, "Invalid JSON frame");
      return;
    }

    const parsed = ProtocolRpcMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      const maybeId =
        typeof decoded === "object" && decoded !== null && "id" in decoded
          ? ((decoded as { id?: string | number | null }).id ?? null)
          : null;
      this.sendRpcError(peer, maybeId, -32600, "Invalid Protocol v0 RPC message");
      return;
    }

    const msg = parsed.data;
    if ("result" in msg && msg.id !== null) {
      const pending = peer.pendingOutboundRpc.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        peer.pendingOutboundRpc.delete(msg.id);
        pending.resolve(msg.result);
      }
      return;
    }

    if ("error" in msg && msg.id !== null) {
      const pending = peer.pendingOutboundRpc.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        peer.pendingOutboundRpc.delete(msg.id);
        pending.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      }
      return;
    }

    if (!("method" in msg)) return;
    const reqId = "id" in msg ? msg.id : undefined;

    try {
      if (msg.method === "kernelbrand.handshake") {
        const manifest = HandshakeManifestSchema.parse(msg.params);
        const claims = this.options.gateway.verifyScopedCapabilityToken(manifest.auth_token, this.options.secretKey);
        this.options.validateHandshake?.(claims);
        const ack: HandshakeAck = this.options.gateway.handleInboundHandshake(manifest, this.options.secretKey);
        if (peer.info) this.options.gateway.disconnectSession(peer.info.sessionId);
        peer.info = {
          connectionId: peer.connectionId,
          sessionId: ack.session_id,
          channelId: manifest.channel_id,
          venueType: ack.enforced_venue_type,
          target: claims.target ?? "live",
          maxAudienceCeiling: ack.max_audience_privacy_ceiling,
          principalId: claims.principal_id ?? "unknown",
          connectedAtMs: this.clock.nowMs()
        };
        this.sendRpcResult(peer, reqId, ack as unknown as JsonRpcValue);
        return;
      }

      if (!peer.info) {
        this.sendRpcError(peer, reqId, -32001, "HANDSHAKE_REQUIRED: send kernelbrand.handshake first");
        return;
      }

      switch (msg.method) {
        case "kernelbrand.perception": {
          const outcome = await this.options.gateway.handlePerceptionAsync(
            peer.info.sessionId,
            PerceptionEnvelopeSchema.parse(msg.params)
          );
          if (outcome.committed && this.options.onCommittedPerception) {
            await this.options.onCommittedPerception(peer.info, outcome.committed, outcome.envelope);
          }
          this.sendRpcResult(peer, reqId, {
            accepted: true,
            state: outcome.state,
            committed: Boolean(outcome.committed)
          });
          return;
        }

        case "kernelbrand.receipt": {
          const interruption = this.options.gateway.handleDeliveryReceipt(DeliveryReceiptSchema.parse(msg.params));
          if (interruption) {
            this.options.onDeliveryInterruption?.(peer.info, interruption);
          }
          this.sendRpcResult(
            peer,
            reqId,
            interruption ? (interruption as unknown as JsonRpcValue) : { settled: false }
          );
          return;
        }

        case "kernelbrand.control": {
          const signal = ControlSignalSchema.parse(msg.params);
          await this.options.onControlSignal?.(peer.info, signal);
          this.sendRpcResult(peer, reqId, { ok: true });
          return;
        }

        case "kernelbrand.kit_register": {
          const host = this.options.extensionHost;
          if (!host) {
            this.sendRpcError(peer, reqId, -32002, "ExtensionCoreHost is not attached to DuplexPeerBus");
            return;
          }
          const spec: RemoteKitRegistrationParams = RemoteKitRegistrationParamsSchema.parse(msg.params);
          const peerOwnerId = `peer.${peer.info.channelId}.${peer.connectionId}`;
          const disposeKit = host.registerExternalPeerKit(peerOwnerId, {
            contract: {
              kitId: spec.kit_id,
              kind: spec.kind,
              version: spec.version,
              ...(spec.description ? { description: spec.description } : {}),
              ...(spec.capability_risk ? { capabilityRisk: spec.capability_risk } : {}),
              inputJsonSchema: spec.input_json_schema,
              outputJsonSchema: spec.output_json_schema
            },
            invoke: async (input, ctx) => {
              const clampedAudience = enforceAudienceScope(ctx.audience, peer.info!.maxAudienceCeiling);
              return this.sendPeerRpcRequest(peer, "kernelbrand.kit_invoke", {
                kit_id: spec.kit_id,
                call_id: `kit_call_${randomUUID()}`,
                input,
                audience_scope: clampedAudience
              });
            }
          });
          peer.disposers.push(disposeKit);
          this.sendRpcResult(peer, reqId, { registered: true, kit_id: spec.kit_id, version: spec.version });
          return;
        }

        case "kernelbrand.kit_invoke": {
          const host = this.options.extensionHost;
          if (!host) {
            this.sendRpcError(peer, reqId, -32002, "ExtensionCoreHost is not attached to DuplexPeerBus");
            return;
          }
          const invokeSpec: RemoteKitInvokeParams = RemoteKitInvokeParamsSchema.parse(msg.params);
          const effectiveAudience = enforceAudienceScope(invokeSpec.audience_scope, peer.info.maxAudienceCeiling);
          const [kitIdPart, verStr] = invokeSpec.kit_id.includes("@")
            ? invokeSpec.kit_id.split("@", 2)
            : [invokeSpec.kit_id, "1"];
          const output = await host.invokeKit(kitIdPart!, Number(verStr ?? "1") || 1, invokeSpec.input, {
            audience: effectiveAudience
          });
          this.sendRpcResult(peer, reqId, (output ?? null) as JsonRpcValue);
          return;
        }

        case "kernelbrand.contract_announce": {
          const host = this.options.extensionHost;
          if (!host) {
            this.sendRpcError(peer, reqId, -32002, "ExtensionCoreHost is not attached to DuplexPeerBus");
            return;
          }
          const ann: RemoteContractAnnounceParams = RemoteContractAnnounceParamsSchema.parse(msg.params);
          const peerOwnerId = `peer.${peer.info.channelId}.${peer.connectionId}`;
          const disposeContract = host.registerExternalDynamicContract(peerOwnerId, {
            kind: ann.kind,
            namespace: ann.namespace,
            name: ann.name,
            version: ann.version,
            ...(ann.description ? { description: ann.description } : {}),
            jsonSchema: ann.json_schema,
            parse(raw) {
              if (!validateJsonSchemaStructural(ann.json_schema, raw)) {
                throw new TypeError(
                  `Payload failed remote dynamic contract schema validation (${ann.kind}:${ann.namespace}.${ann.name}@${ann.version})`
                );
              }
              return raw;
            }
          });
          peer.disposers.push(disposeContract);
          this.sendRpcResult(peer, reqId, {
            announced: true,
            contract_id: `${ann.kind}:${ann.namespace}.${ann.name}@${ann.version}`
          });
          return;
        }

        default:
          this.sendRpcError(peer, reqId, -32601, `Unsupported RPC method: ${msg.method}`);
      }
    } catch (error) {
      this.sendRpcError(
        peer,
        reqId,
        -32000,
        error instanceof Error ? error.message : String(error)
      );
    }
  }
}
