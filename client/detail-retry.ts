export async function loadNotificationDetail<T>(
  read: () => Promise<T>,
  isActive: () => boolean,
  delays = [250, 750, 1500],
): Promise<T | undefined> {
  for (const delay of delays) {
    if (!isActive()) return undefined;
    try {
      return await read();
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
  return isActive() ? read() : undefined;
}
