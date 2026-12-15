import { z } from "zod";
import type { Severity } from "./config.ts";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const SEGMENT_PATTERN = /^([A-Za-z0-9_-]{1,64})(?:\[(0|[1-9]\d?)\])?$/;

const MAX_PATH_LENGTH = 256;
const MAX_TRAVERSAL_OPS = 10;
const MAX_FALLBACK_PATHS = 8;
const MAX_TEMPLATE_LENGTH = 4_096;
const MAX_TEMPLATE_REFS = 32;
const MAX_TOTAL_PATH_REFS = 128;
const MAX_VALUE_MAP_ENTRIES = 64;
const MAX_TAG_RULES = 16;
const MAX_TAG_KEYS = 16;

export const MAX_TITLE_LENGTH = 160;
export const MAX_BODY_LENGTH = 32_768;

const SEVERITY_VALUES = ["info", "warning", "error", "critical"] as const;
const nonEmptyPathString = z.string().min(1).max(MAX_PATH_LENGTH);
const pathOrPathsSchema = z.union([
  nonEmptyPathString,
  z.array(nonEmptyPathString).min(1).max(MAX_FALLBACK_PATHS),
]);

const textRuleWithTruncateSchema = z.union([
  z.strictObject({
    path: pathOrPathsSchema,
    truncate: z.boolean().optional(),
  }),
  z.strictObject({
    template: z.string().min(1).max(MAX_TEMPLATE_LENGTH),
    truncate: z.boolean().optional(),
  }),
]);

const textRuleNoTruncateSchema = z.union([
  z.strictObject({
    path: pathOrPathsSchema,
  }),
  z.strictObject({
    template: z.string().min(1).max(MAX_TEMPLATE_LENGTH),
  }),
]);

const pathOnlyRuleSchema = z.strictObject({
  path: pathOrPathsSchema,
});

const sourceMappingRuleSchema = z.strictObject({
  path: pathOrPathsSchema,
  valueMap: z.record(z.string().min(1).max(128), z.string().trim().min(1).max(128)).optional(),
  default: z.string().trim().min(1).max(128).optional(),
});

const severityMappingRuleSchema = z.strictObject({
  path: pathOrPathsSchema,
  valueMap: z.record(z.string().min(1).max(128), z.enum(SEVERITY_VALUES)).optional(),
  default: z.enum(SEVERITY_VALUES).optional(),
});

const sensitiveMappingRuleSchema = z.strictObject({
  path: pathOrPathsSchema,
  valueMap: z.record(z.string().min(1).max(128), z.boolean()).optional(),
  default: z.boolean().optional(),
});

const tagPathRuleSchema = z.strictObject({
  path: nonEmptyPathString,
});

const tagKeyValueRuleSchema = z.strictObject({
  path: nonEmptyPathString,
  format: z.literal("key-value"),
  keys: z.array(z.string().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/u)).min(1).max(MAX_TAG_KEYS),
});

const tagMappingRuleSchema = z.union([tagPathRuleSchema, tagKeyValueRuleSchema]);

export const callerMappingSchema = z.strictObject({
  title: textRuleWithTruncateSchema,
  body: textRuleWithTruncateSchema,
  eventKey: textRuleNoTruncateSchema.optional(),
  source: sourceMappingRuleSchema.optional(),
  occurredAt: pathOnlyRuleSchema.optional(),
  severity: severityMappingRuleSchema.optional(),
  sensitive: sensitiveMappingRuleSchema.optional(),
  tags: z.array(tagMappingRuleSchema).min(1).max(MAX_TAG_RULES).optional(),
});

export type CallerMappingConfig = z.output<typeof callerMappingSchema>;

type PathOp =
  | { readonly kind: "property"; readonly name: string }
  | { readonly kind: "index"; readonly index: number };

type CompiledPath = readonly PathOp[];

type CompiledTemplatePart =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "ref"; readonly path: CompiledPath };

type CompiledTextRule =
  | { readonly kind: "paths"; readonly paths: readonly CompiledPath[]; readonly truncate: boolean }
  | { readonly kind: "template"; readonly parts: readonly CompiledTemplatePart[]; readonly truncate: boolean };

interface CompiledValueMapRule<T> {
  readonly paths: readonly CompiledPath[];
  readonly valueMap?: ReadonlyMap<string, T>;
  readonly defaultValue?: T;
}

type CompiledTagRule =
  | { readonly kind: "path"; readonly path: CompiledPath }
  | { readonly kind: "key-value"; readonly path: CompiledPath; readonly keys: readonly string[] };

export interface CompiledCallerMapping {
  readonly title: CompiledTextRule;
  readonly body: CompiledTextRule;
  readonly eventKey?: CompiledTextRule;
  readonly source?: CompiledValueMapRule<string>;
  readonly occurredAt?: readonly CompiledPath[];
  readonly severity?: CompiledValueMapRule<Severity>;
  readonly sensitive?: CompiledValueMapRule<boolean>;
  readonly tags?: readonly CompiledTagRule[];
}

export interface MappedWireEvent {
  readonly eventKey?: string;
  readonly source?: string;
  readonly title: string;
  readonly body: string;
  readonly severity?: Severity;
  readonly occurredAt?: string;
  readonly sensitive?: boolean;
  readonly tags?: string[];
}

export class MappingCompileError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.name = "MappingCompileError";
    this.path = path;
  }
}

export class MappingExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MappingExecutionError";
  }
}

export function compilePath(rawPath: string, errorPath: string): CompiledPath {
  if (rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH || /\s/.test(rawPath)) {
    throw new MappingCompileError(errorPath, "Invalid mapping path");
  }
  const segments = rawPath.split(".");
  const ops: PathOp[] = [];
  for (const segment of segments) {
    const match = SEGMENT_PATTERN.exec(segment);
    if (!match) {
      throw new MappingCompileError(errorPath, "Invalid mapping path segment");
    }
    const propertyName = match[1]!;
    if (FORBIDDEN_SEGMENTS.has(propertyName)) {
      throw new MappingCompileError(errorPath, "Forbidden mapping path segment");
    }
    ops.push({ kind: "property", name: propertyName });
    if (match[2] !== undefined) {
      const index = Number(match[2]);
      if (!Number.isInteger(index) || index < 0 || index > 99) {
        throw new MappingCompileError(errorPath, "Invalid mapping array index");
      }
      ops.push({ kind: "index", index });
    }
    if (ops.length > MAX_TRAVERSAL_OPS) {
      throw new MappingCompileError(errorPath, "Mapping path exceeds maximum traversal depth");
    }
  }
  return ops;
}

function compileTemplate(
  template: string,
  errorPath: string,
  budget: { refs: number },
): readonly CompiledTemplatePart[] {
  const parts: CompiledTemplatePart[] = [];
  let refCount = 0;
  let cursor = 0;

  while (cursor < template.length) {
    const open = template.indexOf("{{", cursor);
    if (open === -1) {
      const tail = template.slice(cursor);
      if (tail.includes("}}")) {
        throw new MappingCompileError(errorPath, "Unmatched closing brace in template");
      }
      if (tail.length > 0) parts.push({ kind: "literal", text: tail });
      break;
    }

    const prefix = template.slice(cursor, open);
    if (prefix.includes("}}")) {
      throw new MappingCompileError(errorPath, "Unmatched closing brace in template");
    }
    if (prefix.length > 0) parts.push({ kind: "literal", text: prefix });

    const close = template.indexOf("}}", open + 2);
    if (close === -1) {
      throw new MappingCompileError(errorPath, "Unclosed placeholder in template");
    }

    const inner = template.slice(open + 2, close);
    if (inner.includes("{{")) {
      throw new MappingCompileError(errorPath, "Nested placeholder in template");
    }
    refCount += 1;
    budget.refs += 1;
    if (refCount > MAX_TEMPLATE_REFS || budget.refs > MAX_TOTAL_PATH_REFS) {
      throw new MappingCompileError(errorPath, "Template exceeds maximum path references");
    }
    parts.push({ kind: "ref", path: compilePath(inner, errorPath) });
    cursor = close + 2;
  }

  return parts;
}

function compilePaths(
  input: string | readonly string[],
  errorPath: string,
  budget: { refs: number },
): readonly CompiledPath[] {
  const list = typeof input === "string" ? [input] : input;
  const compiled: CompiledPath[] = [];
  for (const item of list) {
    budget.refs += 1;
    if (budget.refs > MAX_TOTAL_PATH_REFS) {
      throw new MappingCompileError(errorPath, "Caller mapping exceeds maximum path references");
    }
    compiled.push(compilePath(item, errorPath));
  }
  return compiled;
}

function compileTextRule(
  rule: { path: string | readonly string[]; truncate?: boolean } | { template: string; truncate?: boolean },
  errorPath: string,
  allowTruncate: boolean,
  budget: { refs: number },
): CompiledTextRule {
  const truncate = allowTruncate && rule.truncate === true;
  if ("template" in rule) {
    return { kind: "template", parts: compileTemplate(rule.template, errorPath, budget), truncate };
  }
  return { kind: "paths", paths: compilePaths(rule.path, errorPath, budget), truncate };
}

function compileValueMapRule<T>(
  rule: { path: string | readonly string[]; valueMap?: Record<string, T>; default?: T },
  errorPath: string,
  budget: { refs: number },
): CompiledValueMapRule<T> {
  const paths = compilePaths(rule.path, errorPath, budget);
  let valueMap: Map<string, T> | undefined;
  if (rule.valueMap !== undefined) {
    const entries = Object.entries(rule.valueMap);
    if (entries.length === 0 || entries.length > MAX_VALUE_MAP_ENTRIES) {
      throw new MappingCompileError(errorPath, "Invalid valueMap size");
    }
    valueMap = new Map(entries);
  }
  return {
    paths,
    ...(valueMap ? { valueMap } : {}),
    ...(rule.default !== undefined ? { defaultValue: rule.default } : {}),
  };
}

export function compileCallerMapping(mapping: CallerMappingConfig, basePath = "mapping"): CompiledCallerMapping {
  const budget = { refs: 0 };
  const title = compileTextRule(mapping.title, `${basePath}.title`, true, budget);
  const body = compileTextRule(mapping.body, `${basePath}.body`, true, budget);
  const eventKey = mapping.eventKey
    ? compileTextRule(mapping.eventKey, `${basePath}.eventKey`, false, budget)
    : undefined;
  const source = mapping.source
    ? compileValueMapRule(mapping.source, `${basePath}.source`, budget)
    : undefined;
  const occurredAt = mapping.occurredAt
    ? compilePaths(mapping.occurredAt.path, `${basePath}.occurredAt`, budget)
    : undefined;
  const severity = mapping.severity
    ? compileValueMapRule(mapping.severity, `${basePath}.severity`, budget)
    : undefined;
  const sensitive = mapping.sensitive
    ? compileValueMapRule(mapping.sensitive, `${basePath}.sensitive`, budget)
    : undefined;

  let tags: CompiledTagRule[] | undefined;
  if (mapping.tags) {
    tags = mapping.tags.map((rule, index) => {
      const rulePath = `${basePath}.tags[${index}]`;
      budget.refs += 1;
      if (budget.refs > MAX_TOTAL_PATH_REFS) {
        throw new MappingCompileError(rulePath, "Caller mapping exceeds maximum path references");
      }
      const path = compilePath(rule.path, rulePath);
      if ("format" in rule) {
        for (const key of rule.keys) {
          if (FORBIDDEN_SEGMENTS.has(key)) {
            throw new MappingCompileError(rulePath, "Forbidden tag key");
          }
        }
        return { kind: "key-value", path, keys: [...rule.keys] };
      }
      return { kind: "path", path };
    });
  }

  return {
    title,
    body,
    ...(eventKey ? { eventKey } : {}),
    ...(source ? { source } : {}),
    ...(occurredAt ? { occurredAt } : {}),
    ...(severity ? { severity } : {}),
    ...(sensitive ? { sensitive } : {}),
    ...(tags ? { tags } : {}),
  };
}

function readPath(root: Record<string, unknown>, path: CompiledPath): unknown {
  let current: unknown = root;
  for (const op of path) {
    if (current === null || current === undefined) return undefined;
    if (op.kind === "property") {
      if (typeof current !== "object" || Array.isArray(current)) return undefined;
      if (!Object.hasOwn(current, op.name)) return undefined;
      current = (current as Record<string, unknown>)[op.name];
    } else {
      if (!Array.isArray(current)) return undefined;
      if (op.index < 0 || op.index >= current.length) return undefined;
      current = current[op.index];
    }
  }
  return current;
}

function scalarToString(value: unknown, requireSafeInteger = false): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new MappingExecutionError("Non-finite numeric value");
    if (requireSafeInteger && (!Number.isInteger(value) || !Number.isSafeInteger(value))) {
      throw new MappingExecutionError("Unsafe numeric identifier");
    }
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new MappingExecutionError("Expected scalar value");
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let cut = maxUnits;
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return text.slice(0, cut);
}

/**
 * Truncate a string to at most `maxLength` UTF-16 code units without splitting
 * a surrogate pair, appending an ellipsis within the limit when truncated.
 */
export function truncateUtf16Safe(text: string, maxLength: number, forceEllipsis = false): string {
  if (!forceEllipsis && text.length <= maxLength) return text;
  if (maxLength <= 1) return sliceUtf16Safe(text, maxLength);
  return `${sliceUtf16Safe(text, maxLength - 1)}…`;
}

function evaluateTextRule(
  root: Record<string, unknown>,
  rule: CompiledTextRule,
  maxLength: number,
  requireSafeInteger = false,
): string | undefined {
  if (rule.kind === "paths") {
    for (const path of rule.paths) {
      const value = readPath(root, path);
      if (value === undefined || value === null) continue;
      const text = scalarToString(value, requireSafeInteger);
      if (text.trim().length === 0) continue;
      return rule.truncate ? truncateUtf16Safe(text.trim(), maxLength) : text;
    }
    return undefined;
  }

  // Template evaluation with bounded, surrogate-safe accumulation after skipping leading whitespace.
  const budget = maxLength + 1;
  let result = "";
  let seenNonWhitespace = false;
  let overflowed = false;

  for (const part of rule.parts) {
    let chunk: string;
    if (part.kind === "literal") {
      chunk = part.text;
    } else {
      const value = readPath(root, part.path);
      if (value === undefined || value === null) {
        throw new MappingExecutionError("Missing template reference");
      }
      chunk = scalarToString(value, requireSafeInteger);
      if (chunk.trim().length === 0) {
        throw new MappingExecutionError("Empty template reference");
      }
    }

    if (!seenNonWhitespace) {
      chunk = chunk.trimStart();
      if (chunk.length === 0) continue;
      seenNonWhitespace = true;
    }

    if (result.length + chunk.length > budget) {
      if (!rule.truncate) {
        throw new MappingExecutionError("Mapped text exceeds maximum length");
      }
      const remaining = Math.max(0, budget - result.length);
      result += sliceUtf16Safe(chunk, remaining);
      overflowed = true;
      break;
    }
    result += chunk;
  }

  const trimmed = result.trimEnd();
  if (trimmed.length === 0) return undefined;
  return rule.truncate ? truncateUtf16Safe(trimmed, maxLength, overflowed) : trimmed;
}

function extractFirstPresent(root: Record<string, unknown>, paths: readonly CompiledPath[]): unknown {
  for (const path of paths) {
    const value = readPath(root, path);
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function evaluateMappedEnum<T extends string>(
  root: Record<string, unknown>,
  rule: CompiledValueMapRule<T>,
): T | undefined {
  const value = extractFirstPresent(root, rule.paths);
  if (value === undefined) return rule.defaultValue;
  const key = scalarToString(value);
  if (rule.valueMap) {
    if (rule.valueMap.has(key)) return rule.valueMap.get(key)!;
    if (rule.defaultValue !== undefined) return rule.defaultValue;
    throw new MappingExecutionError("Unmapped enum value");
  }
  if (typeof value !== "string") {
    throw new MappingExecutionError("Expected string value");
  }
  return value as T;
}

function evaluateMappedBoolean(
  root: Record<string, unknown>,
  rule: CompiledValueMapRule<boolean>,
): boolean | undefined {
  const value = extractFirstPresent(root, rule.paths);
  if (value === undefined) return rule.defaultValue;
  if (rule.valueMap) {
    const key = scalarToString(value);
    if (rule.valueMap.has(key)) return rule.valueMap.get(key)!;
    if (rule.defaultValue !== undefined) return rule.defaultValue;
    throw new MappingExecutionError("Unmapped boolean value");
  }
  if (typeof value !== "boolean") {
    throw new MappingExecutionError("Expected boolean value");
  }
  return value;
}

function evaluateTags(root: Record<string, unknown>, rules: readonly CompiledTagRule[]): string[] {
  const tags: string[] = [];
  for (const rule of rules) {
    const value = readPath(root, rule.path);
    if (value === undefined || value === null) continue;
    if (rule.kind === "path") {
      if (typeof value === "string") {
        if (value.trim().length > 0) tags.push(value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item !== "string") throw new MappingExecutionError("Tag array must contain strings");
          if (item.trim().length > 0) tags.push(item);
        }
      } else {
        throw new MappingExecutionError("Tag path must resolve to string or string array");
      }
    } else {
      if (typeof value !== "object" || Array.isArray(value)) {
        throw new MappingExecutionError("Key-value tag path must resolve to an object");
      }
      const record = value as Record<string, unknown>;
      for (const key of rule.keys) {
        if (!Object.hasOwn(record, key)) continue;
        const entryValue = record[key];
        if (entryValue === undefined || entryValue === null) continue;
        const rendered = scalarToString(entryValue).trim();
        if (rendered.length > 0) {
          tags.push(`${key}=${rendered}`);
        }
      }
    }
  }
  return tags;
}

export function applyCallerMapping(raw: unknown, compiled: CompiledCallerMapping): MappedWireEvent {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MappingExecutionError("Webhook payload must be a JSON object");
  }
  const root = raw as Record<string, unknown>;

  const title = evaluateTextRule(root, compiled.title, MAX_TITLE_LENGTH);
  if (title === undefined) {
    throw new MappingExecutionError("Missing mapped title");
  }
  const body = evaluateTextRule(root, compiled.body, MAX_BODY_LENGTH);
  if (body === undefined) {
    throw new MappingExecutionError("Missing mapped body");
  }

  let eventKey: string | undefined;
  if (compiled.eventKey) {
    eventKey = evaluateTextRule(root, compiled.eventKey, 128, true);
    if (eventKey === undefined) {
      throw new MappingExecutionError("Missing mapped eventKey");
    }
  }

  const source = compiled.source ? evaluateMappedEnum(root, compiled.source) : undefined;

  let occurredAt: string | undefined;
  if (compiled.occurredAt) {
    const rawTime = extractFirstPresent(root, compiled.occurredAt);
    if (rawTime !== undefined) {
      if (typeof rawTime !== "string") {
        throw new MappingExecutionError("Mapped occurredAt must be an ISO datetime string");
      }
      occurredAt = rawTime;
    }
  }

  const severity = compiled.severity ? evaluateMappedEnum(root, compiled.severity) : undefined;
  const sensitive = compiled.sensitive ? evaluateMappedBoolean(root, compiled.sensitive) : undefined;
  const tags = compiled.tags ? evaluateTags(root, compiled.tags) : undefined;

  return {
    title,
    body,
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(occurredAt !== undefined ? { occurredAt } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(sensitive !== undefined ? { sensitive } : {}),
    ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
  };
}
