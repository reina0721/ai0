import type { PendingApprovalsPage } from "@kernelbrand/protocol";
import { readInstanceArchiveConfig } from "@kernelbrand/storage";
import { z } from "zod";
import { targetMode, type DaemonAdminHandler } from "./admin-handler-context.js";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";

const ApprovalCursorSchema = z.object({
  version: z.literal(1),
  instanceId: z.string(),
  target: z.string(),
  sessionId: z.string().optional(),
  checkpointId: z.string().min(1),
  createdAtMs: z.number().finite()
});

function readCursor(encoded: string): z.infer<typeof ApprovalCursorSchema> | undefined {
  if (encoded.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  try {
    const result = ApprovalCursorSchema.safeParse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function activeApprovalInstanceId(runtime: KernelBrandDaemonRuntime): string {
  return readInstanceArchiveConfig(runtime.instanceDir).manifest.instance_id;
}

export class SuspendedDecisionNotFoundError extends Error {
  readonly code = "APPROVAL_NOT_FOUND";
}

export const listPendingApprovals: DaemonAdminHandler = (runtime, request, context) => {
  const query = request.query;
  const instanceId = activeApprovalInstanceId(runtime);
  const target = runtime.selectTarget(targetMode(context.target_instance));
  if (query?.instanceId !== undefined && query.instanceId !== instanceId) {
    return { status: 404, body: { error: "INSTANCE_NOT_ACTIVE" } };
  }
  const limit = Number(query?.limit ?? 50);
  const sessionId = query?.sessionId;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || sessionId?.trim() === "" || (sessionId?.length ?? 0) > 512) {
    return { status: 400, body: { error: "INVALID_APPROVAL_FILTER" } };
  }
  const before = query?.cursor === undefined ? undefined : readCursor(query.cursor);
  if (query?.cursor !== undefined &&
    (!before || before.instanceId !== instanceId || before.target !== target.target || before.sessionId !== sessionId)) {
    return { status: 400, body: { error: "INVALID_APPROVAL_CURSOR" } };
  }
  const { approvals, total } = target.storage.listPendingApprovalSummaries({ sessionId, limit: limit + 1, before });
  if (approvals.length <= limit) return { approvals, total } satisfies PendingApprovalsPage;
  approvals.pop();
  const { checkpointId, createdAtMs } = approvals.at(-1)!;
  const nextCursor = Buffer.from(JSON.stringify({
    version: 1, instanceId, target: target.target, sessionId, checkpointId, createdAtMs
  })).toString("base64url");
  return { approvals, total, nextCursor } satisfies PendingApprovalsPage;
};
