/** Data returned by workspace tool providers to Agent, CLI and Console consumers. */
export interface WorkspaceFileDiff {
  kind: "create" | "modify" | "delete" | "rename";
  path: string;
  to?: string;
  beforeSha256?: string;
  afterSha256?: string;
  diff: string;
}

export interface WorkspaceChangePreview {
  changeSetId: string;
  files: readonly WorkspaceFileDiff[];
}

export interface WorkspaceTerminalHandle {
  sessionId: string;
  backend: "host" | "docker";
  mode: "pipe" | "pty";
}

export interface WorkspaceTerminalOutput {
  cursor: number;
  stream: "stdout" | "stderr" | "pty";
  text: string;
}

export interface WorkspaceTerminalPage {
  sessionId: string;
  nextCursor: number;
  dropped: boolean;
  status: "running" | "exited" | "closed";
  exitCode?: number | null;
  output: readonly WorkspaceTerminalOutput[];
}

/** One-based source line and UTF-16 column in the authorized workspace. */
export interface WorkspaceSourcePosition {
  path: string;
  line: number;
  column: number;
}

export interface WorkspaceLanguageResult {
  readonly changeSetId?: string;
  path: string;
  version: number;
  sha256: string;
  hover?: string;
  locations?: readonly WorkspaceSourcePosition[];
  symbols?: readonly (WorkspaceSourcePosition & { name: string; kind: number; containerName?: string })[];
  diagnostics?: readonly (WorkspaceSourcePosition & {
    message: string;
    code?: string | number;
    severity?: number;
  })[];
}
