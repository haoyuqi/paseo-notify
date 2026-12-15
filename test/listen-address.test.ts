import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeRemoteAddress, parsePrivateListenHost } from "../server/listen-address.ts";

test("allows private IPv4 and IPv6 literals and rejects public, wildcard, link-local, and hostnames", () => {
  const allowed: Array<[string, 4 | 6]> = [
    ["127.0.0.1", 4],
    ["127.255.255.254", 4],
    ["10.0.0.1", 4],
    ["172.16.0.1", 4],
    ["172.31.255.254", 4],
    ["192.168.1.10", 4],
    ["100.64.0.1", 4],
    ["100.127.255.254", 4],
    ["::1", 6],
    ["0:0:0:0:0:0:0:1", 6],
    ["fc00::1", 6],
    ["fd12:3456:789a::1", 6],
  ];
  for (const [host, family] of allowed) {
    assert.deepEqual(parsePrivateListenHost(host), { host, family }, `expected ${host} to be allowed`);
  }

  const rejected = [
    "",
    " 127.0.0.1",
    "127.0.0.1 ",
    "localhost",
    "example.com",
    "0.0.0.0",
    "::",
    "8.8.8.8",
    "1.1.1.1",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "169.254.169.254",
    "224.0.0.1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "2001:4860:4860::8888",
    "::ffff:127.0.0.1",
    "[::1]",
    "127.0.0.1:6766",
    "0127.0.0.1",
  ];
  for (const host of rejected) {
    assert.equal(parsePrivateListenHost(host), undefined, `expected ${host} to be rejected`);
  }
});

test("normalizes IPv4-mapped IPv6 and zoned remote addresses", () => {
  assert.equal(normalizeRemoteAddress("::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeRemoteAddress("::FFFF:192.168.1.5"), "192.168.1.5");
  assert.equal(normalizeRemoteAddress("::1"), "::1");
  assert.equal(normalizeRemoteAddress("fe80::1%eth0"), "fe80::1");
  assert.equal(normalizeRemoteAddress(undefined), "unknown");
});
