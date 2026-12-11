import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const GENERIC_ERROR = 'Request could not be completed';

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export interface SubmissionServerOptions {
  socketPath: string;
  tokens: Record<string, string>;
  submit(owner: string, input: unknown): Promise<unknown>;
  lookup(owner: string, id: string): unknown | undefined;
}

function safeDto(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(safeDto);
  const record = value as Record<string, unknown>;
  const dto: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (/^(ownerId|owner|idempotencyKey|attachmentData|base64)$/i.test(key)) continue;
    dto[key] = safeDto(item);
  }
  return dto;
}

function bearerOwner(header: string | undefined, tokens: Record<string, string>): string | undefined {
  const match = header?.match(/^Bearer ([^\s]+)$/i);
  const supplied = Buffer.from(match?.[1] ?? '', 'utf8');
  let owner: string | undefined;
  for (const [candidate, token] of Object.entries(tokens)) {
    const expected = Buffer.from(token, 'utf8');
    const equal = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    if (equal) owner = candidate;
  }
  return owner;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  response.end(payload);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const rawLength = request.headers['content-length'];
  if (rawLength && (!/^\d+$/.test(rawLength) || Number(rawLength) > MAX_BODY_BYTES)) {
    throw new HttpError(413, GENERIC_ERROR);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, GENERIC_ERROR);
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, GENERIC_ERROR);
  }
}

function respondError(response: ServerResponse, error: unknown): void {
  const status = error instanceof HttpError ? error.status : 500;
  const code = error instanceof HttpError ? error.code : undefined;
  send(response, status, { error: GENERIC_ERROR, code });
}

async function isPrivateOwnedDirectory(path: string, uid: number): Promise<boolean> {
  const directory = await lstat(dirname(path)).catch(() => undefined);
  return Boolean(directory?.isDirectory() && !directory.isSymbolicLink()
    && directory.uid === uid && (directory.mode & 0o077) === 0);
}

async function recoverStaleSocket(path: string, observed: Awaited<ReturnType<typeof lstat>>): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined || !observed.isSocket() || observed.uid !== uid
    || !(await isPrivateOwnedDirectory(path, uid))) return false;

  const connectionResult = await new Promise<'connected' | 'refused' | 'other'>((resolve) => {
    const connection = createConnection(path);
    connection.once('connect', () => {
      connection.destroy();
      resolve('connected');
    });
    connection.once('error', (error: NodeJS.ErrnoException) => {
      connection.destroy();
      resolve(error.code === 'ECONNREFUSED' ? 'refused' : 'other');
    });
  });
  if (connectionResult !== 'refused') return false;

  // Recheck both the containing directory and socket inode after the failed connect.
  if (!(await isPrivateOwnedDirectory(path, uid))) return false;
  const current = await lstat(path).catch(() => undefined);
  if (!current) return true;
  if (!current.isSocket() || current.uid !== uid || current.dev !== observed.dev || current.ino !== observed.ino) {
    return false;
  }
  await unlink(path);
  return true;
}

export async function startSubmissionServer(options: SubmissionServerOptions): Promise<{ close(): Promise<void> }> {
  // Resolve the native unlink helper without exposing filesystem errors to clients.
  const server = createServer((request, response) => {
    void (async () => {
      const owner = bearerOwner(request.headers.authorization, options.tokens);
      if (!owner) throw new HttpError(401, GENERIC_ERROR);

      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method === 'POST' && url.pathname === '/v1/notifications') {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
          throw new HttpError(400, GENERIC_ERROR);
        }
        const input = await readJson(request);
        const result = await options.submit(owner, input);
        send(response, 201, safeDto(result));
        return;
      }
      const found = request.method === 'GET' && url.pathname.match(/^\/v1\/notifications\/([^/]+)$/);
      if (found) {
        let id: string;
        try { id = decodeURIComponent(found[1]!); } catch { throw new HttpError(404, GENERIC_ERROR); }
        const result = options.lookup(owner, id);
        if (result === undefined) throw new HttpError(404, GENERIC_ERROR);
        send(response, 200, safeDto(result));
        return;
      }
      throw new HttpError(404, GENERIC_ERROR);
    })().catch((error: unknown) => {
      if (!response.headersSent) respondError(response, error);
      else response.destroy();
    });
  });

  // Refuse to replace an existing path; clean only the socket this server created.
  let socketIdentity: { dev: number; ino: number } | undefined;
  try {
    const existing = await lstat(options.socketPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing && !(await recoverStaleSocket(options.socketPath, existing))) {
      throw new Error('Socket path already exists');
    }
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.socketPath, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const createdSocket = await lstat(options.socketPath);
    if (!createdSocket.isSocket()) throw new Error('Socket path was replaced during startup');
    socketIdentity = { dev: createdSocket.dev, ino: createdSocket.ino };
    await chmod(options.socketPath, 0o600);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => undefined);
    if (socketIdentity) {
      const current = await lstat(options.socketPath).catch((statError: NodeJS.ErrnoException) => {
        if (statError.code === 'ENOENT') return undefined;
        throw statError;
      });
      if (current?.isSocket() && current.dev === socketIdentity.dev && current.ino === socketIdentity.ino) {
        await unlink(options.socketPath);
      }
    }
    throw error;
  }

  let closed = false;
  return {
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      const socket = await lstat(options.socketPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (socket?.isSocket() && socket.dev === socketIdentity?.dev && socket.ino === socketIdentity.ino) {
        await unlink(options.socketPath);
      }
    },
  };
}
