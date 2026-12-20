/**
 * @fileoverview Search House of Commons Register of Members' Financial Interests across MPs.
 * @module mcp-server/tools/definitions/ukparl-search-interests.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { InterestRecordSchema } from '@/services/interests/interests-models.js';
import { getInterestsService, INTERESTS_PAGE_CAP } from '@/services/interests/interests-service.js';
import { pageFor, readCollectionCursor } from '@/services/parliament-http/parliament-cursors.js';
import {
  collectionOf,
  DeliveryShape,
  deliverPayload,
  enrichmentField,
  formatData,
} from '@/services/parliament-http/parliament-delivery.js';
import { getParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  DateShapeSchema,
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
  validateDateRange,
} from '@/services/parliament-http/parliament-models.js';

const LIMIT_CAP = INTERESTS_PAGE_CAP;

const FiltersSchema = z.object({
  categoryId: z.string().optional().describe('Interest category decimal ID.'),
  memberId: z.string().optional().describe('Members API decimal ID.'),
  registerId: z.string().optional().describe('Explicit Commons register edition ID.'),
  registeredFrom: z.string().optional().describe('Inclusive start YYYY-MM-DD registration date.'),
  registeredTo: z.string().optional().describe('Inclusive end YYYY-MM-DD registration date.'),
  publishedFrom: z.string().optional().describe('Inclusive start YYYY-MM-DD publication date.'),
  publishedTo: z.string().optional().describe('Inclusive end YYYY-MM-DD publication date.'),
  updatedFrom: z.string().optional().describe('Start update date.'),
  updatedTo: z.string().optional().describe('End update date.'),
});

const RegisterSchema = z.object({
  id: z.string().describe('Edition ID.'),
  publishedDate: z.string().describe('Edition publication date.'),
});

const AppliedSchema = z.object({
  source: z.literal('interests').describe('Official Register of Interests API.'),
  house: z.literal('commons').describe('House of Commons only; Lords stays in ukparl_get_member.'),
  snapshot: z
    .enum(['latest_published_register', 'register_edition'])
    .describe('Default latest Commons snapshot or explicitly selected edition.'),
  registerId: z.string().describe('Edition ID queried.'),
  registerPublishedDate: z.string().describe('Edition publication date.'),
  limit: z.number().int().describe('Effective maximum whole interest records.'),
  filters: z
    .literal('/filters')
    .describe('Complete normalized search filters are retained at /filters.'),
  dateSemantics: z
    .literal('inclusive calendar dates; no implicit date window')
    .describe('Date-bound semantics.'),
});

const OutputSchema = z.object({
  ...DeliveryShape,
  filters: FiltersSchema.optional().describe('Complete normalized selection filters.'),
  register: RegisterSchema.optional().describe('Edition queried.'),
  items: z
    .array(InterestRecordSchema)
    .optional()
    .describe('Complete registered interest records on this page.'),
  page: PageSchema.optional().describe('Whole-interest search continuation.'),
  source: SourceSchema.optional().describe('Actual selected official request provenance.'),
  guidance: z.string().optional().describe('Same-tool recovery for empty selections.'),
});

const SCOPE_NOTICE =
  'Covers House of Commons only (for House of Lords interests, call ukparl_get_member with section=interests and house=lords).';
const EMPTY_GUIDANCE =
  'No interests matched. Call ukparl_lookup_reference with topic=interest_categories to verify categoryId, broaden date filters, or check the Commons edition in use. Lords interests are in ukparl_get_member section=interests house=lords.';

/** Search Commons registered financial interests in the latest snapshot or a chosen edition. */
export const ukparlSearchInterests = tool('ukparl_search_interests', {
  title: 'Search registered interests',
  description:
    'Search House of Commons Register of Members Financial Interests across MPs by category, member, registration, publication or update date. Covers House of Commons only (Lords interests remain in ukparl_get_member with section=interests and house=lords). Resolves and pins the latest published edition (expired entries removed from the current register do not appear) unless registerId selects an edition. Resolve categoryId via ukparl_lookup_reference topic=interest_categories, registerId via topic=registers and memberId via ukparl_search_members. No donor-name filter exists upstream; inspect returned summary and fields. Returned records match the singular interest endpoint identically (detailLevel=complete); child employment payments (categories 1 and 2) appear as top-level items carrying parentInterestId. Date bounds are inclusive YYYY-MM-DD calendar dates with no implicit window. Follow opaque collection cursors with unchanged filters; use contentCursor for lossless oversized records.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    categoryId: optionalText(IdSchema).describe(
      'Validated interest category decimal ID from ukparl_lookup_reference topic=interest_categories.',
    ),
    memberId: optionalText(IdSchema).describe('Members API decimal ID from ukparl_search_members.'),
    registerId: optionalText(IdSchema).describe(
      'Edition ID from ukparl_lookup_reference topic=registers.',
    ),
    registeredFrom: optionalText(DateShapeSchema).describe(
      'Inclusive start YYYY-MM-DD registration date.',
    ),
    registeredTo: optionalText(DateShapeSchema).describe(
      'Inclusive end YYYY-MM-DD registration date.',
    ),
    publishedFrom: optionalText(DateShapeSchema).describe(
      'Inclusive start YYYY-MM-DD publication date.',
    ),
    publishedTo: optionalText(DateShapeSchema).describe(
      'Inclusive end YYYY-MM-DD publication date.',
    ),
    updatedFrom: optionalText(DateShapeSchema).describe('Start update YYYY-MM-DD.'),
    updatedTo: optionalText(DateShapeSchema).describe('End update YYYY-MM-DD.'),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection continuation; repeat unchanged filters.',
    ),
    limit: limitInputSchema({ defaultLimit: 10, maxCap: LIMIT_CAP }).describe(
      `Requested interests; default 10, cap ${LIMIT_CAP}.`,
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque lossless content continuation for this same selection.',
    ),
  }),
  output: OutputSchema,
  enrichment: {
    applied: AppliedSchema.describe('Effective filters, Commons edition and date semantics.'),
    notice: z.string().describe('Licence, Commons-only snapshot scope and workload notices.'),
    requestedLimit: z.number().int().optional().describe('Original page-size request when capped.'),
    total: z.number().int().optional().describe('Upstream total matches in the selected edition.'),
    truncated: z.boolean().optional().describe('Further whole search results remain.'),
    shown: z.number().int().optional().describe('Actually emitted whole search results.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('Search page-size ceiling (20); a larger limit is clamped to it.'),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
    notice: { render: enrichmentField('notice') },
    requestedLimit: { render: enrichmentField('requestedLimit') },
    total: { render: enrichmentField('total') },
    truncated: { render: enrichmentField('truncated') },
    shown: { render: enrichmentField('shown') },
    cap: { render: enrichmentField('cap') },
  },
  errors: [
    {
      reason: 'unknown_reference_id',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The requested categoryId or registerId is absent from the Commons categories directory or register.',
      recovery:
        'Call ukparl_lookup_reference with topic=interest_categories or topic=registers and repeat ukparl_search_interests with a returned ID.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Registration, publication or update calendar dates are invalid or reversed.',
      recovery:
        'Repeat ukparl_search_interests with valid ordered YYYY-MM-DD calendar dates for registeredFrom/To, publishedFrom/To or updatedFrom/To.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Collection or content cursor is malformed or bound to another selection.',
      recovery:
        'Repeat ukparl_search_interests with the same filters and no cursor or contentCursor to start a new page sequence.',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'Selected content changed during lossless content retrieval.',
      recovery:
        'Repeat ukparl_search_interests with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
    },
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official Register of Interests API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and dates, then repeat ukparl_search_interests with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_interests later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_interests later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_interests with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_interests with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_interests; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_interests with narrower categoryId, memberId or date filters; retry later if it still fails.',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned HTTP 404 for the interests or registers list route.',
      recovery:
        'Repeat ukparl_search_interests later with the same selection; report the missing official API route if HTTP 404 persists.',
      retryable: false,
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_interests with the same selection.',
      retryable: true,
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_interests in a few minutes with the same selection; the source served a web page, not data.',
      retryable: true,
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_interests later with the same selection; report the source if its body stays unreadable.',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_interests with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_interests after a short wait with the same selection.',
      retryable: true,
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_search_interests once after a short wait; if it times out again, add categoryId, memberId or narrower date bounds.',
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The Interests origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_search_interests with the same selection.',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_search_interests with limit at or below the cap reported in the error, or omit limit.',
    },
  ],
  async handler(input, ctx) {
    validateDateRange(input.registeredFrom, input.registeredTo);
    validateDateRange(input.publishedFrom, input.publishedTo);
    validateDateRange(input.updatedFrom, input.updatedTo);
    const filters = FiltersSchema.parse({
      ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
      ...(input.memberId !== undefined ? { memberId: input.memberId } : {}),
      ...(input.registerId !== undefined ? { registerId: input.registerId } : {}),
      ...(input.registeredFrom !== undefined ? { registeredFrom: input.registeredFrom } : {}),
      ...(input.registeredTo !== undefined ? { registeredTo: input.registeredTo } : {}),
      ...(input.publishedFrom !== undefined ? { publishedFrom: input.publishedFrom } : {}),
      ...(input.publishedTo !== undefined ? { publishedTo: input.publishedTo } : {}),
      ...(input.updatedFrom !== undefined ? { updatedFrom: input.updatedFrom } : {}),
      ...(input.updatedTo !== undefined ? { updatedTo: input.updatedTo } : {}),
    });
    const { limit, requestedLimit } = resolveLimit(
      input.limit,
      LIMIT_CAP,
      'ukparl_search_interests',
      ctx,
    );
    const cursor = readCollectionCursor(input.cursor, {
      source: 'interests',
      selector: 'search',
      filters,
      nativePageSize: limit,
      requireEdition: true,
      ...(input.registerId !== undefined ? { editionId: input.registerId } : {}),
    });
    const selection = { filters, limit, cursor: input.cursor };
    using call = getParliamentHttp().beginCall(ctx);
    const response = await getInterestsService().search(
      call,
      filters,
      cursor.offset,
      limit,
      cursor.edition,
    );
    const pinnedCursor = { ...cursor, edition: response.register };
    const applied = AppliedSchema.parse({
      source: 'interests',
      house: 'commons',
      snapshot: input.registerId === undefined ? 'latest_published_register' : 'register_edition',
      registerId: response.register.id,
      registerPublishedDate: response.register.publishedDate,
      limit,
      filters: '/filters',
      dateSemantics: 'inclusive calendar dates; no implicit date window',
    });
    const snapshotNotice =
      input.registerId === undefined
        ? `Queries Commons register edition ${response.register.id} (${response.register.publishedDate}, latest published register snapshot; expired entries removed from the current register do not appear).`
        : `Queries Commons register edition ${response.register.id} (${response.register.publishedDate}).`;
    const baseNotice = `${LICENCE_NOTICE} ${SCOPE_NOTICE} ${snapshotNotice}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${LIMIT_CAP}.` : ''}`;
    const enrichment = {
      applied,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
    };
    const collection = collectionOf(response.items, (shown) => ({
      filters,
      register: response.register,
      source: response.source,
      items: shown,
      page: pageFor(pinnedCursor, shown.length, response.totalResults),
      ...(response.items.length === 0 ? { guidance: EMPTY_GUIDANCE } : {}),
    }));
    return deliverPayload(collection.repage(response.items), {
      tool: 'ukparl_search_interests',
      selection,
      contentCursor: input.contentCursor,
      collection,
      retained: (selected) => ({
        source: selected.source,
        page: selected.page,
        ...(selected.items[0] ? { identity: { interestId: selected.items[0].interestId } } : {}),
      }),
      enrichmentFor: (selected) => ({
        ...enrichment,
        total: selected.page.total,
        truncated: selected.page.hasMore,
        shown: selected.page.returned,
        cap: LIMIT_CAP,
        notice: `${baseNotice}${selected.page.returned === 0 ? ` ${EMPTY_GUIDANCE}` : ''}`,
      }),
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
