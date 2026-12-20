/**
 * @fileoverview Discover Westminster bill summaries with validated reference filters.
 * @module mcp-server/tools/definitions/ukparl-search-bills.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { BillHitSchema, BillSortOrderSchema } from '@/services/bills/bills-schemas.js';
import { getBillsService } from '@/services/bills/bills-service.js';
import {
  DeliveryShape,
  deliverPayload,
  enrichmentField,
  formatData,
} from '@/services/parliament-http/parliament-delivery.js';
import { getParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  HouseSchema,
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
} from '@/services/parliament-http/parliament-models.js';

const LIMIT_CAP = 1800;

/** Discover bills; summaries expose IDs for selected complete scrutiny records. */
export const ukparlSearchBills = tool('ukparl_search_bills', {
  description:
    'Search Westminster bill summaries by title, current or originating House, session, sponsoring member, department, reference stage, bill type or status, with optional official ordering. Use ukparl_lookup_reference for stage/type/department IDs and ukparl_get_bill for complete selected records. Department IDs are distinct from answering-body IDs. inAmendableStage=true restricts to amendable stages; false equals omission. No session or date scope is inferred. Follow collection cursors with the same filters; use contentCursor to reconstruct an oversized item.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    departmentId: optionalText(IdSchema).describe(
      'Members department ID (ukparl_lookup_reference topic=departments lists active departments only; historical IDs also match); distinct from answering-body IDs.',
    ),
    sortOrder: optionalText(BillSortOrderSchema).describe(
      'Official ordering; omission preserves the source default.',
    ),
    originatingHouse: optionalText(HouseSchema).describe(
      'Originating Commons or Lords House; omission includes all.',
    ),
    isDefeated: optionalText(z.boolean()).describe('Filter by defeated state, including false.'),
    isWithdrawn: optionalText(z.boolean()).describe('Filter by withdrawn state, including false.'),
    inAmendableStage: optionalText(z.boolean()).describe(
      'True restricts to amendable stages; false equals omission and is not echoed in applied.',
    ),
    query: optionalText(z.string().trim().min(1)).describe('Bill title search text.'),
    house: optionalText(HouseSchema).describe('Current Commons or Lords House.'),
    sessionId: optionalText(IdSchema).describe('Session identifier discovered in bill records.'),
    memberId: optionalText(IdSchema).describe('Sponsoring member identifier.'),
    stageIds: z
      .array(IdSchema.describe('Reference stage identifier.'))
      .max(49)
      .optional()
      .describe('Up to 49 reference stages, distinct from bill-specific stage IDs.'),
    billTypeIds: z
      .array(IdSchema.describe('Reference bill type identifier.'))
      .max(20)
      .optional()
      .describe('Reference bill types.'),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection continuation; preserve filters.',
    ),
    limit: limitInputSchema({ defaultLimit: 10, maxCap: LIMIT_CAP }).describe(
      `Requested bills; default 10, cap ${LIMIT_CAP}; larger values clamp unless UKPARL_CLAMP_LIMITS=false.`,
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque same-selection lossless content continuation.',
    ),
  }),
  output: z.object({
    ...DeliveryShape,
    query: z
      .string()
      .optional()
      .describe('Complete normalized query text, also reconstructed through content continuation.'),
    source: SourceSchema.optional().describe(
      'Exact official Bills search request provenance, including empty pages.',
    ),
    items: z
      .array(BillHitSchema)
      .optional()
      .describe('Complete source bill summaries on this page.'),
    page: PageSchema.optional().describe('Actual whole-item pagination.'),
  }),
  enrichment: {
    applied: z
      .object({
        queryLocation: z
          .literal('/query')
          .optional()
          .describe('Complete normalized search text is in the selected payload at /query.'),
        house: z.string().optional().describe('Applied House.'),
        sessionId: z.string().optional().describe('Applied session ID.'),
        memberId: z.string().optional().describe('Applied member ID.'),
        stageIds: z.array(z.string()).optional().describe('Applied reference stages.'),
        billTypeIds: z.array(z.string()).optional().describe('Applied bill types.'),
        departmentId: z.string().optional().describe('Applied Members department ID.'),
        sortOrder: BillSortOrderSchema.optional().describe('Applied official ordering.'),
        originatingHouse: z.string().optional().describe('Applied originating House.'),
        isDefeated: z.boolean().optional().describe('Applied defeated filter.'),
        isWithdrawn: z.boolean().optional().describe('Applied withdrawn filter.'),
        inAmendableStage: z
          .boolean()
          .optional()
          .describe('Applied amendable-stage restriction; present only when true.'),
        source: z.literal('bills').describe('Official Bills API.'),
        limit: z.number().int().describe('Effective bill limit.'),
      })
      .describe('Normalized filters; no implicit current-session scope.'),
    notice: z.string().optional().describe('Licence and empty/workload notices.'),
    requestedLimit: z.number().int().optional().describe('Caller limit before clamping.'),
    totalCount: z.number().int().optional().describe('Source total matches.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Further source matches remain after this selected page.'),
    shown: z
      .number()
      .int()
      .optional()
      .describe('Actual whole records emitted or selected for lossless reconstruction.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('Search page-size ceiling; a larger limit is clamped to it.'),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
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
        'Check the selected identifiers and filters, then repeat ukparl_search_bills with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_bills later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_bills later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_bills with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_bills with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_bills; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A collection or content cursor is malformed or belongs to another selection.',
      recovery:
        'Repeat ukparl_search_bills with the same filters and no cursor or contentCursor to start a new page sequence.',
      thrownBy: 'service',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      when: 'The selected payload changed during content retrieval.',
      recovery:
        'Repeat ukparl_search_bills with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
      thrownBy: 'service',
    },
    {
      reason: 'unknown_reference_id',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A complete authoritative stage or bill type reference excludes a supplied ID.',
      recovery:
        'Call ukparl_lookup_reference for the matching filter topic and use an ID from its results.',
      thrownBy: 'service',
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Bills origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_search_bills with the same filters.',
      thrownBy: 'service',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_search_bills once after a short wait; if it times out again, add a sessionId, house or more specific query, or lower limit.',
      thrownBy: 'service',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_bills with a sessionId, house or more specific query, or a lower limit; retry later if the narrower search also fails.',
      thrownBy: 'service',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_search_bills later with the same filters; report the missing official API route if HTTP 404 persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_bills with the same filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_bills in a few minutes with the same filters; the source served a web page, not data.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_bills later with the same filters; report the source if its body stays unreadable.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_bills with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_bills after a short wait with the same filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_search_bills with limit at or below the cap reported in the error, or omit limit.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const { limit, requestedLimit } = resolveLimit(
      input.limit,
      LIMIT_CAP,
      'ukparl_search_bills',
      ctx,
    );
    using call = getParliamentHttp().beginCall(ctx);
    const {
      cursor: _cursor,
      contentCursor: _contentCursor,
      limit: _limit,
      inAmendableStage,
      ...rest
    } = input;
    // The source ignores IsInAmendableStage=false, so false selects exactly what omission does.
    const filters = { ...rest, ...(inAmendableStage ? { inAmendableStage } : {}) };
    const { query: _query, ...shortFilters } = filters;
    const applied = {
      ...shortFilters,
      ...(filters.query ? { queryLocation: '/query' as const } : {}),
      limit,
      source: 'bills' as const,
    };
    const result = await getBillsService().search(
      { ...filters, cursor: input.cursor, limit },
      call,
    );
    const notice = `${LICENCE_NOTICE}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${limit}.` : ''}${result.payload.items.length === 0 ? ' No matches. Repeat ukparl_search_bills with a broader query or fewer named filters. Call ukparl_lookup_reference with topic=bill_stages, topic=bill_types or topic=departments (active departments only) to verify filter IDs.' : ''}`;
    return deliverPayload(result.payload, {
      tool: 'ukparl_search_bills',
      selection: { ...filters, limit, cursor: input.cursor },
      contentCursor: input.contentCursor,
      collection: result.collection,
      retained: (payload) => ({
        source: payload.source,
        ...(payload.items[0] ? { identity: { billId: payload.items[0].billId } } : {}),
        page: payload.page,
      }),
      enrichmentFor: (selected) => ({
        applied,
        notice,
        totalCount: selected.page.total,
        ...(requestedLimit !== undefined ? { requestedLimit } : {}),
        ...(selected.page.hasMore
          ? { truncated: true, shown: selected.page.returned, cap: LIMIT_CAP }
          : {}),
      }),
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
