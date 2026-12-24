export interface InboxSnapshotLike {
  readonly epoch: string;
  readonly revision: number;
  readonly unreadCount: number;
  readonly hasCriticalUnread: boolean;
}

/**
 * Reconcile an incoming Inbox snapshot against the currently held one.
 * - Different `epoch` (daemon restarted): accept the new baseline.
 * - Same `epoch`: accept only when `revision >= current.revision`.
 */
export function reconcileInboxSnapshot<T extends InboxSnapshotLike>(
  current: T | null,
  incoming: T,
): { snapshot: T; changed: boolean; epochChanged: boolean } {
  if (!current) {
    return { snapshot: incoming, changed: true, epochChanged: true };
  }
  if (current.epoch !== incoming.epoch) {
    return { snapshot: incoming, changed: true, epochChanged: true };
  }
  if (incoming.revision < current.revision) {
    return { snapshot: current, changed: false, epochChanged: false };
  }
  const changed =
    incoming.revision > current.revision ||
    incoming.unreadCount !== current.unreadCount ||
    incoming.hasCriticalUnread !== current.hasCriticalUnread;
  return { snapshot: incoming, changed, epochChanged: false };
}

/** Append a paginated slice while deduplicating by event `id`. */
export function mergeInboxPages<T extends { readonly id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Merge session-retained read items back into the current Unread list in
 * `inboxAt` descending (then `id` descending) order.
 * - If an item is absent from `serverItems`, keep the retained read copy in-place.
 * - If present in both, prefer the retained read copy when its `inboxVersion` is
 *   at least as new as the server item (instant read feedback before live refresh),
 *   while letting a newer server `inboxVersion` (e.g. re-marked unread) win.
 */
export function mergeRetainedReadItems<
  T extends { readonly id: string; readonly inboxAt: string; readonly inboxVersion: number },
>(serverItems: readonly T[], retainedItems: ReadonlyMap<string, T>): T[] {
  if (retainedItems.size === 0) return [...serverItems];
  const merged = serverItems.map((item) => {
    const retained = retainedItems.get(item.id);
    return retained && retained.inboxVersion >= item.inboxVersion ? retained : item;
  });
  const seen = new Set(serverItems.map((item) => item.id));
  let added = false;
  for (const [id, item] of retainedItems) {
    if (!seen.has(id)) {
      merged.push(item);
      added = true;
    }
  }
  if (!added) return merged;
  return merged.sort((a, b) => {
    if (a.inboxAt !== b.inboxAt) return a.inboxAt < b.inboxAt ? 1 : -1;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return 0;
  });
}

export type DayBucket = "today" | "yesterday" | "earlier";

export function dayBucketKey(isoTimestamp: string, nowMs = Date.now()): DayBucket {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return "earlier";
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (ts >= startOfToday) return "today";
  if (ts >= yesterday) return "yesterday";
  return "earlier";
}

export type RelativeTimeParts =
  | { readonly kind: "justNow" }
  | { readonly kind: "minutes"; readonly count: number }
  | { readonly kind: "hours"; readonly count: number }
  | { readonly kind: "days"; readonly count: number };

export function relativeTimeParts(isoTimestamp: string, nowMs = Date.now()): RelativeTimeParts {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return { kind: "justNow" };
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return { kind: "justNow" };
  const minutes = Math.floor(diffSec / 60);
  if (minutes < 60) return { kind: "minutes", count: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { kind: "hours", count: hours };
  return { kind: "days", count: Math.floor(hours / 24) };
}
