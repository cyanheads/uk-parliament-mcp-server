/**
 * @fileoverview Register of Interests tool contracts on both MCP consumption surfaces.
 * @module tests/tools/ukparl-search-interests.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlSearchInterests } from '@/mcp-server/tools/definitions/ukparl-search-interests.tool.js';
import {
  disposeInterests,
  getInterestsService,
  initInterests,
} from '@/services/interests/interests-service.js';
import {
  advanceCollectionCursor,
  encodeCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  categoriesPage,
  childPaymentInterest,
  donationInterest,
  installInterests,
  interestsPage,
  nullRegistrationInterest,
  propertyInterest,
  register,
  registersPage,
  registerWithLinks,
  updatedDonationInterest,
  visitInterest,
} from '../services/interests/interests-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

async function run(input: Record<string, unknown> = {}) {
  return runToolContract(ukparlSearchInterests, input);
}
function output(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).not.toBe(true);
  return ukparlSearchInterests.output.parse(result.structuredContent);
}
function expectFailure(
  result: Awaited<ReturnType<typeof runToolContract>>,
  reason: string,
  ...terms: string[]
) {
  expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
  for (const term of ['ukparl_search_interests', ...terms]) expect(text(result)).toContain(term);
}
function paged(
  rows: unknown[],
  latest = registerWithLinks(832, '2026-12-07'),
  editions: Record<string, unknown> = { '773': register(773, '2025-07-14'), '832': latest },
) {
  return (url: URL) => {
    if (url.pathname === '/api/v1/Categories') return categoriesPage();
    if (url.pathname === '/api/v1/Registers') return registersPage([latest], 56, 0, 1);
    if (url.pathname.startsWith('/api/v1/Registers/')) {
      const id = url.pathname.slice('/api/v1/Registers/'.length);
      return id in editions
        ? editions[id]
        : Response.json('Register was not found', { status: 404 });
    }
    const skip = Number(url.searchParams.get('Skip'));
    const take = Number(url.searchParams.get('Take'));
    return interestsPage(rows.slice(skip, skip + take), rows.length, skip, take);
  };
}
function declared(reason: string) {
  const entry = ukparlSearchInterests.errors?.find((candidate) => candidate.reason === reason);
  if (!entry) throw new Error(`ukparl_search_interests declares no ${reason}.`);
  return entry;
}
function installProduction(answer: () => Response | Promise<Response>) {
  let requests = 0;
  vi.stubGlobal('fetch', async () => {
    requests++;
    return answer();
  });
  initParliamentHttp();
  initInterests(getParliamentHttp());
  return () => requests;
}

afterEach(() => {
  disposeInterests();
  disposeParliamentHttp();
  vi.unstubAllEnvs();
  resetServerConfig();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ukparl_search_interests', () => {
  it('passes the canonical edition ID, reports edition date, preserves provenance and pins the collection cursor', async () => {
    const { requests } = installInterests(
      paged([donationInterest(12800), donationInterest(12799)]),
    );
    const result = await run({ registerId: '0773', limit: 1 });
    const first = output(result);
    expect(result.structuredContent).toMatchObject({
      applied: {
        snapshot: 'register_edition',
        registerId: '773',
        registerPublishedDate: '2025-07-14',
      },
      register: { id: '773', publishedDate: '2025-07-14' },
      filters: { registerId: '773' },
      items: [{ interestId: '12800' }],
      page: { returned: 1, total: 2, hasMore: true },
    });
    expect(first.source?.url).toContain('RegisterId=773');
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Registers/773',
      '/api/v1/Interests',
    ]);
    expect(renderedPayload(text(result))).toEqual(result.structuredContent);
    expect(text(result)).toContain('House of Commons only');
    const cursor = first.page?.nextCursor;
    expect(cursor).toBeDefined();
    for (const registerId of [undefined, '511']) {
      expectFailure(await run({ registerId, cursor }), 'invalid_cursor', 'same filters');
    }
    expect(requests).toHaveLength(2);
    const continuation = output(await run({ registerId: '773', cursor }));
    expect(continuation.items?.map((item) => item.interestId)).toEqual(['12799']);
    expect(continuation.register).toEqual({ id: '773', publishedDate: '2025-07-14' });
    // Continuation makes 0 register requests — only /api/v1/Interests.
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Registers/773',
      '/api/v1/Interests',
      '/api/v1/Interests',
    ]);
    expect(
      requests
        .filter((url) => url.pathname === '/api/v1/Interests')
        .map((url) => url.searchParams.get('RegisterId')),
    ).toEqual(['773', '773']);
  });

  it('distinguishes an unknown edition (1 request pre-search) from an empty result for a known edition on both surfaces', async () => {
    const { requests } = installInterests((url) => {
      if (url.pathname === '/api/v1/Categories') return categoriesPage();
      if (url.pathname === '/api/v1/Registers/2000000000')
        return Response.json('Register was not found', { status: 404 });
      if (url.pathname === '/api/v1/Registers/773') return register();
      return interestsPage([], 0);
    });
    const empty = await run({ registerId: '773', categoryId: '3' });
    expect(output(empty)).toMatchObject({
      register: { id: '773', publishedDate: '2025-07-14' },
      items: [],
      page: { total: 0, hasMore: false },
    });
    expect(renderedPayload(text(empty))).toEqual(empty.structuredContent);
    expect(text(empty)).toContain('topic=interest_categories');
    const unknown = await run({ registerId: '2000000000' });
    expectFailure(unknown, 'unknown_reference_id', '2000000000', 'topic=registers');
    expect(unknown.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { recovery: { hint: expect.stringContaining('topic=registers') } },
      },
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Categories',
      '/api/v1/Registers/773',
      '/api/v1/Interests',
      '/api/v1/Registers/2000000000',
    ]);
  });

  it('preserves explicit-edition offset past the end without probing registers', async () => {
    const { requests } = installInterests((url) =>
      interestsPage([], 2, Number(url.searchParams.get('Skip'))),
    );
    const cursor = advanceCollectionCursor(
      {
        ...readCollectionCursor(undefined, {
          source: 'interests',
          selector: 'search',
          filters: { registerId: '773' },
          nativePageSize: 20,
        }),
        edition: { id: '773', publishedDate: '2025-07-14' },
      },
      25,
    );
    const result = await run({ registerId: '773', cursor, limit: 100 });
    expect(output(result)).toMatchObject({
      register: { id: '773', publishedDate: '2025-07-14' },
      items: [],
      page: { total: 2, hasMore: false },
    });
    expect(result.structuredContent).toMatchObject({
      cap: 20,
      requestedLimit: 100,
      applied: { registerId: '773', registerPublishedDate: '2025-07-14' },
    });
    expect(renderedPayload(text(result))).toEqual(result.structuredContent);
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Interests']);
    expect(requests[0]!.searchParams.get('Take')).toBe('20');
  });

  it('rejects malformed edition IDs before reaching the Interests API', async () => {
    const { requests } = installInterests(() => interestsPage([], 0));
    for (const registerId of ['-1', '0', '2147483648', '773.5']) {
      const result = await run({ registerId });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(text(result)).toContain('registerId');
    }
    expect(requests).toHaveLength(0);
  });

  it('maps every search filter including updatedFrom/updatedTo to allowlisted upstream query and echoes edition on both surfaces', async () => {
    const { requests } = installInterests((url) =>
      url.pathname === '/api/v1/Categories'
        ? categoriesPage()
        : url.pathname === '/api/v1/Registers'
          ? registersPage([registerWithLinks(832, '2026-12-07')], 56, 0, 1)
          : interestsPage([updatedDonationInterest()], 1),
    );
    const result = await run({
      categoryId: '003',
      memberId: '05041',
      registeredFrom: '2024-07-04',
      registeredTo: '2026-11-30',
      publishedFrom: '2026-10-01',
      publishedTo: '2026-10-31',
      updatedFrom: '2026-11-01',
      updatedTo: '2026-11-23',
      limit: 5,
    });
    const value = output(result);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.pathname).toBe('/api/v1/Categories');
    expect(requests[1]!.pathname).toBe('/api/v1/Registers');
    expect([...requests[1]!.searchParams]).toEqual([
      ['Skip', '0'],
      ['Take', '1'],
    ]);
    expect(requests[2]!.origin).toBe('https://interests-api.parliament.uk');
    expect(requests[2]!.pathname).toBe('/api/v1/Interests');
    expect([...requests[2]!.searchParams]).toEqual([
      ['CategoryId', '3'],
      ['MemberId', '5041'],
      ['RegisterId', '832'],
      ['RegisteredFrom', '2024-07-04'],
      ['RegisteredTo', '2026-11-30'],
      ['PublishedFrom', '2026-10-01'],
      ['PublishedTo', '2026-10-31'],
      ['UpdatedFrom', '2026-11-01'],
      ['UpdatedTo', '2026-11-23'],
      ['Skip', '0'],
      ['Take', '5'],
    ]);
    expect(requests[2]!.searchParams.has('ExpandChildInterests')).toBe(false);
    const filters = {
      categoryId: '3',
      memberId: '5041',
      registeredFrom: '2024-07-04',
      registeredTo: '2026-11-30',
      publishedFrom: '2026-10-01',
      publishedTo: '2026-10-31',
      updatedFrom: '2026-11-01',
      updatedTo: '2026-11-23',
    };
    expect(value.filters).toEqual(filters);
    expect(value.register).toEqual({ id: '832', publishedDate: '2026-12-07' });
    expect(value.items![0]).toMatchObject({
      interestId: '17336',
      publishedDate: '2026-10-26',
      updatedDates: ['2026-11-11'],
    });
    expect(result.structuredContent).toMatchObject({
      applied: {
        source: 'interests',
        house: 'commons',
        snapshot: 'latest_published_register',
        registerId: '832',
        registerPublishedDate: '2026-12-07',
        limit: 5,
        filters: '/filters',
        dateSemantics: 'inclusive calendar dates; no implicit date window',
      },
      register: { id: '832', publishedDate: '2026-12-07' },
      total: 1,
      shown: 1,
      truncated: false,
      cap: 20,
    });
    expect(renderedPayload(text(result))).toEqual(result.structuredContent);
    for (const term of [
      'House of Commons only',
      'ukparl_get_member',
      'latest published register snapshot',
      '832',
      '2026-12-07',
      'Open Parliament Licence',
    ])
      expect(text(result)).toContain(term);
  });

  it('pins default search continuations across newly published editions while fresh searches pick up the new edition', async () => {
    let latest = registerWithLinks(832, '2026-12-07');
    const byEdition: Record<string, unknown[]> = {
      '832': [
        donationInterest(17758, 'Edition 832 row 1'),
        donationInterest(17759, 'Edition 832 row 2'),
      ],
      '833': [donationInterest(18001, 'Edition 833 row 1')],
    };
    const { requests } = installInterests((url) => {
      if (url.pathname === '/api/v1/Registers') return registersPage([latest], 56, 0, 1);
      const regId = url.searchParams.get('RegisterId') ?? '';
      const rows = byEdition[regId] ?? [];
      const skip = Number(url.searchParams.get('Skip'));
      const take = Number(url.searchParams.get('Take'));
      return interestsPage(rows.slice(skip, skip + take), rows.length, skip, take);
    });

    const page1 = output(await run({ limit: 1 }));
    expect(page1.register).toEqual({ id: '832', publishedDate: '2026-12-07' });
    expect(page1.items!.map((item) => item.interestId)).toEqual(['17758']);
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Registers', '/api/v1/Interests']);

    // New edition 833 publishes before page 2 is fetched.
    latest = registerWithLinks(833, '2026-12-21');
    requests.length = 0;

    const page2Result = await run({ limit: 1, cursor: page1.page!.nextCursor });
    const page2 = output(page2Result);
    expect(page2.register).toEqual({ id: '832', publishedDate: '2026-12-07' });
    expect(page2.items!.map((item) => item.interestId)).toEqual(['17759']);
    expect(page2Result.structuredContent).toMatchObject({
      applied: {
        snapshot: 'latest_published_register',
        registerId: '832',
        registerPublishedDate: '2026-12-07',
      },
    });
    expect(
      requests.map((url) => `${url.pathname}?RegisterId=${url.searchParams.get('RegisterId')}`),
    ).toEqual(['/api/v1/Interests?RegisterId=832']);

    // A fresh default search (no cursor) immediately picks up edition 833.
    requests.length = 0;
    const freshResult = await run({ limit: 1 });
    const fresh = output(freshResult);
    expect(fresh.register).toEqual({ id: '833', publishedDate: '2026-12-21' });
    expect(fresh.items!.map((item) => item.interestId)).toEqual(['18001']);
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Registers', '/api/v1/Interests']);
  });

  it('preserves depth-2 VisitLocation[]/Donor[], Int/Boolean/Decimal currencyCode, parentInterestId, and registrationDate: null on both surfaces', async () => {
    installInterests(
      paged([
        donationInterest(),
        childPaymentInterest(),
        visitInterest(),
        propertyInterest(),
        nullRegistrationInterest(),
      ]),
    );
    const result = await run({ limit: 5 });
    const value = output(result);
    expect(value.delivery).toBe('full');
    expect(value.items).toHaveLength(5);
    expect(value.items![0]).toMatchObject({
      interestId: '17617',
      parentInterestId: null,
      detailLevel: 'complete',
      member: { memberId: '5176', nameDisplayAs: 'Baggy Shanker' },
    });
    expect(value.items![0]!.fields![1]).toMatchObject({
      name: 'Value',
      type: 'Decimal',
      currencyCode: 'GBP',
      value: '5000.00',
    });
    expect(value.items![1]!.parentInterestId).toBe('11512');
    expect(value.items![2]!.fields![0]!.values).toEqual([
      [
        {
          name: 'Country',
          description: 'Country visited',
          type: 'String',
          value: 'Germany',
        },
        {
          name: 'Destination',
          description: 'Destinations within the country, if applicable',
          type: 'String',
          value: 'Berlin',
        },
      ],
    ]);
    expect(value.items![2]!.fields![2]!.values![0]![2]).toMatchObject({
      name: 'Value',
      currencyCode: 'GBP',
      value: '1791.28',
    });
    expect(value.items![3]!.fields![0]).toMatchObject({
      name: 'NumberOfProperties',
      type: 'Int',
      value: 1,
    });
    expect(value.items![4]).toMatchObject({
      interestId: '2704',
      registrationDate: null,
      updatedDates: ['2015-06-05', '2017-06-30', '2024-07-23'],
    });
    expect(renderedPayload(text(result))).toEqual(result.structuredContent);
  });

  it.each([
    { registeredFrom: '2025-01-01', registeredTo: '2024-07-04' },
    { registeredFrom: '2026-02-30' },
    { publishedFrom: '2026-11-30', publishedTo: '2026-11-01' },
    { publishedTo: '2026-04-31' },
    { updatedFrom: '2026-11-23', updatedTo: '2026-11-01' },
    { updatedFrom: '2026-02-30' },
    { updatedTo: '2026-04-31' },
  ])('rejects invalid or reversed dates %j as invalid_date_range before I/O', async (input) => {
    const { requests } = installInterests(paged([]));
    const result = await run(input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expectFailure(result, 'invalid_date_range', 'YYYY-MM-DD', 'updatedFrom/To');
    expect(requests).toEqual([]);
  });

  it.each([
    { categoryId: '0' },
    { memberId: '2147483648' },
    { registeredFrom: '04/07/2024' },
    { publishedTo: 'not-a-date' },
    { updatedFrom: '23/11/2026' },
    { updatedTo: 'not-a-date' },
    { limit: 0 },
    { limit: -5 },
  ])('rejects malformed input %j in schema validation before I/O', async (input) => {
    const { requests } = installInterests(paged([]));
    const result = await run(input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toEqual([]);
  });

  it('defaults to 10 records, clamps over-cap limits to 20 with log/notice, and rejects when UKPARL_CLAMP_LIMITS=false', async () => {
    const { requests } = installInterests(paged([]));
    const defaulted = await run();
    expect(output(defaulted)).toMatchObject({ items: [] });
    expect(requests.at(-1)!.searchParams.get('Take')).toBe('10');
    expect(defaulted.structuredContent).toMatchObject({ applied: { limit: 10 }, cap: 20 });
    expect(defaulted.structuredContent).not.toHaveProperty('requestedLimit');

    for (const limit of [21, 50, Number.MAX_SAFE_INTEGER]) {
      const capped = await run({ limit });
      expect(capped.structuredContent).toMatchObject({
        applied: { limit: 20 },
        requestedLimit: limit,
        cap: 20,
      });
      expect(requests.at(-1)!.searchParams.get('Take')).toBe('20');
      expect(text(capped)).toContain(`Requested limit ${limit} is capped at 20.`);
    }

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const beforeStrict = requests.length;
    const rejected = await run({ limit: 21 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toHaveLength(beforeStrict);

    const atCap = await run({ limit: 20 });
    expect(output(atCap)).toMatchObject({ items: [] });
    expect(requests).toHaveLength(beforeStrict + 2);
  });

  it('returns a full 20-record page at the cap and walks cursor pages cleanly', async () => {
    const rows = Array.from({ length: 25 }, (_, index) =>
      donationInterest(17000 + index, `Donation ${index}`),
    );
    const { requests } = installInterests(paged(rows));
    const ids: string[] = [];
    const skips: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await run({ categoryId: '3', limit: 20, ...(cursor ? { cursor } : {}) });
      const value = output(result);
      expect(value.delivery).toBe('full');
      skips.push(requests.at(-1)!.searchParams.get('Skip')!);
      ids.push(...value.items!.map((item) => item.interestId));
      cursor = value.page!.nextCursor;
      expect(renderedPayload(text(result))).toEqual(result.structuredContent);
      if (!cursor) expect(value.page).toEqual({ returned: 5, total: 25, hasMore: false });
    } while (cursor);
    expect(skips).toEqual(['0', '20']);
    expect(ids).toEqual(rows.map((row) => String(row.id)));

    // Past-end offset succeeds empty without inventing a nextCursor.
    const past = advanceCollectionCursor(
      {
        ...readCollectionCursor(undefined, {
          source: 'interests',
          selector: 'search',
          filters: { categoryId: '3' },
          nativePageSize: 10,
        }),
        edition: { id: '832', publishedDate: '2026-12-07' },
      },
      100,
    );
    const end = await run({ categoryId: '3', limit: 10, cursor: past });
    expect(output(end)).toMatchObject({
      items: [],
      page: { returned: 0, total: 25, hasMore: false },
    });
    expect(text(end)).toContain('topic=interest_categories');
  });

  it('binds collection cursors to filters (including updatedFrom/To) and edition before I/O and resumes under a changed limit', async () => {
    const rows = Array.from({ length: 4 }, (_, index) => donationInterest(17000 + index));
    const { requests } = installInterests(paged(rows));
    const first = output(
      await run({
        categoryId: '3',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
        limit: 1,
      }),
    );
    const cursor = first.page!.nextCursor!;

    const foreign = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'statements',
        selector: 'search',
        filters: { categoryId: '3', updatedFrom: '2026-11-01', updatedTo: '2026-11-23' },
        nativePageSize: 1,
      }),
      1,
    );
    const missingEdition = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'interests',
        selector: 'search',
        filters: { categoryId: '3', updatedFrom: '2026-11-01', updatedTo: '2026-11-23' },
        nativePageSize: 1,
      }),
      1,
    );
    const mismatchedEdition = encodeCursor({
      ...readCollectionCursor(undefined, {
        source: 'interests',
        selector: 'search',
        filters: { registerId: '773' },
        nativePageSize: 1,
      }),
      offset: 1,
      edition: { id: '832', publishedDate: '2026-12-07' },
    });
    for (const input of [
      { cursor: 'bad!' },
      { categoryId: '5', updatedFrom: '2026-11-01', updatedTo: '2026-11-23', limit: 1, cursor },
      { categoryId: '3', updatedFrom: '2026-10-01', updatedTo: '2026-11-23', limit: 1, cursor },
      {
        categoryId: '3',
        memberId: '5176',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
        limit: 1,
        cursor,
      },
      {
        categoryId: '3',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
        limit: 1,
        cursor: foreign,
      },
      {
        categoryId: '3',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
        limit: 1,
        cursor: missingEdition,
      },
      { registerId: '773', limit: 1, cursor: mismatchedEdition },
    ]) {
      const result = await run(input);
      expectFailure(result, 'invalid_cursor', 'same filters and no cursor or contentCursor');
    }
    expect(requests).toHaveLength(3);

    // Resuming with a different limit advances from the cursor offset with 0 register or category requests.
    const resumed = output(
      await run({
        categoryId: '3',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
        limit: 3,
        cursor,
      }),
    );
    expect(resumed.items!.map((item) => item.interestId)).toEqual(['17001', '17002', '17003']);
    expect(resumed.page).toEqual({ returned: 3, total: 4, hasMore: false });
    expect(requests).toHaveLength(4);
  });

  it('returns zero-hit guidance pointing to interest_categories and Commons/snapshot scope', async () => {
    installInterests(paged([]));
    const result = await run({ categoryId: '3' });
    const value = output(result);
    expect(value).toMatchObject({
      delivery: 'full',
      register: { id: '832', publishedDate: '2026-12-07' },
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      guidance: expect.stringContaining('topic=interest_categories'),
    });
    expect(text(result)).toContain('topic=interest_categories');
    expect(text(result)).toContain('latest published register snapshot');
    expect(text(result)).toContain('ukparl_get_member');
  });

  it('normalizes blank form fields (including updatedFrom/updatedTo) to omitted filters', async () => {
    const { requests } = installInterests(paged([]));
    const result = await run({
      categoryId: '',
      memberId: ' ',
      registeredFrom: '',
      registeredTo: '',
      publishedFrom: '',
      publishedTo: '',
      updatedFrom: '',
      updatedTo: ' ',
      cursor: '',
      contentCursor: '',
    });
    expect(output(result).filters).toEqual({});
    expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({
      RegisterId: '832',
      Skip: '0',
      Take: '10',
    });
  });

  it('reconstructs an oversized interest record through bounded contentCursor pages, retains outline applied edition, and detects source_changed on edition drift', async () => {
    let summary = 'Oversized donation description 文🏛️ "quote" ``` '.repeat(700);
    let latest = registerWithLinks(832, '2026-12-07');
    installInterests((url) => {
      if (url.pathname === '/api/v1/Categories') return categoriesPage();
      if (url.pathname === '/api/v1/Registers') return registersPage([latest], 56, 0, 1);
      if (url.pathname === '/api/v1/Registers/773') return register(773, '2025-07-14');
      if (url.pathname === '/api/v1/Registers/511') return register(511, '2024-03-18');
      return interestsPage([donationInterest(17617, summary)], 1);
    });
    const input = {
      categoryId: '3',
      registerId: '773',
      updatedFrom: '2026-11-01',
      updatedTo: '2026-11-23',
      limit: 1,
    };
    const rootResult = await run(input);
    const root = output(rootResult);
    expect(root.delivery).toBe('outline');
    expect(root.identity).toEqual({ interestId: '17617' });
    expect(rootResult.structuredContent).toMatchObject({
      applied: {
        snapshot: 'register_edition',
        registerId: '773',
        registerPublishedDate: '2025-07-14',
      },
    });
    for (const override of [
      { registerId: undefined },
      { registerId: '511' },
      { updatedFrom: '2026-10-01' },
    ]) {
      const rebound = await run({
        ...input,
        ...override,
        contentCursor: root.contentPage!.entries![0]!.contentCursor,
      });
      expectFailure(rebound, 'invalid_cursor', 'same filters');
    }

    async function retrieve(contentCursor: string): Promise<unknown> {
      let next: string | undefined = contentCursor;
      const fragments: string[] = [];
      const children: [string, unknown][] = [];
      let kind = '';
      do {
        const result = await run({ ...input, contentCursor: next });
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
        expect(renderedPayload(text(result))).toEqual(result.structuredContent);
        const content = output(result).contentPage!;
        kind = content.kind;
        if (content.fragment !== undefined) fragments.push(content.fragment);
        for (const entry of content.entries ?? [])
          children.push([
            entry.path.split('/').at(-1)!,
            entry.jsonValue === undefined
              ? await retrieve(entry.contentCursor)
              : JSON.parse(entry.jsonValue),
          ]);
        next = content.nextCursor;
      } while (next);
      return fragments.length
        ? JSON.parse(fragments.join(''))
        : kind === 'array'
          ? children.map(([, value]) => value)
          : Object.fromEntries(children);
    }

    const reconstructed: Record<string, unknown> = {};
    for (const entry of root.contentPage!.entries!)
      reconstructed[entry.path.slice(1)] =
        entry.jsonValue === undefined
          ? await retrieve(entry.contentCursor)
          : JSON.parse(entry.jsonValue);
    expect(reconstructed).toMatchObject({
      register: { id: '773', publishedDate: '2025-07-14' },
      filters: {
        categoryId: '3',
        registerId: '773',
        updatedFrom: '2026-11-01',
        updatedTo: '2026-11-23',
      },
      items: [{ interestId: '17617', summary, detailLevel: 'complete' }],
      page: { returned: 1, total: 1, hasMore: false },
    });

    // Mutating source invalidates the contentCursor with source_changed.
    summary = 'Changed summary';
    const changed = await run({
      ...input,
      contentCursor: root.contentPage!.entries![0]!.contentCursor,
    });
    expect(changed.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Conflict, data: { reason: 'source_changed' } },
    });
    expectFailure(changed, 'source_changed', 'no contentCursor');

    // Page-1 default search contentCursor triggers source_changed when a new edition publishes, even with identical item body.
    summary = 'Oversized donation description 文🏛️ "quote" ``` '.repeat(700);
    const defaultRootResult = await run({ categoryId: '3', limit: 1 });
    const defaultRoot = output(defaultRootResult);
    expect(defaultRoot.delivery).toBe('outline');
    expect(defaultRootResult.structuredContent).toMatchObject({
      applied: {
        snapshot: 'latest_published_register',
        registerId: '832',
        registerPublishedDate: '2026-12-07',
      },
    });
    latest = registerWithLinks(833, '2026-12-21');
    const drifted = await run({
      categoryId: '3',
      limit: 1,
      contentCursor: defaultRoot.contentPage!.entries![0]!.contentCursor,
    });
    expect(drifted.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Conflict, data: { reason: 'source_changed' } },
    });
    expectFailure(drifted, 'source_changed', 'no contentCursor');
  });

  it.each([
    {
      answer: 'HTTP 400',
      respond: () => new Response(null, { status: 400 }),
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'http_invalid_params',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 401',
      respond: () => new Response(null, { status: 401 }),
      code: JsonRpcErrorCode.Unauthorized,
      reason: 'http_unauthorized',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 403',
      respond: () => new Response(null, { status: 403 }),
      code: JsonRpcErrorCode.Forbidden,
      reason: 'http_forbidden',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 404 from interests list route',
      respond: () => new Response(null, { status: 404 }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'http_route_missing',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 408',
      respond: () => new Response(null, { status: 408 }),
      code: JsonRpcErrorCode.Timeout,
      reason: 'http_timeout',
      retryable: true,
      attempts: 3,
    },
    {
      answer: 'HTTP 409',
      respond: () => new Response(null, { status: 409 }),
      code: JsonRpcErrorCode.Conflict,
      reason: 'http_conflict',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 422',
      respond: () => new Response(null, { status: 422 }),
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'http_invalid_params',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 425',
      respond: () => new Response(null, { status: 425 }),
      code: JsonRpcErrorCode.Timeout,
      reason: 'http_timeout',
      retryable: true,
      attempts: 1,
    },
    {
      answer: 'HTTP 429',
      respond: () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } }),
      code: JsonRpcErrorCode.RateLimited,
      reason: 'http_rate_limited',
      retryable: true,
      attempts: 3,
    },
    {
      answer: 'HTTP 302',
      respond: () => new Response(null, { status: 302 }),
      code: JsonRpcErrorCode.InvalidRequest,
      reason: 'http_invalid_request',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'HTTP 500',
      respond: () => new Response(null, { status: 500 }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'http_server_error',
      retryable: undefined,
      attempts: 3,
    },
    {
      answer: 'HTTP 200 HTML page',
      respond: () =>
        new Response('<!doctype html><html><body>Maintenance</body></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_html',
      retryable: true,
      attempts: 3,
    },
    {
      answer: 'HTTP 200 non-JSON text',
      respond: () =>
        new Response('temporarily unavailable', { headers: { 'Content-Type': 'text/plain' } }),
      code: JsonRpcErrorCode.SerializationError,
      reason: 'upstream_not_json',
      retryable: undefined,
      attempts: 1,
    },
    {
      answer: 'HTTP 200 schema mismatch',
      respond: () => Response.json({ skip: 0, take: 10, totalResults: 'bad', items: [] }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_contract_mismatch',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'network failure',
      respond: () =>
        Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
          }),
        ),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'network_error',
      retryable: true,
      attempts: 3,
    },
  ])(
    'renders $answer through the production exchange as $reason with declared recovery',
    async ({ respond, code, reason, retryable, attempts }) => {
      vi.useFakeTimers();
      const requests = installProduction(respond);
      const pending = run({ categoryId: '3' });
      await vi.runAllTimersAsync();
      const result = await pending;
      const { recovery } = declared(reason);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint: recovery } } },
      });
      const { data } = (result.structuredContent as { error: { data: object } }).error;
      if (retryable === undefined) expect(data).not.toHaveProperty('retryable');
      else expect(data).toMatchObject({ retryable });
      expect(text(result)).toContain(`Recovery: ${recovery}`);
      expect(requests()).toBe(attempts);
    },
  );

  it('reports call_deadline_exceeded on a stalled upstream', async () => {
    vi.useFakeTimers();
    installInterests(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    const pending = run({ categoryId: '3' });
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout },
    });
    expectFailure(result, 'call_deadline_exceeded');
  });

  it('reports queue_full when the Interests origin queue is saturated', async () => {
    let started = 0;
    const twoStarted = Promise.withResolvers<void>();
    installInterests(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) => {
          started++;
          if (started === 2) twoStarted.resolve();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const controllers = Array.from({ length: 34 }, () => new AbortController());
    const calls = controllers.map((controller) =>
      getParliamentHttp().beginCall(createMockContext({ signal: controller.signal })),
    );
    const pending = calls.map((call) =>
      getInterestsService()
        .search(call, {}, 0, 10)
        .catch((error: unknown) => error),
    );
    await twoStarted.promise;
    const result = await run();
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RateLimited },
    });
    expectFailure(result, 'queue_full', 'same selection');
    for (const controller of controllers) controller.abort();
    await Promise.all(pending);
    for (const call of calls) call[Symbol.dispose]();
    expect(started).toBe(2);
  });

  it('validates categoryId against cached /api/v1/Categories before registers/search, refreshes once on warm miss, and propagates errors (#72)', async () => {
    let extraCategory = false;
    const { requests } = installInterests((url) => {
      if (url.pathname === '/api/v1/Categories') {
        const base = categoriesPage();
        if (extraCategory) {
          base.items = [
            ...base.items,
            {
              id: 77,
              number: '99',
              name: 'New Category',
              parentCategoryIds: [],
              type: 'Commons',
              links: [],
            },
          ];
          base.totalResults = base.items.length;
        }
        return base;
      }
      if (url.pathname === '/api/v1/Registers')
        return registersPage([registerWithLinks(832, '2026-12-07')], 56, 0, 1);
      return interestsPage([], 0);
    });

    // Unknown categoryId rejects before /api/v1/Registers or /api/v1/Interests.
    const unknown = await run({ categoryId: '99999' });
    expect(unknown.isError).toBe(true);
    expectFailure(unknown, 'unknown_reference_id', '99999', 'topic=interest_categories');
    expect(unknown.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { recovery: { hint: expect.stringContaining('topic=interest_categories') } },
      },
    });
    expect(requests.map((u) => u.pathname)).toEqual(['/api/v1/Categories']);

    // Warm valid categoryId makes 0 extra /api/v1/Categories requests.
    const valid = await run({ categoryId: '3' });
    expect(valid.isError).not.toBe(true);
    expect(requests.map((u) => u.pathname)).toEqual([
      '/api/v1/Categories',
      '/api/v1/Registers',
      '/api/v1/Interests',
    ]);

    // Newly published category triggers 1 forced refresh and succeeds.
    extraCategory = true;
    const refreshed = await run({ categoryId: '77' });
    expect(refreshed.isError).not.toBe(true);
    expect(requests.map((u) => u.pathname)).toEqual([
      '/api/v1/Categories',
      '/api/v1/Registers',
      '/api/v1/Interests',
      '/api/v1/Categories',
      '/api/v1/Registers',
      '/api/v1/Interests',
    ]);

    // Upstream 500 on /api/v1/Categories propagates as http_server_error, never unknown_reference_id.
    disposeInterests();
    disposeParliamentHttp();
    installInterests((url) =>
      url.pathname === '/api/v1/Categories'
        ? new Response('boom', { status: 500 })
        : interestsPage([], 0),
    );
    const err = await run({ categoryId: '3' });
    expect(err.isError).toBe(true);
    expectFailure(err, 'http_server_error');
  });

  it('includes data.reason limit_exceeds_cap and recovery hint under UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const { requests } = installInterests(paged([]));
    const rejected = await run({ limit: 21 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'limit_exceeds_cap',
          recovery: { hint: expect.stringContaining('ukparl_search_interests') },
        },
      },
    });
    expect(text(rejected)).toContain('Recovery:');
    expect(requests).toEqual([]);
  });
});
