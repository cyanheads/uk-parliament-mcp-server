/**
 * @fileoverview Search written-question previews or retrieve one complete answer.
 * @module mcp-server/tools/definitions/ukparl-search-questions.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { canonicalAnsweringBodyIds } from '@/services/parliament-http/answering-body-filter.js';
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
  HouseSchema,
  IdSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  optionalBoolean,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
  validateDateRange,
} from '@/services/parliament-http/parliament-models.js';
import { QuestionRecordSchema, toQuestionRecord } from '@/services/questions/question-models.js';
import { getQuestions } from '@/services/questions/questions-service.js';

const LIMIT_CAP = 500;
const FiltersSchema = z.object({
  query: z.string().optional().describe('Content search terms.'),
  uin: z
    .string()
    .optional()
    .describe('Exact source UIN lookup string, potentially shared across sessions.'),
  memberId: z.string().optional().describe('Asking member ID.'),
  answeringMemberId: z
    .string()
    .optional()
    .describe('Answering member ID, distinct from asking member.'),
  answeringBodyIds: z
    .array(z.string().describe('Answering-body ID.'))
    .optional()
    .describe('Selected answering-body IDs.'),
  house: z.enum(['commons', 'lords']).optional().describe('Selected House.'),
  answered: z.boolean().optional().describe('True answered, false unanswered, omitted either.'),
  tabledFrom: z.string().optional().describe('Inclusive tabling start date.'),
  tabledTo: z.string().optional().describe('Inclusive tabling end date.'),
  answeredFrom: z.string().optional().describe('Inclusive answer start date.'),
  answeredTo: z.string().optional().describe('Inclusive answer end date.'),
  correctedFrom: z.string().optional().describe('Correction start date.'),
  correctedTo: z.string().optional().describe('Correction end date.'),
});
const AppliedSchema = z.object({
  mode: z.enum(['search', 'detail']).describe('Selected mode.'),
  source: z.literal('questions').describe('Official Questions API.'),
  limit: z.number().int().describe('Effective maximum whole search records.'),
  filters: z
    .literal('/filters')
    .describe('Complete normalized search filters are retained at /filters.'),
  questionId: z.string().optional().describe('Selected Questions API record ID.'),
  sessionStatus: z.literal('Any').describe('No current-session restriction.'),
  expandMember: z.literal(true).describe('Expanded source member references requested.'),
  questionStatus: z
    .literal('AllQuestions')
    .optional()
    .describe('Search includes every question status.'),
  includeWithdrawn: z.literal(true).optional().describe('Search includes withdrawn questions.'),
  answerState: z
    .enum(['Any', 'Answered', 'Unanswered'])
    .optional()
    .describe('Independent upstream answered selection.'),
  dateSemantics: z
    .literal('inclusive calendar dates; no implicit date window')
    .describe('Date-bound semantics.'),
});
const OutputSchema = z.object({
  ...DeliveryShape,
  mode: z.enum(['search', 'detail']).optional().describe('Selected question operation.'),
  filters: FiltersSchema.optional().describe('Complete normalized selection filters.'),
  questionId: z.string().optional().describe('Selected Questions API ID.'),
  items: z
    .array(QuestionRecordSchema.describe('Question preview summary.'))
    .optional()
    .describe('Selected search page; never automatically hydrated.'),
  record: QuestionRecordSchema.optional().describe(
    'Complete selected question including answer HTML and attachments metadata.',
  ),
  found: z.boolean().optional().describe('Detail lookup success; false requires guidance.'),
  page: PageSchema.optional().describe('Whole-question search continuation.'),
  source: SourceSchema.optional().describe(
    'Actual selected official request; provenance for every returned question.',
  ),
  guidance: z.string().optional().describe('Same-tool recovery for missing or empty selections.'),
});

/** Search previews, then retrieve complete answers using the returned questionId. */
export const ukparlSearchQuestions = tool('ukparl_search_questions', {
  title: 'Search written questions',
  description:
    'Search Westminster written questions and answer previews by text, exact UIN, asking or answering member, House, answering body, answer state and dates. Space-separated query terms match any term (OR; boolean AND unsupported); wrap a phrase in double quotes ("...") for an exact match. An undated UIN returns candidates across sessions; narrow with tabling dates and retrieve mode=detail with a returned questionId for complete question and answer HTML, corrections and attachment links. A UIN is not a questionId and never determines House. Search includes all sessions and withdrawn questions. A holding reply counts as answered, including for answer-date filters. Follow collection cursors unchanged; use contentCursor for lossless oversized answers.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    mode: z
      .enum(['search', 'detail'])
      .default('search')
      .describe('Search previews or retrieve one complete question.'),
    query: optionalText(z.string().trim().min(1)).describe(
      'Question or answer terms; search only. Space-separated terms match any (OR; boolean AND unsupported); a single double-quoted phrase ("...") matches exactly.',
    ),
    uin: optionalText(z.string().trim().min(1)).describe(
      'Exact UIN lookup string, such as 36068 or HL1234; preserves leading zeros. Search only; combine with tabling dates to narrow reused UINs.',
    ),
    questionId: optionalText(IdSchema).describe(
      'Positive decimal Questions API ID required in detail; UIN is not this ID.',
    ),
    memberId: optionalText(IdSchema).describe('Asking Members API ID; search only.'),
    answeringMemberId: optionalText(IdSchema).describe(
      'Answering Members API ID; search only, independent of asking memberId.',
    ),
    answeringBodyIds: z
      .array(IdSchema.describe('Official answering-body ID.'))
      .min(1)
      .max(51)
      .optional()
      .describe(
        'Up to 51 answering-body IDs resolved through ukparl_lookup_reference; search only.',
      ),
    house: optionalText(HouseSchema).describe('Commons or Lords; search only.'),
    answered: optionalBoolean().describe(
      'True selects answered questions, including holding replies. False selects unanswered questions. Omit to select either state; search only.',
    ),
    tabledFrom: optionalText(DateShapeSchema).describe(
      'Inclusive tabling start YYYY-MM-DD; search only.',
    ),
    tabledTo: optionalText(DateShapeSchema).describe(
      'Inclusive tabling end YYYY-MM-DD; search only.',
    ),
    answeredFrom: optionalText(DateShapeSchema).describe(
      'Inclusive answer start YYYY-MM-DD, including holding replies; search only.',
    ),
    answeredTo: optionalText(DateShapeSchema).describe(
      'Inclusive answer end YYYY-MM-DD, including holding replies; search only.',
    ),
    correctedFrom: optionalText(DateShapeSchema).describe(
      'Correction start YYYY-MM-DD; search only.',
    ),
    correctedTo: optionalText(DateShapeSchema).describe('Correction end YYYY-MM-DD; search only.'),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque search continuation; repeat unchanged filters.',
    ),
    limit: limitInputSchema({ maxCap: LIMIT_CAP }).describe(
      `Search page size; default 10, cap ${LIMIT_CAP}. Omit in detail.`,
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque lossless content continuation for this same selection.',
    ),
  }),
  output: OutputSchema,
  enrichment: {
    applied: AppliedSchema.describe(
      'Effective filters, explicit upstream scope and date semantics.',
    ),
    notice: z.string().describe('Licence, preview and workload notices.'),
    requestedLimit: z.number().int().optional().describe('Original page-size request when capped.'),
    total: z.number().int().optional().describe('Upstream total when known.'),
    truncated: z.boolean().optional().describe('Further whole search results remain.'),
    shown: z.number().int().optional().describe('Actually emitted whole search results.'),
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
    total: { render: enrichmentField('total') },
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
        'Check the selected identifiers and filters, then repeat ukparl_search_questions with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_search_questions later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_search_questions later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_search_questions with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_search_questions with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_search_questions; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'A selected Questions or Members origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_search_questions with the same selection.',
    },
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Required detail ID is missing or fields conflict with the selected mode.',
      recovery:
        'Call ukparl_lookup_reference with topic=identifiers, then repeat this tool with the fields required by its selected mode.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Calendar dates are invalid or reversed.',
      recovery:
        'Call ukparl_lookup_reference with topic=coverage, then repeat this tool with valid ordered calendar dates.',
    },
    {
      reason: 'unknown_reference_id',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The complete answering-body reference excludes a supplied ID.',
      recovery:
        'Call ukparl_lookup_reference for the matching filter topic and use an ID from its results.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Collection or content cursor is malformed or bound to another selection.',
      recovery:
        'Repeat ukparl_search_questions with the same filters and no cursor or contentCursor to start a new page sequence.',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'Selected content changed during retrieval.',
      recovery:
        'Repeat ukparl_search_questions with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_search_questions once after a short wait; if it times out again, use a shorter tabledFrom to tabledTo window, a memberId or answeringBodyIds, or a more specific query.',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_search_questions with a shorter tabledFrom to tabledTo window, a memberId or answeringBodyIds, or a more specific query; retry later if it still fails.',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_search_questions later with the same selection; report the missing official API route if HTTP 404 persists.',
      retryable: false,
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_search_questions with the same selection.',
      retryable: true,
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_search_questions in a few minutes with the same selection; the source served a web page, not data.',
      retryable: true,
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_search_questions later with the same selection; report the source if its body stays unreadable.',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_search_questions with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_search_questions after a short wait with the same selection.',
      retryable: true,
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_search_questions with limit at or below the cap reported in the error, or omit limit.',
    },
  ],
  async handler(input, ctx) {
    const { mode, questionId } = input;
    const filters = FiltersSchema.parse({
      query: input.query,
      uin: input.uin?.slice(0, 2).toLowerCase() === 'hl' ? `HL${input.uin.slice(2)}` : input.uin,
      memberId: input.memberId,
      answeringMemberId: input.answeringMemberId,
      answeringBodyIds: canonicalAnsweringBodyIds(input.answeringBodyIds),
      house: input.house,
      answered: input.answered,
      tabledFrom: input.tabledFrom,
      tabledTo: input.tabledTo,
      answeredFrom: input.answeredFrom,
      answeredTo: input.answeredTo,
      correctedFrom: input.correctedFrom,
      correctedTo: input.correctedTo,
    });
    const conflicts: string[] = [];
    if (mode === 'search' && questionId !== undefined)
      conflicts.push('mode=search does not accept questionId; omit it or use mode=detail.');
    if (mode === 'detail') {
      if (!questionId)
        conflicts.push(
          'mode=detail requires questionId; use an ID returned by mode=search, not a UIN.',
        );
      const fields = Object.entries({ ...filters, cursor: input.cursor, limit: input.limit })
        .filter(([, value]) => value !== undefined)
        .map(([field]) => field);
      if (fields.length)
        conflicts.push(
          `mode=detail does not accept ${fields.join(', ')}; remove these fields or use mode=search.`,
        );
    }
    if (conflicts.length) throw ctx.fail('invalid_mode_arguments', conflicts.join(' '));
    validateDateRange(input.tabledFrom, input.tabledTo);
    validateDateRange(input.answeredFrom, input.answeredTo);
    validateDateRange(input.correctedFrom, input.correctedTo);
    const { limit, requestedLimit } = resolveLimit(
      input.limit ?? 10,
      LIMIT_CAP,
      'ukparl_search_questions',
      ctx,
    );
    const capped = requestedLimit !== undefined;
    const applied = AppliedSchema.parse({
      mode,
      source: 'questions',
      limit,
      filters: '/filters',
      questionId,
      sessionStatus: 'Any',
      expandMember: true,
      ...(mode === 'search'
        ? {
            questionStatus: 'AllQuestions',
            includeWithdrawn: true,
            answerState:
              input.answered === undefined ? 'Any' : input.answered ? 'Answered' : 'Unanswered',
          }
        : {}),
      dateSemantics: 'inclusive calendar dates; no implicit date window',
    });
    const orQuery =
      mode === 'search' &&
      filters.query !== undefined &&
      /\s/.test(filters.query) &&
      !/^"[^"]+"$/.test(filters.query);
    const notice = `${LICENCE_NOTICE} ${mode === 'search' ? 'Question and answer text are previews; retrieve mode=detail with questionId before quoting a complete answer.' : 'Complete source question and answer content; attachment metadata and links only, no files downloaded.'}${orQuery ? ' Space-separated query terms match any term (OR); wrap a phrase in double quotes ("...") for an exact match.' : ''}${capped ? ` Requested limit ${requestedLimit} is capped at ${LIMIT_CAP}.` : ''}`;
    const enrichment = { applied, notice, ...(capped ? { requestedLimit } : {}) };
    const selection = { mode, questionId, filters, limit, cursor: input.cursor };
    if (mode === 'detail') {
      using call = getParliamentHttp().beginCall(ctx);
      if (!questionId)
        throw ctx.fail(
          'invalid_mode_arguments',
          'mode=detail requires questionId; use an ID returned by mode=search, not a UIN.',
        );
      const response = await getQuestions().detail(call, questionId);
      const payload = response
        ? {
            mode,
            questionId,
            filters,
            found: true,
            source: response.source,
            record: toQuestionRecord(response.data, 'complete'),
          }
        : {
            mode,
            questionId,
            filters,
            found: false,
            guidance:
              'No question matched this questionId. Repeat ukparl_search_questions in search mode to find a Questions API ID; a UIN alone is not a questionId.',
          };
      return deliverPayload(payload, {
        tool: 'ukparl_search_questions',
        selection,
        contentCursor: input.contentCursor,
        retained: (selected) => ({
          ...(selected.source ? { source: selected.source } : {}),
          identity: { questionId },
        }),
        enrichmentFor: () => enrichment,
        applyEnrichment: (values) => ctx.enrich(values),
      });
    }
    const cursor = readCollectionCursor(input.cursor, {
      source: 'questions',
      selector: mode,
      filters,
      nativePageSize: limit,
    });
    using call = getParliamentHttp().beginCall(ctx);
    const response = await getQuestions().search(
      call,
      { ...filters, answeringBodyIds: input.answeringBodyIds },
      cursor.offset,
      limit,
    );
    if (
      response.data.results.length > limit ||
      (response.data.results.length === 0 && cursor.offset < response.data.totalResults)
    )
      throw ctx.fail(
        'upstream_contract_mismatch',
        'Question search page does not agree with its requested size or reported total.',
      );
    const items = response.data.results.map((row) => ({
      ...toQuestionRecord(row, 'summary'),
      followUp: `Call ukparl_search_questions with mode=detail and questionId=${row.value.id} for complete question text, answer HTML and attachment metadata.`,
    }));
    const collection = collectionOf(items, (shown) => ({
      mode,
      filters,
      source: response.source,
      items: shown,
      page: pageFor(cursor, shown.length, response.data.totalResults),
      ...(items.length === 0
        ? {
            guidance:
              'No questions matched. Repeat ukparl_search_questions with broader text, fewer filters or a wider date range; an empty result does not establish that no question was tabled. Call ukparl_lookup_reference with topic=answering_bodies to verify department filters.',
          }
        : {}),
    }));
    return deliverPayload(collection.repage(items), {
      tool: 'ukparl_search_questions',
      selection,
      contentCursor: input.contentCursor,
      collection,
      retained: (selected) => ({
        source: selected.source,
        page: selected.page,
        ...(selected.items[0] ? { identity: { questionId: selected.items[0].questionId } } : {}),
      }),
      enrichmentFor: (selected) => {
        let searchNotice = notice;
        if (selected.page.returned === 0)
          searchNotice += ' No questions matched; broaden the search or reduce filters.';
        if (filters.answered === false) {
          searchNotice +=
            ' Questions with only a holding reply count as answered and are excluded.';
        } else if (
          (filters.answered || filters.answeredFrom || filters.answeredTo) &&
          selected.items.some((item) => item.answerIsHolding === true)
        ) {
          searchNotice +=
            ' A holding reply counts as answered. Check answerIsHolding and dateHoldingAnswer before treating dateAnswered as a substantive reply date.';
        }
        return {
          ...enrichment,
          total: selected.page.total,
          truncated: selected.page.hasMore,
          shown: selected.page.returned,
          cap: LIMIT_CAP,
          notice: searchNotice,
        };
      },
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
