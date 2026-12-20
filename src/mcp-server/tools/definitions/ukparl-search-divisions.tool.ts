/**
 * @fileoverview Search and inspect House-scoped divisions and their recorded participation.
 * @module mcp-server/tools/definitions/ukparl-search-divisions.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  DivisionSchema,
  LobbySchema,
  PartyTotalSchema,
  VoterSchema,
} from '@/services/divisions/divisions-schemas.js';
import { type DivisionTotal, getDivisionsService } from '@/services/divisions/divisions-service.js';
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

const VOTERS_CAP = 1000;
const ModeSchema = z.enum(['search', 'detail', 'voters', 'party_totals']);
/** Why a first search page carries no totalCount, as its notice says it. */
const TOTAL_UNAVAILABLE = {
  busy: 'the voting source was busy, so no count request was sent',
  failed: 'the count request failed',
  late: 'the count did not answer within 1 second of the page',
  yielded: 'the count gave way to other requests on the voting source',
  disagreed: 'the count disagreed with the rows this page read',
} as const satisfies Record<Extract<DivisionTotal, { status: 'unavailable' }>['reason'], string>;
const SelectionSchema = z.object({
  house: HouseSchema.describe('Selected House and division ID namespace.'),
  mode: ModeSchema.describe('Selected division operation.'),
  query: optionalText(z.string().trim().min(1)).describe(
    'Division title or number search text; search mode only. Straight and curly apostrophes match literally.',
  ),
  memberId: optionalText(IdSchema).describe(
    "Members API ID; search returns this member's recorded lobby and teller flag, including divisions where they were a teller.",
  ),
  divisionId: optionalText(IdSchema).describe(
    'Division ID in the selected House; required outside search.',
  ),
  startDate: optionalText(DateShapeSchema).describe(
    'Inclusive source division-date lower bound; search only.',
  ),
  endDate: optionalText(DateShapeSchema).describe(
    'Inclusive source division-date upper bound; search only.',
  ),
  party: optionalText(z.string().trim().min(1)).describe(
    'Source party label (matches across case, accents, quotes and dashes); voters only, not a party ID.',
  ),
  lobby: optionalText(LobbySchema).describe(
    'Voters only: Commons aye/no/not_recorded or Lords content/not_content.',
  ),
  limit: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(10)
    .describe(
      `Effective collection limit; search default 5, cap 24 Commons/10 Lords; voters default 20/cap ${VOTERS_CAP}.`,
    ),
});

/** Search division summaries or select complete metadata, voter rows and party totals. */
export const ukparlSearchDivisions = tool('ukparl_search_divisions', {
  description:
    'Search official Commons or Lords division summaries, or use detail, voters or party_totals with a divisionId from the same House. Search supports title/number text, member and inclusive division dates. Straight and curly apostrophes match literally. Member searches include memberVote (lobby, wasTeller) or memberLobbies on dual-lobby Commons rows. A first search page adds totalCount from the official House count when available. Detail preserves complete metadata and teller identities, with roster selectors for voters mode. Voters can filter exact source party labels and House-compatible lobbies. not_recorded means only the source list, never abstention. Party totals count listed non-tellers and tellers separately from official headline counts. Follow collection cursors with unchanged filters; reconstruct oversized content using contentCursor.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: SelectionSchema.extend({
    mode: z
      .preprocess(
        (value) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value),
        ModeSchema.default('search'),
      )
      .describe('Operation; defaults to search; accepts case-insensitive canonical mode names.'),
    limit: limitInputSchema({ maxCap: VOTERS_CAP }).describe(
      `Positive safe integer; search default 5, cap 24 Commons/10 Lords; voters default 20/cap ${VOTERS_CAP}; detail and party_totals do not paginate.`,
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque search/voters collection continuation; repeat the same filters.',
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque same-selection lossless content continuation, separate from collection cursor.',
    ),
  }),
  output: z.object({
    ...DeliveryShape,
    mode: ModeSchema.optional().describe('Selected division operation.'),
    house: HouseSchema.optional().describe('House scoping division IDs.'),
    selection: SelectionSchema.optional().describe(
      'Complete normalized filters retained through content delivery.',
    ),
    source: SourceSchema.optional().describe('Actual selected API request provenance.'),
    found: z.boolean().optional().describe('Selected division existence; absent in search mode.'),
    record: DivisionSchema.optional().describe(
      'Complete selected division metadata, teller identities and roster selectors.',
    ),
    items: z
      .array(DivisionSchema)
      .optional()
      .describe('Explicit search summaries without full roster arrays.'),
    voters: z
      .array(VoterSchema)
      .optional()
      .describe('Whole deduplicated selected voter rows, including tellers.'),
    partyTotals: z
      .array(PartyTotalSchema)
      .optional()
      .describe('Complete roster-derived party/lobby non-teller and teller counts.'),
    page: PageSchema.optional().describe('Actual emitted whole-row collection continuation.'),
    guidance: z
      .string()
      .optional()
      .describe('Actionable recovery for a missing division or unavailable complete roster.'),
  }),
  enrichment: {
    applied: z
      .object({
        selectionPath: z
          .literal('/selection')
          .describe('Complete normalized filters are reconstructable at this payload path.'),
        house: z.enum(['commons', 'lords']).describe('Applied House.'),
        mode: ModeSchema.describe('Applied operation.'),
        source: z
          .enum(['commons_votes', 'lords_votes'])
          .describe('Selected official API; no cross-source fallback.'),
        limit: z.number().int().describe('Effective collection workload limit.'),
        returned: z
          .number()
          .int()
          .optional()
          .describe('Actual whole items emitted on the selected collection page.'),
        dateSemantics: z
          .string()
          .describe('Search boundaries apply inclusively to division dates; no implicit window.'),
      })
      .describe('Required normalized operation and actual workload metadata.'),
    notice: z
      .string()
      .describe('Licence, coverage, query matching, empty-result and workload notices.'),
    requestedLimit: z
      .number()
      .int()
      .optional()
      .describe('Caller limit when clamped to the operation cap.'),
    totalCount: z
      .number()
      .int()
      .optional()
      .describe(
        "Total matching rows: the voters roster size, or a first search page's official count; absent when that count is unavailable, with a notice saying why.",
      ),
    truncation: z
      .object({
        shown: z.number().int().describe('Whole items emitted.'),
        cap: z
          .number()
          .int()
          .describe(
            `Mode cap, the most whole items one page can return (search 24 Commons/10 Lords, voters ${VOTERS_CAP}); the effective limit is applied.limit.`,
          ),
      })
      .optional()
      .describe('Further collection rows remain; follow page.nextCursor.'),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
    notice: { render: enrichmentField('notice') },
    requestedLimit: { render: enrichmentField('requestedLimit') },
    totalCount: { render: enrichmentField('totalCount') },
    truncation: { render: enrichmentField('truncation') },
  },
  errors: [
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_divisions with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_divisions later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_divisions later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_divisions with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_divisions with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_divisions; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'invalid_mode',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Filters, selected identifiers or lobby do not apply to this mode or House.',
      recovery:
        'Use search filters only with mode=search; otherwise provide divisionId and use party/lobby only in voters mode.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A date is invalid or the lower bound exceeds the upper bound.',
      recovery: 'Supply real ordered YYYY-MM-DD calendar dates or omit either date bound.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A cursor is malformed or belongs to another selection.',
      recovery:
        'Repeat ukparl_search_divisions with the same filters and no cursor or contentCursor to start again.',
      thrownBy: 'service',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      when: 'A selected payload changed during content continuation.',
      recovery:
        'Repeat the original selection and any collection cursor, but no contentCursor, and follow the newly returned content cursors.',
      thrownBy: 'service',
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The selected voting source request queue is full.',
      recovery: 'Wait briefly and repeat the same division request with unchanged filters.',
      thrownBy: 'service',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_search_divisions once after a short wait; if it times out again, use a shorter startDate to endDate window, a memberId or a more specific query.',
      thrownBy: 'service',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_divisions with a shorter startDate to endDate window, a memberId or a more specific query; retry later if it still fails.',
      thrownBy: 'service',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_search_divisions later with the same selection; report the missing official API route if HTTP 404 persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_divisions with the same selection.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_divisions in a few minutes with the same selection; the source served a web page, not data.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_divisions later with the same selection; report the source if its body stays unreadable.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_divisions with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_divisions after a short wait with the same selection.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the active mode cap.',
      recovery:
        'Repeat ukparl_search_divisions with limit at or below the cap reported in the error, or omit limit.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const conflicts: string[] = [];
    if (input.mode === 'search' && input.divisionId !== undefined)
      conflicts.push(
        'mode=search does not accept divisionId; omit it or select detail, voters or party_totals.',
      );
    if (input.mode !== 'search') {
      if (input.divisionId === undefined)
        conflicts.push(`mode=${input.mode} requires divisionId; select an ID from search results.`);
      const fields = (['query', 'memberId', 'startDate', 'endDate'] as const).filter(
        (field) => input[field] !== undefined,
      );
      if (fields.length)
        conflicts.push(
          `mode=${input.mode} does not accept ${fields.join(', ')}; remove these fields or use mode=search.`,
        );
    }
    if (input.mode !== 'voters') {
      const fields = (['party', 'lobby'] as const).filter((field) => input[field] !== undefined);
      if (fields.length)
        conflicts.push(
          `mode=${input.mode} does not accept ${fields.join(', ')}; remove these fields or use mode=voters.`,
        );
    }
    if (input.mode === 'detail' || input.mode === 'party_totals') {
      const fields = (['cursor', 'limit'] as const).filter((field) => input[field] !== undefined);
      if (fields.length)
        conflicts.push(
          `mode=${input.mode} does not accept ${fields.join(', ')}; omit collection pagination.`,
        );
    }
    const lobbies =
      input.house === 'commons' ? ['aye', 'no', 'not_recorded'] : ['content', 'not_content'];
    if (input.lobby !== undefined && !lobbies.includes(input.lobby))
      conflicts.push(
        `lobby=${input.lobby} is incompatible with house=${input.house}; use ${input.house === 'commons' ? 'aye, no or not_recorded' : 'content or not_content'}.`,
      );
    if (conflicts.length) throw ctx.fail('invalid_mode', conflicts.join(' '));
    validateDateRange(input.startDate, input.endDate);
    const requested = input.limit ?? (input.mode === 'search' ? 5 : 20);
    /**
     * Commons search routes serve at most 25 rows whatever take asks for, and the limit+1
     * lookahead row that sets hasMore needs one of them.
     */
    const cap = input.mode === 'search' ? (input.house === 'commons' ? 24 : 10) : VOTERS_CAP;
    const { limit, requestedLimit } =
      input.mode === 'search' || input.mode === 'voters'
        ? resolveLimit(requested, cap, 'ukparl_search_divisions', ctx)
        : { limit: requested, requestedLimit: undefined };
    const { contentCursor, ...selection } = input;
    using call = getParliamentHttp().beginCall(ctx);
    // A content continuation re-reads its page for the same payload; the total rides only the first reply.
    const result = await getDivisionsService().execute({ ...selection, limit }, call, {
      countTotal: contentCursor === undefined,
    });
    const { total } = result;
    const counted = total?.status === 'counted' ? total.total : undefined;
    const apostropheNotice =
      input.query !== undefined && /['’]/.test(input.query)
        ? ' The Votes API matches straight and curly apostrophes literally. Try an apostrophe-free keyword, omit query for a known sitting date range, or search both spellings separately.'
        : '';
    return deliverPayload(result.payload, {
      selection: { ...selection, limit },
      tool: 'ukparl_search_divisions',
      contentCursor,
      collection: result.collection,
      retained: (selected) => ({
        ...(selected.source ? { source: selected.source } : {}),
        identity: {
          house: input.house,
          ...(selected.record
            ? { divisionId: selected.record.divisionId }
            : selected.items?.[0]
              ? { divisionId: selected.items[0].divisionId }
              : {}),
        },
        ...(selected.page ? { page: selected.page } : {}),
      }),
      enrichmentFor: (selected) => {
        const totalCount = selected.page?.total ?? counted;
        const dualLobbies =
          selected.items
            ?.filter((row) => row.memberLobbies !== undefined)
            .map((row) => row.divisionId) ?? [];
        const dualLobbyNotice = dualLobbies.length
          ? ` Member voted in both lobbies on ${dualLobbies.length === 1 ? 'division' : 'divisions'} ${dualLobbies.join(', ')} (memberLobbies: ["aye", "no"], memberVote omitted).`
          : '';
        return {
          applied: {
            selectionPath: '/selection' as const,
            house: input.house,
            mode: input.mode,
            source:
              input.house === 'commons' ? ('commons_votes' as const) : ('lords_votes' as const),
            limit,
            ...(selected.page ? { returned: selected.page.returned } : {}),
            dateSemantics: 'Inclusive source division dates; no implicit date window.',
          },
          notice: `${LICENCE_NOTICE} Search results are summaries; use detail or voters with the returned House and divisionId.${input.house === 'commons' ? ' not_recorded is a source list, not abstention.' : ' Lords teller-recorded counts are vote totals, separate from teller identities.'}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${limit}.` : ''}${selected.page?.returned === 0 ? ' No matching rows. Broaden search filters or remove party/lobby filters.' : ''}${total?.status === 'unavailable' ? ` Search total unavailable: ${TOTAL_UNAVAILABLE[total.reason]}. Repeat this first-page search for totalCount, or follow page.nextCursor while page.hasMore is true.` : ''}${dualLobbyNotice}${apostropheNotice}`,
          ...(requestedLimit !== undefined ? { requestedLimit } : {}),
          ...(totalCount !== undefined ? { totalCount } : {}),
          ...(selected.page?.hasMore ? { truncation: { shown: selected.page.returned, cap } } : {}),
        };
      },
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
