import type { RpcOutput } from "@getpaseo/plugin";
import type { eventListRpc } from "../shared/rpc";

type Page = RpcOutput<typeof eventListRpc>;
type Cursor = NonNullable<Page["nextCursor"]>;

export function sameRevision(a: Page["summary"], b: Page["summary"]): boolean {
  return a.epoch === b.epoch && a.revision === b.revision;
}

// Rebuild the visible window atomically. New rows can push the previous tail
// beyond its old page, while reads and retention can remove it altogether.
export async function refreshInboxPages(
  previous: Page["items"],
  fetchPage: (limit: number, cursor?: Cursor) => Promise<Page>,
  isCurrent: () => boolean,
): Promise<Page | null> {
  const tail = previous.at(-1);
  const depth = Math.max(30, previous.length);
  const items: Page["items"] = [];
  let cursor: Cursor | undefined;
  let sources: Page["sources"];
  let summary: Page["summary"] | undefined;
  while (isCurrent()) {
    const limit = Math.min(100, depth > items.length ? depth - items.length : 30);
    const page = await fetchPage(limit, cursor);
    if (!isCurrent()) return null;
    if (summary && !sameRevision(summary, page.summary)) {
      throw new Error("Inbox changed during refresh");
    }
    sources ??= page.sources;
    summary = page.summary;
    for (const item of page.items) {
      items.push(item);
      if (items.length >= depth && (!tail || item.inboxAt < tail.inboxAt ||
        (item.inboxAt === tail.inboxAt && item.id <= tail.id))) {
        const hasMore = page.nextCursor || item !== page.items.at(-1);
        return { ...page, ...(sources && { sources }), items, nextCursor: hasMore ? { inboxAt: item.inboxAt, id: item.id } : null };
      }
    }
    if (!page.nextCursor) return { ...page, ...(sources && { sources }), items };
    cursor = page.nextCursor;
  }
  return null;
}
