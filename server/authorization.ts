import { attachmentFormat } from "../shared/attachments.ts";
import { resolveCallerPolicy, type AuthenticatedCaller, type ResolvedCallerPolicy } from "./auth.ts";
import { SEVERITY_RANK, type NotifyConfig, type Severity } from "./config.ts";
import {
  canonicalConversationDirectory,
  resolveConversation,
  type ResolvedConversationTarget,
} from "./conversations.ts";
import type { EventInput } from "./event-input.ts";
import type { StoredEvent } from "./event-store.ts";

export type ForbiddenCode =
  | "forbidden_source"
  | "forbidden_severity"
  | "forbidden_silent_critical"
  | "forbidden_attachment"
  | "forbidden_conversation";

export type AuthorizationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ForbiddenCode };

function deny(code: ForbiddenCode): AuthorizationResult {
  return { ok: false, code };
}

function isSeverity(value: string): value is Severity {
  return Object.hasOwn(SEVERITY_RANK, value);
}

function areAttachmentsAllowed(
  policy: ResolvedCallerPolicy,
  attachments: readonly { readonly mime: string; readonly name: string }[],
): boolean {
  return attachments.every((attachment) => {
    const format = attachmentFormat(attachment, policy.legacyAttachmentNames);
    return format !== undefined && policy.allowedAttachmentSubtypes.includes(format.subtype);
  });
}

/** Stage 1: caller capability checks that do not require resolving conversation targets or disk I/O. */
export function authorizeBasicSubmission(
  config: NotifyConfig,
  caller: AuthenticatedCaller,
  event: EventInput,
): AuthorizationResult {
  const { policy } = caller;
  if (!policy.allowedSources.includes(event.source)) {
    return deny("forbidden_source");
  }
  if (SEVERITY_RANK[event.severity] > SEVERITY_RANK[policy.maxSeverity]) {
    return deny("forbidden_severity");
  }
  if (event.severity === "critical" && event.silent && !policy.allowSilentCritical) {
    return deny("forbidden_silent_critical");
  }
  if (!areAttachmentsAllowed(policy, event.attachments)) {
    return deny("forbidden_attachment");
  }
  if (event.clickBehavior === "conversation") {
    const convPolicy = policy.conversation;
    if (!convPolicy.enabled || (event.prompt !== undefined && !convPolicy.allowPrompt)) {
      return deny("forbidden_conversation");
    }
    const requestedProject = event.conversation?.project;
    if (convPolicy.allowedProjects !== undefined) {
      if (requestedProject === undefined || !convPolicy.allowedProjects.includes(requestedProject)) {
        return deny("forbidden_conversation");
      }
    } else if (requestedProject !== undefined) {
      return deny("forbidden_conversation");
    }
    const requestedProvider = event.conversation?.provider;
    if (requestedProvider !== undefined) {
      if (convPolicy.allowedModels !== undefined) {
        if (!convPolicy.allowedModels.includes(requestedProvider)) {
          return deny("forbidden_conversation");
        }
      } else if (requestedProvider !== config.conversation?.provider) {
        return deny("forbidden_conversation");
      }
    }
  }
  return { ok: true };
}

/** Stage 2: authorize a fully resolved conversation target against the caller's policy. */
export function authorizeResolvedConversationTarget(
  config: NotifyConfig,
  policy: ResolvedCallerPolicy,
  target: ResolvedConversationTarget,
): AuthorizationResult {
  const convPolicy = policy.conversation;
  if (!convPolicy.enabled) {
    return deny("forbidden_conversation");
  }

  if (convPolicy.allowedProjects !== undefined) {
    if (target.project === undefined || !convPolicy.allowedProjects.includes(target.project)) {
      return deny("forbidden_conversation");
    }
  } else if (target.project !== undefined || !config.conversation?.cwd) {
    return deny("forbidden_conversation");
  }

  if (convPolicy.allowedModels !== undefined) {
    if (!convPolicy.allowedModels.includes(target.provider)) {
      return deny("forbidden_conversation");
    }
  } else if (target.provider !== config.conversation?.provider) {
    return deny("forbidden_conversation");
  }

  const trustedDefaultModeId = target.provider === config.conversation?.provider
    ? config.conversation?.modeId
    : undefined;
  if (convPolicy.allowedModeIds !== undefined) {
    if (target.modeId === undefined || !convPolicy.allowedModeIds.includes(target.modeId)) {
      return deny("forbidden_conversation");
    }
  } else if (target.modeId !== trustedDefaultModeId) {
    return deny("forbidden_conversation");
  }

  return { ok: true };
}

/** Verify that a stored ResolvedConversationTarget is still allowed by current global config and points to the same canonical directory. */
export function verifyConversationSnapshot(
  config: NotifyConfig,
  snapshot: ResolvedConversationTarget,
): ResolvedConversationTarget | undefined {
  const reResolved = resolveConversation(config, {
    project: snapshot.project,
    provider: snapshot.provider,
    modeId: snapshot.modeId,
    thinkingOptionId: snapshot.thinkingOptionId,
  });
  if (!reResolved) return undefined;
  if (reResolved.provider !== snapshot.provider) return undefined;
  if (reResolved.modeId !== snapshot.modeId) return undefined;
  if (reResolved.thinkingOptionId !== snapshot.thinkingOptionId) return undefined;

  const currentCanonical = canonicalConversationDirectory(reResolved.cwd);
  if (!currentCanonical || currentCanonical !== snapshot.cwd) return undefined;

  return {
    ...(snapshot.project !== undefined ? { project: snapshot.project } : {}),
    cwd: currentCanonical,
    provider: snapshot.provider,
    modeId: snapshot.modeId,
    thinkingOptionId: snapshot.thinkingOptionId,
  };
}

/** Re-authorize a stored failed event before explicit retry delivery. */
export function authorizeStoredEventForRetry(
  config: NotifyConfig,
  caller: AuthenticatedCaller,
  stored: StoredEvent,
): AuthorizationResult {
  const { policy } = caller;
  if (!policy.allowedSources.includes(stored.source)) {
    return deny("forbidden_source");
  }
  if (!isSeverity(stored.severity) || SEVERITY_RANK[stored.severity] > SEVERITY_RANK[policy.maxSeverity]) {
    return deny("forbidden_severity");
  }
  if (stored.severity === "critical" && stored.silent && !policy.allowSilentCritical) {
    return deny("forbidden_silent_critical");
  }
  if (!areAttachmentsAllowed(policy, stored.attachments)) {
    return deny("forbidden_attachment");
  }
  if (stored.clickBehavior === "conversation") {
    const snapshot = stored.resolvedConversationTarget;
    if (!snapshot || (stored.customPrompt && !policy.conversation.allowPrompt)) {
      return deny("forbidden_conversation");
    }
    const targetAuth = authorizeResolvedConversationTarget(config, policy, snapshot);
    if (!targetAuth.ok) return targetAuth;
    if (!verifyConversationSnapshot(config, snapshot)) {
      return deny("forbidden_conversation");
    }
  }
  return { ok: true };
}

/** Independent server-side authorization gate for first-time Agent creation via Paseo RPC. */
export function authorizeConversationStart(
  config: NotifyConfig,
  event: StoredEvent,
  includeAttachments = false,
): ResolvedConversationTarget | "attachments_unavailable" | undefined {
  if (event.clickBehavior !== "conversation") return undefined;
  const snapshot = event.resolvedConversationTarget;
  if (!snapshot) return undefined;

  const caller = Object.hasOwn(config.callers, event.ownerId) ? config.callers[event.ownerId] : undefined;
  if (!caller || caller.enabled === false) return undefined;

  // Fail closed if a snapshotted operator prompt was changed or revoked after submission.
  if (event.customPrompt) {
    if (!caller.policy?.conversation?.allowPrompt) return undefined;
  } else if (event.conversationPrompt !== null) {
    const currentPrompt = caller.defaults?.prompt ?? null;
    if (currentPrompt !== event.conversationPrompt) return undefined;
  }

  const policy = resolveCallerPolicy(event.ownerId, caller.policy, config.attachments);
  if (!authorizeResolvedConversationTarget(config, policy, snapshot).ok) return undefined;
  const target = verifyConversationSnapshot(config, snapshot);
  if (target && includeAttachments && !areAttachmentsAllowed(policy, event.attachments)) {
    return "attachments_unavailable";
  }
  return target;
}

/** Compute effective sensitivity: monotonic upgrade, caller can never lower server policy. */
export function resolveEffectiveSensitive(policy: ResolvedCallerPolicy, requestedSensitive: boolean): boolean {
  return policy.requireSensitive || requestedSensitive;
}
