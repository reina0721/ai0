# Workspace Tools

Set the extension's `workspace_root` to mount a workspace. File transactions use the existing write toggle. Terminals use the command execution toggle. Docker additionally needs a local image with `/bin/sh` and `timeout`. On Windows, set `docker_wsl_distribution` when the Docker CLI runs in WSL.

`workspace.preview_changes` returns unified diffs with baseline hashes. `workspace.inspect_changes` retrieves the saved preview after a restart in the same scope. `workspace.apply_changes` accepts that preview after approval. It rechecks the baseline, records a recovery journal, and commits the files under the same per-workspace SQLite lock as the single-file tools. The preview store and journal live in the local process user's `.ai0/workspace-transactions` directory. For a test instance, set `AI0_WORKSPACE_STATE_DIR` to a writable directory outside the fixture workspace. The journal holds enough data to roll back after a process crash. Recovery reports paths with external changes and retains the journal. Other processes can observe individual writes during the commit. Change-set previews and terminal handles expire after 30 minutes.

Host terminals use pipes or a native PTY. PTY output has a single stream. Pipe output preserves stdout and stderr. Poll `workspace.terminal_read` with the last returned `nextCursor`, and check `dropped` when a session produced more output than the retained buffer. Docker runs with networking disabled, reduced privileges, and its own writable copy of the authorized workspace. Git internals, generated search directories, sensitive paths and links are excluded. Preview container changes with `workspace.terminal_preview_changes` before closing the terminal. Explicit close releases the session and temporary copy.

## Implementation references and verification

| Mechanism | Implementation and tests | Upstream reference |
| --- | --- | --- |
| Validate a collection of scoped file edits before writing the affected files | `workspace-change-plan.ts`, `workspace-transaction.ts`, `workspace-transaction.test.ts` | [VS Code WorkspaceEdit](https://code.visualstudio.com/api/references/vscode-api#WorkspaceEdit) and [Codex apply-patch](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/apply-patch/src/lib.rs) |
| Common process interface for a pipe or a real PTY, with deferred native-module loading | `terminal-process.ts`, `terminal-sessions.ts`, `terminal-sessions.test.ts` | [Codex process abstraction](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/utils/pty/src/lib.rs) and [OpenCode Node PTY adapter](https://github.com/anomalyco/opencode/blob/8caa5125adb979bca8120741331195a22c82feb9/packages/core/src/pty/pty.node.ts) |

Run the transactions, process and language-service tests with `pnpm exec vitest run plugins/agent-tools/workspace-tools/src`. The Docker tests use the local `ai0-terminal-fixture:local` image, or the image selected by `AI0_TEST_DOCKER_IMAGE`. The browser gate requires this engine and image. The included fixture builds an amd64 Linux image using host executables and Node 24.14.0. Run this from a Debian or Ubuntu shell in the repository with a Docker engine.

```sh
sh plugins/agent-tools/workspace-tools/tests/build-terminal-fixture.sh
```

Run the opt-in acceptance on the Windows host using that engine.

```powershell
$env:AI0_TEST_DOCKER_IMAGE = 'ai0-terminal-fixture:local'
$env:AI0_TEST_DOCKER_WSL = 'Ubuntu-24.04'
pnpm exec vitest run plugins/agent-tools/workspace-tools/src/terminal-sessions.test.ts
```
