/**
 * @fileoverview Public static reference contracts and recovery on both MCP surfaces.
 * @module tests/tools/ukparl-lookup-reference.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlLookupReference } from '@/mcp-server/tools/definitions/ukparl-lookup-reference.tool.js';
import { disposeBillsService, initBillsService } from '@/services/bills/bills-service.js';
import { disposeCommittees, initCommittees } from '@/services/committees/committees-service.js';
import { disposeInterests, initInterests } from '@/services/interests/interests-service.js';
import { disposeMembers, initMembers } from '@/services/members/members-service.js';
import {
  CollectionCursorSchema,
  decodeCursor,
  digest,
  encodeCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { LICENCE_NOTICE, LICENCE_URL } from '@/services/parliament-http/parliament-models.js';
import {
  categoriesPage,
  register,
  registersPage,
  registerWithLinks,
} from '../services/interests/interests-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

function installReference(route: (url: URL) => unknown | Response) {
  const requests: URL[] = [];
  initParliamentHttp({
    exchange: async (url) => {
      requests.push(new URL(url));
      const result = route(url);
      return result instanceof Response ? result : Response.json(result);
    },
  });
  initBillsService();
  initCommittees();
  initInterests();
  initMembers();
  return requests;
}

afterEach(() => {
  disposeBillsService();
  disposeCommittees();
  disposeInterests();
  disposeMembers();
  disposeParliamentHttp();
  vi.unstubAllEnvs();
  resetServerConfig();
  vi.useRealTimers();
});

describe('ukparl_lookup_reference register editions', () => {
  it('reports an empty edition directory without asking the caller to remove a name filter', async () => {
    const requests = installReference(() => ({ skip: 0, take: 100, totalResults: 0, items: [] }));
    const result = await runToolContract(ukparlLookupReference, { topic: 'registers' });
    expect(result.structuredContent).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      notice: expect.stringContaining('no Commons register editions'),
    });
    expect(renderedPayload(text(result))).toEqual(result.structuredContent);
    expect(requests).toHaveLength(1);
  });

  it('sorts the complete directory before local paging and preserves page provenance', async () => {
    const requests = installReference((url) => {
      const skip = Number(url.searchParams.get('Skip'));
      return {
        skip,
        take: 2,
        totalResults: 4,
        items:
          skip === 0
            ? [register(511, '2024-08-04'), register(773)]
            : [register(829, '2026-11-27'), register(832, '2026-12-07')],
      };
    });
    const conflict = await runToolContract(ukparlLookupReference, {
      topic: 'registers',
      nameContains: 'Commons',
    });
    expect(conflict.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_mode_arguments' } },
    });
    expect(text(conflict)).toContain('nameContains');
    expect(requests).toHaveLength(0);
    const first = await runToolContract(ukparlLookupReference, { topic: 'registers', limit: 2 });
    const firstPage = ukparlLookupReference.output.parse(first.structuredContent);
    expect(firstPage.items).toEqual([
      { id: '832', publishedDate: '2026-12-07', type: 'Commons' },
      { id: '829', publishedDate: '2026-11-27', type: 'Commons' },
    ]);
    expect(firstPage.page).toMatchObject({ returned: 2, total: 4, hasMore: true });
    expect(
      firstPage.sources?.map((source) => new URL(source.url).searchParams.get('Skip')),
    ).toEqual(['0', '2']);
    expect(renderedPayload(text(first))).toEqual(first.structuredContent);
    const next = await runToolContract(ukparlLookupReference, {
      topic: 'registers',
      cursor: firstPage.page?.nextCursor,
      limit: 30,
    });
    expect(next.structuredContent).toMatchObject({
      items: [{ id: '773' }, { id: '511' }],
      page: { returned: 2, total: 4, hasMore: false },
      requestedLimit: 30,
      applied: { limit: 20 },
    });
    expect(renderedPayload(text(next))).toEqual(next.structuredContent);
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Registers', '/api/v1/Registers']);
  });

  it('surfaces non-self register edition links on both MCP surfaces with clickable HTTPS links', async () => {
    installReference(() =>
      registersPage(
        [
          registerWithLinks(832, '2026-12-07', true),
          registerWithLinks(729, '2024-08-04', false),
          { id: 600, publishedDate: '2024-04-01', type: 'Commons', links: null },
          register(511, '2024-03-18'),
        ],
        4,
      ),
    );
    const result = await runToolContract(ukparlLookupReference, { topic: 'registers', limit: 10 });
    expect(result.isError).not.toBe(true);
    const parsed = ukparlLookupReference.output.parse(result.structuredContent);
    expect(parsed.items).toEqual([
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
      { id: '600', publishedDate: '2024-04-01', type: 'Commons', links: null },
      { id: '511', publishedDate: '2024-03-18', type: 'Commons' },
    ]);
    expect(parsed.items![3]).not.toHaveProperty('links');
    const contentText = text(result);
    expect(renderedPayload(contentText)).toEqual(result.structuredContent);
    expect(contentText).toContain(
      '[Open source link](<https://interests-api.parliament.uk/api/v1/Interests/csv?registerId=832>)',
    );
    expect(contentText).toContain(
      '[Open source link](<https://interests-api.parliament.uk/api/v1/Registers/832/document>)',
    );
    expect(contentText).toContain(
      '[Open source link](<https://interests-api.parliament.uk/api/v1/Registers/832/document?type=Updated>)',
    );
    expect(contentText).toContain(
      '[Open source link](<https://interests-api.parliament.uk/api/v1/Registers/729/document>)',
    );
    expect(contentText).not.toContain('/api/v1/Registers/832"');
  });
});

describe('ukparl_lookup_reference static guides', () => {
  it('preserves identifier namespaces and exact selection names on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, { topic: 'identifiers' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      topic: 'identifiers',
      delivery: 'full',
      identifiers: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({ namespace: 'billStageId' }),
          expect.objectContaining({ namespace: 'divisionId' }),
        ]),
      },
    });
    for (const term of [
      'billStageId',
      'stageId and billTypeId',
      'DebateSectionExtId',
      'inquiries',
      'publication',
      'evidence_detail',
      'evidence_document',
      'evidenceType',
      'ukparl_search_bills.departmentId',
      'candidates across sessions',
      'sessionDiscovery',
      'Open Parliament Licence',
    ])
      expect(text(result)).toContain(term);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24000);
  });

  it('separates statement IDs from UINs, question IDs and answering bodies on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, { topic: 'identifiers' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      identifiers: {
        namespaces: expect.arrayContaining([
          {
            namespace: 'statementId',
            format: 'Positive int32 decimal string.',
            discovery: 'ukparl_search_statements mode=search',
            distinction: expect.stringContaining('CorrectedAnswer link carries a questionId'),
          },
          expect.objectContaining({
            namespace: 'partyId, departmentId and answeringBodyId',
            distinction: expect.stringContaining(
              'answeringBodyId filters written questions and statements and is a separate namespace',
            ),
          }),
        ]),
        modes: expect.arrayContaining([
          { tool: 'ukparl_search_statements', selectors: ['search', 'detail'] },
        ]),
      },
    });
    const rendered = renderedPayload(text(result));
    expect(rendered.identifiers).toEqual(
      (result.structuredContent as { identifiers: unknown }).identifiers,
    );
    expect(text(result)).toContain('HLWS419 is not a statementId');
  });

  it('lists constituency and election IDs and the constituency tool modes on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, { topic: 'identifiers' });
    expect(result.isError).not.toBe(true);
    const { identifiers } = result.structuredContent as {
      identifiers: { namespaces: Record<string, string>[]; modes: unknown[] };
    };
    expect(identifiers.namespaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          namespace: 'constituencyId',
          discovery: expect.stringContaining('ukparl_get_constituency mode=search'),
          distinction: expect.stringContaining('Bath 3895 since 2024'),
        }),
        expect.objectContaining({
          namespace: 'electionId',
          discovery: 'ukparl_get_constituency mode=election_results',
        }),
      ]),
    );
    expect(identifiers.modes).toContainEqual({
      tool: 'ukparl_get_constituency',
      selectors: ['search', 'detail', 'representations', 'election_results', 'election_result'],
    });
    expect(renderedPayload(text(result)).identifiers).toEqual(identifiers);
  });

  it('keeps coverage uncertainty, null API minimum and official sources on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, {
      topic: 'coverage',
      house: '',
      nameContains: '',
      cursor: '',
      contentCursor: '',
      limit: 1000,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      delivery: 'full',
      coverage: {
        apiMinimumDate: null,
        completeness: 'not_guaranteed',
        archiveStartDate: '1803-11-22',
        verifiedSampleYears: [1803, 2003, 2005, 2007, 2020, 2026],
      },
      applied: { limit: 20 },
      requestedLimit: 1000,
    });
    for (const term of [
      'null',
      'not_guaranteed',
      '1803-11-22',
      '2004–2006',
      'https://api.parliament.uk/historic-hansard/',
      '1000',
      '20',
    ])
      expect(text(result)).toContain(term);
  });

  it.each([{ house: 'commons' }, { nameContains: 'bill' }, { cursor: 'a' }])(
    'renders static-mode recovery for %j',
    async (fields) => {
      const result = await runToolContract(ukparlLookupReference, {
        topic: 'identifiers',
        ...fields,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'invalid_mode_arguments',
            recovery: {
              hint: 'Call ukparl_lookup_reference with topic=identifiers, then repeat this tool with the fields required by its selected mode.',
            },
          },
        },
      });
      expect(text(result)).toContain('topic=identifiers');
      expect(text(result)).toContain('invalid_mode_arguments');
      expect(text(result)).toContain(
        `topic=identifiers does not accept ${Object.keys(fields).join(', ')}; remove`,
      );
    },
  );

  it('renders malformed content-cursor recovery on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, {
      topic: 'coverage',
      contentCursor: 'invalid!',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_cursor',
          recovery: {
            hint: 'Repeat ukparl_lookup_reference with the same filters and no cursor or contentCursor to start a new page sequence.',
          },
        },
      },
    });
    expect(text(result)).toContain(
      'Repeat ukparl_lookup_reference with the same filters and no cursor or contentCursor',
    );
  });

  it('reports all static-topic conflicts in field order without I/O', async () => {
    const requests = installReference(() => []);
    const result = await runToolContract(ukparlLookupReference, {
      topic: 'coverage',
      house: 'commons',
      nameContains: 'x',
      cursor: 'x',
    });
    const message =
      'topic=coverage does not accept house, nameContains, cursor; remove these fields to read the static guide.';
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message,
        data: { reason: 'invalid_mode_arguments' },
      },
    });
    expect(text(result)).toContain(message);
    expect(requests).toEqual([]);
  });

  it('renders source-change recovery on both surfaces for a stale content revision', async () => {
    const contentCursor = encodeCursor({
      v: 1,
      binding: digest({
        tool: 'ukparl_lookup_reference',
        selection: { topic: 'coverage', limit: 10 },
      }),
      revision: 'stale-source-revision',
      path: '',
      arm: 'entries',
      offset: 0,
    });
    const result = await runToolContract(ukparlLookupReference, {
      topic: 'coverage',
      contentCursor,
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Conflict,
        data: {
          reason: 'source_changed',
          recovery: {
            hint: 'Repeat ukparl_lookup_reference with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
          },
        },
      },
    });
    expect(text(result)).toContain(
      'Repeat ukparl_lookup_reference with its original filters and any collection cursor, but no contentCursor',
    );
    expect(text(result)).toContain('source_changed');
  });

  it('rejects invalid topics and absurd limits before the handler', async () => {
    expect(ukparlLookupReference.input.safeParse({ topic: 'unknown' }).success).toBe(false);
    for (const input of [
      { topic: 'coverage', limit: 0 },
      { topic: 'coverage', limit: -1 },
      { topic: 'coverage', limit: 1.5 },
    ] as const) {
      const result = await runToolContract(ukparlLookupReference, input);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(result.isError).toBe(true);
    }
  });

  it('clamps a valid positive read limit above 1000 in the handler on both surfaces', async () => {
    const result = await runToolContract(ukparlLookupReference, { topic: 'coverage', limit: 1001 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      delivery: 'full',
      applied: { limit: 20 },
      requestedLimit: 1001,
    });
    expect(text(result)).toContain('1001');
    expect(text(result)).toContain('20 reference rows');
  });

  it('rejects over-cap limit pre-I/O when UKPARL_CLAMP_LIMITS=false and accepts at cap', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installReference(() => [{ id: 1, name: 'Department A' }]);

    const staticRejected = await runToolContract(ukparlLookupReference, {
      topic: 'coverage',
      limit: 21,
    });
    expect(staticRejected.isError).toBe(true);
    expect(staticRejected.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });

    const liveRejected = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      limit: 21,
    });
    expect(liveRejected.isError).toBe(true);
    expect(liveRejected.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(requests).toHaveLength(0);

    const atCap = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      limit: 20,
    });
    expect(atCap.isError).not.toBe(true);
    expect(atCap.structuredContent).toMatchObject({ applied: { limit: 20 } });
    expect(requests).toHaveLength(1);
  });

  it('rejects a cursor carrying interests edition metadata on non-interests topics', async () => {
    const requests = installReference(() => [{ id: 1, name: 'Department A' }]);
    const editionCursor = encodeCursor({
      v: 1,
      source: 'official_reference_api',
      selector: 'departments',
      filters: digest({ topic: 'departments', house: undefined, nameContains: undefined }),
      offset: 1,
      nativePageSize: 10,
      edition: { id: '832', publishedDate: '2026-12-07' },
    });
    const rejected = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      cursor: editionCursor,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(requests).toHaveLength(0);
  });
});

describe('ukparl_lookup_reference live directories', () => {
  it('delivers a many-backtick filter through bounded continuation on both surfaces', async () => {
    expect(process.release.name).toBe('node');
    const nameContains = '`a'.repeat(150000);
    const requests = installReference(() => []);
    const input = { topic: 'departments', nameContains } as const;
    const run = async (contentCursor?: string) => {
      const result = await runToolContract(ukparlLookupReference, { ...input, contentCursor });
      expect(result.isError).not.toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24000);
      expect(renderedPayload(text(result))).toEqual(result.structuredContent);
      const output = ukparlLookupReference.output.parse(result.structuredContent);
      expect(output.provenance).toMatchObject({
        api: 'members',
        url: 'https://members-api.parliament.uk/api/Reference/Departments',
        licenceUrl: LICENCE_URL,
      });
      expect(output.collectionPage).toEqual({ returned: 0, total: 0, hasMore: false });
      return output;
    };
    const first = await run();
    expect(first.delivery).toBe('outline');
    const entry = first.contentPage!.entries!.find((item) => item.path === '/nameContains');
    expect(entry).toMatchObject({ valueType: 'string', sizeBytes: 300002 });
    const fragment = (await run(entry!.contentCursor)).contentPage!;
    expect(fragment).toMatchObject({
      path: '/nameContains',
      encoding: 'json',
      offset: 0,
      totalCodeUnits: 300002,
      hasMore: true,
    });
    expect(fragment.fragment!.length).toBeGreaterThan(2000);
    expect(fragment.fragment).toBe(
      JSON.stringify(nameContains).slice(0, fragment.fragment!.length),
    );
    const next = (await run(fragment.nextCursor!)).contentPage!;
    expect(next).toMatchObject({
      offset: fragment.fragment!.length,
      totalCodeUnits: 300002,
      hasMore: true,
    });
    expect(next.fragment!.length).toBeGreaterThan(2000);
    expect(next.fragment).toBe(
      JSON.stringify(nameContains).slice(
        fragment.fragment!.length,
        fragment.fragment!.length + next.fragment!.length,
      ),
    );
    expect(requests).toHaveLength(3);
  });

  it('canonicalizes numeric reference IDs while preserving repeated source rows', async () => {
    installReference(() => [
      { id: 7, name: 'Synthetic repeat' },
      { id: 7, name: 'Synthetic repeat' },
      { id: 8, name: 'Synthetic distinct' },
    ]);
    const result = await runToolContract(ukparlLookupReference, { topic: 'departments' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      items: [
        { id: '7', name: 'Synthetic repeat' },
        { id: '7', name: 'Synthetic repeat' },
        { id: '8', name: 'Synthetic distinct' },
      ],
      page: { returned: 3, total: 3, hasMore: false },
    });
    expect(renderedPayload(text(result))).toMatchObject({
      items: [{ id: '7' }, { id: '7' }, { id: '8' }],
    });
  });

  it.each(['bill_stages', 'bill_types'] as const)(
    'fully reads %s before AND filtering, retaining every request source',
    async (topic) => {
      const requests = installReference((url) => {
        expect(url.pathname).toBe(topic === 'bill_stages' ? '/api/v1/Stages' : '/api/v1/BillTypes');
        expect(url.searchParams.get('Take')).toBe('100');
        return url.searchParams.get('Skip') === '0'
          ? {
              items: [
                { id: 1, name: 'Synthetic Blue', house: 'Commons' },
                { id: 2, name: 'Other Green', house: 'Lords' },
              ],
              totalResults: 4,
              itemsPerPage: 2,
            }
          : {
              items: [
                {
                  id: 3,
                  name: 'GREEN synthetic',
                  description: null,
                  house: 'Unassigned',
                  category: 'Public',
                },
                { id: 4, name: 'Synthetic Green final', house: null },
              ],
              totalResults: 4,
              itemsPerPage: 2,
            };
      });
      const result = await runToolContract(ukparlLookupReference, {
        topic,
        nameContains: '  GREEN   SYNTHETIC ',
        limit: 1,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        delivery: 'full',
        topic,
        nameContains: 'green synthetic',
        items: [
          {
            id: '3',
            name: 'GREEN synthetic',
            house: 'unassigned',
            description: null,
            category: 'Public',
          },
        ],
        page: { returned: 1, total: 2, hasMore: true },
        totalCount: 2,
        truncated: true,
        shown: 1,
      });
      const first = ukparlLookupReference.output.parse(result.structuredContent);
      expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '2']);
      expect(first.sources).toEqual(
        requests.map((url) => ({
          api: 'bills',
          url: url.href,
          retrievedAt: expect.any(String),
          licenceUrl: LICENCE_URL,
        })),
      );
      for (const source of first.sources!) expect(text(result)).toContain(source.url);
      for (const term of ['green synthetic', 'unassigned', 'Public', 'null', LICENCE_NOTICE])
        expect(text(result)).toContain(term);
      const next = await runToolContract(ukparlLookupReference, {
        topic,
        nameContains: 'synthetic GREEN',
        limit: 1,
        cursor: first.page!.nextCursor,
      });
      expect(next.structuredContent).toMatchObject({
        items: [{ id: '4', house: null }],
        page: { returned: 1, total: 2, hasMore: false },
      });
      expect(text(next)).toContain('Synthetic Green final');
    },
  );

  it.each(['commons', 'lords'] as const)(
    'reads %s active party values despite the upstream zero total',
    async (house) => {
      const requests = installReference(() => ({
        items: [
          {
            value: {
              id: 7,
              name: 'Synthetic Green',
              abbreviation: 'SG',
              isLordsSpiritualParty: false,
              governmentType: null,
            },
            links: [{ rel: 'self', href: '/api/Parties/7', method: 'GET' }],
          },
          { value: { id: 8, name: null, backgroundColour: '#abcdef' }, links: null },
        ],
        totalResults: 0,
      }));
      const result = await runToolContract(ukparlLookupReference, { topic: 'parties', house });
      expect(result.isError).not.toBe(true);
      expect(requests[0]!.pathname).toBe(`/api/Parties/GetActive/${house === 'commons' ? 1 : 2}`);
      expect(result.structuredContent).toMatchObject({
        items: [
          {
            id: '7',
            house,
            abbreviation: 'SG',
            isLordsSpiritualParty: false,
            governmentType: null,
            links: [{ href: '/api/Parties/7' }],
          },
          { id: '8', house, name: null, backgroundColour: '#abcdef', links: null },
        ],
        page: { returned: 2, total: 2, hasMore: false },
      });
      for (const term of [
        house,
        'SG',
        '#abcdef',
        'false',
        'null',
        '/api/Parties/7',
        'not an exhaustive historical party directory',
      ])
        expect(text(result)).toContain(term);
    },
  );

  it.each([
    ['omits its items collection', { items: null, totalResults: 0 }],
    ['returns an unavailable party value', { items: [{ value: null }], totalResults: 0 }],
  ])('fails an active-party source that %s as a source contradiction', async (_name, body) => {
    installReference(() => body);
    const result = await runToolContract(ukparlLookupReference, {
      topic: 'parties',
      house: 'commons',
    });
    const hint = ukparlLookupReference.errors?.find(
      (entry) => entry.reason === 'upstream_contract_mismatch',
    )?.recovery;
    expect(hint).toContain('ukparl_lookup_reference');
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_contract_mismatch', retryable: false, recovery: { hint } },
      },
    });
    expect(text(result)).toContain(`Recovery: ${hint}`);
    expect(text(result)).toContain('(reason upstream_contract_mismatch · not retryable)');
  });

  it('keeps departments distinct from answering bodies and preserves absent/null associations', async () => {
    const requests = installReference((url) =>
      url.pathname.endsWith('/Departments')
        ? [
            {
              id: 10,
              name: 'Synthetic Department',
              url: 'https://www.gov.uk/synthetic',
              imageUrl: null,
            },
          ]
        : [
            {
              id: 20,
              name: 'Synthetic body',
              shortName: 'SB',
              target: null,
              department: {
                id: 10,
                name: 'Synthetic Department',
                url: 'https://www.gov.uk/synthetic',
                imageUrl: null,
              },
            },
            { id: 21, name: 'Independent body', department: null },
            { id: 22, name: 'Sparse body' },
          ],
    );
    const departments = await runToolContract(ukparlLookupReference, { topic: 'departments' });
    expect(departments.structuredContent).toMatchObject({
      items: [{ id: '10', url: 'https://www.gov.uk/synthetic', imageUrl: null }],
    });
    expect(text(departments)).toContain('https://www.gov.uk/synthetic');
    const bodies = await runToolContract(ukparlLookupReference, { topic: 'answering_bodies' });
    expect(bodies.isError).not.toBe(true);
    expect(bodies.structuredContent).toMatchObject({
      items: [
        {
          id: '20',
          departmentId: '10',
          department: { id: 10, imageUrl: null },
          shortName: 'SB',
          target: null,
        },
        { id: '21', department: null },
        { id: '22' },
      ],
    });
    expect(
      ukparlLookupReference.output.parse(bodies.structuredContent).items![2],
    ).not.toHaveProperty('department');
    expect(
      ukparlLookupReference.output.parse(bodies.structuredContent).items![1],
    ).not.toHaveProperty('departmentId');
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/Departments',
      '/api/Reference/AnsweringBodies',
    ]);
    for (const term of [
      'departmentId',
      'Synthetic Department',
      'Independent body',
      'Sparse body',
      'null',
      'SB',
    ])
      expect(text(bodies)).toContain(term);
  });

  it.each([
    { topic: 'parties' },
    { topic: 'bill_stages', house: 'commons' },
    { topic: 'bill_types', house: 'lords' },
    { topic: 'departments', house: 'commons' },
    { topic: 'answering_bodies', house: 'lords' },
  ] as const)('rejects topic-incompatible %j before I/O', async (input) => {
    const requests = installReference(() => []);
    const result = await runToolContract(ukparlLookupReference, input);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_mode_arguments' } },
    });
    expect(text(result)).toContain('topic=identifiers');
    expect(text(result)).toContain(
      input.topic === 'parties'
        ? 'topic=parties requires house; set house=commons or house=lords.'
        : `topic=${input.topic} does not accept house; remove house`,
    );
    expect(requests).toHaveLength(0);
  });

  it('returns empty and past-end collections without manufacturing a next page', async () => {
    installReference(() => [
      { id: 1, name: 'Synthetic One' },
      { id: 2, name: 'Synthetic Two' },
    ]);
    const empty = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      nameContains: 'absent',
    });
    expect(empty.structuredContent).toMatchObject({
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      totalCount: 0,
    });
    expect(text(empty)).toContain('same topic and no nameContains filter');
    const first = await runToolContract(ukparlLookupReference, { topic: 'departments', limit: 1 });
    const cursor = decodeCursor(
      ukparlLookupReference.output.parse(first.structuredContent).page!.nextCursor!,
      CollectionCursorSchema,
    );
    const past = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      limit: 1,
      cursor: encodeCursor({ ...cursor, offset: 100 }),
    });
    expect(past.structuredContent).toMatchObject({
      items: [],
      page: { returned: 0, total: 2, hasMore: false },
    });
    expect(renderedPayload(text(past))).toMatchObject({ items: [] });
  });

  it('binds collection cursors to topic, House and filter before I/O, and resumes under a changed limit', async () => {
    const requests = installReference(() => ({
      items: [
        { value: { id: 1, name: 'Synthetic One' } },
        { value: { id: 2, name: 'Synthetic Two' } },
        { value: { id: 3, name: 'Synthetic Three' } },
      ],
      totalResults: 0,
    }));
    const first = await runToolContract(ukparlLookupReference, {
      topic: 'parties',
      house: 'commons',
      nameContains: 'synthetic',
      limit: 1,
    });
    const cursor = ukparlLookupReference.output.parse(first.structuredContent).page!.nextCursor!;
    for (const input of [
      { topic: 'parties', house: 'lords', nameContains: 'synthetic', limit: 1 },
      { topic: 'departments', nameContains: 'synthetic', limit: 1 },
      { topic: 'parties', house: 'commons', nameContains: 'other', limit: 1 },
    ] as const) {
      const result = await runToolContract(ukparlLookupReference, { ...input, cursor });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor' } },
      });
      expect(text(result)).toContain('same filters and no cursor or contentCursor');
    }
    expect(requests).toHaveLength(1);
    const resumed = await runToolContract(ukparlLookupReference, {
      topic: 'parties',
      house: 'commons',
      nameContains: 'synthetic',
      limit: 2,
      cursor,
    });
    expect(resumed.isError).not.toBe(true);
    const value = ukparlLookupReference.output.parse(resumed.structuredContent);
    expect(value.items!.map((item) => item.id)).toEqual(['2', '3']);
    expect(value.page).toEqual({ returned: 2, total: 3, hasMore: false });
    expect(renderedPayload(text(resumed))).toEqual(resumed.structuredContent);
    expect(requests).toHaveLength(2);
  });

  it.each([
    [
      400,
      'http_invalid_params',
      JsonRpcErrorCode.InvalidParams,
      'Repeat ukparl_lookup_reference with a valid topic and its supported filters.',
    ],
    [
      401,
      'http_unauthorized',
      JsonRpcErrorCode.Unauthorized,
      'Retry ukparl_lookup_reference later; these public reference routes require no credentials.',
    ],
    [
      403,
      'http_forbidden',
      JsonRpcErrorCode.Forbidden,
      'Retry ukparl_lookup_reference later when the public source permits access.',
    ],
    [
      409,
      'http_conflict',
      JsonRpcErrorCode.Conflict,
      'Repeat ukparl_lookup_reference with the same topic after a short wait.',
    ],
    [
      429,
      'http_rate_limited',
      JsonRpcErrorCode.RateLimited,
      'Wait before repeating ukparl_lookup_reference and reduce concurrent calls.',
    ],
    [
      302,
      'http_invalid_request',
      JsonRpcErrorCode.InvalidRequest,
      'Repeat ukparl_lookup_reference later with the same supported topic and filters.',
    ],
    [
      500,
      'http_server_error',
      JsonRpcErrorCode.ServiceUnavailable,
      'Repeat ukparl_lookup_reference with the same topic after a short wait; topic=identifiers and topic=coverage answer without the live source.',
    ],
  ] as const)(
    'renders HTTP %s with declared recovery on both surfaces',
    async (status, reason, code, hint) => {
      vi.useFakeTimers();
      installReference(() => new Response(null, { status, headers: { 'Retry-After': '0' } }));
      const pending = runToolContract(ukparlLookupReference, { topic: 'departments' });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint } } },
      });
      expect(text(result)).toContain(reason);
      expect(text(result)).toContain(hint);
    },
  );

  it('declares the transport deadline and origin queue reasons its live topics can raise', () => {
    for (const [reason, code] of [
      ['call_deadline_exceeded', JsonRpcErrorCode.Timeout],
      ['queue_full', JsonRpcErrorCode.RateLimited],
    ] as const)
      expect(ukparlLookupReference.errors).toContainEqual(
        expect.objectContaining({
          reason,
          code,
          thrownBy: 'service',
          recovery: expect.stringContaining('ukparl_lookup_reference'),
        }),
      );
  });

  it('clamps safe overcap reads, returns limit-sized whole-row pages and resumes under changed limits', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Synthetic ${index}`,
      url: `https://www.gov.uk/${index}`,
      imageUrl: '文'.repeat(1000),
    }));
    installReference(() => rows);
    const ids: string[] = [];
    let cursor: string | undefined;
    // An overcap limit clamps to 20; the cursor then resumes under limit 3 and the default 10.
    for (const [limit, returned] of [
      [Number.MAX_SAFE_INTEGER, 20],
      [3, 3],
      [undefined, 2],
    ] as const) {
      const result = await runToolContract(ukparlLookupReference, {
        topic: 'departments',
        ...(limit ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      const output = ukparlLookupReference.output.parse(result.structuredContent);
      expect(output.delivery).toBe('full');
      expect(output.items).toHaveLength(returned);
      for (const item of (result.structuredContent as { items: unknown[] }).items)
        expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(24_000);
      const more = returned !== 2;
      expect(output.page).toMatchObject({ returned, total: 25, hasMore: more });
      // cap is the reference-row ceiling, never the effective limit of this page.
      expect(result.structuredContent).toMatchObject({
        applied: { limit: limit === 3 ? 3 : limit ? 20 : 10 },
        totalCount: 25,
        ...(limit === Number.MAX_SAFE_INTEGER ? { requestedLimit: limit } : {}),
        ...(more ? { truncated: true, shown: returned, cap: 20 } : {}),
      });
      if (!more)
        for (const field of ['truncated', 'shown', 'cap'])
          expect(result.structuredContent).not.toHaveProperty(field);
      expect(renderedPayload(text(result))).toEqual(result.structuredContent);
      ids.push(...output.items!.map((item) => item.id));
      cursor = output.page!.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(ids).toEqual(Array.from({ length: 25 }, (_, index) => String(index + 1)));
  });

  it('reconstructs oversized reference records and filters through real bounded MCP content pages', async () => {
    const name = '🦊漢字\n"quoted"\\source```'.repeat(700);
    const nameContains = '🦊漢字'.repeat(4000);
    let recordName = `${nameContains} ${name}`;
    installReference(() => [
      { id: 7, name: recordName, url: 'https://www.gov.uk/synthetic', imageUrl: null },
    ]);
    const input = { topic: 'departments', nameContains } as const;
    let calls = 0;
    const run = async (contentCursor?: string) => {
      calls++;
      expect(calls).toBeLessThan(250);
      const result = await runToolContract(ukparlLookupReference, {
        ...input,
        ...(contentCursor ? { contentCursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24_000);
      const output = ukparlLookupReference.output.parse(result.structuredContent);
      expect(renderedPayload(text(result))).toEqual(result.structuredContent);
      return output;
    };
    const first = await run();
    expect(first.delivery).toBe('outline');
    const childCursor = first.contentPage!.entries![0]!.contentCursor;
    const rebound = await runToolContract(ukparlLookupReference, {
      ...input,
      nameContains: 'changed',
      contentCursor: childCursor,
    });
    expect(rebound.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(rebound)).toContain('same filters and no cursor or contentCursor');
    const reconstruct = async (output: Awaited<ReturnType<typeof run>>): Promise<unknown> => {
      let page = output.contentPage!;
      if (page.fragment !== undefined) {
        let value = page.fragment;
        while (page.hasMore) {
          page = (await run(page.nextCursor!)).contentPage!;
          expect(page.offset).toBe(value.length);
          value += page.fragment!;
        }
        expect(value.length).toBe(page.totalCodeUnits);
        return JSON.parse(value);
      }
      const value: Record<string, unknown> | unknown[] =
        page.kind === 'array' ? [] : Object.create(null);
      for (;;) {
        for (const entry of page.entries!) {
          const key = entry.path
            .slice(entry.path.lastIndexOf('/') + 1)
            .replaceAll('~1', '/')
            .replaceAll('~0', '~');
          Object.defineProperty(value, key, {
            value: await reconstruct(await run(entry.contentCursor)),
            enumerable: true,
          });
        }
        if (!page.hasMore) return value;
        page = (await run(page.nextCursor!)).contentPage!;
      }
    };
    expect(await reconstruct(first)).toMatchObject({
      topic: 'departments',
      nameContains,
      items: [{ id: '7', name: recordName, imageUrl: null }],
      sources: [
        {
          api: 'members',
          url: 'https://members-api.parliament.uk/api/Reference/Departments',
          licenceUrl: LICENCE_URL,
        },
      ],
      page: { returned: 1, total: 1, hasMore: false },
    });
    expect(calls).toBeGreaterThan(5);
    recordName += 'Changed source';
    const changed = await runToolContract(ukparlLookupReference, {
      ...input,
      contentCursor: childCursor,
    });
    expect(changed.structuredContent).toMatchObject({
      error: { data: { reason: 'source_changed' } },
    });
    expect(text(changed)).toContain(
      'original filters and any collection cursor, but no contentCursor',
    );
  });

  it('lists publication_types from Committees API, filters and pages locally, rejects house, and documents publicationTypeId', async () => {
    const liveTypes = [
      {
        id: 5,
        name: 'Agendas and papers',
        description:
          'Before each meeting, domestic committees may publish the list of matters to be discussed and supporting documents.',
        governmentCanRespond: false,
        canBeResponse: false,
        iconKey: null,
        pluralVersion: 'Agendas and papers',
      },
      {
        id: 3,
        name: 'Correspondence',
        description:
          'Committees exchange letters with government departments and others, often to request information or follow up on recommendations.',
        governmentCanRespond: false,
        canBeResponse: true,
        iconKey: null,
        pluralVersion: 'Correspondence',
      },
      {
        id: 11,
        name: 'Gender balance statistics',
        description: 'Statistics on gender balance ',
        governmentCanRespond: false,
        canBeResponse: false,
        iconKey: null,
        pluralVersion: 'Gender balance statistics',
      },
      {
        id: 2,
        name: 'Government Response',
        description:
          'The Government has undertaken to respond to most committee reports within two months, although there are exceptions to this rule.',
        governmentCanRespond: false,
        canBeResponse: true,
        iconKey: null,
        pluralVersion: 'Government Responses',
      },
      {
        id: 1,
        name: 'Report',
        description:
          'Reports are agreed formally by a committee and published by order of the House. They are often the product of a committee inquiry.',
        governmentCanRespond: true,
        canBeResponse: false,
        iconKey: null,
        pluralVersion: 'Reports',
      },
      { id: 99, name: null },
    ];
    const requests = installReference(() => liveTypes);
    const filtered = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      nameContains: 'response',
    });
    expect(filtered.isError).not.toBe(true);
    expect(requests.map((url) => `${url.origin}${url.pathname}${url.search}`)).toEqual([
      'https://committees-api.parliament.uk/api/PublicationType',
    ]);
    expect(filtered.structuredContent).toMatchObject({
      topic: 'publication_types',
      nameContains: 'response',
      items: [
        {
          id: '2',
          name: 'Government Response',
          description:
            'The Government has undertaken to respond to most committee reports within two months, although there are exceptions to this rule.',
        },
      ],
      page: { returned: 1, total: 1, hasMore: false },
    });
    const row = (filtered.structuredContent as { items: Record<string, unknown>[] }).items[0]!;
    for (const extra of ['governmentCanRespond', 'canBeResponse', 'iconKey', 'pluralVersion'])
      expect(row).not.toHaveProperty(extra);
    expect(renderedPayload(text(filtered))).toEqual(filtered.structuredContent);

    const empty = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      nameContains: 'nonexistent',
    });
    expect(empty.isError).not.toBe(true);
    expect(empty.structuredContent).toMatchObject({
      topic: 'publication_types',
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      totalCount: 0,
    });
    expect(text(empty)).toContain('same topic and no nameContains filter');

    const page1 = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      limit: 3,
    });
    expect(page1.isError).not.toBe(true);
    const out1 = ukparlLookupReference.output.parse(page1.structuredContent);
    expect(out1.items).toEqual([
      {
        id: '5',
        name: 'Agendas and papers',
        description: liveTypes[0]!.description,
      },
      { id: '3', name: 'Correspondence', description: liveTypes[1]!.description },
      { id: '11', name: 'Gender balance statistics', description: 'Statistics on gender balance ' },
    ]);
    expect(out1.page).toMatchObject({ returned: 3, total: 6, hasMore: true });
    const page2 = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      limit: 3,
      cursor: out1.page!.nextCursor,
    });
    const out2 = ukparlLookupReference.output.parse(page2.structuredContent);
    expect(out2.items!.map((item) => item.id)).toEqual(['2', '1', '99']);
    expect(out2.items![2]).toEqual({ id: '99', name: null });
    expect(out2.page).toEqual({ returned: 3, total: 6, hasMore: false });
    const decoded = decodeCursor(out1.page!.nextCursor!, CollectionCursorSchema);
    const pastEnd = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      limit: 3,
      cursor: encodeCursor({ ...decoded, offset: 50 }),
    });
    expect(pastEnd.structuredContent).toMatchObject({
      items: [],
      page: { returned: 0, total: 6, hasMore: false },
    });

    const beforeReject = requests.length;
    const rejected = await runToolContract(ukparlLookupReference, {
      topic: 'publication_types',
      house: 'commons',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_mode_arguments' },
      },
    });
    expect(requests).toHaveLength(beforeReject);

    const idGuide = await runToolContract(ukparlLookupReference, { topic: 'identifiers' });
    expect(idGuide.structuredContent).toMatchObject({
      identifiers: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({
            namespace: 'publicationTypeId',
            discovery: expect.stringContaining('publication_types'),
          }),
        ]),
      },
    });
    expect(text(idGuide)).toContain('publicationTypeId');
    expect(
      ukparlLookupReference.errors?.find((entry) => entry.reason === 'queue_full')?.when,
    ).toContain('Committees');
  });

  it('lists interest_categories from Interests API, filters/pages locally, caches for 1 hour, rejects house, and documents interestId/categoryId', async () => {
    const requests = installReference(() => categoriesPage());

    const filtered = await runToolContract(ukparlLookupReference, {
      topic: 'interest_categories',
      nameContains: 'donation',
    });
    expect(filtered.isError).not.toBe(true);
    expect(requests.map((url) => `${url.origin}${url.pathname}${url.search}`)).toEqual([
      'https://interests-api.parliament.uk/api/v1/Categories?Skip=0&Take=50',
    ]);
    expect(filtered.structuredContent).toMatchObject({
      topic: 'interest_categories',
      nameContains: 'donation',
      items: [
        {
          id: '3',
          number: '2',
          name: 'Donations and other support (including loans) for activities as an MP',
          parentCategoryIds: [],
          house: 'commons',
        },
      ],
      page: { returned: 1, total: 1, hasMore: false },
    });
    expect(text(filtered)).toContain('House of Commons only');
    expect(text(filtered)).toContain('ukparl_get_member');
    expect(renderedPayload(text(filtered))).toEqual(filtered.structuredContent);

    // Subsequent call within 1 hour reuses cached categories (still 1 upstream request).
    const page1 = await runToolContract(ukparlLookupReference, {
      topic: 'interest_categories',
      limit: 5,
    });
    expect(requests).toHaveLength(1);
    const out1 = ukparlLookupReference.output.parse(page1.structuredContent);
    expect(out1.items).toHaveLength(5);
    expect(out1.items![1]).toEqual({
      id: '1',
      number: '1.1',
      name: 'Employment and earnings - Ad hoc payments',
      parentCategoryIds: ['12'],
      house: 'commons',
    });
    expect(out1.page).toMatchObject({ returned: 5, total: 12, hasMore: true });

    const page2 = await runToolContract(ukparlLookupReference, {
      topic: 'interest_categories',
      limit: 10,
      cursor: out1.page!.nextCursor,
    });
    const out2 = ukparlLookupReference.output.parse(page2.structuredContent);
    expect(out2.items).toHaveLength(7);
    expect(out2.page).toEqual({ returned: 7, total: 12, hasMore: false });

    const empty = await runToolContract(ukparlLookupReference, {
      topic: 'interest_categories',
      nameContains: 'nonexistent',
    });
    expect(empty.structuredContent).toMatchObject({
      topic: 'interest_categories',
      items: [],
      page: { returned: 0, total: 0, hasMore: false },
      totalCount: 0,
    });
    expect(text(empty)).toContain('same topic and no nameContains filter');

    const rejected = await runToolContract(ukparlLookupReference, {
      topic: 'interest_categories',
      house: 'commons',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_mode_arguments' },
      },
    });
    expect(requests).toHaveLength(1);

    const idGuide = await runToolContract(ukparlLookupReference, { topic: 'identifiers' });
    expect(idGuide.structuredContent).toMatchObject({
      identifiers: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({
            namespace: 'interestId',
            discovery: 'ukparl_search_interests',
          }),
          expect.objectContaining({
            namespace: 'categoryId',
            discovery: expect.stringContaining('interest_categories'),
          }),
        ]),
      },
    });
    expect(text(idGuide)).toContain('interestId');
    expect(text(idGuide)).toContain('categoryId');
    expect(
      ukparlLookupReference.errors?.find((entry) => entry.reason === 'queue_full')?.when,
    ).toContain('Interests');
  });

  it('folds diacritics and typographic punctuation in nameContains and returns 0 matches for lone combining marks (#68)', async () => {
    installReference(() => ({
      items: [
        {
          value: { id: 30, name: 'Sinn Féin', abbreviation: 'SF', isLordsSpiritualParty: false },
          links: null,
        },
        {
          value: {
            id: 31,
            name: "People's Party",
            abbreviation: 'PP',
            isLordsSpiritualParty: false,
          },
          links: null,
        },
        {
          value: {
            id: 32,
            name: 'Co-operative Party',
            abbreviation: 'Co-op',
            isLordsSpiritualParty: false,
          },
          links: null,
        },
      ],
      totalResults: 0,
    }));

    for (const [nameContains, expectedId] of [
      ['Sinn Fein', '30'],
      ['sinn féin', '30'],
      ['People’s', '31'],
      ['Co–operative', '32'],
    ] as const) {
      const res = await runToolContract(ukparlLookupReference, {
        topic: 'parties',
        house: 'commons',
        nameContains,
      });
      expect(res.isError).not.toBe(true);
      expect(
        ukparlLookupReference.output.parse(res.structuredContent).items?.map((i) => i.id),
      ).toEqual([expectedId]);
    }

    const loneMark = await runToolContract(ukparlLookupReference, {
      topic: 'parties',
      house: 'commons',
      nameContains: '\u0301',
    });
    expect(loneMark.isError).not.toBe(true);
    expect(ukparlLookupReference.output.parse(loneMark.structuredContent).items).toEqual([]);
  });

  it('notes active-only scope on topic=departments (#72) and includes limit_exceeds_cap reason under UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    installReference(() => [{ id: 50, name: 'Ministry of Justice' }]);
    const depts = await runToolContract(ukparlLookupReference, { topic: 'departments' });
    expect(depts.isError).not.toBe(true);
    expect(String((depts.structuredContent as { notice?: string }).notice)).toContain(
      'Active departments cover current departments only; historical or merged department IDs also match bills.',
    );
    expect(text(depts)).toContain('Active departments cover current departments only');

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const rejected = await runToolContract(ukparlLookupReference, {
      topic: 'departments',
      limit: 51,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'limit_exceeds_cap',
          recovery: { hint: expect.stringContaining('ukparl_lookup_reference') },
        },
      },
    });
    expect(text(rejected)).toContain('Recovery:');
  });
});
