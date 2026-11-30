import { type AgentSkillManual, type AgentSkillRecord } from "@kernelbrand/protocol";
import { parseSkillMarkdownDocument } from "./skill-markdown.js";

const maxDocumentBytes = 128 * 1024;
const maxResourceBytes = 64 * 1024;
const maxSkillDirectories = 128;
const maxResources = 64;
const resourceRoots = new Set(["references", "templates", "examples", "assets"]);
const resourceExtensions = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv"]);
const safeName = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}$/u;
const sensitiveName = /(?:^|[_.-])(?:env|secrets?|credentials?|passwords?|id_rsa|id_ed25519)(?:[_.-]|$)/iu;

function node() {
  const getBuiltin = globalThis.process?.getBuiltinModule;
  if (!getBuiltin) throw new Error("Skill discovery requires a Node.js host");
  return {
    fs: getBuiltin("node:fs") as typeof import("node:fs"),
    path: getBuiltin("node:path") as typeof import("node:path"),
    os: getBuiltin("node:os") as typeof import("node:os"),
    crypto: getBuiltin("node:crypto") as typeof import("node:crypto")
  };
}

export interface WorkspaceSkillGrant {
  readonly path: string;
  readonly sha256: string;
}

export function parseWorkspaceSkillGrants(source: string): WorkspaceSkillGrant[] {
  const value: unknown = JSON.parse(source);
  if (!Array.isArray(value) || value.length > maxSkillDirectories || value.some(entry =>
    !entry || typeof entry !== "object" ||
    typeof entry.path !== "string" || !/^\.(?:kernelbrand|agents)\/skills\/[a-z0-9][a-z0-9_-]{0,63}\/SKILL\.md$/u.test(entry.path) ||
    typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/iu.test(entry.sha256))) {
    throw new TypeError("Expected skill grants with workspace-relative SKILL.md paths and SHA-256 hashes");
  }
  return value.map(({ path, sha256 }) => ({ path, sha256: sha256.toLowerCase() }));
}

export function canonicalSkillWorkspace(root: string): string {
  const { fs, path } = node();
  return fs.realpathSync.native(path.resolve(root));
}

function checkedPath(root: string, parts: readonly string[]): string {
  const { fs, path } = node();
  let file = root;
  if (fs.realpathSync.native(root) !== root) throw new Error("Skill root changed");
  for (const name of parts) {
    file = path.join(file, name);
    if (fs.lstatSync(file).isSymbolicLink() || fs.realpathSync.native(file) !== file) {
      throw new Error("Skill paths cannot use symbolic links");
    }
  }
  return file;
}

function readSkillFile(root: string, parts: readonly string[], maxBytes: number) {
  const { fs, crypto } = node();
  const file = checkedPath(root, parts);
  if (!fs.lstatSync(file).isFile()) throw new Error("Expected a regular skill file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) throw new Error("Skill file exceeds read policy");
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (n === 0) break;
      length += n;
    }
    const after = fs.statSync(checkedPath(root, parts));
    if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.dev !== after.dev || after.nlink !== 1) {
      throw new Error("Skill file changed while being read");
    }
    const contents = bytes.subarray(0, length);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(contents);
    if (body.includes("\0")) throw new Error("Skill files must be text");
    return { body, digest: crypto.createHash("sha256").update(contents).digest("hex"), updatedAt: after.mtime.toISOString() };
  } finally {
    fs.closeSync(fd);
  }
}

export interface DirectorySkillOptions {
  readonly workspaceRoot?: string;
  readonly workspaceSkillGrants?: readonly WorkspaceSkillGrant[];
  readonly skillDirs?: readonly string[];
  readonly userHome?: string;
  readonly includeUserSkills?: boolean;
}

function discoverSkillPaths(root: string, parts: readonly string[], legacy: boolean): string[][] {
  const { fs, path } = node();
  const directories = (relative: readonly string[]) =>
    fs.readdirSync(checkedPath(root, relative), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && (legacy
        ? !entry.name.startsWith(".") && entry.name !== "node_modules" && entry.name !== "dist"
        : /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(entry.name)))
      .map(entry => entry.name).sort((a, b) => a.localeCompare(b)).slice(0, maxSkillDirectories);
  if (!legacy) return directories(parts).map(name => [...parts, name, "SKILL.md"]);

  const files: string[][] = [];
  let remaining = maxSkillDirectories;
  const walk = (relative: readonly string[], depth: number) => {
    if (remaining-- <= 0) return;
    if (fs.existsSync(path.join(root, ...relative, "SKILL.md"))) files.push([...relative, "SKILL.md"]);
    if (depth < 4) for (const name of directories(relative)) walk([...relative, name], depth + 1);
  };
  walk(parts, 0);
  return files.sort((a, b) => a.join("/").localeCompare(b.join("/")));
}

/** Discovery order is also the shadowing order for model and user skill names. */
export function discoverDirectorySkills(options: DirectorySkillOptions, errors: Array<{ location: string; error: string }> = []): AgentSkillRecord[] {
  const { fs, path, os } = node();
  const roots: { root: string; parts: string[]; kind: "workspace" | "user" | "host" }[] = [];
  const canonicalRoot = (location: string) => {
    try { return canonicalSkillWorkspace(location); }
    catch (error) { errors.push({ location, error: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const workspace = options.workspaceRoot && canonicalRoot(options.workspaceRoot);
  if (workspace) {
    roots.push({ root: workspace, parts: [".kernelbrand", "skills"], kind: "workspace" },
      { root: workspace, parts: [".agents", "skills"], kind: "workspace" });
  }
  if (options.includeUserSkills !== false) {
    const location = options.userHome ?? os.homedir();
    const home = fs.existsSync(location) && canonicalRoot(location);
    if (home) roots.push({ root: home, parts: [".agents", "skills"], kind: "user" });
  }
  for (const dir of options.skillDirs ?? []) {
    const root = fs.existsSync(dir) && canonicalRoot(dir);
    if (root) roots.push({ root, parts: [], kind: "host" });
  }
  const found: AgentSkillRecord[] = [];
  for (const { root, parts, kind } of roots) {
    try {
      if (!fs.existsSync(path.join(root, ...parts))) continue;
      for (const relative of discoverSkillPaths(root, parts, kind === "host")) {
        const filePath = path.join(root, ...relative);
        const directoryName = path.basename(path.dirname(filePath));
        const slug = directoryName.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "") || "skill";
        if (!fs.existsSync(filePath)) continue;
        try {
          const document = readSkillFile(root, relative, maxDocumentBytes);
          const { frontmatter, body } = parseSkillMarkdownDocument(document.body);
          if (frontmatter.name !== undefined && frontmatter.name !== directoryName) throw new Error("Skill name must match its directory");
          const trusted = kind === "workspace" && options.workspaceSkillGrants?.some(grant =>
            grant.path === relative.join("/") && grant.sha256 === document.digest);
          found.push({
            id: kind === "workspace" ? `project.skill.${slug}` : kind === "user" ? `user.skill.${slug}` : frontmatter.skill_id,
            slug, filePath, readonly: kind !== "host", source: "instance_user", enabled: true,
            displayName: frontmatter.display_name, description: frontmatter.description,
            originTrust: kind !== "workspace" ? "trusted_host" : trusted ? "trusted_workspace" : "untrusted_workspace",
            workspaceRoot: kind === "workspace" ? root : undefined, documentDigest: document.digest,
            invocationPolicy: frontmatter.invocation_policy, allowedTools: frontmatter.allowed_tools, whenToUse: frontmatter.when_to_use,
            requiredMcpTools: frontmatter.required_mcp_tools, requiredVaultSecrets: frontmatter.required_vault_secrets ?? [],
            capabilityRisk: kind === "workspace" ? "read_only_safe" : frontmatter.capability_risk,
            maxAudienceScope: kind === "workspace" ? "only_owner" : frontmatter.max_audience_scope,
            inCharacterDemeanor: frontmatter.in_character_demeanor,
            crystallizeAsEpisodicMemory: kind !== "workspace" && frontmatter.crystallize_as_episodic_memory,
            projections: kind === "workspace" ? undefined : frontmatter.projections,
            bodyMarkdown: body, updatedAt: document.updatedAt
          });
        } catch (error) {
          errors.push({ location: filePath, error: error instanceof Error ? error.message : String(error) });
        }
      }
    } catch (error) {
      errors.push({ location: path.join(root, ...parts), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return found;
}

export function preferSkillRecords(records: readonly AgentSkillRecord[]): AgentSkillRecord[] {
  const slugs = new Set<string>();
  const ids = new Set<string>();
  return records.filter(record => {
    if (slugs.has(record.slug) || ids.has(record.id)) return false;
    slugs.add(record.slug);
    ids.add(record.id);
    return true;
  });
}

function resourceParts(input: string): string[] {
  const { path } = node();
  const parts = input.split("/");
  if (parts.length < 2 || parts.length > 5 || !resourceRoots.has(parts[0]!) ||
    parts.some(part => !safeName.test(part) || sensitiveName.test(part) || part.endsWith(".")) ||
    !resourceExtensions.has(path.extname(parts.at(-1)!).toLowerCase())) {
    throw new Error("Skill resource unavailable");
  }
  return parts;
}

export function bindSkillFiles(skill: AgentSkillRecord): Pick<AgentSkillManual, "isCurrent" | "resources" | "readResource"> {
  const { fs, path } = node();
  const root = skill.workspaceRoot ?? fs.realpathSync.native(path.dirname(skill.filePath));
  const document = path.relative(root, skill.filePath).split(path.sep);
  if (document.some(part => part === ".." || !part)) throw new Error("Skill document is outside its root");
  const expected = skill.documentDigest ?? readSkillFile(root, document, maxDocumentBytes).digest;
  const isCurrent = () => {
    try { return readSkillFile(root, document, maxDocumentBytes).digest === expected; } catch { return false; }
  };
  const base = document.slice(0, -1);
  const resources: string[] = [];
  let remainingDirectories = maxResources;
  const walk = (parts: string[]) => {
    if (parts.length >= 5 || resources.length >= maxResources || remainingDirectories <= 0) return;
    remainingDirectories--;
    try {
      const entries = fs.readdirSync(checkedPath(root, [...base, ...parts]), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name)).slice(0, maxResources);
      for (const entry of entries) {
        if (resources.length >= maxResources) break;
        if (!safeName.test(entry.name) || sensitiveName.test(entry.name)) continue;
        const next = [...parts, entry.name];
        if (entry.isDirectory()) walk(next);
        if (entry.isFile() && resourceExtensions.has(path.extname(entry.name).toLowerCase())) resources.push(next.join("/"));
      }
    } catch { /* Optional resource directories may be absent. */ }
  };
  for (const prefix of resourceRoots) walk([prefix]);
  return {
    isCurrent, resources,
    readResource(input) {
      const parts = resourceParts(input);
      if (!isCurrent() || !resources.includes(input)) throw new Error("Skill resource unavailable");
      const resource = readSkillFile(root, [...base, ...parts], maxResourceBytes).body;
      if (!isCurrent()) throw new Error("Skill resource unavailable");
      return resource;
    }
  };
}
