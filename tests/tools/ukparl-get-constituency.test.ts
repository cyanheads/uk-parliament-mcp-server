/**
 * @fileoverview Constituency tool routing, found semantics, paging, delivery and both MCP surfaces.
 * @module tests/tools/ukparl-get-constituency.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlGetConstituency } from '@/mcp-server/tools/definitions/ukparl-get-constituency.tool.js';
import { disposeConstituencies } from '@/services/constituencies/constituencies-service.js';
import { digest, encodeCursor } from '@/services/parliament-http/parliament-cursors.js';
import { disposeParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  browseCapture,
  capture,
  installConstituencies,
  type RoutedResponse,
} from '../services/constituencies/constituencies-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Input = Parameters<typeof runToolContract<typeof ukparlGetConstituency>>[1];
const ORIGIN = 'https://members-api.parliament.uk';
const BASE = '/api/Location/Constituency';
const BATH_SEARCH = `${BASE}/Search?searchText=Bath&skip=0&take=10` as const;

const run = (input: Input) => runToolContract(ukparlGetConstituency, input);
const paths = (requests: URL[]) => requests.map((url) => `${url.pathname}${url.search}`);

/** A successful result whose content[] decodes to exactly its structuredContent, trailer included. */
function structured(result: Result): Record<string, unknown> {
  expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
  const value = result.structuredContent as Record<string, unknown>;
  // The decoder builds prototype-free objects, so compare values rather than prototypes.
  expect(renderedPayload(text(result))).toEqual(JSON.parse(JSON.stringify(value)));
  return value;
}

/** A failed result carrying `reason` and its message on both surfaces. */
function failure(result: Result, reason: string, code: number) {
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; message: string; data: { reason: string; recovery?: { hint: string } } };
  };
  expect(error).toMatchObject({ code, data: { reason } });
  expect(text(result)).toContain(error.message);
  expect(text(result)).toContain(reason);
  return error;
}

/** A current search row for seat `id`, built from a captured Bath row. */
function searchRow(id: number) {
  const row = capture(BATH_SEARCH).items[0]!;
  row.value.id = id;
  row.value.name = `Seat ${id}`;
  row.value.currentRepresentation.representation.membershipFromId = id;
  row.links = [{ rel: 'self', href: `/Constituency/${id}/Seat`, method: 'GET' }];
  return row;
}

/** Search pages over `total` synthetic current seats, IDs 1..total, at each skip. */
function searchPages(total: number, take: number, skips: number[]): Record<string, RoutedResponse> {
  return Object.fromEntries(
    skips.map((skip) => {
      const body = capture(BATH_SEARCH);
      const end = Math.min(total, skip + take);
      return [
        `${BASE}/Search?skip=${skip}&take=${take}`,
        {
          status: 200,
          body: {
            ...body,
            items: Array.from({ length: Math.max(0, end - skip) }, (_, index) =>
              searchRow(skip + index + 1),
            ),
            totalResults: total,
            skip,
            take: 20,
            resultType: 'Other',
          },
        },
      ];
    }),
  );
}

/** An encoded collection cursor at `offset` for one mode's selection, as the tool mints them. */
function cursorAt(
  mode: string,
  filters: { query?: string; area?: string; constituencyId?: string },
  offset: number,
  nativePageSize: number,
): string {
  return encodeCursor({
    v: 1,
    source: 'members',
    selector: `constituency_${mode}`,
    filters: digest({
      query: filters.query,
      area: filters.area,
      constituencyId: filters.constituencyId,
    }),
    offset,
    nativePageSize,
  });
}

/** Follow every outline descriptor and fragment and return the reconstructed value at the root path. */
async function retrieve(input: Input, first: Result): Promise<unknown> {
  let current = structured(first);
  if (current.delivery === 'full') return current;
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(24_000);
  const page = () =>
    current.contentPage as {
      kind: string;
      fragment?: string;
      entries?: { path: string; contentCursor: string; jsonValue?: string; sizeBytes: number }[];
      hasMore: boolean;
      nextCursor?: string;
    };
  const initial = page();
  let fragments = '';
  const entries = new Map<string, unknown>();
  while (true) {
    const contentPage = page();
    if (contentPage.fragment !== undefined) fragments += contentPage.fragment;
    for (const entry of contentPage.entries ?? []) {
      const value =
        entry.jsonValue === undefined
          ? await retrieve(input, await run({ ...input, contentCursor: entry.contentCursor }))
          : JSON.parse(entry.jsonValue);
      expect(Buffer.byteLength(JSON.stringify(value))).toBe(entry.sizeBytes);
      entries.set(entry.path.slice(entry.path.lastIndexOf('/') + 1), value);
    }
    if (!contentPage.hasMore) break;
    const next = await run({ ...input, contentCursor: contentPage.nextCursor });
    expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(24_000);
    current = structured(next);
  }
  if (initial.fragment !== undefined) return JSON.parse(fragments);
  return initial.kind === 'array' ? [...entries.values()] : Object.fromEntries(entries);
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
  disposeConstituencies();
  disposeParliamentHttp();
});

describe('ukparl_get_constituency routing', () => {
  it('maps each mode to its Location routes, the seat read first', async () => {
    const cases: [Input, string[]][] = [
      [{ query: 'Bath' }, [BATH_SEARCH]],
      [{ mode: 'detail', constituencyId: '3308' }, [`${BASE}/3308`]],
      [
        { mode: 'representations', constituencyId: '3308' },
        [`${BASE}/3308`, `${BASE}/3308/Representations`],
      ],
      [
        { mode: 'election_results', constituencyId: '3308' },
        [`${BASE}/3308`, `${BASE}/3308/ElectionResults`],
      ],
      [
        { mode: 'election_result', constituencyId: '3308', electionId: '397' },
        [`${BASE}/3308`, `${BASE}/3308/ElectionResult/397`],
      ],
      [
        { mode: 'election_result', constituencyId: '3308' },
        [`${BASE}/3308`, `${BASE}/3308/ElectionResult/Latest`],
      ],
    ];
    for (const [input, expected] of cases) {
      const requests = installConstituencies();
      const result = structured(await run(input));
      expect(paths(requests), JSON.stringify(input)).toEqual(expected);
      expect(requests.every((url) => url.origin === ORIGIN)).toBe(true);
      expect(result.applied).toMatchObject({ mode: input.mode ?? 'search', source: 'members' });
    }
  });

  it('defaults to a query-less search of 10 rows with no searchText', async () => {
    const requests = installConstituencies(searchPages(650, 10, [0]));
    const result = structured(await run({}));
    expect(paths(requests)).toEqual([`${BASE}/Search?skip=0&take=10`]);
    expect(result).toMatchObject({
      mode: 'search',
      page: { returned: 10, hasMore: true, total: 650 },
      applied: { mode: 'search', source: 'members', limit: 10 },
      truncated: true,
      shown: 10,
      cap: 20,
    });
    expect(result.notice).toContain('Search covers current constituencies only');
    expect(result).not.toHaveProperty('found');
  });

  it('treats blank form fields as unset and normalizes a zero-padded constituencyId', async () => {
    const requests = installConstituencies();
    const result = structured(
      await run({
        mode: 'detail',
        constituencyId: '03308',
        query: '',
        electionId: '  ',
        cursor: '',
        contentCursor: '',
      }),
    );
    expect(paths(requests)).toEqual([`${BASE}/3308`]);
    expect(result).toMatchObject({ found: true, constituency: { constituencyId: '3308' } });
  });
});

describe('ukparl_get_constituency mode arguments', () => {
  it('rejects a missing constituencyId and wrong-mode fields before any request', async () => {
    const cases: [Input, string][] = [
      [
        { mode: 'detail' },
        "mode=detail requires constituencyId; find a current seat's with mode=search, or an abolished seat's constituencyId in ukparl_get_member section=roles category=representations or electionsContested.",
      ],
      [{ mode: 'representations', cursor: 'abc' }, 'mode=representations requires constituencyId;'],
      [{ mode: 'election_results' }, 'mode=election_results requires constituencyId;'],
      [
        { mode: 'election_result', electionId: '397' },
        'mode=election_result requires constituencyId;',
      ],
      [
        { query: 'Bath', constituencyId: '3895' },
        'constituencyId is unsupported for mode=search; omit constituencyId or select mode=detail, representations, election_results or election_result.',
      ],
      [
        { mode: 'detail', constituencyId: '3895', query: 'Bath' },
        'query is unsupported for mode=detail; omit query or select mode=search.',
      ],
      [
        { mode: 'representations', constituencyId: '3895', electionId: '397' },
        'electionId is unsupported for mode=representations; omit electionId or select mode=election_result.',
      ],
      [
        { mode: 'detail', constituencyId: '3895', limit: 5 },
        'limit is unsupported for mode=detail; omit limit or select mode=search, representations or election_results.',
      ],
      [
        { mode: 'election_result', constituencyId: '3895', cursor: 'abc' },
        'cursor is unsupported for mode=election_result; omit cursor or select mode=search, representations or election_results.',
      ],
    ];
    for (const [input, message] of cases) {
      const requests = installConstituencies();
      const error = failure(
        await run(input),
        'invalid_mode_arguments',
        JsonRpcErrorCode.InvalidParams,
      );
      expect(error.message, JSON.stringify(input)).toContain(message);
      expect(error.data.recovery?.hint).toContain('ukparl_get_constituency');
      expect(requests).toEqual([]);
    }
  });

  it('reports every conflict in field order in one failure', async () => {
    const requests = installConstituencies();
    const error = failure(
      await run({ mode: 'election_result', query: 'Bath', limit: 5, cursor: 'abc' }),
      'invalid_mode_arguments',
      JsonRpcErrorCode.InvalidParams,
    );
    expect(error.message).toMatch(
      /^mode=election_result requires constituencyId;.* query is unsupported .* cursor is unsupported .* limit is unsupported /,
    );
    expect(requests).toEqual([]);
  });

  it('rejects a non-decimal constituencyId at the input schema', async () => {
    const requests = installConstituencies();
    const result = await run({ mode: 'detail', constituencyId: 'Bath' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining('constituencyId'),
      },
    });
    expect(requests).toEqual([]);
  });
});

describe('ukparl_get_constituency search', () => {
  it('returns current seats matching the query with their source total and provenance', async () => {
    const requests = installConstituencies();
    const result = structured(await run({ query: 'Bath' }));
    expect(result).toMatchObject({
      mode: 'search',
      page: { returned: 2, hasMore: false, total: 2 },
      source: { api: 'members', url: requests[0]!.href },
      truncated: false,
      shown: 2,
      cap: 20,
    });
    const rows = result.constituencies as { constituencyId: string }[];
    expect(rows.map((row) => row.constituencyId)).toEqual(['3895', '4457']);
    expect(result).not.toHaveProperty('guidance');
  });

  it('answers a query matching no current seat with an empty page and abolished-seat guidance', async () => {
    installConstituencies();
    const result = structured(await run({ query: 'Wansdyke' }));
    expect(result).toMatchObject({
      constituencies: [],
      page: { returned: 0, hasMore: false, total: 0 },
      shown: 0,
      truncated: false,
    });
    expect(result.guidance).toContain(
      'No current constituency name or postcode matches this query; abolished seats never match',
    );
    expect(result.guidance).toContain('ukparl_get_member section=roles category=representations');
  });

  it('echoes how the source matched a name, postcode or postcode district on both surfaces', async () => {
    const cases = [
      ['Bath', 'Constituency', ['3895', '4457']],
      ['BA1 1AA', 'FullPostcode', ['3895']],
      ['BA1', 'PartialPostcode', ['3895', '4032']],
      ['Wansdyke', 'None', []],
    ] as const;
    for (const [query, resultType, ids] of cases) {
      const requests = installConstituencies();
      const result = await run({ query });
      const value = structured(result);
      expect(requests[0]!.searchParams.get('searchText')).toBe(query);
      expect(value.resultType, query).toBe(resultType);
      expect(renderedPayload(text(result)).resultType, query).toBe(resultType);
      const rows = value.constituencies as { constituencyId: string }[];
      expect(rows.map((row) => row.constituencyId)).toEqual(ids);
    }
  });

  it('keeps a null resultType null and an omitted one omitted', async () => {
    const { resultType: _omitted, ...withoutResultType } = capture(BATH_SEARCH);
    for (const [body, present] of [
      [{ ...capture(BATH_SEARCH), resultType: null }, true],
      [withoutResultType, false],
    ] as const) {
      installConstituencies({ [BATH_SEARCH]: { status: 200, body } });
      const value = structured(await run({ query: 'Bath' }));
      if (present) expect(value.resultType).toBeNull();
      else expect(value).not.toHaveProperty('resultType');
    }
  });

  it('clamps limit 50 to 20 with requestedLimit and a notice on both surfaces', async () => {
    const requests = installConstituencies(searchPages(650, 20, [0]));
    const result = await run({ limit: 50 });
    const value = structured(result);
    expect(requests[0]!.searchParams.get('take')).toBe('20');
    expect(value).toMatchObject({
      applied: { limit: 20 },
      requestedLimit: 50,
      page: { returned: 20, hasMore: true, total: 650 },
      shown: 20,
      cap: 20,
      truncated: true,
    });
    expect(value.notice).toContain('Requested limit 50 is capped at 20.');
    expect(text(result)).toContain('Requested limit 50 is capped at 20.');
    const uncapped = structured(await run({ limit: 20 }));
    expect(uncapped).not.toHaveProperty('requestedLimit');
  });

  it('rejects over-cap limit before I/O when UKPARL_CLAMP_LIMITS=false while keeping mode conflicts first', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installConstituencies();
    for (const [input, cap] of [
      [{ limit: 21 }, '20'],
      [{ mode: 'representations' as const, constituencyId: '3308', limit: 21 }, '20'],
      [{ mode: 'search' as const, area: 'Scotland', limit: 651 }, '650'],
    ] as const) {
      const result = await run(input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(cap) },
      });
    }
    failure(
      await run({ mode: 'detail', constituencyId: '3308', limit: 50 }),
      'invalid_mode_arguments',
      JsonRpcErrorCode.InvalidParams,
    );
    expect(requests).toEqual([]);
  });

  it('walks all 650 current seats by cursor without gaps, then answers one past the end as empty', async () => {
    const skips = Array.from({ length: 33 }, (_, index) => index * 20);
    const requests = installConstituencies(searchPages(650, 20, [...skips, 650]));
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const result = structured(await run({ limit: 20, ...(cursor ? { cursor } : {}) }));
      const page = result.page as { returned: number; hasMore: boolean; nextCursor?: string };
      ids.push(
        ...(result.constituencies as { constituencyId: string }[]).map((row) => row.constituencyId),
      );
      expect(result.truncated).toBe(page.hasMore);
      cursor = page.nextCursor;
      expect(cursor === undefined).toBe(!page.hasMore);
      pages++;
    } while (cursor);
    expect(pages).toBe(33);
    expect(ids).toEqual(Array.from({ length: 650 }, (_, index) => String(index + 1)));
    expect(requests.map((url) => Number(url.searchParams.get('skip')))).toEqual(skips);
    const past = structured(await run({ limit: 20, cursor: cursorAt('search', {}, 650, 20) }));
    expect(past).toMatchObject({
      constituencies: [],
      page: { returned: 0, hasMore: false, total: 650 },
    });
    expect(past.guidance).toBe(
      'The cursor is past the last of 650 rows; repeat without cursor to restart.',
    );
    expect(paths(requests).at(-1)).toBe(`${BASE}/Search?skip=650&take=20`);
  });

  it('fails a short page before the source total as an upstream contract mismatch', async () => {
    const body = { ...capture(BATH_SEARCH), items: [] };
    installConstituencies({ [BATH_SEARCH]: { status: 200, body } });
    const error = failure(
      await run({ query: 'Bath' }),
      'upstream_contract_mismatch',
      JsonRpcErrorCode.ServiceUnavailable,
    );
    expect(error.data.recovery?.hint).toContain('ukparl_get_constituency');
  });

  it('binds a search cursor to its query', async () => {
    const requests = installConstituencies();
    failure(
      await run({ query: 'Bathgate', cursor: cursorAt('search', { query: 'Bath' }, 1, 10) }),
      'invalid_cursor',
      JsonRpcErrorCode.InvalidParams,
    );
    expect(requests).toEqual([]);
  });
});

describe('ukparl_get_constituency seat modes', () => {
  it('returns the detail record of an abolished seat with a null current representation', async () => {
    const requests = installConstituencies();
    const result = structured(await run({ mode: 'detail', constituencyId: '3308' }));
    expect(result).toMatchObject({
      mode: 'detail',
      found: true,
      constituency: {
        constituencyId: '3308',
        name: 'Bath',
        endDate: '2024-05-30T00:00:00',
        currentRepresentation: null,
      },
      source: { url: requests[0]!.href },
    });
    expect(result).not.toHaveProperty('constituencySource');
    expect(result).not.toHaveProperty('resultType');
    expect(result).not.toHaveProperty('page');
    expect(result).not.toHaveProperty('truncated');
  });

  it('answers an unknown constituencyId with found: false in every seat mode, whatever the list route says', async () => {
    for (const input of [
      { mode: 'detail', constituencyId: '1999999999' },
      { mode: 'representations', constituencyId: '1999999999' },
      { mode: 'election_results', constituencyId: '1999999999' },
      { mode: 'election_result', constituencyId: '1999999999', electionId: '397' },
      { mode: 'election_result', constituencyId: '1999999999' },
    ] as const) {
      installConstituencies({
        [`${BASE}/1999999999/ElectionResult/Latest`]: { status: 404, body: 'not found' },
      });
      const result = structured(await run(input));
      expect(result, input.mode).toMatchObject({ mode: input.mode, found: false });
      expect(result.guidance).toContain('No constituency has this constituencyId');
      expect(result.guidance).toContain('mode=search');
      for (const key of [
        'constituency',
        'representations',
        'electionResults',
        'electionResult',
        'page',
      ])
        expect(result).not.toHaveProperty(key);
    }
  });

  it('lists representation periods in source order with string memberIds and the parent seat', async () => {
    const requests = installConstituencies();
    const result = structured(await run({ mode: 'representations', constituencyId: '3308' }));
    const rows = result.representations as { memberId: string; representation: unknown }[];
    expect(rows.map((row) => row.memberId)).toEqual(['4602', '4445', '214']);
    expect(rows[2]).toMatchObject({
      member: { id: 214, latestHouseMembership: { house: 2, membershipFromId: 4 } },
      representation: {
        membershipFrom: null,
        membershipFromId: 3308,
        membershipStartDate: '2010-05-06T00:00:00',
      },
    });
    expect(result).toMatchObject({
      found: true,
      constituency: { constituencyId: '3308', name: 'Bath' },
      constituencySource: { url: requests[0]!.href },
      source: { url: requests[1]!.href },
      page: { returned: 3, hasMore: false, total: 3 },
    });
    expect(result.notice).toContain('a member can repeat');
    expect(result.notice).toContain('latest seat, not this one');
  });

  it('returns found: true, an empty page and the partial-coverage notice for a seat with no rows', async () => {
    installConstituencies();
    const aberavon = await run({ mode: 'representations', constituencyId: '1' });
    const value = structured(aberavon);
    expect(value).toMatchObject({
      found: true,
      constituency: { constituencyId: '1', name: 'Aberavon' },
      representations: [],
      page: { returned: 0, hasMore: false, total: 0 },
      truncated: false,
      shown: 0,
      cap: 20,
    });
    expect(value.notice).toContain('Older seats have partial coverage');
    expect(text(aberavon)).toContain('Older seats have partial coverage');
    expect(value.guidance).toContain('does not mean it had no MP');
    const results = structured(await run({ mode: 'election_results', constituencyId: '159' }));
    expect(results).toMatchObject({ found: true, electionResults: [], page: { total: 0 } });
    expect(results.notice).toContain('an empty list does not mean no election was held');
  });

  it('lists election results without candidates', async () => {
    installConstituencies();
    const result = structured(await run({ mode: 'election_results', constituencyId: '3308' }));
    const rows = result.electionResults as Record<string, unknown>[];
    expect(rows.map((row) => row.electionId)).toEqual(['397', '377', '369', '19']);
    for (const row of rows) expect(row).not.toHaveProperty('candidates');
    expect(result.notice).toContain('Rows omit candidates');
  });

  it('pages a local list by cursor, binds cursors to mode and seat, and answers past the end', async () => {
    const requests = installConstituencies();
    const input = { mode: 'representations', constituencyId: '3308', limit: 2 } as const;
    const first = structured(await run(input));
    const page = first.page as { nextCursor: string };
    expect(first).toMatchObject({
      page: { returned: 2, hasMore: true, total: 3 },
      truncated: true,
    });
    const second = structured(await run({ ...input, cursor: page.nextCursor }));
    expect((second.representations as { memberId: string }[]).map((row) => row.memberId)).toEqual([
      '214',
    ]);
    expect(second).toMatchObject({ page: { returned: 1, hasMore: false, total: 3 } });
    expect(paths(requests)).toEqual([
      `${BASE}/3308`,
      `${BASE}/3308/Representations`,
      `${BASE}/3308`,
      `${BASE}/3308/Representations`,
    ]);
    for (const rebound of [
      { ...input, constituencyId: '4270', cursor: page.nextCursor },
      { mode: 'election_results', constituencyId: '3308', cursor: page.nextCursor } as const,
    ])
      failure(await run(rebound), 'invalid_cursor', JsonRpcErrorCode.InvalidParams);
    const past = structured(
      await run({
        ...input,
        cursor: cursorAt('representations', { constituencyId: '3308' }, 5, 2),
      }),
    );
    expect(past).toMatchObject({
      representations: [],
      page: { returned: 0, hasMore: false, total: 3 },
    });
    expect(past.guidance).toBe(
      'The cursor is past the last of 3 rows; repeat without cursor to restart.',
    );
  });

  it('returns one election with every candidate as the source sent it, nulls and order kept', async () => {
    const route = `${BASE}/3308/ElectionResult/397` as const;
    const body = capture(route);
    // A sparse candidate: an omitted party and a null vote count stay omitted and null.
    const sparse = body.value.candidates[4] as Record<string, unknown>;
    delete sparse.party;
    sparse.votes = null;
    const requests = installConstituencies({ [route]: { status: 200, body } });
    const result = structured(
      await run({ mode: 'election_result', constituencyId: '3308', electionId: '397' }),
    );
    const record = result.electionResult as {
      electionId: string;
      turnout: number;
      candidates: Record<string, unknown>[];
    };
    expect(record).toMatchObject({
      electionId: '397',
      turnout: 52138,
      electorate: 67805,
      majority: 12322,
    });
    expect(record.candidates).toEqual(body.value.candidates);
    expect(record.candidates.map((candidate) => candidate.rankOrder)).toEqual([1, 5, 3, 4, 2]);
    expect(record.candidates.every((candidate) => candidate.memberId === null)).toBe(true);
    expect(record.candidates[4]).not.toHaveProperty('party');
    expect(record.candidates[4]!.votes).toBeNull();
    expect(record.candidates.map((candidate) => candidate.name)).toContain('Bill  Blockhead');
    expect(result).toMatchObject({
      found: true,
      constituencySource: { url: requests[0]!.href },
      source: { url: requests[1]!.href },
    });
    expect(result.notice).toContain('voteShare is a fraction of 1');
    expect(result.notice).toContain('Candidate memberId is null');
  });

  it('reads the latest result when electionId is omitted, and reports a known seat without that election', async () => {
    const latest = capture(`${BASE}/3308/ElectionResult/397`);
    latest.value.electionId = 422;
    latest.value.electionTitle = '2024 General Election';
    const requests = installConstituencies({
      [`${BASE}/3895/ElectionResult/Latest`]: { status: 200, body: latest },
    });
    const current = structured(await run({ mode: 'election_result', constituencyId: '3895' }));
    expect(current).toMatchObject({ found: true, electionResult: { electionId: '422' } });
    expect(paths(requests).at(-1)).toBe(`${BASE}/3895/ElectionResult/Latest`);
    const missing = structured(
      await run({ mode: 'election_result', constituencyId: '3895', electionId: '397' }),
    );
    expect(missing).toMatchObject({
      found: true,
      constituency: { constituencyId: '3895' },
      constituencySource: { url: `${ORIGIN}${BASE}/3895` },
    });
    expect(missing).not.toHaveProperty('electionResult');
    expect(missing).not.toHaveProperty('source');
    expect(missing.guidance).toBe(
      'This constituency has no result for electionId 397; list the elections recorded for it with mode=election_results.',
    );
  });

  it('delivers an oversized election result as a lossless outline with its identity and provenance', async () => {
    const route = `${BASE}/3308/ElectionResult/397` as const;
    const body = capture(route);
    const candidates = Array.from({ length: 150 }, (_, index) => ({
      ...body.value.candidates[index % 5]!,
      name: `Candidate ${index}`,
      rankOrder: index + 1,
    }));
    body.value.candidates = candidates;
    installConstituencies({ [route]: { status: 200, body } });
    const input = { mode: 'election_result', constituencyId: '3308', electionId: '397' } as const;
    const first = await run(input);
    const outline = structured(first);
    expect(outline).toMatchObject({
      delivery: 'outline',
      identity: { constituencyId: '3308', electionId: '397' },
      provenance: { url: `${ORIGIN}${route}` },
      applied: { mode: 'election_result' },
    });
    const reconstructed = (await retrieve(input, first)) as Record<string, unknown>;
    expect(reconstructed).toMatchObject({ mode: 'election_result', found: true });
    expect(reconstructed.electionResult).toEqual({ ...body.value, electionId: '397' });
  });

  it('fails a null representation list as an upstream contract mismatch naming this tool', async () => {
    const route = `${BASE}/3308/Representations`;
    installConstituencies({ [route]: { status: 200, body: { value: null, links: [] } } });
    const error = failure(
      await run({ mode: 'representations', constituencyId: '3308' }),
      'upstream_contract_mismatch',
      JsonRpcErrorCode.ServiceUnavailable,
    );
    expect(error.data.recovery?.hint).toContain('ukparl_get_constituency');
  });
});

describe('ukparl_get_constituency area search', () => {
  it('rejects unknown areas before I/O with InvalidParams and rejects area + query or non-search modes with invalid_mode_arguments', async () => {
    for (const area of ['Narnia', 'United Kingdom', 'UK']) {
      const requests = installConstituencies();
      const result = await run({ mode: 'search', area });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(requests).toEqual([]);
    }
    for (const input of [
      { mode: 'search', area: 'Scotland', query: 'Aberdeen' },
      { mode: 'detail', constituencyId: '3895', area: 'Scotland' },
      { mode: 'representations', constituencyId: '3895', area: 'Wales' },
      { mode: 'election_results', constituencyId: '3895', area: 'London' },
      { mode: 'election_result', constituencyId: '3895', area: 'England' },
    ] as const) {
      const requests = installConstituencies();
      const error = failure(
        await run(input),
        'invalid_mode_arguments',
        JsonRpcErrorCode.InvalidParams,
      );
      expect(error.data.recovery?.hint).toContain('ukparl_get_constituency');
      expect(requests).toEqual([]);
    }
  });

  it('normalizes case and whitespace for area, omits resultType and detail fields, and keeps country/region off non-area modes', async () => {
    const requests = installConstituencies();
    const yorks = structured(
      await run({ mode: 'search', area: '  yorkshire   and  the  humber ' }),
    );
    expect(paths(requests)).toEqual(['/api/Location/Browse/Region/Yorkshire%20and%20The%20Humber']);
    expect(yorks).toMatchObject({
      mode: 'search',
      page: { returned: 10, hasMore: true, total: 54 },
      source: {
        api: 'members',
        url: `${ORIGIN}/api/Location/Browse/Region/Yorkshire%20and%20The%20Humber`,
      },
      truncated: true,
      shown: 10,
      cap: 650,
    });
    expect(yorks).not.toHaveProperty('resultType');
    expect(yorks.notice).toContain('mode=detail');
    const first = (yorks.constituencies as Record<string, unknown>[])[0]!;
    expect(first).toEqual({
      constituencyId: '3889',
      name: 'Barnsley North',
      country: 'England',
      region: 'Yorkshire and The Humber',
    });
    for (const absent of ['startDate', 'endDate', 'currentRepresentation', 'links'])
      expect(first).not.toHaveProperty(absent);

    const bath = structured(await run({ query: 'Bath' }));
    const bathRow = (bath.constituencies as Record<string, unknown>[])[0]!;
    expect(bathRow).not.toHaveProperty('country');
    expect(bathRow).not.toHaveProperty('region');
  });

  it('pages Scotland locally, binds cursors to canonical area, handles empty and past-end bounds, and handles England across all 9 regions', async () => {
    const requests = installConstituencies();
    const p1 = structured(await run({ mode: 'search', area: 'scotland', limit: 20 }));
    expect(p1).toMatchObject({
      page: { returned: 20, hasMore: true, total: 57 },
      constituencies: expect.arrayContaining([
        { constituencyId: '4449', name: 'Aberdeen North', country: 'Scotland', region: null },
      ]),
    });
    const nextCursor = (p1.page as { nextCursor: string }).nextCursor;
    // Canonical area binding allows different casing of the same area.
    const p2 = structured(
      await run({ mode: 'search', area: 'SCOTLAND', limit: 20, cursor: nextCursor }),
    );
    expect(p2).toMatchObject({ page: { returned: 20, hasMore: true, total: 57 } });
    // Past-end cursor returns empty page with recovery guidance.
    const pastEnd = structured(
      await run({
        mode: 'search',
        area: 'Scotland',
        limit: 20,
        cursor: cursorAt('search', { area: 'Scotland' }, 100, 20),
      }),
    );
    expect(pastEnd).toMatchObject({
      constituencies: [],
      page: { returned: 0, hasMore: false, total: 57 },
    });
    expect(pastEnd.guidance).toBe(
      'The cursor is past the last of 57 rows; repeat without cursor to restart.',
    );
    expect(paths(requests)).toEqual(['/api/Location/Browse/Country/Scotland']);
    expect(p2.source).toEqual(p1.source);
    // Rejects cursor bound to another area or to query search before I/O.
    const countBefore = requests.length;
    failure(
      await run({ mode: 'search', area: 'Wales', cursor: nextCursor }),
      'invalid_cursor',
      JsonRpcErrorCode.InvalidParams,
    );
    failure(
      await run({ mode: 'search', query: 'Aberdeen', cursor: nextCursor }),
      'invalid_cursor',
      JsonRpcErrorCode.InvalidParams,
    );
    expect(requests).toHaveLength(countBefore);

    const eng = structured(await run({ mode: 'search', area: 'England', limit: 651 }));
    expect(eng).toMatchObject({
      page: { returned: 543, hasMore: false, total: 543 },
      source: { url: `${ORIGIN}/api/Location/Browse/Country/England` },
      applied: { limit: 650 },
      requestedLimit: 651,
      shown: 543,
      cap: 650,
    });
    expect(eng.notice).toContain('Requested limit 651 is capped at 650.');
    expect(eng.notice).toContain('all nine English regions, sorted by name.');
    expect(eng.notice).not.toContain('/Country/England');
    const engRows = eng.constituencies as { name: string; country: string; region: string }[];
    expect(engRows[0]).toMatchObject({ country: 'England', region: expect.any(String) });
    const engNames = engRows.map((r) => r.name);
    expect(engNames).toEqual(engNames.toSorted((a, b) => a.localeCompare(b, 'en')));

    const emptyWales = browseCapture('/api/Location/Browse/Country/Wales');
    emptyWales.value.childContexts = [];
    installConstituencies({
      '/api/Location/Browse/Country/Wales': { status: 200, body: emptyWales },
    });
    const empty = structured(await run({ mode: 'search', area: 'Wales' }));
    expect(empty).toMatchObject({
      constituencies: [],
      page: { returned: 0, hasMore: false, total: 0 },
    });
    expect(empty.guidance).toContain('Wales');
  });

  it('returns 650 area rows at the cap and continues with the exact next row', async () => {
    const route = '/api/Location/Browse/Country/Scotland';
    const browse = browseCapture(route);
    const row = browse.value.childContexts[0]!;
    browse.value.childContexts = Array.from({ length: 651 }, (_, index) => ({
      ...row,
      id: index + 1,
      name: `Seat ${index + 1}`,
    }));
    const requests = installConstituencies({ [route]: { status: 200, body: browse } });
    const first = structured(await run({ mode: 'search', area: 'Scotland', limit: 650 }));
    expect(first).toMatchObject({
      page: { returned: 650, hasMore: true, total: 651 },
      shown: 650,
      cap: 650,
    });
    const cursor = (first.page as { nextCursor: string }).nextCursor;
    const last = structured(await run({ mode: 'search', area: 'SCOTLAND', cursor }));
    expect(last).toMatchObject({
      page: { returned: 1, hasMore: false, total: 651 },
      constituencies: [{ constituencyId: '651', name: 'Seat 651' }],
      applied: { mode: 'search', area: 'Scotland' },
    });
    expect(paths(requests)).toEqual([route]);
  });

  it('normalizes typographic punctuation in search query and adds literal-matching guidance on query misses (#68)', async () => {
    const requests = installConstituencies({
      [`${BASE}/Search?searchText=Na+h-Eileanan+an+Iar&skip=0&take=10`]: {
        status: 200,
        body: { items: [], totalResults: 0, resultContext: '', skip: 0, take: 10, links: [] },
      },
      [`${BASE}/Search?searchText=O%27Brien&skip=0&take=10`]: {
        status: 200,
        body: { items: [], totalResults: 0, resultContext: '', skip: 0, take: 10, links: [] },
      },
    });

    const enDash = await run({ mode: 'search', query: 'Na h–Eileanan an Iar' });
    const enDashData = structured(enDash);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get('searchText')).toBe('Na h-Eileanan an Iar');
    expect(enDashData.applied).toMatchObject({ query: 'Na h-Eileanan an Iar' });
    expect(enDashData.guidance).toContain('Members API text matching is literal');
    expect(enDashData.guidance).toContain('Ynys Môn');
    expect(renderedPayload(text(enDash))).toMatchObject({
      applied: { query: 'Na h-Eileanan an Iar' },
    });

    const curly = await run({ mode: 'search', query: 'O’Brien' });
    structured(curly);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.searchParams.get('searchText')).toBe("O'Brien");
  });

  it('echoes query, area, constituencyId and electionId in applied on both surfaces and omits unsupplied fields (#71)', async () => {
    installConstituencies({
      [`${BASE}/1999999999`]: { status: 404, body: 'not found' },
      [`${BASE}/Search?skip=0&take=10`]: {
        status: 200,
        body: { items: [], totalResults: 0, resultContext: '', skip: 0, take: 10, links: [] },
      },
    });

    const searchRes = await run({ mode: 'search', query: '  Bath  ' });
    const searchData = structured(searchRes);
    expect(searchData.applied).toEqual({
      mode: 'search',
      source: 'members',
      query: 'Bath',
      limit: 10,
    });
    expect(renderedPayload(text(searchRes)).applied).toEqual(searchData.applied);

    const unfiltered = await run({ mode: 'search' });
    const unfilteredData = structured(unfiltered);
    expect(unfilteredData.applied).toEqual({ mode: 'search', source: 'members', limit: 10 });
    expect(unfilteredData.applied).not.toHaveProperty('query');
    expect(unfilteredData.applied).not.toHaveProperty('area');

    const areaRes = await run({ mode: 'search', area: 'wales', limit: 5 });
    const areaData = structured(areaRes);
    expect(areaData.applied).toEqual({
      mode: 'search',
      source: 'members',
      area: 'Wales',
      limit: 5,
    });
    expect(renderedPayload(text(areaRes)).applied).toEqual(areaData.applied);

    const detailFound = await run({ mode: 'detail', constituencyId: '003308' });
    const detailFoundData = structured(detailFound);
    expect(detailFoundData.applied).toEqual({
      mode: 'detail',
      source: 'members',
      constituencyId: '3308',
    });
    expect(renderedPayload(text(detailFound)).applied).toEqual(detailFoundData.applied);

    const detailMiss = await run({ mode: 'detail', constituencyId: '1999999999' });
    const detailMissData = structured(detailMiss);
    expect(detailMissData.applied).toEqual({
      mode: 'detail',
      source: 'members',
      constituencyId: '1999999999',
    });
    expect(renderedPayload(text(detailMiss)).applied).toEqual(detailMissData.applied);

    const electionExplicit = await run({
      mode: 'election_result',
      constituencyId: '3308',
      electionId: '0397',
    });
    const electionExplicitData = structured(electionExplicit);
    expect(electionExplicitData.applied).toEqual({
      mode: 'election_result',
      source: 'members',
      constituencyId: '3308',
      electionId: '397',
    });
    expect(renderedPayload(text(electionExplicit)).applied).toEqual(electionExplicitData.applied);

    const electionLatest = await run({ mode: 'election_result', constituencyId: '3308' });
    const electionLatestData = structured(electionLatest);
    expect(electionLatestData.applied).toEqual({
      mode: 'election_result',
      source: 'members',
      constituencyId: '3308',
    });
    expect(electionLatestData.applied).not.toHaveProperty('electionId');
  });

  it('includes data.reason limit_exceeds_cap and recovery hint under UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installConstituencies();
    for (const input of [
      { mode: 'search', query: 'Bath', limit: 21 },
      { mode: 'search', area: 'Wales', limit: 651 },
    ] as const) {
      const res = await run(input);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'limit_exceeds_cap',
            recovery: { hint: expect.stringContaining('ukparl_get_constituency') },
          },
        },
      });
      expect(text(res)).toContain('Recovery:');
    }
    expect(requests).toEqual([]);
  });
});
