# Workspace Tools

Batch VII retires the public `agent.sandbox_driver@1` facet. Extensions that declared it must remove the facet from their manifest and remove imports of `agentSandboxDriverFacet`, `agentSandboxDriverContract`, and `AgentSandboxDriver`. Use the workspace command or terminal tools to select the configured Host or Docker backend. Custom tools continue to register through `agent.tool_provider@1`.

Set the extension's `workspace_root` to mount a workspace. File transactions use the existing write toggle. Terminals use the command execution toggle. Docker additionally needs a local image with `/bin/sh` and `timeout`. On Windows, set `docker_wsl_distribution` when the Docker CLI runs in WSL.

`workspace.preview_changes` returns unified diffs with baseline hashes. `workspace.inspect_changes` retrieves the saved preview after a restart in the same scope. `workspace.apply_changes` accepts that preview after approval. It rechecks the baseline, records a recovery journal, and commits the files under the same per-workspace SQLite lock as the single-file tools. The preview store and journal live in the active product data directory under `workspace-transactions/`. For a test instance, set `KERNELBRAND_WORKSPACE_STATE_DIR` to a writable directory outside the fixture workspace. The journal holds enough data to roll back after a process crash. Recovery reports paths with external changes and retains the journal. Other processes can observe individual writes during the commit. Change-set previews and terminal handles expire after 30 minutes.

Host terminals use pipes or a native PTY. PTY output has a single stream. Pipe output preserves stdout and stderr. Poll `workspace.terminal_read` with the last returned `nextCursor`, and check `dropped` when a session produced more output than the retained buffer. Docker runs with networking disabled, reduced privileges, and its own writable copy of the authorized workspace. Git internals, generated search directories, sensitive paths and links are excluded. Preview container changes with `workspace.terminal_preview_changes` before closing the terminal. Explicit close releases the session and temporary copy.

`workspace.run_command` reports the exit code and captures stdout and stderr separately, including on non-zero exit. Foreground runs retain up to 128 KiB per stream and report how many bytes were dropped. Read long projected results with `agent.read_tool_result`. Pass `runInBackground: true` when the host exposes scoped jobs. The job result reports command execution status and the total bytes received for each stream.

Use `backend: "docker"` for a one-shot command on an isolated copy. The copy is discarded after execution. To retrieve changes, set `previewChanges: true` with workspace writes enabled. A completed command can then return `preview.changeSetId` in its foreground receipt or background outcome. Review it with `workspace.inspect_changes` and approve `workspace.apply_changes` to write the changes back.

`command_timeout_ms` is the hard timeout ceiling, capped at 300,000 ms. `command_default_timeout_ms` applies when a call omits `timeoutMs` and is also limited by the ceiling. New installations use a ceiling of 300,000 ms and a default of 15,000 ms. Daemon installations with saved legacy settings retain their previous ceiling and effective default.

`workspace.search_files` applies nested `.gitignore` rules within the workspace. `filePattern` and `contentQuery` retain JavaScript regex matching by default. Set `isRegex: false` for literal content matching, `caseSensitive: false` for case-insensitive content matching, or `contextLines` to return up to five lines on either side of each match. The tool applies the same rules with ripgrep or its asynchronous filesystem fallback.

The bundled TypeScript and JavaScript language service works without extra setup. An Owner can configure trusted local stdio servers using the `lsp_servers_json` setting, or with `pnpm agent --workspace <dir> --lsp-config <file>` in the standalone CLI. Each entry declares the executable and arguments, recognized extensions, language ID, and root markers. The host runs the selected executable and sends it workspace source text.

```json
[
  {
    "id": "gopls",
    "command": "gopls",
    "args": ["serve"],
    "extensions": [".go"],
    "languageId": "go",
    "rootMarkers": ["go.mod", "go.work"]
  }
]
```

`workspace.lsp_symbols` takes a source file path to select the project and a symbol query. Definition, reference, hover and diagnostic queries retain their existing field names and 1-based UTF-16 positions.

## Implementation references and verification

| Mechanism | Implementation and tests | Upstream reference |
| --- | --- | --- |
| Validate a collection of scoped file edits before writing the affected files | `workspace-change-plan.ts`, `workspace-transaction.ts`, `workspace-transaction.test.ts` | [VS Code WorkspaceEdit](https://code.visualstudio.com/api/references/vscode-api#WorkspaceEdit) and [Codex apply-patch](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/apply-patch/src/lib.rs) |
| Common process interface for a pipe or a real PTY, with deferred native-module loading | `terminal-process.ts`, `terminal-sessions.ts`, `terminal-sessions.test.ts` | [Codex process abstraction](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/utils/pty/src/lib.rs) and [OpenCode Node PTY adapter](https://github.com/anomalyco/opencode/blob/8caa5125adb979bca8120741331195a22c82feb9/packages/core/src/pty/pty.node.ts) |

Run the transactions, process and language-service tests with `pnpm exec vitest run plugins/agent-tools/workspace-tools/src`. The Docker tests use the local `kernelbrand-terminal-fixture:local` image, or the image selected by `KERNELBRAND_TEST_DOCKER_IMAGE`. The browser gate requires this engine and image. The included fixture builds an amd64 Linux image using host executables and Node 24.14.0. Run this from a Debian or Ubuntu shell in the repository with a Docker engine.

After `pnpm --filter @kernelbrand/plugin-workspace-tools build`, run `node --test plugins/agent-tools/workspace-tools/tests/process-tree.test.mjs` on Windows or Linux to check that canceling the host process runner stops a live grandchild.

```sh
sh plugins/agent-tools/workspace-tools/tests/build-terminal-fixture.sh
```

Run the opt-in acceptance on the Windows host using that engine.

```powershell
$env:KERNELBRAND_TEST_DOCKER_IMAGE = 'kernelbrand-terminal-fixture:local'
$env:KERNELBRAND_TEST_DOCKER_WSL = 'Ubuntu-24.04'
pnpm exec vitest run plugins/agent-tools/workspace-tools/src/terminal-sessions.test.ts
```
