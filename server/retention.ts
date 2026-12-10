import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { EventStore } from "./event-store.ts";

export function sweepRetention(
  store: Pick<EventStore, "purgeExpired" | "attachmentHashes">,
  attachmentDirectory: string,
  days: number,
  now = new Date(),
): void {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new RangeError("Invalid retention period");
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  store.purgeExpired(cutoff.toISOString());
  const referenced = store.attachmentHashes();

  for (const entry of readdirSync(attachmentDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}(?:\.tmp)?$/.test(entry.name) || referenced.has(entry.name)) continue;
    unlinkSync(join(attachmentDirectory, entry.name));
  }
}
