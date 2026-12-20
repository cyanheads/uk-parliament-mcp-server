/**
 * @fileoverview Search complete Spoken contributions with explicit historical coverage.
 * @module mcp-server/tools/definitions/ukparl-search-hansard.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  HANSARD_COVERAGE,
  HansardContributionKindSchema,
  HansardCoverageSchema,
  HansardItemSchema,
  HansardSectionOrderSchema,
  HansardSortOrderSchema,
} from '@/services/hansard/hansard-schemas.js';
import { getHansardService } from '@/services/hansard/hansard-service.js';
import {
  DeliveryShape,
  deliverPayload,
  enrichmentField,
  formatData,
} from '@/services/parliament-http/parliament-delivery.js';
import { getParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  DateShapeSchema,
  HouseSchema,
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
  validateDateRange,
} from '@/services/parliament-http/parliament-models.js';

const LIMIT_CAP = 100;

/** Discover Spoken contributions, retaining full source text and independent collection/content cursors. */
export const ukparlSearchHansard = tool('ukparl_search_hansard', {
  title: 'Search spoken Hansard',
  description:
    'Search spoken Westminster Hansard contributions or published corrections (contributionKind=corrections; query directly when needed, as Spoken correctionsResultCount can be 0 on topic queries) by topic, member, House, date or numeric debateSectionId. Results run newest sitting first; sortOrder=SittingDateAsc starts from the oldest sitting. Returns full source text where supplied, including HTML; previews are labelled summaries. Repeat with debateSectionId to read that section (sectionOrder=speaking without query gives ascending order), which is not a full debate transcript. Historical completeness is not guaranteed (2004–2006 website warning despite some API records); see ukparl_lookup_reference topic=coverage. Follow cursors unchanged and contentCursor for oversized text; retry timeouts with shorter date windows.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    contributionKind: HansardContributionKindSchema.default('spoken').describe(
      'spoken (default) or corrections (published corrections).',
    ),
    query: optionalText(z.string().trim().min(1)).describe(
      'Contribution search text; no date range is inferred.',
    ),
    memberId: optionalText(IdSchema).describe(
      'Members API identifier discovered with ukparl_search_members.',
    ),
    house: optionalText(HouseSchema).describe(
      'Commons or Lords; exact official House aliases are accepted.',
    ),
    startDate: optionalText(DateShapeSchema).describe(
      'Inclusive earliest sitting date, real YYYY-MM-DD; no inferred archive cutoff.',
    ),
    endDate: optionalText(DateShapeSchema).describe(
      'Inclusive latest sitting date, real YYYY-MM-DD; must not precede startDate.',
    ),
    debateSectionId: optionalText(IdSchema).describe(
      'Returned numeric debateSectionId, distinct from external IDs. Sections keep reverse source order; pass sectionOrder=speaking (without query) for ascending orderInDebateSection.',
    ),
    sectionOrder: optionalText(HansardSectionOrderSchema).describe(
      'Section order: speaking (ascending orderInDebateSection; no query) or source (reverse). Requires debateSectionId.',
    ),
    sortOrder: optionalText(HansardSortOrderSchema).describe(
      'Sitting-date order: SittingDateDesc (newest first, the source default) or SittingDateAsc (oldest first). Contributions within one sitting keep source order unless sectionOrder=speaking.',
    ),
    limit: limitInputSchema({ defaultLimit: 5, maxCap: LIMIT_CAP }).describe(
      `Whole contributions; default 5, cap ${LIMIT_CAP}.`,
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection continuation; repeat the same contributionKind, filters, sortOrder and sectionOrder. It resumes at its offset under any limit.',
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque lossless content continuation; preserve original selection and collection cursor.',
    ),
  }),
  output: z.object({
    ...DeliveryShape,
    query: z
      .string()
      .optional()
      .describe('Complete normalized search text, reconstructable during content delivery.'),
    source: SourceSchema.optional().describe(
      'Exact official Spoken request provenance, including empty pages.',
    ),
    items: z
      .array(HansardItemSchema.describe('One source Spoken contribution with exact text.'))
      .optional()
      .describe(
        'Whole Spoken contributions ordered by sitting date per sortOrder (text searches order by rank descending within a sitting date), or ascending by orderInDebateSection when sectionOrder=speaking.',
      ),
    page: PageSchema.optional().describe(
      'Actual emitted whole-item continuation, independent of content delivery.',
    ),
    searchTerms: z
      .array(z.string().describe('Source parsed search term.'))
      .nullable()
      .optional()
      .describe('Source parsed terms, including explicit null.'),
    spokenResultCount: z
      .number()
      .int()
      .optional()
      .describe('Source SpokenResultCount, distinct from total matches.'),
    writtenResultCount: z.number().int().optional().describe('Source WrittenResultCount metadata.'),
    correctionsResultCount: z
      .number()
      .int()
      .optional()
      .describe('Source CorrectionsResultCount metadata.'),
    divisionsResultCount: z
      .number()
      .int()
      .optional()
      .describe('Source DivisionsResultCount metadata.'),
  }),
  enrichment: {
    applied: z
      .object({
        contributionKind: HansardContributionKindSchema.describe('Applied contribution kind.'),
        queryLocation: z
          .literal('/query')
          .optional()
          .describe('Complete query is retained at /query in the selected payload.'),
        memberId: z.string().optional().describe('Applied Members API identifier.'),
        house: z.string().optional().describe('Applied canonical House.'),
        startDate: z.string().optional().describe('Applied inclusive start date, unchanged.'),
        endDate: z.string().optional().describe('Applied inclusive end date, unchanged.'),
        debateSectionId: z.string().optional().describe('Applied numeric section filter.'),
        sectionOrder: HansardSectionOrderSchema.optional().describe(
          'Applied section order; absent when omitted.',
        ),
        sortOrder: HansardSortOrderSchema.optional().describe(
          'Applied sitting-date order; absent when the source default applies.',
        ),
        dateSemantics: z
          .literal('sitting_date_inclusive_no_inferred_window')
          .describe('Date filters use sitting dates without a default range.'),
        source: z.literal('hansard').describe('Official Spoken Hansard API namespace.'),
        limit: z.number().int().describe('Effective per-call whole-contribution limit.'),
      })
      .describe('Normalized filters and actual workload.'),
    coverage: HansardCoverageSchema.describe(
      'Historical source facts; samples never establish complete coverage.',
    ),
    notice: z
      .string()
      .optional()
      .describe('Licence, coverage, missing-text, empty-result and clamped-limit guidance.'),
    requestedLimit: z
      .number()
      .int()
      .optional()
      .describe('Original request when above the workload cap.'),
    totalCount: z.number().int().optional().describe('Source TotalResultCount.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Further whole contributions remain; follow the collection cursor.'),
    shown: z
      .number()
      .int()
      .optional()
      .describe('Whole contributions emitted or selected for reconstruction.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('Whole-contribution page-size ceiling; a larger limit is clamped to it.'),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
    coverage: { render: enrichmentField('coverage') },
    notice: { render: enrichmentField('notice') },
    requestedLimit: { render: enrichmentField('requestedLimit') },
    totalCount: { render: enrichmentField('totalCount') },
    truncated: { render: enrichmentField('truncated') },
    shown: { render: enrichmentField('shown') },
    cap: { render: enrichmentField('cap') },
  },
  errors: [
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_hansard with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_hansard later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_hansard later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_hansard with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_hansard with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_hansard; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'sectionOrder is supplied without debateSectionId, or sectionOrder=speaking is combined with query.',
      recovery:
        'Supply debateSectionId when using sectionOrder, and omit query or use sectionOrder=source, then repeat ukparl_search_hansard.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Collection or content cursor is invalid or bound to another selection.',
      recovery:
        'Repeat ukparl_search_hansard with the same filters and no cursor or contentCursor to start a new page sequence.',
      thrownBy: 'service',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      when: 'Selected contribution data changed during content reconstruction.',
      recovery:
        'Repeat ukparl_search_hansard with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Date bounds are impossible or reversed.',
      recovery:
        'Call ukparl_lookup_reference with topic=coverage, then repeat this tool with valid ordered calendar dates.',
      thrownBy: 'service',
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Hansard origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_search_hansard with the same filters.',
      thrownBy: 'service',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 45-second call deadline elapsed while searching Spoken contributions.',
      recovery:
        'Repeat ukparl_search_hansard once after a short wait; if it times out again, use shorter date windows and the same remaining filters.',
      thrownBy: 'service',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_hansard with shorter date windows, a memberId or a debateSectionId, and the same remaining filters; retry later if it still fails.',
      thrownBy: 'service',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_search_hansard later with the same filters; report the missing official API route if HTTP 404 persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_hansard with the same filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_hansard in a few minutes with the same filters; the source served a web page, not data.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_hansard later with the same filters; report the source if its body stays unreadable.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_hansard with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_hansard after a short wait with the same filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'query_has_no_searchable_terms',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The Hansard API tokenized a supplied query to zero searchable terms (punctuation, symbols or stopwords only).',
      recovery:
        'Repeat ukparl_search_hansard with a query containing at least one searchable word, or omit query to filter by date, member, House or debateSectionId.',
      thrownBy: 'service',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_search_hansard with limit at or below the cap reported in the error, or omit limit.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    validateDateRange(input.startDate, input.endDate);
    // Spoken and Corrections searches answer take=100 but fail above it, so the cap is also the upstream maximum.
    const { limit, requestedLimit } = resolveLimit(
      input.limit,
      LIMIT_CAP,
      'ukparl_search_hansard',
      ctx,
    );
    const { cursor: _cursor, contentCursor: _contentCursor, limit: _limit, ...filters } = input;
    using call = getParliamentHttp().beginCall(ctx);
    const result = await getHansardService().search(
      { ...filters, cursor: input.cursor, limit },
      call,
    );
    const { query: _query, ...shortFilters } = filters;
    const applied = {
      ...shortFilters,
      ...(filters.query ? { queryLocation: '/query' as const } : {}),
      dateSemantics: 'sitting_date_inclusive_no_inferred_window' as const,
      source: 'hansard' as const,
      limit,
    };
    const empty = result.payload.items.length === 0;
    return deliverPayload(result.payload, {
      tool: 'ukparl_search_hansard',
      selection: { ...filters, limit, cursor: input.cursor },
      contentCursor: input.contentCursor,
      collection: result.collection,
      retained: (selected) => ({
        source: selected.source,
        ...(selected.items[0]
          ? {
              identity: {
                itemId: selected.items[0].itemId,
                contributionExtId: selected.items[0].contributionExtId,
              },
            }
          : {}),
        page: selected.page,
      }),
      enrichmentFor: (selected) => {
        const isCorrections = input.contributionKind === 'corrections';
        const hasCorrections = !isCorrections && (selected.correctionsResultCount ?? 0) > 0;
        const limitNotice =
          requestedLimit !== undefined
            ? ` Requested limit ${requestedLimit} is capped at ${limit}.`
            : '';
        const summaryNotice = selected.items.some((item) => item.detailLevel === 'summary')
          ? ' Some results lack ContributionTextFull and are labelled summaries; inspect their official contribution links.'
          : '';
        let notice: string;
        if (isCorrections) {
          const lordsSelected = input.house === 'lords';
          const preArchiveDates = input.endDate !== undefined && input.endDate < '2008-12-04';
          const emptyNotice = !empty
            ? ''
            : lordsSelected && preArchiveDates
              ? ' No matches: the Corrections route holds Commons written corrections from 2008-12-04 only, so house=lords and earlier dates return no rows.'
              : lordsSelected
                ? ' No matches: the Corrections route holds Commons written corrections only, so house=lords returns no rows.'
                : preArchiveDates
                  ? ' No matches: the Corrections route starts on 2008-12-04; repeat ukparl_search_hansard with dates on or after 2008-12-04.'
                  : ` No matches. Repeat ukparl_search_hansard with a broader query or fewer named filters.${input.startDate || input.endDate ? ' Repeat ukparl_search_hansard with a wider date range (from 2008-12-04).' : ''}`;
          notice = `${LICENCE_NOTICE} The Corrections route holds Commons written corrections from 2008-12-04; house=lords and earlier dates return no rows. The coverage metadata describes the Spoken route.${limitNotice}${summaryNotice}${emptyNotice}`;
        } else {
          notice = `${LICENCE_NOTICE} Historical completeness is not guaranteed. The Parliament website warns of missing 2004–2006 content; some API records exist, which does not resolve that warning. The archive starts on 1803-11-22; the API minimum date is unknown. No legacy archive fallback is performed.${hasCorrections ? ` Published corrections exist for this search (${selected.correctionsResultCount}); repeat ukparl_search_hansard with contributionKind: "corrections" to retrieve them.` : ''}${limitNotice}${summaryNotice}${empty ? ' No matches. Repeat ukparl_search_hansard with a broader query or fewer named filters.' : ''}${empty && (input.startDate || input.endDate) ? ' Repeat ukparl_search_hansard with a wider date range.' : ''}${empty ? ' Call ukparl_lookup_reference with topic=coverage; an empty result does not establish that Parliament did not debate the topic.' : ''}`;
        }
        return {
          applied,
          coverage: HANSARD_COVERAGE,
          notice,
          totalCount: selected.page.total,
          ...(requestedLimit !== undefined ? { requestedLimit } : {}),
          ...(selected.page.hasMore
            ? { truncated: true, shown: selected.page.returned, cap: LIMIT_CAP }
            : {}),
        };
      },
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
