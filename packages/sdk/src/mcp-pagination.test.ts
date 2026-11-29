import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { iterateMcpPages } from "./mcp-pagination.js";

it("uses a repeated cursor verbatim and only stops when the server omits it", async () => {
  const expected = [undefined, "", "", "encoded + 🔎"];
  const seen: Array<string | undefined> = [];
  const pages = [];
  for await (const page of iterateMcpPages(async cursor => {
    seen.push(cursor);
    return { value: seen.length, nextCursor: expected[seen.length] };
  }, new AbortController().signal)) {
    pages.push(page.value);
  }
  expect(seen).toEqual(expected);
  expect(pages).toEqual([1, 2, 3, 4]);
});

it("keeps a shared deadline and bounds lazy iteration", async () => {
  let rounds = 0;
  const load = async () => ({ value: ++rounds, nextCursor: "opaque" });
  for await (const { value } of iterateMcpPages(load, new AbortController().signal)) {
    expect(value).toBe(1);
    break;
  }
  expect(rounds).toBe(1);
  await expect((async () => {
    for await (const _page of iterateMcpPages(load, new AbortController().signal, 2)) { /* drain */ }
  })()).rejects.toThrow("exceeded 2 pages");
  expect(rounds).toBe(3);
  const deadline = AbortSignal.timeout(40);
  const first = iterateMcpPages(async (_cursor, signal) => {
    await setTimeout(1000, undefined, { signal });
    return {};
  }, deadline);
  await expect(first.next()).rejects.toMatchObject({ name: "AbortError" });
  expect(deadline.aborted).toBe(true);
});
