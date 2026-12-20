/**
 * @fileoverview House-scoped division search, complete metadata, and roster-derived collections.
 * @module services/divisions/divisions-service
 */
import { z } from '@cyanheads/mcp-ts-core';
import {
  advanceCollectionCursor,
  invalidCursor,
  pageFor,
  readCollectionCursor,
} from '../parliament-http/parliament-cursors.js';
import { collectionOf, type DeliveryCollection } from '../parliament-http/parliament-delivery.js';
import {
  getParliamentHttp,
  type ParliamentCall,
  type ParliamentHttpService,
  type ParliamentQuery,
  type SideReadOutcome,
} from '../parliament-http/parliament-http-service.js';
import {
  foldLocalSearchText,
  type House,
  type Page,
  type Source,
} from '../parliament-http/parliament-models.js';
import {
  CommonsDivisionSchema,
  CommonsMemberVoteSchema,
  type Division,
  LordsDivisionSchema,
  LordsMemberVoteSchema,
  type Voter,
} from './divisions-schemas.js';

/** Validated caller selection, before a shared transport call. */
export interface DivisionSelection {
  cursor?: string | undefined;
  divisionId?: string | undefined;
  endDate?: string | undefined;
  house: House;
  limit: number;
  lobby?: Voter['lobby'] | undefined;
  memberId?: string | undefined;
  mode: 'search' | 'detail' | 'voters' | 'party_totals';
  party?: string | undefined;
  query?: string | undefined;
  startDate?: string | undefined;
}
interface SelectedDivision {
  record: Division;
  unavailableLobbies: Voter['lobby'][];
  voters: Voter[];
}
/** A first search page's total from the House count route, or why it is absent. */
export type DivisionTotal =
  | { status: 'counted'; total: number }
  | { status: 'unavailable'; reason: 'busy' | 'failed' | 'late' | 'yielded' | 'disagreed' };
/** Full typed domain payload before shared delivery. */
export interface DivisionPayload {
  found?: boolean;
  guidance?: string;
  house: House;
  items?: Division[];
  mode: DivisionSelection['mode'];
  page?: Page;
  partyTotals?: {
    party?: string | null | undefined;
    lobby: Voter['lobby'];
    voterCount: number;
    tellerCount: number;
  }[];
  record?: Division;
  selection: Omit<DivisionSelection, 'cursor'>;
  source?: Source;
  voters?: Voter[];
}
/** One execute call's payload, the collection delivery pages, and a first search page's total. */
export interface DivisionResult {
  /** Search and voters pages only. */
  collection?: DeliveryCollection<DivisionPayload>;
  payload: DivisionPayload;
  /** Present when a first search page counted its total. */
  total?: DivisionTotal;
}
/**
 * Each House's list routes and its one count route, which takes every filter both list routes send:
 * a member search counts through `memberId` with the same teller flag.
 */
const SEARCH_ROUTES = {
  commons: {
    search: '/data/divisions.json/search',
    membervoting: '/data/divisions.json/membervoting',
    count: '/data/divisions.json/searchTotalResults',
  },
  lords: {
    search: '/data/Divisions/search',
    membervoting: '/data/Divisions/membervoting',
    count: '/data/Divisions/searchTotalResults',
  },
} as const;
const CountSchema = z.number().int().nonnegative();
const commonsTreatment =
  'Official Commons AyeCount and NoCount exclude tellers and are preserved as published. Teller identities and roster-derived non-teller counts are separate; no absent member is inferred to have abstained.';
const lordsTreatment =
  'Official Lords totals include teller votes. Authoritative counts use the teller-recorded counts when tellers are present and member counts otherwise. Teller-recorded counts are vote totals, not teller headcounts. Party totals separately count listed non-tellers and tellers.';
const tellersGlossaryUrl = 'https://www.parliament.uk/site-information/glossary/tellers/';

function commonsMember(
  member: NonNullable<z.infer<typeof CommonsDivisionSchema>['Ayes']>[number],
  lobby: Voter['lobby'],
  isTeller: boolean,
): Voter {
  return {
    memberId: String(member.MemberId),
    name: member.Name,
    party: member.Party,
    subParty: member.SubParty,
    partyColour: member.PartyColour,
    partyAbbreviation: member.PartyAbbreviation,
    memberFrom: member.MemberFrom,
    constituency: member.MemberFrom,
    listAs: member.ListAs,
    proxyName: member.ProxyName,
    lobby,
    isTeller,
  };
}
function lordsMember(
  member: NonNullable<z.infer<typeof LordsDivisionSchema>['contents']>[number],
  lobby: Voter['lobby'],
  isTeller: boolean,
): Voter {
  return {
    memberId: String(member.memberId),
    name: member.name,
    party: member.party,
    partyColour: member.partyColour,
    partyAbbreviation: member.partyAbbreviation,
    partyIsMainParty: member.partyIsMainParty,
    memberFrom: member.memberFrom,
    listAs: member.listAs,
    lobby,
    isTeller,
  };
}
function uniqueRows(rows: Voter[]): Voter[] {
  const members = new Map<string, Voter>();
  for (const row of rows) {
    const key = `${row.lobby}:${row.memberId}`;
    const previous = members.get(key);
    members.set(
      key,
      previous ? { ...previous, ...row, isTeller: previous.isTeller || row.isTeller } : row,
    );
  }
  return [...members.values()];
}
function normalizeCommons(
  raw: z.infer<typeof CommonsDivisionSchema>,
  complete: boolean,
): SelectedDivision {
  // A deferred division is decided by ballot paper and has no tellers, so its null teller lists are empty.
  const noTellers = raw.IsDeferred === true ? [] : undefined;
  const rosters = [
    ['aye', raw.Ayes, raw.AyeTellers ?? noTellers],
    ['no', raw.Noes, raw.NoTellers ?? noTellers],
    ['not_recorded', raw.NoVoteRecorded, undefined],
  ] as const;
  const voters = uniqueRows(
    rosters.flatMap(([lobby, members, tellers]) => [
      ...(members?.map((m) => commonsMember(m, lobby, false)) ?? []),
      ...(tellers?.map((m) => commonsMember(m, lobby, true)) ?? []),
    ]),
  );
  const record: Division = {
    divisionId: String(raw.DivisionId),
    date: raw.Date,
    publicationUpdated: raw.PublicationUpdated,
    number: raw.Number,
    isDeferred: raw.IsDeferred,
    evelType: raw.EVELType,
    evelCountry: raw.EVELCountry,
    title: raw.Title,
    ayeCount: raw.AyeCount,
    noCount: raw.NoCount,
    doubleMajorityAyeCount: raw.DoubleMajorityAyeCount,
    doubleMajorityNoCount: raw.DoubleMajorityNoCount,
    friendlyDescription: raw.FriendlyDescription,
    friendlyTitle: raw.FriendlyTitle,
    remoteVotingStart: raw.RemoteVotingStart,
    remoteVotingEnd: raw.RemoteVotingEnd,
    sourceUrl: `https://votes.parliament.uk/Votes/Commons/Division/${raw.DivisionId}`,
    detailLevel: complete ? 'complete' : 'summary',
    ...(complete
      ? {
          rosterAvailableVia: 'ukparl_search_divisions' as const,
          headlineCountTreatment: commonsTreatment,
          headlineCountExplanationUrl: tellersGlossaryUrl,
          rosterSelectors: rosters.map(([lobby, members, tellers]) => ({
            lobby,
            membersKnown: members != null,
            tellersKnown: lobby === 'not_recorded' || tellers != null,
            count:
              members == null
                ? members
                : lobby !== 'not_recorded' && tellers == null
                  ? undefined
                  : voters.filter((row) => row.lobby === lobby).length,
            selector: 'voters' as const,
          })),
          tellers: voters.filter((row) => row.isTeller),
        }
      : {}),
  };
  return {
    record,
    voters,
    unavailableLobbies: rosters
      .filter(
        ([lobby, members, tellers]) =>
          members == null || (tellers == null && lobby !== 'not_recorded'),
      )
      .map(([lobby]) => lobby),
  };
}
function normalizeLords(
  raw: z.infer<typeof LordsDivisionSchema>,
  complete: boolean,
): SelectedDivision {
  const rosters = [
    ['content', raw.contents, raw.contentTellers],
    ['not_content', raw.notContents, raw.notContentTellers],
  ] as const;
  const voters = uniqueRows(
    rosters.flatMap(([lobby, members, tellers]) => [
      ...(members?.map((m) => lordsMember(m, lobby, false)) ?? []),
      ...(tellers?.map((m) => lordsMember(m, lobby, true)) ?? []),
    ]),
  );
  return {
    voters,
    unavailableLobbies: rosters
      .filter(([, members, tellers]) => members == null || tellers == null)
      .map(([lobby]) => lobby),
    record: {
      divisionId: String(raw.divisionId),
      date: raw.date,
      number: raw.number,
      notes: raw.notes,
      title: raw.title,
      isWhipped: raw.isWhipped,
      isGovernmentContent: raw.isGovernmentContent,
      authoritativeContentCount: raw.authoritativeContentCount,
      authoritativeNotContentCount: raw.authoritativeNotContentCount,
      divisionHadTellers: raw.divisionHadTellers,
      tellerContentCount: raw.tellerContentCount,
      tellerNotContentCount: raw.tellerNotContentCount,
      memberContentCount: raw.memberContentCount,
      memberNotContentCount: raw.memberNotContentCount,
      sponsoringMemberId:
        raw.sponsoringMemberId == null ? raw.sponsoringMemberId : String(raw.sponsoringMemberId),
      isHouse: raw.isHouse,
      isInquorate: raw.isInquorate,
      amendmentMotionNotes: raw.amendmentMotionNotes,
      isGovernmentWin: raw.isGovernmentWin,
      remoteVotingStart: raw.remoteVotingStart,
      remoteVotingEnd: raw.remoteVotingEnd,
      divisionWasExclusivelyRemote: raw.divisionWasExclusivelyRemote,
      sourceUrl: `https://votes.parliament.uk/Votes/Lords/Division/${raw.divisionId}`,
      detailLevel: complete ? 'complete' : 'summary',
      ...(complete
        ? {
            rosterAvailableVia: 'ukparl_search_divisions' as const,
            headlineCountTreatment: lordsTreatment,
            headlineCountExplanationUrl: tellersGlossaryUrl,
            rosterSelectors: rosters.map(([lobby, members, tellers]) => ({
              lobby,
              membersKnown: members != null,
              tellersKnown: tellers != null,
              count:
                members == null
                  ? members
                  : tellers == null
                    ? undefined
                    : voters.filter((row) => row.lobby === lobby).length,
              selector: 'voters' as const,
            })),
            tellers: voters.filter((row) => row.isTeller),
          }
        : {}),
    },
  };
}
/** Commons search summaries; a member search reads that member's voting wrapper around each one. */
function commonsSearchRows(memberId: string | undefined) {
  return memberId
    ? z
        .array(CommonsMemberVoteSchema.refine((row) => String(row.MemberId) === memberId))
        .transform((rows) =>
          rows.map((row): Division => {
            const record = normalizeCommons(row.PublishedDivision, false).record;
            return row.MemberVotedAye && row.MemberVotedNo
              ? { ...record, memberLobbies: ['aye', 'no'] }
              : {
                  ...record,
                  memberVote: {
                    memberId: String(row.MemberId),
                    lobby: row.MemberVotedAye ? 'aye' : 'no',
                    wasTeller: row.MemberWasTeller,
                  },
                };
          }),
        )
    : z
        .array(CommonsDivisionSchema)
        .transform((rows) => rows.map((raw) => normalizeCommons(raw, false).record));
}
/** Lords search summaries; a member search reads that member's voting wrapper around each one. */
function lordsSearchRows(memberId: string | undefined) {
  return memberId
    ? z
        .array(LordsMemberVoteSchema.refine((row) => String(row.memberId) === memberId))
        .transform((rows) =>
          rows.map(
            (row): Division => ({
              ...normalizeLords(row.publishedDivision, false).record,
              memberVote: {
                memberId: String(row.memberId),
                lobby: row.memberWasContent ? 'content' : 'not_content',
                wasTeller: row.memberWasTeller,
              },
            }),
          ),
        )
    : z
        .array(LordsDivisionSchema)
        .transform((rows) => rows.map((raw) => normalizeLords(raw, false).record));
}
/**
 * A first page's count is reported only when it agrees with the rows the page read, one past the
 * limit: a full read means at least that many match, a short read means exactly that many.
 */
function divisionTotal(
  outcome: SideReadOutcome<number>,
  rowsRead: number,
  limit: number,
): DivisionTotal {
  switch (outcome.status) {
    case 'ok':
      return (rowsRead > limit ? outcome.data >= rowsRead : outcome.data === rowsRead)
        ? { status: 'counted', total: outcome.data }
        : { status: 'unavailable', reason: 'disagreed' };
    case 'skipped':
      return { status: 'unavailable', reason: 'busy' };
    case 'failed':
      return { status: 'unavailable', reason: 'failed' };
    case 'aborted':
      return { status: 'unavailable', reason: 'late' };
    case 'yielded':
      return { status: 'unavailable', reason: 'yielded' };
  }
}

/** Stateless source service; transport owns initialization, deadlines, retries and teardown. */
export class DivisionsService {
  private readonly http: ParliamentHttpService;
  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /**
   * Fetch one selected source only; a true 404 becomes a typed not-found payload. `countTotal` asks a
   * first search page (no collection cursor) for its total beside the page; other modes ignore it.
   */
  async execute(
    input: DivisionSelection,
    call: ParliamentCall,
    { countTotal = false }: { countTotal?: boolean } = {},
  ): Promise<DivisionResult> {
    const { cursor: _cursor, ...selection } = input;
    const { limit: _limit, ...filters } = selection;
    const api = input.house === 'commons' ? 'commons_votes' : 'lords_votes';
    const base: DivisionPayload = { mode: input.mode, house: input.house, selection };
    // Offset cursors leave limit out of the binding so a continuation resumes under any limit.
    const binding = { source: api, selector: input.mode, filters, nativePageSize: input.limit };
    const cursor = readCollectionCursor(input.cursor, binding);
    let source: Source;
    if (input.mode === 'search') {
      const commons = input.house === 'commons';
      const routes = SEARCH_ROUTES[input.house];
      const filterQuery: ParliamentQuery = commons
        ? {
            'queryParameters.searchTerm': input.query,
            'queryParameters.memberId': input.memberId,
            'queryParameters.includeWhenMemberWasTeller': input.memberId ? true : undefined,
            'queryParameters.startDate': input.startDate,
            'queryParameters.endDate': input.endDate,
          }
        : {
            SearchTerm: input.query,
            MemberId: input.memberId,
            IncludeWhenMemberWasTeller: input.memberId ? true : undefined,
            StartDate: input.startDate,
            EndDate: input.endDate,
          };
      const query: ParliamentQuery = {
        ...filterQuery,
        [commons ? 'queryParameters.skip' : 'skip']: cursor.offset,
        [commons ? 'queryParameters.take' : 'take']: input.limit + 1,
      };
      const page = this.http.get(
        call,
        api,
        input.memberId ? routes.membervoting : routes.search,
        commons ? commonsSearchRows(input.memberId) : lordsSearchRows(input.memberId),
        query,
        Object.keys(query),
      );
      // Asked for after the page request, so the page holds its origin slot before the count looks for one.
      await using count =
        countTotal && input.cursor === undefined
          ? this.http.sideRead(
              call,
              api,
              routes.count,
              CountSchema,
              filterQuery,
              Object.keys(filterQuery),
            )
          : undefined;
      const response = await page;
      const records = response.data;
      source = response.source;
      const counted = await count?.settle();
      // The fetch reads one row past the limit to learn whether more remain.
      const items = records.slice(0, input.limit);
      const collection = collectionOf(
        items,
        (shown): DivisionPayload => ({
          ...base,
          source,
          items: shown,
          page: {
            returned: shown.length,
            hasMore: records.length > shown.length,
            ...(records.length > shown.length
              ? { nextCursor: advanceCollectionCursor(cursor, shown.length) }
              : {}),
          },
        }),
      );
      return {
        payload: collection.repage(items),
        collection,
        ...(counted ? { total: divisionTotal(counted, records.length, input.limit) } : {}),
      };
    }
    // A 404 on the division route is a miss; every other failure keeps its reason.
    const detail: { selected: SelectedDivision; source: Source } | undefined =
      input.house === 'commons'
        ? await this.http
            .find(call, api, `/data/division/${input.divisionId}.json`, CommonsDivisionSchema)
            .then(
              (response) =>
                response && {
                  selected: normalizeCommons(response.data, true),
                  source: response.source,
                },
            )
        : await this.http
            .find(call, api, `/data/Divisions/${input.divisionId}`, LordsDivisionSchema)
            .then(
              (response) =>
                response && {
                  selected: normalizeLords(response.data, true),
                  source: response.source,
                },
            );
    if (!detail) {
      const payload: DivisionPayload = {
        ...base,
        found: false,
        guidance:
          'Search ukparl_search_divisions in the same House to resolve a published divisionId; Commons and Lords division IDs are separate namespaces.',
      };
      return { payload };
    }
    const { selected } = detail;
    source = detail.source;
    const full = { ...base, found: true, record: selected.record, source };
    if (input.mode === 'detail') return { payload: full };
    const unavailable = selected.unavailableLobbies.filter(
      (lobby) => !input.lobby || input.lobby === lobby,
    );
    if (unavailable.length) {
      const payload: DivisionPayload = {
        ...full,
        guidance: `The selected source omitted a complete roster or teller list for ${unavailable.join(', ')}. Counts remain unknown; repeat detail to inspect source metadata or select an available lobby in voters mode.`,
      };
      return { payload };
    }
    if (input.mode === 'party_totals') {
      const groups = new Map<string, NonNullable<DivisionPayload['partyTotals']>[number]>();
      for (const row of selected.voters) {
        const key = JSON.stringify([row.party, row.lobby]);
        let group = groups.get(key);
        if (!group) {
          group = { party: row.party, lobby: row.lobby, voterCount: 0, tellerCount: 0 };
          groups.set(key, group);
        }
        if (row.isTeller) group.tellerCount++;
        else group.voterCount++;
      }
      const payload: DivisionPayload = { ...full, partyTotals: [...groups.values()] };
      return { payload };
    }
    const foldedParty = input.party !== undefined ? foldLocalSearchText(input.party) : undefined;
    const voters = selected.voters.filter(
      (row) =>
        (foldedParty === undefined ||
          (foldedParty !== '' &&
            row.party != null &&
            foldLocalSearchText(row.party) === foldedParty)) &&
        (!input.lobby || row.lobby === input.lobby),
    );
    if (cursor.offset > voters.length) return invalidCursor();
    const records = voters.slice(cursor.offset, cursor.offset + input.limit);
    const collection = collectionOf(
      records,
      (shown): DivisionPayload => ({
        ...full,
        voters: shown,
        page: pageFor(cursor, shown.length, voters.length),
      }),
    );
    return { payload: collection.repage(records), collection };
  }
}
/** Create the stateless division service using the initialized shared transport. */
export function getDivisionsService(): DivisionsService {
  return new DivisionsService(getParliamentHttp());
}
