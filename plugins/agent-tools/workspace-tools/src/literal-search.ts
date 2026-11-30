import { spawn } from "node:child_process";
import { sanitizeEnvironment } from "./child-process.js";
import type { SearchMatchLine } from "./search-matcher-worker.js";

export interface LiteralFile { path: string; bytes: Buffer }

/** Search a batch of already authorized file snapshots. rg never reopens a source path. */
export async function literalMatches(files: LiteralFile[], query: string, limit: number, contextLines: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const lines = files.map(file => file.bytes.toString("utf8").split(/\r?\n/u));
  const child = spawn("rg", ["--no-config", "--color=never", "--no-heading", "--no-filename", "--no-unicode", "--encoding=none",
    "--max-columns=1", "--line-number", "--fixed-strings", "--max-count", String(limit), "-e", query, "-"], {
    stdio: ["pipe","pipe","ignore"], env: sanitizeEnvironment(process.env), windowsHide: true
  });
  const exited = new Promise<number | null>((done, fail) => { child.once("error", fail); child.once("close", done); });
  const stop = () => { child.kill(); };
  signal.addEventListener("abort", stop, {once:true});
  // A limited search can exit before consuming all input.
  child.stdin.on("error", () => {});
  try {
    const data = lines.map(group => group.join("\n")).join("\n") + "\n";
    child.stdin.end(data);
    const output: Buffer[] = [];
    const [,code] = await Promise.all([(async () => { for await (const chunk of child.stdout) output.push(Buffer.from(chunk)); })(),exited]);
    signal.throwIfAborted();
    if (code !== 0 && code !== 1) throw new Error("ripgrep literal search failed");
    const found: ({path:string} & SearchMatchLine)[] = [];
    let first = 1;
    let file = 0;
    for (const match of Buffer.concat(output).toString("utf8").matchAll(/^(\d+):/gmu)) {
      const n = Number(match[1]);
      while (file < files.length && n >= first + lines[file]!.length) first += lines[file++]!.length;
      if (file === files.length) throw new Error("Invalid literal search offset");
      const index = n - first;
      const group = lines[file]!;
      const start = Math.max(0,index - contextLines);
      found.push({path:files[file]!.path,line:index + 1,preview:group[index]!.slice(0,200),
        ...(contextLines ? {context:group.slice(start,index + contextLines + 1).map((text,i)=>({line:start + i + 1,preview:text.slice(0,200)}))} : {})});
    }
    return found;
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    await exited.catch(() => {});
  }
}

