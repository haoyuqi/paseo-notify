import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { parseStrictJson, StrictJsonError } from "./strict-json.ts";

export const CURRENT_SCHEMA_VERSION = 1;

export const SEVERITY_VALUES = ["info", "warning", "error", "critical"] as const;
export type Severity = (typeof SEVERITY_VALUES)[number];

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  info: 0,
  warning: 1,
  error: 2,
  critical: 3,
};

export const callerIdPattern = /^[a-zA-Z0-9._-]{1,128}$/;
export const keyIdPattern = /^[A-Za-z0-9_-]{4,32}$/;
export const tokenPattern = /^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$/;
export const tokenHashPattern = /^sha256:[0-9a-f]{64}$/;
export const conversationOptionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const conversationProvider = z.string().max(256).regex(/^[^/\s]+\/[^\s]+$/);
const conversationDirectory = z.string().refine(isAbsolute);
const sourceString = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u);
const isoDatetimeWithOffset = z.iso.datetime({ offset: true });

const keySchema = z.strictObject({
  id: z.string().regex(keyIdPattern),
  tokenHash: z.string().regex(tokenHashPattern),
  expiresAt: isoDatetimeWithOffset.optional(),
  revokedAt: isoDatetimeWithOffset.optional(),
});

const callerConversationPolicySchema = z.strictObject({
  enabled: z.boolean(),
  allowedProjects: z.array(conversationOptionId).min(1).optional(),
  allowedModels: z.array(conversationProvider).min(1).optional(),
  allowedModeIds: z.array(conversationOptionId).min(1).optional(),
});

const callerPolicySchema = z.strictObject({
  allowedSources: z.array(sourceString).min(1).optional(),
  allowAttachments: z.boolean().optional(),
  maxSeverity: z.enum(SEVERITY_VALUES).optional(),
  requireSensitive: z.boolean().optional(),
  conversation: callerConversationPolicySchema.optional(),
});

const callerSchema = z.strictObject({
  enabled: z.boolean().optional(),
  keys: z.array(keySchema).max(5),
  policy: callerPolicySchema.optional(),
});

const callerIdSchema = z.string().regex(callerIdPattern).refine((id) => !tokenPattern.test(id));

const configSchema = z.strictObject({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  callers: z.record(callerIdSchema, callerSchema),
  socketPath: z.string().refine(isAbsolute).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
  conversation: z.strictObject({
    cwd: conversationDirectory,
    provider: conversationProvider,
    modeId: conversationOptionId.optional(),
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

export type KeyConfig = z.output<typeof keySchema>;
export type CallerConversationPolicy = z.output<typeof callerConversationPolicySchema>;
export type CallerPolicy = z.output<typeof callerPolicySchema>;
export type CallerConfig = z.output<typeof callerSchema>;
export type NotifyConfig = z.output<typeof configSchema>;

export type ConfigErrorCode =
  | "CONFIG_NOT_FOUND"
  | "CONFIG_INSECURE_PERMISSIONS"
  | "CONFIG_INVALID_JSON"
  | "CONFIG_DUPLICATE_FIELD"
  | "CONFIG_INVALID_VERSION"
  | "CONFIG_UNKNOWN_FIELD"
  | "CONFIG_INVALID_TOKEN_HASH"
  | "CONFIG_DUPLICATE_KEY_ID"
  | "CONFIG_DUPLICATE_TOKEN_HASH"
  | "CONFIG_INVALID_POLICY"
  | "CONFIG_UNKNOWN_PROJECT"
  | "CONFIG_UNKNOWN_MODEL"
  | "CONFIG_INVALID_FIELD";

export interface ConfigIssue {
  readonly code: ConfigErrorCode;
  readonly path?: string;
}

const MAX_REPORTED_ISSUES = 10;

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    const reported = issues.slice(0, MAX_REPORTED_ISSUES);
    const summary = reported
      .map((issue) => (issue.path ? `${issue.code} (${issue.path})` : issue.code))
      .join("; ");
    super(`Paseo Notify configuration error: ${summary}`);
    this.name = "ConfigError";
    this.issues = reported;
  }
}

const SAFE_TOP_KEYS = new Set([
  "schemaVersion",
  "callers",
  "socketPath",
  "retentionDays",
  "conversation",
  "conversationOverrides",
]);

const SAFE_NESTED_KEYS = new Set([
  "enabled",
  "keys",
  "id",
  "tokenHash",
  "expiresAt",
  "revokedAt",
  "policy",
  "allowedSources",
  "allowAttachments",
  "maxSeverity",
  "requireSensitive",
  "conversation",
  "allowedProjects",
  "allowedModels",
  "allowedModeIds",
  "cwd",
  "provider",
  "modeId",
  "thinkingOptionId",
  "projects",
  "models",
  "modeIds",
  "thinkingOptionIds",
]);

function sanitizePath(segments: readonly PropertyKey[]): string | undefined {
  if (segments.length === 0) return undefined;
  const parts: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (typeof segment === "number") {
      if (parts.length > 0) parts[parts.length - 1] = `${parts[parts.length - 1]}[${segment}]`;
      else parts.push(`[${segment}]`);
      continue;
    }
    const key = String(segment);
    if (i === 0 && SAFE_TOP_KEYS.has(key)) {
      parts.push(key);
    } else if (i === 1 && segments[0] === "callers") {
      // Never echo dynamic caller keys in error paths in case a credential was pasted as a key.
      parts.push("<caller>");
    } else if (SAFE_NESTED_KEYS.has(key)) {
      parts.push(key);
    } else {
      parts.push("<invalid-key>");
    }
  }
  return parts.join(".");
}

function classifyZodIssue(issue: z.core.$ZodIssue): ConfigIssue {
  const path = sanitizePath(issue.path);
  if (issue.code === "unrecognized_keys") {
    return { code: "CONFIG_UNKNOWN_FIELD", path };
  }
  if (issue.path.length === 1 && issue.path[0] === "schemaVersion") {
    return { code: "CONFIG_INVALID_VERSION", path: "schemaVersion" };
  }
  if (issue.path[issue.path.length - 1] === "tokenHash") {
    return { code: "CONFIG_INVALID_TOKEN_HASH", path };
  }
  if (issue.path.includes("policy")) {
    return { code: "CONFIG_INVALID_POLICY", path };
  }
  return { code: "CONFIG_INVALID_FIELD", path };
}

function hasDuplicates(items: readonly string[]): number {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (seen.has(item)) return i;
    seen.add(item);
  }
  return -1;
}

function validateSemantics(config: NotifyConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const seenKeyIds = new Set<string>();
  const seenHashes = new Set<string>();

  const globalDefaultCwd = config.conversation?.cwd;
  const globalDefaultProvider = config.conversation?.provider;
  const globalDefaultModeId = config.conversation?.modeId;
  const globalProjects = config.conversationOverrides?.projects ?? {};
  const globalModels = config.conversationOverrides?.models ?? {};

  const callerEntries = Object.entries(config.callers);
  for (let callerIndex = 0; callerIndex < callerEntries.length; callerIndex++) {
    const [, caller] = callerEntries[callerIndex]!;
    const callerPath = `callers[${callerIndex}]`;
    for (let i = 0; i < caller.keys.length; i++) {
      const key = caller.keys[i]!;
      if (seenKeyIds.has(key.id)) {
        issues.push({ code: "CONFIG_DUPLICATE_KEY_ID", path: `${callerPath}.keys[${i}].id` });
      } else {
        seenKeyIds.add(key.id);
      }
      if (seenHashes.has(key.tokenHash)) {
        issues.push({ code: "CONFIG_DUPLICATE_TOKEN_HASH", path: `${callerPath}.keys[${i}].tokenHash` });
      } else {
        seenHashes.add(key.tokenHash);
      }
    }

    const policy = caller.policy;
    if (!policy) continue;

    if (policy.allowedSources) {
      const dupIndex = hasDuplicates(policy.allowedSources);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.allowedSources[${dupIndex}]` });
      }
    }

    const conv = policy.conversation;
    if (!conv) continue;

    if (!conv.enabled) {
      if (conv.allowedProjects !== undefined) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedProjects` });
      }
      if (conv.allowedModels !== undefined) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedModels` });
      }
      if (conv.allowedModeIds !== undefined) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedModeIds` });
      }
      continue;
    }

    // conv.enabled === true
    if (conv.allowedProjects) {
      const dupIndex = hasDuplicates(conv.allowedProjects);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedProjects[${dupIndex}]` });
      }
      for (let i = 0; i < conv.allowedProjects.length; i++) {
        const project = conv.allowedProjects[i]!;
        if (!Object.hasOwn(globalProjects, project)) {
          issues.push({ code: "CONFIG_UNKNOWN_PROJECT", path: `${callerPath}.policy.conversation.allowedProjects[${i}]` });
        }
      }
    } else if (!globalDefaultCwd) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation` });
    }

    const effectiveModels: string[] = [];
    if (conv.allowedModels) {
      const dupIndex = hasDuplicates(conv.allowedModels);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedModels[${dupIndex}]` });
      }
      for (let i = 0; i < conv.allowedModels.length; i++) {
        const model = conv.allowedModels[i]!;
        const isAllowedGlobally = model === globalDefaultProvider || Object.hasOwn(globalModels, model);
        if (!isAllowedGlobally) {
          issues.push({ code: "CONFIG_UNKNOWN_MODEL", path: `${callerPath}.policy.conversation.allowedModels[${i}]` });
        } else {
          effectiveModels.push(model);
        }
      }
    } else if (globalDefaultProvider) {
      effectiveModels.push(globalDefaultProvider);
    } else {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation` });
    }

    if (conv.allowedModeIds) {
      const dupIndex = hasDuplicates(conv.allowedModeIds);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedModeIds[${dupIndex}]` });
      }
      for (let i = 0; i < conv.allowedModeIds.length; i++) {
        const modeId = conv.allowedModeIds[i]!;
        const compatible = effectiveModels.some((model) => {
          const matchesDefault = model === globalDefaultProvider && globalDefaultModeId === modeId;
          const override = Object.hasOwn(globalModels, model) ? globalModels[model] : undefined;
          return matchesDefault || Boolean(override?.modeIds?.includes(modeId));
        });
        if (!compatible) {
          issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowedModeIds[${i}]` });
        }
      }
    }
  }

  return issues;
}

export function parseNotifyConfig(raw: unknown): NotifyConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError([{ code: "CONFIG_INVALID_FIELD" }]);
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new ConfigError([{ code: "CONFIG_INVALID_VERSION", path: "schemaVersion" }]);
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map(classifyZodIssue));
  }

  const semanticIssues = validateSemantics(parsed.data);
  if (semanticIssues.length > 0) {
    throw new ConfigError(semanticIssues);
  }

  return parsed.data;
}

export function requirePrivateDirectory(directory: string): void {
  let stat;
  try {
    stat = lstatSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "CONFIG_NOT_FOUND"
      : "CONFIG_INSECURE_PERMISSIONS";
    throw new ConfigError([{ code, path: "state-directory" }]);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: "state-directory" }]);
  }
}

export function loadConfig(directory: string): NotifyConfig {
  requirePrivateDirectory(directory);
  const path = join(directory, "config.json");
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "CONFIG_NOT_FOUND"
      : "CONFIG_INSECURE_PERMISSIONS";
    throw new ConfigError([{ code, path: "config.json" }]);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: "config.json" }]);
  }

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError([{ code: "CONFIG_NOT_FOUND", path: "config.json" }]);
  }

  let parsedJson: unknown;
  try {
    parsedJson = parseStrictJson(content);
  } catch (error) {
    if (error instanceof StrictJsonError && error.kind === "duplicate_key") {
      throw new ConfigError([{ code: "CONFIG_DUPLICATE_FIELD", path: "config.json" }]);
    }
    if (error instanceof StrictJsonError && error.kind === "forbidden_key") {
      throw new ConfigError([{ code: "CONFIG_UNKNOWN_FIELD", path: "config.json" }]);
    }
    throw new ConfigError([{ code: "CONFIG_INVALID_JSON", path: "config.json" }]);
  }

  return parseNotifyConfig(parsedJson);
}
