/**
 * @fileoverview House-specific transport and roster semantics through real division services.
 * @module tests/services/divisions/divisions-service.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { DivisionsService } from '@/services/divisions/divisions-service.js';
import {
  advanceCollectionCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  commonsDivision,
  installDivisions,
  isCountRequest,
  lordsDivision,
  searchRows,
} from './divisions-fixtures.js';

afterEach(disposeParliamentHttp);

/** Settle every queued microtask and the request each one starts. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('DivisionsService', () => {
  it.each(['commons', 'lords'] as const)(
    'uses %s member wrappers without losing metadata',
    async (house) => {
      const requests = installDivisions(() =>
        house === 'commons'
          ? [
              {
                MemberId: 1,
                MemberVotedAye: false,
                MemberVotedNo: true,
                MemberWasTeller: true,
                PublishedDivision: commonsDivision(),
              },
            ]
          : [
              {
                memberId: 1,
                memberWasContent: false,
                memberWasTeller: true,
                publishedDivision: lordsDivision(),
              },
            ],
      );
      const http = getParliamentHttp();
      using call = http.beginCall(createMockContext());
      const result = await new DivisionsService(http).execute(
        { house, mode: 'search', memberId: '1', limit: 5 },
        call,
      );
      expect(requests[0]!.pathname).toBe(
        house === 'commons' ? '/data/divisions.json/membervoting' : '/data/Divisions/membervoting',
      );
      expect(result.payload.items![0]).toMatchObject({
        divisionId: '42',
        memberVote: {
          memberId: '1',
          lobby: house === 'commons' ? 'no' : 'not_content',
          wasTeller: true,
        },
      });
      expect(result.payload.page).toEqual({ returned: 1, hasMore: false });
    },
  );
  it('keeps no-member search summaries on the legacy route without a total', async () => {
    const requests = installDivisions(() => [commonsDivision()]);
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new DivisionsService(http).execute(
      { house: 'commons', mode: 'search', limit: 5 },
      call,
    );
    expect(requests[0]!.pathname).toBe('/data/divisions.json/search');
    expect(result.payload.items![0]).toMatchObject({ divisionId: '42', noCount: null });
    expect(result.payload.items![0]).not.toHaveProperty('memberVote');
    expect(result.payload.items![0]).not.toHaveProperty('memberLobbies');
    expect(result.payload.page).toEqual({ returned: 1, hasMore: false });
  });

  it('emits memberLobbies and omits memberVote on dual-lobby Commons member-voting rows', async () => {
    const requests = installDivisions(() => [
      {
        MemberId: 4765,
        MemberVotedAye: true,
        MemberVotedNo: true,
        MemberWasTeller: false,
        PublishedDivision: {
          ...commonsDivision(2071),
          Date: '2025-06-20T14:14:00',
          Title: 'Terminally Ill Adults (End of Life) Bill: Third Reading',
          AyeCount: 314,
          NoCount: 291,
        },
      },
      {
        MemberId: 4765,
        MemberVotedAye: true,
        MemberVotedNo: false,
        MemberWasTeller: false,
        PublishedDivision: commonsDivision(2072),
      },
    ]);
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new DivisionsService(http).execute(
      { house: 'commons', mode: 'search', memberId: '4765', limit: 5 },
      call,
    );
    expect(requests[0]!.pathname).toBe('/data/divisions.json/membervoting');
    expect(result.payload.items![0]).toMatchObject({
      divisionId: '2071',
      memberLobbies: ['aye', 'no'],
    });
    expect(result.payload.items![0]).not.toHaveProperty('memberVote');
    expect(result.payload.items![1]).toMatchObject({
      divisionId: '2072',
      memberVote: { memberId: '4765', lobby: 'aye', wasTeller: false },
    });
    expect(result.payload.items![1]).not.toHaveProperty('memberLobbies');
  });

  describe('first-page search totals', () => {
    const commonsFilters = {
      'queryParameters.searchTerm': 'Renters',
      'queryParameters.startDate': '2025-09-01',
      'queryParameters.endDate': '2025-09-15',
    };
    const lordsFilters = { SearchTerm: 'Renters', StartDate: '2025-09-01', EndDate: '2025-09-15' };
    it.each([
      {
        house: 'commons',
        memberId: undefined,
        page: '/data/divisions.json/search',
        count: 'https://commonsvotes-api.parliament.uk/data/divisions.json/searchTotalResults',
        filters: commonsFilters,
        paging: { 'queryParameters.skip': '0', 'queryParameters.take': '6' },
      },
      {
        house: 'commons',
        memberId: '4602',
        page: '/data/divisions.json/membervoting',
        count: 'https://commonsvotes-api.parliament.uk/data/divisions.json/searchTotalResults',
        filters: {
          ...commonsFilters,
          'queryParameters.memberId': '4602',
          'queryParameters.includeWhenMemberWasTeller': 'true',
        },
        paging: { 'queryParameters.skip': '0', 'queryParameters.take': '6' },
      },
      {
        house: 'lords',
        memberId: undefined,
        page: '/data/Divisions/search',
        count: 'https://lordsvotes-api.parliament.uk/data/Divisions/searchTotalResults',
        filters: lordsFilters,
        paging: { skip: '0', take: '6' },
      },
      {
        house: 'lords',
        memberId: '4956',
        page: '/data/Divisions/membervoting',
        count: 'https://lordsvotes-api.parliament.uk/data/Divisions/searchTotalResults',
        filters: { ...lordsFilters, MemberId: '4956', IncludeWhenMemberWasTeller: 'true' },
        paging: { skip: '0', take: '6' },
      },
    ] as const)(
      'counts a $house page (member $memberId) on its count route with exactly the page filters',
      async ({ house, memberId, page, count, filters, paging }) => {
        const requests = installDivisions((url) =>
          isCountRequest(url) ? 3 : searchRows(house, memberId, 3),
        );
        const http = getParliamentHttp();
        using call = http.beginCall(createMockContext());
        const result = await new DivisionsService(http).execute(
          {
            house,
            mode: 'search',
            query: 'Renters',
            memberId,
            startDate: '2025-09-01',
            endDate: '2025-09-15',
            limit: 5,
          },
          call,
          { countTotal: true },
        );
        expect(requests).toHaveLength(2);
        const pageUrl = requests.find((url) => !isCountRequest(url))!;
        const countUrl = requests.find(isCountRequest)!;
        expect(pageUrl.pathname).toBe(page);
        expect(Object.fromEntries(pageUrl.searchParams)).toEqual({ ...filters, ...paging });
        expect(`${countUrl.origin}${countUrl.pathname}`).toBe(count);
        expect(Object.fromEntries(countUrl.searchParams)).toEqual(filters);
        expect(result.total).toEqual({ status: 'counted', total: 3 });
        expect(result.payload.page).toEqual({ returned: 3, hasMore: false });
      },
    );

    it.each([
      // A short read is the whole selection; a full read (limit + 1 rows) is a lower bound.
      { rows: 3, limit: 5, count: 3, total: { status: 'counted', total: 3 } },
      { rows: 3, limit: 5, count: 4, total: { status: 'unavailable', reason: 'disagreed' } },
      { rows: 3, limit: 5, count: 2, total: { status: 'unavailable', reason: 'disagreed' } },
      { rows: 0, limit: 5, count: 0, total: { status: 'counted', total: 0 } },
      { rows: 0, limit: 5, count: 1, total: { status: 'unavailable', reason: 'disagreed' } },
      { rows: 3, limit: 2, count: 3, total: { status: 'counted', total: 3 } },
      { rows: 3, limit: 2, count: 1588, total: { status: 'counted', total: 1588 } },
      { rows: 3, limit: 2, count: 2, total: { status: 'unavailable', reason: 'disagreed' } },
    ])(
      'reports a count of $count beside $rows rows read under limit $limit as $total.status',
      async ({ rows, limit, count, total }) => {
        installDivisions((url) => (isCountRequest(url) ? count : searchRows('lords', '7', rows)));
        const http = getParliamentHttp();
        using call = http.beginCall(createMockContext());
        const result = await new DivisionsService(http).execute(
          { house: 'lords', mode: 'search', memberId: '7', limit },
          call,
          { countTotal: true },
        );
        expect(result.total).toEqual(total);
        expect(result.payload.page).not.toHaveProperty('total');
      },
    );

    it.each([
      ['an HTTP 500', () => new Response('', { status: 500 })],
      ['a non-integer body', () => Response.json('3')],
    ])('reports %s count as failed without changing the page', async (_name, answer) => {
      installDivisions((url) => (isCountRequest(url) ? answer() : searchRows('commons', '1', 2)));
      const http = getParliamentHttp();
      using call = http.beginCall(createMockContext());
      const result = await new DivisionsService(http).execute(
        { house: 'commons', mode: 'search', memberId: '1', limit: 5 },
        call,
        { countTotal: true },
      );
      expect(result.total).toEqual({ status: 'unavailable', reason: 'failed' });
      expect(result.payload.items!.map((row) => row.divisionId)).toEqual(['100', '101']);
      expect(result.payload.page).toEqual({ returned: 2, hasMore: false });
    });

    it('lets the page take the last free origin slot before the count looks for one', async () => {
      const held = Promise.withResolvers<void>();
      const requests = installDivisions((url) =>
        url.pathname === '/data/division/7.json'
          ? held.promise.then(() => commonsDivision(7))
          : isCountRequest(url)
            ? 1
            : [commonsDivision()],
      );
      const http = getParliamentHttp();
      const service = new DivisionsService(http);
      using other = http.beginCall(createMockContext());
      const holding = service.execute(
        { house: 'commons', mode: 'detail', divisionId: '7', limit: 20 },
        other,
      );
      try {
        await flush();
        using call = http.beginCall(createMockContext());
        const pending = service.execute({ house: 'commons', mode: 'search', limit: 5 }, call, {
          countTotal: true,
        });
        await flush();
        expect(requests.map((url) => url.pathname)).toEqual([
          '/data/division/7.json',
          '/data/divisions.json/search',
        ]);
        expect((await pending).total).toEqual({ status: 'unavailable', reason: 'busy' });
      } finally {
        held.resolve();
        await holding;
      }
    });

    it('sends no count without countTotal or on a collection cursor', async () => {
      const requests = installDivisions((url) => (isCountRequest(url) ? 1 : [commonsDivision()]));
      const http = getParliamentHttp();
      const service = new DivisionsService(http);
      const cursor = advanceCollectionCursor(
        readCollectionCursor(undefined, {
          source: 'commons_votes',
          selector: 'search',
          filters: { house: 'commons', mode: 'search' },
          nativePageSize: 5,
        }),
        0,
      );
      for (const [input, options] of [
        [{ house: 'commons', mode: 'search', limit: 5 }, {}],
        [{ house: 'commons', mode: 'search', limit: 5, cursor }, { countTotal: true }],
      ] as const) {
        using call = http.beginCall(createMockContext());
        const result = await service.execute(input, call, options);
        expect(result.total).toBeUndefined();
      }
      expect(requests.map((url) => url.pathname)).toEqual([
        '/data/divisions.json/search',
        '/data/divisions.json/search',
      ]);
    });

    it.each([
      ['commons', 'detail'],
      ['commons', 'voters'],
      ['commons', 'party_totals'],
      ['lords', 'detail'],
      ['lords', 'voters'],
      ['lords', 'party_totals'],
    ] as const)('sends no count from %s %s', async (house, mode) => {
      const requests = installDivisions(() =>
        house === 'commons' ? commonsDivision() : lordsDivision(),
      );
      const http = getParliamentHttp();
      using call = http.beginCall(createMockContext());
      const result = await new DivisionsService(http).execute(
        { house, mode, divisionId: '42', limit: 20 },
        call,
        { countTotal: true },
      );
      expect(result.total).toBeUndefined();
      expect(requests.map((url) => url.pathname)).toEqual([
        house === 'commons' ? '/data/division/42.json' : '/data/Divisions/42',
      ]);
    });
  });
  it.each(['commons', 'lords'] as const)(
    'keeps %s IDs scoped to the selected source',
    async (house) => {
      const requests = installDivisions(() =>
        house === 'commons' ? commonsDivision() : lordsDivision(),
      );
      const http = getParliamentHttp();
      using call = http.beginCall(createMockContext());
      const result = await new DivisionsService(http).execute(
        { house, mode: 'detail', divisionId: '42', limit: 20 },
        call,
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]!.href).toBe(
        house === 'commons'
          ? 'https://commonsvotes-api.parliament.uk/data/division/42.json'
          : 'https://lordsvotes-api.parliament.uk/data/Divisions/42',
      );
      expect(result.payload.record).toMatchObject({
        divisionId: '42',
        detailLevel: 'complete',
        sourceUrl: `https://votes.parliament.uk/Votes/${house === 'commons' ? 'Commons' : 'Lords'}/Division/42`,
      });
    },
  );

  it('counts Commons tellers once, preserves unknown parties and separates not_recorded', async () => {
    installDivisions(() => commonsDivision());
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new DivisionsService(http).execute(
      { house: 'commons', mode: 'party_totals', divisionId: '42', limit: 20 },
      call,
    );
    expect(result.payload.partyTotals).toEqual([
      { party: 'Synthetic Labour', lobby: 'aye', voterCount: 1, tellerCount: 2 },
      { party: null, lobby: 'aye', voterCount: 2, tellerCount: 0 },
      { party: 'Synthetic Labour Co-operative', lobby: 'no', voterCount: 1, tellerCount: 0 },
      { party: 'Synthetic Labour', lobby: 'not_recorded', voterCount: 1, tellerCount: 0 },
    ]);
    expect(result.payload.record).toMatchObject({
      ayeCount: 101,
      noCount: null,
      doubleMajorityAyeCount: 0,
    });
    expect(result.payload.record!.tellers!.map((voter) => voter.memberId)).toEqual(['2', '5']);
  });

  it('reads a Commons deferred division, which has no tellers, as a complete roster', async () => {
    installDivisions(() => ({
      ...commonsDivision(),
      IsDeferred: true,
      AyeCount: 2,
      NoCount: 1,
      Ayes: [
        { MemberId: 1, Party: 'Synthetic Labour' },
        { MemberId: 2, Party: 'Synthetic Labour' },
      ],
      AyeTellers: null,
      Noes: [{ MemberId: 6, Party: 'Synthetic Conservative' }],
      NoTellers: null,
    }));
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new DivisionsService(http).execute(
      { house: 'commons', mode: 'party_totals', divisionId: '42', limit: 20 },
      call,
    );
    expect(result.payload.guidance).toBeUndefined();
    expect(result.payload.partyTotals).toEqual([
      { party: 'Synthetic Labour', lobby: 'aye', voterCount: 2, tellerCount: 0 },
      { party: 'Synthetic Conservative', lobby: 'no', voterCount: 1, tellerCount: 0 },
      { party: 'Synthetic Labour', lobby: 'not_recorded', voterCount: 1, tellerCount: 0 },
    ]);
    expect(result.payload.record!.rosterSelectors).toEqual([
      { lobby: 'aye', membersKnown: true, tellersKnown: true, count: 2, selector: 'voters' },
      { lobby: 'no', membersKnown: true, tellersKnown: true, count: 1, selector: 'voters' },
      {
        lobby: 'not_recorded',
        membersKnown: true,
        tellersKnown: true,
        count: 1,
        selector: 'voters',
      },
    ]);
  });

  it('preserves Lords official totals separately from independently counted roster groups', async () => {
    installDivisions(() => lordsDivision());
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new DivisionsService(http).execute(
      { house: 'lords', mode: 'party_totals', divisionId: '42', limit: 20 },
      call,
    );
    expect(result.payload.partyTotals).toEqual([
      { party: 'Crossbench', lobby: 'content', voterCount: 1, tellerCount: 1 },
      { party: null, lobby: 'content', voterCount: 1, tellerCount: 0 },
      { party: undefined, lobby: 'not_content', voterCount: 1, tellerCount: 0 },
      { party: 'Crossbench Independent', lobby: 'not_content', voterCount: 1, tellerCount: 0 },
      { party: 'Crossbench', lobby: 'not_content', voterCount: 0, tellerCount: 1 },
    ]);
    expect(result.payload.record).toMatchObject({
      authoritativeContentCount: 90,
      authoritativeNotContentCount: 91,
      memberContentCount: 88,
      memberNotContentCount: 89,
      tellerContentCount: 90,
      tellerNotContentCount: 91,
    });
    expect(
      result.payload.record!.tellers!.map((voter) => [voter.memberId, voter.isTeller]),
    ).toEqual([
      ['12', true],
      ['16', true],
    ]);
  });
});
