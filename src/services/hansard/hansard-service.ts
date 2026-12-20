/**
 * @fileoverview Spoken Hansard query mapping, lossless normalization and source pagination.
 * @module services/hansard/hansard-service
 */
import type { z } from '@cyanheads/mcp-ts-core';
import { invalidParams } from '@cyanheads/mcp-ts-core/errors';
import {
  invalidCursor,
  pageFor,
  readCollectionCursor,
} from '../parliament-http/parliament-cursors.js';
import { collectionOf } from '../parliament-http/parliament-delivery.js';
import {
  contractMismatch,
  getParliamentHttp,
  type ParliamentCall,
  type ParliamentHttpService,
} from '../parliament-http/parliament-http-service.js';
import type { House } from '../parliament-http/parliament-models.js';
import {
  type HansardContributionKindSchema,
  HansardItemSchema,
  type HansardSectionOrderSchema,
  type HansardSortOrderSchema,
  type RawHansardItemSchema,
  RawHansardSearchSchema,
} from './hansard-schemas.js';

/** Normalized search filters; date bounds are never inferred. */
export interface HansardSearchInput {
  contributionKind?: z.infer<typeof HansardContributionKindSchema> | undefined;
  cursor?: string | undefined;
  debateSectionId?: string | undefined;
  endDate?: string | undefined;
  house?: House | undefined;
  limit: number;
  memberId?: string | undefined;
  query?: string | undefined;
  sectionOrder?: z.infer<typeof HansardSectionOrderSchema> | undefined;
  sortOrder?: z.infer<typeof HansardSortOrderSchema> | undefined;
  startDate?: string | undefined;
}
function normalize(
  raw: z.infer<typeof RawHansardItemSchema>,
  kind: z.infer<typeof HansardContributionKindSchema>,
) {
  const {
    ItemId,
    ContributionExtId,
    ContributionTextFull,
    ContributionText,
    MemberId,
    DebateSectionId,
    ...rest
  } = raw;
  const full = Boolean(ContributionTextFull);
  return HansardItemSchema.parse({
    itemId: String(ItemId),
    contributionExtId: ContributionExtId,
    ...(MemberId !== undefined
      ? MemberId === null
        ? { memberId: null }
        : Number(MemberId) <= 0
          ? { memberId: null, sourceMemberId: String(MemberId) }
          : { memberId: String(MemberId) }
      : {}),
    ...(DebateSectionId !== undefined
      ? { debateSectionId: DebateSectionId === null ? null : String(DebateSectionId) }
      : {}),
    ...(full
      ? { text: ContributionTextFull }
      : {
          notice: `${kind === 'corrections' ? 'The Hansard Corrections API' : 'The Spoken API'} did not supply full contribution text. This summary preserves only the source preview; follow the official contribution link to inspect the published record.`,
        }),
    ...(ContributionText !== undefined ? { preview: ContributionText } : {}),
    memberName: rest.MemberName,
    attributedTo: rest.AttributedTo,
    hrsTag: rest.HRSTag,
    hansardSection: rest.HansardSection,
    timecode: rest.Timecode,
    debateSection: rest.DebateSection,
    debateSectionExtId: rest.DebateSectionExtId,
    sittingDate: rest.SittingDate,
    section: rest.Section,
    house: rest.House,
    orderInDebateSection: rest.OrderInDebateSection,
    debateSectionOrder: rest.DebateSectionOrder,
    rank: rest.Rank,
    textFormat: 'source_html_or_text',
    detailLevel: full ? 'complete' : 'summary',
    contributionUrl: `https://hansard-api.parliament.uk/search/parlisearchredirect.json?externalId=${encodeURIComponent(ContributionExtId)}`,
    ...(rest.DebateSectionExtId
      ? {
          debateUrl: `https://hansard-api.parliament.uk/search/parlisearchredirect.json?externalId=${encodeURIComponent(rest.DebateSectionExtId)}`,
        }
      : {}),
  });
}
/** Stateless source adapter; all calls share the transport's deadlines and origin backpressure. */
export class HansardService {
  private readonly http: ParliamentHttpService;
  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /** Search Spoken contributions without claiming this is a complete debate transcript. */
  async search(input: HansardSearchInput, call: ParliamentCall) {
    const conflicts: string[] = [];
    if (input.sectionOrder !== undefined && !input.debateSectionId)
      conflicts.push(
        'sectionOrder requires debateSectionId; omit sectionOrder or supply debateSectionId.',
      );
    if (input.sectionOrder === 'speaking' && input.query !== undefined)
      conflicts.push(
        'sectionOrder=speaking is incompatible with query (the source orders text matches by rank, not speaking order); omit query or use sectionOrder=source.',
      );
    if (conflicts.length)
      throw invalidParams(conflicts.join(' '), { reason: 'invalid_mode_arguments' });
    const { cursor: cursorText, limit, contributionKind = 'spoken', ...filters } = input;
    const cursor = readCollectionCursor(cursorText, {
      source: 'hansard',
      selector: contributionKind,
      filters,
      nativePageSize: limit,
    });
    if (cursor.nativePage !== undefined || cursor.intraPageOffset !== undefined)
      return invalidCursor();
    const route =
      contributionKind === 'corrections'
        ? '/search/contributions/Corrections.json'
        : '/search/contributions/Spoken.json';
    const baseQuery = {
      'queryParameters.searchTerm': input.query,
      'queryParameters.memberId': input.memberId === undefined ? undefined : Number(input.memberId),
      'queryParameters.house':
        input.house === undefined ? undefined : input.house === 'commons' ? 'Commons' : 'Lords',
      'queryParameters.startDate': input.startDate,
      'queryParameters.endDate': input.endDate,
      'queryParameters.debateSectionId':
        input.debateSectionId === undefined ? undefined : Number(input.debateSectionId),
      'queryParameters.orderBy': input.sortOrder,
    };
    const fetchPage = async (skip: number, take: number) => {
      const query = {
        ...baseQuery,
        'queryParameters.skip': skip,
        'queryParameters.take': take,
        'queryParameters.outputType': 'List',
      };
      const page = await this.http.get(
        call,
        'hansard',
        route,
        RawHansardSearchSchema,
        query,
        Object.keys(query),
      );
      if (
        input.query !== undefined &&
        (!page.data.SearchTerms || page.data.SearchTerms.length === 0)
      )
        throw invalidParams(
          `query ${JSON.stringify(input.query)} has no searchable words after Hansard tokenization; supply at least one searchable term or omit query.`,
          { reason: 'query_has_no_searchable_terms', query: input.query },
        );
      if (page.data.Results.length === 0 && skip < page.data.TotalResultCount)
        throw contractMismatch(
          'Hansard returned an empty page before its reported pagination total.',
        );
      return page;
    };
    const toItem = (row: z.infer<typeof RawHansardItemSchema>) => normalize(row, contributionKind);
    let result: Awaited<ReturnType<typeof fetchPage>>;
    let items: z.infer<typeof HansardItemSchema>[];
    if (input.sectionOrder === 'speaking') {
      const probe = await fetchPage(0, 1);
      const total = probe.data.TotalResultCount;
      if (total === 0 || cursor.offset >= total) {
        result = probe;
        items = [];
      } else if (total === 1 && cursor.offset === 0 && probe.data.Results.length === 1) {
        result = probe;
        items = probe.data.Results.map(toItem);
      } else {
        const remaining = total - cursor.offset;
        result = await fetchPage(Math.max(0, remaining - limit), Math.min(limit, remaining));
        items = result.data.Results.map(toItem).reverse();
        if (items.length === 0 && cursor.offset < result.data.TotalResultCount)
          throw contractMismatch(
            'Hansard returned an empty page before its reported pagination total.',
          );
      }
    } else {
      result = await fetchPage(cursor.offset, limit);
      items = result.data.Results.map(toItem);
    }
    const collection = collectionOf(items, (shown) => ({
      ...(input.query ? { query: input.query } : {}),
      source: result.source,
      items: shown,
      page: pageFor(cursor, shown.length, result.data.TotalResultCount),
      ...(result.data.SearchTerms !== undefined ? { searchTerms: result.data.SearchTerms } : {}),
      ...(result.data.SpokenResultCount !== undefined
        ? { spokenResultCount: result.data.SpokenResultCount }
        : {}),
      ...(result.data.WrittenResultCount !== undefined
        ? { writtenResultCount: result.data.WrittenResultCount }
        : {}),
      ...(result.data.CorrectionsResultCount !== undefined
        ? { correctionsResultCount: result.data.CorrectionsResultCount }
        : {}),
      ...(result.data.DivisionsResultCount !== undefined
        ? { divisionsResultCount: result.data.DivisionsResultCount }
        : {}),
    }));
    return { payload: collection.repage(items), collection };
  }
}
let service: HansardService | undefined;
/** Initialize after the shared transport; there is no owned timer or teardown requirement. */
export function initHansardService(http: ParliamentHttpService = getParliamentHttp()): void {
  service = new HansardService(http);
}
/** Access the initialized Spoken adapter. */
export function getHansardService(): HansardService {
  if (!service)
    throw new Error('Hansard service not initialized; call initHansardService in setup.');
  return service;
}
