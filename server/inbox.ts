import { randomUUID } from "node:crypto";
import type { InboxCounts } from "./event-store.ts";

export interface InboxSnapshot extends InboxCounts {
  readonly epoch: string;
  readonly revision: number;
}

export interface InboxSubscriptionTarget {
  readonly signal: AbortSignal;
  readonly push: (snapshot: InboxSnapshot) => Promise<void>;
}

interface Subscriber {
  readonly signal: AbortSignal;
  readonly push: (snapshot: InboxSnapshot) => Promise<void>;
  readonly finish: () => void;
  sending: boolean;
  pending: InboxSnapshot | null;
  closed: boolean;
}

/**
 * Coordinates runtime Inbox revision state and non-blocking, coalesced live
 * snapshot delivery to mounted Paseo plugin subscribers.
 */
export class InboxCoordinator {
  readonly epoch = randomUUID();
  private revision = 0;
  private closed = false;
  private cachedSnapshot: InboxSnapshot | null = null;
  private readonly subscribers = new Set<Subscriber>();
  private readonly readCounts: () => InboxCounts;

  constructor(readCounts: () => InboxCounts) {
    this.readCounts = readCounts;
  }

  snapshot(): InboxSnapshot {
    if (this.cachedSnapshot && this.cachedSnapshot.revision === this.revision) {
      return this.cachedSnapshot;
    }
    const counts = this.readCounts();
    const next: InboxSnapshot = {
      epoch: this.epoch,
      revision: this.revision,
      unreadCount: counts.unreadCount,
      hasCriticalUnread: counts.hasCriticalUnread,
    };
    this.cachedSnapshot = next;
    return next;
  }

  markChanged(): void {
    this.revision += 1;
    this.cachedSnapshot = null;
    if (this.subscribers.size === 0) return;
    const next = this.snapshot();
    for (const subscriber of this.subscribers) {
      this.enqueue(subscriber, next);
    }
  }

  notifyChanged(): InboxSnapshot {
    this.revision += 1;
    this.cachedSnapshot = null;
    const next = this.snapshot();
    for (const subscriber of this.subscribers) {
      this.enqueue(subscriber, next);
    }
    return next;
  }

  serveSubscription({ signal, push }: InboxSubscriptionTarget): Promise<void> {
    if (this.closed || signal.aborted) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        subscriber.closed = true;
        subscriber.pending = null;
        this.subscribers.delete(subscriber);
        signal.removeEventListener("abort", finish);
        resolve();
      };

      const subscriber: Subscriber = {
        signal,
        push,
        finish,
        sending: false,
        pending: null,
        closed: false,
      };

      // Register listener before capturing initial snapshot so concurrent updates are never missed.
      this.subscribers.add(subscriber);
      signal.addEventListener("abort", finish, { once: true });
      this.enqueue(subscriber, this.snapshot());
    });
  }

  close(): void {
    this.closed = true;
    for (const subscriber of [...this.subscribers]) {
      subscriber.finish();
    }
  }

  private enqueue(subscriber: Subscriber, snapshot: InboxSnapshot): void {
    if (subscriber.closed || subscriber.signal.aborted) return;
    subscriber.pending = snapshot;
    if (subscriber.sending) return;
    void this.drain(subscriber);
  }

  private async drain(subscriber: Subscriber): Promise<void> {
    subscriber.sending = true;
    try {
      while (!subscriber.closed && !subscriber.signal.aborted && subscriber.pending) {
        const next = subscriber.pending;
        subscriber.pending = null;
        try {
          await subscriber.push(next);
        } catch {
          subscriber.finish();
          return;
        }
      }
    } finally {
      subscriber.sending = false;
    }
  }
}
