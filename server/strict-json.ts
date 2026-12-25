export class StrictJsonError extends Error {
  readonly kind: "invalid_json" | "duplicate_key" | "forbidden_key";

  constructor(kind: "invalid_json" | "duplicate_key" | "forbidden_key") {
    super(
      kind === "duplicate_key"
        ? "Duplicate JSON key"
        : kind === "forbidden_key"
          ? "Forbidden JSON key"
          : "Invalid JSON",
    );
    this.name = "StrictJsonError";
    this.kind = kind;
  }
}

const MAX_JSON_DEPTH = 32;

/**
 * Parse JSON while rejecting duplicate object member names and "__proto__"
 * keys at every nesting level. Only object keys are decoded during scanning
 * to avoid double-allocating large string values (such as base64 attachments).
 */
export function parseStrictJson(raw: string): unknown {
  let index = 0;
  const length = raw.length;

  function skipWhitespace(): void {
    while (index < length) {
      const code = raw.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index++;
      else break;
    }
  }

  function scanString(decode: boolean): string {
    if (raw.charCodeAt(index) !== 0x22) throw new StrictJsonError("invalid_json");
    const start = index;
    index++;
    let hasEscape = false;
    while (index < length) {
      const code = raw.charCodeAt(index);
      if (code === 0x22) {
        index++;
        if (!decode) return "";
        if (!hasEscape) return raw.slice(start + 1, index - 1);
        try {
          return JSON.parse(raw.slice(start, index)) as string;
        } catch {
          throw new StrictJsonError("invalid_json");
        }
      }
      if (code === 0x5c) {
        hasEscape = true;
        index += 2;
        if (index > length) throw new StrictJsonError("invalid_json");
        continue;
      }
      if (code < 0x20) throw new StrictJsonError("invalid_json");
      index++;
    }
    throw new StrictJsonError("invalid_json");
  }

  function scanLiteral(expected: string): void {
    if (!raw.startsWith(expected, index)) throw new StrictJsonError("invalid_json");
    index += expected.length;
  }

  function scanNumber(): void {
    const start = index;
    if (raw.charCodeAt(index) === 0x2d) index++;
    if (index >= length) throw new StrictJsonError("invalid_json");
    if (raw.charCodeAt(index) === 0x30) {
      index++;
    } else if (raw.charCodeAt(index) >= 0x31 && raw.charCodeAt(index) <= 0x39) {
      while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) index++;
    } else {
      throw new StrictJsonError("invalid_json");
    }
    if (raw.charCodeAt(index) === 0x2e) {
      index++;
      const fracStart = index;
      while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) index++;
      if (index === fracStart) throw new StrictJsonError("invalid_json");
    }
    const exp = raw.charCodeAt(index);
    if (exp === 0x65 || exp === 0x45) {
      index++;
      const sign = raw.charCodeAt(index);
      if (sign === 0x2b || sign === 0x2d) index++;
      const expStart = index;
      while (index < length && raw.charCodeAt(index) >= 0x30 && raw.charCodeAt(index) <= 0x39) index++;
      if (index === expStart) throw new StrictJsonError("invalid_json");
    }
    if (index === start) throw new StrictJsonError("invalid_json");
  }

  function scanValue(depth: number): void {
    if (depth > MAX_JSON_DEPTH) throw new StrictJsonError("invalid_json");
    skipWhitespace();
    if (index >= length) throw new StrictJsonError("invalid_json");
    const code = raw.charCodeAt(index);
    if (code === 0x7b) {
      index++;
      skipWhitespace();
      if (raw.charCodeAt(index) === 0x7d) {
        index++;
        return;
      }
      const keys = new Set<string>();
      for (;;) {
        skipWhitespace();
        const key = scanString(true);
        if (key === "__proto__") throw new StrictJsonError("forbidden_key");
        if (keys.has(key)) throw new StrictJsonError("duplicate_key");
        keys.add(key);
        skipWhitespace();
        if (raw.charCodeAt(index) !== 0x3a) throw new StrictJsonError("invalid_json");
        index++;
        scanValue(depth + 1);
        skipWhitespace();
        const sep = raw.charCodeAt(index);
        if (sep === 0x2c) {
          index++;
          continue;
        }
        if (sep === 0x7d) {
          index++;
          return;
        }
        throw new StrictJsonError("invalid_json");
      }
    }
    if (code === 0x5b) {
      index++;
      skipWhitespace();
      if (raw.charCodeAt(index) === 0x5d) {
        index++;
        return;
      }
      for (;;) {
        scanValue(depth + 1);
        skipWhitespace();
        const sep = raw.charCodeAt(index);
        if (sep === 0x2c) {
          index++;
          continue;
        }
        if (sep === 0x5d) {
          index++;
          return;
        }
        throw new StrictJsonError("invalid_json");
      }
    }
    if (code === 0x22) {
      scanString(false);
      return;
    }
    if (code === 0x74) {
      scanLiteral("true");
      return;
    }
    if (code === 0x66) {
      scanLiteral("false");
      return;
    }
    if (code === 0x6e) {
      scanLiteral("null");
      return;
    }
    if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      scanNumber();
      return;
    }
    throw new StrictJsonError("invalid_json");
  }

  scanValue(0);
  skipWhitespace();
  if (index !== length) throw new StrictJsonError("invalid_json");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new StrictJsonError("invalid_json");
  }
}
