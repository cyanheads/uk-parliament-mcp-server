/**
 * @fileoverview Transport resilience tested at injected network and clock boundaries.
 * @module tests/services/parliament-http/parliament-http-service.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ParliamentCall,
  type ParliamentExchange,
  ParliamentHttpService,
} from '@/services/parliament-http/parliament-http-service.js';
import type { Api } from '@/services/parliament-http/parliament-models.js';

const schema = z.object({ id: z.string(), count: z.number().nullable().optional() });
const services: ParliamentHttpService[] = [];
function service(exchange: ParliamentExchange): ParliamentHttpService {
  const result = new ParliamentHttpService({
    exchange,
    clock: {
      now: () => Date.now(),
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout,
    },
  });
  services.push(result);
  return result;
}
function abortedResponse(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
/** An upstream that answers after `delayMs` of fake time unless the request is aborted first. */
function answersAfter(delayMs: number, response: () => Response): ParliamentExchange {
  return (_url, _timeoutMs, _ctx, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(response()), delayMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
}
/** Tracks settlement so a test can show a call is still pending one millisecond before it ends. */
function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    () => {
      state.settled = true;
    },
  );
  return state;
}
/** Log records whose context names the fetch layer's classification. */
function fetchRecords(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls
    .map(
      (args) => (args[1] as { extra?: { errorSource?: unknown } } | undefined)?.extra?.errorSource,
    )
    .filter((source) => source !== undefined);
}

describe('Parliament HTTP boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
  });
  afterEach(() => {
    for (const current of services.splice(0)) current.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fixes origins and query allowlists before I/O', () => {
    const exchange = vi.fn<ParliamentExchange>();
    const http = service(exchange);
    expect(
      http.url(
        'members',
        '/api/Members/Search',
        { Name: 'A&B', House: 1, ids: ['3', '4'], absent: undefined },
        ['Name', 'House', 'ids'],
      ).href,
    ).toBe('https://members-api.parliament.uk/api/Members/Search?Name=A%26B&House=1&ids=3&ids=4');
    for (const path of [
      'https://evil.test',
      '//evil.test/a',
      '/a?redirect=x',
      '/a#fragment',
      '/\\evil.test',
    ])
      expect(() => http.url('bills', path)).toThrow();
    expect(() => http.url('bills', '/api/v1/Bills', { arbitrary: 'value' }, ['take'])).toThrow();
    expect(exchange).not.toHaveBeenCalled();
  });

  it('validates raw JSON once, preserving omitted/null values and dropping extra properties', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockResolvedValueOnce(Response.json({ id: '42', count: null, extra: 'not public' }))
      .mockResolvedValueOnce(Response.json({ id: '43' }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    expect((await http.get(call, 'bills', '/one', schema)).data).toEqual({ id: '42', count: null });
    const result = await http.get(call, 'bills', '/two', schema);
    expect(result.data).toEqual({ id: '43' });
    expect(result.source).toEqual({
      api: 'bills',
      url: 'https://bills-api.parliament.uk/two',
      retrievedAt: '2026-10-01T00:00:00.000Z',
      licenceUrl:
        'https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/',
    });
  });

  it.each([
    {
      body: 'not json',
      status: 200,
      code: JsonRpcErrorCode.SerializationError,
      reason: 'upstream_not_json',
    },
    {
      body: '{}',
      status: 200,
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_contract_mismatch',
    },
    { body: '', status: 400, code: JsonRpcErrorCode.InvalidParams, reason: 'http_invalid_params' },
    { body: '', status: 403, code: JsonRpcErrorCode.Forbidden, reason: 'http_forbidden' },
    {
      body: '',
      status: 404,
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'http_route_missing',
    },
    { body: '', status: 422, code: JsonRpcErrorCode.InvalidParams, reason: 'http_invalid_params' },
    {
      body: '',
      status: 302,
      code: JsonRpcErrorCode.InvalidRequest,
      reason: 'http_invalid_request',
    },
  ])('does not retry status $status ($reason)', async ({ body, status, code, reason }) => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation(async () => new Response(body, { status }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    await expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
      code,
      data: { reason },
    });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it.each(['network', 'html', '503'])(
    'retries transient %s failures through the full body boundary',
    async (failure) => {
      const exchange = vi
        .fn<ParliamentExchange>()
        .mockImplementationOnce(async () => {
          if (failure === 'network') throw new TypeError('socket closed');
          return new Response(failure === 'html' ? '<!doctype html><html>unavailable</html>' : '', {
            status: failure === '503' ? 503 : 200,
          });
        })
        .mockResolvedValueOnce(Response.json({ id: '42' }));
      const http = service(exchange);
      using call = http.beginCall(createMockContext());
      const pending = http.get(call, 'bills', '/one', schema);
      const assertion = expect(pending).resolves.toMatchObject({ data: { id: '42' } });
      await vi.runAllTimersAsync();
      await assertion;
      expect(exchange).toHaveBeenCalledTimes(2);
    },
  );

  it('caps retries at three network attempts', async () => {
    const exchange = vi.fn<ParliamentExchange>().mockRejectedValue(new TypeError('offline'));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const assertion = expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(3);
  });

  it('cancels active and queued requests without another attempt', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation((_url, _timeoutMs, _ctx, signal) => abortedResponse(signal));
    const http = service(exchange);
    const controller = new AbortController();
    using call = http.beginCall(createMockContext({ signal: controller.signal }));
    const pending = Array.from({ length: 3 }, () => http.get(call, 'bills', '/one', schema));
    const settled = Promise.allSettled(pending);
    await vi.advanceTimersByTimeAsync(0);
    expect(exchange).toHaveBeenCalledTimes(2);
    const reason = new DOMException('Caller cancelled selection.', 'AbortError');
    controller.abort(reason);
    expect(await settled).toEqual(
      Array.from({ length: 3 }, () => ({ status: 'rejected', reason })),
    );
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(exchange.mock.calls.map((args) => args[3].reason)).toEqual([reason, reason]);
  });

  it('rejects the 33rd queued request and leaves two requests in flight', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation((_url, _timeoutMs, _ctx, signal) => abortedResponse(signal));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = Array.from({ length: 34 }, () => http.get(call, 'bills', '/one', schema));
    const settled = Promise.allSettled(pending);
    await vi.advanceTimersByTimeAsync(0);
    await expect(http.get(call, 'bills', '/overflow', schema)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'queue_full' },
    });
    expect(exchange).toHaveBeenCalledTimes(2);
    http.dispose();
    expect((await settled).every((result) => result.status === 'rejected')).toBe(true);
  });

  it('shares a capped Retry-After cooldown with concurrent requests on the same origin', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '100' } }))
      .mockImplementation(async () => Response.json({ id: '42' }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const first = http.get(call, 'bills', '/one', schema);
    await vi.advanceTimersByTimeAsync(0);
    const second = http.get(call, 'bills', '/two', schema);
    await vi.advanceTimersByTimeAsync(7999);
    expect(exchange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(exchange).toHaveBeenCalledTimes(3);
  });

  it('uses one deadline across consecutive requests rather than resetting the call clock', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation(async () => Response.json({ id: '42' }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    await vi.advanceTimersByTimeAsync(44000);
    await http.get(call, 'bills', '/one', schema);
    expect(exchange.mock.calls[0]?.[1]).toBe(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(http.get(call, 'members', '/two', schema)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
    });
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('aborts a stalled response body on caller cancellation', async () => {
    const exchange = vi.fn<ParliamentExchange>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id":'));
            },
          }),
        ),
    );
    const http = service(exchange);
    const controller = new AbortController();
    using call = http.beginCall(createMockContext({ signal: controller.signal }));
    let settled = false;
    const pending = http.get(call, 'bills', '/one', schema).finally(() => {
      settled = true;
    });
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new DOMException('Body cancelled.', 'AbortError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('reads a stalled body on one attempt until the call deadline, then cancels the stream', async () => {
    const cancel = vi.fn();
    const exchange = vi.fn<ParliamentExchange>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{'));
            },
            cancel,
          }),
        ),
    );
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'bills', '/one', schema);
    const state = track(pending);
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'call_deadline_exceeded' },
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(exchange.mock.calls.map((args) => args[1])).toEqual([45_000]);
  });

  it('gives a stalled exchange one attempt bounded by the whole call budget', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation((_url, _timeoutMs, _ctx, signal) => abortedResponse(signal));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'questions', '/one', schema);
    const state = track(pending);
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'Parliament call exceeded its 45000 ms deadline.',
      data: { reason: 'call_deadline_exceeded' },
    });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(exchange.mock.calls[0]?.[1]).toBe(45_000);
    // The exchange sees a deadline, not a caller abort.
    expect(exchange.mock.calls[0]?.[3].reason).toMatchObject({
      name: 'TimeoutError',
      message: 'Parliament call exceeded its 45000 ms deadline.',
    });
  });

  it('resolves a slow answer on its single attempt', async () => {
    const exchange = vi.fn(answersAfter(30_000, () => Response.json({ id: '42' })));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'questions', '/one', schema);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toMatchObject({ data: { id: '42' } });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(exchange.mock.calls[0]?.[1]).toBe(45_000);
  });

  it('surfaces a slow HTTP 500 at once instead of repeating it into the deadline', async () => {
    const exchange = vi.fn(answersAfter(31_000, () => new Response('', { status: 500 })));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'questions', '/one', schema);
    const state = track(pending);
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 500, reason: 'http_server_error' },
    });
    await vi.advanceTimersByTimeAsync(30_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('retries fast 503s twice inside the remaining budget and keeps the reason through exhaustion', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation(async () => new Response('', { status: 503 }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'bills', '/one', schema);
    const assertion = expect(pending).rejects.toBeInstanceOf(McpError);
    await vi.runAllTimersAsync();
    await assertion;
    const error = (await pending.catch((caught: unknown) => caught)) as McpError;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('UK Parliament returned HTTP 503. (failed after 3 attempts)');
    expect(error.data).toMatchObject({
      status: 503,
      reason: 'http_server_error',
      retryAttempts: 3,
      operation: 'parliament.bills',
    });
    expect(error.data).not.toHaveProperty('retryable');
    // Backoff 1,000 ms then 2,000 ms at the jitter midpoint; each attempt gets what is left.
    expect(exchange.mock.calls.map((args) => args[1])).toEqual([45_000, 44_000, 42_000]);
  });

  it.each([
    { failedAtMs: 21_875, calls: 2, settledAtMs: 44_750 },
    { failedAtMs: 21_876, calls: 1, settledAtMs: 21_876 },
  ])(
    'retries a 503 after $failedAtMs ms only while the budget after backoff covers another such attempt',
    async ({ failedAtMs, calls, settledAtMs }) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const exchange = vi.fn(answersAfter(failedAtMs, () => new Response('', { status: 503 })));
      const http = service(exchange);
      using call = http.beginCall(createMockContext());
      const pending = http.get(call, 'committees', '/one', schema);
      const state = track(pending);
      const assertion = expect(pending).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { status: 503, reason: 'http_server_error' },
      });
      await vi.advanceTimersByTimeAsync(settledAtMs - 1);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(exchange).toHaveBeenCalledTimes(calls);
      expect(exchange.mock.calls[0]?.[1]).toBe(45_000);
      if (calls === 2) expect(exchange.mock.calls[1]?.[1]).toBe(45_000 - failedAtMs - 1000);
    },
  );

  it.each([
    { status: 500, calls: 3 },
    { status: 501, calls: 1 },
    { status: 502, calls: 3 },
    { status: 503, calls: 3 },
    { status: 504, calls: 3 },
    { status: 505, calls: 1 },
  ])(
    'maps HTTP $status to http_server_error after $calls attempt(s)',
    async ({ status, calls }) => {
      const exchange = vi
        .fn<ParliamentExchange>()
        .mockImplementation(async () => new Response('', { status }));
      const http = service(exchange);
      using call = http.beginCall(createMockContext());
      const assertion = expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { status, reason: 'http_server_error' },
      });
      await vi.runAllTimersAsync();
      await assertion;
      expect(exchange).toHaveBeenCalledTimes(calls);
    },
  );

  it('reports a 429 whose Retry-After outlasts the budget instead of sleeping into the deadline', async () => {
    const exchange = vi.fn(
      answersAfter(
        40_000,
        () => new Response('', { status: 429, headers: { 'Retry-After': '8' } }),
      ),
    );
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'members', '/one', schema);
    const state = track(pending);
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { status: 429, reason: 'http_rate_limited', retryAfter: '8' },
    });
    await vi.advanceTimersByTimeAsync(39_999);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('surfaces a fast late 429 at once when its Retry-After cooldown outlasts the remaining budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation(
        async () => new Response('', { status: 429, headers: { 'Retry-After': '8' } }),
      );
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    // 7,000 ms remain: more than a backoff, less than the 8,000 ms the origin asked to wait.
    await vi.advanceTimersByTimeAsync(38_000);
    const pending = http.get(call, 'members', '/one', schema);
    const state = track(pending);
    const assertion = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { status: 429, reason: 'http_rate_limited', retryAfter: '8' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.settled).toBe(true);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('treats the exchange timing out on the remaining budget as the call deadline', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockImplementation(
        (_url, timeoutMs) =>
          new Promise((_resolve, reject) =>
            setTimeout(
              () => reject(timeout('fetch GET timed out.', { errorSource: 'FetchTimeout' })),
              timeoutMs - 1,
            ),
          ),
      );
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const assertion = expect(http.get(call, 'hansard', '/one', schema)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'call_deadline_exceeded' },
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('records the deadline as a timeout and a caller abort as cancellation at the real fetch boundary', async () => {
    vi.stubGlobal('fetch', (_input: unknown, init: RequestInit) => abortedResponse(init.signal!));
    const info = vi.spyOn(logger, 'info');
    const error = vi.spyOn(logger, 'error');
    const http = new ParliamentHttpService();
    services.push(http);
    {
      using call = http.beginCall(createMockContext());
      const assertion = expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
        data: { reason: 'call_deadline_exceeded' },
      });
      await vi.advanceTimersByTimeAsync(45_000);
      await assertion;
    }
    // The fetch layer records a timeout at info; the failure still reaches the caller as an error.
    expect(fetchRecords(info)).toEqual(['FetchSignalTimeout']);
    expect(fetchRecords(error)).toEqual([]);
    const controller = new AbortController();
    {
      using call = http.beginCall(createMockContext({ signal: controller.signal }));
      const pending = http.get(call, 'bills', '/one', schema);
      await vi.advanceTimersByTimeAsync(0);
      const reason = new DOMException('Caller left.', 'AbortError');
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    }
    expect(fetchRecords(info)).toEqual(['FetchSignalTimeout', 'FetchAborted']);
    expect(fetchRecords(error)).toEqual([]);
  });

  it('cancels retry backoff before another network operation starts', async () => {
    const exchange = vi.fn<ParliamentExchange>().mockRejectedValue(new TypeError('offline'));
    const http = service(exchange);
    const controller = new AbortController();
    using call = http.beginCall(createMockContext({ signal: controller.signal }));
    const assertion = expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
      message: 'Cancel backoff.',
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new DOMException('Cancel backoff.', 'AbortError'));
    await vi.runAllTimersAsync();
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('applies HTTP-date Retry-After to the same shared cooldown', async () => {
    const exchange = vi
      .fn<ParliamentExchange>()
      .mockResolvedValueOnce(
        new Response('', {
          status: 429,
          headers: { 'Retry-After': 'Thu, 01 Oct 2026 00:00:06 GMT' },
        }),
      )
      .mockImplementation(async () => Response.json({ id: '42' }));
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const pending = http.get(call, 'members', '/one', schema);
    await vi.advanceTimersByTimeAsync(5999);
    expect(exchange).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ data: { id: '42' } });
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  it('rethrows a caller abort untouched when the exchange then fails at the network layer', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Caller left mid-request.', 'AbortError');
    const exchange = vi.fn<ParliamentExchange>().mockImplementation(
      (_url, _timeoutMs, _ctx, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new TypeError('socket closed')), {
            once: true,
          }),
        ),
    );
    const http = service(exchange);
    using call = http.beginCall(createMockContext({ signal: controller.signal }));
    const pending = http.get(call, 'bills', '/one', schema);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('reports the call deadline, not a network failure, when the deadline cuts the exchange', async () => {
    const exchange = vi.fn<ParliamentExchange>().mockImplementation(
      (_url, _timeoutMs, _ctx, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new TypeError('socket closed')), {
            once: true,
          }),
        ),
    );
    const http = service(exchange);
    using call = http.beginCall(createMockContext());
    const assertion = expect(http.get(call, 'bills', '/one', schema)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'call_deadline_exceeded' },
    });
    await vi.advanceTimersByTimeAsync(45_000);
    await assertion;
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  describe('upstream failure reasons through the production exchange', () => {
    /** `fetchWithTimeout` over a stubbed `fetch`; every request the transport sends is counted. */
    function production(answer: () => Response | Promise<Response>) {
      let requests = 0;
      vi.stubGlobal('fetch', async () => {
        requests++;
        return answer();
      });
      const http = new ParliamentHttpService();
      services.push(http);
      return { http, requests: () => requests };
    }
    /** Run one `get` (or `find`) to settlement, retries and backoff included. */
    async function settle(
      http: ParliamentHttpService,
      method: 'get' | 'find' = 'get',
      context = createMockContext(),
    ): Promise<unknown> {
      using call = http.beginCall(context);
      const pending = http[method](call, 'bills', '/one', schema).then(
        (value) => ({ settled: 'resolved', value }),
        (error: unknown) => error,
      );
      await vi.runAllTimersAsync();
      return pending;
    }
    /** Bun rejects with a TypeError carrying the transport code and the full request URL. */
    function bunNetworkError(code: string): TypeError {
      return Object.assign(
        new TypeError(`${code}: The socket connection was closed unexpectedly. secret-detail`),
        { code, path: 'https://bills-api.parliament.uk/one?token=secret-detail', errno: 0 },
      );
    }
    /** Node's fetch rejects with a bare TypeError and puts the transport code on its cause. */
    function nodeNetworkError(code: string, message = 'fetch failed'): TypeError {
      return new TypeError(message, {
        cause: Object.assign(new Error('other side closed secret-detail'), { code }),
      });
    }
    /** A 200 whose body fails partway through, as a reset connection does. */
    function failingBody(error: unknown): Response {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":'));
            controller.error(error);
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }
    const html = '<!doctype html><html><body>Bot check</body></html>';

    it.each([
      {
        name: 'HTTP 404 from a get route',
        answer: () => new Response(null, { status: 404 }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'http_route_missing',
        retryable: false,
        attempts: 1,
      },
      {
        name: 'HTTP 425',
        answer: () => new Response(null, { status: 425 }),
        code: JsonRpcErrorCode.Timeout,
        reason: 'http_timeout',
        retryable: true,
        attempts: 1,
      },
      {
        name: 'HTTP 422',
        answer: () => new Response(null, { status: 422 }),
        code: JsonRpcErrorCode.InvalidParams,
        reason: 'http_invalid_params',
        retryable: false,
        attempts: 1,
      },
      {
        name: 'a 200 HTML page under a JSON content type',
        answer: () => new Response(html, { headers: { 'Content-Type': 'application/json' } }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_html',
        retryable: true,
        attempts: 3,
      },
      {
        name: 'a 200 text/plain body',
        answer: () =>
          new Response('Service temporarily paused', { headers: { 'Content-Type': 'text/plain' } }),
        code: JsonRpcErrorCode.SerializationError,
        reason: 'upstream_not_json',
        retryable: undefined,
        attempts: 1,
      },
      {
        name: 'a 200 empty body',
        answer: () => new Response('', { headers: { 'Content-Type': 'application/json' } }),
        code: JsonRpcErrorCode.SerializationError,
        reason: 'upstream_not_json',
        retryable: undefined,
        attempts: 1,
      },
      {
        name: 'a 200 JSON body failing the route schema',
        answer: () => Response.json({ unexpected: true }),
        code: JsonRpcErrorCode.ServiceUnavailable,
        reason: 'upstream_contract_mismatch',
        retryable: false,
        attempts: 1,
      },
    ])('maps $name to $reason', async ({ answer, code, reason, retryable, attempts }) => {
      const { http, requests } = production(answer);
      const error = await settle(http);
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({ code, data: { reason } });
      if (retryable === undefined) expect((error as McpError).data).not.toHaveProperty('retryable');
      else expect((error as McpError).data).toMatchObject({ retryable });
      expect((error as McpError).code).not.toBe(JsonRpcErrorCode.NotFound);
      expect(requests()).toBe(attempts);
    });

    /** The issue's status table: code, reason and retryable for every status `httpFailure` sees. */
    function expectedFailure(status: number) {
      const { ServiceUnavailable, InvalidRequest, InvalidParams, Unauthorized } = JsonRpcErrorCode;
      const { Forbidden, Timeout, Conflict, RateLimited } = JsonRpcErrorCode;
      if (status === 501)
        return { code: ServiceUnavailable, reason: 'http_server_error', retryable: false };
      if (status >= 500) return { code: ServiceUnavailable, reason: 'http_server_error' };
      if (status === 404)
        return { code: ServiceUnavailable, reason: 'http_route_missing', retryable: false };
      if (status < 400)
        return { code: InvalidRequest, reason: 'http_invalid_request', retryable: false };
      if (status === 400 || status === 422)
        return { code: InvalidParams, reason: 'http_invalid_params', retryable: false };
      if (status === 401)
        return { code: Unauthorized, reason: 'http_unauthorized', retryable: false };
      if (status === 402 || status === 403)
        return { code: Forbidden, reason: 'http_forbidden', retryable: false };
      if (status === 408 || status === 425)
        return { code: Timeout, reason: 'http_timeout', retryable: true };
      if (status === 409 || status === 423 || status === 424)
        return { code: Conflict, reason: 'http_conflict', retryable: false };
      if (status === 429)
        return { code: RateLimited, reason: 'http_rate_limited', retryable: true };
      return { code: InvalidRequest, reason: 'http_invalid_request', retryable: false };
    }

    it('gives every HTTP status from 300 to 599 a reason, retrying only the statuses it retried before', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const mismatches: unknown[] = [];
      for (let status = 300; status <= 599; status++) {
        const { http, requests } = production(() => new Response(null, { status }));
        const error = await settle(http);
        const expected = expectedFailure(status);
        const data = error instanceof McpError ? error.data : undefined;
        const actual = {
          code: error instanceof McpError ? error.code : undefined,
          reason: data?.reason,
          ...(data && 'retryable' in data ? { retryable: data.retryable } : {}),
          status: data?.status,
        };
        const attempts = [408, 429, 500, 502, 503, 504].includes(status) ? 3 : 1;
        if (
          JSON.stringify(actual) !== JSON.stringify({ ...expected, status }) ||
          requests() !== attempts
        )
          mismatches.push({ status, actual, attempts: requests() });
      }
      expect(mismatches).toEqual([]);
    });

    it('keeps an HTTP 408 that outlasted the retry loop retryable, with its reason', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { http, requests } = production(() => new Response(null, { status: 408 }));
      const error = (await settle(http)) as McpError;
      expect(requests()).toBe(3);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.message).toBe(
        'Fetch failed for https://bills-api.parliament.uk/…. Status: 408 (failed after 3 attempts)',
      );
      expect(error.data).toMatchObject({
        status: 408,
        reason: 'http_timeout',
        retryable: true,
        retryAttempts: 3,
        operation: 'parliament.bills',
      });
    });

    it('carries upstream_html through an exhausted retry loop', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const { http, requests } = production(
        () => new Response(html, { headers: { 'Content-Type': 'text/html' } }),
      );
      const error = (await settle(http)) as McpError;
      expect(requests()).toBe(3);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toBe(
        'Parliament returned an HTML error page instead of JSON. (failed after 3 attempts)',
      );
      expect(error.data).toEqual({
        reason: 'upstream_html',
        retryable: true,
        retryAttempts: 3,
        operation: 'parliament.bills',
      });
    });

    it.each([
      {
        name: 'Bun reset before headers',
        failure: () => Promise.reject(bunNetworkError('ECONNRESET')),
        transport: 'ECONNRESET',
      },
      {
        name: 'Bun refused connection',
        failure: () => Promise.reject(bunNetworkError('ECONNREFUSED')),
        transport: 'ECONNREFUSED',
      },
      {
        name: 'Node socket failure',
        failure: () => Promise.reject(nodeNetworkError('UND_ERR_SOCKET')),
        transport: 'UND_ERR_SOCKET',
      },
      {
        name: 'Node connect timeout',
        failure: () => Promise.reject(nodeNetworkError('UND_ERR_CONNECT_TIMEOUT')),
        transport: 'UND_ERR_CONNECT_TIMEOUT',
      },
      {
        name: 'Bun reset mid-body',
        failure: () => failingBody(bunNetworkError('ECONNRESET')),
        transport: 'ECONNRESET',
      },
      {
        name: 'Node reset mid-body',
        failure: () => failingBody(nodeNetworkError('UND_ERR_SOCKET', 'terminated')),
        transport: 'UND_ERR_SOCKET',
      },
    ])(
      'maps a $name to network_error naming only the transport code',
      async ({ failure, transport }) => {
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const { http, requests } = production(failure);
        const error = (await settle(http)) as McpError;
        expect(requests()).toBe(3);
        expect(error).toBeInstanceOf(McpError);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.message).toBe(
          `Parliament network request failed (${transport}). (failed after 3 attempts)`,
        );
        expect(error.data).toEqual({
          reason: 'network_error',
          retryable: true,
          retryAttempts: 3,
          operation: 'parliament.bills',
        });
        expect(JSON.stringify({ message: error.message, data: error.data })).not.toMatch(
          /secret-detail|parliament\.uk/,
        );
      },
    );

    it('resolves a find 404 to a miss in one attempt and propagates every other failure', async () => {
      const missing = production(
        () => new Response('The resource 1 was not found', { status: 404 }),
      );
      expect(await settle(missing.http, 'find')).toEqual({ settled: 'resolved', value: undefined });
      expect(missing.requests()).toBe(1);
      const rejected = production(() => new Response(null, { status: 422 }));
      expect(await settle(rejected.http, 'find')).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'http_invalid_params', status: 422 },
      });
      const mismatch = production(() => Response.json({ unexpected: true }));
      expect(await settle(mismatch.http, 'find')).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      });
    });

    it('logs the route and first schema issue on a contract mismatch, never the body or a received value', async () => {
      const { http } = production(() => Response.json({ id: 42, count: 'SENTINEL-VALUE' }));
      const context = createMockContext();
      using call = http.beginCall(context);
      const error = await http
        .get(call, 'bills', '/api/v1/Bills/7', schema, { Take: 'SENTINEL-QUERY' }, ['Take'])
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Parliament JSON did not match the selected API contract.',
      });
      expect((error as McpError).data).toEqual({
        reason: 'upstream_contract_mismatch',
        retryable: false,
      });
      const log = context.log as MockContextLogger;
      expect(log.calls).toEqual([
        {
          level: 'warning',
          msg: 'Parliament JSON did not match the selected API contract.',
          data: {
            api: 'bills',
            route: '/api/v1/Bills/7',
            issuePath: 'id',
            issueCode: 'invalid_type',
          },
        },
      ]);
      expect(JSON.stringify(log.calls)).not.toContain('SENTINEL');
    });
  });

  describe('side reads', () => {
    const total = z.number().int().nonnegative();
    const item = z.object({ id: z.string() });
    /** `/count` answers as `count` says; `/held/*` waits for `release()`; anything else answers at once. */
    function origin(count: (signal: AbortSignal) => Response | Promise<Response>) {
      const held = Promise.withResolvers<void>();
      const exchange = vi.fn<ParliamentExchange>(async (url, _timeoutMs, _ctx, signal) => {
        if (url.pathname === '/count') return count(signal);
        if (url.pathname.startsWith('/held/'))
          await Promise.race([held.promise, abortedResponse(signal)]);
        return Response.json({ id: url.pathname });
      });
      return { http: service(exchange), exchange, release: held.resolve };
    }
    /** Both slots are free and nobody waits: two more requests reach the upstream without a clock advance. */
    async function expectIdle(
      { http, exchange }: ReturnType<typeof origin>,
      call: ParliamentCall,
      api: Api,
    ) {
      const sent = exchange.mock.calls.length;
      const probes = ['/idle/a', '/idle/b'].map((path) => http.get(call, api, path, item));
      await vi.advanceTimersByTimeAsync(0);
      expect(exchange.mock.calls.slice(sent).map((args) => args[0].pathname)).toEqual([
        '/idle/a',
        '/idle/b',
      ]);
      await Promise.all(probes);
    }
    /** A count that answers `value` once `answer` resolves, or rejects when its request is aborted. */
    function heldCount(answer: Promise<void>, value: number) {
      return async (signal: AbortSignal) => {
        await Promise.race([answer, abortedResponse(signal)]);
        return Response.json(value);
      };
    }

    it('makes one attempt on a free slot and adds no wait once it has answered', async () => {
      const { http, exchange } = origin(() => Response.json(16));
      using call = http.beginCall(createMockContext());
      await using side = http.sideRead(call, 'commons_votes', '/count', total, { q: 'x' }, ['q']);
      await vi.advanceTimersByTimeAsync(0);
      const startedAt = Date.now();
      await expect(side.settle()).resolves.toEqual({ status: 'ok', data: 16 });
      expect(Date.now()).toBe(startedAt);
      expect(exchange.mock.calls.map((args) => args[0].href)).toEqual([
        'https://commonsvotes-api.parliament.uk/count?q=x',
      ]);
    });

    it.each([
      ['HTTP 500', () => new Response('', { status: 500 })],
      ['HTTP 503', () => new Response('', { status: 503 })],
      ['HTTP 429', () => new Response('', { status: 429, headers: { 'Retry-After': '2' } })],
      [
        'a network failure',
        () => {
          throw new TypeError('socket closed');
        },
      ],
      ['a fractional body', () => Response.json(1.5)],
      ['an array body', () => Response.json([])],
      ['an HTML page', () => new Response('<!doctype html><html>busy</html>')],
    ])('settles %s as failed after one attempt, with no retry', async (_name, answer) => {
      const { http, exchange } = origin(answer);
      using call = http.beginCall(createMockContext());
      await using side = http.sideRead(call, 'lords_votes', '/count', total);
      await expect(side.settle()).resolves.toEqual({ status: 'failed' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(exchange).toHaveBeenCalledTimes(1);
    });

    it('is skipped while two requests hold the origin, and never takes a waiting position', async () => {
      const { http, exchange, release } = origin(() => Response.json(1));
      using call = http.beginCall(createMockContext());
      // Two in flight and 31 waiting: one waiting position is left.
      const pending = Array.from({ length: 33 }, (_, index) =>
        http.get(call, 'bills', `/held/${index}`, item),
      );
      await vi.advanceTimersByTimeAsync(0);
      for (let index = 0; index < 5; index++) {
        await using side = http.sideRead(call, 'bills', '/count', total);
        await expect(side.settle()).resolves.toEqual({ status: 'skipped' });
      }
      // The last waiting position is still free, then the queue is full.
      pending.push(http.get(call, 'bills', '/held/33', item));
      await expect(http.get(call, 'bills', '/held/overflow', item)).rejects.toMatchObject({
        data: { reason: 'queue_full' },
      });
      expect(exchange.mock.calls.map((args) => args[0].pathname)).toEqual(['/held/0', '/held/1']);
      release();
      await expect(Promise.all(pending)).resolves.toHaveLength(34);
      // Another origin's slots are its own.
      await using other = http.sideRead(call, 'members', '/count', total);
      await expect(other.settle()).resolves.toEqual({ status: 'ok', data: 1 });
    });

    it("sets the shared cooldown from its own 429, which the origin's requests honor and side reads skip", async () => {
      const { http, exchange } = origin(
        () => new Response('', { status: 429, headers: { 'Retry-After': '3' } }),
      );
      using call = http.beginCall(createMockContext());
      {
        await using side = http.sideRead(call, 'lords_votes', '/count', total);
        await expect(side.settle()).resolves.toEqual({ status: 'failed' });
      }
      const page = http.get(call, 'lords_votes', '/page', item);
      {
        await using cooling = http.sideRead(call, 'lords_votes', '/count', total);
        await expect(cooling.settle()).resolves.toEqual({ status: 'skipped' });
      }
      await vi.advanceTimersByTimeAsync(2999);
      expect(exchange).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(page).resolves.toMatchObject({ data: { id: '/page' } });
      expect(exchange.mock.calls.map((args) => args[0].pathname)).toEqual(['/count', '/page']);
    });

    it('aborts a stalled body 1 s after settle and leaves no timer or listener behind', async () => {
      const cancel = vi.fn();
      // Listeners the transport puts on the side read's own signal while it reads the body.
      const added: unknown[] = [];
      const removed: unknown[] = [];
      const { http } = origin((signal) => {
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);
        signal.addEventListener = (type: string, listener: EventListener, options?: unknown) => {
          added.push(listener);
          add(type, listener, options as AddEventListenerOptions);
        };
        signal.removeEventListener = (type: string, listener: EventListener) => {
          removed.push(listener);
          remove(type, listener);
        };
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('1'));
            },
            cancel,
          }),
        );
      });
      using call = http.beginCall(createMockContext());
      const timers = vi.getTimerCount();
      await using side = http.sideRead(call, 'commons_votes', '/count', total);
      await vi.advanceTimersByTimeAsync(400);
      const settled = side.settle();
      const state = track(settled);
      await vi.advanceTimersByTimeAsync(999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settled).resolves.toEqual({ status: 'aborted' });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(timers);
      expect(added).toHaveLength(1);
      expect(removed).toEqual(added);
    });

    it.each(['stalled', 'answered'] as const)(
      "rejects with the caller's cancellation while %s",
      async (state) => {
        const { http } = origin((signal) =>
          state === 'answered' ? Response.json(3) : abortedResponse(signal),
        );
        const controller = new AbortController();
        using call = http.beginCall(createMockContext({ signal: controller.signal }));
        await using side = http.sideRead(call, 'lords_votes', '/count', total);
        await vi.advanceTimersByTimeAsync(0);
        const reason = new DOMException('Caller left.', 'AbortError');
        const settled = side.settle();
        const assertion = expect(settled).rejects.toBe(reason);
        if (state === 'answered') controller.abort(reason);
        else {
          await vi.advanceTimersByTimeAsync(300);
          controller.abort(reason);
        }
        await assertion;
      },
    );

    it('stops at the call deadline when it falls inside the grace, never after it', async () => {
      const { http } = origin((signal) => abortedResponse(signal));
      using call = http.beginCall(createMockContext());
      await vi.advanceTimersByTimeAsync(44_500);
      await using side = http.sideRead(call, 'commons_votes', '/count', total);
      const settled = side.settle();
      const state = track(settled);
      await vi.advanceTimersByTimeAsync(499);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settled).resolves.toEqual({ status: 'aborted' });
    });

    it('is skipped once the call has ended', async () => {
      const { http, exchange } = origin(() => Response.json(1));
      const call = http.beginCall(createMockContext());
      call[Symbol.dispose]();
      await using side = http.sideRead(call, 'bills', '/count', total);
      await expect(side.settle()).resolves.toEqual({ status: 'skipped' });
      expect(exchange).not.toHaveBeenCalled();
    });

    it('disposal aborts a running side read, waits for it and frees its slot', async () => {
      const { http, exchange, release } = origin((signal) => abortedResponse(signal));
      using call = http.beginCall(createMockContext());
      const side = http.sideRead(call, 'bills', '/count', total);
      const signal = exchange.mock.calls[0]?.[3];
      expect(signal?.aborted).toBe(false);
      await side[Symbol.asyncDispose]();
      expect(signal?.aborted).toBe(true);
      // Both slots are free again: two held requests start together.
      const pages = ['/held/a', '/held/b'].map((path) => http.get(call, 'bills', path, item));
      await vi.advanceTimersByTimeAsync(0);
      expect(exchange).toHaveBeenCalledTimes(3);
      release();
      await expect(Promise.all(pages)).resolves.toHaveLength(2);
    });

    it("gives its slot to another caller's request that would otherwise wait, and settles yielded", async () => {
      let counts = 0;
      const upstream = origin((signal) =>
        ++counts === 1 ? Response.json(1) : abortedResponse(signal),
      );
      const { http, exchange, release } = upstream;
      using call = http.beginCall(createMockContext());
      using other = http.beginCall(createMockContext());
      {
        // A side read that already answered has released its slot and is no longer a candidate.
        await using earlier = http.sideRead(call, 'commons_votes', '/count', total);
        await expect(earlier.settle()).resolves.toEqual({ status: 'ok', data: 1 });
      }
      exchange.mockClear();
      // The call's own request holds one slot and its side read the other; neither answers.
      const page = http.get(call, 'commons_votes', '/held/page', item);
      await using side = http.sideRead(call, 'commons_votes', '/count', total);
      await vi.advanceTimersByTimeAsync(0);
      const countSignal = exchange.mock.calls.find(([url]) => url.pathname === '/count')?.[3];
      const startedAt = Date.now();
      const theirs = http.get(other, 'commons_votes', '/theirs', item);
      await vi.advanceTimersByTimeAsync(0);
      expect(exchange.mock.calls.map((args) => args[0].pathname).sort()).toEqual([
        '/count',
        '/held/page',
        '/theirs',
      ]);
      expect(countSignal?.aborted).toBe(true);
      await expect(theirs).resolves.toMatchObject({ data: { id: '/theirs' } });
      await expect(side.settle()).resolves.toEqual({ status: 'yielded' });
      expect(Date.now()).toBe(startedAt);
      release();
      await expect(page).resolves.toMatchObject({ data: { id: '/held/page' } });
      await expectIdle(upstream, call, 'commons_votes');
    });

    it("runs to its answer beside the call's own request while nobody waits", async () => {
      const answer = Promise.withResolvers<void>();
      const upstream = origin(heldCount(answer.promise, 4));
      const { http, exchange, release } = upstream;
      using call = http.beginCall(createMockContext());
      const page = http.get(call, 'commons_votes', '/held/page', item);
      await using side = http.sideRead(call, 'commons_votes', '/count', total);
      await vi.advanceTimersByTimeAsync(0);
      // The page's release dispatches the origin with nobody waiting, so the count keeps its slot.
      release();
      await expect(page).resolves.toMatchObject({ data: { id: '/held/page' } });
      const settled = side.settle();
      await vi.advanceTimersByTimeAsync(500);
      answer.resolve();
      await expect(settled).resolves.toEqual({ status: 'ok', data: 4 });
      expect(exchange.mock.calls.find(([url]) => url.pathname === '/count')?.[3].aborted).toBe(
        false,
      );
      await expectIdle(upstream, call, 'commons_votes');
    });

    it.each([
      { waiters: 1, outcome: { status: 'ok', data: 3 } },
      { waiters: 2, outcome: { status: 'yielded' } },
    ])(
      'keeps its slot while a cooldown holds $waiters waiter(s), then yields only to a waiter the free slot cannot serve',
      async ({ waiters, outcome }) => {
        const answer = Promise.withResolvers<void>();
        let counts = 0;
        const upstream = origin((signal) =>
          ++counts === 2
            ? new Response('', { status: 429, headers: { 'Retry-After': '2' } })
            : heldCount(answer.promise, 3)(signal),
        );
        const { http, exchange } = upstream;
        using call = http.beginCall(createMockContext());
        await using side = http.sideRead(call, 'lords_votes', '/count', total);
        {
          // A second side read takes the other slot, answers 429 and frees it under a 2 s cooldown.
          await using limited = http.sideRead(call, 'lords_votes', '/count', total);
          await expect(limited.settle()).resolves.toEqual({ status: 'failed' });
        }
        const countSignal = exchange.mock.calls[0]?.[3];
        const pending = Array.from({ length: waiters }, (_, index) =>
          http.get(call, 'lords_votes', `/waiting/${index}`, item),
        );
        await vi.advanceTimersByTimeAsync(1999);
        expect(exchange).toHaveBeenCalledTimes(2);
        expect(countSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        // The free slot serves the first waiter; only a second one takes the count's slot.
        expect(exchange.mock.calls.slice(2).map((args) => args[0].pathname)).toEqual(
          Array.from({ length: waiters }, (_, index) => `/waiting/${index}`),
        );
        expect(countSignal?.aborted).toBe(waiters === 2);
        await expect(Promise.all(pending)).resolves.toHaveLength(waiters);
        const settled = side.settle();
        answer.resolve();
        await expect(settled).resolves.toEqual(outcome);
        await expectIdle(upstream, call, 'lords_votes');
      },
    );

    it.each(['get', 'find'] as const)(
      '%s still waits for a busy origin and retries a 503 where a side read skips and stops',
      async (method) => {
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        let flaky = 0;
        const held = Promise.withResolvers<void>();
        const exchange = vi.fn<ParliamentExchange>(async (url, _timeoutMs, _ctx, signal) => {
          if (url.pathname === '/hold') {
            await Promise.race([held.promise, abortedResponse(signal)]);
            return Response.json({ id: 'held' });
          }
          return ++flaky === 1 ? new Response('', { status: 503 }) : Response.json({ id: 'ok' });
        });
        const http = service(exchange);
        using call = http.beginCall(createMockContext());
        const holds = [
          http.get(call, 'bills', '/hold', item),
          http.get(call, 'bills', '/hold', item),
        ];
        await vi.advanceTimersByTimeAsync(0);
        {
          await using side = http.sideRead(call, 'bills', '/flaky', item);
          await expect(side.settle()).resolves.toEqual({ status: 'skipped' });
        }
        const queued = http[method](call, 'bills', '/flaky', item);
        await vi.advanceTimersByTimeAsync(0);
        expect(exchange).toHaveBeenCalledTimes(2);
        held.resolve();
        await vi.advanceTimersByTimeAsync(1000);
        await expect(queued).resolves.toMatchObject({ data: { id: 'ok' } });
        expect(exchange.mock.calls.map((args) => args[0].pathname)).toEqual([
          '/hold',
          '/hold',
          '/flaky',
          '/flaky',
        ]);
        await Promise.all(holds);
        flaky = 0;
        await using side = http.sideRead(call, 'bills', '/flaky', item);
        await expect(side.settle()).resolves.toEqual({ status: 'failed' });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(exchange).toHaveBeenCalledTimes(5);
      },
    );
  });
});
