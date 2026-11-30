import { CognitionCore, VirtualClock } from "@kernelbrand/cognition-core";
import { CoordinatorStorageMutator } from "@kernelbrand/storage";
import { expect, it } from "vitest";

it("confirms a SQLite-only revision and retires dependent records in local memory", async () => {
  const storage = new CoordinatorStorageMutator(":memory:");
  const clock = new VirtualClock({ targetInstance: "sandbox:memory_revision", wallNowMs: () => 2000 });
  const core = new CognitionCore({
    clock,
    storage: {
      getEventById: () => undefined,
      saveTurnDecisionTrace: () => {},
      runInTransaction: (operation) => storage.runInTransaction(operation),
      reviseBeliefLineage: (input) => storage.reviseBeliefLineage(input)
    }
  });
  const targetId = "mem_sqlite_target";
  const dependentId = "mem_local_dependent";
  const replacementId = "mem_sqlite_replacement";
  try {
    storage.insertMemoryWithLineage({
      memory_id: targetId,
      content_text: "The building closes on Monday.",
      memory_tier: "semantic_fact",
      epistemic_type: "observed_firsthand",
      attributed_principal: "owner:local",
      visibility_scope: "only_owner",
      taint_level: "trusted_owner",
      created_virtual_ts: 1000,
      last_recalled_ts: 1000,
      valid_from_virtual_ts: 1000,
      created_at_rev: 0
    }, []);
    core.defaultMemory.store({
      memoryId: dependentId,
      content: "Plan a visit before Monday.",
      memoryTier: "semantic_fact",
      audienceScope: "only_owner",
      createdAtMs: 1000,
      basedOnMemoryIds: [targetId]
    });
    expect(core.defaultMemory.getById(targetId)).toBeUndefined();

    const before = core.getSnapshot().domain_revs.D3_MEMORY_PROJECTION;
    const result = await core.reviseBeliefAsync({
      target_memory_id: targetId,
      relation: "supersedes",
      replacement_memory: {
        memoryId: replacementId,
        content: "The building closes on Thursday.",
        memoryTier: "semantic_fact",
        audienceScope: "only_owner"
      }
    });

    expect(result).toMatchObject({
      accepted: true,
      invalidated_memory_ids: [targetId, dependentId],
      replacement_memory_id: replacementId
    });
    expect(core.getSnapshot().domain_revs.D3_MEMORY_PROJECTION).toBe(before + 1);
    expect(storage.getMemoryRecord(targetId)?.grounding_status).toBe("disputed_retired");
    expect(storage.getMemoryRecord(replacementId)?.content_text).toBe("The building closes on Thursday.");
    expect(core.defaultMemory.getById(dependentId)?.validityStatus).toBe("stale_premise_invalidated");
    expect(core.defaultMemory.getById(replacementId)).toBeUndefined();

    const beforeMiss = core.getSnapshot();
    expect(await core.reviseBeliefAsync({ target_memory_id: "mem_sqlite_missing", relation: "contradicts" }))
      .toMatchObject({ accepted: false, reason: "MEMORY_REVISION_TARGET_NOT_FOUND", invalidated_memory_ids: [] });
    expect(core.getSnapshot()).toEqual(beforeMiss);
  } finally {
    core.stop();
    storage.close();
  }
});
