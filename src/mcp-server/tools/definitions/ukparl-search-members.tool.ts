/**
 * @fileoverview Find current and historical Westminster members without implicit membership filters.
 * @module mcp-server/tools/definitions/ukparl-search-members.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { MemberLinkSchema, MemberSchema } from '@/services/members/member-models.js';
import { getMembers } from '@/services/members/members-service.js';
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
  DateSchema,
  HouseSchema,
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  normalizeTypographicPunctuation,
  optionalBooleanDefault,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
} from '@/services/parliament-http/parliament-models.js';

/** The Members search API serves at most 20 rows whatever `take` asks for. */
const LIMIT_CAP = 20;
/** Members/Search matches `Location` against each member's latest seat, never seat history. */
const LATEST_SEAT =
  "constituency matches each member's latest seat, so a seat's earlier MPs whose latest seat is another or abolished seat, or the Lords, are absent; ukparl_get_constituency mode=representations lists a seat's MPs.";
const QuerySchema = z
  .object({
    name: z.string().optional().describe('Applied name substring.'),
    constituency: z
      .string()
      .optional()
      .describe(
        "Applied location text, matched against each member's latest seat; not exact constituency equality.",
      ),
    partyId: z
      .string()
      .optional()
      .describe('Applied party identifier, including historical identifiers.'),
    house: z.string().optional().describe('Applied latest-House filter.'),
    currentOnly: z
      .boolean()
      .describe(
        'True requests current members; false leaves membership status unrestricted; constituency still matches latest seats only.',
      ),
    asOf: z.string().optional().describe('Historical membership date, when requested.'),
  })
  .describe('Normalized member-search filters.');
const AppliedSchema = z.object({
  mode: z.enum(['search', 'historical']).describe('Selected modern or historical search.'),
  source: z.literal('members').describe('Official Members API.'),
  limit: z.number().int().describe('Effective maximum whole rows.'),
  filters: z
    .literal('/query')
    .describe('Complete normalized filters are reconstructable in the payload at /query.'),
});
const HitSchema = MemberSchema.extend({
  memberId: z.string().describe('Members API identifier for ukparl_get_member.'),
  links: z.array(MemberLinkSchema).nullish().describe('Published source relationship links.'),
  detailLevel: z
    .literal('summary')
    .describe('Search metadata without optional biographies or histories.'),
  asOfMembership: z
    .enum(['confirmed', 'unconfirmed'])
    .optional()
    .describe('asOf only: confirmed when house is populated, else unconfirmed candidate.'),
}).describe('Complete member search summary.');

/** Search Members API metadata; historical requests reject filters their source cannot apply. */
export const ukparlSearchMembers = tool('ukparl_search_members', {
  description: `Find MPs and peers by name, location or constituency, party, House, and current or historical membership. currentOnly=false includes current and former members. ${LATEST_SEAT} asOf queries historical candidates by name only (no House, party or location filters); totals count candidates and asOfMembership flags unconfirmed rows. Search results preserve latest profile fields; retrieve sections with ukparl_get_member. Follow opaque cursors with unchanged filters and use contentCursor for oversized records.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    name: optionalText(z.string().trim().min(1)).describe(
      'Name substring; omission searches all names.',
    ),
    constituency: optionalText(z.string().trim().min(1)).describe(
      "Location text: constituency name or postcode, not exact equality; matches each member's latest seat, not seat history.",
    ),
    partyId: optionalText(IdSchema).describe(
      'Party ID; active reference parties do not exhaust historical IDs.',
    ),
    house: optionalText(HouseSchema).describe('Filter most recent House; unavailable with asOf.'),
    currentOnly: optionalBooleanDefault(false).describe(
      'True restricts to current members; false includes former and current, but constituency still matches latest seats only.',
    ),
    asOf: optionalText(DateSchema).describe(
      'Historical date YYYY-MM-DD (name and pagination only); totals count candidates.',
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection cursor for the same filters.',
    ),
    limit: limitInputSchema({ defaultLimit: 10, maxCap: LIMIT_CAP }).describe(
      'Requested whole members; default 10, cap 20.',
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Same-selection lossless content continuation.',
    ),
  }),
  output: z.object({
    ...DeliveryShape,
    mode: z
      .enum(['search', 'historical'])
      .optional()
      .describe('Modern or dated historical search.'),
    query: QuerySchema.optional().describe(
      'Complete normalized filters and membership-date semantics.',
    ),
    items: z.array(HitSchema).optional().describe('Whole summary member records.'),
    page: PageSchema.optional().describe('Collection continuation by actually emitted records.'),
    source: SourceSchema.optional().describe(
      'Actual official search request; provenance for every item on the page.',
    ),
    totalCount: z.number().int().optional().describe('Source total before paging.'),
    guidance: z.string().optional().describe('Empty-result recovery guidance.'),
  }),
  enrichment: {
    applied: AppliedSchema.describe('Effective source and workload; full filters stay in /query.'),
    notice: z.string().describe('Licence, historical scope and workload notices.'),
    requestedLimit: z.number().int().optional().describe('Original request when capped.'),
    truncated: z.boolean().optional().describe('Further whole member results remain.'),
    shown: z.number().int().optional().describe('Actual whole members emitted.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('Member page-size ceiling; a larger limit is clamped to it.'),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
    notice: { render: enrichmentField('notice') },
    requestedLimit: { render: enrichmentField('requestedLimit') },
    truncated: { render: enrichmentField('truncated') },
    shown: { render: enrichmentField('shown') },
    cap: { render: enrichmentField('cap') },
  },
  errors: [
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The selected Parliament origin has two active requests and 32 queued requests.',
      recovery: 'Wait briefly, then repeat ukparl_search_members with the same filters.',
      retryable: false,
    },
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_members with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_members later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_members later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_members with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_members with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_members; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Historical search is combined with unsupported filters.',
      recovery:
        'Repeat ukparl_search_members with asOf and optional name only, or remove asOf to use modern filters.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'A collection or content cursor is invalid or belongs to different filters.',
      recovery:
        'Repeat ukparl_search_members with the same filters and no cursor or contentCursor to restart.',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'Selected source records changed during content retrieval.',
      recovery:
        'Repeat ukparl_search_members with original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_search_members once after a short wait; if it times out again, add a name, constituency, partyId or house filter, or lower limit.',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_members with a narrower name, constituency, partyId or house filter, or a lower limit; retry later if it still fails.',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_search_members later with the same filters; report the missing official API route if HTTP 404 persists.',
      retryable: false,
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_members with the same filters.',
      retryable: true,
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_members in a few minutes with the same filters; the source served a web page, not data.',
      retryable: true,
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_members later with the same filters; report the source if its body stays unreadable.',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_members with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_members after a short wait with the same filters.',
      retryable: true,
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_search_members with limit at or below the cap reported in the error, or omit limit.',
    },
  ],
  async handler(input, ctx) {
    if (input.asOf) {
      const conflicts: string[] = (['constituency', 'partyId', 'house'] as const).filter(
        (field) => input[field],
      );
      if (input.currentOnly) conflicts.push('currentOnly=true');
      if (conflicts.length)
        throw ctx.fail(
          'invalid_mode_arguments',
          `asOf cannot be combined with ${conflicts.join(', ')}; remove the conflicting filter or asOf.`,
        );
    }
    const { limit, requestedLimit } = resolveLimit(
      input.limit,
      LIMIT_CAP,
      'ukparl_search_members',
      ctx,
    );
    const mode = input.asOf ? ('historical' as const) : ('search' as const);
    const name = input.name !== undefined ? normalizeTypographicPunctuation(input.name) : undefined;
    const constituency =
      input.constituency !== undefined
        ? normalizeTypographicPunctuation(input.constituency)
        : undefined;
    const query = {
      name,
      constituency,
      partyId: input.partyId,
      house: input.house,
      currentOnly: input.currentOnly,
      asOf: input.asOf,
    };
    const applied = { mode, source: 'members' as const, limit, filters: '/query' as const };
    const scope = input.asOf
      ? 'Historical membership search; latestParty, latestHouseMembership and names are as they stood on asOf, not current values, and may be null. totalCount and page.total count candidate name matches.'
      : `No implicit membership-date restriction; currentOnly=false includes current and former members.${input.constituency ? ` ${LATEST_SEAT}` : ''}`;
    const notice = `${LICENCE_NOTICE} ${scope}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${LIMIT_CAP}.` : ''}`;
    const enrichment = {
      applied,
      notice,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
    };
    ctx.enrich(enrichment);
    const cursor = readCollectionCursor(input.cursor, {
      source: 'members',
      selector: mode,
      filters: query,
      nativePageSize: limit,
    });
    using call = getParliamentHttp().beginCall(ctx);
    const result = await getMembers().search(call, query, cursor.offset, limit);
    const items = (result.data.items ?? []).map((item) => {
      if (!item.value)
        throw ctx.fail(
          'upstream_contract_mismatch',
          'Members search supplied a null member record.',
        );
      return {
        ...item.value,
        memberId: String(item.value.id),
        links: item.links,
        detailLevel: 'summary' as const,
        ...(mode === 'historical'
          ? {
              asOfMembership:
                item.value.latestHouseMembership?.house != null
                  ? ('confirmed' as const)
                  : ('unconfirmed' as const),
            }
          : {}),
      };
    });
    if (items.length === 0 && cursor.offset < result.data.totalResults)
      throw ctx.fail(
        'upstream_contract_mismatch',
        'Members search supplied no records before its reported collection end.',
      );
    const collection = collectionOf(items, (shown) => ({
      mode,
      query,
      totalCount: result.data.totalResults,
      ...(result.data.totalResults === 0
        ? {
            guidance: `No members matched. Repeat ukparl_search_members with broader name or location text${input.currentOnly ? ', fewer filters, or currentOnly=false' : ' or fewer filters'}.${name !== undefined || constituency !== undefined ? ' Members API text matching is literal, so accents or diacritics (for example, Órfhlaith or Ynys Môn) may be required.' : ''}`,
          }
        : {}),
      items: shown,
      source: result.source,
      page: pageFor(cursor, shown.length, result.data.totalResults),
    }));
    return deliverPayload(collection.repage(items), {
      tool: 'ukparl_search_members',
      selection: { query, limit, cursor: input.cursor },
      contentCursor: input.contentCursor,
      collection,
      enrichmentFor: (selected) => {
        const hasUnconfirmed =
          mode === 'historical' &&
          selected.items.some((row) => row.asOfMembership === 'unconfirmed');
        const unconfirmedNotice = hasUnconfirmed
          ? ' Rows with asOfMembership=unconfirmed lacked a House on asOf and may not have been sitting; verify with ukparl_get_member section=roles category=houseMemberships.'
          : '';
        return {
          ...enrichment,
          truncated: selected.page.hasMore,
          shown: selected.page.returned,
          cap: LIMIT_CAP,
          notice: `${notice}${unconfirmedNotice}${selected.page.returned === 0 ? ' No members matched; broaden the name or reduce filters in ukparl_search_members.' : ''}`,
        };
      },
      applyEnrichment: (values) => ctx.enrich(values),
      retained: (selected) => ({ source: selected.source, page: selected.page }),
    });
  },
  format: (result) => formatData(result),
});
