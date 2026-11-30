import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { extname } from "node:path";
import { z } from "zod";
import { zodValueSchema } from "@kernelbrand/sdk";
import type { AgentToolDefinition } from "@kernelbrand/protocol";
import { resolveConfiguredWorkspaceRoot, resolveSandboxedWorkspacePath } from "./sandbox-path.js";

const mediaTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf" };
const maxBytes = 5 * 1024 * 1024;
function matchesSignature(type: string, data: Buffer) {
  const tag = (from: number, to: number) => data.toString("ascii", from, to);
  switch (type) {
    case "image/png": {
      if (data.length < 33 || !data.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")) ||
        data.readUInt32BE(8) !== 13 || tag(12,16) !== "IHDR" || !data.readUInt32BE(16) || !data.readUInt32BE(20)) return false;
      let hasImage = false;
      for (let position = 8; position + 12 <= data.length;) {
        const size = data.readUInt32BE(position);
        const name = tag(position + 4,position + 8);
        position += size + 12;
        if (position > data.length) return false;
        if (name === "IDAT" && size) hasImage = true;
        if (name === "IEND") return hasImage && size === 0;
      }
      return false;
    }
    case "image/jpeg": return data.length >= 16 && data[0] === 255 && data[1] === 216 && data[2] === 255 &&
      data.includes(Buffer.from([255,218]),3) && data.lastIndexOf(Buffer.from([255,217])) > 3;
    case "image/gif": return data.length > 14 && ["GIF87a", "GIF89a"].includes(tag(0,6)) && data.readUInt16LE(6) > 0 &&
      data.readUInt16LE(8) > 0 && data.includes(0x2c,13) && data.at(-1) === 0x3b;
    case "image/webp": return data.length >= 24 && tag(0,4) === "RIFF" && tag(8,12) === "WEBP" &&
      ["VP8 ","VP8L","VP8X"].includes(tag(12,16)) && data.readUInt32LE(4) + 8 === data.length && data.readUInt32LE(16) <= data.length - 20;
    case "application/pdf": return /^%PDF-[12]\.\d/u.test(tag(0,8)) && /%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/u.test(tag(Math.max(0,data.length - 1024),data.length));
    default: return false;
  }
}
export function createMediaTool(root: string): AgentToolDefinition {
  const input = z.object({ path: z.string().min(1).max(4096) }).strict();
  const result = z.object({ type: z.literal("media_ref"), artifactId: z.string(), path: z.string(), byteLength: z.number(), mimeType: z.string() });
  return {
    name: "workspace.read_media", description: "Read a scoped workspace image or PDF for model input (5 MiB maximum).",
    capabilityRisk: "read_only_safe", resultTaint: "untrusted_external",
    inputSchema: zodValueSchema(input, { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false }),
    resultSchema: zodValueSchema(result, { type: "object" }),
    async execute(call, signal, context) {
      signal.throwIfAborted();
      if (!context?.scope || !context.media) return { status: "failed", error: "Media storage unavailable" };
      try {
        const { path } = input.parse(call.input);
        if (resolveConfiguredWorkspaceRoot(root) !== root) throw new Error("Workspace root changed");
        const target = resolveSandboxedWorkspacePath(root, path);
        const mimeType = mediaTypes[extname(target.relativePosixPath).toLowerCase()];
        if (!mimeType) throw new Error("Unsupported media format");
        const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const file = await open(target.absolutePath, flags);
        try {
          const before = await file.stat();
          if (!before.isFile() || before.size > maxBytes || !before.size) throw new Error("Invalid media size or file type");
          const data = Buffer.alloc(before.size);
          let offset = 0;
          while (offset < data.length) {
            signal.throwIfAborted();
            const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
            if (!bytesRead) throw new Error("Media file changed during read");
            offset += bytesRead;
          }
          const confirmed = resolveSandboxedWorkspacePath(root, path);
          const after = await stat(confirmed.absolutePath);
          if (resolveConfiguredWorkspaceRoot(root) !== root || confirmed.absolutePath !== target.absolutePath ||
            before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs) throw new Error("Media file changed during read");
          if (!matchesSignature(mimeType, data)) throw new Error("Media content does not match its extension");
          signal.throwIfAborted();
          return { status: "verified", value: { type: "media_ref", path: target.relativePosixPath, ...context.media.save(mimeType, data) } };
        } finally { await file.close(); }
      } catch (error) {
        signal.throwIfAborted();
        return { status: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    },
    project: value => value
  };
}
