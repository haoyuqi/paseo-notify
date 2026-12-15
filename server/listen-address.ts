import { isIP } from "node:net";

export const DEFAULT_LISTEN_HOST = "127.0.0.1";
export const DEFAULT_LISTEN_PORT = 6766;

export interface ParsedListenHost {
  readonly host: string;
  readonly family: 4 | 6;
}

function parseIpv4(host: string): number | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isAllowedPrivateIpv4(ipv4: number): boolean {
  const a = (ipv4 >>> 24) & 0xff;
  const b = (ipv4 >>> 16) & 0xff;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  // 100.64.0.0/10 (RFC 6598 / CGNAT / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv6Groups(host: string): number[] | undefined {
  // Reject IPv4-mapped / embedded IPv4 forms in config input for simplicity and safety.
  if (host.includes(".")) return undefined;
  if (host.includes("%") || host.includes("[") || host.includes("]")) return undefined;

  const halves = host.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return undefined;
      groups.push(parseInt(token, 16));
    }
    return groups;
  };

  const left = parseSide(halves[0]!);
  if (!left) return undefined;

  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }

  const right = parseSide(halves[1]!);
  if (!right) return undefined;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isAllowedPrivateIpv6(groups: readonly number[]): boolean {
  // ::1 (loopback)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  ) {
    return true;
  }
  // fc00::/7 (RFC 4193 ULA: 0xfc00..0xfdff)
  if ((groups[0]! & 0xfe00) === 0xfc00) {
    return true;
  }
  return false;
}

/**
 * Validate a listen host literal strictly as a private IPv4 or IPv6 address.
 * Rejects hostnames, wildcards (0.0.0.0 / ::), link-local, multicast, public IPs,
 * IPv4-mapped IPv6 literals, whitespace, brackets, and zone IDs.
 */
export function parsePrivateListenHost(rawHost: string): ParsedListenHost | undefined {
  if (rawHost !== rawHost.trim() || rawHost.length === 0 || rawHost.includes("%")) {
    return undefined;
  }
  const family = isIP(rawHost);
  if (family === 4) {
    const parsed = parseIpv4(rawHost);
    if (parsed === undefined || !isAllowedPrivateIpv4(parsed)) return undefined;
    return { host: rawHost, family: 4 };
  }
  if (family === 6) {
    const groups = parseIpv6Groups(rawHost);
    if (!groups || !isAllowedPrivateIpv6(groups)) return undefined;
    return { host: rawHost, family: 6 };
  }
  return undefined;
}

/**
 * Normalize a socket remoteAddress for rate limiting and audit logs.
 * Strips IPv4-mapped IPv6 prefix (`::ffff:127.0.0.1` -> `127.0.0.1`) and zone IDs.
 */
export function normalizeRemoteAddress(remoteAddress: string | undefined): string {
  if (!remoteAddress) return "unknown";
  const withoutZone = remoteAddress.split("%", 1)[0]!.trim().toLowerCase();
  if (withoutZone.startsWith("::ffff:")) {
    const embedded = withoutZone.slice("::ffff:".length);
    if (isIP(embedded) === 4) return embedded;
  }
  return withoutZone || "unknown";
}
