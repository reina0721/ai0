import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createUniversalAgent } from "@kernelbrand/agent-runtime";
import { VirtualClock } from "@kernelbrand/cognition-core";
import { CoordinatorStorageMutator, readSessionDialogue, searchSessionDialogue } from "@kernelbrand/storage";
import { expect, it } from "vitest";
import { migrateLegacySessionReplay } from "./legacy-session-replay.js";
import { createSessionGraphStorage, createStepJournalStorage } from "./runtime-storage-ports.js";

it("opens a d14b346 database, resumes legacy approvals, and indexes only proven delivered dialogue", async () => {
  const temporary = mkdtempSync(join(tmpdir(), "kernelbrand-old-harness-"));
  const databasePath = join(temporary, "agent.sqlite");
  // Created by running applyStorageSchema from d14b346:packages/storage/src/kernel/sqlite/schema-ddl.ts.
  // Synthetic rows match that release's checkpoint, event, trace, journal, and approval shapes.
  writeFileSync(databasePath, gunzipSync(readFileSync(new URL("./test-support/fixtures/harness-d14b346.sqlite.gz", import.meta.url))));
  const storage = new CoordinatorStorageMutator(databasePath);
  // The committed synthetic database predates product-specific builds. Stamp its two trace fixtures
  // with this build's metadata key while preserving their original scope and checkpoint schema.
  storage.sqlite.exec(`
    UPDATE turn_decision_traces
    SET extension_metadata_json = (
      SELECT json_group_object(CASE WHEN key GLOB '__*_target_instance'
        THEN '__kernelbrand_target_instance' ELSE key END, value)
      FROM json_each(turn_decision_traces.extension_metadata_json)
    )
    WHERE EXISTS (SELECT 1 FROM json_each(turn_decision_traces.extension_metadata_json)
      WHERE key GLOB '__*_target_instance')
  `);
  const identity = { archiveInstanceId: "legacy-fixture", scopeInstanceId: "legacy-fixture-path", target: "live", traceTarget: "live" } as const;
  const clock = new VirtualClock({ targetInstance: "live", wallNowMs: () => 20 });
  let runtime: ReturnType<typeof createUniversalAgent> | undefined;
  try {
    const sessionId = storage.getSessionCheckpointRecord("verified-old")!.session_id;
    const scope = {
      instanceId: identity.scopeInstanceId, target: identity.target, sessionId,
      principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner"
    } as const;
    expect(searchSessionDialogue(storage.sqlite, scope, "legacy-visible-user", 10).matches).toEqual([]);
    migrateLegacySessionReplay(storage, { ...identity, target: "sandbox", traceTarget: "sandbox:console" });
    expect(searchSessionDialogue(storage.sqlite, scope, "legacy-visible-user", 10).matches).toEqual([]);
    migrateLegacySessionReplay(storage, identity);
    migrateLegacySessionReplay(storage, identity);
    expect(readSessionDialogue(storage.sqlite, scope, "verified-old")).toMatchObject({
      checkpointId: "verified-old", userText: "legacy-visible-user", assistantText: "legacy-receipt-🐱"
    });
    expect(searchSessionDialogue(storage.sqlite, scope, "legacy-visible-user", 10).matches).toHaveLength(1);
    for (const term of ["legacy-hidden-user", "canonical-only-secret", "undelivered-tail"]) {
      expect(searchSessionDialogue(storage.sqlite, scope, term, 10).matches).toEqual([]);
    }
    expect(() => readSessionDialogue(storage.sqlite, scope, "unproven-old")).toThrow();
    expect(() => readSessionDialogue(storage.sqlite, { ...scope, audience: "public_all" }, "verified-old")).toThrow();
    expect(storage.getSessionCheckpointRecord("verified-old")?.rounds_json).toContain("canonical-only-secret");

    const pendingId = "approval-from-d14b346";
    expect(storage.listPendingApprovalSummaries({ limit: 10 })).toMatchObject({
      approvals: [{ checkpointId: pendingId, toolName: "legacy_approval" }]
    });
    expect(JSON.parse(storage.getSuspendedTurnCheckpointJson(pendingId)!)).not.toHaveProperty("suspensionKind");
    runtime = createUniversalAgent({
      clock,
      bypassExpression: true,
      stepJournal: createStepJournalStorage(() => storage, clock),
      sessionStorage: createSessionGraphStorage(() => storage),
      toolScopeIdentity: () => ({ instanceId: identity.scopeInstanceId, target: identity.target }),
      async *model({ messages }) {
        expect(messages).toContainEqual(expect.objectContaining({
          role: "tool", callId: "legacy-approval-call", result: { status: "failed", error: "APPROVAL_REJECTED:fixture" }
        }));
        yield { kind: "delta", text: "Old approval resolved." };
      }
    });
    expect(runtime.getSessionReplay(scope)).toMatchObject([{
      sourceEventId: "evt_channel_verified_old", userRole: "untrusted_observation",
      rounds: [{ text: "legacy-receipt-🐱", receipts: [] }]
    }]);
    const resumed = await runtime.resumeSuspendedTurn(pendingId, { action: "reject", reason: "fixture" });
    expect(resumed.action.stopReason).toBe("finished");
    expect(storage.getSuspendedTurnCheckpointJson(pendingId)).toBeUndefined();

    storage.sqlite.prepare("UPDATE event_log SET redacted_at_ts_ms=50 WHERE event_id='evt_channel_verified_old'").run();
    expect(searchSessionDialogue(storage.sqlite, scope, "legacy-visible-user", 10).matches).toEqual([]);
    expect(() => readSessionDialogue(storage.sqlite, scope, "verified-old")).toThrow();
  } finally {
    runtime?.stop();
    storage.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});
