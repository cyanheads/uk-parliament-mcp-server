/**
 * @fileoverview Committee tool contracts, lossless continuation and both MCP surfaces.
 * @module tests/tools/ukparl-get-committee.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlGetCommittee } from '@/mcp-server/tools/definitions/ukparl-get-committee.tool.js';
import { disposeCommittees } from '@/services/committees/committees-service.js';
import { digest, encodeCursor } from '@/services/parliament-http/parliament-cursors.js';
import { disposeParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import { limitInputSchema } from '@/services/parliament-http/parliament-models.js';
import {
  allPublicationTypes,
  business,
  businessDetail,
  committeeDetail,
  documentEnvelope,
  evidence,
  htmlEvidence,
  installCommittees,
  membership,
  page,
  publication,
  reconstruct,
  transcript,
  withFullCommitteeQueue,
  without,
} from '../services/committees/committees-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;

/** Decode the complete public JSON representation and compare every payload field. */
function assertRendered(value: unknown, rendered: string): void {
  expect(
    JSON.parse(JSON.stringify(ukparlGetCommittee.output.parse(renderedPayload(rendered)))),
  ).toStrictEqual(JSON.parse(JSON.stringify(value)));
}

/** Follow the public recursive retrieval contract and reconstruct using its descriptors. */
async function retrieve(input: Record<string, unknown>, first: Result): Promise<unknown> {
  let output = ukparlGetCommittee.output.parse(first.structuredContent);
  let currentResult = first;
  expect(renderedPayload(text(first))).toEqual(JSON.parse(JSON.stringify(first.structuredContent)));
  expect(first.isError).not.toBe(true);
  if (output.delivery === 'full') {
    // A full page is unbounded; only a record whose own JSON passes 24,000 bytes is outlined.
    for (const record of [output.record, ...(output.items ?? [])])
      if (record) expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(24000);
    assertRendered(output, text(first));
    return output;
  }
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(24000);
  const initial = output.contentPage!;
  let fragments = '';
  const entries = new Map<string, unknown>();
  while (true) {
    const current = output.contentPage!;
    expect(renderedPayload(text(currentResult))).toEqual(
      JSON.parse(JSON.stringify(currentResult.structuredContent)),
    );
    expect(current.path).toBe(initial.path);
    assertRendered(output, text(currentResult));
    if (current.fragment !== undefined) {
      expect(current.offset).toBe(fragments.length);
      fragments += current.fragment;
    }
    for (const entry of current.entries ?? []) {
      const value =
        entry.jsonValue === undefined
          ? await retrieve(
              input,
              await runToolContract(ukparlGetCommittee, {
                ...input,
                contentCursor: entry.contentCursor,
              }),
            )
          : JSON.parse(entry.jsonValue);
      expect(Buffer.byteLength(JSON.stringify(value))).toBe(entry.sizeBytes);
      entries.set(
        entry.path
          .slice(entry.path.lastIndexOf('/') + 1)
          .replaceAll('~1', '/')
          .replaceAll('~0', '~'),
        value,
      );
    }
    if (!current.hasMore) break;
    expect(current.nextCursor).toBeDefined();
    const next = await runToolContract(ukparlGetCommittee, {
      ...input,
      contentCursor: current.nextCursor,
    });
    expect(next.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(24000);
    output = ukparlGetCommittee.output.parse(next.structuredContent);
    currentResult = next;
  }
  if (initial.fragment !== undefined) return JSON.parse(fragments);
  return initial.kind === 'array' ? [...entries.values()] : Object.fromEntries(entries);
}

afterEach(() => {
  disposeCommittees();
  disposeParliamentHttp();
  resetServerConfig();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('ukparl_get_committee', () => {
  it.each([
    { mode: 'inquiries', openedFrom: '2025-02-30' },
    { mode: 'inquiries', openedTo: '2025-02-30' },
    { mode: 'publications', committeeId: '11', publishedFrom: '2025-02-30' },
    { mode: 'publications', committeeId: '11', publishedTo: '2025-02-30' },
  ] as const)('reports impossible calendar dates with declared recovery: %j', async (input) => {
    const requests = installCommittees(() => page([]));
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_date_range',
          recovery: { hint: expect.stringContaining('real YYYY-MM-DD') },
        },
      },
    });
    expect(text(result)).toContain('invalid_date_range');
    expect(text(result)).toContain('real YYYY-MM-DD');
    expect(requests).toEqual([]);
  });

  it('lists publications across committees with recursive, null and omitted committee relationships', async () => {
    const first = publication();
    const second = { ...publication(), id: 52, committee: null };
    const third = { ...without(publication(), 'committee'), id: 53 };
    const rows = [first, second, third];
    const requests = installCommittees((url) => {
      const skip = Number(url.searchParams.get('Skip'));
      const take = Number(url.searchParams.get('Take'));
      return page(rows.slice(skip, skip + take), rows.length);
    });
    const input = { mode: 'publications', businessId: '31', limit: 2 } as const;
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.isError).not.toBe(true);
    const value = ukparlGetCommittee.output.parse(result.structuredContent);
    assertRendered(value, text(result));
    expect(value.items?.map(reconstruct)).toStrictEqual([first, second]);
    expect(value.page).toMatchObject({ returned: 2, total: 3, hasMore: true });
    expect(value.sourcePage).toMatchObject({ itemsPerPage: 2, itemsState: 'present' });
    expect(requests[0]?.pathname).toBe('/api/Publications');
    expect([...requests[0]!.searchParams]).toEqual([
      ['CommitteeBusinessId', '31'],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '2'],
    ]);
    const cursor = value.page!.nextCursor;
    const wrongScope = await runToolContract(ukparlGetCommittee, {
      ...input,
      committeeId: '11',
      cursor,
    });
    expect(wrongScope.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(wrongScope)).toContain('invalid_cursor');
    expect(requests).toHaveLength(1);
    const next = await runToolContract(ukparlGetCommittee, { ...input, cursor });
    const continued = ukparlGetCommittee.output.parse(next.structuredContent);
    assertRendered(continued, text(next));
    expect(continued.items?.map(reconstruct)).toStrictEqual([third]);
    expect(continued.page).toEqual({ returned: 1, total: 3, hasMore: false });
    expect(requests[1]?.searchParams.get('Skip')).toBe('2');
    expect(requests[1]?.searchParams.has('CommitteeId')).toBe(false);
  });

  it('searches unscoped publications with repeated types and preserves an empty source page', async () => {
    const requests = installCommittees((url) =>
      url.pathname === '/api/PublicationType' ? allPublicationTypes() : page(null),
    );
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      query: 'artificial intelligence',
      publicationTypeIds: ['1', '12'],
    });
    expect(result.isError).not.toBe(true);
    const value = ukparlGetCommittee.output.parse(result.structuredContent);
    assertRendered(value, text(result));
    expect(value).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      sourcePage: { itemsState: 'null' },
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/PublicationType',
      '/api/Publications',
    ]);
    expect(requests[1]?.searchParams.get('SearchTerm')).toBe('artificial intelligence');
    expect(requests[1]?.searchParams.getAll('PublicationTypeIds')).toEqual(['1', '12']);
    expect(requests[1]?.searchParams.has('CommitteeId')).toBe(false);
  });

  it('characterizes accepted neighboring selectors before diagnostic changes', async () => {
    const requests = installCommittees((url) =>
      url.pathname.endsWith('/31') ? { id: 31 } : page([]),
    );
    const detail = await runToolContract(ukparlGetCommittee, {
      mode: 'inquiry',
      businessId: '31',
      committeeId: '',
      limit: undefined,
      cursor: '',
    });
    const global = await runToolContract(ukparlGetCommittee, {
      mode: 'inquiries',
      query: 'ab',
      acceptingEvidence: false,
    });
    expect(detail.isError).not.toBe(true);
    expect(detail.structuredContent).toMatchObject({ found: true, filters: { businessId: '31' } });
    expect(global.isError).not.toBe(true);
    expect(
      JSON.parse(JSON.stringify(ukparlGetCommittee.output.parse(global.structuredContent).filters)),
    ).toStrictEqual({ query: 'ab' });
    expect(requests).toHaveLength(2);
  });
  it.each([
    [{ mode: 'detail' }, 'mode=detail requires committeeId'],
    [{ mode: 'members' }, 'mode=members requires committeeId'],
    [{ mode: 'inquiry', committeeId: '11' }, 'mode=inquiry requires businessId'],
    [{ mode: 'publication', businessId: '31' }, 'mode=publication requires publicationId'],
    [{ mode: 'evidence', evidenceType: 'written' }, 'mode=evidence requires businessId'],
    [
      { mode: 'evidence', businessId: '31' },
      'mode=evidence requires evidenceType=written or evidenceType=oral',
    ],
    [{ mode: 'evidence_detail', evidenceType: 'oral' }, 'mode=evidence_detail requires evidenceId'],
    [
      { mode: 'evidence_detail', evidenceId: '91' },
      'mode=evidence_detail requires evidenceType=written or evidenceType=oral',
    ],
    [
      { mode: 'evidence_document', evidenceType: 'oral' },
      'mode=evidence_document requires evidenceId; supply evidenceId from mode=evidence with the same evidenceType',
    ],
    [
      { mode: 'evidence_document', evidenceId: '91' },
      'mode=evidence_document requires evidenceType=written or evidenceType=oral',
    ],
    [
      { mode: 'evidence_document', evidenceId: '91', evidenceType: 'oral', limit: 1 },
      'limit is unsupported for singular mode=evidence_document; omit limit',
    ],
    [
      { mode: 'evidence_document', evidenceId: '91', evidenceType: 'oral', businessId: '31' },
      'businessId is unsupported for mode=evidence_document; omit businessId or select mode=inquiry, publications or evidence',
    ],
    [
      { mode: 'evidence', businessId: '31', evidenceType: 'oral', evidenceId: '91' },
      'evidenceId is unsupported for mode=evidence; omit evidenceId or select mode=evidence_detail or evidence_document',
    ],
    [
      { mode: 'members', committeeId: '11', house: 'commons' },
      'house is unsupported for mode=members; omit house or select mode=search',
    ],
    [
      { mode: 'search', membership: 'current' },
      'membership is unsupported for mode=search; omit membership or select mode=members',
    ],
    [
      { mode: 'inquiries', query: 'x' },
      'query in mode=inquiries requires at least 2 characters; supply a longer query or omit query',
    ],
    [
      { mode: 'publications', committeeId: '11', query: 'x' },
      'query in mode=publications requires at least 2 characters; supply a longer query or omit query',
    ],
    [
      { mode: 'publication', publicationId: '51', limit: 1 },
      'limit is unsupported for singular mode=publication; omit limit',
    ],
    [
      { mode: 'evidence_detail', evidenceId: '91', evidenceType: 'oral', cursor: 'x' },
      'cursor is unsupported for singular mode=evidence_detail; omit cursor',
    ],
    [
      { mode: 'search', status: 'Open' },
      'status="Open" is incompatible with mode=search; use Current, Former or All',
    ],
    [
      { mode: 'inquiries', status: 'Current' },
      'status="Current" is incompatible with mode=inquiries; use Open or Closed',
    ],
    [
      { mode: 'inquiries', sortOrder: 'ResponseDateAscending' },
      'sortOrder="ResponseDateAscending" is incompatible with mode=inquiries; use DateOpenedNewest, DateOpenedOldest, PublicationDateAscending or PublicationDateDescending',
    ],
    [
      { mode: 'publications', committeeId: '11', sortOrder: 'DateOpenedNewest' },
      'sortOrder="DateOpenedNewest" is incompatible with mode=publications; use PublicationDateAscending, PublicationDateDescending, ResponseDateAscending or ResponseDateDescending',
    ],
  ] as const)(
    'names the committee diagnostic and concrete repair for %j',
    async (input, message) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, input);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(message),
          data: {
            reason: 'invalid_mode_arguments',
            recovery: {
              hint: 'Repeat ukparl_get_committee using only the fields documented for the selected mode.',
            },
          },
        },
      });
      expect(text(result)).toContain(message);
      expect(text(result)).toContain('invalid_mode_arguments');
      expect(text(result)).toContain('fields documented for the selected mode');
      expect(requests).toHaveLength(0);
    },
  );
  it('reports all committee conflicts in deterministic order', async () => {
    const requests = installCommittees(() => page([]));
    const input = {
      mode: 'evidence_detail',
      committeeId: '11',
      businessId: '31',
      query: 'x',
      limit: 1,
      cursor: 'x',
    } as const;
    const expected =
      'mode=evidence_detail requires evidenceId; supply evidenceId from mode=evidence with the same evidenceType. mode=evidence_detail requires evidenceType=written or evidenceType=oral; select the evidence namespace. query is unsupported for mode=evidence_detail; omit query or select mode=search, inquiries or publications. committeeId is unsupported for mode=evidence_detail; omit committeeId or select mode=detail, members, inquiries or publications. businessId is unsupported for mode=evidence_detail; omit businessId or select mode=inquiry, publications or evidence. cursor is unsupported for singular mode=evidence_detail; omit cursor. limit is unsupported for singular mode=evidence_detail; omit limit.';
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.structuredContent).toMatchObject({
      error: { message: expected, data: { reason: 'invalid_mode_arguments' } },
    });
    expect(text(result)).toContain(expected);
    expect(requests).toHaveLength(0);
  });
  it('passes exact business filters globally and drops a false acceptingEvidence, which the source ignores', async () => {
    const requests = installCommittees(() => page([{ id: 31, type: { id: 2, isInquiry: false } }]));
    const input = {
      mode: 'inquiries',
      status: 'Open',
      acceptingEvidence: false,
      openedFrom: '2026-01-01',
      openedTo: '2026-10-01',
      sortOrder: 'DateOpenedNewest',
    } as const;
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.isError).not.toBe(true);
    expect([...requests[0]!.searchParams]).toEqual([
      ['Status', 'Open'],
      ['DateFrom', '2026-01-01'],
      ['DateTo', '2026-10-01'],
      ['SortOrder', 'DateOpenedNewest'],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '10'],
    ]);
    const output = ukparlGetCommittee.output.parse(result.structuredContent);
    expect(JSON.parse(JSON.stringify(output.filters))).toEqual({
      status: 'Open',
      openedFrom: '2026-01-01',
      openedTo: '2026-10-01',
      sortOrder: 'DateOpenedNewest',
    });
    expect(reconstruct(output.items![0]!)).toEqual({ id: 31, type: { id: 2, isInquiry: false } });
    assertRendered(output, text(result));
  });
  it('serializes publication IDs repeatedly and retains ordered source results', async () => {
    const requests = installCommittees((url) =>
      url.pathname === '/api/PublicationType'
        ? allPublicationTypes()
        : page([
            { id: 52, publicationStartDate: null },
            { id: 51, publicationStartDate: null },
          ]),
    );
    const input = {
      mode: 'publications',
      committeeId: '11',
      publicationTypeIds: ['001', '2'],
      publishedFrom: '2026-01-01',
      publishedTo: '2026-10-01',
      sortOrder: 'ResponseDateDescending',
    } as const;
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.isError).not.toBe(true);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/PublicationType',
      '/api/Publications',
    ]);
    expect([...requests[1]!.searchParams]).toEqual([
      ['CommitteeId', '11'],
      ['SortOrder', 'ResponseDateDescending'],
      ['PublicationTypeIds', '1'],
      ['PublicationTypeIds', '2'],
      ['StartDate', '2026-01-01'],
      ['EndDate', '2026-10-01'],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '10'],
    ]);
    const output = ukparlGetCommittee.output.parse(result.structuredContent);
    expect(output.items!.map((item) => item.recordId)).toEqual(['52', '51']);
    expect(output.filters).toMatchObject({ publicationTypeIds: ['1', '2'] });
    assertRendered(output, text(result));
  });
  it.each(['Current', 'Former', 'All'])(
    'passes committee search status %s without inferring a complement',
    async (status) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, { status });
      expect(result.isError).not.toBe(true);
      expect(requests[0]!.searchParams.get('CommitteeStatus')).toBe(status);
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output.filters).toMatchObject({ status });
      assertRendered(output, text(result));
    },
  );
  it.each([
    ['inquiries', 'DateOpenedNewest'],
    ['inquiries', 'DateOpenedOldest'],
    ['inquiries', 'PublicationDateAscending'],
    ['inquiries', 'PublicationDateDescending'],
    ['publications', 'PublicationDateAscending'],
    ['publications', 'PublicationDateDescending'],
    ['publications', 'ResponseDateAscending'],
    ['publications', 'ResponseDateDescending'],
  ] as const)('passes %s ordering %s unchanged, including source ties', async (mode, sortOrder) => {
    const raw = [{ id: 32 }, { id: 31 }, { id: 33 }];
    const requests = installCommittees(() => page(raw));
    const result = await runToolContract(ukparlGetCommittee, {
      mode,
      committeeId: '11',
      sortOrder,
    });
    expect(result.isError).not.toBe(true);
    expect(requests[0]!.searchParams.get('SortOrder')).toBe(sortOrder);
    const output = ukparlGetCommittee.output.parse(result.structuredContent);
    expect(output.items!.map(reconstruct)).toStrictEqual(raw);
    assertRendered(output, text(result));
  });
  it.each([
    [true, 'true'],
    [false, null],
  ] as const)(
    'sends acceptingEvidence=%s as %s beside source Open/Closed states',
    async (acceptingEvidence, sent) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, {
        mode: 'inquiries',
        status: 'Closed',
        acceptingEvidence,
      });
      expect(result.isError).not.toBe(true);
      expect(requests[0]!.searchParams.get('CurrentlyAcceptingEvidence')).toBe(sent);
      expect(requests[0]!.searchParams.get('Status')).toBe('Closed');
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output.filters?.acceptingEvidence).toBe(acceptingEvidence || undefined);
      assertRendered(output, text(result));
    },
  );

  it('treats acceptingEvidence=false exactly as omitted: echo, source URL and both cursors', async () => {
    const requests = installCommittees((url) =>
      page(Number(url.searchParams.get('Skip')) === 0 ? [{ id: 31 }] : [{ id: 32 }], 2),
    );
    const base = { mode: 'inquiries', status: 'Open', limit: 1 } as const;
    const run = (extra: object) => runToolContract(ukparlGetCommittee, { ...base, ...extra });
    const [withFalse, omitted] = [await run({ acceptingEvidence: false }), await run({})];
    const echo = (result: Result) => {
      const {
        filters,
        source,
        page: collection,
      } = ukparlGetCommittee.output.parse(result.structuredContent);
      return {
        filters: JSON.parse(JSON.stringify(filters)),
        url: source?.url,
        applied: (result.structuredContent as { applied?: unknown }).applied,
        nextCursor: collection?.nextCursor,
      };
    };
    expect(echo(withFalse)).toStrictEqual(echo(omitted));
    expect(echo(withFalse).filters).toStrictEqual({ status: 'Open' });
    expect(echo(withFalse).url).not.toContain('CurrentlyAcceptingEvidence');
    for (const [minted, followed] of [
      [withFalse, {}],
      [omitted, { acceptingEvidence: false }],
    ] as const) {
      const next = await run({ ...followed, cursor: echo(minted).nextCursor });
      expect(next.isError).not.toBe(true);
      expect(
        ukparlGetCommittee.output.parse(next.structuredContent).items!.map(reconstruct),
      ).toStrictEqual([{ id: 32 }]);
    }
    const accepting = await run({ acceptingEvidence: true, cursor: echo(omitted).nextCursor });
    expect(accepting.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '0', '1', '1']);
  });
  it('omits blank new selectors and preserves existing source defaults', async () => {
    const requests = installCommittees(() => page([]));
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      committeeId: '11',
      status: ' ',
      openedFrom: '',
      openedTo: '',
      sortOrder: '',
      publishedFrom: '',
      publishedTo: '',
      publicationTypeIds: [],
    });
    expect(result.isError).not.toBe(true);
    expect([...requests[0]!.searchParams]).toEqual([
      ['CommitteeId', '11'],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '10'],
    ]);
    expect(
      JSON.parse(JSON.stringify(ukparlGetCommittee.output.parse(result.structuredContent).filters)),
    ).toEqual({ committeeId: '11' });
  });
  it.each([
    { mode: 'search', status: 'Open' },
    { mode: 'search', sortOrder: 'DateOpenedNewest' },
    { mode: 'inquiries', status: 'Current' },
    { mode: 'inquiries', sortOrder: 'ResponseDateAscending' },
    { mode: 'inquiries', publishedFrom: '2026-01-01' },
    { mode: 'inquiries', publicationTypeIds: ['1'] },
    { mode: 'publications', committeeId: '11', sortOrder: 'DateOpenedNewest' },
    { mode: 'publications', committeeId: '11', openedTo: '2026-01-01' },
    { mode: 'publications', committeeId: '11', acceptingEvidence: false },
    { mode: 'evidence', businessId: '31', evidenceType: 'written', status: 'Open' },
    {
      mode: 'evidence_detail',
      evidenceId: '91',
      evidenceType: 'oral',
      sortOrder: 'PublicationDateAscending',
    },
    { mode: 'detail', committeeId: '11', publishedTo: '2026-01-01' },
  ] as const)(
    'rejects new wrong-mode selections %j with declared recovery before I/O',
    async (input) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, input);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'invalid_mode_arguments',
            recovery: { hint: expect.stringContaining('fields documented') },
          },
        },
      });
      expect(text(result)).toContain('invalid_mode_arguments');
      expect(text(result)).toContain('fields documented');
      expect(requests).toHaveLength(0);
    },
  );
  it.each([
    { mode: 'inquiries', openedFrom: '2026-02-01', openedTo: '2026-01-01' },
    {
      mode: 'publications',
      committeeId: '11',
      publishedFrom: '2026-02-01',
      publishedTo: '2026-01-01',
    },
  ] as const)(
    'rejects reversed date ranges %j with declared recovery before I/O',
    async (input) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, input);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'invalid_date_range',
            recovery: { hint: expect.stringContaining('starting date') },
          },
        },
      });
      expect(text(result)).toContain('invalid_date_range');
      expect(text(result)).toContain('starting date');
      expect(requests).toHaveLength(0);
    },
  );
  it.each([
    { mode: 'inquiries', openedFrom: '2026-02-30' },
    { mode: 'inquiries', openedTo: '2026-1-01' },
    { mode: 'inquiries', acceptingEvidence: 'not-a-boolean' },
    { mode: 'publications', committeeId: '11', publishedFrom: '2025-02-29' },
    { mode: 'publications', committeeId: '11', publishedTo: '2026-04-31' },
    { mode: 'publications', committeeId: '11', publicationTypeIds: ['0'] },
    { mode: 'publications', committeeId: '11', publicationTypeIds: ['1', '2147483648'] },
    { mode: 'publications', committeeId: '11', publicationTypeIds: ['1&PublicationTypeIds=2'] },
    { mode: 'publications', committeeId: '11', publicationTypeIds: [1.1] },
  ])('rejects malformed source filter %j before I/O', async (input) => {
    const requests = installCommittees(() => page([]));
    const result = await runToolContract(
      ukparlGetCommittee,
      Object.fromEntries(Object.entries(input)),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toHaveLength(0);
  });
  it.each([
    [{ mode: 'inquiries', acceptingEvidence: 'true' }, 'CurrentlyAcceptingEvidence', 'true', false],
    [{ mode: 'inquiries', acceptingEvidence: 'false' }, 'CurrentlyAcceptingEvidence', null, false],
    [
      { mode: 'publications', committeeId: '11', publicationTypeIds: [1] },
      'PublicationTypeIds',
      '1',
      true,
    ],
  ] as const)(
    'retains string-boolean and framework representation repair for %j',
    async (input, key, expected, repairedByFramework) => {
      if (repairedByFramework)
        expect(ukparlGetCommittee.input.safeParse(input).success).toBe(false);
      const requests = installCommittees((url) =>
        url.pathname === '/api/PublicationType' ? allPublicationTypes() : page([]),
      );
      const result = await runToolContract(
        ukparlGetCommittee,
        Object.fromEntries(Object.entries(input)),
      );
      expect(result.isError).not.toBe(true);
      const queryReq = requests.find((url) => url.pathname !== '/api/PublicationType')!;
      expect(queryReq.searchParams.get(key)).toBe(expected);
      assertRendered(ukparlGetCommittee.output.parse(result.structuredContent), text(result));
    },
  );
  it.each([
    { mode: 'search', status: 'Former' },
    {
      mode: 'inquiries',
      acceptingEvidence: true,
      status: 'Open',
      openedFrom: '2026-01-01',
      openedTo: '2026-10-01',
      sortOrder: 'DateOpenedNewest',
    },
    {
      mode: 'publications',
      committeeId: '11',
      publicationTypeIds: ['1', '2'],
      publishedFrom: '2026-01-01',
      publishedTo: '2026-10-01',
      sortOrder: 'ResponseDateDescending',
    },
  ] as const)(
    'binds every new selection %j to collection continuation and retains source paging',
    async (input) => {
      const requests = installCommittees((url) =>
        url.pathname === '/api/PublicationType'
          ? allPublicationTypes()
          : page(
              Number(url.searchParams.get('Skip')) === 0 ? [{ id: 31 }] : [],
              Number(url.searchParams.get('Skip')) === 0 ? 2 : 1,
            ),
      );
      const first = await runToolContract(ukparlGetCommittee, { ...input, limit: 1 });
      expect(first.isError).not.toBe(true);
      const cursor = ukparlGetCommittee.output.parse(first.structuredContent).page!.nextCursor!;
      for (const [key, value] of Object.entries(input)) {
        if (key === 'mode' || key === 'committeeId') continue;
        const changed =
          key === 'sortOrder'
            ? 'PublicationDateAscending'
            : typeof value === 'boolean'
              ? !value
              : Array.isArray(value)
                ? ['3']
                : key === 'status'
                  ? value === 'Open'
                    ? 'Closed'
                    : 'Current'
                  : key.endsWith('From')
                    ? '2026-02-01'
                    : '2026-09-01';
        const invalid = await runToolContract(ukparlGetCommittee, {
          ...input,
          [key]: changed,
          limit: 1,
          cursor,
        });
        expect(invalid.structuredContent).toMatchObject({
          error: { data: { reason: 'invalid_cursor' } },
        });
        expect(text(invalid)).toContain('invalid_cursor');
      }
      const expectedFirstCount = input.mode === 'publications' ? 2 : 1;
      expect(requests).toHaveLength(expectedFirstCount);
      const past = await runToolContract(ukparlGetCommittee, { ...input, limit: 1, cursor });
      expect(past.structuredContent).toMatchObject({
        items: [],
        page: { returned: 0, total: 1, hasMore: false },
        sourcePage: { itemsState: 'present' },
      });
      expect(requests.at(-1)!.searchParams.get('Skip')).toBe('1');
      assertRendered(ukparlGetCommittee.output.parse(past.structuredContent), text(past));
    },
  );
  it.each([
    { mode: 'search', status: 'Former' },
    {
      mode: 'inquiries',
      acceptingEvidence: true,
      status: 'Open',
      openedFrom: '2026-01-01',
      openedTo: '2026-10-01',
      sortOrder: 'DateOpenedNewest',
    },
    {
      mode: 'publications',
      committeeId: '11',
      publicationTypeIds: ['1', '2'],
      publishedFrom: '2026-01-01',
      publishedTo: '2026-10-01',
      sortOrder: 'ResponseDateDescending',
    },
  ] as const)('binds every new selection %j to recursive content continuation', async (input) => {
    const field =
      input.mode === 'search' ? 'name' : input.mode === 'inquiries' ? 'title' : 'description';
    installCommittees((url) =>
      url.pathname === '/api/PublicationType'
        ? allPublicationTypes()
        : page([{ id: 31, [field]: '<p>Preserved Ω</p> '.repeat(2000) }]),
    );
    const first = await runToolContract(ukparlGetCommittee, { ...input, limit: 1 });
    expect(first.isError).not.toBe(true);
    const output = ukparlGetCommittee.output.parse(first.structuredContent);
    expect(output.delivery).toBe('outline');
    const contentCursor = output.contentPage!.entries![0]!.contentCursor;
    for (const [key, value] of Object.entries(input)) {
      if (key === 'mode' || key === 'committeeId') continue;
      const changed =
        key === 'sortOrder'
          ? 'PublicationDateAscending'
          : typeof value === 'boolean'
            ? !value
            : Array.isArray(value)
              ? ['3']
              : key === 'status'
                ? value === 'Open'
                  ? 'Closed'
                  : 'Current'
                : key.endsWith('From')
                  ? '2026-02-01'
                  : '2026-09-01';
      const invalid = await runToolContract(ukparlGetCommittee, {
        ...input,
        [key]: changed,
        limit: 1,
        contentCursor,
      });
      expect(invalid.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'invalid_cursor',
            recovery: { hint: expect.stringContaining('unchanged filters') },
          },
        },
      });
      expect(text(invalid)).toContain('invalid_cursor');
    }
  });
  it.each(['written', 'oral'] as const)(
    'preserves null %s evidence collections and rejects operational/schema failures',
    async (evidenceType) => {
      const requests = installCommittees((url) =>
        url.pathname.endsWith('/91')
          ? Response.json({ id: 'invalid' })
          : url.pathname.endsWith('/92')
            ? new Response('unavailable', { status: 403 })
            : url.searchParams.get('CommitteeBusinessId') === '32'
              ? new Response('missing endpoint', { status: 404 })
              : page(null),
      );
      const empty = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence',
        evidenceType,
        businessId: '31',
      });
      expect(empty.isError).not.toBe(true);
      expect(empty.structuredContent).toMatchObject({
        items: [],
        sourcePage: { itemsState: 'null' },
        page: { total: 0, returned: 0 },
      });
      assertRendered(ukparlGetCommittee.output.parse(empty.structuredContent), text(empty));
      const schemaFailure = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence_detail',
        evidenceType,
        evidenceId: '91',
      });
      expect(schemaFailure.isError).toBe(true);
      expect(schemaFailure.structuredContent).not.toHaveProperty('found');
      const forbidden = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence_detail',
        evidenceType,
        evidenceId: '92',
      });
      expect(forbidden.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'http_forbidden',
            recovery: { hint: expect.stringContaining('ukparl_get_committee') },
          },
        },
      });
      expect(text(forbidden)).toContain('http_forbidden');
      const missingEndpoint = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence',
        evidenceType,
        businessId: '32',
      });
      expect(missingEndpoint.isError).toBe(true);
      expect(missingEndpoint.structuredContent).not.toHaveProperty('found');
      expect(requests).toHaveLength(4);
    },
  );
  it.each(['written', 'oral'] as const)(
    'retrieves complete %s evidence list/detail through both surfaces',
    async (evidenceType) => {
      const raw = htmlEvidence(evidenceType);
      const route = evidenceType === 'written' ? 'WrittenEvidence' : 'OralEvidence';
      const requests = installCommittees((url) =>
        url.pathname.endsWith('/91') ? raw : page([raw]),
      );
      // Written list items omit the committee and business repeated on every row; oral keep theirs.
      const listed =
        evidenceType === 'written' ? without(raw, 'committees', 'committeeBusiness') : raw;
      for (const [input, expected] of [
        [{ mode: 'evidence', evidenceType, businessId: '31' }, listed],
        [{ mode: 'evidence_detail', evidenceType, evidenceId: '91' }, raw],
      ] as const) {
        const result = await runToolContract(ukparlGetCommittee, input);
        expect(result.isError).not.toBe(true);
        const output = ukparlGetCommittee.output.parse({
          ...((await retrieve(input, result)) as object),
          delivery: 'full',
        });
        const record = output.record ?? output.items![0]!;
        expect(record.recordType).toBe(`${evidenceType}_evidence`);
        expect(reconstruct(record)).toStrictEqual(expected);
      }
      expect(requests.map((url) => url.pathname)).toEqual([`/api/${route}`, `/api/${route}/91`]);
      expect([...requests[0]!.searchParams]).toEqual([
        ['CommitteeBusinessId', '31'],
        ['ShowOnWebsiteOnly', 'true'],
        ['Skip', '0'],
        ['Take', '10'],
      ]);
      expect([...requests.at(-1)!.searchParams]).toEqual([['showOnWebsiteOnly', 'true']]);
    },
  );
  it.each(['written', 'oral'] as const)(
    'preserves sparse/null %s evidence and namespace-specific misses',
    async (evidenceType) => {
      const raw = { id: 91, witnesses: null, document: null, committees: [] };
      const requests = installCommittees((url) =>
        url.pathname.endsWith('/999') ? new Response('missing', { status: 404 }) : raw,
      );
      const result = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence_detail',
        evidenceType,
        evidenceId: '91',
      });
      expect(result.isError).not.toBe(true);
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(reconstruct(output.record!)).toStrictEqual(raw);
      assertRendered(output, text(result));
      const missing = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence_detail',
        evidenceType,
        evidenceId: '999',
      });
      expect(missing.isError).not.toBe(true);
      expect(missing.structuredContent).toMatchObject({ found: false });
      expect(text(missing)).toContain('evidence mode');
      expect(requests).toHaveLength(2);
    },
  );
  it('binds evidence collection/content cursors to type and IDs and reconstructs nested oversized content', async () => {
    const raw = {
      ...evidence('written'),
      anonymousWitnessText: 'Source HTML <p>Ω</p> '.repeat(4000),
    };
    const requests = installCommittees((url) =>
      page(Number(url.searchParams.get('Skip')) === 0 ? [raw] : [], 1),
    );
    const input = {
      mode: 'evidence',
      evidenceType: 'written',
      businessId: '31',
      limit: 1,
    } as const;
    const first = await runToolContract(ukparlGetCommittee, input);
    const output = ukparlGetCommittee.output.parse({
      ...((await retrieve(input, first)) as object),
      delivery: 'full',
    });
    expect(reconstruct(output.items![0]!)).toStrictEqual(
      without(raw, 'committees', 'committeeBusiness'),
    );
    const contentCursor = ukparlGetCommittee.output.parse(first.structuredContent).contentPage!
      .entries![0]!.contentCursor;
    const before = requests.length;
    for (const change of [{ evidenceType: 'oral' }, { businessId: '32' }, { limit: 2 }]) {
      const result = await runToolContract(ukparlGetCommittee, {
        ...input,
        ...change,
        contentCursor,
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(result)).toContain('invalid_cursor');
    }
    // Content continuations re-read the selected source before delivery validates their binding.
    expect(requests).toHaveLength(before + 3);
  });
  it.each(['written', 'oral'] as const)(
    'handles %s evidence cap, empty and past-end pages without losing source metadata',
    async (evidenceType) => {
      let empty = false;
      const requests = installCommittees((url) =>
        page(
          empty || Number(url.searchParams.get('Skip')) > 0 ? [] : [{ id: 91 }],
          empty ? 0 : Number(url.searchParams.get('Skip')) > 0 ? 1 : 2,
        ),
      );
      const input = { mode: 'evidence', evidenceType, businessId: '31', limit: 1 } as const;
      const first = await runToolContract(ukparlGetCommittee, input);
      const cursor = ukparlGetCommittee.output.parse(first.structuredContent).page!.nextCursor!;
      const past = await runToolContract(ukparlGetCommittee, { ...input, cursor });
      expect(past.structuredContent).toMatchObject({
        items: [],
        page: { returned: 0, total: 1, hasMore: false },
        sourcePage: { itemsState: 'present' },
      });
      assertRendered(ukparlGetCommittee.output.parse(past.structuredContent), text(past));
      const before = requests.length;
      const rebound = await runToolContract(ukparlGetCommittee, {
        ...input,
        evidenceType: evidenceType === 'oral' ? 'written' : 'oral',
        cursor,
      });
      expect(rebound.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(requests).toHaveLength(before);
      empty = true;
      const evidenceCap = evidenceType === 'written' ? 400 : 200;
      const capped = await runToolContract(ukparlGetCommittee, {
        ...input,
        limit: evidenceCap + 1,
      });
      expect(capped.structuredContent).toMatchObject({
        requestedLimit: evidenceCap + 1,
        cap: evidenceCap,
        items: [],
        page: { total: 0, returned: 0 },
      });
      expect(text(capped)).toContain(
        `Requested limit ${evidenceCap + 1} is capped at ${evidenceCap}.`,
      );
      expect(requests.at(-1)!.searchParams.get('Take')).toBe(String(evidenceCap));
    },
  );
  it.each([
    ['written', 'WrittenEvidence'],
    ['oral', 'OralEvidence'],
  ] as const)(
    'returns the %s record plus its verbatim Html rendition on both surfaces',
    async (evidenceType, route) => {
      const html = '<html><body><p class="q">“Evidence” Ω 🏛️ \\ `x`</p>\r\n</body></html>';
      const raw = htmlEvidence(evidenceType);
      const requests = installCommittees((url) =>
        url.pathname.endsWith('/Document/Html') ? documentEnvelope(html) : raw,
      );
      const input = { mode: 'evidence_document', evidenceType, evidenceId: '91' } as const;
      const result = await runToolContract(ukparlGetCommittee, input);
      const output = ukparlGetCommittee.output.parse({
        ...((await retrieve(input, result)) as object),
        delivery: 'full',
      });
      expect(output).toMatchObject({ mode: 'evidence_document', found: true, documentHtml: html });
      expect(reconstruct(output.record!)).toStrictEqual(raw);
      expect(output.documentSource?.url).toBe(
        `https://committees-api.parliament.uk/api/${route}/91/Document/Html?showOnWebsiteOnly=true`,
      );
      expect(requests.map((url) => url.pathname)).toEqual([
        `/api/${route}/91`,
        `/api/${route}/91/Document/Html`,
      ]);
      expect(text(result)).not.toContain('No Html rendition is published');
    },
  );

  it('reconstructs a 179,287-byte oral transcript through content continuation on both surfaces', async () => {
    const html = transcript(179_287);
    const raw = htmlEvidence('oral');
    const requests = installCommittees((url) =>
      url.pathname.endsWith('/Document/Html') ? documentEnvelope(html) : raw,
    );
    const input = { mode: 'evidence_document', evidenceType: 'oral', evidenceId: '91' } as const;
    const first = await runToolContract(ukparlGetCommittee, input);
    expect(ukparlGetCommittee.output.parse(first.structuredContent).delivery).toBe('outline');
    const decoded = ukparlGetCommittee.output.parse({
      ...((await retrieve(input, first)) as object),
      delivery: 'full',
    });
    expect(decoded.documentHtml).toBe(html);
    expect(Buffer.byteLength(decoded.documentHtml!)).toBe(179_287);
    expect(reconstruct(decoded.record!)).toStrictEqual(raw);
    expect(requests.length).toBeGreaterThan(4);
    expect(
      requests.every((url) =>
        ['/api/OralEvidence/91', '/api/OralEvidence/91/Document/Html'].includes(url.pathname),
      ),
    ).toBe(true);
  });

  it.each([
    ['lists no Html rendition', () => evidence('written'), () => documentEnvelope('unused'), 1],
    [
      'gets a document 404',
      () => htmlEvidence('written'),
      () => new Response(null, { status: 404 }),
      2,
    ],
  ] as const)(
    'keeps found: true with a notice when the record %s',
    async (_, record, document, expectedRequests) => {
      const raw = record();
      const requests = installCommittees((url) =>
        url.pathname.endsWith('/Document/Html') ? document() : raw,
      );
      const result = await runToolContract(ukparlGetCommittee, {
        mode: 'evidence_document',
        evidenceType: 'written',
        evidenceId: '91',
      });
      expect(result.isError).not.toBe(true);
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output).toMatchObject({ found: true });
      expect(output).not.toHaveProperty('documentHtml');
      expect(output).not.toHaveProperty('documentSource');
      expect(reconstruct(output.record!)).toStrictEqual(raw);
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('No Html rendition is published for this evidence.'),
      });
      expect(text(result)).toContain('No Html rendition is published for this evidence.');
      assertRendered(output, text(result));
      expect(requests).toHaveLength(expectedRequests);
    },
  );

  it('returns found: false for a missing evidence record without a document request', async () => {
    const requests = installCommittees(() => new Response('missing', { status: 404 }));
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'evidence_document',
      evidenceType: 'oral',
      evidenceId: '999',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ found: false });
    expect(result.structuredContent).not.toHaveProperty('documentHtml');
    expect(text(result)).toContain('evidence mode');
    expect(requests.map((url) => url.pathname)).toEqual(['/api/OralEvidence/999']);
  });

  it('fails a stalled document read as call_deadline_exceeded, never found: true without it', async () => {
    vi.useFakeTimers();
    const { initParliamentHttp } = await import(
      '@/services/parliament-http/parliament-http-service.js'
    );
    const { initCommittees } = await import('@/services/committees/committees-service.js');
    const record = htmlEvidence('written');
    const paths: string[] = [];
    initParliamentHttp({
      exchange: async (url, _timeoutMs, _ctx, signal) => {
        paths.push(url.pathname);
        if (!url.pathname.endsWith('/Document/Html')) return Response.json(record);
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    });
    initCommittees();
    const pending = runToolContract(ukparlGetCommittee, {
      mode: 'evidence_document',
      evidenceType: 'written',
      evidenceId: '91',
    });
    await vi.advanceTimersByTimeAsync(45_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('found');
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.Timeout, data: { reason: 'call_deadline_exceeded' } },
    });
    expect(text(result)).toContain('call_deadline_exceeded');
    expect(text(result)).not.toContain('No Html rendition is published');
    expect(paths).toEqual(['/api/WrittenEvidence/91', '/api/WrittenEvidence/91/Document/Html']);
  });

  it('fails a document 5xx with http_server_error on both surfaces, never found: false', async () => {
    vi.useFakeTimers();
    const requests = installCommittees((url) =>
      url.pathname.endsWith('/Document/Html')
        ? new Response('PRIVATE UPSTREAM BODY', { status: 500 })
        : htmlEvidence('written'),
    );
    const pending = runToolContract(ukparlGetCommittee, {
      mode: 'evidence_document',
      evidenceType: 'written',
      evidenceId: '91',
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('found');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'http_server_error',
          recovery: { hint: expect.stringContaining('ukparl_get_committee') },
        },
      },
    });
    expect(text(result)).toContain('http_server_error');
    expect(text(result)).not.toContain('PRIVATE UPSTREAM BODY');
    expect(requests.filter((url) => url.pathname.endsWith('/Document/Html'))).toHaveLength(3);
  });

  it('fails a malformed document envelope as a contract mismatch on both surfaces', async () => {
    const requests = installCommittees((url) =>
      url.pathname.endsWith('/Document/Html')
        ? documentEnvelope('', 'not base64!')
        : htmlEvidence('written'),
    );
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'evidence_document',
      evidenceType: 'written',
      evidenceId: '91',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('found');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      },
    });
    expect(text(result)).toContain('not canonical base64');
    expect(requests).toHaveLength(2);
  });

  it('binds content cursors to evidence_detail or evidence_document, never both', async () => {
    const raw = {
      ...htmlEvidence('written'),
      anonymousWitnessText: 'Source HTML <p>Ω</p> '.repeat(4000),
    };
    installCommittees((url) =>
      url.pathname.endsWith('/Document/Html') ? documentEnvelope('<p>short</p>') : raw,
    );
    const selection = { evidenceType: 'written', evidenceId: '91' } as const;
    const cursorFor = async (mode: 'evidence_detail' | 'evidence_document') => {
      const result = await runToolContract(ukparlGetCommittee, { mode, ...selection });
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output.delivery).toBe('outline');
      return output.contentPage!.entries![0]!.contentCursor;
    };
    for (const [minted, followed] of [
      ['evidence_detail', 'evidence_document'],
      ['evidence_document', 'evidence_detail'],
    ] as const) {
      const contentCursor = await cursorFor(minted);
      const same = await runToolContract(ukparlGetCommittee, {
        mode: minted,
        ...selection,
        contentCursor,
      });
      expect(same.isError).not.toBe(true);
      const crossed = await runToolContract(ukparlGetCommittee, {
        mode: followed,
        ...selection,
        contentCursor,
      });
      expect(crossed.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(crossed)).toContain('invalid_cursor');
    }
  });

  it('characterizes sparse publication null and omitted document metadata on both surfaces', async () => {
    const raw = {
      id: 51,
      documents: [{ documentId: 61, files: [{ url: null }] }],
      businesses: null,
    };
    installCommittees(() => raw);
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'publication',
      publicationId: '51',
    });
    const output = ukparlGetCommittee.output.parse(result.structuredContent);
    expect(reconstruct(output.record!)).toStrictEqual(raw);
    assertRendered(output, text(result));
  });
  it.each([
    ['detail', { committeeId: '0011' }, '/api/Committees/11', committeeDetail()],
    ['inquiry', { businessId: '0031' }, '/api/CommitteeBusiness/31', businessDetail()],
    ['publication', { publicationId: '0051' }, '/api/Publications/51', publication()],
  ] as const)(
    'returns complete %s detail on both surfaces and never reads evidence documents',
    async (mode, selection, path, raw) => {
      const requests = installCommittees(() => raw);
      const result = await runToolContract(ukparlGetCommittee, { mode, ...selection });
      const decoded = await retrieve({ mode, ...selection }, result);
      const payload = ukparlGetCommittee.output.parse({ ...(decoded as object), delivery: 'full' });
      expect(payload.found).toBe(true);
      expect(reconstruct(payload.record!)).toStrictEqual(raw);
      expect(requests.every((url) => url.pathname === path)).toBe(true);
      expect([...requests[0]!.searchParams]).toEqual([['showOnWebsiteOnly', 'true']]);
      const access =
        'Only mode=evidence_document downloads a file: the evidence Html rendition, verbatim, without text extraction.';
      expect(result.structuredContent).toMatchObject({
        applied: { mode, showOnWebsiteOnly: true },
        notice: expect.stringContaining(access),
      });
      expect(text(result)).toContain(access);
    },
  );

  it.each([
    ['joint', 'Joint'],
    [' HOUSE OF COMMONS ', 'Commons'],
    ['House of Lords', 'Lords'],
  ])('normalizes House %s without conflating Joint', async (house, upstream) => {
    const requests = installCommittees(() =>
      page([{ id: 11, house: upstream, name: 'Synthetic “name”\n```' }]),
    );
    const result = await runToolContract(ukparlGetCommittee, {
      house,
      query: '  Synthetic  ',
      committeeId: '',
      cursor: '',
      contentCursor: '',
    });
    expect(result.isError).not.toBe(true);
    const output = ukparlGetCommittee.output.parse(result.structuredContent);
    expect(JSON.parse(JSON.stringify(output.filters))).toStrictEqual({
      query: 'Synthetic',
      house: upstream!.toLowerCase(),
    });
    expect([...requests[0]!.searchParams]).toEqual([
      ['SearchTerm', 'Synthetic'],
      ['House', upstream],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '10'],
    ]);
    assertRendered(output, text(result));
  });

  it.each(['all', 'current', 'former'] as const)(
    'retains %s membership namespaces and all role periods on both surfaces',
    async (membershipSelector) => {
      installCommittees(() => page([membership()]));
      const result = await runToolContract(ukparlGetCommittee, {
        mode: 'members',
        committeeId: '11',
        membership: membershipSelector,
      });
      expect(result.isError).not.toBe(true);
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output.items?.[0]).toMatchObject({ recordId: '71', memberId: '99' });
      expect(reconstruct(output.items![0]!)).toStrictEqual(membership());
      assertRendered(output, text(result));
      expect(result.structuredContent).toMatchObject({
        applied: {
          membershipStatus:
            membershipSelector === 'all'
              ? 'All'
              : membershipSelector === 'current'
                ? 'Current'
                : 'Former',
        },
      });
    },
  );

  it.each(['inquiries', 'publications'] as const)(
    'preserves every business/publication type in %s',
    async (mode) => {
      const raw = mode === 'inquiries' ? business() : publication();
      const requests = installCommittees(() => page([raw]));
      const input = {
        mode,
        committeeId: '11',
        query: 'work',
        ...(mode === 'publications' ? { businessId: '31' } : {}),
      };
      const result = await runToolContract(ukparlGetCommittee, input);
      const payload = ukparlGetCommittee.output.parse({
        ...((await retrieve(input, result)) as object),
        delivery: 'full',
      });
      // Publication rows omit the committee every row repeats; mode=publication keeps it.
      expect(reconstruct(payload.items![0]!)).toStrictEqual(
        mode === 'publications' ? without(raw, 'committee') : raw,
      );
      expect(requests[0]!.searchParams.has('PublicationType')).toBe(false);
      expect(requests[0]!.searchParams.has('IsInquiry')).toBe(false);
    },
  );

  it('defaults membership to All and search omits absent filters', async () => {
    const requests = installCommittees(() => page([]));
    await runToolContract(ukparlGetCommittee, {});
    const members = await runToolContract(ukparlGetCommittee, {
      mode: 'members',
      committeeId: '11',
    });
    expect([...requests[0]!.searchParams]).toEqual([
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '0'],
      ['Take', '10'],
    ]);
    expect(requests[1]!.searchParams.get('MembershipStatus')).toBe('All');
    expect(members.structuredContent).toMatchObject({
      filters: { membership: 'all' },
      applied: { membershipStatus: 'All' },
    });
  });

  it.each([
    { mode: 'evidence', businessId: '31' },
    { mode: 'evidence', evidenceType: 'written' },
    { mode: 'evidence', evidenceType: 'written', businessId: '31', committeeId: '11' },
    { mode: 'evidence', evidenceType: 'oral', businessId: '31', evidenceId: '91' },
    { mode: 'evidence_detail', evidenceId: '91' },
    { mode: 'evidence_detail', evidenceType: 'written' },
    { mode: 'evidence_detail', evidenceType: 'oral', evidenceId: '91', businessId: '31' },
    { mode: 'evidence_detail', evidenceType: 'oral', evidenceId: '91', limit: 1 },
    { mode: 'search', evidenceType: 'written' },
    { mode: 'detail' },
    { mode: 'members' },
    { mode: 'inquiry', committeeId: '11' },
    { mode: 'publication', businessId: '31' },
    { mode: 'search', committeeId: '11' },
    { mode: 'search', membership: 'current' },
    { mode: 'detail', committeeId: '11', limit: 1 },
    { mode: 'detail', committeeId: '11', cursor: 'x' },
    { mode: 'members', committeeId: '11', house: 'commons' },
    { mode: 'members', committeeId: '11', query: 'text' },
    { mode: 'inquiries', committeeId: '11', query: 'x' },
    { mode: 'publications', committeeId: '11', query: 'x' },
  ] as const)('rejects conflicting or incomplete branch input %j before I/O', async (input) => {
    const requests = installCommittees(() => page([]));
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_mode_arguments',
          recovery: { hint: expect.stringContaining('ukparl_get_committee') },
        },
      },
    });
    expect(text(result)).toContain('invalid_mode_arguments');
    expect(text(result)).toContain('fields documented for the selected mode');
    expect(requests).toHaveLength(0);
  });

  it.each([0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid limit %s before I/O',
    async (limit) => {
      const requests = installCommittees(() => page([]));
      const result = await runToolContract(ukparlGetCommittee, { limit });
      expect(result.isError).toBe(true);
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    { mode: 'detail', committeeId: '../11' },
    { mode: 'detail', committeeId: '11?ShowOnWebsiteOnly=false' },
    { mode: 'inquiry', businessId: 'https://example.test' },
    { house: 'unassigned' },
    { mode: 'members', committeeId: '11', membership: 'present' },
  ] as const)('rejects invalid source selector %j before I/O', async (input) => {
    const requests = installCommittees(() => page([]));
    const result = await runToolContract(ukparlGetCommittee, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['search', {}, 400],
    ['members', { committeeId: '11' }, 800],
    ['inquiries', {}, 550],
    ['publications', {}, 250],
    ['publications', { committeeId: '11' }, 250],
    ['evidence', { businessId: '31', evidenceType: 'written' }, 400],
    ['evidence', { businessId: '31', evidenceType: 'oral' }, 200],
  ] as const)(
    'defaults %s to 10, serves its per-mode cap of %s as asked and clamps beyond it on both surfaces',
    async (mode, fields, modeCap) => {
      const requests = installCommittees(() => page([{ id: 1 }], 1000));
      const defaulted = await runToolContract(ukparlGetCommittee, { mode, ...fields });
      expect(defaulted.structuredContent).toMatchObject({ applied: { limit: 10 }, cap: modeCap });
      expect(defaulted.structuredContent).not.toHaveProperty('requestedLimit');
      const atCap = await runToolContract(ukparlGetCommittee, { mode, ...fields, limit: modeCap });
      expect(atCap.structuredContent).toMatchObject({ applied: { limit: modeCap }, cap: modeCap });
      expect(text(atCap)).not.toContain('is capped at');
      const result = await runToolContract(ukparlGetCommittee, {
        mode,
        ...fields,
        limit: Number.MAX_SAFE_INTEGER,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        requestedLimit: Number.MAX_SAFE_INTEGER,
        cap: modeCap,
        shown: 1,
        truncated: true,
        total: 1000,
        applied: { limit: modeCap, showOnWebsiteOnly: true },
      });
      expect(text(result)).toContain(
        `Requested limit ${Number.MAX_SAFE_INTEGER} is capped at ${modeCap}.`,
      );
      expect(requests.map((url) => url.searchParams.get('Take'))).toEqual([
        '10',
        String(modeCap),
        String(modeCap),
      ]);
    },
  );

  it.each([
    ['search', {}, 400],
    ['members', { committeeId: '11' }, 800],
    ['inquiries', {}, 550],
    ['publications', {}, 250],
    ['evidence', { businessId: '31', evidenceType: 'written' }, 400],
    ['evidence', { businessId: '31', evidenceType: 'oral' }, 200],
  ] as const)(
    'rejects %s limit above %s before I/O when UKPARL_CLAMP_LIMITS=false',
    async (mode, fields, modeCap) => {
      vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
      resetServerConfig();
      const requests = installCommittees(() => page([{ id: 1 }], 1000));
      const rejected = await runToolContract(ukparlGetCommittee, {
        mode,
        ...fields,
        limit: modeCap + 1,
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(text(rejected)).toContain(`at most ${modeCap}`);
      expect(requests).toHaveLength(0);

      const allowed = await runToolContract(ukparlGetCommittee, {
        mode,
        ...fields,
        limit: modeCap,
      });
      expect(allowed.isError).not.toBe(true);
      expect(allowed.structuredContent).toMatchObject({
        applied: { limit: modeCap },
        cap: modeCap,
      });
      expect(requests).toHaveLength(1);
    },
  );

  it('documents per-mode caps and advertises maximum 800 when UKPARL_CLAMP_LIMITS=false without adding a default on singular modes', async () => {
    expect(ukparlGetCommittee.input.shape.limit.description).toMatch(
      /default 10.*search 400.*members 800.*inquiries 550.*publications 250.*written 400.*oral 200/,
    );
    const defaultSchema = z
      .object({
        properties: z.object({
          limit: z.object({ maximum: z.number().optional(), default: z.number().optional() }),
        }),
      })
      .parse(z.toJSONSchema(ukparlGetCommittee.input));
    expect(defaultSchema.properties.limit.default).toBeUndefined();

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const strictSchema = z
      .object({ maximum: z.number().optional(), default: z.number().optional() })
      .parse(z.toJSONSchema(limitInputSchema({ maxCap: 800 })));
    expect(strictSchema.maximum).toBe(800);
    expect(strictSchema.default).toBeUndefined();

    const requests = installCommittees(() => committeeDetail());
    const singular = await runToolContract(ukparlGetCommittee, {
      mode: 'detail',
      committeeId: '11',
    });
    expect(singular.isError).not.toBe(true);
    expect(requests).toHaveLength(1);
  });

  it.each([[], null])(
    'retains empty source state %j and recovery on both surfaces',
    async (items) => {
      installCommittees(() => page(items));
      const result = await runToolContract(ukparlGetCommittee, {});
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        items: [],
        sourcePage: { itemsState: items === null ? 'null' : 'present' },
        page: { returned: 0, total: 0, hasMore: false },
      });
      expect(text(result)).toContain('No website-visible records matched');
      expect(text(result)).toContain('mode=search');
    },
  );

  it.each([
    ['detail', { committeeId: '999' }],
    ['inquiry', { businessId: '999' }],
    ['publication', { publicationId: '999' }],
  ] as const)('renders missing %s as a successful guided miss', async (mode, fields) => {
    const requests = installCommittees(() => new Response(null, { status: 404 }));
    const result = await runToolContract(ukparlGetCommittee, { mode, ...fields });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ found: false });
    expect(result.structuredContent).not.toHaveProperty('record');
    expect(text(result)).toContain('discover the correct namespace ID');
    expect(requests).toHaveLength(1);
  });

  it.each(['search', 'publications'] as const)(
    'distinguishes a past-end %s collection from a missing endpoint',
    async (mode) => {
      let missing = false;
      const requests = installCommittees((url) =>
        missing
          ? new Response(null, { status: 404 })
          : page(
              Number(url.searchParams.get('Skip')) === 0 ? [{ id: 11 }] : [],
              Number(url.searchParams.get('Skip')) === 0 ? 2 : 1,
            ),
      );
      const first = await runToolContract(ukparlGetCommittee, { mode, limit: 1 });
      const cursor = ukparlGetCommittee.output.parse(first.structuredContent).page!.nextCursor!;
      const past = await runToolContract(ukparlGetCommittee, { mode, limit: 1, cursor });
      expect(past.isError).not.toBe(true);
      expect(past.structuredContent).toMatchObject({
        items: [],
        page: { total: 1, returned: 0, hasMore: false },
      });
      expect(text(past)).toContain('No website-visible records matched');
      assertRendered(ukparlGetCommittee.output.parse(past.structuredContent), text(past));
      missing = true;
      expect((await runToolContract(ukparlGetCommittee, { mode })).isError).toBe(true);
      expect(requests).toHaveLength(3);
    },
  );

  it('rejects strict, rebound and oversized-offset collection cursors before I/O and resumes one under a new limit', async () => {
    const requests = installCommittees(() => page([{ id: 11 }], 2));
    const first = await runToolContract(ukparlGetCommittee, { query: 'Synthetic', limit: 1 });
    const cursor = ukparlGetCommittee.output.parse(first.structuredContent).page!.nextCursor!;
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const forged = (change: object) =>
      Buffer.from(JSON.stringify({ ...decoded, ...change })).toString('base64url');
    const resumed = await runToolContract(ukparlGetCommittee, {
      query: 'Synthetic',
      limit: 2,
      cursor,
    });
    expect(resumed.isError).not.toBe(true);
    expect(resumed.structuredContent).toMatchObject({
      applied: { limit: 2 },
      page: { returned: 1, total: 2, hasMore: false },
    });
    expect([...requests.at(-1)!.searchParams]).toEqual([
      ['SearchTerm', 'Synthetic'],
      ['ShowOnWebsiteOnly', 'true'],
      ['Skip', '1'],
      ['Take', '2'],
    ]);
    for (const input of [
      { query: 'Changed', limit: 1, cursor },
      { cursor: 'malformed!' },
      { query: 'Synthetic', limit: 1, cursor: forged({ extra: 'field' }) },
      { query: 'Synthetic', limit: 1, cursor: forged({ v: 2 }) },
      { query: 'Synthetic', limit: 1, cursor: forged({ offset: 2147483648 }) },
    ]) {
      const result = await runToolContract(ukparlGetCommittee, input);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(result)).toContain('unchanged filters and no cursor or contentCursor to restart');
    }
    expect(requests).toHaveLength(2);
  });

  it('pages min(limit, cap) whole records whatever their bytes and advances across a limit change', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      id: 11 + index,
      name: `${index}: ${'文'.repeat(1000)}`,
    }));
    const requests = installCommittees((url) =>
      page(
        rows.slice(
          Number(url.searchParams.get('Skip')),
          Number(url.searchParams.get('Skip')) + Number(url.searchParams.get('Take')),
        ),
        5,
      ),
    );
    const whole = await runToolContract(ukparlGetCommittee, { limit: 5 });
    expect(Buffer.byteLength(JSON.stringify(whole))).toBeGreaterThan(24000);
    const wholeOutput = ukparlGetCommittee.output.parse(whole.structuredContent);
    expect(wholeOutput).toMatchObject({
      delivery: 'full',
      page: { returned: 5, total: 5, hasMore: false },
    });
    expect(wholeOutput.items!.map(reconstruct)).toStrictEqual(rows);
    assertRendered(wholeOutput, text(whole));
    let cursor: string | undefined;
    const collected: unknown[] = [];
    for (const limit of [2, 3]) {
      const result = await runToolContract(ukparlGetCommittee, {
        limit,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      const output = ukparlGetCommittee.output.parse(result.structuredContent);
      expect(output.delivery).toBe('full');
      expect(requests.at(-1)!.searchParams.get('Skip')).toBe(String(collected.length));
      expect(output.items).toHaveLength(limit);
      for (const item of output.items!) collected.push(reconstruct(item));
      assertRendered(output, text(result));
      cursor = output.page!.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(collected).toStrictEqual(rows);
  });

  it('stops a page before an oversized record, which then leads the next page as an outline', async () => {
    const huge = { id: 13, name: '文🏛️'.repeat(6000) };
    const rows = [{ id: 11 }, { id: 12 }, huge, { id: 14 }];
    const requests = installCommittees((url) =>
      page(rows.slice(Number(url.searchParams.get('Skip'))), rows.length),
    );
    const first = await runToolContract(ukparlGetCommittee, { limit: 4 });
    expect(first.structuredContent).toMatchObject({ shown: 2, truncated: true });
    const head = ukparlGetCommittee.output.parse(first.structuredContent);
    expect(head).toMatchObject({
      delivery: 'full',
      page: { returned: 2, total: 4, hasMore: true },
    });
    expect(head.items!.map(reconstruct)).toStrictEqual([{ id: 11 }, { id: 12 }]);
    assertRendered(head, text(first));
    const input = { limit: 4, cursor: head.page!.nextCursor };
    const second = await runToolContract(ukparlGetCommittee, input);
    const outline = ukparlGetCommittee.output.parse(second.structuredContent);
    expect(outline.collectionPage).toMatchObject({ returned: 1, total: 4, hasMore: true });
    const reconstructed = ukparlGetCommittee.output.parse({
      ...((await retrieve(input, second)) as object),
      delivery: 'full',
    });
    expect(reconstructed.items!.map(reconstruct)).toStrictEqual([huge]);
    const last = await runToolContract(ukparlGetCommittee, {
      limit: 4,
      cursor: outline.collectionPage!.nextCursor,
    });
    const tail = ukparlGetCommittee.output.parse(last.structuredContent);
    expect(tail.items!.map(reconstruct)).toStrictEqual([{ id: 14 }]);
    expect(tail.page).toMatchObject({ returned: 1, hasMore: false });
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(
      expect.arrayContaining(['0', '2', '3']),
    );
  });

  it('reconstructs an oversized recursive entity graph and escaped Unicode scalar losslessly', async () => {
    const raw = {
      ...committeeDetail(),
      purpose: '<p>“quote” \\ \n``` 🏛️ 文</p>'.repeat(1000),
      contentLinks: Array.from({ length: 25 }, (_, index) => ({
        title: `Synthetic link ${index}`,
        url: `https://example.test/${index}`,
        displayOrder: index,
      })),
    };
    const requests = installCommittees(() => raw);
    const input = { mode: 'detail', committeeId: '11' } as const;
    const first = await runToolContract(ukparlGetCommittee, input);
    expect(ukparlGetCommittee.output.parse(first.structuredContent).delivery).toBe('outline');
    const decoded = ukparlGetCommittee.output.parse({
      ...((await retrieve(input, first)) as object),
      delivery: 'full',
    });
    expect(reconstruct(decoded.record!)).toStrictEqual(raw);
    expect(requests.length).toBeGreaterThan(10);
    expect(requests.every((url) => url.pathname === '/api/Committees/11')).toBe(true);
  });

  it('outlines only an indivisible first item and preserves the next collection cursor', async () => {
    const huge = { id: 11, name: '文🏛️'.repeat(6000) };
    installCommittees((url) =>
      page(Number(url.searchParams.get('Skip')) === 0 ? [huge, { id: 12 }] : [{ id: 12 }], 2),
    );
    const input = { limit: 2 };
    const first = await runToolContract(ukparlGetCommittee, input);
    const outline = ukparlGetCommittee.output.parse(first.structuredContent);
    expect(outline.collectionPage).toMatchObject({ returned: 1, total: 2, hasMore: true });
    const reconstructed = ukparlGetCommittee.output.parse({
      ...((await retrieve(input, first)) as object),
      delivery: 'full',
    });
    expect(reconstructed.items).toHaveLength(1);
    expect(reconstruct(reconstructed.items![0]!)).toStrictEqual(huge);
    const next = await runToolContract(ukparlGetCommittee, {
      limit: 2,
      cursor: outline.collectionPage!.nextCursor,
    });
    expect(
      ukparlGetCommittee.output.parse(next.structuredContent).items!.map((item) => item.recordId),
    ).toEqual(['12']);
  });

  it('renders content selection and changed-source recovery on both surfaces', async () => {
    let name = 'Original'.repeat(5000);
    installCommittees(() => ({ id: 11, name }));
    const input = { mode: 'detail', committeeId: '11' } as const;
    const first = await runToolContract(ukparlGetCommittee, input);
    const cursor = ukparlGetCommittee.output.parse(first.structuredContent).contentPage!
      .entries![0]!.contentCursor;
    const rebound = await runToolContract(ukparlGetCommittee, {
      ...input,
      committeeId: '12',
      contentCursor: cursor,
    });
    expect(rebound.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_cursor',
          recovery: {
            hint: 'Repeat ukparl_get_committee with unchanged filters and no cursor or contentCursor to restart.',
          },
        },
      },
    });
    expect(text(rebound)).toContain('unchanged filters and no cursor or contentCursor to restart');
    name = 'Changed'.repeat(5000);
    const changed = await runToolContract(ukparlGetCommittee, { ...input, contentCursor: cursor });
    expect(changed.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'source_changed',
          recovery: {
            hint: 'Repeat ukparl_get_committee with original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
          },
        },
      },
    });
    expect(text(changed)).toContain(
      'with original filters and any collection cursor, but no contentCursor',
    );
  });

  it('rejects malformed, inherited, noncanonical and wrong-arm content paths on both surfaces', async () => {
    installCommittees(() => ({ id: 11, name: 'Oversized'.repeat(5000) }));
    const input = { mode: 'detail', committeeId: '11' } as const;
    const first = await runToolContract(ukparlGetCommittee, input);
    const cursor = ukparlGetCommittee.output.parse(first.structuredContent).contentPage!
      .entries![0]!.contentCursor;
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const forged = (change: object) =>
      Buffer.from(JSON.stringify({ ...decoded, ...change })).toString('base64url');
    for (const contentCursor of [
      'malformed!',
      `${cursor}=`,
      forged({ unknown: true }),
      forged({ path: '/record/__proto__' }),
      forged({ path: '/record/entities/01' }),
      forged({ path: '/record/entities/99999' }),
      forged({ path: '/record/invalid~2escape' }),
      forged({ path: '/record/entities', arm: 'fragment' }),
    ]) {
      const result = await runToolContract(ukparlGetCommittee, { ...input, contentCursor });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(result)).toContain('unchanged filters and no cursor or contentCursor to restart');
    }
  });

  it('rejects source page contradictions rather than rendering a complete empty match', async () => {
    const hint = ukparlGetCommittee.errors?.find(
      (entry) => entry.reason === 'upstream_contract_mismatch',
    )?.recovery;
    expect(hint).toContain('ukparl_get_committee');
    for (const raw of [page([], 1), page([{ id: 1 }, { id: 2 }], 2)]) {
      const requests = installCommittees(() => raw);
      const result = await runToolContract(ukparlGetCommittee, { limit: 1 });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_contract_mismatch', retryable: false, recovery: { hint } },
        },
      });
      expect(text(result)).toContain(`Recovery: ${hint}`);
      expect(text(result)).toContain('(reason upstream_contract_mismatch · not retryable)');
      expect(requests).toHaveLength(1);
      disposeParliamentHttp();
    }
  });

  it('stops an in-flight exchange on caller cancellation without reporting no-match', async () => {
    const { initParliamentHttp } = await import(
      '@/services/parliament-http/parliament-http-service.js'
    );
    const { initCommittees } = await import('@/services/committees/committees-service.js');
    const entered = Promise.withResolvers<AbortSignal>();
    let exchanges = 0;
    initParliamentHttp({
      exchange: async (_url, _timeoutMs, _ctx, signal) => {
        exchanges++;
        entered.resolve(signal);
        await new Promise<void>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
        throw new Error('Aborted exchange unexpectedly resumed.');
      },
    });
    initCommittees();
    const controller = new AbortController();
    const pending = runToolContract(
      ukparlGetCommittee,
      {},
      { context: { signal: controller.signal } },
    );
    const signal = await entered.promise;
    controller.abort(new DOMException('Synthetic caller stopped', 'AbortError'));
    const result = await pending;
    expect(signal.aborted).toBe(true);
    expect(exchanges).toBe(1);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message: 'Synthetic caller stopped' },
    });
    expect(text(result)).toContain('Synthetic caller stopped');
  });

  it('renders actual origin queue saturation recovery on both surfaces', async () => {
    await withFullCommitteeQueue(async () => {
      const result = await runToolContract(ukparlGetCommittee, {});
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RateLimited, data: { reason: 'queue_full' } },
      });
      expect(text(result)).toContain(
        'Wait briefly, then repeat ukparl_get_committee with the same selection.',
      );
    });
  });

  it.each([
    [400, 'http_invalid_params'],
    [401, 'http_unauthorized'],
    [403, 'http_forbidden'],
    [409, 'http_conflict'],
    [302, 'http_invalid_request'],
    [501, 'http_server_error'],
  ] as const)(
    'renders HTTP %s reason and declared recovery on both surfaces',
    async (status, reason) => {
      const requests = installCommittees(() => new Response('PRIVATE UPSTREAM BODY', { status }));
      const result = await runToolContract(ukparlGetCommittee, {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: { reason, recovery: { hint: expect.stringContaining('ukparl_get_committee') } },
        },
      });
      expect(text(result)).toContain(reason);
      expect(text(result)).toContain('ukparl_get_committee');
      expect(text(result)).not.toContain('PRIVATE UPSTREAM BODY');
      expect(requests).toHaveLength(1);
    },
  );

  it('retries a rate-limited exchange to exhaustion and renders its declared recovery', async () => {
    vi.useFakeTimers();
    const requests = installCommittees(
      () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } }),
    );
    const pending = runToolContract(ukparlGetCommittee, {});
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(requests).toHaveLength(3);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'http_rate_limited',
          recovery: { hint: expect.stringContaining('ukparl_get_committee') },
        },
      },
    });
    expect(text(result)).toContain('http_rate_limited');
    expect(text(result)).toContain('ukparl_get_committee');
  });

  it('declares the call deadline with ukparl_get_committee recovery', () => {
    expect(ukparlGetCommittee.errors).toContainEqual(
      expect.objectContaining({
        reason: 'call_deadline_exceeded',
        code: JsonRpcErrorCode.Timeout,
        thrownBy: 'service',
        recovery: expect.stringContaining('ukparl_get_committee'),
      }),
    );
  });

  it('rejects schema-invalid metadata and malformed JSON without no-match', async () => {
    for (const body of [
      Response.json({ id: 'bad' }),
      new Response('{broken', { headers: { 'content-type': 'application/json' } }),
    ]) {
      const requests = installCommittees(() => body);
      const result = await runToolContract(ukparlGetCommittee, {
        mode: 'detail',
        committeeId: '11',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('found');
      expect(requests).toHaveLength(1);
      disposeParliamentHttp();
    }
  });

  it('emits MemberInfo.memberId and PublicationSummary.publicationId on both surfaces and documents publication_types discovery', async () => {
    installCommittees((url) =>
      url.pathname.endsWith('/Members') ? page([membership()]) : page([publication()]),
    );
    const membersResult = await runToolContract(ukparlGetCommittee, {
      mode: 'members',
      committeeId: '11',
    });
    expect(membersResult.isError).not.toBe(true);
    const memberInfo = (
      membersResult.structuredContent as {
        items: { entities: Record<string, unknown>[] }[];
      }
    ).items[0]!.entities.find((node) => node.kind === 'MemberInfo');
    expect(memberInfo).toMatchObject({ mnisId: 99, memberId: '99' });
    expect(renderedPayload(text(membersResult))).toEqual(
      JSON.parse(JSON.stringify(membersResult.structuredContent)),
    );
    const pubResult = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      committeeId: '11',
    });
    expect(pubResult.isError).not.toBe(true);
    const pubSummary = (
      pubResult.structuredContent as {
        items: { entities: Record<string, unknown>[] }[];
      }
    ).items[0]!.entities.find((node) => node.kind === 'PublicationSummary');
    expect(pubSummary).toMatchObject({ id: 52, publicationId: '52' });
    expect(renderedPayload(text(pubResult))).toEqual(
      JSON.parse(JSON.stringify(pubResult.structuredContent)),
    );
    expect(ukparlGetCommittee.input.shape.publicationTypeIds.description).toContain(
      'ukparl_lookup_reference',
    );
    expect(ukparlGetCommittee.input.shape.publicationTypeIds.description).toContain(
      'publication_types',
    );
  });
});

/**
 * Captured live from committees-api.parliament.uk/api/Publications
 * ?CommitteeId=135&CommitteeBusinessId=4658&ShowOnWebsiteOnly=true&Skip=0&Take=10 (issue #50).
 * Upstream joins publications to businesses (4 raw rows: [14009, 14009, 13680, 13531]) and
 * deduplicates publication IDs per page after Skip/Take.
 */
const capturedBusiness4658Business = {
  id: 4658,
  title: 'Robotics and artificial intelligence inquiry',
  type: {
    id: 1,
    name: 'Inquiry',
    isInquiry: true,
    description:
      'Inquiries allow committees to consider oral and written evidence on a particular topic. They usually result in the publication of a report.',
  },
  openDate: '2016-03-22T00:00:00',
  closeDate: '2017-05-03T00:00:00',
  latestReport: null,
  openSubmissionPeriods: [],
  closedSubmissionPeriods: [
    {
      id: 1488,
      startDate: '2016-03-22T00:00:00',
      endDate: '2016-03-22T00:00:00',
      submissionType: 'WrittenEvidence',
      isPromoted: false,
      statusMessage: null,
      allowSubmissionsPastEndDate: false,
    },
  ],
  nextOralEvidenceSession: null,
  contact: {
    email: 'commonssitc@parliament.uk',
    phone: null,
    address: null,
    contactDisclaimer: null,
  },
};

const capturedBusiness4658Committee = {
  id: 135,
  name: 'Science and Technology Committee (Commons)',
  parentCommittee: null,
  subCommittees: [],
  house: 'Commons',
  leadHouse: null,
  category: { id: 1, name: 'Select' },
  committeeTypes: [
    {
      id: 1,
      name: '(HC) Public Standing Orders - Departmental',
      committeeCategory: { id: 1, name: 'Select' },
    },
  ],
  showOnWebsite: true,
  startDate: '1978-11-01T00:00:00',
  endDate: null,
};

const capturedBusiness4658Publications = {
  pub14009: {
    id: 14009,
    description:
      '5th Special Report - Robotics and artificial intelligence: Government Response to the Committee’s Fifth Report of Session 2016–17',
    publicationStartDate: '2017-01-16T11:00:00',
    publicationEndDate: null,
    documents: [],
    hcNumber: { number: 'HC 896', sessionId: 29, sessionDescription: '2016-17' },
    hlPaper: null,
    type: {
      id: 12,
      name: 'Special Report',
      description: 'Special Reports are agreed formally by a committee.',
      governmentCanRespond: false,
      canBeResponse: true,
      iconKey: null,
      pluralVersion: 'Special Reports',
    },
    responseToPublicationId: 13531,
    additionalContentUrl:
      'http://www.publications.parliament.uk/pa/cm201617/cmselect/cmsctech/896/896.pdf',
    additionalContentUrl2:
      'http://www.publications.parliament.uk/pa/cm201617/cmselect/cmsctech/896/89602.htm',
    respondingDepartment: null,
    governmentResponses: { publication: [], responseDeadline: null, responseExcepted: false },
    businesses: [capturedBusiness4658Business, capturedBusiness4658Business],
    committee: capturedBusiness4658Committee,
  },
  pub13680: {
    id: 13680,
    description:
      'Letter from Alan Turing Institute on a ‘Commission on Artificial Intelligence’, 21 October 2016',
    publicationStartDate: '2016-11-03T10:30:00',
    publicationEndDate: null,
    documents: [],
    hcNumber: null,
    hlPaper: null,
    type: {
      id: 3,
      name: 'Correspondence',
      description: 'Committees exchange letters with government departments and others.',
      governmentCanRespond: false,
      canBeResponse: true,
      iconKey: null,
      pluralVersion: 'Correspondence',
    },
    responseToPublicationId: null,
    additionalContentUrl:
      'https://www.parliament.uk/globalassets/documents/commons-committees/science-technology/Correspondence/161021-letter-from-Alan-Turing-Institute-to-Stephen-Metcalfe-artificial-intelligence.pdf',
    additionalContentUrl2: '',
    respondingDepartment: null,
    governmentResponses: { publication: [], responseDeadline: null, responseExcepted: false },
    businesses: [capturedBusiness4658Business],
    committee: capturedBusiness4658Committee,
  },
  pub13531: {
    id: 13531,
    description: '5th Report - Robotics and artificial intelligence',
    publicationStartDate: '2016-10-12T00:01:00',
    publicationEndDate: null,
    documents: [],
    hcNumber: { number: 'HC 145', sessionId: 29, sessionDescription: '2016-17' },
    hlPaper: null,
    type: {
      id: 1,
      name: 'Report',
      description: 'Reports are agreed formally by a committee.',
      governmentCanRespond: true,
      canBeResponse: false,
      iconKey: null,
      pluralVersion: 'Reports',
    },
    responseToPublicationId: null,
    additionalContentUrl:
      'http://www.publications.parliament.uk/pa/cm201617/cmselect/cmsctech/145/145.pdf',
    additionalContentUrl2:
      'http://www.publications.parliament.uk/pa/cm201617/cmselect/cmsctech/145/14502.htm',
    respondingDepartment: null,
    governmentResponses: { publication: [], responseDeadline: null, responseExcepted: false },
    businesses: [capturedBusiness4658Business],
    committee: capturedBusiness4658Committee,
  },
};

/** Simulate Committees API raw-join Skip/Take slicing followed by per-page publication ID dedup. */
function rawJoinPublicationsPage(rows: { id: number }[], skip: number, take: number) {
  const seen = new Set<number>();
  const items = rows.slice(skip, skip + take).filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
  return { items, totalResults: rows.length, itemsPerPage: take, links: [] };
}

describe('ukparl_get_committee publications raw-window cursor deduplication (#50)', () => {
  const business4658RawRows = [
    capturedBusiness4658Publications.pub14009,
    capturedBusiness4658Publications.pub14009,
    capturedBusiness4658Publications.pub13680,
    capturedBusiness4658Publications.pub13531,
  ];

  it.each([
    ['scoped (committeeId=135)', { committeeId: '135', businessId: '4658' }],
    ['unscoped (no committeeId)', { businessId: '4658' }],
  ] as const)(
    'emits [14009, 13680, 13531] once each at limit 1, 2 and 10 for business 4658 %s',
    async (_label, scope) => {
      for (const limit of [1, 2, 10]) {
        const requests = installCommittees((url) =>
          rawJoinPublicationsPage(
            business4658RawRows,
            Number(url.searchParams.get('Skip')),
            Number(url.searchParams.get('Take')),
          ),
        );
        const ids: string[] = [];
        const notices: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const result = await runToolContract(ukparlGetCommittee, {
            mode: 'publications',
            ...scope,
            limit,
            ...(cursor ? { cursor } : {}),
          });
          expect(result.isError).not.toBe(true);
          const output = ukparlGetCommittee.output.parse(result.structuredContent);
          assertRendered(output, text(result));
          ids.push(...(output.items ?? []).map((item) => item.recordId));
          notices.push(String((result.structuredContent as { notice?: string }).notice ?? ''));
          cursor = output.page?.nextCursor;
          pages++;
          expect(pages).toBeLessThanOrEqual(5);
        } while (cursor);
        expect(ids).toEqual(['14009', '13680', '13531']);
        if (limit === 10) {
          expect(pages).toBe(1);
          expect(requests).toHaveLength(1);
          expect(notices[0]).toMatch(/totalResults/i);
        } else if (limit === 2) {
          expect(pages).toBe(2);
          expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '2']);
          expect(notices[0]).toMatch(/totalResults/i);
          expect(notices[1]).not.toMatch(/totalResults/i);
        } else {
          // limit === 1: Skip=1 repeats 14009 and advances transparently to Skip=2 -> 13680.
          expect(pages).toBe(3);
          expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '1', '2', '3']);
          expect(notices[0]).not.toMatch(/totalResults/i);
          expect(notices[1]).toMatch(/totalResults/i);
          expect(notices[2]).not.toMatch(/totalResults/i);
        }
        disposeCommittees();
        disposeParliamentHttp();
      }
    },
  );

  it('returns an empty terminal page with hasMore=false and notice on trailing boundary duplicate', async () => {
    const trailingDupRows = [
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub13680,
      capturedBusiness4658Publications.pub13680,
    ];
    const requests = installCommittees((url) =>
      rawJoinPublicationsPage(
        trailingDupRows,
        Number(url.searchParams.get('Skip')),
        Number(url.searchParams.get('Take')),
      ),
    );
    const first = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 2,
    });
    const firstOutput = ukparlGetCommittee.output.parse(first.structuredContent);
    expect(firstOutput.items?.map((item) => item.recordId)).toEqual(['14009', '13680']);
    expect(firstOutput.page).toMatchObject({ returned: 2, total: 3, hasMore: true });

    const second = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 2,
      cursor: firstOutput.page!.nextCursor!,
    });
    expect(second.isError).not.toBe(true);
    const secondOutput = ukparlGetCommittee.output.parse(second.structuredContent);
    assertRendered(secondOutput, text(second));
    expect(secondOutput.items).toEqual([]);
    expect(secondOutput.page).toEqual({ returned: 0, total: 3, hasMore: false });
    expect(secondOutput.page).not.toHaveProperty('nextCursor');
    expect((second.structuredContent as { notice: string }).notice).toMatch(/totalResults/i);
    expect(text(second)).toMatch(/totalResults/i);
    expect(text(second)).not.toContain('No records matched; broaden the selection.');
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '2']);
  });

  it('stops after 5 dedup-emptied windows with nextCursor and notice, then resumes cleanly', async () => {
    const rows = [
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub13680,
    ];
    const requests = installCommittees((url) =>
      rawJoinPublicationsPage(
        rows,
        Number(url.searchParams.get('Skip')),
        Number(url.searchParams.get('Take')),
      ),
    );
    const first = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 1,
    });
    const firstOutput = ukparlGetCommittee.output.parse(first.structuredContent);
    expect(firstOutput.items?.map((item) => item.recordId)).toEqual(['14009']);

    const capped = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 1,
      cursor: firstOutput.page!.nextCursor!,
    });
    expect(capped.isError).not.toBe(true);
    const cappedOutput = ukparlGetCommittee.output.parse(capped.structuredContent);
    assertRendered(cappedOutput, text(capped));
    expect(cappedOutput.items).toEqual([]);
    expect(cappedOutput.page).toMatchObject({ returned: 0, total: 7, hasMore: true });
    expect(cappedOutput.page?.nextCursor).toBeDefined();
    expect((capped.structuredContent as { notice: string }).notice).toMatch(/5 source windows/i);
    expect((capped.structuredContent as { notice: string }).notice).toMatch(/totalResults/i);
    expect(text(capped)).toMatch(/5 source windows/i);
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
    ]);

    const resumed = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 1,
      cursor: cappedOutput.page!.nextCursor!,
    });
    const resumedOutput = ukparlGetCommittee.output.parse(resumed.structuredContent);
    expect(resumedOutput.items?.map((item) => item.recordId)).toEqual(['13680']);
    expect(resumedOutput.page).toEqual({ returned: 1, total: 7, hasMore: false });
    expect(requests.at(-1)?.searchParams.get('Skip')).toBe('6');
  });

  it('resumes an oversized publication mid-window via intraPageOffset and reconstructs via contentCursor without repeating or skipping', async () => {
    const huge13531 = {
      ...capturedBusiness4658Publications.pub13531,
      description: `Oversized report ${'Ω🏛️ '.repeat(5000)}`,
    };
    const pub13999 = {
      ...capturedBusiness4658Publications.pub13680,
      id: 13999,
      description: 'Final correspondence after oversized report',
    };
    const rows = [
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub14009,
      capturedBusiness4658Publications.pub13680,
      huge13531,
      pub13999,
    ];
    const requests = installCommittees((url) =>
      rawJoinPublicationsPage(
        rows,
        Number(url.searchParams.get('Skip')),
        Number(url.searchParams.get('Take')),
      ),
    );
    const page1 = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 1,
    });
    const out1 = ukparlGetCommittee.output.parse(page1.structuredContent);
    expect(out1.items?.map((item) => item.recordId)).toEqual(['14009']);

    // Call 2: Skip=1, Take=4 returns [14009, 13680, huge13531, 13999]; drops leading 14009, stops before huge13531.
    const page2 = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 4,
      cursor: out1.page!.nextCursor!,
    });
    const out2 = ukparlGetCommittee.output.parse(page2.structuredContent);
    expect(out2.delivery).toBe('full');
    expect(out2.items?.map((item) => item.recordId)).toEqual(['13680']);
    expect(out2.page).toMatchObject({ returned: 1, total: 5, hasMore: true });

    // Call 3: resumes same window (Skip=1, Take=4) at intraPageOffset=1, outlines huge13531.
    const page3Input = {
      mode: 'publications' as const,
      businessId: '4658',
      limit: 4,
      cursor: out2.page!.nextCursor!,
    };
    const page3 = await runToolContract(ukparlGetCommittee, page3Input);
    const out3 = ukparlGetCommittee.output.parse(page3.structuredContent);
    expect(out3.delivery).toBe('outline');
    expect(out3.collectionPage).toMatchObject({ returned: 1, total: 5, hasMore: true });
    const rebuilt3 = ukparlGetCommittee.output.parse({
      ...((await retrieve(page3Input, page3)) as object),
      delivery: 'full',
    });
    expect(rebuilt3.items).toHaveLength(1);
    expect(reconstruct(rebuilt3.items![0]!)).toStrictEqual(huge13531);

    // Call 4: resumes same window (Skip=1, Take=4) at intraPageOffset=2 even under a changed limit, then ends.
    const page4 = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 10,
      cursor: out3.collectionPage!.nextCursor!,
    });
    const out4 = ukparlGetCommittee.output.parse(page4.structuredContent);
    expect(out4.delivery).toBe('full');
    expect(out4.items?.map((item) => item.recordId)).toEqual(['13999']);
    expect(out4.page).toEqual({ returned: 1, total: 5, hasMore: false });
    expect(
      requests.some(
        (url) => url.searchParams.get('Skip') === '1' && url.searchParams.get('Take') === '4',
      ),
    ).toBe(true);
  });

  it('still fails upstream_contract_mismatch on an empty raw publications page before totalResults', async () => {
    const requests = installCommittees(() => page([], 4));
    const result = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      businessId: '4658',
      limit: 2,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      },
    });
    expect(requests).toHaveLength(1);
  });

  it('rejects windowed cursor state on non-publications modes and forged publication windowTake/intraPageOffset before I/O', async () => {
    const requests = installCommittees(() => page([{ id: 11 }], 2));
    const searchCursorWithLastId = encodeCursor({
      v: 1,
      source: 'committees',
      selector: 'search',
      filters: digest({}),
      offset: 1,
      nativePageSize: 10,
      lastRecordId: '11',
    });
    const forgedPubOverCap = encodeCursor({
      v: 1,
      source: 'committees',
      selector: 'publications',
      filters: digest({}),
      offset: 0,
      nativePageSize: 10,
      windowTake: 251,
      intraPageOffset: 1,
    });
    const forgedPubHalfWindow = encodeCursor({
      v: 1,
      source: 'committees',
      selector: 'publications',
      filters: digest({}),
      offset: 0,
      nativePageSize: 10,
      windowTake: 10,
    });
    const forgedPubZeroIntra = encodeCursor({
      v: 1,
      source: 'committees',
      selector: 'publications',
      filters: digest({}),
      offset: 0,
      nativePageSize: 2,
      windowTake: 10,
      intraPageOffset: 0,
    });
    for (const input of [
      { mode: 'search' as const, cursor: searchCursorWithLastId },
      { mode: 'publications' as const, cursor: forgedPubOverCap },
      { mode: 'publications' as const, cursor: forgedPubHalfWindow },
      { mode: 'publications' as const, limit: 2, cursor: forgedPubZeroIntra },
    ]) {
      const result = await runToolContract(ukparlGetCommittee, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
    }
    expect(requests).toHaveLength(0);
  });

  it('honors a smaller limit when resuming a mid-window publication cursor', async () => {
    installCommittees(() =>
      page(
        [
          { id: 101, description: 'P1' },
          { id: 102, description: 'P2' },
          { id: 103, description: 'P3' },
          { id: 104, description: 'P4' },
        ],
        4,
      ),
    );
    const midWindowCursor = encodeCursor({
      v: 1,
      source: 'committees',
      selector: 'publications',
      filters: digest({}),
      offset: 0,
      nativePageSize: 4,
      windowTake: 4,
      intraPageOffset: 1,
    });
    const page2 = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      limit: 1,
      cursor: midWindowCursor,
    });
    const out2 = ukparlGetCommittee.output.parse(page2.structuredContent);
    expect(out2.items?.map((item) => item.recordId)).toEqual(['102']);
    expect(out2.page?.hasMore).toBe(true);
    const page3 = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      limit: 2,
      cursor: out2.page!.nextCursor!,
    });
    const out3 = ukparlGetCommittee.output.parse(page3.structuredContent);
    expect(out3.items?.map((item) => item.recordId)).toEqual(['103', '104']);
    expect(out3.page?.hasMore).toBe(false);
  });

  it('treats blank acceptingEvidence as omitted, keeps false unechoed, rejects non-boolean strings, and keeps JSON Schema boolean (#69)', async () => {
    const requests = installCommittees(() => page([]));
    for (const acceptingEvidence of ['', '   ', false]) {
      const res = await runToolContract(ukparlGetCommittee, {
        mode: 'inquiries',
        query: 'AI',
        acceptingEvidence,
      });
      expect(res.isError).not.toBe(true);
      expect(requests.at(-1)!.searchParams.has('CurrentlyAcceptingEvidence')).toBe(false);
      const wire = JSON.parse(JSON.stringify(res.structuredContent)) as { filters: object };
      expect(wire.filters).not.toHaveProperty('acceptingEvidence');
      expect(renderedPayload(text(res)).filters).not.toHaveProperty('acceptingEvidence');
    }

    const beforeBad = requests.length;
    for (const bad of ['yes', 'TRUE', '1', 'maybe']) {
      const res = await runToolContract(ukparlGetCommittee, {
        mode: 'inquiries',
        query: 'AI',
        acceptingEvidence: bad,
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
    expect(requests).toHaveLength(beforeBad);

    const schema = z.toJSONSchema(ukparlGetCommittee.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(schema.properties?.acceptingEvidence).toMatchObject({ type: 'boolean' });
  });

  it('includes data.reason limit_exceeds_cap and recovery hint across committee modes under UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installCommittees(() => page([]));
    for (const input of [
      { mode: 'search', limit: 401 },
      { mode: 'inquiries', limit: 551 },
      { mode: 'publications', limit: 251 },
      { mode: 'members', committeeId: '11', limit: 801 },
    ] as const) {
      const res = await runToolContract(ukparlGetCommittee, input);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'limit_exceeds_cap',
            recovery: { hint: expect.stringContaining('ukparl_get_committee') },
          },
        },
      });
      expect(text(res)).toContain('Recovery:');
    }
    expect(requests).toEqual([]);
  });

  it('validates publicationTypeIds against cached /api/PublicationType, refreshes once on warm miss, and propagates directory errors (#72)', async () => {
    let types = allPublicationTypes();
    const requests = installCommittees((url) =>
      url.pathname === '/api/PublicationType' ? types : page([{ id: 52 }], 1),
    );

    // Unknown ID rejects before /api/Publications with unknown_reference_id and topic=publication_types hint.
    const unknown = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      publicationTypeIds: ['99999'],
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'unknown_reference_id',
          recovery: { hint: expect.stringContaining('topic=publication_types') },
        },
      },
    });
    expect(text(unknown)).toContain('99999');
    expect(text(unknown)).toContain('topic=publication_types');
    expect(requests.map((u) => u.pathname)).toEqual(['/api/PublicationType']);

    // Mixed valid + unknown rejects with 1 warm-miss refresh and 0 /api/Publications requests.
    const mixed = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      publicationTypeIds: ['1', '88888'],
    });
    expect(mixed.isError).toBe(true);
    expect(mixed.structuredContent).toMatchObject({
      error: { data: { reason: 'unknown_reference_id' } },
    });
    expect(text(mixed)).toContain('88888');
    expect(requests.map((u) => u.pathname)).toEqual([
      '/api/PublicationType',
      '/api/PublicationType',
    ]);

    // Valid ID uses the warm cache (0 extra /api/PublicationType requests).
    const ok = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      publicationTypeIds: ['1', '2'],
    });
    expect(ok.isError).not.toBe(true);
    expect(requests.map((u) => u.pathname)).toEqual([
      '/api/PublicationType',
      '/api/PublicationType',
      '/api/Publications',
    ]);

    // Newly published type ID triggers 1 forced refresh and succeeds.
    types = [
      ...allPublicationTypes(),
      {
        id: 99,
        name: 'New Type',
        description: 'New publication type',
        governmentCanRespond: false,
        canBeResponse: false,
        iconKey: null,
        pluralVersion: 'New Types',
      },
    ];
    const refreshed = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      publicationTypeIds: ['99'],
    });
    expect(refreshed.isError).not.toBe(true);
    expect(requests.map((u) => u.pathname)).toEqual([
      '/api/PublicationType',
      '/api/PublicationType',
      '/api/Publications',
      '/api/PublicationType',
      '/api/Publications',
    ]);

    // Directory upstream error propagates as http_server_error, never unknown_reference_id.
    disposeCommittees();
    disposeParliamentHttp();
    installCommittees((url) =>
      url.pathname === '/api/PublicationType'
        ? new Response('server error', { status: 500 })
        : page([]),
    );
    const failed = await runToolContract(ukparlGetCommittee, {
      mode: 'publications',
      publicationTypeIds: ['1'],
    });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({
      error: { data: { reason: 'http_server_error' } },
    });
  });
});
