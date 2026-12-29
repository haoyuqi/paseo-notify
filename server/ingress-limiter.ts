import { normalizeRemoteAddress } from "./listen-address.ts";

export interface IngressLimiterOptions {
  readonly maxGlobalConnections?: number;
  readonly maxConnectionsPerIp?: number;
  readonly maxAuthFailuresPerMinute?: number;
  readonly authFailureWindowMs?: number;
  readonly authFailureEntryTtlMs?: number;
  readonly maxTrackedIps?: number;
  readonly maxConcurrentBodyReads?: number;
  readonly maxConcurrentBodyReadsPerCaller?: number;
  readonly clock?: () => number;
}

interface AuthFailureEntry {
  timestamps: number[];
  lastSeen: number;
}

export class IngressLimiter {
  private readonly maxGlobalConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly maxAuthFailuresPerMinute: number;
  private readonly authFailureWindowMs: number;
  private readonly authFailureEntryTtlMs: number;
  private readonly maxTrackedIps: number;
  private readonly maxConcurrentBodyReads: number;
  private readonly maxConcurrentBodyReadsPerCaller: number;
  private readonly clock: () => number;

  private activeGlobalConnections = 0;
  private readonly connectionsByIp = new Map<string, number>();
  private readonly authFailuresByIp = new Map<string, AuthFailureEntry>();
  private activeGlobalBodyReads = 0;
  private readonly bodyReadsByCaller = new Map<string, number>();

  constructor(options: IngressLimiterOptions = {}) {
    this.maxGlobalConnections = options.maxGlobalConnections ?? 64;
    this.maxConnectionsPerIp = options.maxConnectionsPerIp ?? 16;
    this.maxAuthFailuresPerMinute = options.maxAuthFailuresPerMinute ?? 20;
    this.authFailureWindowMs = options.authFailureWindowMs ?? 60_000;
    this.authFailureEntryTtlMs = options.authFailureEntryTtlMs ?? 5 * 60_000;
    this.maxTrackedIps = options.maxTrackedIps ?? 1_024;
    this.maxConcurrentBodyReads = options.maxConcurrentBodyReads ?? 8;
    this.maxConcurrentBodyReadsPerCaller = options.maxConcurrentBodyReadsPerCaller ?? 2;
    this.clock = options.clock ?? (() => performance.now());
  }

  /** Try to admit a new TCP connection. Returns a release callback, or undefined if over limit. */
  admitConnection(rawRemoteAddress: string | undefined): (() => void) | undefined {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const currentIpCount = this.connectionsByIp.get(ip) ?? 0;
    if (this.activeGlobalConnections >= this.maxGlobalConnections || currentIpCount >= this.maxConnectionsPerIp) {
      return undefined;
    }
    this.activeGlobalConnections += 1;
    this.connectionsByIp.set(ip, currentIpCount + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeGlobalConnections = Math.max(0, this.activeGlobalConnections - 1);
      const count = this.connectionsByIp.get(ip) ?? 0;
      if (count <= 1) this.connectionsByIp.delete(ip);
      else this.connectionsByIp.set(ip, count - 1);
    };
  }

  /** Check whether this remote IP is currently throttled due to repeated auth failures. */
  isAuthThrottled(rawRemoteAddress: string | undefined): { throttled: boolean; retryAfterSeconds?: number } {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const now = this.clock();
    this.pruneExpiredFailures(now);
    const entry = this.authFailuresByIp.get(ip);
    if (!entry) return { throttled: false };
    this.pruneTimestamps(entry, now);
    if (entry.timestamps.length >= this.maxAuthFailuresPerMinute) {
      const oldest = entry.timestamps[0]!;
      const retryAfterMs = Math.max(1_000, this.authFailureWindowMs - (now - oldest));
      return { throttled: true, retryAfterSeconds: Math.ceil(retryAfterMs / 1_000) };
    }
    return { throttled: false };
  }

  /** Record an authentication failure for this remote IP. */
  recordAuthFailure(rawRemoteAddress: string | undefined): void {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const now = this.clock();
    this.pruneExpiredFailures(now);

    let entry = this.authFailuresByIp.get(ip);
    if (entry) {
      // Refresh LRU position
      this.authFailuresByIp.delete(ip);
      this.pruneTimestamps(entry, now);
      entry.timestamps.push(now);
      entry.lastSeen = now;
      this.authFailuresByIp.set(ip, entry);
      return;
    }

    if (this.authFailuresByIp.size >= this.maxTrackedIps) {
      const oldestKey = this.authFailuresByIp.keys().next().value;
      if (oldestKey !== undefined) this.authFailuresByIp.delete(oldestKey);
    }
    entry = { timestamps: [now], lastSeen: now };
    this.authFailuresByIp.set(ip, entry);
  }

  /** Try to acquire a concurrent body-read slot for an authenticated caller. */
  admitBodyRead(callerId: string): (() => void) | undefined {
    const currentCallerReads = this.bodyReadsByCaller.get(callerId) ?? 0;
    if (
      this.activeGlobalBodyReads >= this.maxConcurrentBodyReads ||
      currentCallerReads >= this.maxConcurrentBodyReadsPerCaller
    ) {
      return undefined;
    }
    this.activeGlobalBodyReads += 1;
    this.bodyReadsByCaller.set(callerId, currentCallerReads + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeGlobalBodyReads = Math.max(0, this.activeGlobalBodyReads - 1);
      const count = this.bodyReadsByCaller.get(callerId) ?? 0;
      if (count <= 1) this.bodyReadsByCaller.delete(callerId);
      else this.bodyReadsByCaller.set(callerId, count - 1);
    };
  }

  private pruneTimestamps(entry: AuthFailureEntry, now: number): void {
    const cutoff = now - this.authFailureWindowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0]! <= cutoff) {
      entry.timestamps.shift();
    }
  }

  private pruneExpiredFailures(now: number): void {
    const expiryCutoff = now - this.authFailureEntryTtlMs;
    for (const [ip, entry] of this.authFailuresByIp) {
      if (entry.lastSeen <= expiryCutoff) {
        this.authFailuresByIp.delete(ip);
      } else {
        break;
      }
    }
  }
}
