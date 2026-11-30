import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  BlackboardPolicySchema,
  ExtensionsStateJsonSchema,
  IdentityYamlSchema,
  MilestonesAndRitualsYamlSchema,
  OrchestrationRulesSchema,
  ReferenceBookYamlSchema
} from "@ai0/protocol";
import { afterEach, describe, expect, it } from "vitest";

import {
  CoordinatorStorageMutator,
  type ReadOnlyStorageView
} from "./kernel/sqlite/database-driver.js";
import {
  InstanceArchiveConfigSchema,
  InstanceArchiveManifestSchema,
  NarrativeMarkdownSchema,
  RedactionLedgerSchema,
  StyleExemplarSchema,
  createDefaultInstanceArchiveConfig,
  initializeInstanceDirectory,
  readInstanceArchiveConfig,
  writeInstanceArchiveConfig
} from "./subsystems/snapshot-git/instance-directory.js";

const DEFAULT_AGENT_PATH = fileURLToPath(
  new URL("../../../agents/default.agent/", import.meta.url)
);
const temporaryRoots: string[] = [];

function createTemporaryInstance() {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "ai0-storage-"));
  temporaryRoots.push(temporaryRoot);
  const layout = initializeInstanceDirectory(join(temporaryRoot, "test.agent"), {
    createdAt: "2026-01-01T00:00:00.000Z"
  });
  return layout;
}

afterEach(() => {
  for (const temporaryRoot of temporaryRoots.splice(0)) {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

describe(".agent instance directory", () => {
  it("initializes every managed path and roundtrips archive configuration", () => {
    const layout = createTemporaryInstance();
    const requiredFiles = [
      layout.manifestPath,
      layout.identityPath,
      layout.narrativePath,
      layout.styleExemplarsPath,
      layout.blackboardPolicyPath,
      layout.milestonesAndRitualsPath,
      layout.defaultReferenceBookPath,
      layout.defaultOrchestrationFlowPath,
      layout.extensionsStatePath,
      layout.instanceCoreDatabasePath,
      layout.redactionLedgerPath
    ];

    expect(requiredFiles.every((filePath) => existsSync(filePath))).toBe(true);
    expect(statSync(layout.attachmentsPath).isDirectory()).toBe(true);

    const initial = readInstanceArchiveConfig(layout.rootPath);
    expect(initial.identity.display_name).toBe("test");
    expect(initial.defaultReferenceBook.entries).toEqual([]);
    expect(initial.manifest.created_at).toBe("2026-01-01T00:00:00.000Z");

    writeInstanceArchiveConfig(layout.rootPath, {
      ...initial,
      narrative: "# Updated operational log\n"
    });
    initializeInstanceDirectory(layout.rootPath);

    expect(readInstanceArchiveConfig(layout.rootPath).narrative).toBe(
      "# Updated operational log\n"
    );
  });

  it("enforces zero-preset instance policy and Zod-validates fresh instance archive configuration", () => {
    expect(existsSync(DEFAULT_AGENT_PATH)).toBe(false);
    const config = createDefaultInstanceArchiveConfig("2026-11-25T00:00:00.000Z", "Atlas");

    expect(() => InstanceArchiveConfigSchema.parse(config)).not.toThrow();
    expect(() => InstanceArchiveManifestSchema.parse(config.manifest)).not.toThrow();
    expect(() => IdentityYamlSchema.parse(config.identity)).not.toThrow();
    expect(() => NarrativeMarkdownSchema.parse(config.narrative)).not.toThrow();
    for (const exemplar of config.styleExemplars) {
      expect(() => StyleExemplarSchema.parse(exemplar)).not.toThrow();
    }
    expect(() =>
      BlackboardPolicySchema.parse(config.blackboardPolicy)
    ).not.toThrow();
    expect(() =>
      MilestonesAndRitualsYamlSchema.parse(config.milestonesAndRituals)
    ).not.toThrow();
    expect(() =>
      ReferenceBookYamlSchema.parse(config.defaultReferenceBook)
    ).not.toThrow();
    expect(OrchestrationRulesSchema.parse(config.defaultOrchestrationFlow)).toEqual({
      attention_focus_arbitration: { focus_hysteresis_window_ms: 0, priority_order: [] },
      proactive_routing_policy: { never_broadcast_to_all_channels: true, preferred_target_selection: [] },
      cross_plugin_triggers: []
    });
    expect(() =>
      ExtensionsStateJsonSchema.parse(config.extensionsState)
    ).not.toThrow();
    expect(() =>
      RedactionLedgerSchema.parse(config.redactionLedger)
    ).not.toThrow();
    expect(config.identity.instance_id).toBe(config.manifest.instance_id);
  });
});

describe("SQLite storage DDL", () => {
  it("creates universal core tables, session DAG & journal tables, FTS5 index, and connection PRAGMAs", () => {
    const layout = createTemporaryInstance();
    const storage = new CoordinatorStorageMutator(layout.instanceCoreDatabasePath);

    try {
      expect(storage.getTablePragmaStatus()).toEqual({
        journal_mode: "wal",
        foreign_keys: 1,
        secure_delete: 1
      });
    } finally {
      storage.close();
    }

    const database = new DatabaseSync(layout.instanceCoreDatabasePath);
    try {
      const tables = database
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name));

      expect(tables).toEqual(
        expect.arrayContaining([
          "event_log",
          "memories",
          "memory_embeddings",
          "prospective_commitments",
          "cognitive_state_checkpoints",
          "turn_decision_traces",
          "sessions",
          "session_checkpoints",
          "step_execution_journal",
          "suspended_turn_checkpoints",
          "suspended_turn_decision_receipts",
          "dynamic_contract_ledger",
          "channel_action_intents",
          "channel_principal_bindings",
          "channel_run_process",
          "knowledge_chunks",
          "instance_milestones_ledger",
          "policy_audit_metrics"
        ])
      );
      expect(tables).toContain("memory_lineage_edges");
      expect(database.prepare("PRAGMA index_info(channel_actions_by_session)").all()).toEqual([
        expect.objectContaining({ name: "session_id" })
      ]);
      expect(
        database
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'event_log'")
          .all()
          .map((row) => row.name)
      ).toContain("redact_channel_run_process");

      const ftsDefinition = database
        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
        .get("knowledge_chunks_fts");
      expect(String(ftsDefinition?.sql)).toMatch(/USING fts5/iu);
    } finally {
      database.close();
    }
  });

  it("roundtrips coordinator writes, session records, and journal entries through storage", () => {
    const layout = createTemporaryInstance();
    const storage = new CoordinatorStorageMutator(layout.instanceCoreDatabasePath);

    try {
      const event = storage.appendEvent({
        event_id: "evt.roundtrip.1",
        wall_ts_ms: 1_800_000_000_000,
        virtual_ts_ms: 1_800_000_000_000,
        source_channel_id: "builtin.webchat.default",
        principal_id: "owner",
        principal_trust: "owner_verified",
        venue_type: "private_1on1",
        audience_scope: "only_owner",
        event_category: "perception_committed",
        modality: "text",
        summary_text: "The owner shared a storage test fact.",
        payload_json: "{}",
        state_rev_after: 1,
        active_modules_mask: 1
      });
      storage.insertMemoryWithLineage(
        {
          memory_id: "mem.roundtrip.1",
          memory_tier: "episodic_experience",
          epistemic_type: "observed_firsthand",
          attributed_principal: "owner",
          visibility_scope: "only_owner",
          taint_level: "trusted_owner",
          content_text: "A private storage roundtrip fact.",
          created_virtual_ts: event.virtual_ts_ms,
          last_recalled_ts: event.virtual_ts_ms,
          valid_from_virtual_ts: event.virtual_ts_ms,
          created_at_rev: 1
        },
        [{ parent_type: "event", parent_id: event.event_id }]
      );
      storage.saveCheckpoint({
        state_rev: 1,
        virtual_ts_ms: event.virtual_ts_ms,
        caused_by_event_id: event.event_id,
        continuous_states_json: JSON.stringify({ focus_load: 0.4 }),
        state_attributions_json: JSON.stringify({ scope: "only_owner" }),
        relationship_json: "{}",
        user_model_json: "{}",
        working_memory_json: "{}",
        hibernation_intervals_json: "[]"
      });
      storage.insertKnowledgeChunk({
        chunk_id: "chunk.roundtrip.1",
        collection_id: "kb.tests",
        document_name: "storage.md",
        chunk_index: 0,
        content_text: "SQLite FTS and vector storage roundtrip.",
        created_at_ts_ms: event.wall_ts_ms
      });

      storage.saveSessionRecord({
        session_id: "sess_1",
        title: "Session 1",
        channel_id: "builtin.webchat",
        audience_scope: "only_owner",
        parent_session_id: null,
        forked_from_checkpoint: null,
        head_checkpoint_id: null,
        created_at_ms: 1_000,
        updated_at_ms: 1_000,
        status: "active",
        preempted_goals_json: "[]"
      });
      expect(storage.getSessionRecord("sess_1")?.title).toBe("Session 1");

      const view: ReadOnlyStorageView = storage.asReadOnlyView();
      expect(view.getEventById(event.event_id)).toEqual(event);
      expect(view.listEvents()).toContainEqual(event);
      expect(
        view.queryMemoriesWithAudienceGuard({
          audience_scope: "only_owner",
          principal_trust: "owner_verified",
          query_text: "storage roundtrip"
        })
      ).toEqual([
        expect.objectContaining({
          memory_id: "mem.roundtrip.1",
          content_text: "A private storage roundtrip fact."
        })
      ]);
      expect(
        view.queryMemoriesWithAudienceGuard({
          audience_scope: "public_all",
          principal_trust: "stranger",
          query_text: "storage roundtrip"
        })
      ).toEqual([]);
      expect(view.getLatestCheckpoint()?.state_rev).toBe(1);
    } finally {
      storage.close();
    }
  });
});
