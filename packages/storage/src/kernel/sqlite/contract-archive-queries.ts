import type { DatabaseSync } from "node:sqlite";
import type { StoredDynamicContractLedgerRecord } from "./database-driver.js";
import { plainRow, plainRows } from "./sqlite-values.js";

export function archiveDynamicContractRecord(db: DatabaseSync, record: StoredDynamicContractLedgerRecord): void {
  const result = db
    .prepare(
      `INSERT INTO dynamic_contract_ledger (
        contract_key, plane, contract_id, version, origin_package_id,
        description, json_schema, archived_at_ms, tier, schema_fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(contract_key) DO UPDATE SET
        tier = COALESCE(excluded.tier, dynamic_contract_ledger.tier),
        schema_fingerprint = excluded.schema_fingerprint
      WHERE dynamic_contract_ledger.plane = excluded.plane
        AND dynamic_contract_ledger.contract_id = excluded.contract_id
        AND dynamic_contract_ledger.version = excluded.version
        AND (
          dynamic_contract_ledger.schema_fingerprint = excluded.schema_fingerprint
          OR (dynamic_contract_ledger.schema_fingerprint IS NULL AND dynamic_contract_ledger.json_schema = excluded.json_schema)
        )`
    )
    .run(
      record.contract_key,
      record.plane,
      record.contract_id,
      record.version,
      record.origin_package_id,
      record.description,
      record.json_schema,
      record.archived_at_ms,
      record.tier,
      record.schema_fingerprint
    );
  if (!result.changes) throw new Error(`Dynamic contract archive conflict for ${record.contract_key}`);
}

export function getArchivedDynamicContractRecord(db: DatabaseSync, contractKey: string): StoredDynamicContractLedgerRecord | undefined {
  const row = db
    .prepare("SELECT * FROM dynamic_contract_ledger WHERE contract_key = ?")
    .get(contractKey);
  return row ? plainRow<StoredDynamicContractLedgerRecord>(row) : undefined;
}

export function listArchivedDynamicContractRecords(db: DatabaseSync): StoredDynamicContractLedgerRecord[] {
  return plainRows<StoredDynamicContractLedgerRecord>(
    db.prepare("SELECT * FROM dynamic_contract_ledger ORDER BY archived_at_ms DESC").all()
  );
}

export function backfillArchivedDynamicContractFingerprints(
  db: DatabaseSync,
  fingerprint: (jsonSchema: string) => string
): void {
  const update = db.prepare("UPDATE dynamic_contract_ledger SET schema_fingerprint = ? WHERE contract_key = ?");
  for (const { contract_key, json_schema } of db.prepare(`
    SELECT contract_key, json_schema FROM dynamic_contract_ledger WHERE schema_fingerprint IS NULL
  `).all() as Array<{ contract_key: string; json_schema: string }>) {
    update.run(fingerprint(json_schema), contract_key);
  }
}
