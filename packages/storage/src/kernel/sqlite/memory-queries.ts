import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { GroundingStatus } from "@kernelbrand/protocol";
import type { MemoryInput, StoredMemory, MemoryLineageEdgeInput, MemoryLineageEdge, MemoryAudienceQuery, MemorySearchResult, StorageBeliefRevisionInput, StorageBeliefRevisionResult } from "./database-driver.js";
import { EMBEDDING_DIMENSIONS, normalizeStorageMemoryTier, normalizeStorageEpistemicType, clampLimit, plainRow, plainRows, embeddingJson, assertFiniteTimestamp } from "./sqlite-values.js";

type RunSqliteTransaction = <T>(operation: () => T) => T;

export function insertMemoryWithLineage(
  db: DatabaseSync,
  transaction: RunSqliteTransaction,
  memory: MemoryInput,
  edges: ReadonlyArray<MemoryLineageEdgeInput>,
  embedding?: ReadonlyArray<number>
): StoredMemory {
  return transaction(() => {
    db
      .prepare(
        `INSERT INTO memories (
          memory_id, memory_tier, epistemic_type, attributed_principal,
          visibility_scope, taint_level, content_text, salience_valence,
          salience_arousal, base_importance, stability_half_life,
          recall_count, created_virtual_ts, last_recalled_ts,
          valid_from_virtual_ts, valid_until_virtual_ts, expires_virtual_ts,
          grounding_status, invalidated_at_ts, created_at_rev
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        memory.memory_id,
        memory.memory_tier,
        memory.epistemic_type,
        memory.attributed_principal,
        memory.visibility_scope,
        memory.taint_level,
        memory.content_text,
        memory.salience_valence ?? 0,
        memory.salience_arousal ?? 0,
        memory.base_importance ?? 0.5,
        memory.stability_half_life ?? 168,
        memory.recall_count ?? 0,
        memory.created_virtual_ts,
        memory.last_recalled_ts,
        memory.valid_from_virtual_ts,
        memory.valid_until_virtual_ts ?? null,
        memory.expires_virtual_ts ?? null,
        memory.grounding_status ?? "not_applicable",
        memory.invalidated_at_ts ?? null,
        memory.created_at_rev
      );

    const insertEdge = db.prepare(
      `INSERT INTO memory_lineage_edges (
        child_memory_id, parent_type, parent_id, relation_type
      ) VALUES (?, ?, ?, ?)`
    );
    for (const edge of edges) {
      if (
        edge.child_memory_id !== undefined &&
        edge.child_memory_id !== memory.memory_id
      ) {
        throw new Error(
          "A lineage edge child_memory_id must match the inserted memory."
        );
      }
      insertEdge.run(
        memory.memory_id,
        edge.parent_type,
        edge.parent_id,
        edge.relation_type ?? "derived_from"
      );
    }

    db
      .prepare(
        "INSERT INTO memories_vec (memory_id, embedding_json) VALUES (?, ?)"
      )
      .run(memory.memory_id, embeddingJson(embedding, memory.content_text));

    if (embedding && embedding.length > 0) {
      upsertMemoryEmbedding(db, memory.memory_id, "external", embedding);
    }

    if (memory.premise_quantifier !== undefined || memory.min_premise_count !== undefined) {
      setMemoryPremisePolicy(db,
        memory.memory_id,
        memory.premise_quantifier ?? "all_of",
        memory.min_premise_count ?? 1
      );
    }

    const stored = getMemoryById(db, memory.memory_id);
    if (stored === undefined) throw new Error("Inserted memory could not be read back.");
    return stored;
  });
}

export function supersedeMemory(
  db: DatabaseSync,
  transaction: RunSqliteTransaction,
  oldMemoryId: string,
  newMemory: MemoryInput,
  edges: ReadonlyArray<MemoryLineageEdgeInput>,
  validUntilVirtualTs: number
): StoredMemory {
  return transaction(() => {
    const updateResult = db
      .prepare(
        "UPDATE memories SET valid_until_virtual_ts = ? WHERE memory_id = ?"
      )
      .run(validUntilVirtualTs, oldMemoryId);
    if (Number(updateResult.changes) !== 1) {
      throw new Error(`Cannot supersede missing memory: ${oldMemoryId}`);
    }

    const hasSupersedesEdge = edges.some(
      (edge) =>
        edge.parent_type === "memory" &&
        edge.parent_id === oldMemoryId &&
        (edge.relation_type ?? "derived_from") === "supersedes"
    );
    const completeEdges = hasSupersedesEdge
      ? edges
      : [
          ...edges,
          {
            parent_type: "memory" as const,
            parent_id: oldMemoryId,
            relation_type: "supersedes" as const
          }
        ];
    return insertMemoryWithLineage(db, transaction, newMemory, completeEdges);
  });
}

export function updateMemoryGroundingStatus(
  db: DatabaseSync,
  memoryId: string,
  status: GroundingStatus
): void {
  const result = db
    .prepare("UPDATE memories SET grounding_status = ? WHERE memory_id = ?")
    .run(status, memoryId);
  if (Number(result.changes) !== 1) {
    throw new Error(`Cannot update missing memory: ${memoryId}`);
  }
}

export function getMemoryRecord(db: DatabaseSync, memoryId: string): StoredMemory | undefined {
  return getMemoryById(db, memoryId);
}

export function setMemoryPremisePolicy(
  db: DatabaseSync,
  memoryId: string,
  quantifier: "all_of" | "any_of",
  minPremiseCount = 1
): void {
  const safeMin = Math.max(1, Math.trunc(minPremiseCount));
  db
    .prepare(
      `INSERT INTO memory_premise_policies (memory_id, quantifier, min_premise_count)
       VALUES (?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET
         quantifier = excluded.quantifier,
         min_premise_count = excluded.min_premise_count`
    )
    .run(memoryId, quantifier, safeMin);
}

export function getMemoryPremisePolicy(db: DatabaseSync, memoryId: string): {
  quantifier: "all_of" | "any_of";
  min_premise_count: number;
} {
  const row = db
    .prepare(
      `SELECT quantifier, min_premise_count FROM memory_premise_policies
       WHERE memory_id = ?`
    )
    .get(memoryId);
  return {
    quantifier: row?.quantifier === "any_of" ? "any_of" : "all_of",
    min_premise_count: Math.max(1, Number(row?.min_premise_count ?? 1))
  };
}

/**
 * Epistemic Belief Revision (distinct from privacy HardForget):
 * Retains historical falsified/superseded memory text for audit, marks `grounding_status = 'disputed_retired'`
 * and `invalidated_at_ts` / `valid_until_virtual_ts`, inserts any replacement memory with `supersedes` or
 * `contradicts` lineage edge, cascades invalidation across derived child memories (`derived_from` /
 * `crystallized_from`), and flags/cancels pending commitments sharing refuted source events.
 */
export function reviseBeliefLineage(
  db: DatabaseSync,
  transaction: RunSqliteTransaction,
  input: StorageBeliefRevisionInput
): StorageBeliefRevisionResult {
  return transaction(() => {
    const target = getMemoryById(db, input.target_memory_id);
    if (target === undefined) {
      return {
        target_updated: false,
        invalidated_memory_ids: [],
        affected_commitment_ids: []
      };
    }

    const retireStmt = db.prepare(
      `UPDATE memories
       SET valid_until_virtual_ts = COALESCE(valid_until_virtual_ts, ?),
           invalidated_at_ts = COALESCE(invalidated_at_ts, ?),
           grounding_status = 'disputed_retired'
       WHERE memory_id = ?`
    );
    retireStmt.run(
      input.virtual_ts_ms,
      input.virtual_ts_ms,
      input.target_memory_id
    );

    let storedReplacement: StoredMemory | undefined;
    if (input.replacement_memory !== undefined) {
      const rep = input.replacement_memory;
      const existingRep = getMemoryById(db, rep.memory_id);
      if (existingRep !== undefined) {
        storedReplacement = existingRep;
      } else {
        const edges: MemoryLineageEdgeInput[] = [
          {
            parent_type: "memory",
            parent_id: input.target_memory_id,
            relation_type: input.relation
          },
          ...rep.source_event_ids.map((eventId) => ({
            parent_type: "event" as const,
            parent_id: eventId,
            relation_type: "derived_from" as const
          }))
        ];
        storedReplacement = insertMemoryWithLineage(db, transaction,
          {
            memory_id: rep.memory_id,
            memory_tier: normalizeStorageMemoryTier(rep.memory_tier),
            epistemic_type: normalizeStorageEpistemicType(rep.epistemic_type),
            attributed_principal:
              rep.attributed_principal ?? target.attributed_principal,
            visibility_scope: rep.visibility_scope,
            taint_level: rep.taint_level,
            content_text: rep.content_text,
            created_virtual_ts: input.virtual_ts_ms,
            last_recalled_ts: input.virtual_ts_ms,
            valid_from_virtual_ts: input.virtual_ts_ms,
            created_at_rev: input.state_rev
          },
          edges
        );
      }
    }

    const invalidated = new Set<string>([input.target_memory_id]);
    const queue: string[] = [input.target_memory_id];
    const childStmt = db.prepare(
      `SELECT child_memory_id FROM memory_lineage_edges
       WHERE parent_type = 'memory'
         AND parent_id = ?
         AND relation_type IN ('derived_from', 'crystallized_from')`
    );
    const policyStmt = db.prepare(
      `SELECT quantifier, min_premise_count FROM memory_premise_policies WHERE memory_id = ?`
    );
    const activeParentCountStmt = db.prepare(
      `SELECT COUNT(*) AS cnt
       FROM memory_lineage_edges e
       JOIN memories p ON p.memory_id = e.parent_id
       WHERE e.child_memory_id = ?
         AND e.parent_type = 'memory'
         AND e.relation_type IN ('derived_from', 'crystallized_from')
         AND p.invalidated_at_ts IS NULL`
    );
    while (queue.length > 0) {
      const currentParentId = queue.shift()!;
      const childRows = childStmt.all(currentParentId) as Array<{
        child_memory_id: string;
      }>;
      for (const row of childRows) {
        const childId = String(row.child_memory_id);
        if (invalidated.has(childId)) continue;
        const policyRow = policyStmt.get(childId) as
          | { quantifier?: string; min_premise_count?: number }
          | undefined;
        if (policyRow?.quantifier === "any_of") {
          const minCount = Math.max(1, Number(policyRow.min_premise_count ?? 1));
          const activeRow = activeParentCountStmt.get(childId) as { cnt?: number } | undefined;
          if (Number(activeRow?.cnt ?? 0) >= minCount) {
            continue;
          }
        }
        invalidated.add(childId);
        retireStmt.run(input.virtual_ts_ms, input.virtual_ts_ms, childId);
        queue.push(childId);
      }
    }

    const eventParents = new Set<string>();
    const eventParentStmt = db.prepare(
      `SELECT parent_id FROM memory_lineage_edges
       WHERE child_memory_id = ? AND parent_type = 'event'`
    );
    for (const memId of invalidated) {
      const rows = eventParentStmt.all(memId) as Array<{ parent_id: string }>;
      for (const r of rows) {
        eventParents.add(String(r.parent_id));
      }
    }

    const affectedCommitments: string[] = [];
    if (eventParents.size > 0) {
      const commitmentRows = db
        .prepare(
          `SELECT commitment_id FROM prospective_commitments
           WHERE source_event_id IN (SELECT value FROM json_each(?))
             AND status IN ('pending', 'due')`
        )
        .all(JSON.stringify([...eventParents])) as Array<{
        commitment_id: string;
      }>;
      for (const c of commitmentRows) {
        affectedCommitments.push(String(c.commitment_id));
      }
      if (
        affectedCommitments.length > 0 &&
        input.cancel_dependent_commitments === true
      ) {
        db
          .prepare(
            `UPDATE prospective_commitments
             SET status = 'cancelled'
             WHERE commitment_id IN (SELECT value FROM json_each(?))`
          )
          .run(JSON.stringify(affectedCommitments));
      }
    }

    return {
      target_updated: true,
      ...(storedReplacement !== undefined
        ? { replacement_memory: storedReplacement }
        : {}),
      invalidated_memory_ids: [...invalidated],
      affected_commitment_ids: affectedCommitments
    };
  });
}

export function upsertMemoryEmbedding(db: DatabaseSync, memoryId: string, modelId: string, vector: ReadonlyArray<number>): void {
  const validatedJson = embeddingJson(vector, "");
  db
    .prepare(
      `INSERT OR REPLACE INTO memory_embeddings (memory_id, model_id, dimensions, embedding_json)
       VALUES (?, ?, ?, ?)`
    )
    .run(memoryId, modelId, vector.length, validatedJson);
}

export function queryMemoriesWithAudienceGuard(
  db: DatabaseSync,
  query: MemoryAudienceQuery
): MemorySearchResult[] {
  const hasVectorQuery =
    query.embedding !== undefined || query.query_text !== undefined;
  const useExternalVector = query.embedding !== undefined && query.embedding.length !== EMBEDDING_DIMENSIONS;
  const parameters: SQLInputValue[] = [];
  const selectSimilarity = hasVectorQuery
    ? useExternalVector
      ? "vec_cosine_similarity(COALESCE(me.embedding_json, v.embedding_json), ?) AS similarity"
      : "vec_cosine_similarity(v.embedding_json, ?) AS similarity"
    : "0.0 AS similarity";
  if (hasVectorQuery) {
    parameters.push(
      embeddingJson(query.embedding, query.query_text ?? "")
    );
  }

  const join = hasVectorQuery
    ? useExternalVector
      ? "INNER JOIN memories_vec v ON v.memory_id = m.memory_id LEFT JOIN memory_embeddings me ON me.memory_id = m.memory_id"
      : "INNER JOIN memories_vec v ON v.memory_id = m.memory_id"
    : "";
  const conditions = ["m.invalidated_at_ts IS NULL"];
  if (
    query.audience_scope === "only_owner" &&
    query.principal_trust === "owner_verified"
  ) {
    conditions.push(
      "(m.visibility_scope = 'only_owner' OR m.visibility_scope = 'public_all' OR m.visibility_scope LIKE 'group:%')"
    );
  } else if (query.audience_scope.startsWith("group:")) {
    conditions.push("m.visibility_scope IN (?, 'public_all')");
    parameters.push(query.audience_scope);
  } else {
    conditions.push("m.visibility_scope = 'public_all'");
  }
  if (query.memory_ids) {
    conditions.push("m.memory_id IN (SELECT value FROM json_each(?))");
    parameters.push(JSON.stringify(query.memory_ids));
  }
  if (query.memory_tier !== undefined) {
    conditions.push("m.memory_tier = ?");
    parameters.push(query.memory_tier);
  }
  if (query.current_virtual_ts !== undefined) {
    assertFiniteTimestamp(
      query.current_virtual_ts,
      "current_virtual_ts"
    );
    conditions.push("m.valid_from_virtual_ts <= ?");
    parameters.push(query.current_virtual_ts);
    conditions.push(
      "(m.valid_until_virtual_ts IS NULL OR m.valid_until_virtual_ts > ?)"
    );
    parameters.push(query.current_virtual_ts);
    conditions.push(
      "(m.expires_virtual_ts IS NULL OR m.expires_virtual_ts > ?)"
    );
    parameters.push(query.current_virtual_ts);
  }
  parameters.push(clampLimit(query.limit));

  const rows = db
    .prepare(
      `SELECT m.*, ${selectSimilarity}
       FROM memories m
       ${join}
       WHERE ${conditions.join(" AND ")}
       ORDER BY similarity DESC, m.base_importance DESC,
                m.created_virtual_ts DESC
       LIMIT ?`
    )
    .all(...parameters);
  return plainRows<MemorySearchResult>(rows);
}

export function getMemoryLineage(db: DatabaseSync, memoryId: string): MemoryLineageEdge[] {
  return plainRows<MemoryLineageEdge>(
    db
      .prepare(
        `SELECT * FROM memory_lineage_edges
         WHERE child_memory_id = ?
            OR (parent_type = 'memory' AND parent_id = ?)
         ORDER BY child_memory_id, parent_type, parent_id`
      )
      .all(memoryId, memoryId)
  );
}

function getMemoryById(db: DatabaseSync, memoryId: string): StoredMemory | undefined {
  const row = db
    .prepare("SELECT * FROM memories WHERE memory_id = ?")
    .get(memoryId);
  return row === undefined ? undefined : plainRow<StoredMemory>(row);
}
