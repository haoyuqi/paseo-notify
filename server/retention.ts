import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { EventStore } from "./event-store.ts";

export const ONE_SHOT_FAILED_RETENTION_MS = 5 * 60_000;

export function sweepRetention(
  store: {
    purgeExpired(before: string, excludeEventIds?: ReadonlySet<string>): number | void;
    attachmentHashes(): Set<string>;
    purgeFailedOneShot?: EventStore["purgeFailedOneShot"];
  },
  attachmentDirectory: string,
  days: number,
  now = new Date(),
  inFlightEventIds?: ReadonlySet<string>,
  onVisibleDeleted?: (deletedCount: number) => void,
): number {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new RangeError("Invalid retention period");
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const deletedVisible = store.purgeExpired(cutoff.toISOString(), inFlightEventIds) ?? 0;
  if (deletedVisible > 0) {
    onVisibleDeleted?.(deletedVisible);
  }
  const oneShotCutoff = new Date(now.getTime() - ONE_SHOT_FAILED_RETENTION_MS);
  store.purgeFailedOneShot?.(oneShotCutoff.toISOString(), inFlightEventIds);
  const referenced = store.attachmentHashes();

  for (const entry of readdirSync(attachmentDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-f0-9]{64}(?:\.tmp)?$/.test(entry.name) || referenced.has(entry.name)) continue;
    unlinkSync(join(attachmentDirectory, entry.name));
  }
  return deletedVisible;
}
