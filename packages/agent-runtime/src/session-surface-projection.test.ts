import type { AgentReplayTurn, AgentRequestMessage } from "@kernelbrand/protocol";
import { describe, expect, it } from "vitest";
import { createUniversalAgent } from "./index.js";

describe("session replay", () => {
  it("keeps the owner's completed REPL turns as chronological conversation history", async () => {
    const requests: (readonly AgentRequestMessage[])[] = [];
    const runtime = createUniversalAgent({
      bypassPerception: true,
      bypassExpression: true,
      toolRoutingMode: "direct_inline",
      async *model({ messages }) {
        requests.push(messages);
        yield { kind: "delta", text: "Acknowledged." };
      }
    });
    const owner = { sessionId: "session:cli", principalId: "owner:local", principalTrust: "owner_verified" as const };
    try {
      await runtime.ingest({ ...owner, text: "Keep the API stable." });
      await runtime.ingest({ ...owner, text: "Apply that to this refactor." });
      expect(requests[0]?.map(message => message.role)).toEqual(["system_invariant", "user"]);
      expect(requests[1]?.filter(message => message.role === "system_invariant")).toHaveLength(1);
      expect(requests[1]?.slice(-3)).toEqual([
        { role: "user", content: "Keep the API stable." },
        { role: "assistant", content: "Acknowledged.", calls: [] },
        { role: "user", content: "Apply that to this refactor." }
      ]);
      expect(runtime.getSessionReplay(runtime.createToolScope({
        ...owner, principalId: "friend:local", principalTrust: "stranger", audience: "only_owner"
      }))).toEqual([]);
    } finally {
      runtime.stop();
    }
  });

  it("uses a summary only when its recorded anchor and all admitted sources are in the branch", () => {
    const runtime = createUniversalAgent({
      async *model() { yield { kind: "finish" }; }
    });
    const dag = runtime.sessionGraph;
    const scope = runtime.createToolScope({
      sessionId: "primary", principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner"
    });
    const append = (sourceEventId: string, fields?: Parameters<Session["appendTurnCheckpoint"]>[0]["replay"]) => {
      const turn: AgentReplayTurn = {
        sourceEventId, user: sourceEventId, userRole: "user", rounds: [], taint: "untrusted_external"
      };
      return dag.appendTurnCheckpoint({
        sessionId: scope.sessionId, stateRev: 0,
        replay: fields ?? { version: 1, sourceEventId, scope, turn }
      });
    };
    type Session = typeof dag;
    try {
      dag.createSession({ sessionId: scope.sessionId });
      const first = append("first");
      const second = append("second");
      const recent = append("recent", {
        version: 1, sourceEventId: "recent", scope, turn: { sourceEventId: "recent", user: "recent", rounds: [] },
        compaction: {
          anchorCheckpointId: second.checkpointId, shadowedCheckpointIds: [first.checkpointId, second.checkpointId],
          summary: "Summary of the first two turns"
        }
      });
      expect(runtime.getSessionReplay(scope)).toEqual([
        { user: "Summary of the first two turns", userRole: "untrusted_observation", rounds: [],
          coveredSourceEventIds: ["first", "second"], taint: "untrusted_external" },
        { sourceEventId: "recent", user: "recent", rounds: [] }
      ]);
      expect(runtime.getSessionReplay(scope, turn => turn.sourceEventId !== "second" ? turn : undefined).map(turn => turn.user))
        .toEqual(["first", "recent"]);
      dag.rewindSession(scope.sessionId, second.checkpointId);
      expect(runtime.getSessionReplay(scope).map(turn => turn.user)).toEqual(["first", "second"]);
      const branch = dag.forkSession({ sourceSessionId: scope.sessionId, newSessionId: "fork" });
      expect(() => dag.rewindSession(branch.sessionId, recent.checkpointId)).toThrow(/outside session/);
      expect(runtime.getSessionReplay({ ...scope, sessionId: branch.sessionId }).map(turn => turn.user)).toEqual(["first", "second"]);
    } finally {
      runtime.stop();
    }
  });
});
