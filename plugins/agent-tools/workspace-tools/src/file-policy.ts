import { createHash } from "node:crypto";

export const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", "dist", ".turbo", ".vite", "coverage"]);

export const sha256Hex = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");
