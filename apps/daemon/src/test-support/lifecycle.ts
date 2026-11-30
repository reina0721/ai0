import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentReadinessReportSchema, type DeploymentStage } from "@kernelbrand/protocol";
import { expect, type TestContext } from "vitest";
import { createDefaultDaemonRuntime, createUnifiedDaemonHttpApp } from "../index.js";

export function lifecycleFixture(ctx: TestContext, options: { includeErrorBody?: boolean } = {}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "kernelbrand-lifecycle-"));
  const instancesRoot = join(tempRoot, "agents");
  const ownerMasterToken = randomUUID();
  let runtime: ReturnType<typeof createDefaultDaemonRuntime> | undefined;
  ctx.onTestFinished(() => {
    try {
      runtime?.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
  mkdirSync(instancesRoot);
  runtime = createDefaultDaemonRuntime({ instancesRoot, ownerMasterToken, allowDeterministicSandbox: false });
  const app = createUnifiedDaemonHttpApp(runtime);

  async function request<T = unknown>(
    path: string,
    method = "GET",
    body?: unknown,
    status = 200,
    channelToken?: string
  ): Promise<T> {
    const response = await app.request(path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(channelToken ? { authorization: "Bearer " + channelToken } : { "x-kernelbrand-owner-token": ownerMasterToken })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (response.status !== status) {
      const detail = options.includeErrorBody === false ? "" : await response.clone().text().catch(() => "");
      expect(response.status, detail ? `${method} ${path} (${detail})` : `${method} ${path}`).toBe(status);
    }
    return response.json() as Promise<T>;
  }

  async function readiness(stage: DeploymentStage) {
    const ready = stage === "L5_LIVE_READY";
    const report = DeploymentReadinessReportSchema.parse(
      await request("/readyz", "GET", undefined, ready ? 200 : 503)
    );
    expect(report).toMatchObject({ ready, stage });
    return report;
  }

  async function connectChannel() {
    const channelId = "lifecycle.terminal";
    const { token } = await request<{ token: string }>("/api/studio/channel-grants", "POST", {
      channelId,
      audience: "only_owner",
      principalId: "owner:local",
      externalUserId: "lifecycle-user"
    });
    const { session_id: sessionId } = await request<{ session_id: string }>(
      "/protocol/v0/channel/connections",
      "POST",
      {
        protocol_version: "0.1.0",
        channel_id: channelId,
        channel_kind: "im_bridge",
        display_name: "Lifecycle terminal",
        venue_type: "private_1on1",
        current_audience: { scope: "only_owner", member_count: 1 },
        latency_budget_ms: 300,
        capabilities: { sensors: ["text"], actuators: [], supported_extensions: [] }
      },
      200,
      token
    );
    expect(sessionId).toEqual(expect.any(String));
    return { channelId, sessionId, token };
  }

  return { instancesRoot, runtime, request, readiness, connectChannel };
}
