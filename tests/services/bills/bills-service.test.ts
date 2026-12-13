/**
 * @fileoverview Bills source selection, paging and normalization through real HTTP validation.
 * @module tests/services/bills/bills-service.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeBillsService, getBillsService } from '@/services/bills/bills-service.js';
import {
  CollectionCursorSchema,
  decodeCursor,
  encodeCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import {
  amendment,
  amendmentDetail,
  bill,
  installBills,
  motion,
  page,
  publication,
  stage,
} from './bills-fixtures.js';

afterEach(() => {
  disposeBillsService();
  disposeParliamentHttp();
});

describe('BillsService authoritative queries', () => {
  it('reads every reference page then uses only exact verified query keys and repeated arrays', async () => {
    const requests = installBills((url) => {
      if (url.pathname === '/api/v1/Stages')
        return url.searchParams.get('Skip') === '0'
          ? page([{ id: 7, name: 'First' }], 2)
          : page([{ id: 8, name: 'Second' }], 2);
      if (url.pathname === '/api/v1/BillTypes') return page([{ id: 9 }, { id: 10 }]);
      if (url.pathname === '/api/v1/Bills') return page([bill()]);
      throw new Error(`Unexpected route ${url}`);
    });
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getBillsService().search(
      {
        query: 'Synthetic & Bill',
        house: 'lords',
        sessionId: '35',
        memberId: '77',
        stageIds: ['7', '8'],
        billTypeIds: ['9', '10'],
        limit: 2,
      },
      call,
    );
    await getBillsService().search({ stageIds: ['8'], billTypeIds: ['9'], limit: 2 }, call);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/v1/Stages',
      '/api/v1/Stages',
      '/api/v1/BillTypes',
      '/api/v1/Bills',
      '/api/v1/Bills',
    ]);
    expect([...requests[1]!.searchParams]).toEqual([
      ['Skip', '1'],
      ['Take', '100'],
    ]);
    expect([...requests[3]!.searchParams]).toEqual([
      ['SearchTerm', 'Synthetic & Bill'],
      ['CurrentHouse', 'Lords'],
      ['Session', '35'],
      ['MemberId', '77'],
      ['BillStage', '7'],
      ['BillStage', '8'],
      ['BillType', '9'],
      ['BillType', '10'],
      ['Skip', '0'],
      ['Take', '2'],
    ]);
    expect(requests.every((url) => url.origin === 'https://bills-api.parliament.uk')).toBe(true);
    expect(result.payload.items[0]).toMatchObject({
      billId: '11',
      includedSessionIds: ['34', '35'],
      currentStage: {
        id: '101',
        stageId: '7',
        house: 'unassigned',
        stageSittings: [{ id: '201' }, { id: '202' }],
      },
      detailLevel: 'summary',
    });
  });

  it('rejects a reference ID only after reading the complete authoritative set', async () => {
    const requests = installBills((url) =>
      url.searchParams.get('Skip') === '0' ? page([{ id: 7 }], 2) : page([{ id: 8 }], 2),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    await expect(
      getBillsService().search({ stageIds: ['99'], limit: 10 }, call),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message:
        'stageIds 99 is not a bill stage reference ID; call ukparl_lookup_reference with topic=bill_stages.',
      data: { reason: 'unknown_reference_id' },
    });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Stages', '/api/v1/Stages']);
  });

  it('rejects a repeated reference ID across pages without caching the invalid directory', async () => {
    let generation = 0;
    const requests = installBills((url) => {
      if (url.searchParams.get('Skip') === '0') {
        generation++;
        return page([{ id: 7 }], 2);
      }
      return page([{ id: generation === 1 ? 7 : 8 }], 2);
    });
    using call = getParliamentHttp().beginCall(createMockContext());
    const service = getBillsService();
    await expect(service.references('bill_stages', call)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });
    const directory = await service.references('bill_stages', call);
    expect(directory.items.map(({ id }) => id)).toEqual(['7', '8']);
    expect(requests.map((url) => url.searchParams.get('Skip'))).toEqual(['0', '1', '0', '1']);
  });

  it('retains all reference provenance after a failed refresh, then discovers new IDs from a complete refresh', async () => {
    let generation = 0;
    const requests = installBills((url) => {
      if (url.pathname === '/api/v1/Bills') return page([bill()]);
      if (url.pathname !== '/api/v1/Stages') throw new Error(`Unexpected route ${url}`);
      if (url.searchParams.get('Skip') === '0') {
        generation++;
        return page([{ id: 7, name: 'First stage' }], 2);
      }
      if (generation === 2) return page([], 2);
      return page([{ id: generation === 1 ? 8 : 9 }], 2);
    });
    using call = getParliamentHttp().beginCall(createMockContext());
    const service = getBillsService();
    const first = await service.references('bill_stages', call);
    const provenance = structuredClone(first.sources);
    first.items[0]!.name = 'Mutated stage';
    first.sources[1]!.url = 'https://example.org';
    await expect(service.search({ stageIds: ['9'], limit: 10 }, call)).rejects.toMatchObject({
      data: { reason: 'upstream_contract_mismatch' },
    });
    expect(await service.references('bill_stages', call)).toEqual({
      items: [{ id: '7', name: 'First stage' }, { id: '8' }],
      sources: provenance,
    });
    expect(requests.map((url) => url.pathname)).toEqual(Array(4).fill('/api/v1/Stages'));

    await service.search({ stageIds: ['7', '9'], limit: 10 }, call);
    expect(requests.slice(4).map((url) => url.pathname)).toEqual([
      '/api/v1/Stages',
      '/api/v1/Stages',
      '/api/v1/Bills',
    ]);
    expect(requests[6]!.searchParams.getAll('BillStage')).toEqual(['7', '9']);
  });

  it('names deduplicated rejected IDs in input order across stageIds and billTypeIds in one error before searching', async () => {
    const requests = installBills((url) => {
      if (url.pathname === '/api/v1/Stages') return page([{ id: 6, name: 'Committee stage' }]);
      if (url.pathname === '/api/v1/BillTypes') return page([{ id: 1, name: 'Government Bill' }]);
      throw new Error(`Unexpected route ${url}`);
    });
    using call = getParliamentHttp().beginCall(createMockContext());
    await expect(
      getBillsService().search(
        {
          stageIds: ['6', '999', '888', '999'],
          billTypeIds: ['777', '1', '666', '777'],
          limit: 10,
        },
        call,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      message:
        'stageIds 999, 888 are not bill stage reference IDs; call ukparl_lookup_reference with topic=bill_stages. billTypeIds 777, 666 are not bill type reference IDs; call ukparl_lookup_reference with topic=bill_types.',
      data: { reason: 'unknown_reference_id' },
    });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Stages', '/api/v1/BillTypes']);
  });

  it.each([
    { position: 'first', route: () => page([], 4), requestCount: 1 },
    {
      position: 'second',
      route: (url: URL) =>
        url.searchParams.get('Skip') === '0' ? page([{ id: 9 }], 3) : page([], 3),
      requestCount: 2,
    },
  ])(
    'does not turn an incomplete $position reference page into an unknown-ID verdict',
    async ({ route, requestCount }) => {
      const requests = installBills(route);
      using call = getParliamentHttp().beginCall(createMockContext());
      await expect(getBillsService().references('bill_types', call)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'Bills reference pagination ended before its advertised total.',
        data: { reason: 'upstream_contract_mismatch', retryable: false },
      });
      expect(requests).toHaveLength(requestCount);
    },
  );

  it.each([
    [
      'totalResults drift between pages',
      (url: URL) =>
        url.searchParams.get('Skip') === '0' ? page([{ id: 7 }], 2) : page([{ id: 8 }], 3),
    ],
    ['overshoot past advertised total', () => page([{ id: 7 }, { id: 8 }], 1)],
  ])('rejects Bills reference %s as upstream_contract_mismatch', async (_case, route) => {
    installBills(route);
    using call = getParliamentHttp().beginCall(createMockContext());
    await expect(getBillsService().references('bill_stages', call)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });
  });

  it('advances by emitted rows and rejects changed filter bindings before search I/O', async () => {
    const requests = installBills((url) =>
      page([bill(Number(url.searchParams.get('Skip')) + 11)], 3),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const first = await getBillsService().search({ query: 'Synthetic', limit: 1 }, call);
    const cursor = first.payload.page.nextCursor!;
    const second = await getBillsService().search({ query: 'Synthetic', limit: 1, cursor }, call);
    expect(second.payload.items[0]?.billId).toBe('12');
    expect(requests[1]?.searchParams.get('Skip')).toBe('1');
    await expect(
      getBillsService().search({ query: 'Changed', limit: 1, cursor }, call),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    expect(requests).toHaveLength(2);
  });
});

describe('BillsService selected complete records', () => {
  it('keeps an explicitly unenacted overview metadata-only', async () => {
    const requests = installBills(() => bill());
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getBillsService().get({ billId: '11', section: 'overview' }, call);
    expect(result.payload.legislationHandoff).toEqual({ status: 'not_enacted', links: [] });
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Bills/11']);
  });
  it('pages publications locally, preserves all links/files and finds only supplied statute URLs', async () => {
    const requests = installBills((url) =>
      url.pathname.endsWith('/Publications')
        ? { billId: 11, publications: [publication(), publication(302), publication(303)] }
        : { ...bill(), isAct: true },
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const first = await getBillsService().get(
      { billId: '11', section: 'publications', limit: 2 },
      call,
    );
    expect(first.payload).toMatchObject({
      items: [
        {
          id: '301',
          house: 'unassigned',
          links: [{ id: '401' }, { id: '402' }],
          files: [{ id: '501' }, { id: '502', downloadUrl: null }],
        },
        { id: '302' },
      ],
      page: { returned: 2, total: 3, hasMore: true },
      legislationHandoff: {
        status: 'authoritative_link',
        links: expect.arrayContaining([
          expect.objectContaining({
            url: 'https://www.legislation.gov.uk/ukpga/2026/1/contents',
            documentId: '402',
          }),
        ]),
      },
    });
    const last = await getBillsService().get(
      { billId: '11', section: 'publications', limit: 2, cursor: first.payload.page!.nextCursor! },
      call,
    );
    expect(last.payload).toMatchObject({
      items: [{ id: '303' }],
      page: { returned: 1, total: 3, hasMore: false },
    });
    expect(last.payload.page).not.toHaveProperty('nextCursor');
    expect(
      requests
        .filter((url) => url.pathname.endsWith('/Publications'))
        .every((url) => url.search === ''),
    ).toBe(true);
  });

  it.each([
    ['stages', undefined, '/api/v1/Bills/11/Stages', stage()],
    ['amendments', '101', '/api/v1/Bills/11/Stages/101/Amendments', amendment()],
    [
      'motions',
      '101',
      '/api/v1/Bills/11/Stages/101/PingPongItems',
      { type: 'Motion', motion: { id: 601, summary: 'A motion' } },
    ],
  ] as const)('reads only %s using native Skip/Take', async (section, billStageId, path, row) => {
    const requests = installBills((url) =>
      url.pathname === '/api/v1/Bills/11' ? bill() : page([row], 3),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getBillsService().get(
      { billId: '11', section, billStageId, limit: 1 },
      call,
    );
    expect(requests.map((url) => url.pathname)).toEqual(['/api/v1/Bills/11', path]);
    expect([...requests[1]!.searchParams]).toEqual([
      ['Skip', '0'],
      ['Take', '1'],
    ]);
    expect(result.payload).toMatchObject({
      found: true,
      section,
      page: { returned: 1, total: 3, hasMore: true },
      detailLevel: section === 'stages' ? 'complete' : 'summary',
    });
  });

  it.each(['Motion', 'Amendment'] as const)(
    'keeps every %s group relationship beyond the first group',
    async (type) => {
      installBills((url) => (url.pathname === '/api/v1/Bills/11' ? bill() : motion(type)));
      using call = getParliamentHttp().beginCall(createMockContext());
      const result = await getBillsService().get(
        { billId: '11', section: 'motion', billStageId: '101', itemId: '601' },
        call,
      );
      expect(result.payload.record).toMatchObject({
        id: '601',
        itemKind: type,
        motionGroups: [{ amendmentIndices: [0, 1] }, { amendmentIndices: [2] }],
        amendmentGroups: [{ amendmentIndices: [3, 4] }],
        relatedAmendments: [
          { number: '1', groupKind: 'motionGroups', groupIndex: 0, amendmentIndex: 0 },
          { number: '2', groupKind: 'motionGroups', groupIndex: 0, amendmentIndex: 1 },
          { number: '3', groupKind: 'motionGroups', groupIndex: 1, amendmentIndex: 0 },
          { number: '4', groupKind: 'amendmentGroups', groupIndex: 0, amendmentIndex: 0 },
          {
            number: '5',
            groupKind: 'amendmentGroups',
            groupIndex: 0,
            amendmentIndex: 1,
            text: [{ text: 'Related 5 full text' }],
          },
        ],
      });
    },
  );

  it('returns an explicit empty publication page past the end without fabricating another cursor', async () => {
    installBills((url) =>
      url.pathname.endsWith('/Publications')
        ? { billId: 11, publications: [publication(), publication(302)] }
        : bill(),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const first = await getBillsService().get(
      { billId: '11', section: 'publications', limit: 1 },
      call,
    );
    const cursor = encodeCursor({
      ...decodeCursor(first.payload.page!.nextCursor!, CollectionCursorSchema),
      offset: 99,
    });
    const result = await getBillsService().get(
      { billId: '11', section: 'publications', limit: 1, cursor },
      call,
    );
    expect(result.payload).toMatchObject({
      found: true,
      items: [],
      page: { returned: 0, total: 2, hasMore: false },
    });
    expect(result.payload.page).not.toHaveProperty('nextCursor');
  });

  it('retrieves amendmentId rather than generic id zero and preserves complete lines', async () => {
    const requests = installBills((url) =>
      url.pathname === '/api/v1/Bills/11' ? bill() : amendmentDetail(),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getBillsService().get(
      { billId: '11', section: 'amendment', billStageId: '101', itemId: '901' },
      call,
    );
    expect(requests[1]?.pathname).toBe('/api/v1/Bills/11/Stages/101/Amendments/901');
    expect(result.payload.record).toMatchObject({
      id: '0',
      amendmentId: '901',
      amendmentLines: amendmentDetail().amendmentLines,
      explanatoryText: amendmentDetail().explanatoryText,
    });
  });

  it('flags ignored Commons-only decision filters when Lords stage amendments return mismatched decisions', async () => {
    // Captured live from bills-api.parliament.uk /api/v1/Bills/3764/Stages/19940/Amendments (Lords Report).
    const lordsStageSample = {
      items: [
        {
          summaryText: ['Clause 11, page 18, line 9, at end insert—'],
          amendmentId: 10023093,
          amendmentType: 'EditBillBody',
          clause: 11,
          schedule: null,
          pageNumber: 18,
          lineNumber: 9,
          amendmentPosition: '',
          marshalledListText: '47',
          dNum: 'hol323',
          id: 0,
          billId: 3764,
          billStageId: 19940,
          statusIndicator: null,
          decision: 'Withdrawn',
          decisionExplanation:
            'The amendment was withdrawn after debate and no decision was taken on it.',
          sponsors: [
            {
              isLead: true,
              sortOrder: 1,
              memberId: 1934,
              name: 'Baroness Miller of Chilthorne Domer',
              party: 'Liberal Democrat',
              partyColour: 'fc7d0b',
              house: 'Lords',
              memberPhoto: 'https://members-api.parliament.uk/api/Members/1934/Thumbnail',
              memberPage: 'https://members.parliament.uk/member/1934/contact',
              memberFrom: 'Life peer',
            },
          ],
        },
        {
          summaryText: ['Clause 41, page 58, line 4, leave out “on the balance of probabilities”'],
          amendmentId: 10024378,
          amendmentType: 'EditBillBody',
          clause: 41,
          schedule: null,
          pageNumber: 58,
          lineNumber: 4,
          amendmentPosition: '',
          marshalledListText: '87',
          dNum: 'hol356',
          id: 0,
          billId: 3764,
          billStageId: 19940,
          statusIndicator: null,
          decision: 'Agreed',
          decisionExplanation: 'This amendment was agreed to.',
          sponsors: [],
        },
      ],
      totalResults: 132,
      itemsPerPage: 2,
    };
    installBills((url) =>
      url.pathname === '/api/v1/Bills/3764' ? bill(3764, "Renters' Rights Bill") : lordsStageSample,
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    for (const decision of ['NotCalled', 'NegativedOnDivision', 'AgreedOnDivision'] as const) {
      const ignored = await getBillsService().get(
        { billId: '3764', section: 'amendments', billStageId: '19940', decision, limit: 3 },
        call,
      );
      expect(ignored).toMatchObject({ decisionIgnored: true });
      expect(ignored.payload).toMatchObject({
        found: true,
        section: 'amendments',
        billId: '3764',
        items: [],
        page: { returned: 0, total: 0, hasMore: false },
        detailLevel: 'summary',
        source: {
          api: 'bills',
          url: `https://bills-api.parliament.uk/api/v1/Bills/3764/Stages/19940/Amendments?Skip=0&Take=3&Decision=${decision}`,
        },
      });
      expect(ignored.payload.page).not.toHaveProperty('nextCursor');
    }
    const all = await getBillsService().get(
      { billId: '3764', section: 'amendments', billStageId: '19940', decision: 'All', limit: 3 },
      call,
    );
    expect(all).not.toMatchObject({ decisionIgnored: true });
    expect(all.payload.items).toHaveLength(2);
    expect(all.payload.page).toMatchObject({ returned: 2, total: 132, hasMore: true });
  });
});
