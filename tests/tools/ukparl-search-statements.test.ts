/**
 * @fileoverview Written-statement contracts on both MCP consumption surfaces.
 * @module tests/tools/ukparl-search-statements.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlSearchStatements } from '@/mcp-server/tools/definitions/ukparl-search-statements.tool.js';
import { disposeMembers, initMembers } from '@/services/members/members-service.js';
import {
  advanceCollectionCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  disposeStatements,
  getStatements,
  initStatements,
} from '@/services/statements/statements-service.js';
import {
  answeringBodies,
  commonsStatement,
  installStatements,
  item,
  page,
  statement,
} from '../services/statements/statements-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

async function run(input: Record<string, unknown> = {}) {
  return runToolContract(ukparlSearchStatements, input);
}
function output(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).not.toBe(true);
  return ukparlSearchStatements.output.parse(result.structuredContent);
}
function expectFailure(
  result: Awaited<ReturnType<typeof runToolContract>>,
  reason: string,
  ...terms: string[]
) {
  expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
  for (const term of ['ukparl_search_statements', ...terms]) expect(text(result)).toContain(term);
}
/** Rows sliced by the request's own skip/take, as the source pages them. */
function paged(rows: unknown[]) {
  return (url: URL) => {
    const skip = Number(url.searchParams.get('skip'));
    return page(rows.slice(skip, skip + Number(url.searchParams.get('take'))), rows.length);
  };
}
/** This tool's own contract entry for a reason it can receive. */
function declared(reason: string) {
  const entry = ukparlSearchStatements.errors?.find((candidate) => candidate.reason === reason);
  if (!entry) throw new Error(`ukparl_search_statements declares no ${reason}.`);
  return entry;
}
/** Real services over the production exchange (`fetchWithTimeout`); only global `fetch` is stubbed. */
function installProduction(answer: () => Response | Promise<Response>) {
  let requests = 0;
  vi.stubGlobal('fetch', async () => {
    requests++;
    return answer();
  });
  initParliamentHttp();
  initMembers(getParliamentHttp());
  initStatements(getParliamentHttp());
  return () => requests;
}
afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
  disposeStatements();
  disposeMembers();
  disposeParliamentHttp();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ukparl_search_statements', () => {
  it('maps every search input to the tabled upstream query and echoes the normalized selection', async () => {
    const { requests } = installStatements((url) =>
      url.hostname.startsWith('members-') ? answeringBodies() : page([statement()], 1),
    );
    const result = await run({
      query: ' tariff ',
      uin: ' hlws419 ',
      memberId: '04959',
      answeringBodyIds: ['035', '13', '35'],
      house: 'House of Lords',
      madeFrom: '2026-10-01',
      madeTo: '2026-10-31',
      limit: 5,
    });
    const value = output(result);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/AnsweringBodies',
      '/api/writtenstatements/statements',
    ]);
    expect([...requests[1]!.searchParams]).toEqual([
      ['searchTerm', 'tariff'],
      ['uIN', 'HLWS419'],
      ['members', '4959'],
      ['answeringBodies', '13'],
      ['answeringBodies', '35'],
      ['house', 'Lords'],
      ['madeWhenFrom', '2026-10-01'],
      ['madeWhenTo', '2026-10-31'],
      ['sessionStatus', 'Any'],
      ['expandMember', 'true'],
      ['skip', '0'],
      ['take', '5'],
    ]);
    const filters = {
      query: 'tariff',
      uin: 'HLWS419',
      memberId: '4959',
      answeringBodyIds: ['13', '35'],
      house: 'lords',
      madeFrom: '2026-10-01',
      madeTo: '2026-10-31',
    };
    expect(value.filters).toEqual(filters);
    expect(result.structuredContent).toMatchObject({
      applied: {
        mode: 'search',
        source: 'questions',
        limit: 5,
        sessionStatus: 'Any',
        expandMember: true,
        dateSemantics: 'inclusive calendar dates; no implicit date window',
      },
    });
    const rendered = renderedPayload(text(result));
    expect(rendered.filters).toEqual(filters);
    expect(rendered.applied).toMatchObject({ sessionStatus: 'Any', expandMember: true });
  });

  it('returns flat summary records with CorrectedAnswer IDs labelled as question IDs on both surfaces', async () => {
    installStatements(() =>
      page([statement(1952546, 'Plain preview that ends...'), commonsStatement()], 2),
    );
    const result = await run();
    const value = output(result);
    expect(value.items).toEqual([
      {
        statementId: '1952546',
        uin: 'HLWS419',
        house: 'Lords',
        dateMade: '2026-10-23T00:00:00',
        title: 'Synthetic Taskforce: Government Response',
        text: 'Plain preview that ends...',
        detailLevel: 'summary',
        memberId: '4959',
        memberName: 'Synthetic Minister',
        memberRole: 'Parliamentary Under-Secretary of State (Synthetic)',
        answeringBodyId: '220',
        answeringBodyName: 'Department for Synthetic Affairs ',
        attachments: [
          {
            url: 'https://example.org/terms of reference.pdf',
            title: 'Terms of Reference',
            fileType: 'pdf',
            fileSizeBytes: 114424,
          },
        ],
        linkedStatements: [
          { linkType: 'JointStatement', statementId: '1952855', linkDate: '2026-10-26T00:00:00' },
          { linkType: 'CorrectedAnswer', questionId: '1912154', linkDate: '2026-06-03T00:00:00' },
        ],
      },
      expect.objectContaining({
        statementId: '1952855',
        uin: 'HCWS416',
        house: 'Commons',
        noticeNumber: 3,
        linkedStatements: null,
        attachments: [],
        detailLevel: 'summary',
      }),
    ]);
    for (const row of value.items!)
      for (const key of [
        'id',
        'member',
        'source',
        'links',
        'hasAttachments',
        'hasLinkedStatements',
      ])
        expect(row).not.toHaveProperty(key);
    expect(value.source).toMatchObject({ api: 'questions' });
    expect(renderedPayload(text(result)).items).toEqual(
      (result.structuredContent as { items: unknown }).items,
    );
    for (const term of ['plain-text preview', 'mode=detail with statementId', 'questionId'])
      expect(text(result)).toContain(term);
  });

  it('returns the complete detail record on both surfaces without injecting a search limit', async () => {
    const html = '<p>Complete statement HTML 文🏛️ "quoted" &amp; detail.</p>'.repeat(40);
    const { requests } = installStatements(() => item(statement(1952546, html)));
    expect(
      ukparlSearchStatements.input.parse({ mode: 'detail', statementId: '1' }).limit,
    ).toBeUndefined();
    const result = await run({ mode: 'detail', statementId: '001952546' });
    const value = output(result);
    expect(value).toMatchObject({
      delivery: 'full',
      found: true,
      statementId: '1952546',
      record: { statementId: '1952546', text: html, detailLevel: 'complete' },
      source: { api: 'questions' },
    });
    expect(value.record).not.toHaveProperty('member');
    expect(renderedPayload(text(result)).record).toEqual(
      (result.structuredContent as { record: unknown }).record,
    );
    expect(text(result)).toContain('Complete source statement HTML');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.pathname).toBe('/api/writtenstatements/statements/1952546');
  });

  it('returns a missing statementId as found=false with guidance to search first', async () => {
    const { requests } = installStatements(
      () => new Response('The resource 999999999 was not found', { status: 404 }),
    );
    const result = await run({ mode: 'detail', statementId: '999999999' });
    const value = output(result);
    expect(value).toMatchObject({ found: false, statementId: '999999999' });
    expect(value).not.toHaveProperty('record');
    expect(value.guidance).toContain('Repeat ukparl_search_statements in search mode');
    expect(text(result)).toContain('a UIN alone is not a statementId');
    expect(requests).toHaveLength(1);
  });

  it.each([{ madeFrom: '2026-10-31', madeTo: '2026-10-01' }, { madeFrom: '2026-02-30' }])(
    'rejects invalid or reversed dates %j as invalid_date_range before I/O',
    async (input) => {
      const { requests } = installStatements(() => page([]));
      const result = await run(input);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expectFailure(result, 'invalid_date_range', 'topic=coverage', 'ordered calendar dates');
      expect(requests).toEqual([]);
    },
  );

  it('rejects unknown answering-body IDs in input order before the statements request', async () => {
    const { requests } = installStatements((url) =>
      url.hostname.startsWith('members-') ? answeringBodies(35) : page([]),
    );
    const single = await run({ answeringBodyIds: ['13', '999'] });
    expectFailure(
      single,
      'unknown_reference_id',
      'answeringBodyIds 999 is not an answering-body ID',
      'topic=answering_bodies',
    );
    const multi = await run({ answeringBodyIds: ['14', '99999', '88888', '099999'] });
    expect(multi.structuredContent).toMatchObject({
      error: {
        message:
          'answeringBodyIds 99999, 88888 are not answering-body IDs; call ukparl_lookup_reference with topic=answering_bodies.',
        data: { reason: 'unknown_reference_id' },
      },
    });
    expectFailure(
      multi,
      'unknown_reference_id',
      'answeringBodyIds 99999, 88888 are not answering-body IDs',
      'topic=answering_bodies',
    );
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/AnsweringBodies',
      '/api/Reference/AnsweringBodies',
    ]);
  });

  it('documents OR query semantics and appends an OR notice only for multi-term non-single-phrase searches', async () => {
    expect(ukparlSearchStatements.description).toMatch(/OR.*double quotes/s);
    expect(ukparlSearchStatements.input.shape.query.description).toMatch(/OR.*AND.*double-quoted/s);
    const { requests } = installStatements((url) =>
      url.pathname.includes('/writtenstatements/statements/') ? item() : page([statement()]),
    );
    for (const query of [
      'renters rights',
      '"renters rights" housing',
      'housing "renters rights"',
      '"renters" "rights"',
      '"renters rights',
      "'renters rights'",
      'renters AND rights',
    ]) {
      const result = await run({ query });
      expect(result.isError).not.toBe(true);
      expect(requests.at(-1)!.searchParams.get('searchTerm')).toBe(query);
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringMatching(/any term \(OR\).*double quotes/i),
      });
      expect(renderedPayload(text(result))).toEqual(result.structuredContent);
    }
    for (const input of [
      { query: 'renters' },
      { query: 'renters-rights' },
      { query: '"renters rights"' },
      { query: '  "renters rights"  ' },
      {},
      { mode: 'detail', statementId: '1952546' },
    ]) {
      const result = await run(input);
      expect(result.isError).not.toBe(true);
      if ('query' in input && input.query)
        expect(requests.at(-1)!.searchParams.get('searchTerm')).toBe(input.query.trim());
      expect(text(result)).not.toMatch(/any term \(OR\)/i);
    }
  });

  it.each([
    [
      { mode: 'detail' },
      'mode=detail requires statementId; use an ID returned by mode=search, not a UIN.',
    ],
    [
      { statementId: '1952546' },
      'mode=search does not accept statementId; omit it or use mode=detail.',
    ],
    [
      {
        mode: 'detail',
        statementId: '1952546',
        uin: 'HLWS419',
        madeFrom: '2026-10-01',
        answeringBodyIds: ['13'],
        cursor: 'x',
        limit: 1,
      },
      'mode=detail does not accept uin, answeringBodyIds, madeFrom, cursor, limit; remove these fields or use mode=search.',
    ],
    [
      { mode: 'detail', query: 'x' },
      'mode=detail requires statementId; use an ID returned by mode=search, not a UIN. mode=detail does not accept query; remove these fields or use mode=search.',
    ],
  ])('names mode conflicts on both surfaces before I/O: %j', async (input, message) => {
    const { requests } = installStatements(() => item());
    const result = await run(input);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message },
    });
    expectFailure(result, 'invalid_mode_arguments', message, 'topic=identifiers');
    expect(requests).toEqual([]);
  });

  it.each([
    { answeringBodyIds: Array.from({ length: 52 }, (_, index) => String(index + 1)) },
    { memberId: '2147483648' },
    { statementId: 'HLWS419', mode: 'detail' },
    { madeTo: '23/10/2026' },
  ])('rejects malformed input %j in validation before I/O', async (input) => {
    const { requests } = installStatements(() => page([]));
    const result = await run(input);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toEqual([]);
  });

  it('accepts up to 51 answeringBodyIds, rejects a 52nd naming answeringBodyIds, and preserves unknown_reference_id diagnostics', async () => {
    expect(ukparlSearchStatements.input.shape.answeringBodyIds.description).toContain('Up to 51');
    const all51 = Array.from({ length: 51 }, (_, index) => String(index + 1));
    const { requests } = installStatements((url) =>
      url.hostname.startsWith('members-') ? answeringBodies(51) : page([statement()], 1),
    );
    const ok51 = await run({ answeringBodyIds: all51, limit: 1 });
    expect(output(ok51).items).toHaveLength(1);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/AnsweringBodies',
      '/api/writtenstatements/statements',
    ]);
    expect(requests[1]!.searchParams.getAll('answeringBodies')).toEqual(all51);

    const before52 = requests.length;
    const bad52 = await run({ answeringBodyIds: [...all51, '52'] });
    expect(bad52.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(text(bad52)).toContain('answeringBodyIds');
    expect(requests).toHaveLength(before52);

    const unknownIn51 = await run({ answeringBodyIds: [...all51.slice(0, 50), '99999'] });
    expectFailure(
      unknownIn51,
      'unknown_reference_id',
      'answeringBodyIds 99999 is not an answering-body ID',
      'topic=answering_bodies',
    );
  });

  it('defaults to ten records and clamps an over-cap limit to 1250 with a notice', async () => {
    expect(ukparlSearchStatements.input.shape.limit.description).toMatch(/default 10, cap 1250/);
    const { requests } = installStatements(() => page([]));
    const defaulted = await run();
    expect(output(defaulted)).toMatchObject({ items: [] });
    expect(requests.at(-1)!.searchParams.get('take')).toBe('10');
    expect(defaulted.structuredContent).toMatchObject({ applied: { limit: 10 }, cap: 1250 });
    expect(defaulted.structuredContent).not.toHaveProperty('requestedLimit');
    for (const limit of [1251, Number.MAX_SAFE_INTEGER]) {
      const capped = await run({ limit });
      expect(capped.structuredContent).toMatchObject({
        applied: { limit: 1250 },
        requestedLimit: limit,
        cap: 1250,
      });
      expect(requests.at(-1)!.searchParams.get('take')).toBe('1250');
      expect(text(capped)).toContain(`Requested limit ${limit} is capped at 1250.`);
    }
  });

  it('returns a full 1250-record page whole at the cap and rejects limit=1251 when UKPARL_CLAMP_LIMITS=false', async () => {
    const rows = Array.from({ length: 1260 }, (_, index) => ({
      ...commonsStatement(1950000 + index),
      text: 'Short preview',
    }));
    const { requests } = installStatements(paged(rows));
    const result = await run({ limit: 1250 });
    const value = output(result);
    expect(value.delivery).toBe('full');
    expect(value.items).toHaveLength(1250);
    expect(value.page).toMatchObject({ returned: 1250, total: 1260, hasMore: true });
    expect(result.structuredContent).toMatchObject({
      shown: 1250,
      truncated: true,
      total: 1260,
      cap: 1250,
    });
    expect(renderedPayload(text(result)).items).toHaveLength(1250);

    // Resuming the collection cursor under a smaller limit returns the remaining 10 records.
    const rest = output(await run({ limit: 20, cursor: value.page!.nextCursor }));
    expect(rest.items).toHaveLength(10);
    expect(rest.page).toEqual({ returned: 10, total: 1260, hasMore: false });

    const ctx = createMockContext({ errors: ukparlSearchStatements.errors });
    const infoSpy = vi.spyOn(ctx.log, 'info');
    await ukparlSearchStatements.handler(ukparlSearchStatements.input.parse({ limit: 1251 }), ctx);
    expect(infoSpy).toHaveBeenCalledWith('Clamped limit to per-call cap.', {
      tool: 'ukparl_search_statements',
      requestedLimit: 1251,
      cap: 1250,
    });

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const beforeStrict = requests.length;
    const rejected = await run({ limit: 1251 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(text(rejected)).toContain('1250');
    expect(requests).toHaveLength(beforeStrict);

    // Fresh import under UKPARL_CLAMP_LIMITS=false advertises maximum: 1250 and keeps limit optional for detail.
    vi.resetModules();
    const { ukparlSearchStatements: strictTool } = await import(
      '@/mcp-server/tools/definitions/ukparl-search-statements.tool.js'
    );
    const strictSchema = z.toJSONSchema(strictTool.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(strictSchema.properties?.limit).toMatchObject({ maximum: 1250 });
    expect(strictTool.input.parse({ mode: 'detail', statementId: '1' }).limit).toBeUndefined();
  });

  it('walks first, second and last pages by whole records, then succeeds empty past the end', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => commonsStatement(1950000 + index));
    const { requests } = installStatements(paged(rows));
    const selection = { uin: 'hcws416', limit: 10 };
    const ids: string[] = [];
    const skips: string[] = [];
    let cursor: string | undefined;
    do {
      const value = output(await run({ ...selection, ...(cursor ? { cursor } : {}) }));
      skips.push(requests.at(-1)!.searchParams.get('skip')!);
      ids.push(...value.items!.map((row) => row.statementId));
      cursor = value.page!.nextCursor;
      if (!cursor) expect(value.page).toEqual({ returned: 5, total: 25, hasMore: false });
    } while (cursor);
    expect(skips).toEqual(['0', '10', '20']);
    expect(ids).toEqual(rows.map((row) => String(row.id)));
    const past = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'statements',
        selector: 'search',
        filters: { uin: 'HCWS416' },
        nativePageSize: 10,
      }),
      99,
    );
    const end = await run({ uin: 'HCWS416', limit: 10, cursor: past });
    expect(output(end)).toMatchObject({
      items: [],
      page: { returned: 0, total: 25, hasMore: false },
    });
    expect(requests.at(-1)!.searchParams.get('skip')).toBe('99');
    expect(text(end)).toContain('No statements matched');
  });

  it('binds collection cursors to the statement selection and rejects foreign cursors before I/O', async () => {
    const { requests } = installStatements(() => page([statement()], 2));
    const first = output(await run({ query: 'tariff', limit: 1 }));
    const cursor = first.page!.nextCursor!;
    const questions = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'questions',
        selector: 'search',
        filters: { query: 'tariff' },
        nativePageSize: 1,
      }),
      1,
    );
    for (const input of [
      { cursor: 'bad!' },
      { query: 'badger', limit: 1, cursor },
      { query: 'tariff', house: 'commons', limit: 1, cursor },
      { query: 'tariff', limit: 1, cursor: questions },
    ]) {
      // The shared cursor reader throws without a hint; this tool's declared recovery fills it.
      const hint =
        'Repeat ukparl_search_statements with the same filters and no cursor or contentCursor to start a new page sequence.';
      const result = await run(input);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_cursor', recovery: { hint } },
        },
      });
      expect(text(result)).toContain(hint);
    }
    expect(requests).toHaveLength(1);
  });

  it('keeps an empty search successful with broadening guidance', async () => {
    installStatements(() => page([]));
    const result = await run({ query: 'zxqvbnmplk', madeFrom: '2026-10-01' });
    expect(output(result)).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      guidance: expect.stringContaining('wider date range'),
    });
    expect(text(result)).toContain('No statements matched; broaden the search');
    expect(text(result)).toContain('topic=answering_bodies');
  });

  it('normalizes blank form fields to omitted values', async () => {
    const { requests } = installStatements(() => page([]));
    const result = await run({
      query: '',
      uin: ' ',
      statementId: '',
      memberId: '',
      house: '',
      madeFrom: '',
      madeTo: '',
      cursor: '',
      contentCursor: '',
    });
    expect(output(result).filters).toEqual({});
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
      sessionStatus: 'Any',
      expandMember: 'true',
      skip: '0',
      take: '10',
    });
  });

  it('reconstructs an oversized statement through its content cursors', async () => {
    const html = '<p>文🏛️ "quote" \\ slash\n\t &amp; ``` </p>'.repeat(700);
    installStatements(() => item(statement(1952546, html)));
    const input = { mode: 'detail', statementId: '1952546' };
    const root = output(await run(input));
    expect(root.delivery).toBe('outline');
    expect(root.identity).toEqual({ statementId: '1952546' });
    async function retrieve(contentCursor: string): Promise<unknown> {
      let next: string | undefined = contentCursor;
      const fragments: string[] = [];
      const children: [string, unknown][] = [];
      let kind = '';
      do {
        const result = await run({ ...input, contentCursor: next });
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24000);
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
      found: true,
      record: { statementId: '1952546', text: html, detailLevel: 'complete' },
    });
  });

  it('rejects a changed source revision during content retrieval', async () => {
    let html = 'Synthetic 文'.repeat(4000);
    installStatements(() => item(statement(1952546, html)));
    const first = output(await run({ mode: 'detail', statementId: '1952546' }));
    const contentCursor = first.contentPage!.entries![0]!.contentCursor;
    html = 'Changed statement';
    const changed = await run({ mode: 'detail', statementId: '1952546', contentCursor });
    const hint =
      'Repeat ukparl_search_statements with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.';
    expect(changed.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Conflict,
        data: { reason: 'source_changed', recovery: { hint } },
      },
    });
    expect(text(changed)).toContain(hint);
  });

  it.each([
    [400, 'http_invalid_params', JsonRpcErrorCode.InvalidParams],
    [401, 'http_unauthorized', JsonRpcErrorCode.Unauthorized],
    [403, 'http_forbidden', JsonRpcErrorCode.Forbidden],
    [409, 'http_conflict', JsonRpcErrorCode.Conflict],
    [429, 'http_rate_limited', JsonRpcErrorCode.RateLimited],
    [302, 'http_invalid_request', JsonRpcErrorCode.InvalidRequest],
    [500, 'http_server_error', JsonRpcErrorCode.ServiceUnavailable],
  ] as const)(
    'maps HTTP %s to %s with same-tool recovery on both surfaces',
    async (status, reason, code) => {
      vi.useFakeTimers();
      installStatements(() => new Response(null, { status, headers: { 'Retry-After': '0' } }));
      const pending = run();
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint: expect.any(String) } } },
      });
      expectFailure(result, reason);
    },
  );

  it.each([
    {
      answer: 'HTTP 404 from the statements list route',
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
      answer: 'HTTP 425',
      respond: () => new Response(null, { status: 425 }),
      code: JsonRpcErrorCode.Timeout,
      reason: 'http_timeout',
      retryable: true,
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
      answer: 'an HTTP 200 HTML page',
      respond: () =>
        new Response('<!doctype html><html><body>Bot check</body></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_html',
      retryable: true,
      attempts: 3,
    },
    {
      answer: 'an HTTP 200 body that is not JSON',
      respond: () =>
        new Response('Service temporarily paused', { headers: { 'Content-Type': 'text/plain' } }),
      code: JsonRpcErrorCode.SerializationError,
      reason: 'upstream_not_json',
      retryable: undefined,
      attempts: 1,
    },
    {
      answer: 'an HTTP 200 empty body',
      respond: () => new Response('', { headers: { 'Content-Type': 'application/json' } }),
      code: JsonRpcErrorCode.SerializationError,
      reason: 'upstream_not_json',
      retryable: undefined,
      attempts: 1,
    },
    {
      answer: 'HTTP 200 JSON failing the route schema',
      respond: () => Response.json({ totalResults: 'many', results: [] }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'upstream_contract_mismatch',
      retryable: false,
      attempts: 1,
    },
    {
      answer: 'a network failure',
      respond: () =>
        Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('other side closed'), { code: 'ECONNRESET' }),
          }),
        ),
      code: JsonRpcErrorCode.ServiceUnavailable,
      reason: 'network_error',
      retryable: true,
      attempts: 3,
    },
  ])(
    'renders $answer through the production exchange as $reason with the declared recovery',
    async ({ respond, code, reason, retryable, attempts }) => {
      vi.useFakeTimers();
      const requests = installProduction(respond);
      const pending = run({ query: 'tariff' });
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
      const terms = retryable === undefined ? '' : retryable ? ' · retryable' : ' · not retryable';
      expect(text(result).endsWith(`(reason ${reason}${terms})`)).toBe(true);
      expect(requests()).toBe(attempts);
    },
  );

  it('reports a stalled source as call_deadline_exceeded with a narrowing hint', async () => {
    vi.useFakeTimers();
    installStatements(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    const pending = run({ query: 'government' });
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout },
    });
    expectFailure(result, 'call_deadline_exceeded', 'madeFrom/madeTo');
  });

  it('reports a stalled detail lookup as call_deadline_exceeded, never as found=false', async () => {
    vi.useFakeTimers();
    installStatements(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
    const pending = run({ mode: 'detail', statementId: '1952546' });
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout },
    });
    expect(result.structuredContent).not.toHaveProperty('found');
    expect(text(result)).not.toContain('No statement matched');
    expectFailure(result, 'call_deadline_exceeded');
  });

  it('reports queue_full at the saturated network boundary with same-tool recovery', async () => {
    let started = 0;
    let notifyStarted: (() => void) | undefined;
    const twoStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    installStatements(
      (_url, signal) =>
        new Promise<Response>((_resolve, reject) => {
          started++;
          if (started === 2) notifyStarted!();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const controllers = Array.from({ length: 34 }, () => new AbortController());
    const calls = controllers.map((controller) =>
      getParliamentHttp().beginCall(createMockContext({ signal: controller.signal })),
    );
    const pending = calls.map((call) =>
      getStatements()
        .search(call, {}, 0, 10)
        .catch((error: unknown) => error),
    );
    await twoStarted;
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

  it.each([
    [
      'malformed JSON',
      () => new Response('{', { headers: { 'Content-Type': 'application/json' } }),
      JsonRpcErrorCode.SerializationError,
      'upstream_not_json',
      undefined,
    ],
    [
      'missing results wrapper',
      () => Response.json({ totalResults: 0 }),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_contract_mismatch',
      false,
    ],
    [
      'page larger than requested',
      () => page(Array.from({ length: 11 }, (_, index) => statement(1950000 + index))),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_contract_mismatch',
      false,
    ],
    [
      'empty page inside the reported total',
      () => page([], 5),
      JsonRpcErrorCode.ServiceUnavailable,
      'upstream_contract_mismatch',
      false,
    ],
  ] as const)(
    'keeps %s explicit instead of reporting no match',
    async (_name, response, code, reason, retryable) => {
      installStatements(response);
      const result = await run();
      const hint = declared(reason).recovery;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint } } },
      });
      const { data } = (result.structuredContent as { error: { data: object } }).error;
      if (retryable === undefined) expect(data).not.toHaveProperty('retryable');
      else expect(data).toMatchObject({ retryable });
      expect(text(result)).toContain(`Recovery: ${hint}`);
      expect(text(result)).not.toContain('No statements matched');
    },
  );

  it('declares every shared failure with a recovery naming this tool and no per-attempt timeout', () => {
    const errors = ukparlSearchStatements.errors ?? [];
    expect(errors.map((entry) => entry.reason).sort()).toEqual([
      'call_deadline_exceeded',
      'http_conflict',
      'http_forbidden',
      'http_invalid_params',
      'http_invalid_request',
      'http_rate_limited',
      'http_route_missing',
      'http_server_error',
      'http_timeout',
      'http_unauthorized',
      'invalid_cursor',
      'invalid_date_range',
      'invalid_mode_arguments',
      'limit_exceeds_cap',
      'network_error',
      'queue_full',
      'source_changed',
      'unknown_reference_id',
      'upstream_contract_mismatch',
      'upstream_html',
      'upstream_not_json',
    ]);
    for (const entry of errors) expect(entry.recovery).toContain('ukparl_search_statements');
    expect(errors.find((entry) => entry.reason === 'call_deadline_exceeded')).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
    });
    expect(errors.find((entry) => entry.reason === 'http_server_error')).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
    });
  });
});
