import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthenticator, hashToken } from "../server/auth.ts";
import type { NotifyConfig } from "../server/config.ts";

const token1 = "pn_rot001.1111111111111111111111111111111111111111111";
const token2 = "pn_rot002.2222222222222222222222222222222222222222222";
const revokedToken = "pn_rev001.3333333333333333333333333333333333333333333";
const expiringToken = "pn_exp001.4444444444444444444444444444444444444444444";
const disabledToken = "pn_dis001.5555555555555555555555555555555555555555555";

const config: NotifyConfig = {
  schemaVersion: 1,
  callers: {
    "backup-job": {
      enabled: true,
      keys: [
        { id: "rot001", tokenHash: hashToken(token1) },
        { id: "rot002", tokenHash: hashToken(token2) },
        { id: "rev001", tokenHash: hashToken(revokedToken), revokedAt: "2026-01-01T00:00:00Z" },
        { id: "exp001", tokenHash: hashToken(expiringToken), expiresAt: "2026-06-01T00:00:00Z" },
      ],
    },
    "disabled-job": {
      enabled: false,
      keys: [
        { id: "dis001", tokenHash: hashToken(disabledToken) },
      ],
    },
  },
};

test("supports multi-key rotation under the same caller identity", () => {
  const auth = createAuthenticator(config);
  const first = auth.authenticate([`Bearer ${token1}`]);
  const second = auth.authenticate([`bearer ${token2}`]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    assert.equal(first.caller.id, "backup-job");
    assert.equal(first.caller.keyId, "rot001");
    assert.equal(second.caller.id, "backup-job");
    assert.equal(second.caller.keyId, "rot002");
  }
});

test("rejects missing, duplicate, malformed, unknown, wrong-secret, disabled, revoked, and expired credentials", () => {
  const auth = createAuthenticator(config);

  assert.deepEqual(auth.authenticate(undefined), { ok: false, reason: "missing_header" });
  assert.deepEqual(auth.authenticate([]), { ok: false, reason: "missing_header" });
  assert.deepEqual(auth.authenticate([`Bearer ${token1}`, `Bearer ${token2}`]), {
    ok: false, reason: "duplicate_header",
  });
  assert.deepEqual(auth.authenticate([`Basic ${token1}`]), { ok: false, reason: "malformed_header" });
  assert.deepEqual(auth.authenticate(["Bearer legacy_plain_token_without_prefix_123456"]), {
    ok: false, reason: "malformed_token",
  });

  // Unknown keyId must NOT echo keyId or callerId
  const unknown = auth.authenticate(["Bearer pn_unk001.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  assert.deepEqual(unknown, { ok: false, reason: "unknown_key" });

  // Known keyId with wrong secret records keyId only (identity not proven)
  const wrongSecret = auth.authenticate(["Bearer pn_rot001.zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"]);
  assert.deepEqual(wrongSecret, { ok: false, reason: "invalid_secret", keyId: "rot001" });

  // Disabled caller
  assert.deepEqual(auth.authenticate([`Bearer ${disabledToken}`]), {
    ok: false, reason: "caller_disabled", callerId: "disabled-job", keyId: "dis001",
  });

  // Revoked key (revokedAt present = immediately revoked regardless of timestamp)
  assert.deepEqual(auth.authenticate([`Bearer ${revokedToken}`], Date.parse("2025-01-01T00:00:00Z")), {
    ok: false, reason: "key_revoked", callerId: "backup-job", keyId: "rev001",
  });

  // Expiring key: valid before expiresAt, rejected at and after expiresAt
  const beforeExpiry = auth.authenticate([`Bearer ${expiringToken}`], Date.parse("2026-05-31T23:59:59Z"));
  assert.equal(beforeExpiry.ok, true);
  assert.deepEqual(auth.authenticate([`Bearer ${expiringToken}`], Date.parse("2026-06-01T00:00:00Z")), {
    ok: false, reason: "key_expired", callerId: "backup-job", keyId: "exp001",
  });
});
