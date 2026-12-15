import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { AuthenticatedCaller, AuthResult } from './auth.ts';
import type { EventStatus } from './event-store.ts';
import { IngressLimiter } from './ingress-limiter.ts';
import {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  normalizeRemoteAddress,
  parsePrivateListenHost,
} from './listen-address.ts';
import { parseStrictJson } from './strict-json.ts';

const GENERIC_ERROR = 'Request could not be completed';
const UUID_ROUTE_PATTERN = /^\/v1\/notifications\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const EARLY_CLOSE_STATUSES = new Set([400, 401, 403, 404, 405, 411, 413, 415, 417, 429]);

export type AuditRoute = 'submit' | 'status' | 'unknown';

export interface AuditLogEntry {
  readonly event: 'auth_failed' | 'authz_denied' | 'ingress_throttled';
  readonly route: AuditRoute;
  readonly method: string;
  readonly status: number;
  readonly reason: string;
  readonly remoteAddress: string;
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
  readonly closeConnection?: boolean;

  constructor(
    status: number,
    message: string,
    code?: string,
    headers?: Record<string, string>,
    closeConnection?: boolean,
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.closeConnection = closeConnection;
  }
}

export interface SubmissionServerOptions {
  host?: string;
  port?: number;
  authenticate(headerValues: readonly string[] | undefined): AuthResult;
  submit(caller: AuthenticatedCaller, input: unknown): Promise<NotificationStatus>;
  lookup(caller: AuthenticatedCaller, id: string): NotificationStatus | undefined;
  remaining?: (callerId: string) => number;
  onAudit?: (entry: AuditLogEntry) => void;
  ingressLimiter?: IngressLimiter;
  shutdownTimeoutMs?: number;
}

export interface SubmissionServerHandle {
  readonly address: { readonly host: string; readonly port: number };
  close(): Promise<void>;
}

function toNotificationStatusDto(value: NotificationStatus): NotificationStatus {
  return {
    id: value.id,
    status: value.status,
    acceptedAt: value.acceptedAt,
    openedAt: value.openedAt,
  };
}

function classifyExactRoute(rawUrl: string | undefined): { valid: boolean; route: AuditRoute; eventId?: string } {
  if (!rawUrl || !rawUrl.startsWith('/') || /[\s?#\u0000-\u001f\u007f]/.test(rawUrl)) {
    return { valid: false, route: 'unknown' };
  }
  if (rawUrl === '/v1/notifications') {
    return { valid: true, route: 'submit' };
  }
  const match = UUID_ROUTE_PATTERN.exec(rawUrl);
  if (match) {
    return { valid: true, route: 'status', eventId: match[1] };
  }
  return { valid: true, route: 'unknown' };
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
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  response.end(payload);
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function hasValidHostHeader(request: IncomingMessage): boolean {
  const hostHeaders = request.headersDistinct.host;
  if (!hostHeaders || hostHeaders.length !== 1) return false;
  const value = hostHeaders[0]!;
  return value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value);
}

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

function validatePostFraming(request: IncomingMessage, maxBodyBytes: number): void {
  if (request.headersDistinct.trailer) {
    throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
  }
  const lengthHeaders = request.headersDistinct['content-length'];
  const teHeaders = request.headersDistinct['transfer-encoding'];

  if (lengthHeaders && teHeaders) {
    throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
  }
  if (!lengthHeaders && !teHeaders) {
    throw new HttpError(411, GENERIC_ERROR, 'length_required', undefined, true);
  }
  if (lengthHeaders) {
    if (lengthHeaders.length > 1) {
      throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
    }
    const rawLength = lengthHeaders[0]!.trim();
    if (!/^\d+$/.test(rawLength)) {
      throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
    }
    if (Number(rawLength) > maxBodyBytes) {
      throw new HttpError(413, GENERIC_ERROR, 'payload_too_large', undefined, true);
    }
  }
  if (teHeaders) {
    if (teHeaders.length !== 1 || teHeaders[0]!.trim().toLowerCase() !== 'chunked') {
      throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
    }
  }
}

function hasGetBodyHeaders(request: IncomingMessage): boolean {
  const teHeaders = request.headersDistinct['transfer-encoding'];
  if (teHeaders && teHeaders.length > 0) return true;
  const lengthHeaders = request.headersDistinct['content-length'];
  if (!lengthHeaders || lengthHeaders.length === 0) return false;
  if (lengthHeaders.length > 1) return true;
  return lengthHeaders[0]!.trim() !== '0';
}

async function readJson(request: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw new HttpError(413, GENERIC_ERROR, 'payload_too_large', undefined, true);
    }
    chunks.push(buffer);
  }
  if (request.rawTrailers.length > 0) {
    throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
  }
  try {
    return parseStrictJson(utf8Decoder.decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, GENERIC_ERROR);
  }
}

function respondError(
  response: ServerResponse,
  error: unknown,
  rateLimit?: { scope: string; remaining: number },
  forceClose = false,
): void {
  const status = error instanceof HttpError ? error.status : 500;
  const code = error instanceof HttpError ? error.code : undefined;
  const extraHeaders: Record<string, string> = {
    ...(error instanceof HttpError ? error.headers : undefined),
  };
  if (forceClose || (error instanceof HttpError && error.closeConnection) || EARLY_CLOSE_STATUSES.has(status)) {
    extraHeaders.connection = 'close';
  }
  send(response, status, { error: GENERIC_ERROR, code, rateLimit }, extraHeaders);
}

function defaultAuditLogger(entry: AuditLogEntry): void {
  console.warn(JSON.stringify(entry));
}

export async function startSubmissionServer(options: SubmissionServerOptions): Promise<SubmissionServerHandle> {
  const audit = options.onAudit ?? defaultAuditLogger;
  const ingress = options.ingressLimiter ?? new IngressLimiter();
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;

  const rawHost = options.host ?? DEFAULT_LISTEN_HOST;
  const parsedHost = parsePrivateListenHost(rawHost);
  if (!parsedHost) {
    throw new Error('Submission server listen host must be a private IPv4 or IPv6 literal');
  }
  const port = options.port ?? DEFAULT_LISTEN_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Submission server port must be an integer from 0 to 65535');
  }

  const activeSockets = new Set<Socket>();

  const server = createServer({
    connectionsCheckingInterval: 1_000,
    maxHeaderSize: 16_384,
  }, (request, response) => {
    const remoteAddress = normalizeRemoteAddress(request.socket.remoteAddress);
    let callerId: string | undefined;
    let bodyConsumed = false;

    function quota() {
      if (!callerId || !options.remaining) return undefined;
      return { scope: 'plugin', remaining: options.remaining(callerId) };
    }

    void (async () => {
      const method = request.method ?? 'UNKNOWN';
      if (!hasValidHostHeader(request) || request.headersDistinct.upgrade) {
        throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
      }
      if (request.headersDistinct.expect) {
        throw new HttpError(417, GENERIC_ERROR, undefined, undefined, true);
      }

      const routeInfo = classifyExactRoute(request.url);
      const { route } = routeInfo;

      const throttle = ingress.isAuthThrottled(remoteAddress);
      if (throttle.throttled) {
        audit({
          event: 'ingress_throttled',
          route,
          method,
          status: 429,
          reason: 'auth_failure_rate_limited',
          remoteAddress,
        });
        throw new HttpError(
          429,
          GENERIC_ERROR,
          'ingress_rate_limited',
          throttle.retryAfterSeconds ? { 'retry-after': String(throttle.retryAfterSeconds) } : undefined,
          true,
        );
      }

      const auth = options.authenticate(request.headersDistinct.authorization);
      if (!auth.ok) {
        ingress.recordAuthFailure(remoteAddress);
        audit({
          event: 'auth_failed',
          route,
          method,
          status: 401,
          reason: auth.reason,
          remoteAddress,
          ...(auth.callerId ? { callerId: auth.callerId } : {}),
          ...(auth.keyId ? { keyId: auth.keyId } : {}),
        });
        throw new HttpError(401, GENERIC_ERROR, undefined, { 'www-authenticate': 'Bearer' }, true);
      }

      if (!routeInfo.valid) {
        throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
      }

      const { caller } = auth;
      callerId = caller.id;

      if (route === 'submit') {
        if (method !== 'POST') {
          throw new HttpError(405, GENERIC_ERROR, undefined, { allow: 'POST' }, true);
        }
        validatePostFraming(request, caller.maxBodyBytes);
        if (!hasValidJsonContentType(request)) {
          throw new HttpError(415, GENERIC_ERROR, 'unsupported_media_type', undefined, true);
        }
        const releaseBodyRead = ingress.admitBodyRead(caller.id);
        if (!releaseBodyRead) {
          throw new HttpError(429, GENERIC_ERROR, 'ingress_rate_limited', undefined, true);
        }
        let input: unknown;
        try {
          input = await readJson(request, caller.maxBodyBytes);
          bodyConsumed = true;
        } finally {
          releaseBodyRead();
        }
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
              remoteAddress,
              callerId: caller.id,
              keyId: caller.keyId,
            });
          }
          throw error;
        }
      }

      if (route === 'status') {
        if (method !== 'GET') {
          throw new HttpError(405, GENERIC_ERROR, undefined, { allow: 'GET' }, true);
        }
        if (hasGetBodyHeaders(request)) {
          throw new HttpError(400, GENERIC_ERROR, undefined, undefined, true);
        }
        bodyConsumed = true;
        const result = options.lookup(caller, routeInfo.eventId!);
        if (result === undefined) throw new HttpError(404, GENERIC_ERROR);
        send(response, 200, { ...toNotificationStatusDto(result), rateLimit: quota() });
        return;
      }

      throw new HttpError(404, GENERIC_ERROR, undefined, undefined, true);
    })().catch((error: unknown) => {
      if (!response.headersSent) {
        const exposeQuota = error instanceof HttpError
          && (error.status === 429 || error.status === 503)
          && error.code !== 'ingress_rate_limited';
        respondError(response, error, exposeQuota ? quota() : undefined, !bodyConsumed);
      } else {
        response.destroy();
      }
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  server.maxHeadersCount = 0;
  server.maxConnections = 64;

  server.on('connection', (socket) => {
    const release = ingress.admitConnection(socket.remoteAddress);
    if (!release) {
      socket.destroy();
      return;
    }
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
      release();
    });
  });

  server.on('checkContinue', (_request, response) => {
    send(response, 417, { error: GENERIC_ERROR }, { connection: 'close' });
  });

  server.on('clientError', (_error, socket) => {
    if (socket.writable && !socket.destroyed) {
      socket.end(
        'HTTP/1.1 400 Bad Request\r\n'
        + 'Content-Type: application/json; charset=utf-8\r\n'
        + 'Cache-Control: no-store\r\n'
        + 'X-Content-Type-Options: nosniff\r\n'
        + 'Connection: close\r\n'
        + '\r\n'
        + JSON.stringify({ error: GENERIC_ERROR }),
      );
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({
      host: parsedHost.host,
      port,
      ...(parsedHost.family === 6 ? { ipv6Only: true } : {}),
    }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const bound = server.address() as AddressInfo | null;
  if (!bound || typeof bound === 'string') {
    server.close();
    throw new Error('Submission server did not bind to an IP address');
  }

  let closed = false;
  return {
    address: { host: bound.address, port: bound.port },
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          for (const socket of activeSockets) {
            socket.destroy();
          }
          resolve();
        }, shutdownTimeoutMs);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
