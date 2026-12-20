/**
 * @fileoverview Division contracts, lossless pagination and recovery on both MCP surfaces.
 * @module tests/tools/ukparl-search-divisions.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlSearchDivisions } from '@/mcp-server/tools/definitions/ukparl-search-divisions.tool.js';
import {
  advanceCollectionCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  commonsDivision,
  installDivisions,
  isCountRequest,
  lordsDivision,
  searchRows,
  stalled,
} from '../services/divisions/divisions-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Output = ReturnType<typeof ukparlSearchDivisions.output.parse>;
/** Full pages hold whole records of at most 24,000 JSON bytes each; content pages fit 24,000 bytes. */
function output(result: Result): Output {
  expect(result.isError).not.toBe(true);
  const value = ukparlSearchDivisions.output.parse(result.structuredContent);
  if (value.delivery === 'full') {
    const structured = result.structuredContent as { items?: unknown[]; voters?: unknown[] };
    for (const row of [...(structured.items ?? []), ...(structured.voters ?? [])])
      expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(24_000);
  } else expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
  expect(renderedPayload(text(result))).toEqual(result.structuredContent);
  return value;
}
/** Commons search routes serve at most 25 rows whatever take asks for; Lords honors take. */
function upstreamSlice<T>(house: 'commons' | 'lords', rows: T[], url: URL): T[] {
  const prefix = house === 'commons' ? 'queryParameters.' : '';
  const skip = Number(url.searchParams.get(`${prefix}skip`));
  const take = Number(url.searchParams.get(`${prefix}take`));
  return rows.slice(skip, skip + (house === 'commons' ? Math.min(take, 25) : take));
}
function searchParam(house: 'commons' | 'lords', url: URL, name: 'skip' | 'take') {
  return url.searchParams.get(house === 'commons' ? `queryParameters.${name}` : name);
}
/** Page requests only, without the count a first search page sends beside them. */
function pageRequests(requests: URL[]): URL[] {
  return requests.filter((url) => !isCountRequest(url));
}
/** The notice sentence a first search page adds when its total is unavailable. */
function totalUnavailable(why: string): string {
  return ` Search total unavailable: ${why}. Repeat this first-page search for totalCount, or follow page.nextCursor while page.hasMore is true.`;
}
/** A reply's structuredContent without what the count adds or the retrieval clock. */
function withoutTotal(result: Result): unknown {
  const {
    totalCount: _total,
    notice: _notice,
    ...rest
  } = result.structuredContent as Record<string, unknown>;
  return withoutRetrieval(rest);
}
function withoutRetrieval(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, item) => (key === 'retrievedAt' ? undefined : item)),
  );
}
/** Each request answers after its delay in fake time, or never when the delay is undefined. */
function timedVotes(answer: (url: URL) => { afterMs?: number; body: unknown }) {
  const requests: { url: URL; signal: AbortSignal }[] = [];
  initParliamentHttp({
    exchange: (url, _timeoutMs, _ctx, signal) => {
      requests.push({ url: new URL(url), signal });
      const { afterMs, body } = answer(url);
      if (afterMs === undefined) return stalled(signal);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(body)), afterMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    },
  });
  return requests;
}
/** When a call settled on the fake clock, so a test can pin its exact settlement time. */
function track(promise: Promise<unknown>) {
  const state: { settledAt?: number } = {};
  const mark = () => {
    state.settledAt = Date.now();
  };
  promise.then(mark, mark);
  return state;
}
/** `hint`, when given, is the tool's own declared recovery, which no throw-site hint may replace. */
function error(result: Result, reason: string, hint?: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: hint ?? expect.any(String) } } },
  });
  expect(text(result)).toContain(reason);
  const structured = result.structuredContent as {
    error: { data: { recovery: { hint: string } } };
  };
  expect(text(result)).toContain(structured.error.data.recovery.hint);
}

/** Reconstruct only from public content pages; do not use production delivery helpers. */
async function reconstruct(
  input: { house: unknown; [key: string]: unknown },
  first?: Output,
): Promise<unknown> {
  let value = first ?? output(await runToolContract(ukparlSearchDivisions, input));
  if (value.delivery === 'full') return value;
  let page = value.contentPage!;
  if (page.fragment !== undefined) {
    let encoded = page.fragment;
    while (page.hasMore) {
      value = output(
        await runToolContract(ukparlSearchDivisions, { ...input, contentCursor: page.nextCursor }),
      );
      page = value.contentPage!;
      expect(page.offset).toBe(encoded.length);
      expect(page.fragment!.length).toBeGreaterThan(0);
      expect(/[\uD800-\uDBFF]$/.test(page.fragment!)).toBe(false);
      encoded += page.fragment;
    }
    expect(encoded.length).toBe(page.totalCodeUnits);
    return JSON.parse(encoded);
  }
  const restored: Record<string, unknown> | unknown[] = page.kind === 'array' ? [] : {};
  for (;;) {
    expect(page.entries!.length).toBeGreaterThan(0);
    for (const entry of page.entries!) {
      const key = entry.path.split('/').at(-1)!.replaceAll('~1', '/').replaceAll('~0', '~');
      Object.defineProperty(restored, key, {
        value: await reconstruct({ ...input, contentCursor: entry.contentCursor }),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (!page.hasMore) break;
    value = output(
      await runToolContract(ukparlSearchDivisions, { ...input, contentCursor: page.nextCursor }),
    );
    page = value.contentPage!;
  }
  return restored;
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
  disposeParliamentHttp();
  vi.useRealTimers();
});
describe('ukparl_search_divisions', () => {
  it.each(['startDate', 'endDate'] as const)(
    'distinguishes impossible %s from malformed syntax before I/O',
    async (bound) => {
      const requests = installDivisions(() => []);
      const input = { house: 'commons' };
      error(
        await runToolContract(ukparlSearchDivisions, { ...input, [bound]: '2025-2-28' }),
        'invalid_arguments',
      );
      error(
        await runToolContract(ukparlSearchDivisions, { ...input, [bound]: '2025-02-30' }),
        'invalid_date_range',
        'Supply real ordered YYYY-MM-DD calendar dates or omit either date bound.',
      );
      expect(requests).toEqual([]);
    },
  );

  it.each([
    { house: 'commons', query: "Renters' Rights", memberId: undefined, count: 0, notice: true },
    { house: 'lords', query: 'Renters’ Rights', memberId: '17', count: 2, notice: true },
    { house: 'commons', query: 'Renters', memberId: undefined, count: 0, notice: false },
    { house: 'lords', query: undefined, memberId: undefined, count: 0, notice: false },
  ] as const)(
    'explains literal apostrophes without changing search or count: %j',
    async (input) => {
      const { house, query, memberId, count, notice } = input;
      const rows = searchRows(house, memberId, count);
      const requests = installDivisions((url) =>
        isCountRequest(url) ? count : upstreamSlice(house, rows, url),
      );
      const selection = { house, query, memberId, limit: 1 };
      const first = await runToolContract(ukparlSearchDivisions, selection);
      const page = output(first);
      expect(page.items?.map((row) => row.divisionId)).toEqual(count ? ['100'] : []);
      expect(first.structuredContent).toMatchObject({
        totalCount: count,
        notice: notice
          ? expect.stringContaining('apostrophe-free keyword')
          : expect.not.stringContaining('apostrophe-free keyword'),
      });
      expect(requests.map(isCountRequest).sort()).toEqual([false, true]);
      const searchTerm = house === 'commons' ? 'queryParameters.searchTerm' : 'SearchTerm';
      expect(requests.map((url) => url.searchParams.get(searchTerm))).toEqual([
        query ?? null,
        query ?? null,
      ]);
      if (memberId) {
        expect(pageRequests(requests)[0]!.pathname).toBe('/data/Divisions/membervoting');
        const second = await runToolContract(ukparlSearchDivisions, {
          ...selection,
          cursor: page.page!.nextCursor,
        });
        expect(output(second).items?.map((row) => row.divisionId)).toEqual(['101']);
        expect(second.structuredContent).toMatchObject({
          notice: expect.stringContaining('apostrophe-free keyword'),
        });
        expect(second.structuredContent).not.toHaveProperty('totalCount');
        expect(requests).toHaveLength(3);
        expect(requests.at(-1)?.searchParams.get(searchTerm)).toBe(query);
      }
    },
  );

  it('clamps a Lords roster to 1000 rows and truncates only while a row remains', async () => {
    const requests = installDivisions(() => ({
      ...lordsDivision(),
      contents: Array.from({ length: 1001 }, (_, i) => ({ memberId: i + 1 })),
      contentTellers: [],
      notContents: [],
      notContentTellers: [],
    }));
    const input = { house: 'lords', mode: 'voters', divisionId: '42' };
    const result = await runToolContract(ukparlSearchDivisions, { ...input, limit: 5000 });
    const first = output(result);
    expect(first.page).toMatchObject({ total: 1001, returned: 1000, hasMore: true });
    expect(first.voters?.at(-1)?.memberId).toBe('1000');
    expect(result.structuredContent).toMatchObject({
      applied: { limit: 1000 },
      requestedLimit: 5000,
      truncation: { shown: 1000, cap: 1000 },
      notice: expect.stringContaining('Requested limit 5000 is capped at 1000.'),
    });
    const finished = await runToolContract(ukparlSearchDivisions, {
      ...input,
      cursor: first.page!.nextCursor,
      limit: 5000,
    });
    const last = output(finished);
    expect(last.page).toEqual({ total: 1001, returned: 1, hasMore: false });
    expect(last.voters?.map((voter) => voter.memberId)).toEqual(['1001']);
    expect(finished.structuredContent).toMatchObject({ requestedLimit: 5000 });
    expect(finished.structuredContent).not.toHaveProperty('truncation');
    expect(requests.map((url) => url.pathname)).toEqual([
      '/data/Divisions/42',
      '/data/Divisions/42',
    ]);
  });

  it('returns a complete 651-row Commons roster in one exchange at limit 700', async () => {
    const requests = installDivisions(() => ({
      ...commonsDivision(2071),
      Ayes: Array.from({ length: 646 }, (_, i) => ({ MemberId: i + 1 })),
      AyeTellers: [{ MemberId: 2 }, { MemberId: 647 }],
      Noes: [{ MemberId: 648 }, { MemberId: 649 }],
      NoTellers: [{ MemberId: 650 }],
      NoVoteRecorded: [{ MemberId: 651 }],
    }));
    const result = await runToolContract(ukparlSearchDivisions, {
      house: 'commons',
      mode: 'voters',
      divisionId: '2071',
      limit: 700,
    });
    const value = output(result);
    expect(value.page).toEqual({ total: 651, returned: 651, hasMore: false });
    expect(value.voters?.map((voter) => voter.memberId)).toEqual(
      Array.from({ length: 651 }, (_, i) => String(i + 1)),
    );
    expect(value.voters?.filter((voter) => voter.isTeller).map((voter) => voter.memberId)).toEqual([
      '2',
      '647',
      '650',
    ]);
    expect(value.voters?.at(-1)).toMatchObject({ memberId: '651', lobby: 'not_recorded' });
    expect(result.structuredContent).not.toHaveProperty('requestedLimit');
    expect(result.structuredContent).not.toHaveProperty('truncation');
    expect(requests.map((url) => url.pathname)).toEqual(['/data/division/2071.json']);
  });

  it.each([
    { MemberId: 1, MemberVotedAye: false, MemberVotedNo: false, MemberWasTeller: false },
    { MemberId: 1, MemberVotedAye: true, MemberWasTeller: false },
    { MemberId: 1, MemberVotedNo: true, MemberWasTeller: false },
    { MemberId: 2, MemberVotedAye: true, MemberVotedNo: false, MemberWasTeller: false },
  ])('never invents a Commons vote from malformed member flags %j', async (wrapper) => {
    installDivisions(() => [{ ...wrapper, PublishedDivision: commonsDivision() }]);
    const result = await runToolContract(ukparlSearchDivisions, {
      house: 'commons',
      memberId: '1',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('items');
  });

  it.each([
    {
      memberId: '4765',
      date: '2025-06-20',
      divisionId: '2071',
      raw: [
        {
          MemberId: 4765,
          MemberVotedAye: true,
          MemberVotedNo: true,
          MemberWasTeller: false,
          PublishedDivision: {
            DivisionId: 2071,
            Date: '2025-06-20T14:14:00',
            PublicationUpdated: '2025-06-20T14:39:36',
            Number: 245,
            IsDeferred: false,
            EVELType: '',
            EVELCountry: '',
            Title: 'Terminally Ill Adults (End of Life) Bill: Third Reading',
            AyeCount: 314,
            NoCount: 291,
            DoubleMajorityAyeCount: null,
            DoubleMajorityNoCount: null,
            AyeTellers: [],
            NoTellers: [],
            Ayes: [],
            Noes: [],
            FriendlyDescription: null,
            FriendlyTitle: null,
            NoVoteRecorded: [],
            RemoteVotingStart: null,
            RemoteVotingEnd: null,
          },
        },
      ],
    },
    {
      memberId: '4645',
      date: '2024-11-29',
      divisionId: '1877',
      raw: [
        {
          MemberId: 4645,
          MemberVotedAye: true,
          MemberVotedNo: true,
          MemberWasTeller: false,
          PublishedDivision: {
            DivisionId: 1877,
            Date: '2024-11-29T14:08:00',
            PublicationUpdated: '2024-11-29T14:29:20',
            Number: 51,
            IsDeferred: false,
            EVELType: '',
            EVELCountry: '',
            Title: 'Terminally Ill Adults (End of Life) Bill: Second Reading',
            AyeCount: 330,
            NoCount: 275,
            DoubleMajorityAyeCount: null,
            DoubleMajorityNoCount: null,
            AyeTellers: [],
            NoTellers: [],
            Ayes: [],
            Noes: [],
            FriendlyDescription: null,
            FriendlyTitle: null,
            NoVoteRecorded: [],
            RemoteVotingStart: null,
            RemoteVotingEnd: null,
          },
        },
      ],
    },
  ])(
    'emits memberLobbies without memberVote and names division $divisionId on dual-lobby Commons rows',
    async ({ memberId, date, divisionId, raw }) => {
      const requests = installDivisions((url) => (isCountRequest(url) ? 1 : raw));
      const result = await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        memberId,
        startDate: date,
        endDate: date,
      });
      const value = output(result);
      expect(value.items).toHaveLength(1);
      expect(value.items![0]).toMatchObject({
        divisionId,
        memberLobbies: ['aye', 'no'],
      });
      expect(value.items![0]).not.toHaveProperty('memberVote');
      expect(result.structuredContent).toMatchObject({
        totalCount: 1,
        notice: expect.stringContaining(divisionId),
      });
      expect(text(result)).toContain('"memberLobbies"');
      expect(text(result)).toContain(divisionId);
      expect(requests.filter(isCountRequest)).toHaveLength(1);
      expect(pageRequests(requests)).toHaveLength(1);
    },
  );

  it('scopes the dual-lobby notice to delivered items and reconstructs oversized dual-lobby rows', async () => {
    const oversizedTitle = '<p>Dual-lobby 文</p>'.repeat(1600);
    const rows = [
      {
        MemberId: 4765,
        MemberVotedAye: true,
        MemberVotedNo: false,
        MemberWasTeller: false,
        PublishedDivision: commonsDivision(2070),
      },
      {
        MemberId: 4765,
        MemberVotedAye: true,
        MemberVotedNo: true,
        MemberWasTeller: false,
        PublishedDivision: { ...commonsDivision(2071), Title: oversizedTitle },
      },
    ];
    installDivisions((url) =>
      isCountRequest(url) ? rows.length : upstreamSlice('commons', rows, url),
    );
    const base = { house: 'commons' as const, memberId: '4765', limit: 5 };
    // Page 1 stops before oversized row 2071, so its notice must not mention 2071.
    const headResult = await runToolContract(ukparlSearchDivisions, base);
    const head = output(headResult);
    expect(head.delivery).toBe('full');
    expect(head.items?.map((row) => row.divisionId)).toEqual(['2070']);
    expect(head.items![0]).not.toHaveProperty('memberLobbies');
    expect(headResult.structuredContent).toMatchObject({
      notice: expect.not.stringContaining('2071'),
    });
    // Page 2 delivers oversized dual-lobby row 2071 as an outline, naming 2071 in the notice.
    const nextInput = { ...base, cursor: head.page!.nextCursor };
    const outlineResult = await runToolContract(ukparlSearchDivisions, nextInput);
    const outline = output(outlineResult);
    expect(outline.delivery).toBe('outline');
    expect(outlineResult.structuredContent).toMatchObject({
      notice: expect.stringContaining('2071'),
    });
    const restored = (await reconstruct(nextInput, outline)) as Output;
    expect(restored.items).toHaveLength(1);
    expect(restored.items![0]).toMatchObject({
      divisionId: '2071',
      title: oversizedTitle,
      memberLobbies: ['aye', 'no'],
    });
    expect(restored.items![0]).not.toHaveProperty('memberVote');
  });
  it.each([
    { memberId: 1, memberWasContent: null, memberWasTeller: true },
    { memberId: 1, memberWasContent: true },
    { memberId: 2, memberWasContent: false, memberWasTeller: false },
  ])('rejects malformed Lords member wrappers %j', async (wrapper) => {
    installDivisions(() => [{ ...wrapper, publishedDivision: lordsDivision() }]);
    const result = await runToolContract(ukparlSearchDivisions, { house: 'lords', memberId: '1' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('items');
  });
  it.each(['commons', 'lords'] as const)(
    'keeps empty %s member-voting pages honest at the cap and past the end',
    async (house) => {
      const requests = installDivisions((url) => (isCountRequest(url) ? 0 : []));
      const selection = { house, mode: 'search', memberId: '1' };
      const firstResult = await runToolContract(ukparlSearchDivisions, {
        house,
        memberId: '1',
        limit: 999,
      });
      const first = output(firstResult);
      expect(first.page).toEqual({ returned: 0, hasMore: false });
      expect(first.items).toEqual([]);
      // A zero count agrees with an empty page; the trailer carries it as the structured surface does.
      expect(firstResult.structuredContent).toMatchObject({ totalCount: 0 });
      expect(renderedPayload(text(firstResult)).totalCount).toBe(0);
      expect(text(firstResult)).toContain('No matching rows');
      const cursor = advanceCollectionCursor(
        readCollectionCursor(undefined, {
          source: `${house}_votes`,
          selector: 'search',
          filters: selection,
          nativePageSize: 10,
        }),
        99,
      );
      const pastResult = await runToolContract(ukparlSearchDivisions, {
        house,
        memberId: '1',
        limit: 999,
        cursor,
      });
      const past = output(pastResult);
      expect(past.page).toEqual({ returned: 0, hasMore: false });
      expect(pastResult.structuredContent).not.toHaveProperty('totalCount');
      expect(searchParam(house, pageRequests(requests).at(-1)!, 'skip')).toBe('99');
      // Only the first page asks for a count.
      expect(requests.filter(isCountRequest)).toHaveLength(1);
      expect(pageRequests(requests)).toHaveLength(2);
    },
  );
  it('reconstructs a member-voting search summary and nested memberVote without losing source metadata', async () => {
    const title = '<p>文 and source HTML</p>'.repeat(1600);
    installDivisions(() => [
      {
        MemberId: 1,
        MemberVotedAye: false,
        MemberVotedNo: true,
        MemberWasTeller: true,
        PublishedDivision: { ...commonsDivision(), Title: title },
      },
    ]);
    const input = { house: 'commons', memberId: '1' };
    const first = output(await runToolContract(ukparlSearchDivisions, input));
    expect(first.delivery).toBe('outline');
    const restored = (await reconstruct(input, first)) as Output;
    expect(restored).toMatchObject({
      source: { api: 'commons_votes', url: expect.stringContaining('/membervoting?') },
      items: [
        { title, noCount: null, memberVote: { memberId: '1', lobby: 'no', wasTeller: true } },
      ],
    });
    expect(restored.items![0]).not.toHaveProperty('source');
  });
  it.each(['commons', 'lords'] as const)(
    'retains %s member votes across limit-sized pages, a changed limit and cursor bindings',
    async (house) => {
      const rows = Array.from({ length: 5 }, (_, index) =>
        house === 'commons'
          ? {
              MemberId: 1,
              MemberVotedAye: true,
              MemberVotedNo: false,
              MemberWasTeller: false,
              PublishedDivision: { ...commonsDivision(42 + index), Title: '文'.repeat(1200) },
            }
          : {
              memberId: 1,
              memberWasContent: true,
              memberWasTeller: false,
              publishedDivision: { ...lordsDivision(42 + index), title: '文'.repeat(1200) },
            },
      );
      const requests = installDivisions((url) =>
        isCountRequest(url) ? rows.length : upstreamSlice(house, rows, url),
      );
      const ids: string[] = [];
      let cursor: string | undefined;
      // Page one asks for 2; the cursor then resumes at offset 2 under limit 3.
      for (const [limit, expected] of [
        [2, ['42', '43']],
        [3, ['44', '45', '46']],
      ] as const) {
        const result = await runToolContract(ukparlSearchDivisions, {
          house,
          memberId: '1',
          limit,
          ...(cursor ? { cursor } : {}),
        });
        const value = output(result);
        const page = pageRequests(requests).at(-1)!;
        expect(page.origin).toBe(
          house === 'commons'
            ? 'https://commonsvotes-api.parliament.uk'
            : 'https://lordsvotes-api.parliament.uk',
        );
        expect(searchParam(house, page, 'skip')).toBe(String(ids.length));
        expect(searchParam(house, page, 'take')).toBe(String(limit + 1));
        expect(value.items!.map((row) => row.divisionId)).toEqual(expected);
        expect(value.page).toMatchObject({ returned: expected.length });
        expect(value.page).not.toHaveProperty('total');
        if (cursor) expect(result.structuredContent).not.toHaveProperty('totalCount');
        else expect(result.structuredContent).toMatchObject({ totalCount: 5 });
        for (const row of value.items!) {
          ids.push(row.divisionId);
          expect(row.memberVote).toEqual({
            memberId: '1',
            lobby: house === 'commons' ? 'aye' : 'content',
            wasTeller: false,
          });
        }
        cursor = value.page!.nextCursor;
        if (cursor) {
          // The cap is the House search ceiling, not the effective limit of this page.
          expect(result.structuredContent).toMatchObject({
            applied: { limit },
            truncation: { shown: expected.length, cap: house === 'commons' ? 24 : 10 },
          });
          error(
            await runToolContract(ukparlSearchDivisions, { house, memberId: '2', limit, cursor }),
            'invalid_cursor',
          );
        } else expect(result.structuredContent).not.toHaveProperty('truncation');
      }
      expect(cursor).toBeUndefined();
      expect(ids).toEqual(['42', '43', '44', '45', '46']);
      expect(requests.filter(isCountRequest)).toHaveLength(1);
      expect(pageRequests(requests)).toHaveLength(2);
    },
  );
  it.each(['commons', 'lords'] as const)(
    'uses the exact %s search query and limit+1, and reports the count beside it as totalCount',
    async (house) => {
      const requests = installDivisions((url) =>
        isCountRequest(url)
          ? 1588
          : house === 'commons'
            ? [42, 43, 44].map((id) => ({
                MemberId: 1,
                MemberVotedAye: id !== 43,
                MemberVotedNo: id === 43,
                MemberWasTeller: id === 42,
                PublishedDivision: commonsDivision(id),
              }))
            : [42, 43, 44].map((id) => ({
                memberId: 1,
                memberWasContent: id !== 43,
                memberWasTeller: id === 42,
                publishedDivision: lordsDivision(id),
              })),
      );
      const reply = await runToolContract(ukparlSearchDivisions, {
        house,
        query: ' Synthetic ',
        memberId: '001',
        startDate: '2024-01-01',
        endDate: '2024-03-01',
        limit: 2,
      });
      const result = output(reply);
      expect(requests).toHaveLength(2);
      const [url] = pageRequests(requests) as [URL];
      const count = requests.find(isCountRequest)!;
      expect(`${count.origin}${count.pathname}`).toBe(
        house === 'commons'
          ? 'https://commonsvotes-api.parliament.uk/data/divisions.json/searchTotalResults'
          : 'https://lordsvotes-api.parliament.uk/data/Divisions/searchTotalResults',
      );
      // The count carries the page's filters, teller flag included, and no skip or take.
      expect(count.searchParams.get(house === 'commons' ? 'queryParameters.skip' : 'skip')).toBe(
        null,
      );
      expect(
        count.searchParams.get(
          house === 'commons'
            ? 'queryParameters.includeWhenMemberWasTeller'
            : 'IncludeWhenMemberWasTeller',
        ),
      ).toBe('true');
      expect(url.hostname).toBe(
        house === 'commons' ? 'commonsvotes-api.parliament.uk' : 'lordsvotes-api.parliament.uk',
      );
      expect(url.pathname).toBe(
        house === 'commons' ? '/data/divisions.json/membervoting' : '/data/Divisions/membervoting',
      );
      expect(Object.fromEntries(url.searchParams)).toEqual(
        house === 'commons'
          ? {
              'queryParameters.searchTerm': 'Synthetic',
              'queryParameters.memberId': '1',
              'queryParameters.includeWhenMemberWasTeller': 'true',
              'queryParameters.startDate': '2024-01-01',
              'queryParameters.endDate': '2024-03-01',
              'queryParameters.skip': '0',
              'queryParameters.take': '3',
            }
          : {
              SearchTerm: 'Synthetic',
              MemberId: '1',
              IncludeWhenMemberWasTeller: 'true',
              StartDate: '2024-01-01',
              EndDate: '2024-03-01',
              skip: '0',
              take: '3',
            },
      );
      expect(result.items!.map((row) => row.divisionId)).toEqual(['42', '43']);
      expect(result.items!.map((row) => row.memberVote)).toEqual([
        { memberId: '1', lobby: house === 'commons' ? 'aye' : 'content', wasTeller: true },
        { memberId: '1', lobby: house === 'commons' ? 'no' : 'not_content', wasTeller: false },
      ]);
      expect(result.page).toMatchObject({ returned: 2, hasMore: true });
      expect(result.page).not.toHaveProperty('total');
      // Enrichment only: both surfaces carry it, and the page payload never does.
      expect(reply.structuredContent).toMatchObject({ totalCount: 1588 });
      expect(renderedPayload(text(reply)).totalCount).toBe(1588);
      expect(text(reply)).not.toContain('Search total unavailable');
      expect(result.source).toMatchObject({ api: `${house}_votes`, url: url.href });
      for (const record of result.items!) {
        expect(record.detailLevel).toBe('summary');
        for (const field of [
          'tellers',
          'rosterSelectors',
          'source',
          'rosterAvailableVia',
          'headlineCountTreatment',
          'headlineCountExplanationUrl',
        ])
          expect(record).not.toHaveProperty(field);
      }
    },
  );

  it.each(['commons', 'lords'] as const)(
    'clamps %s search workload and handles empty/past-end arrays',
    async (house) => {
      const requests = installDivisions(() => []);
      const cap = house === 'commons' ? 24 : 10;
      const cappedResult = await runToolContract(ukparlSearchDivisions, { house, limit: 999 });
      const capped = output(cappedResult);
      expect(capped).toMatchObject({ items: [], page: { returned: 0, hasMore: false } });
      expect(cappedResult.structuredContent).toMatchObject({
        requestedLimit: 999,
        applied: { limit: cap },
      });
      expect(text(cappedResult)).toContain(`Requested limit 999 is capped at ${cap}.`);
      const atCap = await runToolContract(ukparlSearchDivisions, { house, limit: cap });
      expect(atCap.structuredContent).not.toHaveProperty('requestedLimit');
      expect(text(atCap)).not.toContain('is capped at');
      const defaulted = await runToolContract(ukparlSearchDivisions, { house });
      expect(text(defaulted)).toContain('No matching rows');
      expect(defaulted.structuredContent).toMatchObject({ applied: { limit: 5 } });
      expect(pageRequests(requests).map((url) => searchParam(house, url, 'take'))).toEqual([
        String(cap + 1),
        String(cap + 1),
        '6',
      ]);
      const cursor = advanceCollectionCursor(
        readCollectionCursor(undefined, {
          source: `${house}_votes`,
          selector: 'search',
          filters: { house, mode: 'search' },
          nativePageSize: 5,
        }),
        99,
      );
      const past = output(await runToolContract(ukparlSearchDivisions, { house, cursor }));
      expect(past.page).toEqual({ returned: 0, hasMore: false });
      expect(searchParam(house, pageRequests(requests).at(-1)!, 'skip')).toBe('99');
    },
  );

  it.each([
    { house: 'commons' as const, mode: 'search' as const, limit: 25, cap: 24 },
    { house: 'lords' as const, mode: 'search' as const, limit: 11, cap: 10 },
    {
      house: 'commons' as const,
      mode: 'voters' as const,
      divisionId: '42',
      limit: 1001,
      cap: 1000,
    },
  ])(
    'rejects over-cap $house $mode limit $limit before I/O when UKPARL_CLAMP_LIMITS=false',
    async ({ house, mode, divisionId, limit, cap }) => {
      vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
      resetServerConfig();
      const requests = installDivisions(() => []);
      const result = await runToolContract(ukparlSearchDivisions, {
        house,
        mode,
        ...(divisionId ? { divisionId } : {}),
        limit,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(String(cap)),
        },
      });
      expect(requests).toEqual([]);
    },
  );

  it.each(['commons', 'lords'] as const)(
    'returns %s complete metadata, named tellers and exact roster filtering',
    async (house) => {
      installDivisions(() => (house === 'commons' ? commonsDivision() : lordsDivision()));
      const detail = output(
        await runToolContract(ukparlSearchDivisions, { house, mode: 'detail', divisionId: '42' }),
      );
      expect(detail).toMatchObject({
        house,
        found: true,
        record: { divisionId: '42', detailLevel: 'complete' },
        source: {
          api: `${house}_votes`,
          url:
            house === 'commons'
              ? 'https://commonsvotes-api.parliament.uk/data/division/42.json'
              : 'https://lordsvotes-api.parliament.uk/data/Divisions/42',
        },
      });
      expect(detail.record).not.toHaveProperty('source');
      expect(detail.record!.tellers!.map((row) => [row.memberId, row.isTeller])).toEqual(
        house === 'commons'
          ? [
              ['2', true],
              ['5', true],
            ]
          : [
              ['12', true],
              ['16', true],
            ],
      );
      const voters = output(
        await runToolContract(ukparlSearchDivisions, {
          house,
          mode: 'voters',
          divisionId: '42',
          party: house === 'commons' ? 'synthetic labour' : 'crossbench',
          lobby: house === 'commons' ? 'aye' : 'content',
        }),
      );
      expect(voters.voters!.map((row) => row.memberId)).toEqual(
        house === 'commons' ? ['1', '2', '5'] : ['11', '12'],
      );
      expect(voters.page).toEqual({
        returned: house === 'commons' ? 3 : 2,
        total: house === 'commons' ? 3 : 2,
        hasMore: false,
      });
      if (house === 'lords') {
        expect(voters.voters![0]).not.toHaveProperty('constituency');
        expect(voters.voters![0]!.partyIsMainParty).toBe(false);
      }
      const totals = output(
        await runToolContract(ukparlSearchDivisions, {
          house,
          mode: 'party_totals',
          divisionId: '42',
        }),
      );
      expect(totals.partyTotals).toContainEqual(
        house === 'commons'
          ? { party: 'Synthetic Labour', lobby: 'aye', voterCount: 1, tellerCount: 2 }
          : { party: 'Crossbench', lobby: 'content', voterCount: 1, tellerCount: 1 },
      );
    },
  );

  it.each(['commons', 'lords'] as const)(
    'keeps %s headline-count semantics and the roster route on complete detail',
    async (house) => {
      installDivisions(() => (house === 'commons' ? commonsDivision() : lordsDivision()));
      const result = await runToolContract(ukparlSearchDivisions, {
        house,
        mode: 'detail',
        divisionId: '42',
      });
      expect(output(result).record).toMatchObject({
        rosterAvailableVia: 'ukparl_search_divisions',
        headlineCountTreatment:
          house === 'commons'
            ? expect.stringContaining('Official Commons AyeCount and NoCount exclude tellers')
            : expect.stringContaining('Official Lords totals include teller votes'),
        headlineCountExplanationUrl: 'https://www.parliament.uk/site-information/glossary/tellers/',
      });
      expect(text(result)).toContain(
        'https://www.parliament.uk/site-information/glossary/tellers/',
      );
    },
  );

  it('keeps sparse identity/counts unknown and not_recorded distinct from abstention', async () => {
    installDivisions(() => commonsDivision());
    const all = output(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'voters',
        divisionId: '42',
      }),
    );
    expect(all.voters!.map((row) => row.memberId)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(all.voters![2]).toMatchObject({ party: null, name: null, constituency: null });
    expect(all.voters![3]!.party).toBeUndefined();
    expect(all.voters![3]!.constituency).toBeUndefined();
    expect(all.record!.noCount).toBeNull();
    expect(all.record!.doubleMajorityNoCount).toBeUndefined();
    const selected = output(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'voters',
        divisionId: '42',
        lobby: 'not_recorded',
      }),
    );
    expect(selected.voters).toEqual([
      {
        memberId: '7',
        name: 'No recorded vote',
        party: 'Synthetic Labour',
        lobby: 'not_recorded',
        isTeller: false,
      },
    ]);
  });

  it.each(['commons', 'lords'] as const)(
    'distinguishes omitted %s rosters from known empty rosters',
    async (house) => {
      let sparse = true;
      installDivisions(() =>
        house === 'commons'
          ? {
              DivisionId: 42,
              Ayes: sparse ? null : [],
              AyeTellers: [],
              Noes: [],
              NoTellers: [],
              NoVoteRecorded: [],
            }
          : {
              divisionId: 42,
              contents: sparse ? null : [],
              contentTellers: [],
              notContents: [],
              notContentTellers: [],
            },
      );
      const input = { house, mode: 'voters', divisionId: '42' };
      const unavailable = output(await runToolContract(ukparlSearchDivisions, input));
      expect(unavailable.voters).toBeUndefined();
      expect(unavailable.page).toBeUndefined();
      expect(unavailable.guidance).toContain('omitted');
      expect(unavailable.record!.rosterSelectors![0]).toMatchObject({
        membersKnown: false,
        count: null,
      });
      sparse = false;
      const empty = output(await runToolContract(ukparlSearchDivisions, input));
      expect(empty).toMatchObject({ voters: [], page: { returned: 0, total: 0, hasMore: false } });
      expect(empty.record!.rosterSelectors![0]).toMatchObject({ membersKnown: true, count: 0 });
    },
  );

  it.each([
    { house: 'commons', mode: 'detail' },
    { house: 'commons', divisionId: '42' },
    { house: 'lords', mode: 'voters', divisionId: '42', lobby: 'aye' },
    { house: 'commons', mode: 'voters', divisionId: '42', lobby: 'content' },
    { house: 'commons', mode: 'detail', divisionId: '42', query: 'x' },
    { house: 'commons', mode: 'detail', divisionId: '42', limit: 1 },
    { house: 'lords', mode: 'party_totals', divisionId: '42', cursor: 'x' },
    { house: 'commons', party: 'x' },
  ])('rejects invalid combinations before exchange: %j', async (input) => {
    const requests = installDivisions(() => []);
    error(await runToolContract(ukparlSearchDivisions, input), 'invalid_mode');
    expect(requests).toEqual([]);
  });

  it.each([
    [{ mode: 'detail' }, 'mode=detail requires divisionId; select an ID from search results.'],
    [
      { divisionId: '42' },
      'mode=search does not accept divisionId; omit it or select detail, voters or party_totals.',
    ],
    [
      {
        mode: 'detail',
        divisionId: '42',
        query: 'x',
        memberId: '3',
        startDate: '2026-01-01',
        endDate: '2026-01-02',
      },
      'mode=detail does not accept query, memberId, startDate, endDate; remove these fields or use mode=search.',
    ],
    [
      { party: 'x', lobby: 'aye' },
      'mode=search does not accept party, lobby; remove these fields or use mode=voters.',
    ],
    [
      { mode: 'detail', divisionId: '42', cursor: 'x', limit: 1 },
      'mode=detail does not accept cursor, limit; omit collection pagination.',
    ],
    [
      { mode: 'voters', divisionId: '42', lobby: 'content' },
      'lobby=content is incompatible with house=commons; use aye, no or not_recorded.',
    ],
    [
      { house: 'lords', mode: 'voters', divisionId: '42', lobby: 'aye' },
      'lobby=aye is incompatible with house=lords; use content or not_content.',
    ],
    [
      { mode: 'detail', query: 'x', party: 'y', limit: 1 },
      'mode=detail requires divisionId; select an ID from search results. mode=detail does not accept query; remove these fields or use mode=search. mode=detail does not accept party; remove these fields or use mode=voters. mode=detail does not accept limit; omit collection pagination.',
    ],
  ])('names division conflicts on both surfaces: %j', async (fields, message) => {
    const requests = installDivisions(() => []);
    const result = await runToolContract(ukparlSearchDivisions, { house: 'commons', ...fields });
    error(result, 'invalid_mode');
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message },
    });
    expect(text(result)).toContain(message);
    expect(requests).toEqual([]);
  });

  it('rejects reversed dates, malformed and changed-filter cursors before exchange, and resumes under a changed limit', async () => {
    const rows = [42, 43, 44].map((id) => commonsDivision(id));
    const requests = installDivisions((url) =>
      isCountRequest(url) ? rows.length : upstreamSlice('commons', rows, url),
    );
    error(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        startDate: '2024-03-02',
        endDate: '2024-03-01',
      }),
      'invalid_date_range',
    );
    expect(requests).toEqual([]);
    const first = output(
      await runToolContract(ukparlSearchDivisions, { house: 'commons', limit: 1 }),
    );
    const cursor = first.page!.nextCursor!;
    for (const input of [
      { house: 'commons', cursor: 'bad!' },
      { house: 'commons', limit: 1, query: 'different', cursor },
      { house: 'lords', limit: 1, cursor },
    ])
      error(
        await runToolContract(ukparlSearchDivisions, input),
        'invalid_cursor',
        'Repeat ukparl_search_divisions with the same filters and no cursor or contentCursor to start again.',
      );
    // The first page and its count; a rejected cursor sends neither.
    expect(requests.map(isCountRequest).sort()).toEqual([false, true]);
    const resumed = output(
      await runToolContract(ukparlSearchDivisions, { house: 'commons', limit: 2, cursor }),
    );
    expect(resumed.items!.map((row) => row.divisionId)).toEqual(['43', '44']);
    expect(resumed.page).toEqual({ returned: 2, hasMore: false });
    expect(searchParam('commons', requests.at(-1)!, 'skip')).toBe('1');
    expect(searchParam('commons', requests.at(-1)!, 'take')).toBe('3');
    expect(requests).toHaveLength(3);
  });

  it.each(['commons', 'lords'] as const)(
    'returns a recoverable %s 404 miss and does not swallow invalid JSON shapes',
    async (house) => {
      let missing = true;
      const requests = installDivisions(() =>
        missing ? new Response('', { status: 404 }) : { wrong: 'shape' },
      );
      const input = { house, mode: 'detail', divisionId: '42' };
      const miss = output(await runToolContract(ukparlSearchDivisions, input));
      expect(miss).toMatchObject({ found: false });
      expect(miss.record).toBeUndefined();
      expect(miss.guidance).toContain('same House');
      missing = false;
      const malformed = await runToolContract(ukparlSearchDivisions, input);
      expect(malformed.isError).toBe(true);
      expect(malformed.structuredContent).not.toHaveProperty('found');
      expect(requests).toHaveLength(2);
    },
  );

  it.each(['commons', 'lords'] as const)(
    'reports a stalled %s division detail as call_deadline_exceeded, never as found=false',
    async (house) => {
      vi.useFakeTimers();
      initParliamentHttp({
        exchange: (_url, _timeoutMs, _ctx, signal) =>
          new Promise<Response>((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          ),
      });
      const pending = runToolContract(ukparlSearchDivisions, {
        house,
        mode: 'detail',
        divisionId: '42',
      });
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.Timeout },
      });
      expect(result.structuredContent).not.toHaveProperty('found');
      error(result, 'call_deadline_exceeded');
    },
  );

  it.each(['commons', 'lords'] as const)(
    'pages varied full %s rosters in limit-sized whole rows without teller loss',
    async (house) => {
      const names = Array.from(
        { length: 59 },
        (_, i) => `${i} Éire 文 🏛️ \n"quoted"\\\`\`\` ${'é文'.repeat(80 + (i % 5) * 20)}`,
      );
      const requests = installDivisions(() =>
        house === 'commons'
          ? {
              DivisionId: 42,
              Ayes: names.map((Name, i) => ({
                MemberId: i + 1,
                Name,
                ...(i % 3 ? { Party: 'P', MemberFrom: `Seat ${i}` } : {}),
              })),
              AyeTellers: [
                { MemberId: 3, Name: names[2], Party: 'P' },
                { MemberId: 60, Name: 'Unique teller' },
              ],
              Noes: [],
              NoTellers: [],
              NoVoteRecorded: [],
            }
          : {
              divisionId: 42,
              contents: names.map((name, i) => ({
                memberId: i + 1,
                name,
                ...(i % 3 ? { party: 'P', partyIsMainParty: false } : {}),
              })),
              contentTellers: [
                { memberId: 3, name: names[2], party: 'P' },
                { memberId: 60, name: 'Unique teller' },
              ],
              notContents: [],
              notContentTellers: [],
            },
      );
      const ids: string[] = [];
      const tellers: string[] = [];
      let cursor: string | undefined;
      // A 50-row page has the old cap's offset; resume it under limit 4 and the default 20.
      for (const [limit, returned] of [
        [50, 50],
        [4, 4],
        [undefined, 6],
      ] as const) {
        const result = await runToolContract(ukparlSearchDivisions, {
          house,
          mode: 'voters',
          divisionId: '42',
          ...(limit ? { limit } : {}),
          ...(cursor ? { cursor } : {}),
        });
        const value = output(result);
        expect(value.delivery).toBe('full');
        expect(value.page).toMatchObject({ returned, total: 60, hasMore: returned !== 6 });
        expect(value.voters).toHaveLength(returned);
        expect(result.structuredContent).toMatchObject({
          applied: { limit: limit ?? 20, returned },
          ...(returned !== 6 ? { truncation: { shown: returned, cap: 1000 } } : {}),
        });
        if (returned === 6) expect(result.structuredContent).not.toHaveProperty('truncation');
        ids.push(...value.voters!.map((row) => row.memberId));
        tellers.push(...value.voters!.filter((row) => row.isTeller).map((row) => row.memberId));
        cursor = value.page!.nextCursor;
      }
      expect(cursor).toBeUndefined();
      expect(ids).toEqual(Array.from({ length: 60 }, (_, i) => String(i + 1)));
      expect(tellers).toEqual(['3', '60']);
      expect(requests).toHaveLength(3);
    },
  );

  it('reconstructs indivisible escaped detail metadata and detects changed revisions', async () => {
    let title = '文🏛️\n"quoted"\\<p>source</p>```'.repeat(1600);
    installDivisions(() => ({ ...commonsDivision(), Title: title }));
    const input = { house: 'commons', mode: 'detail', divisionId: '42' };
    const first = output(await runToolContract(ukparlSearchDivisions, input));
    expect(first.delivery).toBe('outline');
    const restored = await reconstruct(input, first);
    expect(restored).toMatchObject({
      found: true,
      house: 'commons',
      record: {
        title,
        ayeCount: 101,
        noCount: null,
        tellers: [
          { memberId: '2', name: 'Teller α', isTeller: true },
          { memberId: '5', name: 'Teller β', isTeller: true },
        ],
      },
    });
    const cursor = first.contentPage!.entries![0]!.contentCursor;
    error(
      await runToolContract(ukparlSearchDivisions, {
        ...input,
        divisionId: '43',
        contentCursor: cursor,
      }),
      'invalid_cursor',
    );
    title = 'Changed';
    error(
      await runToolContract(ukparlSearchDivisions, { ...input, contentCursor: cursor }),
      'source_changed',
      'Repeat the original selection and any collection cursor, but no contentCursor, and follow the newly returned content cursors.',
    );
  });

  it.each([
    ['commons', [24, 6]],
    ['lords', [10, 10, 10]],
  ] as const)(
    'pages %s search summaries in whole records up to the House cap and preserves every ID',
    async (house, pages) => {
      const cap = pages[0];
      const rows = Array.from({ length: 30 }, (_, i) =>
        house === 'commons'
          ? { ...commonsDivision(100 + i), Title: `${i} ${'文é'.repeat(200 + (i % 3) * 30)}` }
          : { ...lordsDivision(100 + i), title: `${i} ${'文é'.repeat(200 + (i % 3) * 30)}` },
      );
      const requests = installDivisions((url) =>
        isCountRequest(url) ? rows.length : upstreamSlice(house, rows, url),
      );
      const ids: string[] = [];
      let cursor: string | undefined;
      for (const [index, returned] of pages.entries()) {
        const result = await runToolContract(ukparlSearchDivisions, {
          house,
          limit: 999,
          ...(cursor ? { cursor } : {}),
        });
        const value = output(result);
        const last = index === pages.length - 1;
        expect(value.delivery).toBe('full');
        expect(value.items).toHaveLength(returned);
        expect(value.page).toMatchObject({ returned, hasMore: !last });
        expect(value.page).not.toHaveProperty('total');
        // Only the first page reports the count; continuations already know it.
        if (index === 0) expect(result.structuredContent).toMatchObject({ totalCount: 30 });
        else expect(result.structuredContent).not.toHaveProperty('totalCount');
        const page = pageRequests(requests).at(-1)!;
        expect(searchParam(house, page, 'skip')).toBe(String(ids.length));
        expect(searchParam(house, page, 'take')).toBe(String(cap + 1));
        expect(result.structuredContent).toMatchObject({
          requestedLimit: 999,
          applied: { limit: cap, returned },
          ...(last ? {} : { truncation: { shown: returned, cap } }),
        });
        if (last) expect(result.structuredContent).not.toHaveProperty('truncation');
        // Provenance rides once on the payload; per-item repeats stay on detail.
        expect(value.source).toMatchObject({ api: `${house}_votes`, url: page.href });
        for (const row of value.items!)
          for (const field of [
            'source',
            'rosterAvailableVia',
            'headlineCountTreatment',
            'headlineCountExplanationUrl',
          ])
            expect(row).not.toHaveProperty(field);
        ids.push(...value.items!.map((row) => row.divisionId));
        cursor = value.page!.nextCursor;
      }
      expect(cursor).toBeUndefined();
      expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => String(100 + i)));
    },
  );

  it.each(['commons', 'lords'] as const)(
    'does not claim a complete %s roster when the teller array was omitted',
    async (house) => {
      installDivisions(() =>
        house === 'commons'
          ? { DivisionId: 42, Ayes: [{ MemberId: 1 }], Noes: [], NoTellers: [], NoVoteRecorded: [] }
          : { divisionId: 42, contents: [{ memberId: 1 }], notContents: [], notContentTellers: [] },
      );
      const unavailable = output(
        await runToolContract(ukparlSearchDivisions, { house, mode: 'voters', divisionId: '42' }),
      );
      expect(unavailable.voters).toBeUndefined();
      expect(unavailable.record!.rosterSelectors![0]).toMatchObject({
        membersKnown: true,
        tellersKnown: false,
      });
      expect(unavailable.record!.rosterSelectors![0]!.count).toBeUndefined();
      const available = output(
        await runToolContract(ukparlSearchDivisions, {
          house,
          mode: 'voters',
          divisionId: '42',
          lobby: house === 'commons' ? 'no' : 'not_content',
        }),
      );
      expect(available).toMatchObject({
        voters: [],
        page: { returned: 0, hasMore: false, total: 0 },
      });
    },
  );

  it('validates local voter offsets and cursor party/lobby bindings', async () => {
    const requests = installDivisions(() => commonsDivision());
    const input = { house: 'commons', mode: 'voters', divisionId: '42', limit: 1 };
    const first = output(await runToolContract(ukparlSearchDivisions, input));
    const cursor = first.page!.nextCursor!;
    for (const change of [{ party: 'Synthetic Labour' }, { lobby: 'aye' }, { divisionId: '43' }])
      error(
        await runToolContract(ukparlSearchDivisions, { ...input, ...change, cursor }),
        'invalid_cursor',
      );
    expect(requests).toHaveLength(1);
    const { limit: _limit, ...filters } = input;
    const end = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'commons_votes',
        selector: 'voters',
        filters,
        nativePageSize: 1,
      }),
      7,
    );
    const empty = output(await runToolContract(ukparlSearchDivisions, { ...input, cursor: end }));
    expect(empty.page).toEqual({ returned: 0, total: 7, hasMore: false });
    const past = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'commons_votes',
        selector: 'voters',
        filters,
        nativePageSize: 1,
      }),
      8,
    );
    error(
      await runToolContract(ukparlSearchDivisions, { ...input, cursor: past }),
      'invalid_cursor',
    );
  });

  it('renders declared queue-full recovery and releases every held call', async () => {
    const released = Promise.withResolvers<void>();
    const active = Promise.withResolvers<void>();
    let started = 0;
    initParliamentHttp({
      exchange: async (url) => {
        // A count answers at once, so only page requests hold the two origin slots.
        if (isCountRequest(url)) return Response.json(0);
        started++;
        if (started === 2) active.resolve();
        await released.promise;
        return Response.json([]);
      },
    });
    const pending = [
      runToolContract(ukparlSearchDivisions, { house: 'commons' }),
      runToolContract(ukparlSearchDivisions, { house: 'commons' }),
    ];
    await active.promise;
    pending.push(
      ...Array.from({ length: 32 }, () =>
        runToolContract(ukparlSearchDivisions, { house: 'commons' }),
      ),
    );
    try {
      error(await runToolContract(ukparlSearchDivisions, { house: 'commons' }), 'queue_full');
      expect(started).toBe(2);
    } finally {
      released.resolve();
      const settled = await Promise.all(pending);
      for (const result of settled) expect(result.isError).not.toBe(true);
    }
  });

  it('renders an upstream 5xx and declares the call deadline with same-tool recovery', async () => {
    installDivisions(() => new Response('', { status: 501 }));
    const result = await runToolContract(ukparlSearchDivisions, { house: 'commons' });
    error(result, 'http_server_error');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { recovery: { hint: expect.stringContaining('ukparl_search_divisions') } },
      },
    });
    expect(ukparlSearchDivisions.errors).toContainEqual(
      expect.objectContaining({
        reason: 'call_deadline_exceeded',
        code: JsonRpcErrorCode.Timeout,
        thrownBy: 'service',
        recovery: expect.stringContaining('ukparl_search_divisions'),
      }),
    );
  });

  describe('first-page search totals', () => {
    /** Three Commons rows read under limit 2: a page with more to follow. */
    const rows = searchRows('commons', undefined, 3);
    const input = { house: 'commons', limit: 2 };
    /** One first-page call whose count answers as `count` says; its transport is discarded after. */
    async function firstPage(count: () => unknown) {
      const requests = installDivisions((url) => (isCountRequest(url) ? count() : rows));
      const result = await runToolContract(ukparlSearchDivisions, input);
      disposeParliamentHttp();
      return { result, requests };
    }

    it.each([
      ['commons', undefined],
      ['commons', '4602'],
      ['lords', undefined],
      ['lords', '4956'],
    ] as const)(
      'reports a %s under-cap page count (member %s) as totalCount on both surfaces',
      async (house, memberId) => {
        const requests = installDivisions((url) =>
          isCountRequest(url) ? 3 : searchRows(house, memberId, 3),
        );
        const result = await runToolContract(ukparlSearchDivisions, {
          house,
          limit: 5,
          ...(memberId ? { memberId } : {}),
        });
        expect(output(result).page).toEqual({ returned: 3, hasMore: false });
        expect(result.structuredContent).toMatchObject({ totalCount: 3 });
        expect(result.structuredContent).not.toHaveProperty('truncation');
        expect(renderedPayload(text(result)).totalCount).toBe(3);
        expect(requests.filter(isCountRequest)).toHaveLength(1);
        expect(pageRequests(requests)).toHaveLength(1);
      },
    );

    it.each([
      ['an HTTP 500', () => new Response('', { status: 500 }), 'the count request failed'],
      [
        'an HTTP 429',
        () => new Response('', { status: 429, headers: { 'Retry-After': '1' } }),
        'the count request failed',
      ],
      [
        'a network failure',
        () => {
          throw new TypeError('socket closed');
        },
        'the count request failed',
      ],
      ['a non-integer body', () => 2.5, 'the count request failed'],
      // Two rows shown with more to follow cannot be the whole selection.
      ['a disagreeing count', () => 2, 'the count disagreed with the rows this page read'],
    ])(
      'answers a count failing with %s exactly as without one, plus the notice',
      async (_name, count, why) => {
        const counted = await firstPage(() => 9);
        const failed = await firstPage(count);
        // Both surfaces agree on each reply; the pair differs only in what the count adds.
        output(counted.result);
        output(failed.result);
        expect(counted.result.structuredContent).toMatchObject({
          totalCount: 9,
          truncation: { shown: 2, cap: 24 },
        });
        expect(failed.result.structuredContent).not.toHaveProperty('totalCount');
        expect(withoutTotal(failed.result)).toEqual(withoutTotal(counted.result));
        const { notice } = counted.result.structuredContent as { notice: string };
        expect(failed.result.structuredContent).toMatchObject({
          notice: `${notice}${totalUnavailable(why)}`,
        });
        const trailer = renderedPayload(text(failed.result));
        expect(trailer).not.toHaveProperty('totalCount');
        expect(trailer.notice).toBe(`${notice}${totalUnavailable(why)}`);
        expect(failed.requests.filter(isCountRequest)).toHaveLength(1);
      },
    );

    it('sends no count when no origin slot is free, and answers as without one', async () => {
      const held = Promise.withResolvers<void>();
      const counted = await firstPage(() => 9);
      const requests = installDivisions((url) =>
        url.pathname === '/data/division/7.json'
          ? held.promise.then(() => commonsDivision(7))
          : isCountRequest(url)
            ? 9
            : rows,
      );
      const holding = runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'detail',
        divisionId: '7',
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const busy = await runToolContract(ukparlSearchDivisions, input);
        expect(withoutTotal(busy)).toEqual(withoutTotal(counted.result));
        expect(busy.structuredContent).toMatchObject({
          notice: expect.stringContaining(
            totalUnavailable('the voting source was busy, so no count request was sent'),
          ),
        });
        expect(requests.filter(isCountRequest)).toEqual([]);
      } finally {
        held.resolve();
        await holding;
      }
    });

    it("gives the count's slot to another caller's request, and answers as without a count, plus the notice", async () => {
      const page = Promise.withResolvers<void>();
      const counted = await firstPage(() => 9);
      const requests = installDivisions((url, signal) =>
        url.pathname === '/data/division/7.json'
          ? commonsDivision(7)
          : isCountRequest(url)
            ? stalled(signal)
            : page.promise.then(() => rows),
      );
      const pending = runToolContract(ukparlSearchDivisions, input);
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The page and its count hold both slots; another caller's detail read would wait for one.
        const other = runToolContract(ukparlSearchDivisions, {
          house: 'commons',
          mode: 'detail',
          divisionId: '7',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(requests.map((url) => url.pathname).sort()).toEqual([
          '/data/division/7.json',
          '/data/divisions.json/search',
          '/data/divisions.json/searchTotalResults',
        ]);
        expect((await other).isError).not.toBe(true);
      } finally {
        page.resolve();
      }
      const yielded = await pending;
      output(yielded);
      expect(yielded.structuredContent).not.toHaveProperty('totalCount');
      expect(withoutTotal(yielded)).toEqual(withoutTotal(counted.result));
      const { notice } = counted.result.structuredContent as { notice: string };
      const why = totalUnavailable('the count gave way to other requests on the voting source');
      expect(yielded.structuredContent).toMatchObject({ notice: `${notice}${why}` });
      expect(renderedPayload(text(yielded)).notice).toBe(`${notice}${why}`);
    });

    it('keeps a page failure identical whatever its count does', async () => {
      const answers = [() => 9, () => new Response('', { status: 500 })];
      const results: unknown[] = [];
      for (const count of answers) {
        installDivisions((url) =>
          isCountRequest(url) ? count() : new Response('', { status: 400 }),
        );
        const result = await runToolContract(ukparlSearchDivisions, input);
        disposeParliamentHttp();
        error(result, 'http_invalid_params');
        results.push(result);
      }
      expect(results[1]).toEqual(results[0]);
    });

    it('adds no time when the count answers first, and at most 1 s after the page when it stalls', async () => {
      vi.useFakeTimers();
      timedVotes((url) =>
        isCountRequest(url) ? { afterMs: 100, body: 9 } : { afterMs: 200, body: rows },
      );
      let startedAt = Date.now();
      const early = runToolContract(ukparlSearchDivisions, input);
      const earlyState = track(early);
      await vi.advanceTimersByTimeAsync(199);
      expect(earlyState.settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      const answered = await early;
      expect(earlyState.settledAt! - startedAt).toBe(200);
      expect(answered.structuredContent).toMatchObject({ totalCount: 9 });
      disposeParliamentHttp();

      const requests = timedVotes((url) =>
        isCountRequest(url) ? { body: 0 } : { afterMs: 200, body: rows },
      );
      startedAt = Date.now();
      const late = runToolContract(ukparlSearchDivisions, input);
      const lateState = track(late);
      await vi.advanceTimersByTimeAsync(1199);
      expect(lateState.settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      const result = await late;
      expect(lateState.settledAt! - startedAt).toBe(1200);
      expect(withoutTotal(result)).toEqual(withoutTotal(answered));
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(
          totalUnavailable('the count did not answer within 1 second of the page'),
        ),
      });
      expect(requests.find(({ url }) => isCountRequest(url))!.signal.aborted).toBe(true);
      // The call deadline, the grace and every request timer are gone.
      expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects as cancellation when the caller leaves while the count is pending', async () => {
      vi.useFakeTimers();
      timedVotes((url) => (isCountRequest(url) ? { body: 0 } : { afterMs: 200, body: rows }));
      const controller = new AbortController();
      const pending = runToolContract(ukparlSearchDivisions, input, {
        context: { signal: controller.signal },
      });
      await vi.advanceTimersByTimeAsync(500);
      controller.abort(new DOMException('Caller left during the count.', 'AbortError'));
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(text(result)).toContain('Caller left during the count.');
      expect(result.structuredContent).not.toHaveProperty('items');
    });

    it('surfaces a stalled page as call_deadline_exceeded even when its count answered', async () => {
      vi.useFakeTimers();
      timedVotes((url) => (isCountRequest(url) ? { afterMs: 0, body: 9 } : { body: rows }));
      const pending = runToolContract(ukparlSearchDivisions, input);
      await vi.advanceTimersByTimeAsync(45_000);
      const result = await pending;
      error(result, 'call_deadline_exceeded');
      expect(result.structuredContent).not.toHaveProperty('totalCount');
    });

    it('reconstructs an outlined first page identically whether or not its count succeeded', async () => {
      const title = '<p>文 and source HTML</p>'.repeat(1600);
      const outlined = [{ ...commonsDivision(), Title: title }];
      const restored: unknown[] = [];
      for (const count of [() => 1, () => new Response('', { status: 500 })]) {
        const requests = installDivisions((url) => (isCountRequest(url) ? count() : outlined));
        const firstResult = await runToolContract(ukparlSearchDivisions, { house: 'commons' });
        const first = output(firstResult);
        expect(first.delivery).toBe('outline');
        // The outline carries the count's enrichment exactly as a full page would.
        if (restored.length === 0)
          expect(firstResult.structuredContent).toMatchObject({ totalCount: 1 });
        else expect(firstResult.structuredContent).not.toHaveProperty('totalCount');
        restored.push(withoutRetrieval(await reconstruct({ house: 'commons' }, first)));
        // Content continuations re-read the page and never count.
        expect(requests.filter(isCountRequest)).toHaveLength(1);
        expect(pageRequests(requests).length).toBeGreaterThan(1);
        disposeParliamentHttp();
      }
      expect(restored[1]).toEqual(restored[0]);
      expect(restored[0]).toMatchObject({
        items: [{ title }],
        page: { returned: 1, hasMore: false },
      });
    });
  });

  it('folds diacritics and typographic punctuation on voters party filter and rejects lone combining marks (#68)', async () => {
    installDivisions(() => ({
      DivisionId: 2071,
      Title: 'Live-shaped Sinn Féin division',
      Ayes: [
        { MemberId: 4416, Name: 'Paul Maskey', Party: 'Sinn Féin', MemberFrom: 'Belfast West' },
        { MemberId: 9001, Name: 'Curly Voter', Party: "People's Party", MemberFrom: 'Seat A' },
        { MemberId: 9002, Name: 'Hyphen Voter', Party: 'Co-operative Party', MemberFrom: 'Seat B' },
        { MemberId: 9003, Name: 'Null Party', Party: null, MemberFrom: 'Seat C' },
      ],
      AyeTellers: [],
      Noes: [],
      NoTellers: [],
      NoVoteRecorded: [],
    }));

    for (const party of ['Sinn Fein', 'sinn féin', '  Sinn   Fein ']) {
      const res = output(
        await runToolContract(ukparlSearchDivisions, {
          house: 'commons',
          mode: 'voters',
          divisionId: '2071',
          party,
        }),
      );
      expect(res.voters?.map((v) => v.memberId)).toEqual(['4416']);
    }

    const curly = output(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'voters',
        divisionId: '2071',
        party: 'People’s Party',
      }),
    );
    expect(curly.voters?.map((v) => v.memberId)).toEqual(['9001']);

    const enDash = output(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'voters',
        divisionId: '2071',
        party: 'Co–operative Party',
      }),
    );
    expect(enDash.voters?.map((v) => v.memberId)).toEqual(['9002']);

    // Lone combining mark folds to empty string and must match 0 voters, never all voters.
    const loneMark = output(
      await runToolContract(ukparlSearchDivisions, {
        house: 'commons',
        mode: 'voters',
        divisionId: '2071',
        party: '\u0301',
      }),
    );
    expect(loneMark.voters).toEqual([]);
  });

  it('includes data.reason limit_exceeds_cap and recovery hint under UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installDivisions(() => []);
    for (const input of [
      { house: 'commons', mode: 'search', limit: 401 },
      { house: 'commons', mode: 'voters', divisionId: '42', limit: 1001 },
    ]) {
      const res = await runToolContract(ukparlSearchDivisions, input);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'limit_exceeds_cap',
            recovery: { hint: expect.stringContaining('ukparl_search_divisions') },
          },
        },
      });
      expect(text(res)).toContain('Recovery:');
    }
    expect(requests).toEqual([]);
  });
});
