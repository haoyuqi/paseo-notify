import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTACHMENT_MAX_BODY_BYTES,
  createAuthenticator,
  hashToken,
  MAPPING_MAX_BODY_BYTES,
  STANDARD_MAX_BODY_BYTES,
} from "../server/auth.ts";
import { parseNotifyConfig } from "../server/config.ts";

const token1 = "pn_rot001.1111111111111111111111111111111111111111111";
const token2 = "pn_rot002.2222222222222222222222222222222222222222222";
const revokedToken = "pn_rev001.3333333333333333333333333333333333333333333";
const expiringToken = "pn_exp001.4444444444444444444444444444444444444444444";
const disabledToken = "pn_dis001.5555555555555555555555555555555555555555555";
const attachToken = "pn_att001.6666666666666666666666666666666666666666666";
const mapToken = "pn_map001.7777777777777777777777777777777777777777777";

const config = parseNotifyConfig(
  { schemaVersion: 2 },
  {
    "backup-job": {
      schemaVersion: 2,
      enabled: true,
      keys: [
        { id: "rot001", tokenHash: hashToken(token1) },
        { id: "rot002", tokenHash: hashToken(token2) },
        { id: "rev001", tokenHash: hashToken(revokedToken), revokedAt: "2026-01-01T00:00:00Z" },
        { id: "exp001", tokenHash: hashToken(expiringToken), expiresAt: "2026-06-01T00:00:00Z" },
      ],
    },
    "disabled-job": {
      schemaVersion: 2,
      enabled: false,
      keys: [{ id: "dis001", tokenHash: hashToken(disabledToken) }],
    },
    "attach-job": {
      schemaVersion: 2,
      keys: [{ id: "att001", tokenHash: hashToken(attachToken) }],
      policy: { allowAttachments: true },
    },
    "pdf-only-job": {
      schemaVersion: 2,
      keys: [{ id: "pdf001", tokenHash: hashToken("pn_pdf001.8888888888888888888888888888888888888888888") }],
      policy: { allowedAttachmentTypes: ["application/pdf"] },
    },
    "webhook-job": {
      schemaVersion: 2,
      keys: [{ id: "map001", tokenHash: hashToken(mapToken) }],
      mapping: { title: { path: "title" }, body: { path: "body" } },
    },
  },
);

test("supports multi-key rotation and assigns tiered body limits per caller", () => {
  const auth = createAuthenticator(config);
  const first = auth.authenticate([`Bearer ${token1}`]);
  const second = auth.authenticate([`bearer ${token2}`]);
  const attach = auth.authenticate([`Bearer ${attachToken}`]);
  const pdfOnly = auth.authenticate(["Bearer pn_pdf001.8888888888888888888888888888888888888888888"]);
  const mapped = auth.authenticate([`Bearer ${mapToken}`]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(attach.ok, true);
  assert.equal(pdfOnly.ok, true);
  assert.equal(mapped.ok, true);
  if (first.ok && second.ok && attach.ok && pdfOnly.ok && mapped.ok) {
    assert.equal(first.caller.id, "backup-job");
    assert.equal(first.caller.keyId, "rot001");
    assert.equal(first.caller.maxBodyBytes, STANDARD_MAX_BODY_BYTES);
    assert.deepEqual(first.caller.policy.allowedAttachmentTypes, []);
    assert.equal(second.caller.id, "backup-job");
    assert.equal(second.caller.keyId, "rot002");
    assert.equal(attach.caller.maxBodyBytes, ATTACHMENT_MAX_BODY_BYTES);
    assert.deepEqual(attach.caller.policy.allowedAttachmentTypes, ["image/png", "image/jpeg", "application/pdf"]);
    assert.equal(pdfOnly.caller.maxBodyBytes, ATTACHMENT_MAX_BODY_BYTES);
    assert.deepEqual(pdfOnly.caller.policy.allowedAttachmentTypes, ["application/pdf"]);
    assert.equal(mapped.caller.maxBodyBytes, MAPPING_MAX_BODY_BYTES);
    assert.ok(mapped.caller.mapping);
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
