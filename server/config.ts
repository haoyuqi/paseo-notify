import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { linkSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { attachmentConfigSchema, callerCategoriesSchema, legacyMimes, resolveAttachmentSubtypes } from "./attachment-policy.ts";
import { z } from "zod";
import {
  callerMappingSchema,
  compileCallerMapping,
  MappingCompileError,
  type CallerMappingConfig,
  type CompiledCallerMapping,
} from "./event-mapper.ts";
import { DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT, parsePrivateListenHost } from "./listen-address.ts";
import { parseStrictJson, StrictJsonError } from "./strict-json.ts";

export const CURRENT_SCHEMA_VERSION = 2;

export const SEVERITY_VALUES = ["info", "warning", "error", "critical"] as const;
export type Severity = (typeof SEVERITY_VALUES)[number];

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  info: 0,
  warning: 1,
  error: 2,
  critical: 3,
};

export const MAX_CONFIG_FILE_BYTES = 64 * 1024;
export const MAX_CALLERS = 128;
export const MAX_TAGS = 16;
export const MAX_TAG_LENGTH = 64;
export const MAX_PROMPT_LENGTH = 4_096;

export const callerIdPattern = /^[a-zA-Z0-9._-]{1,128}$/;
export const keyIdPattern = /^[A-Za-z0-9_-]{4,32}$/;
export const tokenPattern = /^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$/;
export const tokenHashPattern = /^sha256:[0-9a-f]{64}$/;
export const conversationOptionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const conversationProvider = z.string().max(256).regex(/^[^/\s]+\/[^\s]+$/);
export const tagString = z.string().trim().min(1).max(MAX_TAG_LENGTH).regex(/^[^\u0000-\u001f\u007f]+$/u);
export const promptString = z.string().trim().min(1).max(MAX_PROMPT_LENGTH).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]+$/u);

const RESERVED_CALLER_IDS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const conversationDirectory = z.string().refine(isAbsolute);
const sourceString = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/u);
const isoDatetimeWithOffset = z.iso.datetime({ offset: true });

const keySchema = z.strictObject({
  id: z.string().regex(keyIdPattern),
  legacy: z.literal(true).optional(),
  tokenHash: z.string().regex(tokenHashPattern),
  expiresAt: isoDatetimeWithOffset.optional(),
  revokedAt: isoDatetimeWithOffset.optional(),
});

const callerConversationPolicySchema = z.strictObject({
  enabled: z.boolean(),
  allowPrompt: z.boolean().optional(),
  allowedProjects: z.array(conversationOptionId).min(1).optional(),
  allowedModels: z.array(conversationProvider).min(1).optional(),
  allowedModeIds: z.array(conversationOptionId).min(1).optional(),
});

const callerPolicySchema = z.strictObject({
  allowedSources: z.array(sourceString).min(1).optional(),
  allowAttachments: z.boolean().optional(),
  allowedAttachmentCategories: callerCategoriesSchema.optional(),
  allowedAttachmentTypes: z.array(z.enum(legacyMimes)).min(1).optional(),
  maxSeverity: z.enum(SEVERITY_VALUES).optional(),
  requireSensitive: z.boolean().optional(),
  allowSilentCritical: z.boolean().optional(),
  conversation: callerConversationPolicySchema.optional(),
});

const callerDefaultsConversationSchema = z.strictObject({
  project: conversationOptionId.optional(),
  provider: conversationProvider.optional(),
  modeId: conversationOptionId.optional(),
  thinkingOptionId: conversationOptionId.optional(),
});

const callerDefaultsSchema = z.strictObject({
  source: sourceString.optional(),
  severity: z.enum(SEVERITY_VALUES).optional(),
  sensitive: z.boolean().optional(),
  silent: z.boolean().optional(),
  tags: z.array(tagString).max(MAX_TAGS).optional(),
  clickBehavior: z.enum(["details", "conversation"]).optional(),
  conversation: callerDefaultsConversationSchema.optional(),
  prompt: promptString.optional(),
});

const callerFileSchema = z.strictObject({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  enabled: z.boolean().optional(),
  keys: z.array(keySchema).max(5),
  policy: callerPolicySchema.optional(),
  defaults: callerDefaultsSchema.optional(),
  mapping: callerMappingSchema.optional(),
});

const listenSchema = z.strictObject({
  host: z.string().min(1).max(64).optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

const globalConfigSchema = z.strictObject({
  schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  attachments: attachmentConfigSchema.optional(),
  listen: listenSchema.optional(),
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
export type CallerDefaults = z.output<typeof callerDefaultsSchema>;
export type CallerFileConfig = z.output<typeof callerFileSchema>;

export interface CallerConfig extends CallerFileConfig {
  readonly compiledMapping?: CompiledCallerMapping;
}

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
  readonly family: 4 | 6;
}

export interface NotifyConfig {
  readonly schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  readonly attachments?: z.output<typeof attachmentConfigSchema>;
  readonly listen: ListenConfig;
  readonly retentionDays?: number;
  readonly conversation?: z.output<typeof globalConfigSchema>["conversation"];
  readonly conversationOverrides?: z.output<typeof globalConfigSchema>["conversationOverrides"];
  readonly callers: Record<string, CallerConfig>;
}

export type ConfigErrorCode =
  | "CONFIG_MIGRATION_FAILED"
  | "CONFIG_NOT_FOUND"
  | "CONFIG_INSECURE_PERMISSIONS"
  | "CONFIG_INVALID_JSON"
  | "CONFIG_DUPLICATE_FIELD"
  | "CONFIG_INVALID_VERSION"
  | "CONFIG_UNKNOWN_FIELD"
  | "CONFIG_INVALID_TOKEN_HASH"
  | "CONFIG_DUPLICATE_KEY_ID"
  | "CONFIG_DUPLICATE_TOKEN_HASH"
  | "CONFIG_DUPLICATE_CALLER_ID"
  | "CONFIG_INVALID_POLICY"
  | "CONFIG_INVALID_MAPPING"
  | "CONFIG_UNKNOWN_PROJECT"
  | "CONFIG_UNKNOWN_MODEL"
  | "CONFIG_PUBLIC_BIND_FORBIDDEN"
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
  "attachments",
  "listen",
  "retentionDays",
  "conversation",
  "conversationOverrides",
  "callers",
]);

const SAFE_NESTED_KEYS = new Set([
  "host",
  "port",
  "enabled",
  "keys",
  "id",
  "tokenHash",
  "expiresAt",
  "revokedAt",
  "policy",
  "allowedSources",
  "allowAttachments",
  "allowedAttachmentTypes",
  "allowedCategories",
  "allowedAttachmentCategories",
  "image",
  "pdf",
  "text",
  "maxSeverity",
  "requireSensitive",
  "allowSilentCritical",
  "conversation",
  "allowPrompt",
  "allowedProjects",
  "allowedModels",
  "allowedModeIds",
  "defaults",
  "source",
  "severity",
  "sensitive",
  "silent",
  "tags",
  "clickBehavior",
  "prompt",
  "mapping",
  "title",
  "body",
  "eventKey",
  "occurredAt",
  "path",
  "template",
  "truncate",
  "valueMap",
  "default",
  "format",
  "cwd",
  "provider",
  "modeId",
  "thinkingOptionId",
  "project",
  "projects",
  "models",
  "modeIds",
  "thinkingOptionIds",
]);

function sanitizePath(segments: readonly PropertyKey[], prefix?: string): string | undefined {
  const parts: string[] = prefix ? [prefix] : [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    if (typeof segment === "number") {
      if (parts.length > 0) parts[parts.length - 1] = `${parts[parts.length - 1]}[${segment}]`;
      else parts.push(`[${segment}]`);
      continue;
    }
    const key = String(segment);
    if (!prefix && i === 0 && SAFE_TOP_KEYS.has(key)) {
      parts.push(key);
    } else if (SAFE_NESTED_KEYS.has(key)) {
      parts.push(key);
    } else {
      parts.push("<invalid-key>");
    }
  }
  return parts.length > 0 ? parts.join(".") : undefined;
}

function classifyZodIssue(issue: z.core.$ZodIssue, prefix?: string): ConfigIssue {
  const path = sanitizePath(issue.path, prefix);
  if (issue.code === "unrecognized_keys") {
    return { code: "CONFIG_UNKNOWN_FIELD", path };
  }
  if (issue.path.length === 1 && issue.path[0] === "schemaVersion") {
    return { code: "CONFIG_INVALID_VERSION", path: prefix ? `${prefix}.schemaVersion` : "schemaVersion" };
  }
  if (issue.path[issue.path.length - 1] === "tokenHash") {
    return { code: "CONFIG_INVALID_TOKEN_HASH", path };
  }
  if (issue.path.includes("mapping")) {
    return { code: "CONFIG_INVALID_MAPPING", path };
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

export function isValidCallerId(id: string): boolean {
  return callerIdPattern.test(id) && !RESERVED_CALLER_IDS.has(id) && !tokenPattern.test(id);
}

function validateConversationTargetDefaults(
  globalConfig: z.output<typeof globalConfigSchema>,
  policyConv: CallerConversationPolicy | undefined,
  defaultsConv: NonNullable<CallerDefaults["conversation"]>,
  callerPath: string,
  issues: ConfigIssue[],
): void {
  const globalDefaults = globalConfig.conversation;
  const globalProjects = globalConfig.conversationOverrides?.projects ?? {};
  const globalModels = globalConfig.conversationOverrides?.models ?? {};

  const project = defaultsConv.project;
  const cwd = project === undefined
    ? globalDefaults?.cwd
    : Object.hasOwn(globalProjects, project)
      ? globalProjects[project]
      : undefined;
  const provider = defaultsConv.provider ?? globalDefaults?.provider;
  if (!cwd || !provider) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation` });
    return;
  }
  if (defaultsConv.provider && provider !== globalDefaults?.provider && !Object.hasOwn(globalModels, provider)) {
    issues.push({ code: "CONFIG_UNKNOWN_MODEL", path: `${callerPath}.defaults.conversation.provider` });
    return;
  }

  const sameModel = provider === globalDefaults?.provider;
  const modelOptions = Object.hasOwn(globalModels, provider) ? globalModels[provider] : undefined;
  if (
    defaultsConv.modeId &&
    !(sameModel && defaultsConv.modeId === globalDefaults?.modeId) &&
    !modelOptions?.modeIds?.includes(defaultsConv.modeId)
  ) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.modeId` });
    return;
  }
  if (
    defaultsConv.thinkingOptionId &&
    !(sameModel && defaultsConv.thinkingOptionId === globalDefaults?.thinkingOptionId) &&
    !modelOptions?.thinkingOptionIds?.includes(defaultsConv.thinkingOptionId)
  ) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.thinkingOptionId` });
    return;
  }

  const effectiveModeId = defaultsConv.modeId ?? (sameModel ? globalDefaults?.modeId : undefined);
  const trustedDefaultModeId = provider === globalDefaults?.provider ? globalDefaults?.modeId : undefined;

  if (policyConv?.allowedProjects !== undefined) {
    if (project === undefined || !policyConv.allowedProjects.includes(project)) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.project` });
    }
  } else if (project !== undefined || !globalDefaults?.cwd) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.project` });
  }

  if (policyConv?.allowedModels !== undefined) {
    if (!policyConv.allowedModels.includes(provider)) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.provider` });
    }
  } else if (provider !== globalDefaults?.provider) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.provider` });
  }

  if (policyConv?.allowedModeIds !== undefined) {
    if (effectiveModeId === undefined || !policyConv.allowedModeIds.includes(effectiveModeId)) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.modeId` });
    }
  } else if (effectiveModeId !== trustedDefaultModeId) {
    issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation.modeId` });
  }
}

export function parseNotifyConfig(
  rawGlobal: unknown,
  rawCallers: Record<string, unknown> = {},
): NotifyConfig {
  if (rawGlobal === null || typeof rawGlobal !== "object" || Array.isArray(rawGlobal)) {
    throw new ConfigError([{ code: "CONFIG_INVALID_FIELD" }]);
  }
  const record = rawGlobal as Record<string, unknown>;
  if (record.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new ConfigError([{ code: "CONFIG_INVALID_VERSION", path: "schemaVersion" }]);
  }

  const parsedGlobal = globalConfigSchema.safeParse(rawGlobal);
  if (!parsedGlobal.success) {
    throw new ConfigError(parsedGlobal.error.issues.map((issue) => classifyZodIssue(issue)));
  }

  const rawHost = parsedGlobal.data.listen?.host ?? DEFAULT_LISTEN_HOST;
  const parsedHost = parsePrivateListenHost(rawHost);
  if (!parsedHost) {
    throw new ConfigError([{ code: "CONFIG_PUBLIC_BIND_FORBIDDEN", path: "listen.host" }]);
  }
  const listen: ListenConfig = {
    host: parsedHost.host,
    port: parsedGlobal.data.listen?.port ?? DEFAULT_LISTEN_PORT,
    family: parsedHost.family,
  };

  const callerEntries = Object.entries(rawCallers).sort(([a], [b]) => a.localeCompare(b));
  if (callerEntries.length > MAX_CALLERS) {
    throw new ConfigError([{ code: "CONFIG_INVALID_FIELD", path: "callers" }]);
  }

  const issues: ConfigIssue[] = [];
  const seenLowerIds = new Set<string>();
  const seenKeyIds = new Set<string>();
  const seenHashes = new Set<string>();
  const callers: Record<string, CallerConfig> = Object.create(null);

  const globalDefaultCwd = parsedGlobal.data.conversation?.cwd;
  const globalDefaultProvider = parsedGlobal.data.conversation?.provider;
  const globalDefaultModeId = parsedGlobal.data.conversation?.modeId;
  const globalProjects = parsedGlobal.data.conversationOverrides?.projects ?? {};
  const globalModels = parsedGlobal.data.conversationOverrides?.models ?? {};

  for (let callerIndex = 0; callerIndex < callerEntries.length; callerIndex++) {
    const [callerId, rawCaller] = callerEntries[callerIndex]!;
    const callerPath = `callers[${callerIndex}]`;

    if (!isValidCallerId(callerId)) {
      issues.push({ code: "CONFIG_INVALID_FIELD", path: callerPath });
      continue;
    }
    const lowerId = callerId.toLowerCase();
    if (seenLowerIds.has(lowerId)) {
      issues.push({ code: "CONFIG_DUPLICATE_CALLER_ID", path: callerPath });
      continue;
    }
    seenLowerIds.add(lowerId);

    if (rawCaller === null || typeof rawCaller !== "object" || Array.isArray(rawCaller)) {
      issues.push({ code: "CONFIG_INVALID_FIELD", path: callerPath });
      continue;
    }
    if ((rawCaller as Record<string, unknown>).schemaVersion !== CURRENT_SCHEMA_VERSION) {
      issues.push({ code: "CONFIG_INVALID_VERSION", path: `${callerPath}.schemaVersion` });
      continue;
    }

    const parsedCaller = callerFileSchema.safeParse(rawCaller);
    if (!parsedCaller.success) {
      for (const issue of parsedCaller.error.issues) {
        issues.push(classifyZodIssue(issue, callerPath));
      }
      continue;
    }

    const caller = parsedCaller.data;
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
    const effectiveAllowedSources = policy?.allowedSources ?? [callerId];
    const effectiveMaxSeverity: Severity = policy?.maxSeverity ?? "critical";

    if (policy?.allowedSources) {
      const dupIndex = hasDuplicates(policy.allowedSources);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.allowedSources[${dupIndex}]` });
      }
    }

    if (resolveAttachmentSubtypes(policy, parsedGlobal.data.attachments?.allowedCategories) === undefined) {
      const field = policy?.allowedAttachmentCategories ? "allowedAttachmentCategories"
        : policy?.allowedAttachmentTypes ? "allowedAttachmentTypes" : "allowAttachments";
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.${field}` });
    }
    if (policy?.allowedAttachmentTypes) {
      if (policy.allowAttachments === false) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.allowedAttachmentTypes` });
      }
      const dupIndex = hasDuplicates(policy.allowedAttachmentTypes);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.allowedAttachmentTypes[${dupIndex}]` });
      }
    }

    const conv = policy?.conversation;
    if (conv) {
      if (conv.allowPrompt && (!conv.enabled || caller.mapping)) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.policy.conversation.allowPrompt` });
      }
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
      } else {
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
    }

    // Validate caller defaults against effective policy
    const defaults = caller.defaults;
    const effectiveFallbackSource = defaults?.source ?? callerId;
    if (!caller.mapping?.source && !effectiveAllowedSources.includes(effectiveFallbackSource)) {
      issues.push({
        code: "CONFIG_INVALID_POLICY",
        path: defaults?.source ? `${callerPath}.defaults.source` : `${callerPath}.policy.allowedSources`,
      });
    } else if (defaults?.source && !effectiveAllowedSources.includes(defaults.source)) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.source` });
    }

    if (defaults?.severity && SEVERITY_RANK[defaults.severity] > SEVERITY_RANK[effectiveMaxSeverity]) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.severity` });
    }

    if (defaults?.tags) {
      const dupIndex = hasDuplicates(defaults.tags);
      if (dupIndex !== -1) {
        issues.push({ code: "CONFIG_INVALID_FIELD", path: `${callerPath}.defaults.tags[${dupIndex}]` });
      }
    }

    if (defaults?.clickBehavior === "conversation" && !conv?.enabled) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.clickBehavior` });
    }

    if (defaults?.prompt !== undefined && !conv?.enabled) {
      issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.prompt` });
    }

    if (defaults?.conversation || defaults?.clickBehavior === "conversation") {
      if (!conv?.enabled) {
        if (defaults?.conversation) {
          issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.defaults.conversation` });
        }
      } else {
        validateConversationTargetDefaults(
          parsedGlobal.data,
          conv,
          defaults.conversation ?? {},
          callerPath,
          issues,
        );
      }
    }

    // Compile and statically validate mapping if present
    let compiledMapping: CompiledCallerMapping | undefined;
    if (caller.mapping) {
      if (caller.mapping.source?.default && !effectiveAllowedSources.includes(caller.mapping.source.default)) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.mapping.source.default` });
      }
      if (caller.mapping.source?.valueMap) {
        for (const mappedSource of Object.values(caller.mapping.source.valueMap)) {
          if (!effectiveAllowedSources.includes(mappedSource)) {
            issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.mapping.source.valueMap` });
            break;
          }
        }
      }
      if (caller.mapping.severity?.default && SEVERITY_RANK[caller.mapping.severity.default] > SEVERITY_RANK[effectiveMaxSeverity]) {
        issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.mapping.severity.default` });
      }
      if (caller.mapping.severity?.valueMap) {
        for (const mappedSeverity of Object.values(caller.mapping.severity.valueMap)) {
          if (SEVERITY_RANK[mappedSeverity] > SEVERITY_RANK[effectiveMaxSeverity]) {
            issues.push({ code: "CONFIG_INVALID_POLICY", path: `${callerPath}.mapping.severity.valueMap` });
            break;
          }
        }
      }
      try {
        compiledMapping = compileCallerMapping(caller.mapping, `${callerPath}.mapping`);
      } catch (error) {
        if (error instanceof MappingCompileError) {
          issues.push({ code: "CONFIG_INVALID_MAPPING", path: error.path });
        } else {
          issues.push({ code: "CONFIG_INVALID_MAPPING", path: `${callerPath}.mapping` });
        }
      }
    }

    callers[callerId] = {
      ...caller,
      ...(compiledMapping ? { compiledMapping } : {}),
    };
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen,
    ...(parsedGlobal.data.attachments ? { attachments: parsedGlobal.data.attachments } : {}),
    ...(parsedGlobal.data.retentionDays !== undefined ? { retentionDays: parsedGlobal.data.retentionDays } : {}),
    ...(parsedGlobal.data.conversation ? { conversation: parsedGlobal.data.conversation } : {}),
    ...(parsedGlobal.data.conversationOverrides ? { conversationOverrides: parsedGlobal.data.conversationOverrides } : {}),
    callers,
  };
}

/** Check whether at least one enabled caller has a non-revoked, non-expired key. */
export function hasUsableSubmissionCredentials(config: NotifyConfig, nowMs = Date.now()): boolean {
  for (const caller of Object.values(config.callers)) {
    if (caller.enabled === false) continue;
    for (const key of caller.keys) {
      if (key.revokedAt !== undefined) continue;
      if (key.expiresAt !== undefined) {
        const expiresAtMs = Date.parse(key.expiresAt);
        if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) continue;
      }
      return true;
    }
  }
  return false;
}

export function requirePrivateDirectory(directory: string, label = "state-directory"): void {
  let stat;
  try {
    stat = lstatSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "CONFIG_NOT_FOUND"
      : "CONFIG_INSECURE_PERMISSIONS";
    throw new ConfigError([{ code, path: label }]);
  }
  const mode = stat.mode & 0o7777;
  if (!stat.isDirectory() || stat.isSymbolicLink() || mode !== 0o700 || stat.uid !== process.getuid?.()) {
    throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: label }]);
  }
}

function readPrivateJsonFile(filePath: string, errorLabel: string): unknown {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (error) {
    const errCode = (error as NodeJS.ErrnoException).code;
    if (errCode === "ENOENT") {
      throw new ConfigError([{ code: "CONFIG_NOT_FOUND", path: errorLabel }]);
    }
    throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: errorLabel }]);
  }

  let content: string;
  try {
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (
      !stat.isFile() ||
      (mode !== 0o600 && mode !== 0o400) ||
      stat.uid !== process.getuid?.()
    ) {
      throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: errorLabel }]);
    }
    if (stat.size > MAX_CONFIG_FILE_BYTES) {
      throw new ConfigError([{ code: "CONFIG_INVALID_FIELD", path: errorLabel }]);
    }
    content = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  try {
    return parseStrictJson(content);
  } catch (error) {
    if (error instanceof StrictJsonError && error.kind === "duplicate_key") {
      throw new ConfigError([{ code: "CONFIG_DUPLICATE_FIELD", path: errorLabel }]);
    }
    if (error instanceof StrictJsonError && error.kind === "forbidden_key") {
      throw new ConfigError([{ code: "CONFIG_UNKNOWN_FIELD", path: errorLabel }]);
    }
    throw new ConfigError([{ code: "CONFIG_INVALID_JSON", path: errorLabel }]);
  }
}

const legacySchema = globalConfigSchema.omit({ schemaVersion: true, listen: true }).extend({
  tokens: z.record(z.string().regex(callerIdPattern), z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)),
  socketPath: z.string().refine(isAbsolute).optional(),
});

function migrateLegacy(directory: string, raw: unknown, existing: Record<string, unknown>): NotifyConfig {
  const fail = () => new ConfigError([{ code: "CONFIG_MIGRATION_FAILED", path: "config.json" }]);
  const parsed = legacySchema.safeParse(raw);
  if (!parsed.success) throw fail();
  const { tokens, socketPath: _socketPath, ...settings } = parsed.data;
  const global = { schemaVersion: CURRENT_SCHEMA_VERSION, ...settings };
  const callers: Record<string, CallerFileConfig> = Object.create(null);
  for (const [id, token] of Object.entries(tokens)) {
    if (id.startsWith(".")) throw fail(); // Hidden caller files are ignored on reload.
    callers[id] = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      keys: [{
        id: "legacy_" + createHash("sha256").update(id).digest("hex").slice(0, 20),
        legacy: true,
        tokenHash: "sha256:" + createHash("sha256").update(token).digest("hex"),
      }],
      policy: { allowAttachments: true, conversation: { enabled: !!settings.conversation } },
    };
  }
  const config = parseNotifyConfig(global, callers);
  // Only resume an interrupted migration if every published caller still matches.
  for (const [id, file] of Object.entries(existing)) {
    if (!isDeepStrictEqual(file, callers[id])) throw fail();
  }

  const source = join(directory, "config.json");
  const backup = join(directory, "config.v0.1.bak");
  const destination = join(directory, "callers");
  const temporary = join(directory, ".migration-" + randomUUID());
  try {
    try {
      linkSync(source, backup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const original = lstatSync(source);
      const saved = lstatSync(backup);
      if (original.dev !== saved.dev || original.ino !== saved.ino) throw fail();
    }
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    requirePrivateDirectory(destination, "callers");
    // Publish complete files only. The old config remains authoritative until rename.
    for (const [id, caller] of Object.entries(callers)) {
      if (Object.hasOwn(existing, id)) continue;
      writeFileSync(temporary, JSON.stringify(caller), { flag: "wx", mode: 0o600, flush: true });
      linkSync(temporary, join(destination, id + ".json"));
      unlinkSync(temporary);
    }
    writeFileSync(temporary, JSON.stringify(global), { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, source);
  } catch {
    try { unlinkSync(temporary); } catch { /* No staged file. */ }
    throw fail();
  }
  return config;
}

export function loadConfig(directory: string): NotifyConfig {
  requirePrivateDirectory(directory, "state-directory");
  const rawGlobal = readPrivateJsonFile(join(directory, "config.json"), "config.json");

  const callersDir = join(directory, "callers");
  const rawCallers: Record<string, unknown> = Object.create(null);

  let callersDirExists = true;
  try {
    lstatSync(callersDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      callersDirExists = false;
    } else {
      throw new ConfigError([{ code: "CONFIG_INSECURE_PERMISSIONS", path: "callers" }]);
    }
  }

  if (callersDirExists) {
    requirePrivateDirectory(callersDir, "callers");
    const entries = readdirSync(callersDir).sort((a, b) => a.localeCompare(b));
    let callerCount = 0;
    for (const entry of entries) {
      // Ignore dotfiles / non-JSON temporary files, but reject alternate-case .JSON extensions.
      if (entry.startsWith(".")) continue;
      const lower = entry.toLowerCase();
      if (!lower.endsWith(".json")) continue;
      if (!entry.endsWith(".json")) {
        throw new ConfigError([{ code: "CONFIG_INVALID_FIELD", path: "callers" }]);
      }
      callerCount += 1;
      if (callerCount > MAX_CALLERS) {
        throw new ConfigError([{ code: "CONFIG_INVALID_FIELD", path: "callers" }]);
      }
      const callerId = entry.slice(0, -".json".length);
      if (!isValidCallerId(callerId)) {
        throw new ConfigError([{ code: "CONFIG_INVALID_FIELD", path: "callers" }]);
      }
      rawCallers[callerId] = readPrivateJsonFile(join(callersDir, entry), `callers[${callerCount - 1}]`);
    }
  }

  if (rawGlobal && typeof rawGlobal === "object" && !Object.hasOwn(rawGlobal, "schemaVersion")
    && Object.hasOwn(rawGlobal, "tokens")) {
    return migrateLegacy(directory, rawGlobal, rawCallers);
  }
  return parseNotifyConfig(rawGlobal, rawCallers);
}
