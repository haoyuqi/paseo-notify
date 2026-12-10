import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startSubmissionServer } from '../server/submit-server.ts';

const tokenA = 'service-a-secret-token';
const tokenB = 'service-b-secret-token';

async function withServer(run: (socketPath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-submit-server-'));
  const socketPath = join(directory, 'notify.sock');
  let server: Awaited<ReturnType<typeof startSubmissionServer>> | undefined;
  try {
    server = await startSubmissionServer({
      socketPath,
      tokens: { 'service-a': tokenA, 'service-b': tokenB },
      submit: async (owner, input) => ({ id: 'notice-1', ownerId: owner, input, attachmentData: 'private' }),
      lookup: (owner, id) => id === 'notice-1'
        ? { id, ownerId: owner, body: 'private event body', base64: 'c2VjcmV0', status: 'queued' }
        : undefined,
    });
    await run(socketPath);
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
  body?: string;
  contentType?: string;
} = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath,
      method,
      path,
      headers: {
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body !== undefined ? { 'content-type': options.contentType ?? 'application/json' } : {}),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      }));
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

test('submission and lookup use the owner from the bearer token and return safe DTOs', async () => {
  await withServer(async (socketPath) => {
    const submitted = await send(socketPath, 'POST', '/v1/notifications', {
      token: tokenA,
      body: JSON.stringify({ title: 'Alert', attachment: { base64: 'Zm9v' } }),
    });
    assert.equal(submitted.status, 201);
    assert.deepEqual(submitted.body, {
      id: 'notice-1',
      input: { title: 'Alert', attachment: {} },
    });

    const fetched = await send(socketPath, 'GET', '/v1/notifications/notice-1', { token: tokenB });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body, { id: 'notice-1', body: 'private event body', status: 'queued' });
  });
});

test('authentication, malformed requests, oversized bodies, and missing IDs have generic errors', async () => {
  await withServer(async (socketPath) => {
    const unauthorized = await send(socketPath, 'GET', '/v1/notifications/notice-1');
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(unauthorized.body, { error: 'Request could not be completed' });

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

    const missing = await send(socketPath, 'GET', '/v1/notifications/not-found', { token: tokenA });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'Request could not be completed' });
  });
});

test('socket is private and close removes its socket without following another path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-submit-server-'));
  const socketPath = join(directory, 'notify.sock');
  const server = await startSubmissionServer({
    socketPath,
    tokens: { owner: tokenA },
    submit: async () => ({ id: 'id' }),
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
  }
});

test('recovers a stale socket only in a private owned directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-stale-socket-'));
  const socketPath = join(directory, 'notify.sock');
  try {
    await createStaleSocket(socketPath);
    assert.ok((await lstat(socketPath)).isSocket());

    const server = await startSubmissionServer({
      socketPath,
      tokens: { owner: tokenA },
      submit: async () => ({ id: 'id' }),
      lookup: () => undefined,
    });
    await server.close();
    await assert.rejects(lstat(socketPath));

    await createStaleSocket(socketPath);
    await chmod(directory, 0o755);
    await assert.rejects(startSubmissionServer({
      socketPath,
      tokens: { owner: tokenA },
      submit: async () => ({ id: 'id' }),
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
  const live = await startSubmissionServer({
    socketPath: livePath,
    tokens: { owner: tokenA },
    submit: async () => ({ id: 'id' }),
    lookup: () => undefined,
  });
  try {
    await assert.rejects(startSubmissionServer({
      socketPath: livePath,
      tokens: { owner: tokenA },
      submit: async () => ({ id: 'id' }),
      lookup: () => undefined,
    }));
    await writeFile(filePath, 'keep');
    await symlink(filePath, linkPath);
    for (const unsafePath of [filePath, linkPath]) {
      await assert.rejects(startSubmissionServer({
        socketPath: unsafePath,
        tokens: { owner: tokenA },
        submit: async () => ({ id: 'id' }),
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
