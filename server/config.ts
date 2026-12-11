import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

export const conversationOptionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const conversationProvider = z.string().max(256).regex(/^[^/\s]+\/[^\s]+$/);
const conversationDirectory = z.string().refine(isAbsolute);

const configSchema = z.strictObject({
  tokens: z.record(z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/), z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)),
  socketPath: z.string().refine(isAbsolute).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  conversation: z.strictObject({
    cwd: conversationDirectory,
    provider: conversationProvider,
    modeId: z.string().min(1).optional(),
    thinkingOptionId: conversationOptionId.optional(),
  }).optional(),
  conversationOverrides: z.strictObject({
    projects: z.record(conversationOptionId, conversationDirectory).optional(),
    models: z.record(conversationProvider, z.strictObject({
      modeIds: z.array(conversationOptionId).optional(),
      thinkingOptionIds: z.array(conversationOptionId).optional(),
    })).optional(),
  }).optional(),
});

export type NotifyConfig = z.output<typeof configSchema>;

export function requirePrivateDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new Error("Paseo Notify requires an owner-only state directory");
  }
}

export function loadConfig(directory: string): NotifyConfig {
  try {
    requirePrivateDirectory(directory);
    const path = join(directory, "config.json");
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new Error("Invalid configuration permissions");
    }
    const config = configSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (config.success) {
      const tokens = Object.values(config.data.tokens);
      if (new Set(tokens).size === tokens.length) return config.data;
    }
  } catch {
    // Surface a generic error because the configuration can contain credentials.
  }
  throw new Error("Paseo Notify requires a private and valid config.json");
}
