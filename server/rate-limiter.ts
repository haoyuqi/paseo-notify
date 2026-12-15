import { HttpError } from "./submit-server.ts";

// Keep fractional credit in milliseconds so refill boundaries are exact.
class Bucket {
  private credit: number;
  private updated: number;
  private readonly capacity: number;
  private readonly interval: number;

  constructor(burst: number, interval: number, now: number) {
    this.interval = interval;
    this.capacity = burst * interval;
    this.credit = this.capacity;
    this.updated = now;
  }

  remaining(now: number): number {
    this.credit = Math.min(this.capacity, this.credit + now - this.updated);
    this.updated = now;
    return Math.floor(this.credit / this.interval);
  }

  consume(): void {
    this.credit -= this.interval;
  }
}

export function createRateLimiter(clock = () => performance.now()) {
  const global = new Bucket(10, 6000, clock());
  const callers = new Map<string, Bucket>();

  function available(id: string) {
    const now = clock();
    let caller = callers.get(id);
    if (!caller) {
      caller = new Bucket(3, 12000, now);
      callers.set(id, caller);
    }
    return { caller, personal: caller.remaining(now), shared: global.remaining(now) };
  }

  function check(id: string) {
    const { caller, personal, shared } = available(id);
    if (!personal) throw new HttpError(429, "Caller limit reached", "caller_rate_limited");
    if (!shared) throw new HttpError(429, "Plugin limit reached", "global_rate_limited");
    return caller;
  }

  return {
    check,
    take(id: string) {
      const caller = check(id);
      caller.consume();
      global.consume();
    },
    remaining(id: string) {
      const { personal, shared } = available(id);
      return Math.min(personal, shared);
    },
  };
}
