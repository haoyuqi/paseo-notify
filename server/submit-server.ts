import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import type { AuthenticatedCaller, AuthResult } from './auth.ts';
import type { EventStatus } from './event-store.ts';
import { parseStrictJson } from './strict-json.ts';

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;
const GENERIC_ERROR = 'Request could not be completed';

export type AuditRoute = 'submit' | 'status' | 'unknown';

export interface AuditLogEntry {
  readonly event: 'auth_failed' | 'authz_denied';
  readonly route: AuditRoute;
  readonly method: string;
  readonly status: number;
  readonly reason: string;
  readonly callerId?: string;
  readonly keyId?: string;
}

export interface NotificationStatus {
  readonly id: string;
  readonly status: EventStatus;
  readonly acceptedAt: string | null;
  readonly openedAt: string | null;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, code?: string, headers?: Record<string, string>) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export interface SubmissionServerOptions {
  socketPath: string;
  authenticate(headerValues: readonly string[] | undefined): AuthResult;
  submit(caller: AuthenticatedCaller, input: unknown): Promise<NotificationStatus>;
  lookup(caller: AuthenticatedCaller, id: string): NotificationStatus | undefined;
  remaining?: (callerId: string) => number;
  onAudit?: (entry: AuditLogEntry) => void;
}

function toNotificationStatusDto(value: NotificationStatus): NotificationStatus {
  return {
    id: value.id,
    status: value.status,
    acceptedAt: value.acceptedAt,
    openedAt: value.openedAt,
  };
}

function classifyRoute(pathname: string): { route: AuditRoute; rawId?: string } {
  if (pathname === '/v1/notifications') return { route: 'submit' };
  const match = pathname.match(/^\/v1\/notifications\/([^/]+)$/);
  if (match) return { route: 'status', rawId: match[1] };
  return { route: 'unknown' };
}

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  response.end(payload);
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function hasValidJsonContentType(request: IncomingMessage): boolean {
  const values = request.headersDistinct['content-type'];
  if (!values || values.length !== 1) return false;
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i.test(values[0]!.trim())) return false;

  const encoding = request.headersDistinct['content-encoding'];
  if (encoding) {
    if (encoding.length !== 1 || encoding[0]!.trim().toLowerCase() !== 'identity') {
      return false;
    }
  }
  return true;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const lengthHeaders = request.headersDistinct['content-length'];
  if (lengthHeaders && lengthHeaders.length > 1) {
    throw new HttpError(400, GENERIC_ERROR);
  }
  const rawLength = lengthHeaders?.[0];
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
    return parseStrictJson(utf8Decoder.decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, GENERIC_ERROR);
  }
}

function respondError(response: ServerResponse, error: unknown, rateLimit?: { scope: string; remaining: number }): void {
  const status = error instanceof HttpError ? error.status : 500;
  const code = error instanceof HttpError ? error.code : undefined;
  const headers = error instanceof HttpError ? error.headers : undefined;
  send(response, status, { error: GENERIC_ERROR, code, rateLimit }, headers);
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

function defaultAuditLogger(entry: AuditLogEntry): void {
  console.warn(JSON.stringify(entry));
}

export async function startSubmissionServer(options: SubmissionServerOptions): Promise<{ close(): Promise<void> }> {
  const audit = options.onAudit ?? defaultAuditLogger;
  const uid = process.getuid?.();
  if (Buffer.byteLength(options.socketPath, 'utf8') > MAX_SOCKET_PATH_BYTES) {
    throw new Error('Socket path exceeds platform length limit');
  }
  if (uid === undefined || !(await isPrivateOwnedDirectory(options.socketPath, uid))) {
    throw new Error('Socket parent directory must be private and owned by the daemon user');
  }

  const server = createServer({
    connectionsCheckingInterval: 1_000,
    maxHeaderSize: 16_384,
  }, (request, response) => {
    let callerId: string | undefined;
    function quota() {
      if (!callerId || !options.remaining) return undefined;
      return { scope: 'plugin', remaining: options.remaining(callerId) };
    }
    void (async () => {
      const method = request.method ?? 'UNKNOWN';
      let pathname = '/';
      let urlValid = true;
      try {
        pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      } catch {
        urlValid = false;
      }
      const { route, rawId } = urlValid ? classifyRoute(pathname) : { route: 'unknown' as const };

      const auth = options.authenticate(request.headersDistinct.authorization);
      if (!auth.ok) {
        audit({
          event: 'auth_failed',
          route,
          method,
          status: 401,
          reason: auth.reason,
          ...(auth.callerId ? { callerId: auth.callerId } : {}),
          ...(auth.keyId ? { keyId: auth.keyId } : {}),
        });
        throw new HttpError(401, GENERIC_ERROR, undefined, { 'www-authenticate': 'Bearer' });
      }
      if (!urlValid) {
        throw new HttpError(400, GENERIC_ERROR);
      }
      const { caller } = auth;
      callerId = caller.id;

      if (route === 'submit') {
        if (method !== 'POST') {
          throw new HttpError(405, GENERIC_ERROR, undefined, { allow: 'POST' });
        }
        if (!hasValidJsonContentType(request)) {
          throw new HttpError(415, GENERIC_ERROR);
        }
        const input = await readJson(request);
        try {
          const result = await options.submit(caller, input);
          send(response, 201, { ...toNotificationStatusDto(result), rateLimit: quota() });
          return;
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) {
            audit({
              event: 'authz_denied',
              route,
              method,
              status: 403,
              reason: error.code ?? 'forbidden',
              callerId: caller.id,
              keyId: caller.keyId,
            });
          }
          throw error;
        }
      }

      if (route === 'status') {
        if (method !== 'GET') {
          throw new HttpError(405, GENERIC_ERROR, undefined, { allow: 'GET' });
        }
        let id: string;
        try { id = decodeURIComponent(rawId!); } catch { throw new HttpError(404, GENERIC_ERROR); }
        const result = options.lookup(caller, id);
        if (result === undefined) throw new HttpError(404, GENERIC_ERROR);
        send(response, 200, { ...toNotificationStatusDto(result), rateLimit: quota() });
        return;
      }

      throw new HttpError(404, GENERIC_ERROR);
    })().catch((error: unknown) => {
      if (!response.headersSent) respondError(response, error, error instanceof HttpError && [429, 503].includes(error.status) ? quota() : undefined);
      else response.destroy();
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  // Disable Node's silent header-count truncation so duplicate-header checks always see all headers
  // within the 16 KiB maxHeaderSize cap.
  server.maxHeadersCount = 0;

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
