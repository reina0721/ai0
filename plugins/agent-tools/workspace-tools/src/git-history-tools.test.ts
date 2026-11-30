import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createGitHistoryTools } from "./git-history.js";

it("reads historical blobs, filtered log and line provenance inside the workspace with shell disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernelbrand-history-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  try {
    git("init","-b","main");
    git("config", "user.name", "Example");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(root, "old name.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, ".env"), "excluded-secret\n");
    git("add", ".");
    git("commit", "-m", "Release marker");
    const tools = createGitHistoryTools(root, 65536);
    const call = (name: string, input: unknown) =>
      tools
        .find((t) => t.name === "workspace." + name)!
        .execute({ kind: "tool", id: "1", name: "workspace." + name, input }, new AbortController().signal);
    expect(await call("git_log", { path: "old name.ts", grep: "marker", author: "Example" })).toMatchObject({
      status: "verified",
      value: { commits: [{ author: "Example", subject: "Release marker" }] }
    });
    expect(await call("git_blame", { path: "old name.ts", startLine: 1, endLine: 1 })).toMatchObject({
      status: "verified",
      value: { lines: [{ author: "Example", line: 1, text: "export const answer = 42;" }] }
    });
    expect(await call("git_show", { revision: "HEAD:old name.ts" })).toMatchObject({
      status: "verified",
      value: { content: "export const answer = 42;\n" }
    });
    const shown = await call("git_show", { revision: "HEAD" });
    expect(shown).toMatchObject({
      status: "verified",
      value: { diff: expect.stringContaining("+export const answer") }
    });
    expect(JSON.stringify(shown)).not.toContain("excluded-secret");
    mkdirSync(join(root,"subtree"));
    git("checkout","-b","feature");
    writeFileSync(join(root,"subtree","merged.txt"),"branch edit\n");
    git("add","subtree"); git("commit","-m","add feature");
    git("checkout","main");
    writeFileSync(join(root,"sibling.txt"),"private sidebar\n");
    git("add","sibling.txt"); git("commit","-m","sibling-only message");
    git("merge","--no-ff","feature","-m","Merge feature");
    const nested = createGitHistoryTools(join(root,"subtree"),65536).find(t=>t.name==="workspace.git_show")!;
    const nestedShow=(revision:string)=>nested.execute({kind:"tool",id:"nested",name:nested.name,input:{revision}},new AbortController().signal);
    expect(await nestedShow("HEAD")).toMatchObject({status:"verified",value:{diff:expect.stringContaining("+branch edit")}});
    expect(await nestedShow("HEAD^1")).toMatchObject({status:"failed"});
    for (const revision of ["--help", "HEAD:.env", "HEAD:../outside"])
      expect((await call("git_show", { revision })).status).toBe("failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
