import { watch } from "node:fs";
import { resolveSandboxedWorkspacePath } from "./sandbox-path.js";
import { IGNORED_SEARCH_DIRS } from "./file-policy.js";

export function createWorkspaceObserver(workspaceRoot: string) {
  return {
    sourceKey: "workspace.fs_watch",
    async subscribe(emit: (text: string) => void, signal: AbortSignal) {
      const pending = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const flush = () => {
        timer = undefined;
        if (!pending.size || signal.aborted) return;
        const summary = [...pending].sort().slice(0, 20).join(", ");
        pending.clear();
        emit(`[workspace.fs_watch] files changed: ${summary}`);
      };
      const watcher = watch(workspaceRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename || signal.aborted) return;
        const normalized = filename.split("\\").join("/");
        if (
          normalized.endsWith(".tmp") ||
          normalized.split("/").some((part) => IGNORED_SEARCH_DIRS.has(part))
        ) {
          return;
        }
        try {
          const safe = resolveSandboxedWorkspacePath(workspaceRoot, normalized);
          pending.add(safe.relativePosixPath);
          if (!timer) timer = setTimeout(flush, 120);
        } catch {
          // Ignore sensitive or escaped paths
        }
      });
      const close = () => {
        if (timer) clearTimeout(timer);
        pending.clear();
        watcher.close();
      };
      signal.addEventListener("abort", close, { once: true });
      return close;
    }
  };
}
