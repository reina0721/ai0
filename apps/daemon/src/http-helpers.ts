import { timingSafeEqual } from "node:crypto";
import { type Context } from "hono";
import { type KernelBrandDaemonRuntime } from "./index.js";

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

export function isOwnerRequest(runtime: KernelBrandDaemonRuntime, c: Context): boolean {
  return isOwnerCredential(runtime, c.req.header("x-kernelbrand-owner-token") ?? "");
}

export function isOwnerCredential(runtime: KernelBrandDaemonRuntime, token: string): boolean {
  const provided = Buffer.from(token);
  return [runtime.consoleSessionToken, runtime.ownerMasterToken].some(value => {
    const expected = Buffer.from(value);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  });
}
