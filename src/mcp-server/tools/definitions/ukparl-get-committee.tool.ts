/**
 * @fileoverview Discover committees and retrieve memberships, business and published evidence metadata.
 * @module mcp-server/tools/definitions/ukparl-get-committee.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { CommitteeRecordSchema } from '@/services/committees/committee-models.js';
import {
  CommitteeBusinessSortSchema,
  CommitteeBusinessStatusSchema,
  CommitteeLinkSchema,
  CommitteePublicationSortSchema,
  CommitteeStatusSchema,
  getCommittees,
} from '@/services/committees/committees-service.js';
import {
  encodeCursor,
  invalidCursor,
  pageFor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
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
  optionalBoolean,
  optionalText,
  PageSchema,
  resolveLimit,
  SourceSchema,
  validateDateRange,
} from '@/services/parliament-http/parliament-models.js';

const MAX_LIMIT_CAP = 800;
const MAX_PUBLICATION_WINDOW_READS = 5;

const ModeSchema = z.enum([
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
]);
const CommitteeHouseSchema = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const house = value.trim().toLowerCase();
    return house === 'house of commons' ? 'commons' : house === 'house of lords' ? 'lords' : house;
  },
  z.enum(['commons', 'lords', 'joint']),
);
const SelectionShape = {
  status: optionalText(z.union([CommitteeStatusSchema, CommitteeBusinessStatusSchema])).describe(
    'Search: Current|Former|All. Inquiries: Open|Closed. Omitted uses source default.',
  ),
  acceptingEvidence: z
    .boolean()
    .optional()
    .describe(
      'Inquiries only: true selects businesses currently accepting evidence; false is the same as omitting it and is not echoed.',
    ),
  openedFrom: optionalText(DateShapeSchema).describe('Inquiries opened on/after this ISO date.'),
  openedTo: optionalText(DateShapeSchema).describe('Inquiries opened on/before this ISO date.'),
  sortOrder: optionalText(
    z.union([CommitteeBusinessSortSchema, CommitteePublicationSortSchema]),
  ).describe(
    'Inquiries: DateOpenedNewest|DateOpenedOldest|PublicationDateAscending|PublicationDateDescending. Publications: PublicationDateAscending|PublicationDateDescending|ResponseDateAscending|ResponseDateDescending. Omitted preserves source order.',
  ),
  publicationTypeIds: z
    .preprocess(
      (value) => (Array.isArray(value) && value.length === 0 ? undefined : value),
      z.array(IdSchema).optional(),
    )
    .describe(
      'Publications only: validated positive publication type IDs from ukparl_lookup_reference topic=publication_types.',
    ),
  publishedFrom: optionalText(DateShapeSchema).describe(
    'Publications starting on/after this ISO date.',
  ),
  publishedTo: optionalText(DateShapeSchema).describe(
    'Publications starting on/before this ISO date.',
  ),
};
const FiltersSchema = z.object({
  ...SelectionShape,
  query: z.string().optional().describe('Normalized source search terms.'),
  house: z
    .enum(['commons', 'lords', 'joint'])
    .optional()
    .describe('Selected search House; Joint remains distinct.'),
  committeeId: z.string().optional().describe('Selected committee namespace ID.'),
  businessId: z.string().optional().describe('Selected committee-business namespace ID.'),
  publicationId: z.string().optional().describe('Selected publication namespace ID.'),
  evidenceId: z.string().optional().describe('Selected evidence namespace ID.'),
  evidenceType: z.enum(['written', 'oral']).optional().describe('Selected evidence namespace.'),
  membership: z
    .enum(['all', 'current', 'former'])
    .optional()
    .describe('Membership-period selector, default all in members mode.'),
});
const AppliedSchema = z.object({
  mode: ModeSchema.describe('Selected committee operation.'),
  source: z.literal('committees').describe('Official Committees API namespace.'),
  filters: z.literal('/filters').describe('Complete normalized selection lives at /filters.'),
  showOnWebsiteOnly: z.literal(true).describe('Explicit website-visible scope on every request.'),
  membershipStatus: z
    .enum(['All', 'Current', 'Former'])
    .optional()
    .describe('Exact upstream MembershipStatus in members mode.'),
  limit: z
    .number()
    .int()
    .optional()
    .describe('Effective collection page size; absent on singular selections.'),
});
const OutputSchema = z.object({
  ...DeliveryShape,
  mode: ModeSchema.optional().describe('Selected committee operation.'),
  filters: FiltersSchema.optional().describe('Complete normalized caller selection.'),
  found: z.boolean().optional().describe('Singular lookup result; false requires guidance.'),
  record: CommitteeRecordSchema.optional().describe(
    'Complete selected source record with typed relationship pointers.',
  ),
  items: z
    .array(CommitteeRecordSchema.describe('Whole source record.'))
    .optional()
    .describe(
      'Selected whole collection items. Publication items omit their committee and written-evidence items their committees and business, which every row repeats; the detail modes return them.',
    ),
  page: PageSchema.optional().describe('Whole-record collection continuation.'),
  source: SourceSchema.optional().describe('Actual selected official request provenance.'),
  documentHtml: z
    .string()
    .optional()
    .describe(
      'evidence_document only: the published Html rendition, base64-decoded as UTF-8 and returned verbatim; absent when none is published.',
    ),
  documentSource: SourceSchema.optional().describe(
    'evidence_document only: provenance of the Html document request.',
  ),
  sourcePage: z
    .object({
      itemsPerPage: z.number().int().describe('Source-reported page size.'),
      links: z
        .array(CommitteeLinkSchema)
        .nullish()
        .describe('Complete source page relationship metadata.'),
      itemsState: z
        .enum(['null', 'present'])
        .describe('Whether source items was null or an actual array.'),
    })
    .optional()
    .describe('Source collection envelope metadata.'),
  guidance: z.string().optional().describe('Recovery for empty or missing selections.'),
});

/** Discover source IDs before following memberships, scrutiny business and publication metadata. */
export const ukparlGetCommittee = tool('ukparl_get_committee', {
  title: 'Get committees and evidence',
  description:
    'Find Westminster committees with mode=search, then use committeeId for detail or members. Inquiries and publications accept optional committeeId to scope results. Inquiries returns every committee business type, labelled by isInquiry; use businessId with mode=inquiry for complete business detail or to filter publications. Use publicationId with mode=publication for complete report/publication metadata and source links. Use mode=evidence with businessId and evidenceType=written|oral to list evidence; mode=evidence_detail requires evidenceId and evidenceType in the same namespace, and mode=evidence_document takes the same pair and adds the published Html rendition as documentHtml. Memberships retain all role periods; personId is distinct from Members API memberId. Publication files and other renditions are not downloaded, and no text is extracted. Follow cursors with unchanged filters; contentCursor retrieves oversized records losslessly. Typed entities retain sourcePath relationships to reconstruct nested source metadata.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    ...SelectionShape,
    acceptingEvidence: optionalBoolean().describe(
      'Inquiries only: true selects businesses currently accepting evidence; false is the same as omitting it and is not echoed.',
    ),
    mode: ModeSchema.default('search').describe(
      'Search, committee detail, members, business list/detail, publication list/detail, written/oral evidence list/detail, or evidence_document for evidence detail plus its Html rendition.',
    ),
    query: optionalText(z.string().trim().min(1)).describe(
      'Search terms for search, inquiries or publications; latter two require at least two characters.',
    ),
    house: optionalText(CommitteeHouseSchema).describe(
      'Commons, Lords or Joint, case-insensitive; exact House of Commons/Lords aliases also accepted. Search only.',
    ),
    committeeId: optionalText(IdSchema).describe(
      'Committee ID required for detail and members; optional for inquiries and publications to search across committees.',
    ),
    businessId: optionalText(IdSchema).describe(
      'Business ID required for inquiry and evidence; optional publication filter with or without committeeId.',
    ),
    publicationId: optionalText(IdSchema).describe(
      'Publication ID required for publication detail.',
    ),
    evidenceId: optionalText(IdSchema).describe(
      'Evidence ID for evidence_detail or evidence_document, scoped by evidenceType.',
    ),
    evidenceType: optionalText(z.enum(['written', 'oral'])).describe(
      'Required for evidence, evidence_detail and evidence_document; written and oral IDs are distinct.',
    ),
    membership: optionalText(z.enum(['all', 'current', 'former'])).describe(
      'Members mode only, default all; filters role-period membership status.',
    ),
    cursor: optionalText(z.string().min(1)).describe(
      'Opaque collection continuation; repeat unchanged filters. It resumes at its offset under any limit.',
    ),
    limit: limitInputSchema({ maxCap: MAX_LIMIT_CAP }).describe(
      'Records/page, default 10 (caps: search 400, members 800, inquiries 550, publications 250, written 400, oral 200). Omit on singular modes.',
    ),
    contentCursor: optionalText(z.string().min(1)).describe(
      'Opaque same-selection content continuation; reconstruct records before advancing collection cursor.',
    ),
  }),
  output: OutputSchema,
  enrichment: {
    applied: AppliedSchema.describe(
      'Effective operation, page size and explicit source visibility.',
    ),
    notice: z.string().describe('Licence, namespace, business and document-access notices.'),
    requestedLimit: z.number().int().optional().describe('Original page-size request when capped.'),
    total: z.number().int().optional().describe('Source total collection records.'),
    truncated: z.boolean().optional().describe('Further whole collection records remain.'),
    shown: z.number().int().optional().describe('Actually emitted whole collection records.'),
    cap: z
      .number()
      .int()
      .optional()
      .describe('Page-size ceiling for this mode; a larger limit is clamped to it.'),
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
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'An opened or published date is invalid or a range ends before it starts.',
      recovery:
        'Supply real YYYY-MM-DD dates with the starting date on or before the ending date, or omit a date bound.',
    },
    {
      reason: 'http_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'The official API returned HTTP 400 or 422 for this request.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_get_committee with valid arguments.',
      retryable: false,
    },
    {
      reason: 'http_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 401.',
      recovery:
        'Repeat ukparl_get_committee later; if HTTP 401 persists, report the unavailable public API access.',
      retryable: false,
    },
    {
      reason: 'http_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      when: 'The official public API returned HTTP 402 or 403.',
      recovery:
        'Repeat ukparl_get_committee later; if access remains forbidden, report the blocked public API request.',
      retryable: false,
    },
    {
      reason: 'http_conflict',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'The official API returned HTTP 409, 423 or 424.',
      recovery:
        'Restart ukparl_get_committee with the original selection and no cursor or contentCursor after the source conflict clears.',
      retryable: false,
    },
    {
      reason: 'http_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'The official API returned HTTP 429 after bounded retry handling.',
      recovery:
        'Wait for the returned retryAfter interval, then repeat ukparl_get_committee with the same selection.',
      retryable: true,
    },
    {
      reason: 'http_invalid_request',
      code: JsonRpcErrorCode.InvalidRequest,
      thrownBy: 'service',
      when: 'The official API returned an unexpected redirect or another unsupported HTTP client response.',
      recovery:
        'Check the selected identifiers and filters, then repeat ukparl_get_committee; report a persistent redirect or unsupported response.',
      retryable: false,
    },
    {
      reason: 'queue_full',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      when: 'Committees origin request queue is full.',
      recovery: 'Wait briefly, then repeat ukparl_get_committee with the same selection.',
    },
    {
      reason: 'invalid_mode_arguments',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Required mode identifier is missing or another branch argument conflicts.',
      recovery:
        'Repeat ukparl_get_committee using only the fields documented for the selected mode.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'Collection or content cursor does not match this selection.',
      recovery:
        'Repeat ukparl_get_committee with unchanged filters and no cursor or contentCursor to restart.',
    },
    {
      reason: 'source_changed',
      code: JsonRpcErrorCode.Conflict,
      thrownBy: 'service',
      when: 'Selected source metadata changed during content retrieval.',
      recovery:
        'Repeat ukparl_get_committee with original filters and any collection cursor, but no contentCursor, then follow the new content cursors.',
    },
    {
      reason: 'call_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The 45-second call deadline elapsed before the official API answered.',
      recovery:
        'Repeat ukparl_get_committee once after a short wait; if it times out again, lower limit, add committeeId to inquiries or publications, or shorten the opened or published date window.',
    },
    {
      reason: 'http_server_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTTP 5xx server error.',
      recovery:
        'Repeat ukparl_get_committee with a lower limit, a committeeId for inquiries or publications, or a shorter opened or published date window; retry later if it still fails.',
    },
    {
      reason: 'http_route_missing',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned HTTP 404 for a list, reference or section route.',
      recovery:
        'Repeat ukparl_get_committee later with the same selection; report the missing official API route if HTTP 404 persists.',
      retryable: false,
    },
    {
      reason: 'http_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      when: 'The official API returned HTTP 408 or 425.',
      recovery: 'Wait briefly, then repeat ukparl_get_committee with the same selection.',
      retryable: true,
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The official API returned an HTML page instead of JSON.',
      recovery:
        'Repeat ukparl_get_committee in a few minutes with the same selection; the source served a web page, not data.',
      retryable: true,
    },
    {
      reason: 'upstream_not_json',
      code: JsonRpcErrorCode.SerializationError,
      thrownBy: 'service',
      when: 'The official API returned a body that is not JSON.',
      recovery:
        'Repeat ukparl_get_committee later with the same selection; report the source if its body stays unreadable.',
    },
    {
      reason: 'upstream_contract_mismatch',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'Official API data failed its expected shape or contradicted its own totals.',
      recovery:
        'Repeat ukparl_get_committee with the same filters and no cursor or contentCursor; report the source change if the mismatch persists.',
      retryable: false,
    },
    {
      reason: 'network_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The network connection to the official API failed.',
      recovery: 'Repeat ukparl_get_committee after a short wait with the same selection.',
      retryable: true,
    },
    {
      reason: 'unknown_reference_id',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'A publicationTypeIds entry is not in the complete publication types directory.',
      recovery:
        'Call ukparl_lookup_reference with topic=publication_types and repeat ukparl_get_committee with returned IDs.',
    },
    {
      reason: 'limit_exceeds_cap',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'UKPARL_CLAMP_LIMITS=false and limit exceeds the active mode cap.',
      recovery:
        'Repeat ukparl_get_committee with limit at or below the cap reported in the error, or omit limit.',
    },
  ],
  async handler(input, ctx) {
    const { mode } = input;
    const paged =
      mode === 'search' ||
      mode === 'members' ||
      mode === 'inquiries' ||
      mode === 'publications' ||
      mode === 'evidence';
    const allowed: Record<z.infer<typeof ModeSchema>, readonly string[]> = {
      search: ['query', 'house', 'status'],
      detail: ['committeeId'],
      members: ['committeeId', 'membership'],
      inquiries: [
        'committeeId',
        'query',
        'status',
        'acceptingEvidence',
        'openedFrom',
        'openedTo',
        'sortOrder',
      ],
      inquiry: ['businessId'],
      publications: [
        'committeeId',
        'businessId',
        'query',
        'sortOrder',
        'publicationTypeIds',
        'publishedFrom',
        'publishedTo',
      ],
      publication: ['publicationId'],
      evidence: ['businessId', 'evidenceType'],
      evidence_detail: ['evidenceId', 'evidenceType'],
      evidence_document: ['evidenceId', 'evidenceType'],
    };
    const evidenceRecord = mode === 'evidence_detail' || mode === 'evidence_document';
    const filters = FiltersSchema.parse({
      status: input.status,
      acceptingEvidence: input.acceptingEvidence,
      openedFrom: input.openedFrom,
      openedTo: input.openedTo,
      sortOrder: input.sortOrder,
      publicationTypeIds: input.publicationTypeIds,
      publishedFrom: input.publishedFrom,
      publishedTo: input.publishedTo,
      query: input.query,
      house: input.house,
      committeeId: input.committeeId,
      businessId: input.businessId,
      publicationId: input.publicationId,
      evidenceId: input.evidenceId,
      evidenceType: input.evidenceType,
      membership: input.membership,
    });
    const requiredField =
      mode === 'inquiry' || mode === 'evidence'
        ? 'businessId'
        : mode === 'publication'
          ? 'publicationId'
          : evidenceRecord
            ? 'evidenceId'
            : 'committeeId';
    const requiredId = mode === 'search' ? undefined : input[requiredField];
    const discovery =
      requiredField === 'businessId'
        ? 'mode=inquiries'
        : requiredField === 'publicationId'
          ? 'mode=publications'
          : requiredField === 'evidenceId'
            ? 'mode=evidence with the same evidenceType'
            : 'mode=search';
    const missingIdMessage = `mode=${mode} requires ${requiredField}; supply ${requiredField} from ${discovery}.`;
    const conflicts: string[] = [];
    if (
      mode !== 'search' &&
      mode !== 'inquiries' &&
      mode !== 'publications' &&
      requiredId === undefined
    )
      conflicts.push(missingIdMessage);
    if ((mode === 'evidence' || evidenceRecord) && input.evidenceType === undefined)
      conflicts.push(
        `mode=${mode} requires evidenceType=written or evidenceType=oral; select the evidence namespace.`,
      );
    for (const [field, value] of Object.entries(filters)) {
      if (value === undefined || allowed[mode].includes(field)) continue;
      const compatible = Object.entries(allowed)
        .filter(([, fields]) => fields.includes(field))
        .map(([name]) => name);
      const modes =
        compatible.length === 1
          ? compatible[0]
          : `${compatible.slice(0, -1).join(', ')} or ${compatible.at(-1)}`;
      conflicts.push(
        `${field} is unsupported for mode=${mode}; omit ${field} or select mode=${modes}.`,
      );
    }
    if (
      mode === 'search' &&
      input.status !== undefined &&
      !CommitteeStatusSchema.safeParse(input.status).success
    )
      conflicts.push(
        `status=${JSON.stringify(input.status)} is incompatible with mode=search; use Current, Former or All.`,
      );
    if (
      mode === 'inquiries' &&
      input.status !== undefined &&
      !CommitteeBusinessStatusSchema.safeParse(input.status).success
    )
      conflicts.push(
        `status=${JSON.stringify(input.status)} is incompatible with mode=inquiries; use Open or Closed.`,
      );
    if (
      mode === 'inquiries' &&
      input.sortOrder !== undefined &&
      !CommitteeBusinessSortSchema.safeParse(input.sortOrder).success
    )
      conflicts.push(
        `sortOrder=${JSON.stringify(input.sortOrder)} is incompatible with mode=inquiries; use DateOpenedNewest, DateOpenedOldest, PublicationDateAscending or PublicationDateDescending.`,
      );
    if (
      mode === 'publications' &&
      input.sortOrder !== undefined &&
      !CommitteePublicationSortSchema.safeParse(input.sortOrder).success
    )
      conflicts.push(
        `sortOrder=${JSON.stringify(input.sortOrder)} is incompatible with mode=publications; use PublicationDateAscending, PublicationDateDescending, ResponseDateAscending or ResponseDateDescending.`,
      );
    if (!paged && input.cursor !== undefined)
      conflicts.push(`cursor is unsupported for singular mode=${mode}; omit cursor.`);
    if (!paged && input.limit !== undefined)
      conflicts.push(`limit is unsupported for singular mode=${mode}; omit limit.`);
    if (
      (mode === 'inquiries' || mode === 'publications') &&
      input.query !== undefined &&
      input.query.length < 2
    )
      conflicts.push(
        `query in mode=${mode} requires at least 2 characters; supply a longer query or omit query.`,
      );
    if (conflicts.length > 0) throw ctx.fail('invalid_mode_arguments', conflicts.join(' '));
    // The source ignores CurrentlyAcceptingEvidence=false, so false selects what omission does.
    if (filters.acceptingEvidence === false) delete filters.acceptingEvidence;
    validateDateRange(input.openedFrom, input.openedTo);
    validateDateRange(input.publishedFrom, input.publishedTo);
    if (mode === 'members') filters.membership = input.membership ?? 'all';
    const cap =
      mode === 'search'
        ? 400
        : mode === 'members'
          ? 800
          : mode === 'inquiries'
            ? 550
            : mode === 'publications'
              ? 250
              : input.evidenceType === 'written'
                ? 400
                : 200;
    const resolved = paged
      ? resolveLimit(input.limit ?? 10, cap, 'ukparl_get_committee', ctx)
      : undefined;
    const limit = resolved?.limit ?? 10;
    const requestedLimit = resolved?.requestedLimit;
    const selection = { mode, filters, ...(paged ? { limit, cursor: input.cursor } : {}) };
    const applied = AppliedSchema.parse({
      mode,
      source: 'committees',
      filters: '/filters',
      showOnWebsiteOnly: true,
      ...(paged ? { limit } : {}),
      ...(mode === 'members'
        ? {
            membershipStatus:
              filters.membership === 'current'
                ? 'Current'
                : filters.membership === 'former'
                  ? 'Former'
                  : 'All',
          }
        : {}),
    });
    const notice = `${LICENCE_NOTICE} Committee personId and membership recordId are source-specific; memberId comes only from memberInfo.mnisId. Inquiries includes every business type, including isInquiry=false. A null file URL is unavailable; apiRoute is a relative Committees API route returning base64 JSON, not a public page, and additionalContentUrl may provide the published report. Only mode=evidence_document downloads a file: the evidence Html rendition, verbatim, without text extraction.${requestedLimit !== undefined ? ` Requested limit ${requestedLimit} is capped at ${limit}.` : ''}`;
    const enrichment = {
      applied,
      notice,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
    };
    if (!paged) {
      using call = getParliamentHttp().beginCall(ctx);
      const service = getCommittees();
      if (!requiredId) throw ctx.fail('invalid_mode_arguments', missingIdMessage);
      const withDocument =
        mode === 'evidence_document' && input.evidenceType
          ? await service.evidenceDocument(call, input.evidenceType, requiredId)
          : undefined;
      const response =
        mode === 'evidence_document'
          ? withDocument
          : mode === 'detail'
            ? await service.detail(call, requiredId)
            : mode === 'inquiry'
              ? await service.inquiry(call, requiredId)
              : mode === 'evidence_detail' && input.evidenceType
                ? await service.evidenceDetail(call, input.evidenceType, requiredId)
                : await service.publication(call, requiredId);
      const document = withDocument?.document;
      const payload = {
        mode,
        filters,
        found: response !== undefined,
        ...(response
          ? {
              record: response.data,
              source: response.source,
              ...(document ? { documentHtml: document.html, documentSource: document.source } : {}),
            }
          : {
              guidance:
                'No website-visible source record matched. Repeat ukparl_get_committee in search, inquiries, publications or evidence mode to discover the correct namespace ID.',
            }),
      };
      const unpublished =
        mode === 'evidence_document' && response !== undefined && document === undefined;
      return deliverPayload(payload, {
        tool: 'ukparl_get_committee',
        selection,
        contentCursor: input.contentCursor,
        retained: (selected) => ({
          ...('source' in selected ? { source: selected.source } : {}),
          identity: { recordId: requiredId },
        }),
        enrichmentFor: () => ({
          ...enrichment,
          ...(unpublished
            ? { notice: `${notice} No Html rendition is published for this evidence.` }
            : {}),
        }),
        applyEnrichment: (values) => ctx.enrich(values),
      });
    }
    const cursor = readCollectionCursor(input.cursor, {
      source: 'committees',
      selector: mode,
      filters,
      nativePageSize: limit,
      allowWindowed: mode === 'publications',
    });
    if (
      mode === 'publications' &&
      ((cursor.windowTake !== undefined) !== (cursor.intraPageOffset !== undefined) ||
        (cursor.windowTake !== undefined &&
          (cursor.windowTake > cap || cursor.intraPageOffset === 0)))
    )
      invalidCursor();
    using call = getParliamentHttp().beginCall(ctx);
    const service = getCommittees();
    const committeeId = input.committeeId;
    if (mode === 'publications') {
      const publicationFilters = {
        ...filters,
        sortOrder:
          input.sortOrder === undefined
            ? undefined
            : CommitteePublicationSortSchema.parse(input.sortOrder),
      };
      let windowSkip = cursor.offset;
      let windowTake = cursor.windowTake ?? limit;
      let activeIntraOffset = cursor.intraPageOffset ?? 0;
      let activeLastRecordId = cursor.lastRecordId;
      let reads = 0;
      let shortWindow = false;
      let droppedLeadingDuplicate = false;
      let exhaustedWindowReads = false;
      let response: Awaited<ReturnType<typeof service.publications>>;
      let windowItems: z.infer<typeof CommitteeRecordSchema>[];
      let remainingItems: z.infer<typeof CommitteeRecordSchema>[];

      while (true) {
        response = await service.publications(
          call,
          committeeId,
          input.businessId,
          input.query,
          windowSkip,
          windowTake,
          publicationFilters,
        );
        reads++;
        const rawItems = response.data.items;
        const totalResults = response.data.totalResults;
        if (rawItems.length > windowTake || (rawItems.length === 0 && windowSkip < totalResults))
          throw ctx.fail(
            'upstream_contract_mismatch',
            'Committee collection does not agree with its requested size or source total.',
          );
        const expectedRaw = Math.max(0, Math.min(windowTake, totalResults - windowSkip));
        if (rawItems.length < expectedRaw) shortWindow = true;

        let dropCount = 0;
        if (activeLastRecordId !== undefined) {
          while (
            dropCount < rawItems.length &&
            rawItems[dropCount]?.recordId === activeLastRecordId
          )
            dropCount++;
        }
        if (dropCount > 0) droppedLeadingDuplicate = true;
        windowItems = dropCount > 0 ? rawItems.slice(dropCount) : rawItems;
        remainingItems =
          activeIntraOffset > 0
            ? windowItems.slice(activeIntraOffset, activeIntraOffset + limit)
            : windowItems;

        if (remainingItems.length > 0) break;

        const nextSkip = windowSkip + windowTake;
        if (nextSkip >= totalResults) break;

        windowSkip = nextSkip;
        activeIntraOffset = 0;
        windowTake = limit;
        if (windowItems.length > 0)
          activeLastRecordId = windowItems.at(-1)?.recordId ?? activeLastRecordId;
        if (reads >= MAX_PUBLICATION_WINDOW_READS) {
          exhaustedWindowReads = true;
          break;
        }
      }

      const finalResponse = response;
      const finalWindowSkip = windowSkip;
      const finalWindowTake = windowTake;
      const finalIntraOffset = activeIntraOffset;
      const finalEntryLastRecordId = activeLastRecordId;
      const finalWindowItems = windowItems;
      const totalResults = finalResponse.data.totalResults;

      const encodePublicationCursor = (state: {
        offset: number;
        lastRecordId?: string | undefined;
        windowTake?: number;
        intraPageOffset?: number;
      }) =>
        encodeCursor({
          v: 1,
          source: 'committees',
          selector: 'publications',
          filters: cursor.filters,
          offset: state.offset,
          nativePageSize: limit,
          ...(state.windowTake !== undefined ? { windowTake: state.windowTake } : {}),
          ...(state.intraPageOffset !== undefined
            ? { intraPageOffset: state.intraPageOffset }
            : {}),
          ...(state.lastRecordId !== undefined ? { lastRecordId: state.lastRecordId } : {}),
        });

      const buildPublicationPage = (shown: z.infer<typeof CommitteeRecordSchema>[]) => {
        if (exhaustedWindowReads) {
          return {
            returned: 0,
            total: totalResults,
            hasMore: true,
            nextCursor: encodePublicationCursor({
              offset: finalWindowSkip,
              lastRecordId: finalEntryLastRecordId,
            }),
          };
        }
        if (shown.length === 0) return { returned: 0, total: totalResults, hasMore: false };
        const consumed = finalIntraOffset + shown.length;
        if (consumed < finalWindowItems.length) {
          return {
            returned: shown.length,
            total: totalResults,
            hasMore: true,
            nextCursor: encodePublicationCursor({
              offset: finalWindowSkip,
              windowTake: finalWindowTake,
              intraPageOffset: consumed,
              lastRecordId: finalEntryLastRecordId,
            }),
          };
        }
        const nextOffset = finalWindowSkip + finalWindowTake;
        const hasMore = nextOffset < totalResults;
        return {
          returned: shown.length,
          total: totalResults,
          hasMore,
          ...(hasMore
            ? {
                nextCursor: encodePublicationCursor({
                  offset: nextOffset,
                  lastRecordId: shown.at(-1)?.recordId ?? finalEntryLastRecordId,
                }),
              }
            : {}),
        };
      };

      const rawTotalDisclosure =
        " page.total reflects the source's raw totalResults, which can count duplicate join rows.";
      const publicationNotice = exhaustedWindowReads
        ? ` Leading duplicate publication rows spanned ${MAX_PUBLICATION_WINDOW_READS} source windows; follow page.nextCursor to continue.${rawTotalDisclosure}`
        : droppedLeadingDuplicate && remainingItems.length === 0
          ? ` Remaining source rows repeated the last emitted publication; pagination is complete.${rawTotalDisclosure}`
          : shortWindow || droppedLeadingDuplicate
            ? rawTotalDisclosure
            : '';

      const collection = collectionOf(remainingItems, (shown) => ({
        mode,
        filters,
        source: finalResponse.source,
        sourcePage: {
          itemsPerPage: finalResponse.data.itemsPerPage,
          links: finalResponse.data.links,
          itemsState: finalResponse.data.itemsState,
        },
        items: shown,
        page: buildPublicationPage(shown),
        ...(remainingItems.length === 0 && !droppedLeadingDuplicate && !exhaustedWindowReads
          ? {
              guidance:
                'No website-visible records matched; broaden the text, change the membership selector, or discover another committee ID with mode=search.',
            }
          : {}),
      }));
      return deliverPayload(collection.repage(remainingItems), {
        tool: 'ukparl_get_committee',
        selection,
        contentCursor: input.contentCursor,
        collection,
        retained: (selected) => ({ source: selected.source, page: selected.page }),
        enrichmentFor: (selected) => ({
          ...enrichment,
          total: selected.page.total,
          truncated: selected.page.hasMore,
          shown: selected.page.returned,
          cap,
          notice: `${notice}${publicationNotice}${selected.page.returned === 0 && !droppedLeadingDuplicate && !exhaustedWindowReads ? ' No records matched; broaden the selection.' : ''}`,
        }),
        applyEnrichment: (values) => ctx.enrich(values),
      });
    }
    const response =
      mode === 'search'
        ? await service.search(
            call,
            {
              ...filters,
              status:
                input.status === undefined ? undefined : CommitteeStatusSchema.parse(input.status),
            },
            cursor.offset,
            limit,
          )
        : mode === 'members' && committeeId
          ? await service.members(
              call,
              committeeId,
              filters.membership ?? 'all',
              cursor.offset,
              limit,
            )
          : mode === 'evidence' && input.evidenceType && input.businessId
            ? await service.evidence(
                call,
                input.evidenceType,
                input.businessId,
                cursor.offset,
                limit,
              )
            : mode === 'inquiries'
              ? await service.inquiries(call, committeeId, input.query, cursor.offset, limit, {
                  ...filters,
                  status:
                    input.status === undefined
                      ? undefined
                      : CommitteeBusinessStatusSchema.parse(input.status),
                  sortOrder:
                    input.sortOrder === undefined
                      ? undefined
                      : CommitteeBusinessSortSchema.parse(input.sortOrder),
                })
              : invalidCursor();
    const items = response.data.items;
    if (items.length > limit || (items.length === 0 && cursor.offset < response.data.totalResults))
      throw ctx.fail(
        'upstream_contract_mismatch',
        'Committee collection does not agree with its requested size or source total.',
      );
    const collection = collectionOf(items, (shown) => ({
      mode,
      filters,
      source: response.source,
      sourcePage: {
        itemsPerPage: response.data.itemsPerPage,
        links: response.data.links,
        itemsState: response.data.itemsState,
      },
      items: shown,
      page: pageFor(cursor, shown.length, response.data.totalResults),
      ...(items.length === 0
        ? {
            guidance:
              'No website-visible records matched; broaden the text, change the membership selector, or discover another committee ID with mode=search.',
          }
        : {}),
    }));
    return deliverPayload(collection.repage(items), {
      tool: 'ukparl_get_committee',
      selection,
      contentCursor: input.contentCursor,
      collection,
      retained: (selected) => ({ source: selected.source, page: selected.page }),
      enrichmentFor: (selected) => ({
        ...enrichment,
        total: selected.page.total,
        truncated: selected.page.hasMore,
        shown: selected.page.returned,
        cap,
        notice: `${notice}${selected.page.returned === 0 ? ' No records matched; broaden the selection.' : ''}`,
      }),
      applyEnrichment: (values) => ctx.enrich(values),
    });
  },
  format: (result) => formatData(result),
});
