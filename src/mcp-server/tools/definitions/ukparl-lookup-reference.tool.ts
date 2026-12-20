/**
 * @fileoverview Parliament identifier namespaces and source coverage reference.
 * @module mcp-server/tools/definitions/ukparl-lookup-reference.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { Bills } from '@/services/bills/bills-schemas.js';
import { getBillsService } from '@/services/bills/bills-service.js';
import { getCommittees } from '@/services/committees/committees-service.js';
import { HANSARD_COVERAGE, HansardCoverageSchema } from '@/services/hansard/hansard-schemas.js';
import { getInterestsService } from '@/services/interests/interests-service.js';
import {
  AnsweringBodySchema,
  DepartmentSchema,
  MemberLinkSchema,
  PartySchema,
} from '@/services/members/member-models.js';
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
  foldLocalSearchText,
  HouseSchema,
  LICENCE_NOTICE,
  limitInputSchema,
  optionalText,
  PageSchema,
  resolveLimit,
  type Source,
  SourceSchema,
} from '@/services/parliament-http/parliament-models.js';

const TopicSchema = z.enum([
  'identifiers',
  'coverage',
  'bill_stages',
  'bill_types',
  'parties',
  'departments',
  'answering_bodies',
  'publication_types',
  'interest_categories',
  'registers',
]);
const IdentifiersSchema = z.object({
  namespaces: z
    .array(
      z
        .object({
          namespace: z
            .string()
            .describe('Identifier namespace; never interchangeable with another row.'),
          format: z.string().describe('Accepted identifier syntax.'),
          discovery: z.string().describe('Same-server discovery route.'),
          distinction: z.string().describe('Source-specific identifier distinction.'),
        })
        .describe('One identifier namespace and its discovery route.'),
    )
    .describe('Parliament identifier namespaces.'),
  modes: z
    .array(
      z
        .object({
          tool: z.string().describe('Tool accepting these selections.'),
          selectors: z
            .array(z.string().describe('Supported mode or section.'))
            .describe('Supported mode/section names.'),
        })
        .describe('One tool and its supported selections.'),
    )
    .describe('Supported tool selections.'),
  sessionDiscovery: z
    .string()
    .describe('How to discover bill session identifiers without a current-session assumption.'),
});
const CoverageSchema = HansardCoverageSchema.extend({
  scope: z.string().describe('Institutional scope.'),
  sources: z
    .array(
      z
        .object({
          label: z.string().describe('Official source title.'),
          url: z.string().describe('Official source HTTPS URL.'),
        })
        .describe('One official source link.'),
    )
    .describe('Official evidence for archive dates and warnings.'),
  guidance: z.string().describe('How to interpret dates, empty results and timeouts.'),
});
const identifiers: z.infer<typeof IdentifiersSchema> = {
  namespaces: [
    {
      namespace: 'billId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_search_bills',
      distinction: 'Identifies a bill; a bill title never establishes an Act identifier.',
    },
    {
      namespace: 'billStageId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_get_bill section=stages',
      distinction: 'Bill-specific stage occurrence; different from a reference stageId.',
    },
    {
      namespace: 'stageId and billTypeId',
      format: 'Positive int32 decimal strings.',
      discovery: 'ukparl_lookup_reference topic=bill_stages or bill_types',
      distinction: 'Reference filters, not bill-specific stage occurrences.',
    },
    {
      namespace: 'memberId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_search_members',
      distinction:
        'Members API join handle only where another source explicitly supplies memberId or mnisId.',
    },
    {
      namespace: 'constituencyId',
      format: 'Positive int32 decimal string.',
      discovery:
        'ukparl_get_constituency mode=search for current seats; for an abolished seat, constituencyId (alongside value.id) of a ukparl_get_member section=roles category=representations or electionsContested row',
      distinction:
        'Each boundary set has its own ID (Bath 3895 since 2024, 3308 before). A latestHouseMembership.membershipFromId is a constituencyId only when house is 1.',
    },
    {
      namespace: 'electionId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_get_constituency mode=election_results',
      distinction:
        "Shared by every seat at one general election; each by-election has its own. Read one seat's result with constituencyId and electionId in mode=election_result.",
    },
    {
      namespace: 'divisionId',
      format: 'Positive int32 decimal string plus commons or lords House.',
      discovery: 'ukparl_search_divisions mode=search',
      distinction: 'Commons and Lords division namespaces are separate.',
    },
    {
      namespace: 'questionId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_search_questions mode=search',
      distinction:
        'A question UIN is not a questionId. Search with uin and optional tabledFrom/tabledTo to find candidates across sessions; use returned questionId for detail.',
    },
    {
      namespace: 'statementId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_search_statements mode=search',
      distinction:
        'A statement UIN such as HLWS419 is not a statementId and is reused across sessions; narrow uin with madeFrom/madeTo. A CorrectedAnswer link carries a questionId, not a statementId.',
    },
    {
      namespace: 'committeeId, businessId, publicationId and evidenceId',
      format: 'Positive int32 decimal strings.',
      discovery: 'ukparl_get_committee mode=search and its returned collections',
      distinction:
        'Committee person IDs and internal membership IDs are not Members API member IDs. Written and oral evidence IDs are separate namespaces selected by evidenceType.',
    },
    {
      namespace: 'publicationTypeId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_lookup_reference topic=publication_types',
      distinction:
        'Filters ukparl_get_committee mode=publications via publicationTypeIds; distinct from publicationId.',
    },
    {
      namespace: 'Hansard external contribution/debate IDs',
      format: 'Nonblank source string, including historic decimal strings.',
      discovery: 'ukparl_search_hansard',
      distinction: 'Not UUID-only; numeric debateSectionId is separate from DebateSectionExtId.',
    },
    {
      namespace: 'partyId, departmentId and answeringBodyId',
      format: 'Positive int32 decimal strings.',
      discovery: 'ukparl_lookup_reference matching topic',
      distinction:
        'Department IDs from topic=departments filter ukparl_search_bills.departmentId; answeringBodyId filters written questions and statements and is a separate namespace. Active parties are not an exhaustive historical party directory.',
    },
    {
      namespace: 'interestId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_search_interests',
      distinction:
        'Commons Register of Interests entry ID; parentInterestId links child payment rows (categories 1 and 2) to their parent payer entry.',
    },
    {
      namespace: 'categoryId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_lookup_reference topic=interest_categories',
      distinction:
        'Commons Register of Interests category filter for ukparl_search_interests; distinct from committee and bill categories.',
    },
    {
      namespace: 'registerId',
      format: 'Positive int32 decimal string.',
      discovery: 'ukparl_lookup_reference topic=registers',
      distinction: 'Published Commons edition selected by ukparl_search_interests.',
    },
  ],
  modes: [
    {
      tool: 'ukparl_get_bill',
      selectors: [
        'overview',
        'stages',
        'stage',
        'publications',
        'amendments',
        'amendment',
        'motions',
        'motion',
      ],
    },
    {
      tool: 'ukparl_get_member',
      selectors: ['profile', 'roles', 'committee_seats', 'contact', 'interests', 'voting'],
    },
    {
      tool: 'ukparl_get_constituency',
      selectors: ['search', 'detail', 'representations', 'election_results', 'election_result'],
    },
    { tool: 'ukparl_search_divisions', selectors: ['search', 'detail', 'voters', 'party_totals'] },
    { tool: 'ukparl_search_questions', selectors: ['search', 'detail'] },
    { tool: 'ukparl_search_statements', selectors: ['search', 'detail'] },
    {
      tool: 'ukparl_get_committee',
      selectors: [
        'search',
        'detail',
        'members',
        'inquiries',
        'inquiry',
        'publications',
        'publication',
        'evidence',
        'evidence_detail',
        'evidence_document',
      ],
    },
  ],
  sessionDiscovery:
    'Read introducedSessionId and includedSessionIds from bill search/detail and sessionId from bill stages. No session directory or semantic current-session default is supplied.',
};
const coverage: z.infer<typeof CoverageSchema> = {
  ...HANSARD_COVERAGE,
  scope:
    'Westminster: UK House of Commons and House of Lords; devolved legislatures are outside scope.',
  sources: [
    {
      label: 'Parliament historical Hansard coverage',
      url: 'https://www.parliament.uk/about/how/publications/hansard/index/',
    },
    {
      label: 'First Series, Volume 1: 22 November 1803 and missing-material notice',
      url: 'https://api.parliament.uk/historic-hansard/volumes/1/1',
    },
    {
      label: 'Hansard search website coverage warning',
      url: 'https://hansard.parliament.uk/search',
    },
  ],
  guidance:
    'No dates imply no current-only scope. Earlier or crossing ranges pass unchanged to the spoken API with coverage guidance. Empty results do not establish no debate occurred. Samples do not establish continuous historical coverage. After a timeout repeat ukparl_search_hansard with shorter date windows. Historic Hansard is not an automatic fallback.',
};

/** Most whole reference rows one call returns. */
const ROW_CAP = 20;
const ReferenceSchema = z
  .object({
    ...Bills.reference.shape,
    ...PartySchema.shape,
    ...DepartmentSchema.shape,
    ...AnsweringBodySchema.shape,
    id: z.string().describe('Reference decimal identifier within the selected topic.'),
    number: z.string().nullish().describe('Code of conduct category number when supplied.'),
    publishedDate: z.string().optional().describe('Edition publication date (YYYY-MM-DD).'),
    type: z.literal('Commons').optional().describe('Type of published register edition.'),
    parentCategoryIds: z
      .array(z.string())
      .nullish()
      .describe('Parent category decimal identifiers when supplied.'),
    departmentId: z
      .string()
      .optional()
      .describe('Associated department decimal identifier when supplied.'),
    house: z.string().nullish().describe('Source House label, or selected active-party House.'),
    links: z
      .array(MemberLinkSchema)
      .nullish()
      .describe('Published party or register edition links.'),
  })
  .describe('Complete typed metadata from the selected reference directory.');

/** Resolve complete live reference sets or static identifier and coverage guides. */
export const ukparlLookupReference = tool('ukparl_lookup_reference', {
  description:
    'Resolve Parliament filter IDs and inspect source coverage before searching. Use identifiers for ID namespaces and required selectors, coverage for Hansard date limitations, or a named reference topic for filter IDs. Follow opaque collection cursors with the same filters; use contentCursor to reconstruct an oversized selected payload.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    topic: TopicSchema.describe('Reference topic or static identifier/coverage guide.'),
    house: optionalText(HouseSchema).describe('Commons or Lords; required for active parties.'),
    nameContains: optionalText(z.string().trim().min(1)).describe(
      'Case-insensitive AND tokens over the complete named reference set. Unsupported for registers.',
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection cursor; repeat the same normalized filters.',
    ),
    limit: limitInputSchema({ defaultLimit: 10, maxCap: ROW_CAP }).describe(
      'Requested whole reference rows; default 10, cap 20.',
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque same-selection recursive content continuation.',
    ),
  }),
  output: z.object({
    ...DeliveryShape,
    topic: TopicSchema.optional().describe('Selected reference topic on a full payload.'),
    identifiers: IdentifiersSchema.optional().describe(
      'Static typed identifier namespaces and supported selections.',
    ),
    coverage: CoverageSchema.optional().describe(
      'Static typed historical coverage facts and official sources.',
    ),
    items: z
      .array(ReferenceSchema.describe('One complete typed reference row.'))
      .optional()
      .describe('Complete reference rows on the selected page.'),
    page: PageSchema.optional().describe('Whole reference-row pagination.'),
    sources: z
      .array(SourceSchema.describe('One official reference request provenance record.'))
      .optional()
      .describe('All requests that supplied the complete reference set.'),
    nameContains: z
      .string()
      .optional()
      .describe('Complete normalized AND-token filter, retained through content continuation.'),
  }),
  enrichment: {
    totalCount: z
      .number()
      .int()
      .optional()
      .describe('Known complete selected guide or reference row count.'),
    applied: z
      .object({
        topic: TopicSchema.describe('Normalized topic.'),
        house: z.string().optional().describe('Normalized House.'),
        nameContainsLocation: z
          .literal('/nameContains')
          .optional()
          .describe('Complete normalized local filter is in the selected payload.'),
        limit: z.number().int().describe('Effective reference row limit.'),
        source: z.string().describe('Static guide or official API selection.'),
      })
      .describe('Normalized selection applied by this call.'),
    notice: z.string().optional().describe('Licence, coverage and workload notices.'),
    requestedLimit: z
      .number()
      .int()
      .optional()
      .describe('Caller limit before an effective cap was applied.'),
    truncated: z
      .boolean()
      .optional()
      .describe('Further reference rows remain after the selected page.'),
    shown: z
      .number()
      .int()
      .optional()
      .describe('Actual whole reference rows selected for delivery.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe(
        'Mode cap, the most whole reference rows one call can return (20); the effective limit is applied.limit.',
      ),
  },
  enrichmentTrailer: {
    applied: { render: enrichmentField('applied') },
    notice: { render: enrichmentField('notice') },
    totalCount: { render: enrichmentField('totalCount') },
    requestedLimit: { render: enrichmentField('requestedLimit') },
    truncated: { render: enrichmentField('truncated') },
    shown: { render: enrichmentField('shown') },
    cap: { render: enrichmentField('cap') },
  },
  errors: [
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A static topic has live filters, parties lacks House, another topic has House, or registers has nameContains.',
      recovery:
        'Call ukparl_lookup_reference with topic=identifiers, then repeat this tool with the fields required by its selected mode.',
    },
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The official reference API returned HTTP 400 or 422 for the request parameters.',
      recovery: 'Repeat ukparl_lookup_reference with a valid topic and its supported filters.',
      thrownBy: 'service',
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'The official reference API requires authorization unexpectedly.',
      recovery:
        'Retry ukparl_lookup_reference later; these public reference routes require no credentials.',
      thrownBy: 'service',
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The official reference API denies access.',
      recovery: 'Retry ukparl_lookup_reference later when the public source permits access.',
      thrownBy: 'service',
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      when: 'The official reference API reports a conflicting request state.',
      recovery: 'Repeat ukparl_lookup_reference with the same topic after a short wait.',
      thrownBy: 'service',
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The official reference API returned HTTP 429 after bounded retry handling.',
      recovery: 'Wait before repeating ukparl_lookup_reference and reduce concurrent calls.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The Bills, Members, Committees or Interests reference origin request queue is full.',
      recovery:
        'Wait briefly, then repeat ukparl_lookup_reference with the same topic and filters.',
      thrownBy: 'service',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'The 45-second call deadline elapsed before the official reference API answered.',
      recovery:
        'Repeat ukparl_lookup_reference with the same topic after a short wait; topic=identifiers and topic=coverage answer without the live source.',
      thrownBy: 'service',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official reference API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_lookup_reference with the same topic after a short wait; topic=identifiers and topic=coverage answer without the live source.',
      thrownBy: 'service',
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'The official reference API rejects the request or redirects it.',
      recovery: 'Repeat ukparl_lookup_reference later with the same supported topic and filters.',
      thrownBy: 'service',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official reference API returned HTTP 404 for its reference route.',
      recovery:
        'Repeat ukparl_lookup_reference later with the same topic; report the missing official reference route if HTTP 404 persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The official reference API returned HTTP 408 or 425.',
      recovery:
        'Wait briefly, then repeat ukparl_lookup_reference with the same topic and filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The official reference API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_lookup_reference in a few minutes with the same topic; the source served a web page, not data.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The official reference API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_lookup_reference later with the same topic; report the source if its body stays unreadable.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Official reference data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_lookup_reference with the same topic and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
      thrownBy: 'service',
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The network connection to the official reference API failed.',
      recovery:
        'Repeat ukparl_lookup_reference after a short wait with the same topic and filters.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A content or collection cursor is malformed or bound to another selection.',
      recovery:
        'Repeat ukparl_lookup_reference with the same filters and no cursor or contentCursor to start a new page sequence.',
      thrownBy: 'service',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      when: 'The selected normalized payload changed during content continuation.',
      recovery:
        'Repeat ukparl_lookup_reference with its original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
      thrownBy: 'service',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the per-call cap.',
      recovery:
        'Repeat ukparl_lookup_reference with limit at or below the cap reported in the error, or omit limit.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const isStatic = input.topic === 'identifiers' || input.topic === 'coverage';
    const staticConflicts = (['house', 'nameContains', 'cursor'] as const).filter(
      (field) => input[field],
    );
    if (isStatic && staticConflicts.length)
      throw ctx.fail(
        'invalid_mode_arguments',
        `topic=${input.topic} does not accept ${staticConflicts.join(', ')}; remove these fields to read the static guide.`,
      );
    if (input.topic === 'parties' && !input.house)
      throw ctx.fail(
        'invalid_mode_arguments',
        'topic=parties requires house; set house=commons or house=lords.',
      );
    if (input.topic !== 'parties' && input.house)
      throw ctx.fail(
        'invalid_mode_arguments',
        `topic=${input.topic} does not accept house; remove house or use topic=parties for active parties by House.`,
      );
    if (input.topic === 'registers' && input.nameContains !== undefined)
      throw ctx.fail(
        'invalid_mode_arguments',
        'topic=registers does not accept nameContains; omit it to list editions by publication date.',
      );
    const { limit, requestedLimit } = resolveLimit(
      input.limit,
      ROW_CAP,
      'ukparl_lookup_reference',
      ctx,
    );
    const rawTokens = input.nameContains?.toLowerCase().split(/\s+/).sort();
    const foldedQuery =
      input.nameContains !== undefined ? foldLocalSearchText(input.nameContains) : undefined;
    const matchTokens = foldedQuery ? foldedQuery.split(' ').sort() : undefined;
    const nameContains = matchTokens ? matchTokens.join(' ') : rawTokens?.join(' ');
    const applied = {
      topic: input.topic,
      ...(input.house ? { house: input.house } : {}),
      ...(nameContains ? { nameContainsLocation: '/nameContains' as const } : {}),
      limit,
      source: isStatic ? 'static_official_source_guide' : 'official_reference_api',
    };
    let notice = `${LICENCE_NOTICE}${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${ROW_CAP} reference rows.` : ''}`;
    const enrichment = {
      applied,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
    };
    if (isStatic) {
      const payload =
        input.topic === 'identifiers'
          ? { topic: input.topic, identifiers }
          : { topic: input.topic, coverage };
      return deliverPayload(payload, {
        tool: 'ukparl_lookup_reference',
        selection: { topic: input.topic, limit },
        contentCursor: input.contentCursor,
        enrichmentFor: () => ({ ...enrichment, notice, totalCount: 1 }),
        applyEnrichment: (values) => ctx.enrich(values),
      });
    }
    // The collection binding omits limit so a cursor resumes at its offset under any limit.
    const filters = { topic: input.topic, house: input.house, nameContains };
    const cursor = readCollectionCursor(input.cursor, {
      source: 'official_reference_api',
      selector: input.topic,
      filters,
      nativePageSize: limit,
    });
    using call = getParliamentHttp().beginCall(ctx);
    let items: z.infer<typeof ReferenceSchema>[];
    // Every live topic reads at least one source page.
    let sources: [Source, ...Source[]];
    if (input.topic === 'bill_stages' || input.topic === 'bill_types') {
      const result = await getBillsService().references(input.topic, call);
      items = result.items;
      sources = result.sources;
    } else if (input.topic === 'parties') {
      if (!input.house)
        throw ctx.fail(
          'invalid_mode_arguments',
          'topic=parties requires house; set house=commons or house=lords.',
        );
      const result = await getMembers().parties(call, input.house);
      if (!result.items)
        throw ctx.fail(
          'upstream_contract_mismatch',
          'Active-party source omitted its complete items collection.',
        );
      items = result.items.map((item) => {
        if (!item.value)
          throw ctx.fail(
            'upstream_contract_mismatch',
            'Active-party source returned an unavailable party value.',
          );
        return {
          ...item.value,
          id: String(item.value.id),
          house: input.house,
          ...(item.links !== undefined ? { links: item.links } : {}),
        };
      });
      sources = [result.source];
      notice +=
        ' Active parties cover only the selected House; this is not an exhaustive historical party directory.';
    } else if (input.topic === 'publication_types') {
      const result = await getCommittees().publicationTypes(call);
      items = result.data.map((item) => ({
        id: String(item.id),
        ...(item.name !== undefined ? { name: item.name } : {}),
        ...(item.description !== undefined ? { description: item.description } : {}),
      }));
      sources = [result.source];
    } else if (input.topic === 'interest_categories') {
      const result = await getInterestsService().categories(call);
      items = result.items;
      sources = result.sources;
      notice +=
        ' Register of Interests categories cover House of Commons only (for House of Lords interests, call ukparl_get_member with section=interests and house=lords).';
    } else if (input.topic === 'registers') {
      const result = await getInterestsService().registers(call);
      items = result.items;
      sources = result.sources;
      notice += ' Commons register editions are ordered newest first.';
    } else {
      const result =
        input.topic === 'departments'
          ? await getMembers().departments(call)
          : await getMembers().answeringBodies(call);
      items = result.data.map((item) => ({
        ...item,
        id: String(item.id),
        ...('department' in item && item.department
          ? { departmentId: String(item.department.id) }
          : {}),
      }));
      sources = [result.source];
      if (input.topic === 'departments')
        notice +=
          ' Active departments cover current departments only; historical or merged department IDs also match bills.';
    }
    const filtered =
      input.nameContains !== undefined
        ? matchTokens
          ? items.filter((item) => {
              if (item.name == null) return false;
              const foldedName = foldLocalSearchText(item.name);
              return matchTokens.every((token) => foldedName.includes(token));
            })
          : []
        : items;
    if (filtered.length === 0)
      notice +=
        input.topic === 'registers'
          ? ' The official directory returned no Commons register editions.'
          : ' No matches. Repeat ukparl_lookup_reference with the same topic and no nameContains filter.';
    const records = filtered.slice(cursor.offset, cursor.offset + limit);
    const collection = collectionOf(records, (shown) => ({
      topic: input.topic,
      ...(nameContains ? { nameContains } : {}),
      items: shown,
      sources,
      page: pageFor(cursor, shown.length, filtered.length),
    }));
    const [source] = sources;
    return deliverPayload(collection.repage(records), {
      tool: 'ukparl_lookup_reference',
      selection: { ...filters, limit, cursor: input.cursor },
      contentCursor: input.contentCursor,
      collection,
      retained: (selected) => ({
        source,
        identity: { topic: selected.topic },
        page: selected.page,
      }),
      enrichmentFor: (selected) => ({
        ...enrichment,
        notice,
        totalCount: selected.page.total,
        ...(selected.page.hasMore
          ? { truncated: true, shown: selected.items.length, cap: ROW_CAP }
          : {}),
      }),
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
