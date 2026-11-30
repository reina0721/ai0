import { resolveSessionProfile } from "@kernelbrand/cognition-core";
import { AudienceScopeSchema, VenueTypeSchema, type InstanceProfileAndCapabilitiesConfig } from "@kernelbrand/protocol";
import { type CoordinatorStorageMutator } from "@kernelbrand/storage";

const conversationMessages = `WITH turns AS (
  SELECT e.event_id, e.event_seq, e.wall_ts_ms, e.source_channel_id, e.venue_type, e.audience_scope, e.principal_id,
    e.summary_text, json_array(e.source_channel_id, e.audience_scope,
      COALESCE(json_extract(e.payload_json,'$.thread'), CASE WHEN e.audience_scope='only_owner' THEN e.principal_id ELSE e.audience_scope END)) AS conversation,
    COALESCE(json_extract(e.payload_json,'$.session_key'), json_extract(e.payload_json,'$.thread'),
      NULLIF(e.principal_id, 'unknown'), 'owner:local') AS routing_session_key,
    json_extract(t.step7_emitted_intent_json,'$.fallback_text') AS generated,
    json_extract(t.step8_delivery_receipt_json,'$.spoken_char_offset') AS delivered,
    json_extract(t.step8_delivery_receipt_json,'$.status') AS delivery_status
  FROM event_log e LEFT JOIN turn_decision_traces t ON t.turn_event_id=e.event_id
  WHERE e.event_category='perception_committed' AND e.redacted_at_ts_ms IS NULL
), messages AS (
  SELECT *, 0 AS direction, summary_text AS content FROM turns
  UNION ALL SELECT *, 1 AS direction, substr(generated,1,delivered) AS content FROM turns
  WHERE delivered>0 AND delivery_status IN ('completed','interrupted')
)`;

export function readConversation(storage: CoordinatorStorageMutator, conversation: string, before: number) {
  return storage.sqlite
    .prepare(
      conversationMessages +
        `
    SELECT event_id AS evidenceId, event_seq*2+direction AS cursor, direction, content, principal_id,
      wall_ts_ms, CASE WHEN generated IS NOT NULL THEN COALESCE(delivery_status,'unknown') END AS deliveryStatus
    FROM messages WHERE conversation=? AND event_seq*2+direction < ? ORDER BY cursor DESC LIMIT 50
  `
    )
    .all(conversation, before);
}

export function buildConversationsList(
  storage: CoordinatorStorageMutator,
  instanceProfiles: InstanceProfileAndCapabilitiesConfig
) {
  const rows = storage.sqlite
    .prepare(
      conversationMessages +
        `, ranked AS (
    SELECT *, COUNT(*) OVER (PARTITION BY conversation) AS count,
      ROW_NUMBER() OVER (PARTITION BY conversation ORDER BY event_seq DESC,direction DESC) AS rank FROM messages
  ) SELECT * FROM ranked WHERE rank=1 ORDER BY event_seq DESC`
    )
    .all();
  return rows.map((row) => {
    const platform = String(row.source_channel_id);
    const recordedAudience = AudienceScopeSchema.safeParse(row.audience_scope);
    const recordedVenue = VenueTypeSchema.safeParse(row.venue_type);
    const sessionKey = String(row.routing_session_key);
    const { route } = resolveSessionProfile({
      channelId: platform,
      venueType: recordedVenue.success ? recordedVenue.data : "local_ambient",
      sessionKey,
      maxAudienceCeiling: recordedAudience.success ? recordedAudience.data : "public_all",
      config: instanceProfiles
    });
    const audienceScope =
      row.audience_scope === "only_owner"
        ? ("only_owner" as const)
        : row.audience_scope === "public_all"
          ? ("public_all" as const)
          : ("fixed_group" as const);
    const conversationId = String(row.conversation);
    const [, , displaySession] = JSON.parse(conversationId) as [string, string, string];
    return {
      conversationId,
      umo: route.umo,
      platform,
      audienceScope,
      canOpenOwnerThread: audienceScope === "only_owner" && displaySession === "owner:local",
      label: route.matchedRuleId ? route.matchedRuleLabel : displaySession,
      profileName: route.profileName,
      messageCount: Number(row.count),
      lastSummary: String(row.content),
      lastActiveAt: new Date(Number(row.wall_ts_ms)).toISOString(),
      evidenceId: String(row.event_id)
    };
  });
}
