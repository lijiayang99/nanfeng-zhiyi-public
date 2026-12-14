import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store } from '../store.ts';

export type AuthenticatedRequest = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  pathname: string;
  method: IncomingMessage['method'];
  token: string;
  digest: string;
  session: NonNullable<Awaited<ReturnType<Store['session']>>>;
};

export type AuthenticatedRoute = (request: AuthenticatedRequest) => Promise<true | undefined>;

export class RequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
// Returning true tells route dispatch that the response has been sent.
export function json(res: ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
  return true;
}
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    throw new RequestError(413, 'payload_too_large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RequestError(413, 'payload_too_large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'unsupported_content_type');
  }
  const raw = await readBody(req, 16_384);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* fall through to a generic client error */ }
  throw new RequestError(400, 'invalid_json');
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}
