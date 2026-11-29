import { expect, it } from "vitest";
import { extractStructuredJson } from "./upstream-model-contracts.js";

it("strips <think> reasoning blocks when extracting structured JSON", () => {
  const raw = `<think id="1">internal chain of thought</think>\n\`\`\`json\n{"ok":true,"count":2}\n\`\`\``;
  expect(extractStructuredJson(raw)).toEqual({ ok: true, count: 2 });
});
