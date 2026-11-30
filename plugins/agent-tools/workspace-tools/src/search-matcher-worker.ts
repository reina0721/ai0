import { parentPort, workerData } from "node:worker_threads";

export interface SearchMatchLine {
  line: number;
  preview: string;
  context?: Array<{ line: number; preview: string }>;
}

export type SearchMatcherRequest =
  | { path: string }
  | { bytes: Uint8Array; limit: number };

const { filePattern, contentPattern, contextLines } = workerData as {
  filePattern?: RegExp;
  contentPattern?: RegExp;
  contextLines: number;
};

parentPort!.on("message", (request: SearchMatcherRequest) => {
  if ("path" in request) {
    parentPort!.postMessage(filePattern?.test(request.path) ?? true);
    return;
  }
  const lines = Buffer.from(request.bytes).toString("utf8").split(/\r?\n/u);
  const matches: SearchMatchLine[] = [];
  for (let index = 0; index < lines.length && matches.length < request.limit; index++) {
    const text = lines[index]!;
    if (!contentPattern?.test(text)) continue;
    const first = Math.max(0, index - contextLines);
    const context = contextLines ? lines.slice(first, index + contextLines + 1).map((value, offset) => ({
      line: first + offset + 1, preview: value.slice(0, 200)
    })) : undefined;
    matches.push({ line: index + 1, preview: text.slice(0, 200), ...(context ? { context } : {}) });
  }
  parentPort!.postMessage(matches);
});
