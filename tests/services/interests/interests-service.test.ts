/**
 * @fileoverview Interests service query allowlist, normalization, paging and category cache tests.
 * @module tests/services/interests/interests-service.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeInterests,
  getInterestsService,
  initInterests,
} from '@/services/interests/interests-service.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  allCategories,
  categoriesPage,
  childPaymentInterest,
  donationInterest,
  installInterests,
  interestsPage,
  nullRegistrationInterest,
  parentEmploymentInterest,
  propertyInterest,
  register,
  visitInterest,
} from './interests-fixtures.js';

afterEach(() => {
  disposeInterests();
  disposeParliamentHttp();
  vi.useRealTimers();
});

describe('InterestsService', () => {
  it('caches complete isolated register directory results until the hour expires', async () => {
    vi.useFakeTimers();
    const { requests } = installInterests(() => ({
      skip: 0,
      take: 100,
      totalResults: 1,
      items: [register()],
    }));
    using firstCall = getParliamentHttp().beginCall(createMockContext());
    const first = await getInterestsService().registers(firstCall);
    expect(first.items).toEqual([{ id: '773', publishedDate: '2025-07-14', type: 'Commons' }]);
    first.items[0]!.id = '1';
    first.sources[0].url = 'https://example.test/';
    await vi.advanceTimersByTimeAsync(3_599_999);
    using warmCall = getParliamentHttp().beginCall(createMockContext());
    const warm = await getInterestsService().registers(warmCall);
    expect(warm.items[0]!.id).toBe('773');
    expect(warm.sources[0].url).toContain('/api/v1/Registers?Skip=0&Take=100');
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    using expiredCall = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().registers(expiredCall);
    expect(requests).toHaveLength(2);
  });

  it.each([
    ['stopped early', 1, 2, []],
    ['duplicate ID', 1, 2, [register()]],
    ['changed total', 1, 1, []],
    ['wrong offset', 0, 2, [register(511)]],
  ])('never caches a register directory that %s', async (_reason, skip, totalResults, items) => {
    let broken = true;
    const { requests } = installInterests((url) =>
      url.searchParams.get('Skip') === '0'
        ? { skip: 0, take: 1, totalResults: 2, items: [register()] }
        : broken
          ? { skip, take: 1, totalResults, items }
          : { skip: 1, take: 1, totalResults: 2, items: [register(511, '2024-08-04')] },
    );
    using brokenCall = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().registers(brokenCall)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch' },
    });
    broken = false;
    using cleanCall = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().registers(cleanCall)).items.map((item) => item.id)).toEqual(
      ['773', '511'],
    );
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '1', '0', '1']);
  });

  it('does not cache a register directory aborted on its last page', async () => {
    const finalPageStarted = Promise.withResolvers<void>();
    let abortFinalPage = true;
    const { requests } = installInterests((url, signal) => {
      if (url.searchParams.get('Skip') === '0')
        return { skip: 0, take: 1, totalResults: 2, items: [register()] };
      if (!abortFinalPage) return { skip: 1, take: 1, totalResults: 2, items: [register(511)] };
      finalPageStarted.resolve();
      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    const controller = new AbortController();
    using abortedCall = getParliamentHttp().beginCall(
      createMockContext({ signal: controller.signal }),
    );
    const attempted = getInterestsService().registers(abortedCall);
    await finalPageStarted.promise;
    const reason = new DOMException('Cancelled directory request', 'AbortError');
    controller.abort(reason);
    await expect(attempted).rejects.toBe(reason);
    abortFinalPage = false;
    using freshCall = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().registers(freshCall)).items).toHaveLength(2);
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '1', '0', '1']);
  });

  it.each([
    [() => register(511), 'upstream_contract_mismatch'],
    [() => Response.json('Access denied', { status: 403 }), 'http_forbidden'],
  ])('propagates unexpected edition verification failures', async (detail, reason) => {
    installInterests((url) =>
      url.pathname === '/api/v1/Registers/773' ? detail() : interestsPage([], 0),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    await expect(
      getInterestsService().search(call, { registerId: '773' }, 0, 20),
    ).rejects.toMatchObject({
      data: { reason },
    });
  });

  it('throws before initInterests is called', () => {
    expect(() => getInterestsService()).toThrow(/initInterests/);
  });

  it('fetches Commons categories with Take=50, maps decimal IDs, caches for 1 hour, and clears on dispose', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const { requests } = installInterests(() => categoriesPage());

    using call1 = getParliamentHttp().beginCall(createMockContext());
    const first = await getInterestsService().categories(call1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.origin).toBe('https://interests-api.parliament.uk');
    expect(requests[0]!.pathname).toBe('/api/v1/Categories');
    expect([...requests[0]!.searchParams]).toEqual([
      ['Skip', '0'],
      ['Take', '50'],
    ]);
    expect(first.items).toHaveLength(12);
    expect(first.items[1]).toEqual({
      id: '1',
      number: '1.1',
      name: 'Employment and earnings - Ad hoc payments',
      parentCategoryIds: ['12'],
      house: 'commons',
    });
    expect(first.sources).toHaveLength(1);
    expect(first.sources[0].api).toBe('interests');

    // Cache hit within 1 hour makes no upstream call and returns isolated data.
    await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
    first.items.pop();
    first.sources.push(first.sources[0]);
    using call2 = getParliamentHttp().beginCall(createMockContext());
    const second = await getInterestsService().categories(call2);
    expect(second.items).toHaveLength(12);
    expect(second.sources).toHaveLength(1);
    expect(second).not.toBe(first);
    expect(second.items).not.toBe(first.items);
    expect(second.sources).not.toBe(first.sources);
    expect(requests).toHaveLength(1);

    // Cache expires at 1 hour and re-fetches.
    await vi.advanceTimersByTimeAsync(60 * 1000);
    using call3 = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().categories(call3);
    expect(requests).toHaveLength(2);

    // Disposing and re-initializing clears the cache immediately.
    disposeInterests();
    initInterests(getParliamentHttp());
    using call4 = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().categories(call4);
    expect(requests).toHaveLength(3);
  });

  it('never shares a caller abort signal across concurrent category fetches and honors abort on cache hit', async () => {
    let fetchCount = 0;
    const firstStarted = Promise.withResolvers<void>();
    const { requests } = installInterests(
      (_url, signal) =>
        new Promise<Response>((resolve, reject) => {
          fetchCount++;
          if (fetchCount === 1) {
            firstStarted.resolve();
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            return;
          }
          resolve(Response.json(categoriesPage()));
        }),
    );

    const abortA = new AbortController();
    const abortB = new AbortController();
    using callA = getParliamentHttp().beginCall(createMockContext({ signal: abortA.signal }));
    using callB = getParliamentHttp().beginCall(createMockContext({ signal: abortB.signal }));

    const pendingA = getInterestsService().categories(callA);
    await firstStarted.promise;
    const pendingB = getInterestsService().categories(callB);

    const reason = new DOMException('Caller A cancelled', 'AbortError');
    abortA.abort(reason);

    await expect(pendingA).rejects.toBe(reason);
    const resultB = await pendingB;
    expect(resultB.items).toHaveLength(12);
    expect(requests).toHaveLength(2);

    // Warm cache still rejects an already-aborted caller.
    const abortC = new AbortController();
    abortC.abort(new DOMException('Caller C cancelled', 'AbortError'));
    using callC = getParliamentHttp().beginCall(createMockContext({ signal: abortC.signal }));
    await expect(getInterestsService().categories(callC)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(requests).toHaveLength(2);
  });

  it('rejects warm category cache hits when the call deadline expires or transport shuts down', async () => {
    vi.useFakeTimers();
    installInterests(() => categoriesPage());

    using warmCall = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().categories(warmCall)).items).toHaveLength(12);

    // Advance past the 45 s call deadline while caller ctx.signal remains un-aborted.
    using expiredCall = getParliamentHttp().beginCall(createMockContext());
    await vi.advanceTimersByTimeAsync(46_000);
    await expect(getInterestsService().categories(expiredCall)).rejects.toThrow();

    // Transport dispose aborts call.signal even when caller ctx.signal is un-aborted.
    using shutdownCall = getParliamentHttp().beginCall(createMockContext());
    disposeParliamentHttp();
    await expect(getInterestsService().categories(shutdownCall)).rejects.toThrow();
  });

  it('maps /api/v1/Categories upstream failures to typed errors and never caches failures', async () => {
    const cases = [
      [
        '404 route missing',
        () => new Response('Not Found', { status: 404 }),
        JsonRpcErrorCode.ServiceUnavailable,
        'http_route_missing',
      ],
      [
        '429 rate limited',
        () => new Response('Slow down', { status: 429, headers: { 'Retry-After': '120' } }),
        JsonRpcErrorCode.RateLimited,
        'http_rate_limited',
      ],
      [
        '500 server error',
        () => new Response('Boom', { status: 500 }),
        JsonRpcErrorCode.ServiceUnavailable,
        'http_server_error',
      ],
      [
        'HTML interstitial',
        () =>
          new Response('<html><body>Maintenance</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        JsonRpcErrorCode.ServiceUnavailable,
        'upstream_html',
      ],
      [
        'invalid JSON',
        () =>
          new Response('not-json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        JsonRpcErrorCode.SerializationError,
        'upstream_not_json',
      ],
    ] as const;

    for (const [, makeResponse, expectedCode, expectedReason] of cases) {
      vi.useFakeTimers();
      disposeInterests();
      disposeParliamentHttp();
      let fail = true;
      installInterests(() => (fail ? makeResponse() : categoriesPage()));
      using failedCall = getParliamentHttp().beginCall(createMockContext());
      const rejected = expect(getInterestsService().categories(failedCall)).rejects.toMatchObject({
        code: expectedCode,
        data: { reason: expectedReason },
      });
      await vi.runAllTimersAsync();
      await rejected;
      // Advance past any Retry-After origin cooldown (120 s on 429) while keeping InterestsService intact.
      await vi.advanceTimersByTimeAsync(125_000);
      // Subsequent call succeeds rather than reading a cached failure.
      fail = false;
      using recoveredCall = getParliamentHttp().beginCall(createMockContext());
      const recovered = getInterestsService().categories(recoveredCall);
      await vi.runAllTimersAsync();
      expect((await recovered).items).toHaveLength(12);
      vi.useRealTimers();
    }
  });

  it('pages multi-page category responses and rejects truncated empty pages', async () => {
    const all = allCategories();
    const { requests } = installInterests((url) => {
      const skip = Number(url.searchParams.get('Skip'));
      return skip === 0
        ? categoriesPage(all.slice(0, 5), 12, 0, 5)
        : categoriesPage(all.slice(5), 12, 5, 50);
    });
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getInterestsService().categories(call);
    expect(result.items).toHaveLength(12);
    expect(result.sources).toHaveLength(2);
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '5']);

    disposeInterests();
    disposeParliamentHttp();
    installInterests(() => categoriesPage([], 12, 0, 50));
    using badCall = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().categories(badCall)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });
  });

  it('sends only allowlisted search query keys, never ExpandChildInterests, and clamps Take to 20', async () => {
    const { requests } = installInterests(() => interestsPage([donationInterest()], 1));
    using call = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().search(
      call,
      {
        categoryId: '3',
        memberId: '5176',
        registeredFrom: '2024-07-04',
        registeredTo: '2026-11-30',
        publishedFrom: '2024-07-04',
        publishedTo: '2026-11-30',
      },
      10,
      50,
    );
    expect(requests).toHaveLength(1);
    const url = requests[0]!;
    expect(url.origin).toBe('https://interests-api.parliament.uk');
    expect(url.pathname).toBe('/api/v1/Interests');
    expect([...url.searchParams]).toEqual([
      ['CategoryId', '3'],
      ['MemberId', '5176'],
      ['RegisteredFrom', '2024-07-04'],
      ['RegisteredTo', '2026-11-30'],
      ['PublishedFrom', '2024-07-04'],
      ['PublishedTo', '2026-11-30'],
      ['Skip', '10'],
      ['Take', '20'],
    ]);
    expect(url.searchParams.has('ExpandChildInterests')).toBe(false);
    expect(url.searchParams.has('RegisterId')).toBe(false);
    expect(url.searchParams.has('UpdatedFrom')).toBe(false);
    expect(url.searchParams.has('SortOrder')).toBe(false);
  });

  it('normalizes decimal IDs, currencyCode, depth-2 values, Int/Boolean scalars, nullable registrationDate, and sparse items', async () => {
    installInterests(() =>
      interestsPage(
        [
          donationInterest(),
          childPaymentInterest(),
          visitInterest(),
          propertyInterest(),
          nullRegistrationInterest(),
          parentEmploymentInterest(),
          { id: 99999 },
        ],
        7,
      ),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getInterestsService().search(call, {}, 0, 10);
    expect(result.totalResults).toBe(7);
    expect(result.items).toHaveLength(7);

    // Category 3 donation: decimal IDs, GBP currencyCode, self-links dropped.
    expect(result.items[0]).toEqual({
      interestId: '17617',
      parentInterestId: null,
      summary: 'SME4Labour Ltd - £5,000.00',
      registrationDate: '2026-11-21',
      publishedDate: '2026-11-23',
      updatedDates: [],
      rectified: false,
      rectifiedDetails: null,
      detailLevel: 'complete',
      category: {
        id: '3',
        number: '2',
        name: 'Donations and other support (including loans) for activities as an MP',
        type: 'Commons',
      },
      member: {
        memberId: '5176',
        nameDisplayAs: 'Baggy Shanker',
        nameListAs: 'Shanker, Baggy',
        house: 'Commons',
        memberFrom: 'Derby South',
        party: 'Labour (Co-op)',
      },
      fields: [
        {
          name: 'PaymentType',
          description: 'Whether the benefit was monetary or in kind',
          type: 'String',
          value: 'Monetary',
        },
        {
          name: 'Value',
          description: 'Value of the benefit',
          type: 'Decimal',
          currencyCode: 'GBP',
          value: '5000.00',
        },
        {
          name: 'IsSoleBeneficiary',
          description: 'Whether Member is the sole beneficiary',
          type: 'Boolean',
          value: false,
        },
        {
          name: 'DonorName',
          description: 'Name of the donor',
          type: 'String',
          value: 'SME4Labour Ltd',
        },
        {
          name: 'ReceivedDate',
          description: 'Date on which the benefit was received',
          type: 'DateOnly',
          value: null,
        },
      ],
    });
    expect(result.items[0]).not.toHaveProperty('links');
    expect(result.items[0]!.category).not.toHaveProperty('links');
    expect(result.items[0]!.member).not.toHaveProperty('links');

    // Category 1 child payment: parentInterestId preserved as decimal string.
    expect(result.items[1]!.parentInterestId).toBe('11512');

    // Category 5 visit: depth-2 VisitLocation[] and Donor[] preserved including nested currencyCode.
    expect(result.items[2]!.fields![0]).toMatchObject({
      name: 'VisitLocations',
      type: 'VisitLocation[]',
      value: null,
      values: [
        [
          { name: 'Country', type: 'String', value: 'Germany' },
          { name: 'Destination', type: 'String', value: 'Berlin' },
        ],
      ],
    });
    expect(result.items[2]!.fields![2]!.values![0]![2]).toEqual({
      name: 'Value',
      description: 'Value of the funded elements of the visit',
      type: 'Decimal',
      currencyCode: 'GBP',
      value: '1791.28',
    });

    // Category 7 property: Int scalar preserved as number.
    expect(result.items[3]!.fields![0]).toMatchObject({
      name: 'NumberOfProperties',
      type: 'Int',
      value: 1,
    });

    // Category 10 family member: registrationDate: null and non-empty updatedDates.
    expect(result.items[4]).toMatchObject({
      interestId: '2704',
      registrationDate: null,
      publishedDate: '2024-07-23',
      updatedDates: ['2015-06-05', '2017-06-30', '2024-07-23'],
    });

    // Sparse item with omitted optional fields: nothing fabricated.
    expect(result.items[6]).toEqual({ interestId: '99999', detailLevel: 'complete' });
  });

  it('handles empty/null items when totalResults is 0 and rejects contradictory pagination', async () => {
    installInterests(() => interestsPage(null, 0));
    using call1 = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().search(call1, {}, 0, 10)).items).toEqual([]);

    disposeInterests();
    disposeParliamentHttp();
    installInterests(() => interestsPage([], 5));
    using call2 = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().search(call2, {}, 0, 10)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });

    disposeInterests();
    disposeParliamentHttp();
    installInterests(() =>
      interestsPage(
        Array.from({ length: 6 }, (_, index) => donationInterest(17000 + index)),
        6,
      ),
    );
    using call3 = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().search(call3, {}, 0, 5)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });
  });
});
