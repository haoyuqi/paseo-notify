import { createHash, timingSafeEqual } from "node:crypto";
import { resolveAttachmentSubtypes } from "./attachment-policy.ts";
import type { AttachmentSubtype } from "../shared/attachments.ts";
import {
  tokenPattern,
  type CallerDefaults,
  type CallerPolicy,
  type NotifyConfig,
  type Severity,
} from "./config.ts";
import type { CompiledCallerMapping } from "./event-mapper.ts";

export const TOKEN_PATTERN = tokenPattern;
const BEARER_HEADER_PATTERN = /^Bearer ([^\s]+)$/i;
const DUMMY_DIGEST = createHash("sha256").update("paseo-notify-dummy-token-digest", "utf8").digest();

export const STANDARD_MAX_BODY_BYTES = 256 * 1024;
export const MAPPING_MAX_BODY_BYTES = 512 * 1024;
export const ATTACHMENT_MAX_BODY_BYTES = 12 * 1024 * 1024;

export interface ResolvedCallerConversationPolicy {
  readonly enabled: boolean;
  readonly allowPrompt?: boolean;
  readonly allowedProjects?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly allowedModeIds?: readonly string[];
}

export interface ResolvedCallerPolicy {
  readonly allowedSources: readonly string[];
  readonly allowAttachments: boolean;
  readonly allowedAttachmentSubtypes: readonly AttachmentSubtype[];
  readonly legacyAttachmentNames: boolean;
  readonly maxSeverity: Severity;
  readonly requireSensitive: boolean;
  readonly allowSilentCritical: boolean;
  readonly conversation: ResolvedCallerConversationPolicy;
}

export interface AuthenticatedCaller {
  readonly id: string;
  readonly keyId: string;
  readonly policy: ResolvedCallerPolicy;
  readonly defaults?: CallerDefaults;
  readonly mapping?: CompiledCallerMapping;
  readonly maxBodyBytes: number;
}

export type AuthFailureReason =
  | "missing_header"
  | "duplicate_header"
  | "malformed_header"
  | "malformed_token"
  | "unknown_key"
  | "invalid_secret"
  | "caller_disabled"
  | "key_revoked"
  | "key_expired";

export type AuthResult =
  | { readonly ok: true; readonly caller: AuthenticatedCaller }
  | {
    readonly ok: false;
    readonly reason: AuthFailureReason;
    readonly callerId?: string;
    readonly keyId?: string;
  };

export interface Authenticator {
  authenticate(headerValues: readonly string[] | undefined, nowMs?: number): AuthResult;
}

export function hashToken(token: string): string {
  return `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;
}

export function resolveCallerPolicy(
  callerId: string,
  policy?: CallerPolicy,
  attachments?: NotifyConfig["attachments"],
): ResolvedCallerPolicy {
  const conv = policy?.conversation;
  const allowedAttachmentSubtypes = resolveAttachmentSubtypes(policy, attachments?.allowedCategories) ?? [];
  return {
    allowedSources: policy?.allowedSources ? [...policy.allowedSources] : [callerId],
    allowAttachments: allowedAttachmentSubtypes.length > 0,
    allowedAttachmentSubtypes,
    legacyAttachmentNames: !policy?.allowedAttachmentCategories,
    maxSeverity: policy?.maxSeverity ?? "critical",
    requireSensitive: policy?.requireSensitive ?? false,
    allowSilentCritical: policy?.allowSilentCritical ?? false,
    conversation: conv
      ? {
        enabled: conv.enabled,
        ...(conv.allowPrompt ? { allowPrompt: true } : {}),
        ...(conv.allowedProjects ? { allowedProjects: [...conv.allowedProjects] } : {}),
        ...(conv.allowedModels ? { allowedModels: [...conv.allowedModels] } : {}),
        ...(conv.allowedModeIds ? { allowedModeIds: [...conv.allowedModeIds] } : {}),
      }
      : { enabled: false },
  };
}

interface KeyIndexEntry {
  readonly callerId: string;
  readonly keyId: string;
  readonly enabled: boolean;
  readonly digest: Buffer;
  readonly revoked: boolean;
  readonly expiresAtMs?: number;
  readonly policy: ResolvedCallerPolicy;
  readonly defaults?: CallerDefaults;
  readonly mapping?: CompiledCallerMapping;
  readonly maxBodyBytes: number;
}

export function createAuthenticator(config: NotifyConfig): Authenticator {
  const legacyIndex = new Map<string, KeyIndexEntry>();
  const keyIndex = new Map<string, KeyIndexEntry>();

  for (const [callerId, caller] of Object.entries(config.callers)) {
    const enabled = caller.enabled !== false;
    const policy = resolveCallerPolicy(callerId, caller.policy, config.attachments);
    const mapping = caller.compiledMapping;
    const maxBodyBytes = mapping
      ? MAPPING_MAX_BODY_BYTES
      : policy.allowAttachments
        ? ATTACHMENT_MAX_BODY_BYTES
        : STANDARD_MAX_BODY_BYTES;

    for (const key of caller.keys) {
      const hex = key.tokenHash.slice("sha256:".length);
      const parsedExpiry = key.expiresAt !== undefined ? Date.parse(key.expiresAt) : undefined;
      if (parsedExpiry !== undefined && !Number.isFinite(parsedExpiry)) {
        throw new Error("Invalid key expiration timestamp");
      }
      const index = key.legacy ? legacyIndex : keyIndex;
      index.set(key.legacy ? hex : key.id, {
        callerId,
        keyId: key.id,
        enabled,
        digest: Buffer.from(hex, "hex"),
        revoked: key.revokedAt !== undefined,
        expiresAtMs: parsedExpiry,
        policy,
        ...(caller.defaults ? { defaults: caller.defaults } : {}),
        ...(mapping ? { mapping } : {}),
        maxBodyBytes,
      });
    }
  }

  return {
    authenticate(headerValues: readonly string[] | undefined, nowMs = Date.now()): AuthResult {
      if (!headerValues || headerValues.length === 0) {
        return { ok: false, reason: "missing_header" };
      }
      if (headerValues.length > 1) {
        return { ok: false, reason: "duplicate_header" };
      }
      const headerMatch = headerValues[0]!.match(BEARER_HEADER_PATTERN);
      if (!headerMatch) {
        return { ok: false, reason: "malformed_header" };
      }
      const token = headerMatch[1]!;
      const tokenMatch = token.match(TOKEN_PATTERN);
      if (!tokenMatch && (!legacyIndex.size || !/^[A-Za-z0-9_-]{32,128}$/.test(token))) {
        return { ok: false, reason: "malformed_token" };
      }
      const suppliedDigest = createHash("sha256").update(token, "utf8").digest();
      const entry = tokenMatch ? keyIndex.get(tokenMatch[1]!) : legacyIndex.get(suppliedDigest.toString("hex"));
      if (!entry) {
        timingSafeEqual(suppliedDigest, DUMMY_DIGEST);
        return { ok: false, reason: "unknown_key" };
      }
      const matches = suppliedDigest.length === entry.digest.length && timingSafeEqual(suppliedDigest, entry.digest);
      if (!matches) {
        return { ok: false, reason: "invalid_secret", keyId: entry.keyId };
      }
      if (!entry.enabled) {
        return { ok: false, reason: "caller_disabled", callerId: entry.callerId, keyId: entry.keyId };
      }
      if (entry.revoked) {
        return { ok: false, reason: "key_revoked", callerId: entry.callerId, keyId: entry.keyId };
      }
      if (entry.expiresAtMs !== undefined && nowMs >= entry.expiresAtMs) {
        return { ok: false, reason: "key_expired", callerId: entry.callerId, keyId: entry.keyId };
      }
      return {
        ok: true,
        caller: {
          id: entry.callerId,
          keyId: entry.keyId,
          policy: entry.policy,
          ...(entry.defaults ? { defaults: entry.defaults } : {}),
          ...(entry.mapping ? { mapping: entry.mapping } : {}),
          maxBodyBytes: entry.maxBodyBytes,
        },
      };
    },
  };
}
