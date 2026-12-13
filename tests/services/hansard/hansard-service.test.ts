/**
 * @fileoverview Spoken source mapping and lossless normalization through the real transport.
 * @module tests/services/hansard/hansard-service.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HansardService } from '@/services/hansard/hansard-service.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { contribution, installHansard, spoken } from './hansard-fixtures.js';

afterEach(() => {
  disposeParliamentHttp();
  vi.useRealTimers();
});
describe('HansardService', () => {
  it.each([
    ['SittingDateAsc', 'SittingDateAsc'],
    ['SittingDateDesc', 'SittingDateDesc'],
    [undefined, null],
  ] as const)('maps sortOrder %s to queryParameters.orderBy %s', async (sortOrder, orderBy) => {
    const requests = installHansard(() => spoken([contribution()]));
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await new HansardService(http).search({ limit: 5, query: 'synthetic', sortOrder }, call);
    expect(requests[0]!.searchParams.get('queryParameters.orderBy')).toBe(orderBy);
    expect(requests[0]!.searchParams.get('queryParameters.searchTerm')).toBe('synthetic');
  });

  it('preserves complete text, metadata, int64 IDs, procedural nulls and historical external IDs', async () => {
    const requests = installHansard(() =>
      spoken([
        {
          ...contribution(),
          ItemId: '9007199254740993',
          ContributionExtId: '12345678901234567890',
          MemberName: null,
          MemberId: null,
          AttributedTo: null,
        },
        { ItemId: 2, ContributionExtId: '2', ContributionText: 'Only preview' },
      ]),
    );
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new HansardService(http).search({ limit: 5 }, call);
    expect(result.payload.items[0]).toMatchObject({
      itemId: '9007199254740993',
      contributionExtId: '12345678901234567890',
      memberId: null,
      memberName: null,
      attributedTo: null,
      text: contribution().ContributionTextFull,
      preview: 'Preview only…',
      detailLevel: 'complete',
      hrsTag: 'hs_Para',
      hansardSection: 'AE-AH',
      timecode: '2005-01-10T12:34:56',
      debateSection: 'Synthetic debate',
      debateSectionId: '123',
      debateSectionExtId: 'debate/external',
      sittingDate: '2005-01-10T00:00:00',
      section: 'Commons Chamber',
      house: 'Commons',
      orderInDebateSection: 3,
      debateSectionOrder: 7,
      rank: 2,
    });
    const sparse = result.payload.items[1]!;
    expect(sparse).toMatchObject({
      itemId: '2',
      preview: 'Only preview',
      detailLevel: 'summary',
      notice: expect.stringContaining('did not supply full'),
    });
    expect(sparse).not.toHaveProperty('text');
    expect(sparse.memberId).toBeUndefined();
    expect(sparse.debateUrl).toBeUndefined();
    expect(result.payload).toMatchObject({
      source: { api: 'hansard', url: requests[0]!.href },
      spokenResultCount: 0,
      writtenResultCount: 2,
      correctionsResultCount: 3,
      divisionsResultCount: 4,
    });
    for (const item of result.payload.items) expect(item).not.toHaveProperty('source');
  });

  it.each([null, '', undefined])(
    'does not promote preview to full text when full is %j',
    async (full) => {
      installHansard(() => spoken([{ ...contribution(), ContributionTextFull: full }]));
      const http = getParliamentHttp();
      using call = http.beginCall(createMockContext());
      const result = await new HansardService(http).search({ limit: 5 }, call);
      expect(result.payload.items[0]).toMatchObject({
        detailLevel: 'summary',
        preview: 'Preview only…',
      });
      expect(result.payload.items[0]).not.toHaveProperty('text');
    },
  );

  it('reads a debateSectionId in ascending speaking order via take=1 probe and tail reversal', async () => {
    // Captured live from hansard-api.parliament.uk Spoken.json for debateSectionId=4979578.
    const take1Capture = {
      SearchTerms: null,
      SpokenResultCount: 0,
      WrittenResultCount: 0,
      CorrectionsResultCount: 0,
      DivisionsResultCount: 0,
      Results: [
        {
          MemberName: null,
          MemberId: null,
          AttributedTo: null,
          ItemId: 45008203,
          ContributionExtId: '25090852003047',
          ContributionText: 'Committee to withdraw immediately; reasons to be reported.',
          ContributionTextFull:
            '<em>Committee to withdraw immediately; reasons to be reported.</em>',
          HRSTag: 'hs_Para',
          HansardSection: 'CO-CQ',
          Timecode: null,
          DebateSection: ' Renters’ Rights Bill',
          DebateSectionId: 4979578,
          DebateSectionExtId: '299DEF27-D493-4B94-8C96-47E0163E45E3',
          SittingDate: '2025-09-08T00:00:00',
          Section: 'Commons Chamber',
          House: 'Commons',
          OrderInDebateSection: 164,
          DebateSectionOrder: 24,
          Rank: 0,
        },
      ],
      TotalResultCount: 106,
    };
    const tail5Capture = {
      SearchTerms: null,
      SpokenResultCount: 0,
      WrittenResultCount: 0,
      CorrectionsResultCount: 0,
      DivisionsResultCount: 0,
      Results: [
        {
          ...take1Capture.Results[0],
          ItemId: 45008064,
          ContributionExtId: 'ext-7',
          OrderInDebateSection: 7,
        },
        {
          ...take1Capture.Results[0],
          ItemId: 45008063,
          ContributionExtId: 'ext-6',
          OrderInDebateSection: 6,
        },
        {
          ...take1Capture.Results[0],
          ItemId: 45008062,
          ContributionExtId: 'ext-5',
          OrderInDebateSection: 5,
        },
        {
          ...take1Capture.Results[0],
          ItemId: 45008061,
          ContributionExtId: 'ext-3',
          OrderInDebateSection: 3,
        },
        {
          ...take1Capture.Results[0],
          ItemId: 45008060,
          ContributionExtId: 'ext-2',
          OrderInDebateSection: 2,
        },
      ],
      TotalResultCount: 106,
    };
    const requests = installHansard((url) =>
      url.searchParams.get('queryParameters.take') === '1' ? take1Capture : tail5Capture,
    );
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new HansardService(http).search(
      { debateSectionId: '4979578', sectionOrder: 'speaking', limit: 5 },
      call,
    );
    expect(
      requests.map((url) => [
        url.searchParams.get('queryParameters.skip'),
        url.searchParams.get('queryParameters.take'),
      ]),
    ).toEqual([
      ['0', '1'],
      ['101', '5'],
    ]);
    expect(result.payload.items.map((row) => row.orderInDebateSection)).toEqual([2, 3, 5, 6, 7]);
    expect(result.payload.page).toMatchObject({ returned: 5, total: 106, hasMore: true });
  });

  it('short-circuits sectionOrder=speaking after take=1 for empty, single-item, and past-end pages', async () => {
    const requests = installHansard((url) => {
      const section = url.searchParams.get('queryParameters.debateSectionId');
      if (section === '999') return spoken([], 0);
      return spoken([{ ...contribution(1), OrderInDebateSection: 2 }], 1);
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const empty = await new HansardService(http).search(
      { debateSectionId: '999', sectionOrder: 'speaking', limit: 5 },
      call,
    );
    expect(empty.payload.items).toEqual([]);
    expect(empty.payload.page).toEqual({ returned: 0, total: 0, hasMore: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get('queryParameters.take')).toBe('1');

    const single = await new HansardService(http).search(
      { debateSectionId: '123', sectionOrder: 'speaking', limit: 5 },
      call,
    );
    expect(single.payload.items.map((row) => row.orderInDebateSection)).toEqual([2]);
    expect(single.payload.page).toEqual({ returned: 1, total: 1, hasMore: false });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.searchParams.get('queryParameters.take')).toBe('1');

    // Past-end cursor: first page at total=5 yields nextCursor at offset 3, then section shrinks to 2.
    disposeParliamentHttp();
    let stage = 0;
    const pastEndReqs = installHansard((url) => {
      const take = Number(url.searchParams.get('queryParameters.take'));
      if (stage === 0) {
        return take === 1
          ? spoken([{ ...contribution(5), OrderInDebateSection: 5 }], 5)
          : spoken(
              [
                { ...contribution(3), OrderInDebateSection: 3 },
                { ...contribution(2), OrderInDebateSection: 2 },
                { ...contribution(1), OrderInDebateSection: 1 },
              ],
              5,
            );
      }
      return spoken([{ ...contribution(2), OrderInDebateSection: 2 }], 2);
    });
    const http2 = getParliamentHttp();
    using call2 = http2.beginCall(createMockContext());
    const p1 = await new HansardService(http2).search(
      { debateSectionId: '555', sectionOrder: 'speaking', limit: 3 },
      call2,
    );
    stage = 1;
    const beforePastEnd = pastEndReqs.length;
    const pastEnd = await new HansardService(http2).search(
      {
        debateSectionId: '555',
        sectionOrder: 'speaking',
        limit: 3,
        cursor: p1.payload.page.nextCursor,
      },
      call2,
    );
    expect(pastEnd.payload.items).toEqual([]);
    expect(pastEnd.payload.page).toEqual({ returned: 0, total: 2, hasMore: false });
    expect(pastEndReqs).toHaveLength(beforePastEnd + 1);
  });

  it('rejects sectionOrder=speaking as contract mismatch if the section shrinks mid-call, and surfaces probe or tail failures', async () => {
    installHansard((url) => {
      const take = Number(url.searchParams.get('queryParameters.take'));
      return take === 1
        ? spoken([{ ...contribution(10), OrderInDebateSection: 10 }], 10)
        : spoken([], 4);
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      new HansardService(http).search(
        { debateSectionId: '777', sectionOrder: 'speaking', limit: 5 },
        call,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_contract_mismatch', retryable: false },
    });

    const failureCases = [
      ['probe', () => new Response('Not Found', { status: 404 }), 'http_route_missing'],
      [
        'probe',
        () => new Response('Slow down', { status: 429, headers: { 'Retry-After': '120' } }),
        'http_rate_limited',
      ],
      ['tail', () => new Response('Boom', { status: 500 }), 'http_server_error'],
      [
        'tail',
        () =>
          new Response('<html>Maintenance</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        'upstream_html',
      ],
    ] as const;

    for (const [phase, makeFailure, expectedReason] of failureCases) {
      vi.useFakeTimers();
      disposeParliamentHttp();
      installHansard((url) => {
        const take = Number(url.searchParams.get('queryParameters.take'));
        if (phase === 'probe' && take === 1) return makeFailure();
        if (phase === 'tail' && take !== 1) return makeFailure();
        return spoken([{ ...contribution(10), OrderInDebateSection: 10 }], 10);
      });
      const failHttp = getParliamentHttp();
      using failCall = failHttp.beginCall(createMockContext());
      const rejected = expect(
        new HansardService(failHttp).search(
          { debateSectionId: '777', sectionOrder: 'speaking', limit: 5 },
          failCall,
        ),
      ).rejects.toMatchObject({ data: { reason: expectedReason } });
      await vi.runAllTimersAsync();
      await rejected;
      vi.useRealTimers();
    }
  });

  it('routes contributionKind=corrections to Corrections.json with identical allowlist, kind-aware missing-text notice, and speaking reversal', async () => {
    // Captured live from hansard-api.parliament.uk Corrections.json for debateSectionId=4826585.
    const correctionsSectionCapture = {
      SearchTerms: null,
      SpokenResultCount: 0,
      WrittenResultCount: 0,
      CorrectionsResultCount: 0,
      DivisionsResultCount: 0,
      Results: [
        {
          MemberName: 'Catherine McKinnell',
          MemberId: 4125,
          AttributedTo: 'Catherine McKinnell',
          ItemId: 42198486,
          ContributionExtId: '728DEEF4-DB34-4BAF-93E5-842556D6D6CD',
          ContributionText: 'Corrected preview',
          ContributionTextFull:
            'It made it clear that <strong>if family group decision making cannot be conducted</strong> before a child becomes looked after.',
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
          ContributionText: 'Original preview',
          ContributionTextFull:
            '<span id="vol_col126" class="cross-reference" data-external-id="F046B4EC-563C-40B3-8D74-97E372537112"><em>[Official Report]</em></span>',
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
        {
          MemberName: null,
          MemberId: null,
          AttributedTo: null,
          ItemId: 42198484,
          ContributionExtId: '25013030000014',
          ContributionText: 'Procedural extract preview',
          ContributionTextFull: null,
          HRSTag: 'hs_Para',
          HansardSection: 'M2-M2',
          Timecode: null,
          DebateSection: 'Education',
          DebateSectionId: 4826585,
          DebateSectionExtId: 'A32F653A-D4E8-4B3B-8150-E1DB6602E29D',
          SittingDate: '2025-01-30T00:00:00',
          Section: 'Written Corrections',
          House: 'Commons',
          OrderInDebateSection: 2,
          DebateSectionOrder: 5,
          Rank: 0,
        },
        {
          MemberName: null,
          MemberId: null,
          AttributedTo: null,
          ItemId: 42198483,
          ContributionExtId: '25013030000024',
          ContributionText: 'Children’s Wellbeing and Schools Bill',
          ContributionTextFull: 'Children’s Wellbeing and Schools Bill',
          HRSTag: 'hs_8Correction',
          HansardSection: 'M2-M2',
          Timecode: null,
          DebateSection: 'Education',
          DebateSectionId: 4826585,
          DebateSectionExtId: 'A32F653A-D4E8-4B3B-8150-E1DB6602E29D',
          SittingDate: '2025-01-30T00:00:00',
          Section: 'Written Corrections',
          House: 'Commons',
          OrderInDebateSection: 1,
          DebateSectionOrder: 5,
          Rank: 0,
        },
      ],
      TotalResultCount: 4,
    };
    const requests = installHansard((url) => {
      const skip = Number(url.searchParams.get('queryParameters.skip'));
      const take = Number(url.searchParams.get('queryParameters.take'));
      return {
        ...correctionsSectionCapture,
        Results: correctionsSectionCapture.Results.slice(skip, skip + take),
      };
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await new HansardService(http).search(
      {
        contributionKind: 'corrections',
        debateSectionId: '4826585',
        sectionOrder: 'speaking',
        limit: 10,
      },
      call,
    );
    expect(requests.map((url) => url.pathname)).toEqual([
      '/search/contributions/Corrections.json',
      '/search/contributions/Corrections.json',
    ]);
    expect(result.payload.items.map((row) => row.orderInDebateSection)).toEqual([1, 2, 3, 4]);
    expect(result.payload.items[2]!.text).toContain(
      'data-external-id="F046B4EC-563C-40B3-8D74-97E372537112"',
    );
    // Missing full text on a correction row must not claim the Spoken API.
    expect(result.payload.items[1]).toMatchObject({
      detailLevel: 'summary',
      notice: expect.stringContaining('did not supply full'),
    });
    expect(result.payload.items[1]!.notice).not.toContain('Spoken API');

    // Cursor minted under corrections is rejected under spoken and vice versa.
    const corrPage1 = await new HansardService(http).search(
      { contributionKind: 'corrections', debateSectionId: '4826585', limit: 2 },
      call,
    );
    const spokenPage1 = await new HansardService(http).search(
      { contributionKind: 'spoken', debateSectionId: '4826585', limit: 2 },
      call,
    );
    const countBefore = requests.length;
    await expect(
      new HansardService(http).search(
        {
          contributionKind: 'spoken',
          debateSectionId: '4826585',
          limit: 2,
          cursor: corrPage1.payload.page.nextCursor,
        },
        call,
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    await expect(
      new HansardService(http).search(
        {
          contributionKind: 'corrections',
          debateSectionId: '4826585',
          limit: 2,
          cursor: spokenPage1.payload.page.nextCursor,
        },
        call,
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    expect(requests).toHaveLength(countBefore);

    // Omitting contributionKind matches an explicit spoken cursor.
    const omittedResume = await new HansardService(http).search(
      {
        debateSectionId: '4826585',
        limit: 2,
        cursor: spokenPage1.payload.page.nextCursor,
      },
      call,
    );
    expect(omittedResume.payload.items).toHaveLength(2);
    expect(requests.at(-1)!.pathname).toBe('/search/contributions/Spoken.json');
  });
});
