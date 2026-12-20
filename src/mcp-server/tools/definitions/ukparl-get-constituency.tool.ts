/**
 * @fileoverview Find constituencies and read a seat's detail, representation history and election results.
 * @module mcp-server/tools/definitions/ukparl-get-constituency.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  CONSTITUENCY_SEARCH_TAKE_MAX,
  type ConstituencyCollection,
  getConstituencies,
} from '@/services/constituencies/constituencies-service.js';
import {
  ConstituencyAreaSchema,
  ConstituencyRecordSchema,
  ConstituencyResultTypeSchema,
  ElectionResultRecordSchema,
  RepresentationRecordSchema,
} from '@/services/constituencies/constituency-models.js';
import { pageFor, readCollectionCursor } from '@/services/parliament-http/parliament-cursors.js';
import {
  collectionOf,
  type DeliveryCollection,
  DeliveryShape,
  deliverPayload,
  enrichmentField,
  formatData,
} from '@/services/parliament-http/parliament-delivery.js';
import { getParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  normalizeTypographicPunctuation,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
} from '@/services/parliament-http/parliament-models.js';

const ModeSchema = z.enum([
  'search',
  'detail',
  'representations',
  'election_results',
  'election_result',
]);
type Mode = z.infer<typeof ModeSchema>;
/** Mode-scoped inputs, in the order conflicts are reported. */
const FIELDS = ['query', 'area', 'constituencyId', 'electionId', 'cursor', 'limit'] as const;
type Field = (typeof FIELDS)[number];
const MODE_FIELDS: Record<Mode, readonly Field[]> = {
  search: ['query', 'area', 'cursor', 'limit'],
  detail: ['constituencyId'],
  representations: ['constituencyId', 'cursor', 'limit'],
  election_results: ['constituencyId', 'cursor', 'limit'],
  election_result: ['constituencyId', 'electionId'],
};
const DEFAULT_LIMIT = 10;
const AREA_LIMIT = 650;
const ABOLISHED_SEAT_ID =
  "an abolished seat's constituencyId in ukparl_get_member section=roles category=representations or electionsContested";
/** Field meanings and coverage caveats for each mode's records. */
const MODE_NOTICES: Record<Mode, string> = {
  search: `Search covers current constituencies only; find ${ABOLISHED_SEAT_ID}.`,
  detail:
    'currentRepresentation is null once a seat is abolished; mode=representations lists its MPs.',
  representations:
    "Rows are membership periods, so a member can repeat; member.latestHouseMembership is the member's latest seat, not this one. Older seats have partial coverage: an empty or short list does not mean the seat had no MP.",
  election_results:
    'Rows omit candidates; mode=election_result returns them. turnout counts valid votes, not a percentage. Older seats have partial coverage: an empty list does not mean no election was held.',
  election_result:
    'turnout counts valid votes, the sum of candidate votes; voteShare is a fraction of 1. Candidate memberId is null in the source, winners included; mode=representations gives each MP of the seat a memberId. Candidates keep source order; rankOrder is the finishing position.',
};
/** Recovery when a fully read collection holds no rows at all. */
const EMPTY_GUIDANCE: Record<'search' | 'representations' | 'election_results', string> = {
  search: `No current constituency name or postcode matches this query; abolished seats never match, so find ${ABOLISHED_SEAT_ID}.`,
  representations:
    'No membership period is recorded for this seat; coverage is partial for older seats, so this does not mean it had no MP.',
  election_results:
    'No election result is recorded for this seat; coverage is partial for older seats, so this does not mean no election was held.',
};
const MISSING_SEAT_GUIDANCE = `No constituency has this constituencyId. Find a current seat with mode=search, or ${ABOLISHED_SEAT_ID}.`;

const AppliedSchema = z.object({
  mode: ModeSchema.describe('Selected operation.'),
  source: z.literal('members').describe('Official API namespace.'),
  query: z.string().optional().describe('Applied search query.'),
  area: ConstituencyAreaSchema.optional().describe('Applied UK area.'),
  constituencyId: z.string().optional().describe('Applied seat ID.'),
  electionId: z.string().optional().describe('Applied election ID.'),
  limit: z.number().int().min(1).max(AREA_LIMIT).optional().describe('Effective page size.'),
});
const PayloadShape = {
  mode: ModeSchema.optional().describe('Selected operation.'),
  found: z.boolean().optional().describe('False when constituencyId names no seat.'),
  constituency: ConstituencyRecordSchema.optional().describe('The seat; parent of any rows.'),
  constituencySource: SourceSchema.optional().describe('Request for constituency outside detail.'),
  constituencies: z.array(ConstituencyRecordSchema).optional().describe('Matching current seats.'),
  resultType: ConstituencyResultTypeSchema,
  representations: z
    .array(RepresentationRecordSchema)
    .optional()
    .describe('Membership periods, newest first.'),
  electionResults: z
    .array(ElectionResultRecordSchema)
    .optional()
    .describe('Elections, without candidates.'),
  electionResult: ElectionResultRecordSchema.optional().describe(
    'One election and its candidates.',
  ),
  page: PageSchema.optional().describe('Collection continuation.'),
  source: SourceSchema.optional().describe('Selected official request.'),
  guidance: z.string().optional().describe('Recovery when a seat, election or row is missing.'),
};
type Payload = z.infer<z.ZodObject<typeof PayloadShape>>;

/** Empty-page recovery: nothing recorded, or a cursor past the last row. */
function emptyGuidance(returned: number, total: number, none: string): { guidance?: string } {
  if (returned > 0) return {};
  return {
    guidance:
      total === 0
        ? none
        : `The cursor is past the last of ${total} rows; repeat without cursor to restart.`,
  };
}

/** Resolve constituencyIds, then follow one seat's representation and election history. */
export const ukparlGetConstituency = tool('ukparl_get_constituency', {
  title: 'Get constituencies and results',
  description:
    "Find Westminster constituencies and read a seat's MPs and election results. mode=search (default) matches current seat names or postcodes with query, filters by nation or English region with area (exclusive with query; returns ID, name, country and region only — use detail for dates and MP), or lists all 650 without either; an abolished seat's constituencyId comes from ukparl_get_member roles representations or electionsContested. Each boundary set has its own ID (Bath 3895 since 2024, 3308 before). With constituencyId: detail; representations, membership periods with memberId (a member can repeat; member.latestHouseMembership is their latest seat, not this one); election_results, without candidates; election_result, one election with candidates, the latest unless electionId is set. turnout counts valid votes; voteShare is a fraction of 1; candidate memberId is null, winners included, so reach winners through representations. Older seats have partial coverage: an empty list never means no MP or election.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    mode: ModeSchema.default('search').describe(
      'Operation; every mode but search requires constituencyId.',
    ),
    query: optionalText(z.string().trim().min(1)).describe(
      'Search only, exclusive with area: part of a current seat name, or a postcode; omit both to list all.',
    ),
    area: optionalText(ConstituencyAreaSchema).describe(
      'Search only, exclusive with query: UK nation or English region.',
    ),
    constituencyId: optionalText(IdSchema).describe('Seat ID for every mode but search.'),
    electionId: optionalText(IdSchema).describe(
      'election_result only; omit for the latest result.',
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Collection continuation; repeat unchanged inputs.',
    ),
    limit: limitInputSchema({ maxCap: AREA_LIMIT }).describe(
      `Rows per page: default ${DEFAULT_LIMIT}, cap ${AREA_LIMIT} with area and ${CONSTITUENCY_SEARCH_TAKE_MAX} otherwise.`,
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Continuation for an oversized record.',
    ),
  }),
  output: z.object({ ...DeliveryShape, ...PayloadShape }),
  enrichment: {
    applied: AppliedSchema.optional().describe('Effective operation and page size.'),
    notice: z.string().optional().describe('Licence, field-meaning and limit notices.'),
    requestedLimit: z.number().int().optional().describe('Caller limit when capped.'),
    truncated: z.boolean().optional().describe('More rows remain.'),
    shown: z.number().int().min(0).max(AREA_LIMIT).optional().describe('Rows on this page.'),
    cap: z
      .literal([CONSTITUENCY_SEARCH_TAKE_MAX, AREA_LIMIT])
      .optional()
      .describe('Page-size ceiling.'),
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
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_get_constituency with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_get_constituency later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_get_constituency later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_get_constituency with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_get_constituency with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_get_constituency; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'Members origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_get_constituency with the same selection.',
    },
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A field is missing from or conflicts with the selected mode.',
      recovery:
        'Repeat ukparl_get_constituency using only the fields documented for the selected mode, with constituencyId for every mode but search.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Collection or content cursor does not match this selection.',
      recovery:
        'Repeat ukparl_get_constituency with unchanged mode, query, area and constituencyId and no cursor or contentCursor to restart.',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'Selected source data changed during content retrieval.',
      recovery:
        'Repeat ukparl_get_constituency with original inputs and any collection cursor, but no contentCursor, then follow the new content cursors.',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_get_constituency once after a short wait with the same selection; report a timeout that persists.',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_get_constituency with the same selection after a short wait; report a server error that persists.',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned HTTP 404 for a search or list route.',
      recovery:
        'Repeat ukparl_get_constituency later with the same selection; report the missing official API route if HTTP 404 persists.',
      retryable: false,
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_get_constituency with the same selection.',
      retryable: true,
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_get_constituency in a few minutes with the same selection; the source served a web page, not data.',
      retryable: true,
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_get_constituency later with the same selection; report the source if its body stays unreadable.',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_get_constituency with the same inputs and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_get_constituency after a short wait with the same selection.',
      retryable: true,
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'limit exceeds mode cap under UKPARL_CLAMP_LIMITS=false.',
      recovery: 'Repeat ukparl_get_constituency with limit <= cap, or omit it.',
    },
  ],
  async handler(input, ctx) {
    const { mode } = input;
    const missingId = `mode=${mode} requires constituencyId; find a current seat's with mode=search, or ${ABOLISHED_SEAT_ID}.`;
    const conflicts: string[] = [];
    if (mode !== 'search' && input.constituencyId === undefined) conflicts.push(missingId);
    if (mode === 'search' && input.area !== undefined && input.query !== undefined)
      conflicts.push(
        'area cannot be combined with query in mode=search; supply area or query, not both.',
      );
    for (const field of FIELDS) {
      if (input[field] === undefined || MODE_FIELDS[mode].includes(field)) continue;
      const modes = ModeSchema.options.filter((option) => MODE_FIELDS[option].includes(field));
      const named =
        modes.length === 1 ? modes[0] : `${modes.slice(0, -1).join(', ')} or ${modes.at(-1)}`;
      conflicts.push(
        `${field} is unsupported for mode=${mode}; omit ${field} or select mode=${named}.`,
      );
    }
    if (conflicts.length > 0) throw ctx.fail('invalid_mode_arguments', conflicts.join(' '));

    const query =
      input.query !== undefined ? normalizeTypographicPunctuation(input.query) : undefined;
    const paged = mode === 'search' || mode === 'representations' || mode === 'election_results';
    const cap: typeof AREA_LIMIT | typeof CONSTITUENCY_SEARCH_TAKE_MAX =
      mode === 'search' && input.area !== undefined ? AREA_LIMIT : CONSTITUENCY_SEARCH_TAKE_MAX;
    const { limit, requestedLimit } = paged
      ? resolveLimit(input.limit ?? DEFAULT_LIMIT, cap, 'ukparl_get_constituency', ctx)
      : { limit: DEFAULT_LIMIT, requestedLimit: undefined };
    const applied = {
      mode,
      source: 'members' as const,
      ...(query !== undefined ? { query } : {}),
      ...(input.area !== undefined ? { area: input.area } : {}),
      ...(input.constituencyId !== undefined ? { constituencyId: input.constituencyId } : {}),
      ...(input.electionId !== undefined ? { electionId: input.electionId } : {}),
      ...(paged ? { limit } : {}),
    };
    const areaNotice =
      mode === 'search' && input.area !== undefined
        ? ` Area browse returns seat ID, name, country and region only; use mode=detail with constituencyId for dates and current MP.${input.area === 'England' ? ' England seats are assembled across all nine English regions, sorted by name.' : ''}`
        : '';
    const notice = `${LICENCE_NOTICE} ${MODE_NOTICES[mode]}${areaNotice}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${cap}.` : ''}`;
    const enrichment = {
      applied,
      notice,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
    };
    ctx.enrich(enrichment);

    const selection = {
      mode,
      query,
      area: input.area,
      constituencyId: input.constituencyId,
      electionId: input.electionId,
      ...(paged ? { limit, cursor: input.cursor } : {}),
    };
    const identity =
      input.constituencyId === undefined
        ? undefined
        : {
            constituencyId: input.constituencyId,
            ...(input.electionId !== undefined ? { electionId: input.electionId } : {}),
          };
    const deliver = (payload: Payload, collection?: DeliveryCollection<Payload>) =>
      deliverPayload(payload, {
        tool: 'ukparl_get_constituency',
        selection,
        contentCursor: input.contentCursor,
        collection,
        retained: (selected) => {
          const source = selected.source ?? selected.constituencySource;
          return {
            ...(source ? { source } : {}),
            ...(identity ? { identity } : {}),
            ...(selected.page ? { page: selected.page } : {}),
          };
        },
        enrichmentFor: (selected) => ({
          ...enrichment,
          ...(selected.page
            ? { truncated: selected.page.hasMore, shown: selected.page.returned, cap }
            : {}),
        }),
        applyEnrichment: (values) => ctx.enrich(values),
      });
    const readCursor = () =>
      readCollectionCursor(input.cursor, {
        source: 'members',
        selector: `constituency_${mode}`,
        filters: { query, area: input.area, constituencyId: input.constituencyId },
        nativePageSize: limit,
      });

    if (mode === 'search') {
      const cursor = readCursor();
      using call = getParliamentHttp().beginCall(ctx);
      if (input.area !== undefined) {
        const result = await getConstituencies().browse(call, input.area);
        const total = result.records.length;
        const rows = result.records.slice(cursor.offset, cursor.offset + limit);
        const collection = collectionOf(
          rows,
          (shown): Payload => ({
            mode,
            constituencies: shown,
            page: pageFor(cursor, shown.length, total),
            source: result.source,
            ...emptyGuidance(
              shown.length,
              total,
              `No current constituencies were returned for area ${input.area}.`,
            ),
          }),
        );
        return deliver(collection.repage(rows), collection);
      }
      const result = await getConstituencies().search(call, query, cursor.offset, limit);
      const rows = result.records;
      if (rows.length > limit || (rows.length === 0 && cursor.offset < result.total))
        throw ctx.fail(
          'upstream_contract_mismatch',
          'Constituency search returned a page that disagrees with its requested size or source total.',
        );
      const searchEmpty =
        query !== undefined
          ? `${EMPTY_GUIDANCE.search} Members API text matching is literal, so accents or diacritics (for example, Ynys Môn) may be required.`
          : EMPTY_GUIDANCE.search;
      const collection = collectionOf(
        rows,
        (shown): Payload => ({
          mode,
          constituencies: shown,
          ...(result.resultType !== undefined && { resultType: result.resultType }),
          page: pageFor(cursor, shown.length, result.total),
          source: result.source,
          ...emptyGuidance(shown.length, result.total, searchEmpty),
        }),
      );
      return deliver(collection.repage(rows), collection);
    }

    const { constituencyId } = input;
    if (constituencyId === undefined) throw ctx.fail('invalid_mode_arguments', missingId);
    const missingSeat: Payload = { mode, found: false, guidance: MISSING_SEAT_GUIDANCE };

    if (mode === 'detail') {
      using call = getParliamentHttp().beginCall(ctx);
      const detail = await getConstituencies().detail(call, constituencyId);
      return deliver(
        detail
          ? { mode, found: true, constituency: detail.record, source: detail.source }
          : missingSeat,
      );
    }
    if (mode === 'election_result') {
      using call = getParliamentHttp().beginCall(ctx);
      const read = await getConstituencies().electionResult(call, constituencyId, input.electionId);
      if (!read) return deliver(missingSeat);
      const seat: Payload = {
        mode,
        found: true,
        constituency: read.constituency.record,
        constituencySource: read.constituency.source,
      };
      return deliver(
        read.result
          ? { ...seat, electionResult: read.result.record, source: read.result.source }
          : {
              ...seat,
              guidance: `This constituency has no ${input.electionId === undefined ? 'latest election result' : `result for electionId ${input.electionId}`}; list the elections recorded for it with mode=election_results.`,
            },
      );
    }

    const cursor = readCursor();
    using call = getParliamentHttp().beginCall(ctx);
    const service = getConstituencies();
    /** Page one fully read seat list locally; `rows` names the mode's record array. */
    const deliverList = <T>(
      read: ConstituencyCollection<T> | undefined,
      rows: (records: T[]) => Payload,
      none: string,
    ) => {
      if (!read) return deliver(missingSeat);
      const total = read.records.length;
      const records = read.records.slice(cursor.offset, cursor.offset + limit);
      const collection = collectionOf(
        records,
        (shown): Payload => ({
          mode,
          found: true,
          constituency: read.constituency.record,
          constituencySource: read.constituency.source,
          ...rows(shown),
          page: pageFor(cursor, shown.length, total),
          source: read.source,
          ...emptyGuidance(shown.length, total, none),
        }),
      );
      return deliver(collection.repage(records), collection);
    };
    return mode === 'representations'
      ? deliverList(
          await service.representations(call, constituencyId),
          (representations) => ({ representations }),
          EMPTY_GUIDANCE.representations,
        )
      : deliverList(
          await service.electionResults(call, constituencyId),
          (electionResults) => ({ electionResults }),
          EMPTY_GUIDANCE.election_results,
        );
  },
  format: (result) => formatData(result),
});
