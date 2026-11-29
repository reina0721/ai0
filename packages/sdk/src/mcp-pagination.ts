/**
 * Enumerate the pages of an MCP list operation without interpreting its cursors.
 * The caller owns the connection and passes its operation-wide cancellation signal.
 */
export async function* iterateMcpPages<Page extends { readonly nextCursor?: string }>(
  loadPage: (cursor: string | undefined, signal: AbortSignal) => Promise<Page>,
  signal: AbortSignal,
  maxPages = 64
): AsyncGenerator<Page> {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new RangeError("Invalid MCP page limit");
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    signal.throwIfAborted();
    const page = await loadPage(cursor, signal);
    signal.throwIfAborted();
    yield page;
    if (page.nextCursor === undefined) return;
    cursor = page.nextCursor;
  }
  throw new Error(`MCP discovery exceeded ${maxPages} pages`);
}
