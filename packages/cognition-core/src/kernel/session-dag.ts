import type { AgentReplayTurn, AgentRound, AgentToolScope, AudienceScope, TaintLevel } from "@kernelbrand/protocol";
import type { IVirtualClock } from "./virtual-clock.js";

export interface PreemptedGoalFrame {
  readonly frameId: string;
  readonly goalSummary: string;
  readonly suspendedCheckpointId: string | null;
  readonly pushedAtMs: number;
  readonly reason: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SessionCheckpointReplay {
  readonly executionRunId?: string;
  readonly version: 1;
  readonly sourceEventId: string;
  readonly scope: AgentToolScope;
  readonly turn: AgentReplayTurn;
  readonly compaction?: {
    readonly anchorCheckpointId: string;
    readonly shadowedCheckpointIds: readonly string[];
    readonly summary: string;
  };
}

export interface SessionCheckpointNode {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly parentCheckpointId: string | null;
  readonly turnIndex: number;
  readonly stateRev: number;
  readonly createdAtMs: number;
  readonly userText?: string;
  readonly assistantText?: string;
  readonly rounds: readonly AgentRound[];
  readonly replay?: SessionCheckpointReplay;
  readonly contextProvenance?: {
    readonly memoryIds: readonly string[];
    readonly sourceEventIds: readonly string[];
    readonly dynamicContractIds: readonly string[];
  };
  readonly taintWatermark: TaintLevel;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SessionBranchRecord {
  readonly sessionId: string;
  readonly title: string;
  readonly channelId: string;
  readonly audienceScope: AudienceScope;
  readonly parentSessionId: string | null;
  readonly forkedFromCheckpointId: string | null;
  readonly headCheckpointId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly status: "active" | "suspended" | "archived";
  readonly preemptedGoalStack: readonly PreemptedGoalFrame[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SessionGraphStoragePort {
  saveSession(session: SessionBranchRecord): void;
  getSession(sessionId: string): SessionBranchRecord | undefined;
  listSessions(): readonly SessionBranchRecord[];
  saveCheckpoint(checkpoint: SessionCheckpointNode): void;
  getCheckpoint(checkpointId: string): SessionCheckpointNode | undefined;
  listCheckpointsForSession(sessionId: string): readonly SessionCheckpointNode[];
}

export interface CreateSessionInput {
  readonly sessionId?: string;
  readonly title?: string;
  readonly channelId?: string;
  readonly audienceScope?: AudienceScope;
  readonly parentSessionId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AppendTurnCheckpointInput {
  readonly sessionId: string;
  readonly checkpointId?: string;
  readonly stateRev: number;
  readonly userText?: string;
  readonly assistantText?: string;
  readonly rounds?: readonly AgentRound[];
  readonly replay?: SessionCheckpointReplay;
  readonly contextProvenance?: {
    readonly memoryIds: readonly string[];
    readonly sourceEventIds: readonly string[];
    readonly dynamicContractIds: readonly string[];
  };
  readonly taintWatermark?: TaintLevel;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Pure L0 Session DAG & Goal Preemption Engine (`SessionGraphEngine`).
 * Supports durable multi-turn session branching (`fork`), deterministic time-travel (`rewind`),
 * session resumption (`resume`), and LIFO urgent goal preemption (`pushPreemptingGoal` -> `popResumedGoal`)
 * without relying on wall-clock `Date.now()`.
 */
export class SessionGraphEngine {
  private readonly sessions = new Map<string, SessionBranchRecord>();
  private readonly checkpoints = new Map<string, SessionCheckpointNode>();
  private seq = 0;

  constructor(
    private readonly clock: Pick<IVirtualClock, "nowMs">,
    private readonly storage?: SessionGraphStoragePort
  ) {
    this.reloadStorage();
  }

  reloadStorage(): void {
    if (!this.storage) return;
    this.sessions.clear();
    this.checkpoints.clear();
    for (const session of this.storage.listSessions()) {
      this.sessions.set(session.sessionId, structuredClone(session));
      for (const checkpoint of this.storage.listCheckpointsForSession(session.sessionId)) {
        this.checkpoints.set(checkpoint.checkpointId, structuredClone(checkpoint));
      }
    }
  }

  private nextId(prefix: string): string {
    let id: string;
    do {
      id = `${prefix}_${this.clock.nowMs()}_${++this.seq}`;
    } while (this.sessions.has(id) || this.checkpoints.has(id));
    return id;
  }

  createSession(input: CreateSessionInput = {}): SessionBranchRecord {
    const nowMs = this.clock.nowMs();
    const sessionId = input.sessionId?.trim() || this.nextId("sess");
    if (this.sessions.has(sessionId)) {
      throw new Error(`Session already exists: ${sessionId}`);
    }
    const record: SessionBranchRecord = {
      sessionId,
      title: input.title?.trim() || sessionId,
      channelId: input.channelId?.trim() || "channel.default",
      audienceScope: input.audienceScope ?? "only_owner",
      parentSessionId: input.parentSessionId ?? null,
      forkedFromCheckpointId: null,
      headCheckpointId: null,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      status: "active",
      preemptedGoalStack: [],
      ...(input.metadata ? { metadata: structuredClone(input.metadata) } : {})
    };
    this.persistSession(record);
    return structuredClone(record);
  }

  ensureSession(sessionId: string, defaults: Omit<CreateSessionInput, "sessionId"> = {}): SessionBranchRecord {
    const existing = this.sessions.get(sessionId);
    if (existing) return structuredClone(existing);
    return this.createSession({ ...defaults, sessionId });
  }

  setSessionMetadata(sessionId: string, metadata: Readonly<Record<string, unknown>>): void {
    const session = this.requireSession(sessionId);
    this.persistSession({ ...session, metadata: structuredClone(metadata), updatedAtMs: this.clock.nowMs() });
  }

  getSession(sessionId: string): SessionBranchRecord | undefined {
    const session = this.sessions.get(sessionId) ?? this.storage?.getSession(sessionId);
    if (session && !this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, structuredClone(session));
    }
    return session ? structuredClone(session) : undefined;
  }

  listSessions(): readonly SessionBranchRecord[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.sessionId.localeCompare(b.sessionId))
      .map((s) => structuredClone(s));
  }

  getCheckpoint(checkpointId: string): SessionCheckpointNode | undefined {
    const cp = this.checkpoints.get(checkpointId) ?? this.storage?.getCheckpoint(checkpointId);
    if (cp && !this.checkpoints.has(checkpointId)) {
      this.checkpoints.set(checkpointId, structuredClone(cp));
    }
    return cp ? structuredClone(cp) : undefined;
  }

  appendTurnCheckpoint(input: AppendTurnCheckpointInput): SessionCheckpointNode {
    const session = this.requireSession(input.sessionId);
    const nowMs = this.clock.nowMs();
    const parentId = session.headCheckpointId;
    const parentNode = parentId ? this.getCheckpoint(parentId) : undefined;
    const turnIndex = parentNode ? parentNode.turnIndex + 1 : 0;
    const checkpointId = input.checkpointId?.trim() || this.nextId("cp");

    const node: SessionCheckpointNode = {
      checkpointId,
      sessionId: session.sessionId,
      parentCheckpointId: parentId,
      turnIndex,
      stateRev: input.stateRev,
      createdAtMs: nowMs,
      ...(input.userText !== undefined ? { userText: input.userText } : {}),
      ...(input.assistantText !== undefined ? { assistantText: input.assistantText } : {}),
      rounds: structuredClone(input.rounds ?? []),
      ...(input.replay ? { replay: structuredClone(input.replay) } : {}),
      ...(input.contextProvenance
        ? {
            contextProvenance: {
              memoryIds: [...input.contextProvenance.memoryIds],
              sourceEventIds: [...input.contextProvenance.sourceEventIds],
              dynamicContractIds: [...input.contextProvenance.dynamicContractIds]
            }
          }
        : {}),
      taintWatermark: input.taintWatermark ?? "trusted_owner",
      ...(input.metadata ? { metadata: structuredClone(input.metadata) } : {})
    };

    this.persistCheckpoint(node);
    const updated: SessionBranchRecord = {
      ...session,
      headCheckpointId: checkpointId,
      updatedAtMs: nowMs
    };
    this.persistSession(updated);
    return structuredClone(node);
  }

  /**
   * Walks parent pointers from `checkpointId` (or session's current `headCheckpointId`) back to root,
   * returning the chronological checkpoint chain `[root ... head]`.
   */
  getCheckpointLineage(sessionId: string, upToCheckpointId?: string, maxNodes = Infinity): readonly SessionCheckpointNode[] {
    const session = this.requireSession(sessionId);
    const targetId = upToCheckpointId ?? session.headCheckpointId;
    if (!targetId) return [];
    if (upToCheckpointId && this.getCheckpoint(targetId)?.sessionId !== sessionId) {
      const inherited = session.forkedFromCheckpointId !== null
        && this.lineageFrom(session.forkedFromCheckpointId).some(node => node.checkpointId === targetId);
      if (!inherited) throw new Error(`Checkpoint ${targetId} is outside session ${sessionId}`);
    }
    return this.lineageFrom(targetId, maxNodes);
  }

  private lineageFrom(targetId: string, maxNodes = Infinity): readonly SessionCheckpointNode[] {
    const chain: SessionCheckpointNode[] = [];
    const visited = new Set<string>();
    let cursorId: string | null = targetId;
    while (cursorId && chain.length < maxNodes) {
      if (visited.has(cursorId)) {
        throw new Error(`Cycle detected in session checkpoint DAG at ${cursorId}`);
      }
      visited.add(cursorId);
      const node = this.getCheckpoint(cursorId);
      if (!node) {
        throw new Error(`Missing checkpoint node ${cursorId}`);
      }
      chain.push(node);
      cursorId = node.parentCheckpointId;
    }
    chain.reverse();
    return chain;
  }

  resumeSession(sessionId: string): {
    readonly session: SessionBranchRecord;
    readonly lineage: readonly SessionCheckpointNode[];
  } {
    const current = this.requireSession(sessionId);
    const resumed: SessionBranchRecord = {
      ...current,
      status: "active",
      updatedAtMs: this.clock.nowMs()
    };
    this.persistSession(resumed);
    return {
      session: structuredClone(resumed),
      lineage: this.getCheckpointLineage(sessionId)
    };
  }

  forkSession(params: {
    readonly sourceSessionId: string;
    readonly fromCheckpointId?: string;
    readonly newSessionId?: string;
    readonly title?: string;
    readonly audienceScope?: AudienceScope;
  }): SessionBranchRecord {
    const source = this.requireSession(params.sourceSessionId);
    const forkAnchorId = params.fromCheckpointId ?? source.headCheckpointId;
    if (forkAnchorId !== null) {
      // Verify anchor belongs to source lineage
      this.getCheckpointLineage(source.sessionId, forkAnchorId);
    }
    const nowMs = this.clock.nowMs();
    const newSessionId = params.newSessionId?.trim() || this.nextId("sess_fork");
    if (this.sessions.has(newSessionId)) {
      throw new Error(`Session already exists: ${newSessionId}`);
    }
    const branch: SessionBranchRecord = {
      sessionId: newSessionId,
      title: params.title?.trim() || `${source.title} (fork)`,
      channelId: source.channelId,
      audienceScope: params.audienceScope ?? source.audienceScope,
      parentSessionId: source.sessionId,
      forkedFromCheckpointId: forkAnchorId,
      headCheckpointId: forkAnchorId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      status: "active",
      preemptedGoalStack: []
    };
    this.persistSession(branch);
    return structuredClone(branch);
  }

  rewindSession(sessionId: string, targetCheckpointId: string | null): SessionBranchRecord {
    const session = this.requireSession(sessionId);
    if (targetCheckpointId !== null) {
      this.getCheckpointLineage(sessionId, targetCheckpointId);
    }
    const rewound: SessionBranchRecord = {
      ...session,
      headCheckpointId: targetCheckpointId,
      updatedAtMs: this.clock.nowMs()
    };
    this.persistSession(rewound);
    return structuredClone(rewound);
  }

  /**
   * Pushes the active goal onto a LIFO preemption stack when an urgent external interrupt arrives,
   * preserving its exact checkpoint anchor so it can resume cleanly after the urgent turn settles.
   */
  pushPreemptingGoal(params: {
    readonly sessionId: string;
    readonly preemptedGoalSummary: string;
    readonly reason: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): PreemptedGoalFrame {
    const session = this.requireSession(params.sessionId);
    const nowMs = this.clock.nowMs();
    const frame: PreemptedGoalFrame = {
      frameId: this.nextId("goal_frame"),
      goalSummary: params.preemptedGoalSummary,
      suspendedCheckpointId: session.headCheckpointId,
      pushedAtMs: nowMs,
      reason: params.reason,
      ...(params.metadata ? { metadata: structuredClone(params.metadata) } : {})
    };
    const updated: SessionBranchRecord = {
      ...session,
      updatedAtMs: nowMs,
      preemptedGoalStack: [...session.preemptedGoalStack, frame]
    };
    this.persistSession(updated);
    return structuredClone(frame);
  }

  popResumedGoal(sessionId: string): PreemptedGoalFrame | undefined {
    const session = this.requireSession(sessionId);
    if (session.preemptedGoalStack.length === 0) return undefined;
    const popped = session.preemptedGoalStack[session.preemptedGoalStack.length - 1]!;
    const updated: SessionBranchRecord = {
      ...session,
      updatedAtMs: this.clock.nowMs(),
      preemptedGoalStack: session.preemptedGoalStack.slice(0, -1)
    };
    this.persistSession(updated);
    return structuredClone(popped);
  }

  peekPreemptedGoals(sessionId: string): readonly PreemptedGoalFrame[] {
    return structuredClone(this.requireSession(sessionId).preemptedGoalStack);
  }

  private requireSession(sessionId: string): SessionBranchRecord {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return session;
  }

  private persistSession(session: SessionBranchRecord): void {
    const copy = structuredClone(session);
    this.sessions.set(copy.sessionId, copy);
    this.storage?.saveSession(copy);
  }

  private persistCheckpoint(checkpoint: SessionCheckpointNode): void {
    const copy = structuredClone(checkpoint);
    this.checkpoints.set(copy.checkpointId, copy);
    this.storage?.saveCheckpoint(copy);
  }
}
