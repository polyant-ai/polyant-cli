// SPDX-License-Identifier: Apache-2.0
import { ConfigError, ExitCode, RemoteError, type ExitCodeValue } from "../exit.js";
import type { ResolvedTarget } from "../config.js";

/**
 * Management API key header. The guard evaluates it before the session cookie
 * and before ALB-OIDC, so presenting it commits to the service-principal path.
 */
export const KEY_HEADER = "X-Polyant-Key";

/**
 * Selects the workspace a management route operates in. A service principal is
 * org-scoped, so without it the engine picks its own default workspace and the
 * caller silently reads or writes the wrong one.
 *
 * The slug, not an id: the engine deliberately keeps workspace ids off the wire,
 * so the slug is the only external identifier. Sending an id here would be a
 * second, unauthoritative name for the same thing.
 */
export const WORKSPACE_HEADER = "x-workspace-slug";

/**
 * The organization a request addresses. Most management routes take it from the
 * key or the workspace; a few list something per organization only when the
 * request names it here, as `GET /api/instances/models` does for an
 * organization's own model endpoints (engine 1.4.0).
 */
export const ORG_HEADER = "x-org-slug";

const DEFAULT_TIMEOUT_MS = 30_000;

/** Routes that live outside /api, which callers get wrong systematically. */
const TOP_LEVEL_PREFIXES = "/health, /v1, /a2a, /memories, /channels/http, /webhooks, /oauth";

export interface RequestOptions {
  method?: string;
  /** Must start with "/". Not every route sits under /api. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /**
   * Request body forwarded byte-for-byte. `api` uses it so a passthrough does
   * not alter the caller's own JSON: parsing and re-serialising loses integer
   * precision, turns `1.0` into `1`, and collapses duplicate keys — on the way
   * in exactly as it would on the way out.
   */
  rawBody?: string;
  /**
   * A multipart body, for the two routes that take a file rather than JSON —
   * the knowledge libraries, whose uploads are parsed by Nest's
   * `FileInterceptor`. `fetch` writes the boundary itself, so `Content-Type`
   * must NOT be set for these: setting it produces a header whose boundary does
   * not match the body, and the engine answers "no file received".
   */
  formData?: FormData;
  /** Request deadline. `0` disables it, which only a long-lived stream needs. */
  timeoutMs?: number;
  /** Runtime routes take a per-instance key as a Bearer token instead of the management key. */
  bearer?: string;
  /** Slug of the active workspace, for management routes that resolve one. */
  workspaceSlug?: string;
  /** Slug of the addressed organization, for the routes that read `x-org-slug`. */
  orgSlug?: string;
  /**
   * Read a successful body as bytes into `ApiResponse.bytes` instead of text: a
   * recording's audio would not survive a UTF-8 decode. An error body is still
   * read as text, for its message.
   */
  binary?: boolean;
}

export interface ApiResponse {
  status: number;
  /** The response text exactly as received. `api` prints this, so a passthrough stays faithful. */
  raw: string;
  /** Parsed JSON when the body was JSON, the raw text otherwise, `null` when empty. */
  body: unknown;
  /** The body as bytes, for a request made with `binary`; `raw` is then empty. */
  bytes?: Uint8Array;
}

/**
 * 429 is transient and retryable, so it is a remote failure, not a
 * configuration one. Every other 4xx means the caller asked wrongly.
 */
export function statusToExitCode(status: number): ExitCodeValue {
  if (status === 429 || status >= 500) return ExitCode.Remote;
  return ExitCode.Config;
}

/**
 * The engine's error envelope is not uniform: 400/401/403 carry
 * `{ statusCode, message, error }`, a 429 has no `error` key, and an unhandled
 * 500 is `{ statusCode, message }`. Zod failures arrive as one string joined
 * with "; ". So: read `message`, never `error`.
 */
export function extractMessage(status: number, body: unknown): string {
  if (typeof body === "string" && body.length > 0) return body;
  if (body !== null && typeof body === "object" && "message" in body) {
    const message = (body as { message: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
    if (Array.isArray(message)) return message.join("; ");
  }
  return `HTTP ${status}`;
}

/** The machine-readable reason an engine refusal carries in its body (`{ code, message }`), if any. */
export function engineCodeOf(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

async function readBody(res: Response): Promise<{ raw: string; body: unknown }> {
  const raw = await res.text();
  if (raw.length === 0) return { raw, body: null };
  try {
    return { raw, body: JSON.parse(raw) };
  } catch {
    return { raw, body: raw };
  }
}

function buildHeaders(target: ResolvedTarget, opts: RequestOptions): Record<string, string> {
  const headers: Record<string, string> = opts.bearer
    ? { Authorization: `Bearer ${opts.bearer}` }
    : { [KEY_HEADER]: target.key };
  if (opts.body !== undefined || opts.rawBody !== undefined) headers["Content-Type"] = "application/json";
  if (opts.workspaceSlug !== undefined) headers[WORKSPACE_HEADER] = opts.workspaceSlug;
  if (opts.orgSlug !== undefined) headers[ORG_HEADER] = opts.orgSlug;
  return headers;
}

function buildUrl(target: ResolvedTarget, opts: RequestOptions): URL {
  if (!opts.path.startsWith("/")) {
    throw new ConfigError(
      `Path must start with "/" (got "${opts.path}"). Not every route is under /api: ${TOP_LEVEL_PREFIXES}.`,
    );
  }
  const url = new URL(target.baseUrl + opts.path);
  for (const [key, value] of Object.entries(opts.query ?? {})) url.searchParams.set(key, value);
  return url;
}

function bodyInit(opts: RequestOptions): { body?: string | FormData } {
  if (opts.formData !== undefined) return { body: opts.formData };
  if (opts.rawBody !== undefined) return { body: opts.rawBody };
  return opts.body === undefined ? {} : { body: JSON.stringify(opts.body) };
}

async function send(
  url: URL,
  method: string,
  target: ResolvedTarget,
  opts: RequestOptions,
): Promise<Response> {
  try {
    return await fetch(url, {
      method,
      headers: buildHeaders(target, opts),
      ...bodyInit(opts),
      // A follow stream is meant to stay open; a deadline would abort it mid-run
      // and read as a remote failure. Such a caller passes 0 and ends the stream
      // itself (or the operator interrupts it).
      ...(opts.timeoutMs === 0 ? {} : { signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) }),
      // Never follow a redirect. The fetch spec strips `Authorization` across
      // origins but NOT a custom header, so following one would re-send
      // X-Polyant-Key to whatever host the Location names. `request` turns the
      // 3xx into a ConfigError instead.
      redirect: "manual",
    });
  } catch (error) {
    // Unreachable host, DNS failure or timeout — all transient, hence Remote.
    const reason = error instanceof Error ? error.message : String(error);
    throw new RemoteError(`${method} ${url.pathname} failed: ${reason}`, ExitCode.Remote);
  }
}

/**
 * The part every caller shares: identical headers, timeout, redirect refusal
 * and status mapping. It stops short of reading the body, so a streaming caller
 * can keep `Response.body` readable.
 */
async function dispatch(target: ResolvedTarget, opts: RequestOptions): Promise<{ res: Response; url: URL; method: string }> {
  const url = buildUrl(target, opts);
  const method = opts.method ?? "GET";
  const res = await send(url, method, target, opts);

  // A 3xx reaches here because `send` asked for `redirect: "manual"`. The
  // realistic trigger is a login proxy in front of the engine: following it
  // would hand the management key to the identity provider and return its login
  // page as if it were the API's answer, with exit 0. Fail closed instead.
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    throw new ConfigError(
      `${method} ${url.pathname} was redirected (${res.status}${location ? ` to ${location}` : ""}). ` +
        `Refusing to resend the management key to another host — is this target behind a login proxy?`,
    );
  }
  return { res, url, method };
}

/**
 * Nest answers an unmatched path with `Cannot GET /api/x`, and that is the exact
 * answer an engine older than the CLI gives for a route it has not shipped. The
 * status carries no way to tell the two apart, so version skew arrives looking
 * like a usage mistake — the operator reads `404`, exit 2, and goes hunting for
 * a typo in a slug. The engine publishes no version on any route, so the CLI
 * cannot resolve the ambiguity; naming it is what it can do.
 */
const UNMATCHED_ROUTE = /^Cannot [A-Z]+ \//;

export function explainUnmatchedRoute(status: number, message: string): string {
  if (status !== 404 || !UNMATCHED_ROUTE.test(message)) return message;
  return (
    `${message} — the instance does not serve that route. Either the path is wrong, or this ` +
    `engine predates it: an unshipped route and an unknown one answer the same 404. ` +
    `See the CLI/engine compatibility table in the README before reading this as a usage error.`
  );
}

export async function request(target: ResolvedTarget, opts: RequestOptions): Promise<ApiResponse> {
  const { res } = await dispatch(target, opts);
  if (opts.binary === true && res.ok) {
    return { status: res.status, raw: "", body: null, bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  const { raw, body } = await readBody(res);
  if (!res.ok) {
    throw new RemoteError(
      explainUnmatchedRoute(res.status, extractMessage(res.status, body)),
      statusToExitCode(res.status),
      res.status,
      engineCodeOf(body),
    );
  }
  return { status: res.status, raw, body };
}

/** One decoded frame of a Server-Sent Events stream. */
export interface StreamEvent {
  /**
   * The `event:` name when the producer sent one. The activity stream emits bare
   * `data:` frames; the chat stream names every frame, and dropping the name
   * would make an error indistinguishable from a token of the reply.
   */
  event?: string;
  data: string;
}

export interface StreamResponse {
  status: number;
  /** Yields one entry per `data:` event; comment lines (`: ping`) are dropped. */
  events: AsyncIterable<StreamEvent>;
}

/**
 * Splits an SSE byte stream into events. Comment lines carry the heartbeat and
 * the initial `: connected` marker, so they are consumed but never surfaced.
 */
async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    let boundary = buffered.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      const lines = frame.split("\n");
      const name = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data.length > 0) yield { ...(name === undefined || name === "" ? {} : { event: name }), data };
      boundary = buffered.indexOf("\n\n");
    }
  }
}

/**
 * A streaming read. An error status is still read and mapped exactly as
 * `request` does — the engine answers a rejected subscription with JSON, not
 * with an event stream, and reporting it as an empty stream would look like
 * silence rather than a refusal.
 */
export async function requestStream(target: ResolvedTarget, opts: RequestOptions): Promise<StreamResponse> {
  const { res } = await dispatch(target, opts);

  if (!res.ok) {
    const { body } = await readBody(res);
    throw new RemoteError(
      explainUnmatchedRoute(res.status, extractMessage(res.status, body)),
      statusToExitCode(res.status),
      res.status,
    );
  }
  if (res.body === null) throw new RemoteError(`${opts.path} returned no stream body.`, ExitCode.Remote);
  return { status: res.status, events: parseSse(res.body) };
}
