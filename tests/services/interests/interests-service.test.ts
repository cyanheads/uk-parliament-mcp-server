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
  registersPage,
  registerWithLinks,
  updatedDonationInterest,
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

  it('preserves non-self register edition links (3-link, 2-link, empty, null, omitted) and strips only self', async () => {
    installInterests(() =>
      registersPage(
        [
          registerWithLinks(832, '2026-12-07', true),
          registerWithLinks(729, '2024-08-04', false),
          {
            id: 700,
            publishedDate: '2024-05-01',
            type: 'Commons',
            links: [
              {
                rel: 'self',
                href: 'https://interests-api.parliament.uk/api/v1/Registers/700',
                method: 'GET',
              },
            ],
          },
          { id: 600, publishedDate: '2024-04-01', type: 'Commons', links: [] },
          { id: 550, publishedDate: '2024-03-25', type: 'Commons', links: null },
          register(511, '2024-03-18'),
        ],
        6,
      ),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getInterestsService().registers(call);
    expect(result.items).toEqual([
      {
        id: '832',
        publishedDate: '2026-12-07',
        type: 'Commons',
        links: [
          {
            rel: 'csv',
            href: 'https://interests-api.parliament.uk/api/v1/Interests/csv?registerId=832',
            method: 'GET',
          },
          {
            rel: 'registerDocument',
            href: 'https://interests-api.parliament.uk/api/v1/Registers/832/document',
            method: 'GET',
          },
          {
            rel: 'registerUpdatesDocument',
            href: 'https://interests-api.parliament.uk/api/v1/Registers/832/document?type=Updated',
            method: 'GET',
          },
        ],
      },
      {
        id: '729',
        publishedDate: '2024-08-04',
        type: 'Commons',
        links: [
          {
            rel: 'csv',
            href: 'https://interests-api.parliament.uk/api/v1/Interests/csv?registerId=729',
            method: 'GET',
          },
          {
            rel: 'registerDocument',
            href: 'https://interests-api.parliament.uk/api/v1/Registers/729/document',
            method: 'GET',
          },
        ],
      },
      { id: '700', publishedDate: '2024-05-01', type: 'Commons', links: [] },
      { id: '600', publishedDate: '2024-04-01', type: 'Commons', links: [] },
      { id: '550', publishedDate: '2024-03-25', type: 'Commons', links: null },
      { id: '511', publishedDate: '2024-03-18', type: 'Commons' },
    ]);
    expect(result.items[5]).not.toHaveProperty('links');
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

  it('pages multi-page category responses and rejects truncated, drifting, overshooting, duplicate, or wrong-skip pages', async () => {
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

    const invalidCases: [string, (url: URL) => unknown][] = [
      ['early empty page', () => categoriesPage([], 12, 0, 50)],
      [
        'totalResults drift',
        (url) =>
          url.searchParams.get('Skip') === '0'
            ? categoriesPage(all.slice(0, 2), 4, 0, 2)
            : categoriesPage(all.slice(2, 4), 5, 2, 2),
      ],
      ['overshoot', () => categoriesPage(all.slice(0, 3), 2, 0, 50)],
      [
        'duplicate ID',
        (url) =>
          url.searchParams.get('Skip') === '0'
            ? categoriesPage(all.slice(0, 1), 2, 0, 1)
            : categoriesPage(all.slice(0, 1), 2, 1, 1),
      ],
      ['mismatched skip', () => categoriesPage(all, 12, 3, 50)],
    ];
    for (const [, route] of invalidCases) {
      disposeInterests();
      disposeParliamentHttp();
      let broken = true;
      installInterests((url) => (broken ? route(url) : categoriesPage()));
      using badCall = getParliamentHttp().beginCall(createMockContext());
      await expect(getInterestsService().categories(badCall)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      });
      broken = false;
      using recoveredCall = getParliamentHttp().beginCall(createMockContext());
      expect((await getInterestsService().categories(recoveredCall)).items).toHaveLength(12);
    }
  });

  it('sends only allowlisted search query keys (including RegisterId and UpdatedFrom/To when supplied), never ExpandChildInterests, and clamps Take to 20', async () => {
    const { requests } = installInterests((url) =>
      url.pathname === '/api/v1/Categories'
        ? categoriesPage()
        : url.pathname === '/api/v1/Registers'
          ? registersPage([registerWithLinks(832, '2026-12-07')], 56, 0, 1)
          : interestsPage([donationInterest()], 1),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getInterestsService().search(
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
    expect(result.register).toEqual({ id: '832', publishedDate: '2026-12-07' });
    expect(requests).toHaveLength(3);
    expect(requests[0]!.pathname).toBe('/api/v1/Categories');
    expect(requests[1]!.pathname).toBe('/api/v1/Registers');
    expect([...requests[1]!.searchParams]).toEqual([
      ['Skip', '0'],
      ['Take', '1'],
    ]);
    const url = requests[2]!;
    expect(url.origin).toBe('https://interests-api.parliament.uk');
    expect(url.pathname).toBe('/api/v1/Interests');
    expect([...url.searchParams]).toEqual([
      ['CategoryId', '3'],
      ['MemberId', '5176'],
      ['RegisterId', '832'],
      ['RegisteredFrom', '2024-07-04'],
      ['RegisteredTo', '2026-11-30'],
      ['PublishedFrom', '2024-07-04'],
      ['PublishedTo', '2026-11-30'],
      ['Skip', '10'],
      ['Take', '20'],
    ]);
    expect(url.searchParams.has('ExpandChildInterests')).toBe(false);
    expect(url.searchParams.has('UpdatedFrom')).toBe(false);
    expect(url.searchParams.has('UpdatedTo')).toBe(false);
    expect(url.searchParams.has('SortOrder')).toBe(false);

    // Supplying updatedFrom/updatedTo with an explicit registerId forwards UpdatedFrom and UpdatedTo.
    disposeInterests();
    disposeParliamentHttp();
    const { requests: updatedRequests } = installInterests((reqUrl) =>
      reqUrl.pathname === '/api/v1/Categories'
        ? categoriesPage()
        : reqUrl.pathname === '/api/v1/Registers/829'
          ? registerWithLinks(829, '2026-11-23')
          : interestsPage([updatedDonationInterest()], 16),
    );
    using updatedCall = getParliamentHttp().beginCall(createMockContext());
    const updatedResult = await getInterestsService().search(
      updatedCall,
      {
        registerId: '829',
        memberId: '5041',
        categoryId: '3',
        publishedFrom: '2026-10-01',
        publishedTo: '2026-10-31',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
      },
      0,
      20,
    );
    expect(updatedResult.register).toEqual({ id: '829', publishedDate: '2026-11-23' });
    expect(updatedResult.items[0]).toMatchObject({
      interestId: '17336',
      publishedDate: '2026-10-26',
      updatedDates: ['2026-11-11'],
    });
    expect([...updatedRequests[2]!.searchParams]).toEqual([
      ['CategoryId', '3'],
      ['MemberId', '5041'],
      ['RegisterId', '829'],
      ['PublishedFrom', '2026-10-01'],
      ['PublishedTo', '2026-10-31'],
      ['UpdatedFrom', '2026-11-01'],
      ['UpdatedTo', '2026-11-23'],
      ['Skip', '0'],
      ['Take', '20'],
    ]);
  });

  it('resolves latest edition uncached, caches explicit editions for 1 hour, reuses warm register directory, and honors pinned editions', async () => {
    vi.useFakeTimers();
    let latest = registerWithLinks(832, '2026-12-07');
    const { requests } = installInterests((url) => {
      if (url.pathname === '/api/v1/Registers' && url.searchParams.get('Take') === '1') {
        return registersPage([latest], 56, 0, 1);
      }
      if (url.pathname === '/api/v1/Registers') {
        return registersPage([registerWithLinks(829, '2026-11-23')], 1, 0, 100);
      }
      if (url.pathname === '/api/v1/Registers/832') return registerWithLinks(832, '2026-12-07');
      if (url.pathname === '/api/v1/Registers/833') return registerWithLinks(833, '2026-12-21');
      if (url.pathname === '/api/v1/Registers/99999999')
        return Response.json('Not found', { status: 404 });
      return interestsPage([donationInterest()], 1);
    });

    // Fresh default search resolves latest uncached (2 requests); new edition is picked up immediately.
    using call1 = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().search(call1, {}, 0, 2)).register).toEqual({
      id: '832',
      publishedDate: '2026-12-07',
    });
    latest = registerWithLinks(833, '2026-12-21');
    using call2 = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().search(call2, {}, 0, 2)).register).toEqual({
      id: '833',
      publishedDate: '2026-12-21',
    });
    expect(requests.map((url) => `${url.pathname}${url.search}`)).toEqual([
      '/api/v1/Registers?Skip=0&Take=1',
      '/api/v1/Interests?RegisterId=832&Skip=0&Take=2',
      '/api/v1/Registers?Skip=0&Take=1',
      '/api/v1/Interests?RegisterId=833&Skip=0&Take=2',
    ]);

    // Pinned continuation makes 0 register requests and stays on edition 832.
    requests.length = 0;
    using call3 = getParliamentHttp().beginCall(createMockContext());
    const pinned = await getInterestsService().search(call3, {}, 2, 2, {
      id: '832',
      publishedDate: '2026-12-07',
    });
    expect(pinned.register).toEqual({ id: '832', publishedDate: '2026-12-07' });
    expect(requests.map((url) => `${url.pathname}${url.search}`)).toEqual([
      '/api/v1/Interests?RegisterId=832&Skip=2&Take=2',
    ]);

    // Warm registerCache satisfies explicit registerId 829 with 0 register requests, while missing 833 falls through.
    requests.length = 0;
    using regDirCall = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().registers(regDirCall);
    requests.length = 0;
    using warmDirCall = getParliamentHttp().beginCall(createMockContext());
    expect(
      (await getInterestsService().search(warmDirCall, { registerId: '829' }, 0, 2)).register,
    ).toEqual({ id: '829', publishedDate: '2026-11-23' });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Interests']);

    // Missing from warm registerCache (newly published 833) falls through to GET /api/v1/Registers/833 and caches 1h.
    requests.length = 0;
    using coldExplicit = getParliamentHttp().beginCall(createMockContext());
    expect(
      (await getInterestsService().search(coldExplicit, { registerId: '833' }, 0, 2)).register,
    ).toEqual({ id: '833', publishedDate: '2026-12-21' });
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Registers/833',
      '/api/v1/Interests',
    ]);

    requests.length = 0;
    await vi.advanceTimersByTimeAsync(3_599_999);
    using warmExplicit = getParliamentHttp().beginCall(createMockContext());
    expect(
      (await getInterestsService().search(warmExplicit, { registerId: '833' }, 0, 2)).register,
    ).toEqual({ id: '833', publishedDate: '2026-12-21' });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Interests']);

    // Already-aborted caller fails immediately even on warm editionCache hit.
    const aborted = new AbortController();
    aborted.abort(new DOMException('Cancelled', 'AbortError'));
    using abortedCall = getParliamentHttp().beginCall(
      createMockContext({ signal: aborted.signal }),
    );
    await expect(getInterestsService().registerEdition(abortedCall, '833')).rejects.toMatchObject({
      name: 'AbortError',
    });

    // After 1 hour, editionCache expires and re-fetches.
    requests.length = 0;
    await vi.advanceTimersByTimeAsync(1);
    using expiredExplicit = getParliamentHttp().beginCall(createMockContext());
    await getInterestsService().search(expiredExplicit, { registerId: '833' }, 0, 2);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Registers/833',
      '/api/v1/Interests',
    ]);

    // Unknown registerId fails pre-search in 1 request and is never cached.
    requests.length = 0;
    using unknownCall = getParliamentHttp().beginCall(createMockContext());
    await expect(
      getInterestsService().search(unknownCall, { registerId: '99999999' }, 0, 2),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'unknown_reference_id' },
    });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Registers/99999999']);
  });

  it('rejects empty or mismatched latestRegister pages as upstream_contract_mismatch', async () => {
    for (const page of [
      registersPage([], 0, 0, 1),
      registersPage([register(832), register(829)], 2, 0, 1),
      registersPage([register(832)], 1, 1, 1),
    ]) {
      disposeInterests();
      disposeParliamentHttp();
      installInterests(() => page);
      using call = getParliamentHttp().beginCall(createMockContext());
      await expect(getInterestsService().latestRegister(call)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      });
    }
  });

  it('normalizes decimal IDs, currencyCode, depth-2 values, Int/Boolean scalars, nullable registrationDate, and sparse items', async () => {
    installInterests((url) =>
      url.pathname === '/api/v1/Registers'
        ? registersPage([registerWithLinks(832, '2026-12-07')], 56, 0, 1)
        : interestsPage(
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
    const route = (body: unknown) => (url: URL) =>
      url.pathname === '/api/v1/Registers'
        ? registersPage([registerWithLinks(832, '2026-12-07')], 56, 0, 1)
        : body;
    installInterests(route(interestsPage(null, 0)));
    using call1 = getParliamentHttp().beginCall(createMockContext());
    expect((await getInterestsService().search(call1, {}, 0, 10)).items).toEqual([]);

    disposeInterests();
    disposeParliamentHttp();
    installInterests(route(interestsPage([], 5)));
    using call2 = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().search(call2, {}, 0, 10)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });

    disposeInterests();
    disposeParliamentHttp();
    installInterests(
      route(
        interestsPage(
          Array.from({ length: 6 }, (_, index) => donationInterest(17000 + index)),
          6,
        ),
      ),
    );
    using call3 = getParliamentHttp().beginCall(createMockContext());
    await expect(getInterestsService().search(call3, {}, 0, 5)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });
  });
});
