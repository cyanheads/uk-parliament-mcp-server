/**
 * @fileoverview Spoken Hansard contracts, limit-sized paging and lossless content retrieval.
 * @module tests/tools/ukparl-search-hansard.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlSearchHansard } from '@/mcp-server/tools/definitions/ukparl-search-hansard.tool.js';
import { HansardItemSchema } from '@/services/hansard/hansard-schemas.js';
import { initHansardService } from '@/services/hansard/hansard-service.js';
import {
  advanceCollectionCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { contribution, installHansard, spoken } from '../services/hansard/hansard-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;
type Output = ReturnType<typeof ukparlSearchHansard.output.parse>;
function output(result: Result): Output {
  expect(result.isError).not.toBe(true);
  const value = ukparlSearchHansard.output.parse(result.structuredContent);
  // Full pages are sized by limit; outline and fragment replies keep fitting the content budget.
  if (value.delivery !== 'full')
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
  expect(renderedPayload(text(result))).toEqual(result.structuredContent);
  return value;
}
/** Serve a consistent synthetic collection by the requested skip/take window. */
function windowed(rows: unknown[]) {
  return (url: URL) => {
    const skip = Number(url.searchParams.get('queryParameters.skip'));
    const take = Number(url.searchParams.get('queryParameters.take'));
    return spoken(rows.slice(skip, skip + take), rows.length);
  };
}
/** `hint`, when given, is the tool's own declared recovery, which no throw-site hint may replace. */
function error(result: Result, reason: string, hint?: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: hint ?? expect.any(String) } } },
  });
  const structured = result.structuredContent as {
    error: { data: { recovery: { hint: string } } };
  };
  expect(text(result)).toContain(reason);
  expect(text(result)).toContain(structured.error.data.recovery.hint);
}

/** Public continuation consumer, independent of production delivery helpers. */
async function reconstruct(input: Record<string, unknown>, first?: Output): Promise<unknown> {
  let value = first ?? output(await runToolContract(ukparlSearchHansard, input));
  if (value.delivery === 'full') return value;
  let page = value.contentPage!;
  if (page.fragment !== undefined) {
    let encoded = page.fragment;
    while (page.hasMore) {
      value = output(
        await runToolContract(ukparlSearchHansard, { ...input, contentCursor: page.nextCursor }),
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
      await runToolContract(ukparlSearchHansard, { ...input, contentCursor: page.nextCursor }),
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
describe('ukparl_search_hansard', () => {
  it.each(['startDate', 'endDate'])('advertises the YYYY-MM-DD pattern for %s', (field) => {
    const schema = z.toJSONSchema(ukparlSearchHansard.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(schema.properties?.[field]).toMatchObject({
      type: 'string',
      pattern: '^\\d{4}-\\d{2}-\\d{2}$',
    });
  });

  it.each(['startDate', 'endDate'])(
    'rejects syntactically invalid %s in input validation before I/O',
    async (field) => {
      const requests = installHansard(() => spoken([]));
      const result = await runToolContract(ukparlSearchHansard, { [field]: '2026-1-01' });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { issues: expect.any(Array) } },
      });
      expect(text(result)).toContain(field);
      expect(requests).toEqual([]);
    },
  );
  it.each([-1, -2, -2147483648, '-1', '-27', 0, '0'])(
    'preserves source speaker sentinel %j without exposing a Members join on either surface',
    async (MemberId) => {
      installHansard(() => spoken([{ ...contribution(), MemberId }], 2));
      const result = await runToolContract(ukparlSearchHansard, {
        startDate: '1803-11-22',
        endDate: '1803-11-22',
        limit: 1,
      });
      const value = output(result);
      expect(value.items![0]).toMatchObject({
        memberId: null,
        sourceMemberId: String(MemberId),
        memberName: 'Synthetic speaker',
        attributedTo: '  Attribution  ',
        text: ' <p>Complete 1 &amp; source\n"文🏛️"</p> ',
        preview: 'Preview only…',
      });
      expect(value.page).toMatchObject({
        returned: 1,
        total: 2,
        hasMore: true,
        nextCursor: expect.any(String),
      });
      expect(text(result)).toContain('sourceMemberId');
    },
  );

  it.each([42, '42', null, undefined])(
    'keeps nonsentinel speaker identity %j distinct without duplicate metadata',
    async (MemberId) => {
      installHansard(() => spoken([{ ...contribution(), MemberId }]));
      const value = output(await runToolContract(ukparlSearchHansard, {}));
      expect(value.items![0]!.memberId).toBe(MemberId == null ? MemberId : '42');
      expect(value.items![0]).not.toHaveProperty('sourceMemberId');
    },
  );

  it.each([
    { ItemId: -1 },
    { DebateSectionId: -1 },
    { ItemId: '-1' },
    { DebateSectionId: '-1' },
    { MemberId: -1.5 },
    { MemberId: Number.MIN_SAFE_INTEGER - 1 },
  ])(
    'rejects malformed source identifiers %j without widening other namespaces',
    async (changes) => {
      installHansard(() => spoken([{ ...contribution(), ...changes }]));
      const result = await runToolContract(ukparlSearchHansard, {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_contract_mismatch', retryable: false },
        },
      });
      expect(text(result)).toContain('Parliament JSON did not match');
    },
  );

  it.each([
    { memberId: '-1' },
    { memberId: '0' },
    { debateSectionId: '-1' },
    { debateSectionId: '0' },
  ])('rejects nonpositive input joins %j before network I/O', async (input) => {
    const requests = installHansard(() => spoken([]));
    const result = await runToolContract(ukparlSearchHansard, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toEqual([]);
  });
  it.each(['House of Commons', ' LORDS '])(
    'uses the exact Spoken route and query allowlist for %s',
    async (house) => {
      const requests = installHansard(() => spoken([contribution()]));
      const result = output(
        await runToolContract(ukparlSearchHansard, {
          query: ' Synthetic ',
          memberId: '0042',
          house,
          startDate: '2005-01-01',
          endDate: '2005-01-31',
          debateSectionId: '00123',
          limit: 2,
        }),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]!.origin).toBe('https://hansard-api.parliament.uk');
      expect(requests[0]!.pathname).toBe('/search/contributions/Spoken.json');
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        'queryParameters.searchTerm': 'Synthetic',
        'queryParameters.memberId': '42',
        'queryParameters.house': house === 'House of Commons' ? 'Commons' : 'Lords',
        'queryParameters.startDate': '2005-01-01',
        'queryParameters.endDate': '2005-01-31',
        'queryParameters.debateSectionId': '123',
        'queryParameters.skip': '0',
        'queryParameters.take': '2',
        'queryParameters.outputType': 'List',
      });
      expect(result.items![0]!.text).toBe(contribution().ContributionTextFull);
      expect(result.items![0]!.attributedTo).toBe('  Attribution  ');
      const id = result.items![0]!.debateSectionId;
      output(await runToolContract(ukparlSearchHansard, { debateSectionId: id }));
      expect(requests[1]!.searchParams.get('queryParameters.debateSectionId')).toBe('123');
    },
  );

  it.each(['SittingDateAsc', 'SittingDateDesc'] as const)(
    'sends sortOrder %s as queryParameters.orderBy beside every filter and echoes it on both surfaces',
    async (sortOrder) => {
      const requests = installHansard(() => spoken([contribution()]));
      const result = await runToolContract(ukparlSearchHansard, {
        query: 'Synthetic',
        memberId: '42',
        house: 'commons',
        startDate: '2005-01-01',
        endDate: '2005-01-31',
        debateSectionId: '123',
        sortOrder,
      });
      output(result);
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        'queryParameters.searchTerm': 'Synthetic',
        'queryParameters.memberId': '42',
        'queryParameters.house': 'Commons',
        'queryParameters.startDate': '2005-01-01',
        'queryParameters.endDate': '2005-01-31',
        'queryParameters.debateSectionId': '123',
        'queryParameters.orderBy': sortOrder,
        'queryParameters.skip': '0',
        'queryParameters.take': '5',
        'queryParameters.outputType': 'List',
      });
      expect(result.structuredContent).toMatchObject({ applied: { sortOrder } });
      expect(renderedPayload(text(result))).toMatchObject({ applied: { sortOrder } });
    },
  );

  it('sends no orderBy and echoes no sortOrder when sortOrder is omitted or blank', async () => {
    const requests = installHansard(() => spoken([contribution()]));
    for (const input of [{}, { sortOrder: '' }]) {
      const result = await runToolContract(ukparlSearchHansard, input);
      output(result);
      expect(requests.at(-1)!.searchParams.has('queryParameters.orderBy')).toBe(false);
      const wire = JSON.parse(JSON.stringify(result.structuredContent)) as { applied: object };
      expect(wire.applied).not.toHaveProperty('sortOrder');
      expect(renderedPayload(text(result)).applied).not.toHaveProperty('sortOrder');
    }
  });

  it.each(['Relevance', 'sittingdateasc', 'SittingDate'])(
    'rejects unknown sortOrder %s before I/O',
    async (sortOrder) => {
      const requests = installHansard(() => spoken([]));
      const result = await runToolContract(ukparlSearchHansard, { sortOrder });
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(text(result)).toContain('sortOrder');
      expect(text(result)).toContain('SittingDateAsc');
      expect(requests).toEqual([]);
    },
  );

  it('carries request provenance once at payload level, including empty pages', async () => {
    const requests = installHansard((url) =>
      spoken(
        url.searchParams.has('queryParameters.searchTerm') ? [] : [contribution(), contribution(2)],
      ),
    );
    for (const input of [{}, { query: 'nothing' }]) {
      const result = await runToolContract(ukparlSearchHansard, input);
      const value = output(result);
      expect(value.source).toMatchObject({
        api: 'hansard',
        url: requests.at(-1)!.href,
        retrievedAt: expect.any(String),
        licenceUrl: expect.any(String),
      });
      for (const item of value.items!) expect(item).not.toHaveProperty('source');
      expect(JSON.stringify(result.structuredContent).split('"licenceUrl"')).toHaveLength(2);
      expect(text(result)).toContain(requests.at(-1)!.href);
    }
  });

  it('documents the page-size ceiling, limit-free cursors and sitting-date order', () => {
    const schema = z.toJSONSchema(ukparlSearchHansard.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(schema.properties?.sortOrder).toMatchObject({
      enum: ['SittingDateAsc', 'SittingDateDesc'],
    });
    expect(ukparlSearchHansard.enrichment?.cap.description).toMatch(/ceiling/i);
    expect(ukparlSearchHansard.enrichment?.cap.description).not.toMatch(/effective/i);
    expect(ukparlSearchHansard.input.shape.cursor.description).not.toMatch(/effective limit/i);
    expect(ukparlSearchHansard.input.shape.limit.description).toMatch(/default 5, cap 100/);
    expect(ukparlSearchHansard.description).toMatch(/newest sitting first/);
  });

  it.each([
    [undefined, 5, undefined],
    [100, 100, undefined],
    [101, 100, 101],
    [500, 100, 500],
    [Number.MAX_SAFE_INTEGER, 100, Number.MAX_SAFE_INTEGER],
  ])(
    'serves limit %s as %s whole contributions, never requests above 100 and reports the 100 ceiling',
    async (limit, effective, requestedLimit) => {
      const rows = Array.from({ length: 150 }, (_, index) => contribution(index + 1));
      const requests = installHansard(windowed(rows));
      const result = await runToolContract(
        ukparlSearchHansard,
        limit === undefined ? {} : { limit },
      );
      const value = output(result);
      expect(requests[0]!.searchParams.get('queryParameters.take')).toBe(String(effective));
      expect(value.delivery).toBe('full');
      expect(value.items).toHaveLength(effective);
      expect(value.page).toMatchObject({ returned: effective, total: 150, hasMore: true });
      expect(result.structuredContent).toMatchObject({
        applied: { limit: effective },
        truncated: true,
        shown: effective,
        cap: 100,
      });
      if (requestedLimit === undefined) {
        expect(result.structuredContent).not.toHaveProperty('requestedLimit');
        expect(text(result)).not.toContain('is capped at');
      } else {
        expect(result.structuredContent).toMatchObject({ requestedLimit });
        expect(text(result)).toContain(`Requested limit ${requestedLimit} is capped at 100.`);
      }
    },
  );

  it('labels official permalink URLs as API JSON resolvers rather than browser destinations', async () => {
    installHansard(() => spoken([contribution()]));
    const value = output(await runToolContract(ukparlSearchHansard, {}));
    expect(value.items![0]!.contributionUrl).toBe(
      'https://hansard-api.parliament.uk/search/parlisearchredirect.json?externalId=external-1',
    );
    expect(value.items![0]!.debateUrl).toBe(
      'https://hansard-api.parliament.uk/search/parlisearchredirect.json?externalId=debate%2Fexternal',
    );
    expect(HansardItemSchema.shape.contributionUrl.description).toMatch(/resolver.*JSON/);
    expect(HansardItemSchema.shape.debateUrl.description).toMatch(/resolver.*JSON/);
  });

  it.each([
    {},
    { startDate: '1700-01-01', endDate: '1804-01-01' },
    { startDate: '2003-01-01', endDate: '2007-01-01' },
  ])(
    'keeps archive facts distinct from API minimum and sends dates unchanged: %j',
    async (dates) => {
      const requests = installHansard(() => spoken([contribution()]));
      const result = await runToolContract(ukparlSearchHansard, dates);
      output(result);
      expect(result.structuredContent).toMatchObject({
        coverage: {
          archiveStartDate: '1803-11-22',
          apiMinimumDate: null,
          completeness: 'not_guaranteed',
          verifiedSampleYears: [1803, 2003, 2005, 2007, 2020, 2026],
          knownGaps: ['2004–2006 website warning; some API records exist'],
        },
      });
      expect(requests[0]!.searchParams.get('queryParameters.startDate')).toBe(
        dates.startDate ?? null,
      );
      expect(requests[0]!.searchParams.get('queryParameters.endDate')).toBe(dates.endDate ?? null);
      expect(text(result)).toContain('some API records exist');
      expect(text(result)).toContain('API minimum date is unknown');
    },
  );

  it('omits blank form filters, clamps workload and preserves successful empty guidance', async () => {
    const requests = installHansard(() => spoken([]));
    const result = await runToolContract(ukparlSearchHansard, {
      query: ' ',
      house: '',
      memberId: '',
      startDate: '',
      endDate: '',
      debateSectionId: '',
      cursor: '',
      contentCursor: '',
      limit: 999,
    });
    expect(output(result)).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
    });
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
      'queryParameters.skip': '0',
      'queryParameters.take': '100',
      'queryParameters.outputType': 'List',
    });
    expect(result.structuredContent).toMatchObject({
      requestedLimit: 999,
      applied: { limit: 100 },
    });
    expect(text(result)).toContain('No matches. Repeat ukparl_search_hansard');
    expect(text(result)).toContain('empty result does not establish');
    const dated = await runToolContract(ukparlSearchHansard, { startDate: '1900-02-01' });
    output(dated);
    expect(text(dated)).toContain('wider date range');
  });

  it.each([{ startDate: '2024-02-30' }, { startDate: '2024-03-01', endDate: '2024-01-01' }])(
    'rejects impossible/reversed dates before I/O: %j',
    async (input) => {
      const requests = installHansard(() => spoken([]));
      error(await runToolContract(ukparlSearchHansard, input), 'invalid_date_range');
      expect(requests).toEqual([]);
    },
  );

  it('binds collection cursors to source, filters and sortOrder, resumes them under another limit, and permits past-end empty source pages', async () => {
    const requests = installHansard(windowed([contribution(), contribution(2), contribution(3)]));
    const first = output(await runToolContract(ukparlSearchHansard, { limit: 1 }));
    const cursor = first.page!.nextCursor!;
    const ascending = output(
      await runToolContract(ukparlSearchHansard, { limit: 1, sortOrder: 'SittingDateAsc' }),
    ).page!.nextCursor!;
    expect(requests).toHaveLength(2);
    for (const [change, minted] of [
      [{ query: 'other' }, cursor],
      [{ house: 'lords' }, cursor],
      [{ debateSectionId: '123' }, cursor],
      [{ sortOrder: 'SittingDateAsc' }, cursor],
      [{ sortOrder: 'SittingDateDesc' }, cursor],
      [{ sortOrder: 'SittingDateDesc' }, ascending],
      [{}, ascending],
    ] as const)
      error(
        await runToolContract(ukparlSearchHansard, { limit: 1, ...change, cursor: minted }),
        'invalid_cursor',
      );
    error(
      await runToolContract(ukparlSearchHansard, { cursor: 'broken!' }),
      'invalid_cursor',
      'Repeat ukparl_search_hansard with the same filters and no cursor or contentCursor to start a new page sequence.',
    );
    const foreign = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'bills',
        selector: 'spoken',
        filters: {},
        nativePageSize: 1,
      }),
      1,
    );
    error(
      await runToolContract(ukparlSearchHansard, { limit: 1, cursor: foreign }),
      'invalid_cursor',
    );
    expect(requests).toHaveLength(2);
    const resumed = output(await runToolContract(ukparlSearchHansard, { limit: 2, cursor }));
    expect(resumed.items!.map((row) => row.itemId)).toEqual(['2', '3']);
    expect(resumed.page).toEqual({ returned: 2, total: 3, hasMore: false });
    expect(requests.at(-1)!.searchParams.get('queryParameters.skip')).toBe('1');
    expect(requests.at(-1)!.searchParams.get('queryParameters.take')).toBe('2');
    const ascendingNext = output(
      await runToolContract(ukparlSearchHansard, {
        limit: 5,
        sortOrder: 'SittingDateAsc',
        cursor: ascending,
      }),
    );
    expect(ascendingNext.items!.map((row) => row.itemId)).toEqual(['2', '3']);
    expect(requests.at(-1)!.searchParams.get('queryParameters.orderBy')).toBe('SittingDateAsc');
    expect(requests.at(-1)!.searchParams.get('queryParameters.skip')).toBe('1');
    const end = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'hansard',
        selector: 'spoken',
        filters: {},
        nativePageSize: 1,
      }),
      99,
    );
    expect(
      output(await runToolContract(ukparlSearchHansard, { limit: 1, cursor: end })).page,
    ).toEqual({ returned: 0, total: 3, hasMore: false });
    expect(requests.at(-1)!.searchParams.get('queryParameters.skip')).toBe('99');
  });

  it('rejects an empty source page before its advertised total with actionable pagination guidance on both surfaces', async () => {
    const requests = installHansard(() => spoken([], 2));
    const result = await runToolContract(ukparlSearchHansard, { limit: 1 });
    expect(requests).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.any(String),
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      },
    });
    expect(result.structuredContent).not.toHaveProperty('items');
    expect(result.structuredContent).not.toHaveProperty('page');
    const failure = result.structuredContent as {
      error: { message: string; data: { recovery: { hint: string } } };
    };
    expect(failure.error.message).toMatch(/paginat|empty page/i);
    // The restart guidance is the tool's declared recovery, rendered as the Recovery line.
    expect(failure.error.data.recovery.hint).toMatch(/repeat/i);
    expect(failure.error.data.recovery.hint).toContain('no cursor or contentCursor');
    expect(text(result)).toContain(failure.error.message);
    expect(text(result)).toContain(`Recovery: ${failure.error.data.recovery.hint}`);
  });

  it('fails a valid cursor whose source page is empty before its reported total as a source inconsistency, never as cursor input', async () => {
    const requests = installHansard((url) =>
      spoken(Number(url.searchParams.get('queryParameters.skip')) === 0 ? [contribution()] : [], 3),
    );
    const cursor = output(await runToolContract(ukparlSearchHansard, { limit: 1 })).page!
      .nextCursor!;
    for (const limit of [1, 2]) {
      const result = await runToolContract(ukparlSearchHansard, { limit, cursor });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_contract_mismatch', retryable: false },
        },
      });
      expect(result.structuredContent).not.toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(result)).toContain('empty page before its reported pagination total');
    }
    expect(requests.map((url) => url.searchParams.get('queryParameters.skip'))).toEqual([
      '0',
      '1',
      '1',
    ]);
  });

  it('accepts an empty source page at the exact advertised end without a continuation', async () => {
    const requests = installHansard(() => spoken([], 2));
    const cursor = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'hansard',
        selector: 'spoken',
        filters: {},
        nativePageSize: 1,
      }),
      2,
    );
    const value = output(await runToolContract(ukparlSearchHansard, { limit: 1, cursor }));
    expect(value.items).toEqual([]);
    expect(value.page).toEqual({ returned: 0, total: 2, hasMore: false });
    expect(requests[0]!.searchParams.get('queryParameters.skip')).toBe('2');
  });

  it('pages limit-sized whole contributions past 24,000 reply bytes without losing IDs', async () => {
    const rows = Array.from({ length: 13 }, (_, i) => ({
      ...contribution(i + 1),
      ContributionTextFull: `${i} ${'文é'.repeat(450 + (i % 3) * 30)}`,
    }));
    const requests = installHansard(windowed(rows));
    const ids: string[] = [];
    const sizes: number[] = [];
    let cursor: string | undefined;
    do {
      const result = await runToolContract(ukparlSearchHansard, {
        limit: 5,
        ...(cursor ? { cursor } : {}),
      });
      const value = output(result);
      expect(value.delivery).toBe('full');
      expect(value.page!.returned).toBe(value.items!.length);
      expect(requests.at(-1)!.searchParams.get('queryParameters.skip')).toBe(String(ids.length));
      sizes.push(value.items!.length);
      ids.push(...value.items!.map((row) => row.itemId));
      if (value.items!.length === 5)
        expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(24_000);
      cursor = value.page!.nextCursor;
    } while (cursor);
    expect(sizes).toEqual([5, 5, 3]);
    expect(ids).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13']);
  });

  it('reconstructs very long escaped Unicode text, retains next contribution and rejects changed selection/revision', async () => {
    let full = '文🏛️\n"quoted"\\<p>&amp;</p>```'.repeat(900);
    installHansard((url) =>
      spoken(
        Number(url.searchParams.get('queryParameters.skip')) === 0
          ? [{ ...contribution(), ContributionTextFull: full }, contribution(2)]
          : [contribution(2)],
        2,
      ),
    );
    const input = { query: 'synthetic', limit: 2 };
    const first = output(await runToolContract(ukparlSearchHansard, input));
    expect(first.delivery).toBe('outline');
    expect(first.collectionPage).toMatchObject({ returned: 1, total: 2, hasMore: true });
    const restored = await reconstruct(input, first);
    expect(restored).toMatchObject({
      items: [{ itemId: '1', text: full, preview: 'Preview only…' }],
      page: { returned: 1, hasMore: true },
    });
    const next = output(
      await runToolContract(ukparlSearchHansard, {
        ...input,
        cursor: first.collectionPage!.nextCursor,
      }),
    );
    expect(next.items!.map((row) => row.itemId)).toEqual(['2']);
    const cursor = first.contentPage!.entries![0]!.contentCursor;
    error(
      await runToolContract(ukparlSearchHansard, {
        ...input,
        query: 'changed',
        contentCursor: cursor,
      }),
      'invalid_cursor',
    );
    error(
      await runToolContract(ukparlSearchHansard, {
        ...input,
        sortOrder: 'SittingDateAsc',
        contentCursor: cursor,
      }),
      'invalid_cursor',
    );
    const ascending = output(
      await runToolContract(ukparlSearchHansard, { ...input, sortOrder: 'SittingDateAsc' }),
    );
    expect(ascending.delivery).toBe('outline');
    error(
      await runToolContract(ukparlSearchHansard, {
        ...input,
        contentCursor: ascending.contentPage!.entries![0]!.contentCursor,
      }),
      'invalid_cursor',
    );
    full = 'Changed revision';
    error(
      await runToolContract(ukparlSearchHansard, { ...input, contentCursor: cursor }),
      'source_changed',
      'Repeat ukparl_search_hansard with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
    );
  });

  it('keeps outage and timeout distinct from empty success and provides narrower-window recovery', async () => {
    vi.useFakeTimers();
    initParliamentHttp({ exchange: async () => new Response('', { status: 503 }) });
    initHansardService();
    const outage = runToolContract(ukparlSearchHansard, {});
    await vi.runAllTimersAsync();
    const unavailable = await outage;
    error(unavailable, 'http_server_error');
    expect(unavailable.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ServiceUnavailable },
    });
    expect(text(unavailable)).toContain('shorter date windows');
    expect(unavailable.structuredContent).not.toHaveProperty('items');
    disposeParliamentHttp();
    initParliamentHttp({
      exchange: async (_url, _ms, _ctx, signal) =>
        new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    });
    initHansardService();
    const timeout = runToolContract(ukparlSearchHansard, {
      startDate: '1803-11-22',
      endDate: '2026-01-01',
    });
    await vi.runAllTimersAsync();
    const result = await timeout;
    error(result, 'call_deadline_exceeded');
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout },
    });
    expect(text(result)).toContain('shorter date windows');
    expect(result.structuredContent).not.toHaveProperty('items');
    expect(ukparlSearchHansard.errors?.map((entry) => entry.reason)).not.toContain(
      'attempt_timeout',
    );
    disposeParliamentHttp();
    const requests = installHansard(() => spoken([contribution()]));
    const recovered = output(
      await runToolContract(ukparlSearchHansard, {
        startDate: '2005-01-10',
        endDate: '2005-01-10',
      }),
    );
    expect(recovered.items!.map((row) => row.itemId)).toEqual(['1']);
    expect(requests[0]!.searchParams.get('queryParameters.startDate')).toBe('2005-01-10');
    expect(requests[0]!.searchParams.get('queryParameters.endDate')).toBe('2005-01-10');
  });

  it('rejects mixed-search wrappers and invalid scalar inputs without inventing empty results', async () => {
    const requests = installHansard(() => ({ Contributions: [], TotalContributions: 0 }));
    expect((await runToolContract(ukparlSearchHansard, {})).isError).toBe(true);
    for (const input of [
      { limit: 0 },
      { memberId: 'name' },
      { house: 'joint' },
      { debateSectionId: 'external-debate' },
    ])
      expect((await runToolContract(ukparlSearchHansard, input)).isError).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('renders sparse procedural and historical records on both surfaces without fabricated full text', async () => {
    installHansard(() => ({
      Results: [
        {
          ItemId: '9007199254740993',
          ContributionExtId: '000123456789',
          MemberName: null,
          MemberId: null,
          Timecode: null,
          ContributionText: 'Procedural preview',
          ContributionTextFull: null,
        },
        { ItemId: 2, ContributionExtId: '2' },
      ],
      TotalResultCount: 2,
      SearchTerms: null,
    }));
    const result = await runToolContract(ukparlSearchHansard, {});
    const value = output(result);
    expect(value.items![0]).toMatchObject({
      itemId: '9007199254740993',
      contributionExtId: '000123456789',
      memberId: null,
      memberName: null,
      timecode: null,
      preview: 'Procedural preview',
      detailLevel: 'summary',
    });
    expect(value.items![0]).not.toHaveProperty('text');
    expect(value.items![1]!.memberName).toBeUndefined();
    expect(value.items![1]!.preview).toBeUndefined();
    expect(value).not.toHaveProperty('spokenResultCount');
    expect(value.searchTerms).toBeNull();
    expect(text(result)).toContain('labelled summaries');
  });

  it('reports declared queue and call-deadline recovery rather than an empty search', async () => {
    vi.useFakeTimers();
    initParliamentHttp({
      exchange: async (_url, _ms, _ctx, signal) =>
        new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    });
    initHansardService();
    const pending = Array.from({ length: 34 }, () => runToolContract(ukparlSearchHansard, {}));
    await vi.advanceTimersByTimeAsync(0);
    error(await runToolContract(ukparlSearchHansard, {}), 'queue_full');
    await vi.advanceTimersByTimeAsync(45_000);
    const results = await Promise.all(pending);
    const deadline = results.find((result) => text(result).includes('call_deadline_exceeded'));
    expect(deadline).toBeDefined();
    error(deadline!, 'call_deadline_exceeded');
    expect(text(deadline!)).toContain('shorter date windows');
    expect(
      results.every(
        (result) => result.isError && !Object.hasOwn(result.structuredContent ?? {}, 'items'),
      ),
    ).toBe(true);
  });

  it('walks a debateSectionId in speaking order across cursors, respects memberId/sortOrder, and binds sectionOrder to cursors', async () => {
    // Upstream serves contributions strictly descending by OrderInDebateSection.
    const orders = [164, 90, 45, 22, 11, 7, 6, 5, 3, 2];
    const rows = orders.map((order, index) => ({
      ...contribution(1000 + index),
      DebateSectionId: 4979578,
      OrderInDebateSection: order,
      Rank: 0,
    }));
    const requests = installHansard(windowed(rows));
    const collected: number[] = [];
    let cursor: string | undefined;
    let firstCursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      const result = await runToolContract(ukparlSearchHansard, {
        debateSectionId: '4979578',
        memberId: '42',
        sortOrder: 'SittingDateAsc',
        sectionOrder: 'speaking',
        limit: 4,
        ...(cursor ? { cursor } : {}),
      });
      const value = output(result);
      expect(result.structuredContent).toMatchObject({
        applied: {
          debateSectionId: '4979578',
          memberId: '42',
          sortOrder: 'SittingDateAsc',
          sectionOrder: 'speaking',
        },
      });
      for (const item of value.items!) collected.push(item.orderInDebateSection!);
      if (!firstCursor) firstCursor = value.page!.nextCursor;
      cursor = value.page!.nextCursor;
      if (!cursor) break;
    }
    expect(collected).toEqual([2, 3, 5, 6, 7, 11, 22, 45, 90, 164]);
    // Cursor bound to sectionOrder=speaking rejects sectionOrder=source and omitted sectionOrder before I/O.
    const countBefore = requests.length;
    for (const mismatched of [
      {
        debateSectionId: '4979578',
        memberId: '42',
        sortOrder: 'SittingDateAsc',
        sectionOrder: 'source',
        cursor: firstCursor,
      },
      {
        debateSectionId: '4979578',
        memberId: '42',
        sortOrder: 'SittingDateAsc',
        cursor: firstCursor,
      },
    ]) {
      const res = await runToolContract(ukparlSearchHansard, mismatched);
      error(res, 'invalid_cursor');
    }
    expect(requests).toHaveLength(countBefore);
    // Past-end speaking cursor issues only the take=1 probe.
    const pastCursor = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'hansard',
        selector: 'spoken',
        filters: { debateSectionId: '4979578', sectionOrder: 'speaking' },
        nativePageSize: 4,
      }),
      50,
    );
    const past = output(
      await runToolContract(ukparlSearchHansard, {
        debateSectionId: '4979578',
        sectionOrder: 'speaking',
        limit: 4,
        cursor: pastCursor,
      }),
    );
    expect(past.items).toEqual([]);
    expect(past.page).toEqual({ returned: 0, total: 10, hasMore: false });
    expect(requests).toHaveLength(countBefore + 1);
    expect(requests.at(-1)!.searchParams.get('queryParameters.take')).toBe('1');
  });

  it('rejects incompatible sectionOrder combinations before I/O and keeps omitted sectionOrder valid', async () => {
    const requests = installHansard(() => spoken([contribution()]));
    const noSection = await runToolContract(ukparlSearchHansard, { sectionOrder: 'speaking' });
    error(noSection, 'invalid_mode_arguments');
    expect(text(noSection)).toContain('sectionOrder requires debateSectionId');

    const sourceNoSection = await runToolContract(ukparlSearchHansard, { sectionOrder: 'source' });
    error(sourceNoSection, 'invalid_mode_arguments');
    expect(text(sourceNoSection)).toContain('sectionOrder requires debateSectionId');

    const withQuery = await runToolContract(ukparlSearchHansard, {
      debateSectionId: '4979578',
      sectionOrder: 'speaking',
      query: 'amendment',
    });
    error(withQuery, 'invalid_mode_arguments');
    expect(text(withQuery)).toContain('sectionOrder=speaking is incompatible with query');

    const both = await runToolContract(ukparlSearchHansard, {
      sectionOrder: 'speaking',
      query: 'amendment',
    });
    error(both, 'invalid_mode_arguments');
    expect(text(both)).toContain('sectionOrder requires debateSectionId');
    expect(text(both)).toContain('sectionOrder=speaking is incompatible with query');
    expect(requests).toHaveLength(0);

    // Omitted or blank sectionOrder without debateSectionId remains valid and is not echoed in applied.
    for (const input of [{ query: 'amendment' }, { query: 'amendment', sectionOrder: '' }]) {
      const ok = await runToolContract(ukparlSearchHansard, input);
      output(ok);
      const wire = JSON.parse(JSON.stringify(ok.structuredContent)) as { applied: object };
      expect(wire.applied).not.toHaveProperty('sectionOrder');
    }
    expect(HansardItemSchema.shape.rank.description).toMatch(
      /rank descending within a sitting date/i,
    );
    expect(ukparlSearchHansard.input.shape.debateSectionId.description).toMatch(
      /sectionOrder=speaking/,
    );
  });

  it('repages and reconstructs oversized contributions via contentCursor under sectionOrder=speaking', async () => {
    const bigText = '<p>Oversized speaking contribution 文🏛️</p>'.repeat(1000);
    // Upstream descending: order 5 (small), order 4 (small), order 3 (BIG), order 2 (small), order 1 (small).
    const rows = [
      { ...contribution(5), DebateSectionId: 4979578, OrderInDebateSection: 5 },
      { ...contribution(4), DebateSectionId: 4979578, OrderInDebateSection: 4 },
      {
        ...contribution(3),
        DebateSectionId: 4979578,
        OrderInDebateSection: 3,
        ContributionTextFull: bigText,
      },
      { ...contribution(2), DebateSectionId: 4979578, OrderInDebateSection: 2 },
      { ...contribution(1), DebateSectionId: 4979578, OrderInDebateSection: 1 },
    ];
    installHansard(windowed(rows));
    const baseInput = { debateSectionId: '4979578', sectionOrder: 'speaking', limit: 5 };
    const page1 = output(await runToolContract(ukparlSearchHansard, baseInput));
    expect(page1.delivery).toBe('full');
    expect(page1.items!.map((row) => row.orderInDebateSection)).toEqual([1, 2]);
    expect(page1.page).toMatchObject({ returned: 2, total: 5, hasMore: true });

    const page2Input = { ...baseInput, cursor: page1.page!.nextCursor! };
    const page2 = output(await runToolContract(ukparlSearchHansard, page2Input));
    expect(page2.delivery).toBe('outline');
    const rebuilt = (await reconstruct(page2Input, page2)) as {
      items: Array<{ orderInDebateSection: number; text: string }>;
      page: { returned: number; total: number; hasMore: boolean; nextCursor: string };
    };
    expect(rebuilt.items.map((row) => row.orderInDebateSection)).toEqual([3]);
    expect(rebuilt.items[0]!.text).toBe(bigText);

    const page3 = output(
      await runToolContract(ukparlSearchHansard, { ...baseInput, cursor: rebuilt.page.nextCursor }),
    );
    expect(page3.delivery).toBe('full');
    expect(page3.items!.map((row) => row.orderInDebateSection)).toEqual([4, 5]);
    expect(page3.page).toEqual({ returned: 2, total: 5, hasMore: false });
  });

  it('retrieves published corrections with verbatim HTML, echoes contributionKind, and emits corrections notice only on spoken hits with correctionsResultCount > 0', async () => {
    // Captured live from hansard-api.parliament.uk Corrections.json for member 4125 on 2025-01-30.
    const correctionsCapture = {
      SearchTerms: null,
      SpokenResultCount: 10,
      WrittenResultCount: 0,
      CorrectionsResultCount: 2,
      DivisionsResultCount: 3,
      Results: [
        {
          MemberName: 'Catherine McKinnell',
          MemberId: 4125,
          AttributedTo: 'Catherine McKinnell',
          ItemId: 42198486,
          ContributionExtId: '728DEEF4-DB34-4BAF-93E5-842556D6D6CD',
          ContributionText: 'On reunification specifically...',
          ContributionTextFull:
            'It made it clear that <strong>if family group decision making cannot be conducted</strong> before a child becomes looked after, <strong>it should still be considered</strong> as an option later.',
          HRSTag: 'hs_Para',
          HansardSection: 'M2-M2',
          Timecode: null,
          DebateSection: 'Education',
          DebateSectionId: 4826585,
          DebateSectionExtId: 'A32F653A-D4E8-4B3B-8150-E1DB6602E29D',
          SittingDate: '2025-01-30T00:00:00',
          Section: 'Written Corrections',
          House: 'Commons',
          OrderInDebateSection: 4,
          DebateSectionOrder: 5,
          Rank: 0,
        },
        {
          MemberName: 'Catherine McKinnell',
          MemberId: 4125,
          AttributedTo: 'Catherine McKinnell',
          ItemId: 42198485,
          ContributionExtId: '23689B3A-3982-4B8A-BC07-E985F56D6F08',
          ContributionText: 'On reunification specifically...',
          ContributionTextFull:
            '<span id="vol_col126" class="cross-reference" data-house-id="1" data-column-number="126" data-volume-number="" data-external-id="F046B4EC-563C-40B3-8D74-97E372537112"><em></em>[<em>Official Report</em>]</span>',
          HRSTag: 'hs_Para',
          HansardSection: 'M2-M2',
          Timecode: null,
          DebateSection: 'Education',
          DebateSectionId: 4826585,
          DebateSectionExtId: 'A32F653A-D4E8-4B3B-8150-E1DB6602E29D',
          SittingDate: '2025-01-30T00:00:00',
          Section: 'Written Corrections',
          House: 'Commons',
          OrderInDebateSection: 3,
          DebateSectionOrder: 5,
          Rank: 0,
        },
      ],
      TotalResultCount: 2,
    };
    const requests = installHansard((url) => {
      if (url.pathname.endsWith('/Corrections.json')) {
        if (url.searchParams.get('queryParameters.house') === 'Lords')
          return {
            SearchTerms: null,
            SpokenResultCount: 0,
            WrittenResultCount: 0,
            CorrectionsResultCount: 0,
            DivisionsResultCount: 0,
            Results: [],
            TotalResultCount: 0,
          };
        return correctionsCapture;
      }
      if (url.searchParams.get('queryParameters.searchTerm') === 'hospital')
        return { ...spoken([contribution()]), CorrectionsResultCount: 0 };
      return { ...spoken([contribution()]), CorrectionsResultCount: 2 };
    });

    const schema = z.toJSONSchema(ukparlSearchHansard.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(schema.properties?.contributionKind).toMatchObject({
      enum: ['spoken', 'corrections'],
      default: 'spoken',
    });

    // Corrections route preserves verbatim HTML on both surfaces and omits the spoken->corrections notice.
    const corr = await runToolContract(ukparlSearchHansard, {
      memberId: '4125',
      startDate: '2025-01-30',
      endDate: '2025-01-30',
      contributionKind: 'corrections',
    });
    const corrOut = output(corr);
    expect(requests[0]!.pathname).toBe('/search/contributions/Corrections.json');
    expect(corrOut.items).toHaveLength(2);
    expect(corrOut.items![0]!.text).toContain('<strong>if family group decision making');
    expect(corrOut.items![1]!.text).toContain(
      'data-external-id="F046B4EC-563C-40B3-8D74-97E372537112"',
    );
    expect(corr.structuredContent).toMatchObject({
      applied: { contributionKind: 'corrections' },
    });
    expect(renderedPayload(text(corr))).toMatchObject({
      applied: { contributionKind: 'corrections' },
    });
    expect(String(renderedPayload(text(corr)).notice)).not.toContain(
      'contributionKind: "corrections"',
    );

    // Empty Lords corrections search succeeds cleanly with no corrections notice.
    const lordsEmpty = await runToolContract(ukparlSearchHansard, {
      house: 'lords',
      contributionKind: 'corrections',
    });
    expect(output(lordsEmpty)).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
    });
    expect(String(renderedPayload(text(lordsEmpty)).notice)).not.toContain(
      'contributionKind: "corrections"',
    );

    // Default (spoken) call with correctionsResultCount > 0 carries the corrections notice on both surfaces.
    const spokenWithCorr = await runToolContract(ukparlSearchHansard, {
      memberId: '4125',
      startDate: '2025-01-30',
      endDate: '2025-01-30',
    });
    output(spokenWithCorr);
    expect(spokenWithCorr.structuredContent).toMatchObject({
      applied: { contributionKind: 'spoken' },
      notice: expect.stringContaining('contributionKind: "corrections"'),
    });
    expect(String(renderedPayload(text(spokenWithCorr)).notice)).toContain(
      'contributionKind: "corrections"',
    );

    // Spoken call with correctionsResultCount: 0 omits the corrections notice.
    const spokenZero = await runToolContract(ukparlSearchHansard, {
      query: 'hospital',
      house: 'commons',
    });
    output(spokenZero);
    expect(String(renderedPayload(text(spokenZero)).notice)).not.toContain(
      'contributionKind: "corrections"',
    );

    // Invalid contributionKind rejected before I/O.
    const countBefore = requests.length;
    const invalidInput: Record<string, unknown> = { contributionKind: 'written' };
    const badKind = await runToolContract(ukparlSearchHansard, invalidInput);
    expect(badKind.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toHaveLength(countBefore);
  });

  it('binds collection and content cursors to contributionKind and keeps sectionOrder conflict checks on corrections', async () => {
    const bigText = '<p>Oversized correction HTML 文</p>'.repeat(1000);
    const rows = [
      { ...contribution(4), DebateSectionId: 4826585, OrderInDebateSection: 4 },
      { ...contribution(3), DebateSectionId: 4826585, OrderInDebateSection: 3 },
      { ...contribution(2), DebateSectionId: 4826585, OrderInDebateSection: 2 },
      { ...contribution(1), DebateSectionId: 4826585, OrderInDebateSection: 1 },
    ];
    const requests = installHansard((url) => {
      if (url.searchParams.get('queryParameters.memberId') === '99')
        return spoken([{ ...contribution(1), ContributionTextFull: bigText }], 1);
      const skip = Number(url.searchParams.get('queryParameters.skip'));
      const take = Number(url.searchParams.get('queryParameters.take'));
      return spoken(rows.slice(skip, skip + take), rows.length);
    });

    // sectionOrder=speaking works on corrections and reverses [4,3,2,1] -> [1,2,3,4].
    const reversed = output(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'corrections',
        debateSectionId: '4826585',
        sectionOrder: 'speaking',
        limit: 4,
      }),
    );
    expect(reversed.items!.map((row) => row.orderInDebateSection)).toEqual([1, 2, 3, 4]);
    expect(requests.every((url) => url.pathname === '/search/contributions/Corrections.json')).toBe(
      true,
    );

    // Conflict checks still reject before I/O under corrections.
    const beforeConflict = requests.length;
    error(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'corrections',
        sectionOrder: 'speaking',
      }),
      'invalid_mode_arguments',
    );
    error(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'corrections',
        debateSectionId: '4826585',
        sectionOrder: 'speaking',
        query: 'text',
      }),
      'invalid_mode_arguments',
    );
    expect(requests).toHaveLength(beforeConflict);

    // Collection cursor incompatibility between spoken and corrections; omission matches spoken.
    const spokenP1 = output(await runToolContract(ukparlSearchHansard, { limit: 1 }));
    const corrP1 = output(
      await runToolContract(ukparlSearchHansard, { contributionKind: 'corrections', limit: 1 }),
    );
    const beforeCursor = requests.length;
    error(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'corrections',
        limit: 1,
        cursor: spokenP1.page!.nextCursor,
      }),
      'invalid_cursor',
    );
    error(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'spoken',
        limit: 1,
        cursor: corrP1.page!.nextCursor,
      }),
      'invalid_cursor',
    );
    expect(requests).toHaveLength(beforeCursor);
    const resumedExplicitSpoken = output(
      await runToolContract(ukparlSearchHansard, {
        contributionKind: 'spoken',
        limit: 1,
        cursor: spokenP1.page!.nextCursor,
      }),
    );
    expect(resumedExplicitSpoken.items).toHaveLength(1);

    // Content cursor bound to contributionKind; omitted matches explicit spoken.
    const spokenOutline = output(await runToolContract(ukparlSearchHansard, { memberId: '99' }));
    expect(spokenOutline.delivery).toBe('outline');
    const contentCursor = spokenOutline.contentPage!.entries![0]!.contentCursor;
    error(
      await runToolContract(ukparlSearchHansard, {
        memberId: '99',
        contributionKind: 'corrections',
        contentCursor,
      }),
      'invalid_cursor',
    );
    const validExplicitSpoken = output(
      await runToolContract(ukparlSearchHansard, {
        memberId: '99',
        contributionKind: 'spoken',
        contentCursor,
      }),
    );
    expect(validExplicitSpoken.delivery).not.toBe('full');
  });

  it('logs clamped limits under default mode, rejects over-cap limits before I/O and advertises strict JSON Schema maximum when UKPARL_CLAMP_LIMITS=false', async () => {
    const requests = installHansard(() => spoken([contribution()]));
    const ctx = createMockContext({ errors: ukparlSearchHansard.errors });
    const infoSpy = vi.spyOn(ctx.log, 'info');
    await ukparlSearchHansard.handler(ukparlSearchHansard.input.parse({ limit: 101 }), ctx);
    expect(infoSpy).toHaveBeenCalledWith('Clamped limit to per-call cap.', {
      tool: 'ukparl_search_hansard',
      requestedLimit: 101,
      cap: 100,
    });
    expect(requests).toHaveLength(1);

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();

    const rejected = await runToolContract(ukparlSearchHansard, { limit: 101 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'limit_exceeds_cap',
          recovery: { hint: expect.stringContaining('ukparl_search_hansard') },
        },
      },
    });
    expect(text(rejected)).toContain('100');
    expect(text(rejected)).toContain('Recovery:');
    expect(requests).toHaveLength(1);

    const allowed = await runToolContract(ukparlSearchHansard, { limit: 100 });
    output(allowed);
    expect(requests).toHaveLength(2);

    // Fresh import under UKPARL_CLAMP_LIMITS=false advertises maximum: 100.
    vi.resetModules();
    const { ukparlSearchHansard: strictTool } = await import(
      '@/mcp-server/tools/definitions/ukparl-search-hansard.tool.js'
    );
    const strictSchema = z.toJSONSchema(strictTool.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(strictSchema.properties?.limit).toMatchObject({ maximum: 100 });
  });

  it('reports Commons-only 2008-12-04 corrections coverage and avoids Spoken archive hints on corrections (#66)', async () => {
    installHansard((url) => {
      if (url.pathname.endsWith('/Corrections.json')) {
        if (
          url.searchParams.get('queryParameters.house') === 'Lords' ||
          url.searchParams.get('queryParameters.endDate') === '2008-12-03' ||
          url.searchParams.get('queryParameters.searchTerm') === 'zzznomatch'
        )
          return {
            SearchTerms: url.searchParams.get('queryParameters.searchTerm') ? ['zzznomatch'] : null,
            SpokenResultCount: 0,
            WrittenResultCount: 0,
            CorrectionsResultCount: 0,
            DivisionsResultCount: 0,
            Results: [],
            TotalResultCount: 0,
          };
        return {
          SearchTerms: null,
          SpokenResultCount: 0,
          WrittenResultCount: 0,
          CorrectionsResultCount: 1,
          DivisionsResultCount: 0,
          Results: [
            {
              ...contribution(10117555),
              Section: 'Written Corrections',
              SittingDate: '2008-12-04T00:00:00',
            },
          ],
          TotalResultCount: 1,
        };
      }
      return { ...spoken([]), TotalResultCount: 0 };
    });

    // Non-empty corrections search reports Corrections coverage (2008-12-04, Commons-only), never Spoken 1803.
    const corrHit = await runToolContract(ukparlSearchHansard, {
      contributionKind: 'corrections',
    });
    output(corrHit);
    expect((corrHit.structuredContent as { coverage?: { source: string } }).coverage?.source).toBe(
      'spoken_api',
    );
    for (const surface of [corrHit.structuredContent, renderedPayload(text(corrHit))]) {
      const notice = String((surface as { notice?: string }).notice);
      expect(notice).toContain('2008-12-04');
      expect(notice).toContain('Commons written corrections');
      expect(notice).not.toContain('1803');
      expect(notice).not.toContain('Spoken contributions');
    }

    // Empty Lords corrections explains Commons-only coverage and omits Spoken broaden/topic=coverage hints.
    const corrLords = await runToolContract(ukparlSearchHansard, {
      contributionKind: 'corrections',
      house: 'lords',
    });
    output(corrLords);
    for (const surface of [corrLords.structuredContent, renderedPayload(text(corrLords))]) {
      const notice = String((surface as { notice?: string }).notice);
      expect(notice).toContain('Commons written corrections');
      expect(notice).toContain('2008-12-04');
      expect(notice).not.toContain('1803');
      expect(notice).not.toContain('topic=coverage');
      expect(notice).not.toContain('broaden query or dates');
    }

    // Empty pre-2008-12-04 corrections explains the 2008-12-04 start date without Spoken archive hints.
    const corrPre2008 = await runToolContract(ukparlSearchHansard, {
      contributionKind: 'corrections',
      startDate: '2000-01-01',
      endDate: '2008-12-03',
    });
    output(corrPre2008);
    for (const surface of [corrPre2008.structuredContent, renderedPayload(text(corrPre2008))]) {
      const notice = String((surface as { notice?: string }).notice);
      expect(notice).toContain('2008-12-04');
      expect(notice).not.toContain('1803');
      expect(notice).not.toContain('topic=coverage');
    }

    // Empty post-2008 Commons corrections still suggests broadening filters (without topic=coverage or 1803).
    const corrPost2008Miss = await runToolContract(ukparlSearchHansard, {
      contributionKind: 'corrections',
      query: 'zzznomatch',
      startDate: '2024-01-01',
    });
    output(corrPost2008Miss);
    const postNotice = String((corrPost2008Miss.structuredContent as { notice?: string }).notice);
    expect(postNotice).toContain('No matches.');
    expect(postNotice).toContain('from 2008-12-04');
    expect(postNotice).not.toContain('1803');
    expect(postNotice).not.toContain('topic=coverage');

    // Spoken empty search keeps the existing 1803 + topic=coverage Spoken notice unchanged.
    const spokenMiss = await runToolContract(ukparlSearchHansard, { query: 'zzznomatch' });
    output(spokenMiss);
    const spokenNotice = String((spokenMiss.structuredContent as { notice?: string }).notice);
    expect(spokenNotice).toContain('1803');
    expect(spokenNotice).toContain('topic=coverage');
  });

  it('rejects queries that Hansard tokenizes to empty SearchTerms on spoken and corrections while allowing valid matches and misses (#67)', async () => {
    installHansard((url) => {
      const term = url.searchParams.get('queryParameters.searchTerm');
      if (term === '???' || term === 'the' || term === '£€') {
        return {
          SearchTerms: [],
          SpokenResultCount: 0,
          WrittenResultCount: 0,
          CorrectionsResultCount: 0,
          DivisionsResultCount: 0,
          Results: [contribution(1)],
          TotalResultCount: url.pathname.endsWith('/Corrections.json') ? 7526 : 14183328,
        };
      }
      if (term === 'zzzznonexistentwordxyz') {
        return {
          SearchTerms: ['zzzznonexistentwordxyz'],
          SpokenResultCount: 0,
          WrittenResultCount: 0,
          CorrectionsResultCount: 0,
          DivisionsResultCount: 0,
          Results: [],
          TotalResultCount: 0,
        };
      }
      if (term === 'the health') {
        return { ...spoken([contribution(2)], 434529), SearchTerms: ['health'] };
      }
      return { ...spoken([contribution(3)], 10), SearchTerms: null };
    });

    for (const contributionKind of ['spoken', 'corrections'] as const) {
      for (const query of ['???', 'the', '£€']) {
        const res = await runToolContract(ukparlSearchHansard, { query, contributionKind });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'query_has_no_searchable_terms',
              recovery: { hint: expect.stringContaining('ukparl_search_hansard') },
            },
          },
        });
        expect(text(res)).toContain('query_has_no_searchable_terms');
        expect(text(res)).toContain('Recovery:');
      }
    }

    // Negative controls: real zero-hit query, stopword+content query, and omitted query all succeed.
    const zeroHit = output(
      await runToolContract(ukparlSearchHansard, { query: 'zzzznonexistentwordxyz' }),
    );
    expect(zeroHit.items).toEqual([]);
    expect(zeroHit.page).toEqual({ returned: 0, total: 0, hasMore: false });

    const mixed = output(await runToolContract(ukparlSearchHansard, { query: 'the health' }));
    expect(mixed.items).toHaveLength(1);
    expect(mixed.page?.total).toBe(434529);

    const omitted = output(await runToolContract(ukparlSearchHansard, {}));
    expect(omitted.items).toHaveLength(1);
  });
});
