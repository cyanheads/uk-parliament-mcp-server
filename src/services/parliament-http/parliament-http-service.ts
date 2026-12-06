/**
 * @fileoverview Fixed-origin Parliament GET transport with call-wide cancellation and bounded queues.
 * @module services/parliament-http/parliament-http-service
 */
import type { Context, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serializationError,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, httpErrorFromResponse, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { type Api, LICENCE_URL, type Source } from './parliament-models.js';

/** Verified origins; caller input can never select a host. */
const PARLIAMENT_ORIGINS = {
  bills: 'https://bills-api.parliament.uk',
  members: 'https://members-api.parliament.uk',
  commons_votes: 'https://commonsvotes-api.parliament.uk',
  lords_votes: 'https://lordsvotes-api.parliament.uk',
  hansard: 'https://hansard-api.parliament.uk',
  questions: 'https://questions-statements-api.parliament.uk',
  committees: 'https://committees-api.parliament.uk',
  interests: 'https://interests-api.parliament.uk',
} as const satisfies Record<Api, string>;

/** One budget per tool call: every queue wait, attempt, body read and backoff fits inside it. */
const CALL_DEADLINE_MS = 45_000;
const CALL_DEADLINE_MESSAGE = `Parliament call exceeded its ${CALL_DEADLINE_MS} ms deadline.`;
/** How long a reply waits for a side read once the call's own request has landed. */
const SIDE_READ_GRACE_MS = 1000;
/** The stop reason of a side read that gave its origin slot to a waiting request. */
const SIDE_READ_YIELDED = new DOMException(
  'Side read gave its origin slot to a waiting request.',
  'AbortError',
);
const MAX_RETRIES = 2;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 8000;
const JITTER = 0.25;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
/** Reasons for the codes the framework maps a 3xx/4xx status to; 404, 422 and 5xx are settled first. */
const HTTP_REASONS = new Map([
  [JsonRpcErrorCode.InvalidParams, 'http_invalid_params'],
  [JsonRpcErrorCode.Unauthorized, 'http_unauthorized'],
  [JsonRpcErrorCode.Forbidden, 'http_forbidden'],
  [JsonRpcErrorCode.Conflict, 'http_conflict'],
  [JsonRpcErrorCode.RateLimited, 'http_rate_limited'],
  [JsonRpcErrorCode.InvalidRequest, 'http_invalid_request'],
  [JsonRpcErrorCode.Timeout, 'http_timeout'],
]);
const CONTRACT_MISMATCH_MESSAGE = 'Parliament JSON did not match the selected API contract.';
/** A runtime transport code is an identifier; anything else (a message, a URL) never reaches the wire. */
const TRANSPORT_CODE = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;

function callDeadlineExceeded(): McpError {
  return timeout(CALL_DEADLINE_MESSAGE, { reason: 'call_deadline_exceeded' });
}
function httpStatus(error: McpError): unknown {
  return error.data?.status ?? error.data?.statusCode;
}
/**
 * The runtime's transport code (`ECONNRESET`, `UND_ERR_SOCKET`): Bun sets it on the rejection, Node on its
 * cause, and `fetchWithTimeout` chains either one under its own wrapper.
 */
function transportCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
    const code = 'code' in current ? current.code : undefined;
    if (typeof code === 'string' && TRANSPORT_CODE.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}
/** A connection that failed before or during the body; the message names only the transport code. */
function networkError(cause: Error): McpError {
  const code = transportCode(cause);
  return serviceUnavailable(
    `Parliament network request failed${code ? ` (${code})` : ''}.`,
    { reason: 'network_error', retryable: true },
    { cause },
  );
}
/** A source response that contradicts the request or itself; repeating it cannot help. */
export function contractMismatch(message: string, options?: ErrorOptions): McpError {
  return serviceUnavailable(
    message,
    { reason: 'upstream_contract_mismatch', retryable: false },
    options,
  );
}

/** Injectable clock; fake timers can own all service deadlines and queue waits. */
export interface ParliamentClock {
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
}
const systemClock: ParliamentClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};
/** Injected network boundary uses standard fetch semantics, without replacing global fetch. */
export type ParliamentExchange = (
  url: URL,
  timeoutMs: number,
  ctx: Context,
  signal: AbortSignal,
) => Promise<Response>;
/** One call handle is shared by every selected/nested source request. Dispose at the handler boundary. */
export interface ParliamentCall extends Disposable {
  readonly context: Context;
  readonly deadlineAt: number;
  /**
   * The same lifetime as `signal` for network I/O, except the deadline arrives as a `TimeoutError`, so the
   * fetch layer records the server's own cut-off as a timeout instead of a caller abort.
   */
  readonly exchangeSignal: AbortSignal;
  /** Ends on caller cancellation, shutdown, or the deadline (reason: the `call_deadline_exceeded` error). */
  readonly signal: AbortSignal;
}
interface Waiter {
  abort: () => void;
  reject: (error: unknown) => void;
  resolve: () => void;
  signal: AbortSignal;
}
/**
 * One origin's two request slots and up to 32 waiters. `sideReads` holds the stopper of each side read
 * on a slot until its attempt releases that slot; dispatch stops one for each waiter the free slots
 * leave unserved.
 */
interface OriginQueue {
  active: number;
  cooldownUntil: number;
  sideReads: Set<AbortController>;
  timer?: ReturnType<typeof setTimeout>;
  waiting: Waiter[];
}
/** Validated source response, retaining exact request provenance. */
export interface ParliamentResponse<T> {
  data: T;
  source: Source;
}
/** How a side read ended; only the caller's cancellation is ever thrown instead. */
export type SideReadOutcome<T> =
  | { status: 'ok'; data: T }
  /** No origin slot was free when it was asked for, or the origin was cooling down after a 429. */
  | { status: 'skipped' }
  /** Its one attempt failed: an HTTP status, a network failure, or a body that failed its schema. */
  | { status: 'failed' }
  /** Stopped before it answered: the grace after the call's own request, the call deadline, or shutdown. */
  | { status: 'aborted' }
  /** Stopped before it answered so a request waiting on its origin could take its slot. */
  | { status: 'yielded' };
/** A best-effort request beside a call's own; `await using` stops it on every exit path. */
export interface SideRead<T> extends AsyncDisposable {
  /** Wait at most 1 s more for it, then abort it. */
  settle(): Promise<SideReadOutcome<T>>;
}
/** Only explicit verified query keys are accepted; arrays use repeated keys. */
export type ParliamentQuery = Readonly<
  Record<string, string | number | boolean | readonly (string | number)[] | undefined>
>;

/** Owns process-local per-origin queues; no persisted search or personal-data cache. */
export class ParliamentHttpService {
  private readonly clock: ParliamentClock;
  private readonly exchange: ParliamentExchange;
  private readonly queues = new Map<Api, OriginQueue>();
  private readonly calls = new Set<AbortController>();
  private disposed = false;

  constructor(options: { clock?: ParliamentClock; exchange?: ParliamentExchange } = {}) {
    this.clock = options.clock ?? systemClock;
    this.exchange =
      options.exchange ??
      ((url, timeoutMs, ctx, signal) =>
        fetchWithTimeout(url, timeoutMs, ctx, {
          method: 'GET',
          redirect: 'manual',
          signal,
          errorBodyLimit: 0,
          expectedStatuses: [404],
          headers: { Accept: 'application/json' },
        }));
  }

  /** Start once per tool call, before any parent check or selected collection fetch. */
  beginCall(context: Context): ParliamentCall {
    if (this.disposed) throw serviceUnavailable('Parliament transport has shut down.');
    const controller = new AbortController();
    const expiry = new AbortController();
    const deadlineAt = this.clock.now() + CALL_DEADLINE_MS;
    const timer = this.clock.setTimeout(() => {
      // Expiry first, so the exchange signal carries the TimeoutError rather than the error below.
      expiry.abort(new DOMException(CALL_DEADLINE_MESSAGE, 'TimeoutError'));
      controller.abort(callDeadlineExceeded());
    }, CALL_DEADLINE_MS);
    const signal = AbortSignal.any([context.signal, controller.signal]);
    this.calls.add(controller);
    return {
      context,
      signal,
      exchangeSignal: AbortSignal.any([expiry.signal, signal]),
      deadlineAt,
      [Symbol.dispose]: () => {
        this.clock.clearTimeout(timer);
        this.calls.delete(controller);
        controller.abort();
      },
    };
  }

  private queue(api: Api): OriginQueue {
    let queue = this.queues.get(api);
    if (!queue) {
      queue = { active: 0, waiting: [], cooldownUntil: 0, sideReads: new Set() };
      this.queues.set(api, queue);
    }
    return queue;
  }
  /**
   * Hand free slots to waiters in order, then stop one side read for each waiter still waiting; the
   * stopped read's release dispatches again. A cooldown holds every waiter and stops nothing, since a
   * freed slot could not be used before it ends.
   */
  private dispatch(queue: OriginQueue): void {
    if (queue.timer !== undefined) {
      this.clock.clearTimeout(queue.timer);
      delete queue.timer;
    }
    const delayMs = queue.cooldownUntil - this.clock.now();
    if (delayMs > 0 && queue.waiting.length) {
      queue.timer = this.clock.setTimeout(() => {
        delete queue.timer;
        this.dispatch(queue);
      }, delayMs);
      return;
    }
    while (queue.active < 2 && queue.waiting.length) {
      const waiter = queue.waiting.shift();
      if (!waiter) break;
      waiter.signal.removeEventListener('abort', waiter.abort);
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason);
        continue;
      }
      queue.active++;
      waiter.resolve();
    }
    /**
     * Each waiter left takes one side read's slot; a side read already stopped (grace, deadline or an
     * earlier dispatch) is releasing its slot and counts without another stop.
     */
    let unserved = queue.waiting.length;
    for (const stop of queue.sideReads) {
      if (unserved === 0) break;
      stop.abort(SIDE_READ_YIELDED);
      unserved--;
    }
  }
  /** A slot a request can take at once: fewer than two in flight, nobody waiting, no cooldown. */
  private slotFree(queue: OriginQueue): boolean {
    return queue.active < 2 && !queue.waiting.length && queue.cooldownUntil <= this.clock.now();
  }
  private async acquire(queue: OriginQueue, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.slotFree(queue)) {
      queue.active++;
      return;
    }
    if (queue.waiting.length >= 32)
      throw rateLimited('Parliament origin queue is full; repeat this tool later.', {
        reason: 'queue_full',
        retryable: false,
      });
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        abort: () => {
          const index = queue.waiting.indexOf(waiter);
          if (index >= 0) queue.waiting.splice(index, 1);
          reject(signal.reason);
          this.dispatch(queue);
        },
      };
      queue.waiting.push(waiter);
      signal.addEventListener('abort', waiter.abort, { once: true });
      this.dispatch(queue);
    });
  }
  private retryAfterMs(value: unknown): number {
    if (typeof value !== 'string') return 1000;
    const numeric = Number(value);
    return Math.max(
      0,
      Math.min(
        MAX_DELAY_MS,
        Number.isFinite(numeric) ? numeric * 1000 : Date.parse(value) - this.clock.now() || 1000,
      ),
    );
  }
  private transient(error: unknown): boolean {
    if (!(error instanceof McpError) || error.data?.retryable === false) return false;
    const status = httpStatus(error);
    if (typeof status === 'number') return RETRYABLE_STATUSES.has(status);
    // Without a status only a network failure or HTML error page retries; a timeout here is the spent call budget.
    return error.code === JsonRpcErrorCode.ServiceUnavailable;
  }
  /**
   * Another attempt runs only while the budget left after the longest possible wait still covers one as
   * long as the attempt that just failed: a fast 503 retries, a failure that took most of the budget surfaces.
   */
  private retryFits(
    call: ParliamentCall,
    queue: OriginQueue,
    attempts: number,
    startedAt: number,
  ): boolean {
    const now = this.clock.now();
    const backoffCeilingMs =
      Math.min(BASE_DELAY_MS * 2 ** (attempts - 1), MAX_DELAY_MS) * (1 + JITTER);
    const waitMs = Math.max(backoffCeilingMs, queue.cooldownUntil - now);
    return call.deadlineAt - now - waitMs >= now - startedAt;
  }

  private httpFailure(error: McpError): McpError {
    const status = httpStatus(error);
    // Every upstream 5xx shares one reason and code; a 501 keeps the framework's retryable: false.
    if (typeof status === 'number' && status >= 500)
      return new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        error.message,
        { ...error.data, reason: 'http_server_error' },
        { cause: error },
      );
    // No record was named on a list, reference or section route, so its 404 is a missing route, not
    // NotFound; `find` resolves a single record's 404 to a miss on the status kept here.
    if (status === 404)
      return new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        error.message,
        { ...error.data, reason: 'http_route_missing', retryable: false },
        { cause: error },
      );
    // A 422 rejects the request's parameters exactly as a 400 does.
    const code = status === 422 ? JsonRpcErrorCode.InvalidParams : error.code;
    const reason = HTTP_REASONS.get(code);
    if (!reason) return error;
    return new McpError(
      code,
      error.message,
      {
        ...error.data,
        reason,
        retryable: code === JsonRpcErrorCode.RateLimited || code === JsonRpcErrorCode.Timeout,
      },
      { cause: error },
    );
  }

  private async exchangeResponse(
    url: URL,
    timeoutMs: number,
    context: Context,
    signal: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.exchange(url, timeoutMs, context, signal);
    } catch (error) {
      if (error instanceof McpError && error.data?.errorSource === 'FetchHttpError')
        throw this.httpFailure(error);
      throw error;
    }
  }

  private async readBody(response: Response, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let cancellation: Promise<void> | undefined;
    const abort = () => {
      cancellation = reader.cancel(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      while (true) {
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        chunks.push(decoder.decode(part.value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } finally {
      signal.removeEventListener('abort', abort);
      try {
        await cancellation;
      } finally {
        reader.releaseLock();
      }
    }
  }

  /** Build only a relative fixed-origin route and its declared query allowlist. */
  url(
    api: Api,
    path: string,
    query: ParliamentQuery = {},
    allowedKeys: readonly string[] = [],
  ): URL {
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('\\') ||
      path.includes('?') ||
      path.includes('#')
    )
      throw validationError('Use a verified relative Parliament API path.');
    const url = new URL(path, PARLIAMENT_ORIGINS[api]);
    if (url.origin !== PARLIAMENT_ORIGINS[api])
      throw validationError('Parliament API origin cannot be changed.');
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (!allowedKeys.includes(key))
        throw validationError('Unknown Parliament API query field.', { field: key });
      for (const item of Array.isArray(value) ? value : [value])
        url.searchParams.append(key, String(item));
    }
    return url;
  }

  /**
   * One attempt on a slot the caller already holds: fetch, read, parse and validate, then release the
   * slot. A 429 sets the origin cooldown every later request on that origin honors. A side read passes
   * its stopper, which leaves `sideReads` with the slot.
   */
  private async attempt<TSchema extends z.ZodType>(
    call: ParliamentCall,
    api: Api,
    url: URL,
    schema: TSchema,
    queue: OriginQueue,
    signal: AbortSignal,
    sideRead?: AbortController,
  ): Promise<z.output<TSchema>> {
    let responseRead = false;
    try {
      signal.throwIfAborted();
      // No per-attempt cap: an attempt may use everything left of the call budget.
      const response = await this.exchangeResponse(
        url,
        Math.max(0, call.deadlineAt - this.clock.now()),
        call.context,
        signal,
      );
      if (!response.ok)
        throw this.httpFailure(
          await httpErrorFromResponse(response, {
            captureBody: false,
            service: 'UK Parliament',
          }),
        );
      const text = await this.readBody(response, signal);
      responseRead = true;
      signal.throwIfAborted();
      if (
        response.headers.get('content-type')?.toLowerCase().includes('text/html') ||
        /^\s*<(?:!doctype\s+html|html[\s>])/i.test(text)
      )
        throw serviceUnavailable('Parliament returned an HTML error page instead of JSON.', {
          reason: 'upstream_html',
          retryable: true,
        });
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw serializationError(
          'Parliament response was not valid JSON.',
          { reason: 'upstream_not_json' },
          { cause },
        );
      }
      const result = schema.safeParse(parsed);
      if (!result.success) {
        // Where the contract broke, never the body or a received value.
        const [issue] = result.error.issues;
        call.context.log.warning(CONTRACT_MISMATCH_MESSAGE, {
          api,
          route: url.pathname,
          issuePath: issue?.path.map(String).join('.'),
          issueCode: issue?.code,
        });
        throw contractMismatch(CONTRACT_MISMATCH_MESSAGE);
      }
      return result.data;
    } catch (error) {
      call.context.signal.throwIfAborted();
      call.signal.throwIfAborted();
      // The exchange's own timeout is the remaining call budget, and may fire just before the call timer.
      if (error instanceof McpError && error.data?.errorSource === 'FetchTimeout')
        throw callDeadlineExceeded();
      if (error instanceof McpError && httpStatus(error) === 429) {
        const delayMs = this.retryAfterMs(error.data?.retryAfter);
        queue.cooldownUntil = Math.max(queue.cooldownUntil, this.clock.now() + delayMs);
        throw new McpError(
          error.code,
          error.message,
          { ...error.data, retryAfter: String(delayMs / 1000) },
          { cause: error },
        );
      }
      // fetchWithTimeout's wrapper, before the headers or mid-body; a raw TypeError from an injected exchange.
      if (
        (error instanceof McpError && error.data?.errorSource === 'FetchNetworkErrorWrapper') ||
        (error instanceof TypeError && !responseRead)
      )
        throw networkError(error);
      throw error;
    } finally {
      if (sideRead) queue.sideReads.delete(sideRead);
      queue.active--;
      this.dispatch(queue);
    }
  }

  /** Fetch and fully validate one JSON response; callers reuse the same call for later requests. */
  async get<TSchema extends z.ZodType>(
    call: ParliamentCall,
    api: Api,
    path: string,
    schema: TSchema,
    query: ParliamentQuery = {},
    allowedKeys: readonly string[] = [],
  ): Promise<ParliamentResponse<z.output<TSchema>>> {
    const url = this.url(api, path, query, allowedKeys);
    const queue = this.queue(api);
    // The latest attempt's number and start, which the retry predicate weighs against the remaining budget.
    let attempts = 0;
    let startedAt = 0;
    const data = await withRetry(
      async () => {
        call.signal.throwIfAborted();
        await this.acquire(queue, call.signal);
        attempts++;
        startedAt = this.clock.now();
        return this.attempt(call, api, url, schema, queue, call.exchangeSignal);
      },
      {
        signal: call.signal,
        context: call.context,
        operation: `parliament.${api}`,
        maxRetries: MAX_RETRIES,
        baseDelayMs: BASE_DELAY_MS,
        jitter: JITTER,
        maxDelayMs: MAX_DELAY_MS,
        // The last attempt skips the budget check, so an exhausted ladder still reports its attempt count.
        isTransient: (error) =>
          this.transient(error) &&
          (attempts > MAX_RETRIES || this.retryFits(call, queue, attempts, startedAt)),
      },
    );
    call.context.signal.throwIfAborted();
    return {
      data,
      source: {
        api,
        url: url.href,
        retrievedAt: new Date(this.clock.now()).toISOString(),
        licenceUrl: LICENCE_URL,
      },
    };
  }

  /** `get` for a single entity: an upstream 404 resolves to `undefined`; every other failure propagates. */
  async find<TSchema extends z.ZodType>(
    call: ParliamentCall,
    api: Api,
    path: string,
    schema: TSchema,
    query: ParliamentQuery = {},
    allowedKeys: readonly string[] = [],
  ): Promise<ParliamentResponse<z.output<TSchema>> | undefined> {
    try {
      return await this.get(call, api, path, schema, query, allowedKeys);
    } catch (error) {
      call.signal.throwIfAborted();
      if (error instanceof McpError && httpStatus(error) === 404) return;
      throw error;
    }
  }

  /**
   * A best-effort request beside the call's own: start it after that request, so the call's own request
   * has its slot first. It runs only on an origin slot free at this moment, never queues, and makes one
   * attempt; a 429 still sets the cooldown the origin's other requests honor. It gives its slot up to
   * any request that would otherwise wait for one, unless a cooldown is holding that request.
   * `settle()` waits at most 1 s more, then aborts it; the call's cancellation and deadline abort it
   * too. Its failures settle to an outcome, and `settle()` rejects only with the caller's cancellation.
   */
  sideRead<TSchema extends z.ZodType>(
    call: ParliamentCall,
    api: Api,
    path: string,
    schema: TSchema,
    query: ParliamentQuery = {},
    allowedKeys: readonly string[] = [],
  ): SideRead<z.output<TSchema>> {
    const url = this.url(api, path, query, allowedKeys);
    const queue = this.queue(api);
    const stop = new AbortController();
    const signal = AbortSignal.any([call.exchangeSignal, stop.signal]);
    let outcome: Promise<SideReadOutcome<z.output<TSchema>>> = Promise.resolve({
      status: 'skipped',
    });
    if (!call.signal.aborted && this.slotFree(queue)) {
      queue.active++;
      queue.sideReads.add(stop);
      outcome = this.attempt(call, api, url, schema, queue, signal, stop).then(
        (data): SideReadOutcome<z.output<TSchema>> => ({ status: 'ok', data }),
        (): SideReadOutcome<z.output<TSchema>> => {
          if (!signal.aborted) return { status: 'failed' };
          // The first stop decides: a yield, or else the grace, the call deadline or shutdown.
          return { status: signal.reason === SIDE_READ_YIELDED ? 'yielded' : 'aborted' };
        },
      );
    }
    return {
      settle: async () => {
        const timer = this.clock.setTimeout(() => stop.abort(), SIDE_READ_GRACE_MS);
        try {
          const result = await outcome;
          call.context.signal.throwIfAborted();
          return result;
        } finally {
          this.clock.clearTimeout(timer);
        }
      },
      [Symbol.asyncDispose]: async () => {
        stop.abort();
        await outcome;
      },
    };
  }

  /** Cancel active calls and remove all queued waiters/timers during server teardown. */
  dispose(): void {
    this.disposed = true;
    for (const controller of this.calls)
      controller.abort(new DOMException('Parliament transport shut down.', 'AbortError'));
    this.calls.clear();
    for (const queue of this.queues.values()) {
      if (queue.timer !== undefined) this.clock.clearTimeout(queue.timer);
      for (const waiter of queue.waiting.splice(0)) {
        waiter.signal.removeEventListener('abort', waiter.abort);
        waiter.reject(new DOMException('Parliament transport shut down.', 'AbortError'));
      }
    }
  }
}
let service: ParliamentHttpService | undefined;
/** Initialize once in createApp.setup; tests can instantiate the class directly. */
export function initParliamentHttp(
  options: ConstructorParameters<typeof ParliamentHttpService>[0] = {},
): void {
  service = new ParliamentHttpService(options);
}
/** Access the shared transport after setup. */
export function getParliamentHttp(): ParliamentHttpService {
  if (!service)
    throw new Error('Parliament transport not initialized; call initParliamentHttp in setup.');
  return service;
}
/** Dispose shared queues and call deadlines from createApp.teardown. */
export function disposeParliamentHttp(): void {
  service?.dispose();
  service = undefined;
}
