import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuthenticator, hashToken } from '../server/auth.ts';
import type { NotifyConfig } from '../server/config.ts';
import { HttpError, startSubmissionServer, type AuditLogEntry, type NotificationStatus } from '../server/submit-server.ts';

const tokenA = 'pn_svcA01.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tokenB = 'pn_svcB01.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeAuth() {
  const config: NotifyConfig = {
    schemaVersion: 1,
    callers: {
      'service-a': { keys: [{ id: 'svcA01', tokenHash: hashToken(tokenA) }] },
      'service-b': { keys: [{ id: 'svcB01', tokenHash: hashToken(tokenB) }] },
    },
  };
  return createAuthenticator(config);
}

async function withServer(
  run: (socketPath: string, audits: AuditLogEntry[]) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-submit-server-'));
  const socketPath = join(directory, 'notify.sock');
  const audits: AuditLogEntry[] = [];
  const auth = makeAuth();
  let server: Awaited<ReturnType<typeof startSubmissionServer>> | undefined;
  try {
    server = await startSubmissionServer({
      socketPath,
      authenticate: (headers) => auth.authenticate(headers),
      onAudit: (entry) => audits.push(entry),
      submit: async (caller, input) => {
        if ((input as { deny?: boolean })?.deny) {
          throw new HttpError(403, 'Forbidden', 'forbidden_source');
        }
        return {
          id: 'notice-1',
          status: 'accepted',
          acceptedAt: '2026-12-13T00:00:00Z',
          openedAt: null,
          // Extra properties that MUST be stripped by the explicit allowlist DTO
          ownerId: caller.id,
          body: 'private event body',
          attachmentData: 'private',
        } as unknown as NotificationStatus;
      },
      lookup: (caller, id) => id === 'notice-1'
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
    await run(socketPath, audits);
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function createStaleSocket(socketPath: string): Promise<void> {
  const child = spawn(process.execPath, ['-e', [
    "const net = require('node:net');",
    'const server = net.createServer();',
    "server.listen(process.argv[1], () => { console.log('ready');",
    "process.stdin.once('data', () => process.exit(0)); });",
  ].join(' '), socketPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('ready')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) reject(new Error('Socket fixture process failed'));
    });
  });
  child.stdin.end('close');
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Socket fixture process failed')));
  });
}

function send(socketPath: string, method: string, path: string, options: {
  token?: string;
  rawHeaders?: Record<string, string | string[]>;
  body?: string;
  contentType?: string | null;
} = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | string[]> = {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined && options.contentType !== null
        ? { 'content-type': options.contentType ?? 'application/json' }
        : {}),
      ...(options.rawHeaders ?? {}),
    };
    const request = httpRequest({ socketPath, method, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

test('submission and lookup return only the fixed NotificationStatus allowlist DTO', async () => {
  await withServer(async (socketPath) => {
    const submitted = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      body: JSON.stringify({ title: 'Alert' }),
    });
    assert.equal(submitted.status, 201);
    assert.deepEqual(submitted.body, {
      id: 'notice-1',
      status: 'accepted',
      acceptedAt: '2026-12-13T00:00:00Z',
      openedAt: null,
    });

    const fetched = await send(socketPath, 'GET', '/v1/notifications/notice-1', { token: tokenB });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body, {
      id: 'notice-1',
      status: 'failed',
      acceptedAt: null,
      openedAt: null,
    });
  });
});

test('enforces 401 with WWW-Authenticate, 405 with Allow, 415, duplicate JSON keys, 413, and sanitized audit logs', async () => {
  await withServer(async (socketPath, audits) => {
    const unauthorized = await send(socketPath, 'GET', '/v1/notifications/secret-id?leak=1');
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers['www-authenticate'], 'Bearer');
    assert.equal(unauthorized.headers['cache-control'], 'no-store');
    assert.deepEqual(unauthorized.body, { error: 'Request could not be completed' });

    const duplicateAuth = await send(socketPath, 'GET', '/v1/notifications/notice-1', {
      rawHeaders: { authorization: [`Bearer ${tokenA}`, `Bearer ${tokenB}`] },
    });
    assert.equal(duplicateAuth.status, 401);

    const wrongMethodSubmit = await send(socketPath, 'GET', '/v1/notifications', { token: tokenA });
    assert.equal(wrongMethodSubmit.status, 405);
    assert.equal(wrongMethodSubmit.headers.allow, 'POST');

    const wrongMethodStatus = await send(socketPath, 'POST', '/v1/notifications/notice-1', {
      token: tokenA,
      body: '{}',
    });
    assert.equal(wrongMethodStatus.status, 405);
    assert.equal(wrongMethodStatus.headers.allow, 'GET');

    const missingContentType = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      contentType: null,
      body: '{}',
    });
    assert.equal(missingContentType.status, 415);

    const wrongContentType = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      contentType: 'text/plain',
      body: '{}',
    });
    assert.equal(wrongContentType.status, 415);

    const dupContentType = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      contentType: null,
      rawHeaders: { 'content-type': ['application/json', 'application/json'] },
      body: '{}',
    });
    assert.equal(dupContentType.status, 415);

    const dupContentEncoding = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      rawHeaders: { 'content-encoding': ['identity', 'identity'] },
      body: '{}',
    });
    assert.equal(dupContentEncoding.status, 415);

    const dupJsonKey = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      body: '{"title":"a","title":"b"}',
    });
    assert.equal(dupJsonKey.status, 400);

    const protoKey = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      body: '{"__proto__":{"admin":true}}',
    });
    assert.equal(protoKey.status, 400);

    const malformed = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA, body: '{bad',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, { error: 'Request could not be completed' });

    const oversized = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA, body: `{"data":"${'x'.repeat(12 * 1024 * 1024)}"}`,
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(oversized.body, { error: 'Request could not be completed' });

    const forbidden = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA, body: JSON.stringify({ deny: true }),
    });
    assert.equal(forbidden.status, 403);
    assert.deepEqual(forbidden.body, { error: 'Request could not be completed', code: 'forbidden_source' });

    const missing = await send(socketPath, 'GET', '/v1/notifications/not-found', { token: tokenA });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'Request could not be completed' });

    // Audit log checks: fixed route enum, no raw path/query/token
    assert.equal(audits.length, 3);
    assert.deepEqual(audits[0], {
      event: 'auth_failed',
      route: 'status',
      method: 'GET',
      status: 401,
      reason: 'missing_header',
    });
    assert.equal(audits[1]?.reason, 'duplicate_header');
    assert.deepEqual(audits[2], {
      event: 'authz_denied',
      route: 'submit',
      method: 'POST',
      status: 403,
      reason: 'forbidden_source',
      callerId: 'service-a',
      keyId: 'svcA01',
    });
  });
});

test('socket is private, refuses non-private parent directory on fresh start, and cleans up safely', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-submit-server-'));
  const sharedDirectory = await mkdtemp(join(tmpdir(), 'paseo-shared-sock-'));
  await chmod(sharedDirectory, 0o755);
  const socketPath = join(directory, 'notify.sock');
  const auth = makeAuth();
  const noopSubmit = async (): Promise<NotificationStatus> => ({
    id: 'id', status: 'accepted', acceptedAt: null, openedAt: null,
  });

  await assert.rejects(startSubmissionServer({
    socketPath: join(sharedDirectory, 'notify.sock'),
    authenticate: (headers) => auth.authenticate(headers),
    submit: noopSubmit,
    lookup: () => undefined,
  }), /private and owned/);

  const server = await startSubmissionServer({
    socketPath,
    authenticate: (headers) => auth.authenticate(headers),
    submit: noopSubmit,
    lookup: () => undefined,
  });
  try {
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    const socket = createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.destroy();
    await server.close();
    await assert.rejects(readFile(socketPath));
    await server.close();
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
    await rm(sharedDirectory, { recursive: true, force: true });
  }
});

test('recovers a stale socket only in a private owned directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-stale-socket-'));
  const socketPath = join(directory, 'notify.sock');
  const auth = makeAuth();
  const noopSubmit = async (): Promise<NotificationStatus> => ({
    id: 'id', status: 'accepted', acceptedAt: null, openedAt: null,
  });
  try {
    await createStaleSocket(socketPath);
    assert.ok((await lstat(socketPath)).isSocket());

    const server = await startSubmissionServer({
      socketPath,
      authenticate: (headers) => auth.authenticate(headers),
      submit: noopSubmit,
      lookup: () => undefined,
    });
    await server.close();
    await assert.rejects(lstat(socketPath));

    await createStaleSocket(socketPath);
    await chmod(directory, 0o755);
    await assert.rejects(startSubmissionServer({
      socketPath,
      authenticate: (headers) => auth.authenticate(headers),
      submit: noopSubmit,
      lookup: () => undefined,
    }));
    assert.ok((await lstat(socketPath)).isSocket());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('refuses live sockets, regular files, and symlinks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-refuse-socket-'));
  const livePath = join(directory, 'live.sock');
  const filePath = join(directory, 'regular.sock');
  const linkPath = join(directory, 'link.sock');
  const auth = makeAuth();
  const noopSubmit = async (): Promise<NotificationStatus> => ({
    id: 'id', status: 'accepted', acceptedAt: null, openedAt: null,
  });
  const live = await startSubmissionServer({
    socketPath: livePath,
    authenticate: (headers) => auth.authenticate(headers),
    submit: noopSubmit,
    lookup: () => undefined,
  });
  try {
    await assert.rejects(startSubmissionServer({
      socketPath: livePath,
      authenticate: (headers) => auth.authenticate(headers),
      submit: noopSubmit,
      lookup: () => undefined,
    }));
    await writeFile(filePath, 'keep');
    await symlink(filePath, linkPath);
    for (const unsafePath of [filePath, linkPath]) {
      await assert.rejects(startSubmissionServer({
        socketPath: unsafePath,
        authenticate: (headers) => auth.authenticate(headers),
        submit: noopSubmit,
        lookup: () => undefined,
      }));
    }
    assert.equal(await readFile(filePath, 'utf8'), 'keep');
    assert.ok((await lstat(linkPath)).isSymbolicLink());
  } finally {
    await live.close();
    await rm(directory, { recursive: true, force: true });
  }
});
