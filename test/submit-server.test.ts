import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createConnection } from 'node:net';
import test from 'node:test';
import { createAuthenticator, hashToken } from '../server/auth.ts';
import { parseNotifyConfig } from '../server/config.ts';
import { IngressLimiter } from '../server/ingress-limiter.ts';
import { HttpError, startSubmissionServer, type AuditLogEntry, type NotificationStatus } from '../server/submit-server.ts';

const tokenA = 'pn_svcA01.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tokenB = 'pn_svcB01.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const eventUuid = '11111111-1111-4111-8111-111111111111';

function makeAuth() {
  const config = parseNotifyConfig(
    { schemaVersion: 2 },
    {
      'service-a': { schemaVersion: 2, keys: [{ id: 'svcA01', tokenHash: hashToken(tokenA) }] },
      'service-b': {
        schemaVersion: 2,
        keys: [{ id: 'svcB01', tokenHash: hashToken(tokenB) }],
        policy: { allowAttachments: true },
      },
    },
  );
  return createAuthenticator(config);
}

async function withServer(
  run: (address: { host: string; port: number }, audits: AuditLogEntry[]) => Promise<void>,
  options: { ingressLimiter?: IngressLimiter } = {},
): Promise<void> {
  const audits: AuditLogEntry[] = [];
  const auth = makeAuth();
  const server = await startSubmissionServer({
    host: '127.0.0.1',
    port: 0,
    ingressLimiter: options.ingressLimiter,
    authenticate: (headers) => auth.authenticate(headers),
    onAudit: (entry) => audits.push(entry),
    submit: async (caller, input) => {
      if ((input as { deny?: boolean })?.deny) {
        throw new HttpError(403, 'Forbidden', 'forbidden_source');
      }
      return {
        id: eventUuid,
        status: 'accepted',
        acceptedAt: '2026-12-13T00:00:00Z',
        openedAt: null,
        // Extra properties that MUST be stripped by the explicit allowlist DTO
        ownerId: caller.id,
        body: 'private event body',
        attachmentData: 'private',
      } as unknown as NotificationStatus;
    },
    lookup: (caller, id) => id === eventUuid
      ? ({
        id,
        status: 'failed',
        acceptedAt: null,
        openedAt: null,
        ownerId: caller.id,
        body: 'private event body',
        base64: 'c2VjcmV0',
      } as unknown as NotificationStatus)
      : undefined,
  });
  try {
    await run(server.address, audits);
  } finally {
    await server.close();
  }
}

function send(address: { host: string; port: number }, method: string, path: string, options: {
  token?: string;
  rawHeaders?: Record<string, string | string[]>;
  body?: string;
  contentType?: string | null;
  chunked?: boolean;
} = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const body = options.body;
    const headers: Record<string, string | string[]> = {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(body !== undefined && options.contentType !== null
        ? { 'content-type': options.contentType ?? 'application/json' }
        : {}),
      ...(body !== undefined && !options.chunked && !options.rawHeaders?.['content-length']
        ? { 'content-length': String(Buffer.byteLength(body)) }
        : {}),
      ...(options.chunked ? { 'transfer-encoding': 'chunked' } : {}),
      ...(options.rawHeaders ?? {}),
    };
    const request = httpRequest({ host: address.host, port: address.port, method, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    request.on('error', reject);
    if (options.chunked && body !== undefined) {
      request.write(body);
      request.end();
    } else {
      request.end(body);
    }
  });
}

test('submission and lookup return only the fixed NotificationStatus allowlist DTO and security headers', async () => {
  await withServer(async (address) => {
    const submitted = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: JSON.stringify({ title: 'Alert' }),
    });
    assert.equal(submitted.status, 201);
    assert.equal(submitted.headers['x-content-type-options'], 'nosniff');
    assert.equal(submitted.headers['cache-control'], 'no-store');
    assert.deepEqual(submitted.body, {
      id: eventUuid,
      status: 'accepted',
      acceptedAt: '2026-12-13T00:00:00Z',
      openedAt: null,
    });

    const chunked = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: JSON.stringify({ title: 'Chunked' }),
      chunked: true,
    });
    assert.equal(chunked.status, 201);

    const fetched = await send(address, 'GET', `/v1/notifications/${eventUuid}`, { token: tokenB });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body, {
      id: eventUuid,
      status: 'failed',
      acceptedAt: null,
      openedAt: null,
    });
  });
});

test('enforces HTTP hardening: 401, 405, 411, 413 tiered limits, 415, 417, exact routes, and sanitized audit logs', async () => {
  await withServer(async (address, audits) => {
    const unauthorized = await send(address, 'GET', `/v1/notifications/${eventUuid}?leak=1`);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers['www-authenticate'], 'Bearer');
    assert.equal(unauthorized.headers['cache-control'], 'no-store');
    assert.equal(unauthorized.headers['x-content-type-options'], 'nosniff');
    assert.equal(unauthorized.headers.connection, 'close');
    assert.deepEqual(unauthorized.body, { error: 'Request could not be completed' });

    const duplicateAuth = await send(address, 'GET', `/v1/notifications/${eventUuid}`, {
      rawHeaders: { authorization: [`Bearer ${tokenA}`, `Bearer ${tokenB}`] },
    });
    assert.equal(duplicateAuth.status, 401);

    // Query string rejected with 400
    const queryRejected = await send(address, 'GET', `/v1/notifications/${eventUuid}?foo=bar`, { token: tokenA });
    assert.equal(queryRejected.status, 400);

    // Non-UUID status ID rejected with 404
    const nonUuid = await send(address, 'GET', '/v1/notifications/not-a-uuid', { token: tokenA });
    assert.equal(nonUuid.status, 404);

    // Expect: 100-continue rejected with 417
    const expectRejected = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      rawHeaders: { expect: '100-continue' },
      body: '{}',
    });
    assert.equal(expectRejected.status, 417);

    const wrongMethodSubmit = await send(address, 'GET', '/v1/notifications', { token: tokenA });
    assert.equal(wrongMethodSubmit.status, 405);
    assert.equal(wrongMethodSubmit.headers.allow, 'POST');

    const wrongMethodStatus = await send(address, 'POST', `/v1/notifications/${eventUuid}`, {
      token: tokenA,
      body: '{}',
    });
    assert.equal(wrongMethodStatus.status, 405);
    assert.equal(wrongMethodStatus.headers.allow, 'GET');

    const missingContentType = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      contentType: null,
      body: '{}',
    });
    assert.equal(missingContentType.status, 415);

    const dupContentEncoding = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      rawHeaders: { 'content-encoding': ['identity', 'identity'] },
      body: '{}',
    });
    assert.equal(dupContentEncoding.status, 415);

    const dupJsonKey = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: '{"title":"a","title":"b"}',
    });
    assert.equal(dupJsonKey.status, 400);

    const protoKey = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: '{"__proto__":{"admin":true}}',
    });
    assert.equal(protoKey.status, 400);

    // Tiered body limit: service-a has no allowAttachments -> 256 KiB cap
    const oversizedStandard = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: `{"data":"${'x'.repeat(260 * 1024)}"}`,
    });
    assert.equal(oversizedStandard.status, 413);
    assert.equal(oversizedStandard.body.code, 'payload_too_large');

    // service-b has allowAttachments: true -> accepts > 256 KiB
    const largerAttachmentPayload = await send(address, 'POST', '/v1/notifications', {
      token: tokenB,
      body: `{"data":"${'x'.repeat(260 * 1024)}"}`,
    });
    assert.equal(largerAttachmentPayload.status, 201);

    const forbidden = await send(address, 'POST', '/v1/notifications', {
      token: tokenA,
      body: JSON.stringify({ deny: true }),
    });
    assert.equal(forbidden.status, 403);
    assert.deepEqual(forbidden.body, { error: 'Request could not be completed', code: 'forbidden_source' });

    // Audit log checks: fixed route enum, canonical remoteAddress, no raw path/query/token
    assert.equal(audits.length, 3);
    assert.deepEqual(audits[0], {
      event: 'auth_failed',
      route: 'unknown',
      method: 'GET',
      status: 401,
      reason: 'missing_header',
      remoteAddress: '127.0.0.1',
    });
    assert.equal(audits[1]?.reason, 'duplicate_header');
    assert.deepEqual(audits[2], {
      event: 'authz_denied',
      route: 'submit',
      method: 'POST',
      status: 403,
      reason: 'forbidden_source',
      remoteAddress: '127.0.0.1',
      callerId: 'service-a',
      keyId: 'svcA01',
    });
  });
});

test('throttles repeated pre-auth failures with 429 ingress_rate_limited and refuses public bind hosts', async () => {
  const auth = makeAuth();
  await assert.rejects(
    startSubmissionServer({
      host: '0.0.0.0',
      port: 0,
      authenticate: (headers) => auth.authenticate(headers),
      submit: async () => ({ id: eventUuid, status: 'accepted', acceptedAt: null, openedAt: null }),
      lookup: () => undefined,
    }),
    /private IPv4 or IPv6/,
  );

  const limiter = new IngressLimiter({ maxAuthFailuresPerMinute: 2 });
  await withServer(async (address) => {
    assert.equal((await send(address, 'GET', `/v1/notifications/${eventUuid}`)).status, 401);
    assert.equal((await send(address, 'GET', `/v1/notifications/${eventUuid}`)).status, 401);
    const throttled = await send(address, 'GET', `/v1/notifications/${eventUuid}`, { token: tokenA });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.body.code, 'ingress_rate_limited');
    assert.equal(throttled.body.rateLimit, undefined);
    assert.equal(throttled.headers.connection, 'close');
  }, { ingressLimiter: limiter });
});

test('rejects POST without Content-Length or Transfer-Encoding with 411', async () => {
  await withServer(async (address) => {
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: address.host, port: address.port }, () => {
        socket.write(
          `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nAuthorization: Bearer ${tokenA}\r\nContent-Type: application/json\r\n\r\n`,
        );
      });
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    assert.match(rawResponse, /^HTTP\/1\.1 411 /);
    assert.match(rawResponse, /"code":"length_required"/);
  });
});

test('chunked submissions enforce the caller byte limit and reject declared trailers', async () => {
  await withServer(async (address) => {
    const post = (body: string, rawHeaders = {}) =>
      send(address, 'POST', '/v1/notifications', { token: tokenA, chunked: true, body, rawHeaders });
    const large = await post(JSON.stringify({ data: 'é'.repeat(128 * 1024) }));
    assert.equal(large.status, 413);
    assert.equal(large.body.code, 'payload_too_large');
    assert.equal(large.headers.connection, 'close');
    const trailer = await post('{}', { trailer: 'X-Extra' });
    assert.equal(trailer.status, 400);
    assert.equal(trailer.headers.connection, 'close');
    const lookup = await send(address, 'GET', '/v1/notifications/' + eventUuid, {
      token: tokenA, body: '{}',
    });
    assert.equal(lookup.status, 400);
    assert.equal((await post('{}')).status, 201);
  });
});
