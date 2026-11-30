import { assertSafeSkillFrontmatter, SkillMarkdownFrontmatterSchema, type SkillMarkdownFrontmatter } from "@kernelbrand/protocol";
import { parse as parseYaml } from "yaml";

export interface ParsedSkillMarkdown<T = SkillMarkdownFrontmatter> {
  frontmatter: T;
  body: string;
  raw_frontmatter: string;
}

export function parseSkillMarkdownDocument(source: string): ParsedSkillMarkdown {
  const normalized = source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/u.exec(normalized);
  if (!match) throw new SyntaxError("Skill Markdown must begin with a closed YAML frontmatter block");
  const raw = match[1]!;
  const frontmatter: unknown = parseYaml(raw, { maxAliasCount: 0, merge: false, uniqueKeys: true });
  assertSafeSkillFrontmatter(frontmatter);
  return { frontmatter: SkillMarkdownFrontmatterSchema.parse(frontmatter), body: match[2]!, raw_frontmatter: raw };
}

export type { ParsedSkillMarkdown as SkillMarkdownDocument };
