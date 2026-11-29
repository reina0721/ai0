import { timingSafeEqual } from "node:crypto";
import { type Context } from "hono";
import { type Ai0DaemonRuntime } from "./index.js";

export function parseMode(raw: string | undefined): "live" | "sandbox" {
  return raw === "sandbox" ? "sandbox" : "live";
}

export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await c.req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function isOwnerRequest(runtime: Ai0DaemonRuntime, c: Context): boolean {
  const expected = Buffer.from(runtime.ownerMasterToken);
  const provided = Buffer.from(c.req.header("x-ai0-owner-token") ?? "");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
