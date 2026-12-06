/**
 * @fileoverview Members API Location route wrappers and the public constituency, representation
 * and election-result records built from them.
 * @module services/constituencies/constituency-models
 */
import { z } from '@cyanheads/mcp-ts-core';
import {
  HouseMembershipSchema,
  MemberLinkSchema,
  MemberSchema,
  memberSearchSchema,
  memberValueSchema,
  PartySchema,
  RawMemberSchema,
  toMemberRecord,
} from '@/services/members/member-models.js';

const text = z.string().nullish();
const integer = z.number().int().nullish();
const flag = z.boolean().nullish();

/** UK nations outside England; Browse `/Country/{name}` returns constituencies directly. */
export const NON_ENGLISH_NATIONS = ['Northern Ireland', 'Scotland', 'Wales'] as const;
/** English regions; Browse `/Region/{name}` returns constituencies directly. */
export const ENGLISH_REGIONS = [
  'East Midlands',
  'East of England',
  'London',
  'North East',
  'North West',
  'South East',
  'South West',
  'West Midlands',
  'Yorkshire and The Humber',
] as const;
/** Canonical UK nations and English regions accepted by `ukparl_get_constituency` `area`. */
export const CONSTITUENCY_AREAS = ['England', ...NON_ENGLISH_NATIONS, ...ENGLISH_REGIONS] as const;
/** Canonical UK nation or English region name. */
export type ConstituencyArea = (typeof CONSTITUENCY_AREAS)[number];
const AREA_BY_KEY = new Map<string, ConstituencyArea>(
  CONSTITUENCY_AREAS.map((area) => [area.toLowerCase(), area]),
);
/** Case- and whitespace-insensitive nation/region selector; unknown values fail before I/O. */
export const ConstituencyAreaSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase();
  return AREA_BY_KEY.get(normalized) ?? value;
}, z.enum(CONSTITUENCY_AREAS));

const RawBrowseContextSchema = z.object({
  id: z.number().int(),
  name: text,
  type: integer,
  typeName: text,
});
/** `/Location/Browse/{Country|Region}/{name}` wrapper. */
export const BrowseLocationRawSchema = memberValueSchema(
  z.object({
    context: RawBrowseContextSchema.nullish(),
    parentContext: RawBrowseContextSchema.nullish(),
    childContexts: z.array(RawBrowseContextSchema).nullish(),
  }),
);

/** Source representation: a member wrapper and the House membership period for this seat. */
const RawRepresentationSchema = z.object({
  member: memberValueSchema(RawMemberSchema).nullish(),
  representation: HouseMembershipSchema.nullish(),
});
type RawRepresentation = z.infer<typeof RawRepresentationSchema>;
const RawConstituencySchema = z.object({
  id: z.number().int(),
  name: text,
  startDate: text,
  endDate: text,
  currentRepresentation: RawRepresentationSchema.nullish(),
});
type RawConstituency = z.infer<typeof RawConstituencySchema>;
const RawCandidateSchema = z.object({
  memberId: integer,
  name: text,
  party: PartySchema.nullish(),
  resultChange: text,
  rankOrder: integer,
  votes: integer,
  voteShare: z.number().nullish(),
});
type RawCandidate = z.infer<typeof RawCandidateSchema>;
const RawElectionResultSchema = z.object({
  result: text,
  isNotional: flag,
  electorate: integer,
  turnout: integer,
  majority: integer,
  winningParty: PartySchema.nullish(),
  electionTitle: text,
  electionDate: text,
  electionId: z.number().int(),
  isGeneralElection: flag,
  constituencyName: text,
  candidates: z.array(RawCandidateSchema).nullish(),
});
type RawElectionResult = z.infer<typeof RawElectionResultSchema>;

/** `/Constituency/Search` page; the source sends `resultType` as a string, not the spec's integer. */
export const ConstituencySearchRawSchema = memberSearchSchema(RawConstituencySchema).extend({
  resultType: text,
});
/** `/Constituency/{id}` wrapper. */
export const ConstituencyItemRawSchema = memberValueSchema(RawConstituencySchema);
/** `/Constituency/{id}/Representations` wrapper. */
export const RepresentationListRawSchema = memberValueSchema(z.array(RawRepresentationSchema));
/** `/Constituency/{id}/ElectionResults` wrapper. */
export const ElectionResultListRawSchema = memberValueSchema(z.array(RawElectionResultSchema));
/** `/Constituency/{id}/ElectionResult/{electionId|Latest}` wrapper. */
export const ElectionResultItemRawSchema = memberValueSchema(RawElectionResultSchema);

/**
 * Source match basis on a search page, echoed as sent: `Constituency` for a name match,
 * `FullPostcode` or `PartialPostcode` for the seats a postcode or postcode district falls in,
 * `Other` when the query is omitted, `None` when nothing matched.
 */
export const ConstituencyResultTypeSchema = z
  .string()
  .nullish()
  .describe(
    'Source match basis as sent: Constituency, FullPostcode, PartialPostcode, Other (no query) or None.',
  );

/** One membership period; `member.latestHouseMembership` is the member's latest seat, not this one. */
export const RepresentationRecordSchema = z
  .object({
    memberId: z.string().optional().describe('Members API memberId for ukparl_get_member.'),
    member: MemberSchema.nullish().describe(
      "Member profile; its latestHouseMembership is the member's latest seat, not this one.",
    ),
    links: z.array(MemberLinkSchema).nullish().describe('Published member relationship links.'),
    representation: HouseMembershipSchema.nullish().describe(
      "This seat's membership period; membershipFrom can be null.",
    ),
  })
  .describe('One membership period for the seat; a member can hold several.')
  .meta({ id: 'ConstituencyRepresentation' });
/** Public representation period. */
export type RepresentationRecord = z.infer<typeof RepresentationRecordSchema>;

/** One constituency, a search row or the detail record. */
export const ConstituencyRecordSchema = z
  .object({
    constituencyId: z.string().describe('Each boundary set has its own (Bath 3895 and 3308).'),
    name: text.describe('Constituency name.'),
    country: z.string().optional().describe('Nation (area search only).'),
    region: z
      .string()
      .nullable()
      .optional()
      .describe('English region (area search only); null outside England.'),
    startDate: text.describe('Source date the constituency came into being.'),
    endDate: text.describe('Source date it was abolished; null while current.'),
    currentRepresentation: RepresentationRecordSchema.nullish().describe(
      'Current membership period; null for an abolished seat.',
    ),
    links: z.array(MemberLinkSchema).nullish().describe('Published constituency links.'),
  })
  .describe('Published constituency and its current representation.')
  .meta({ id: 'Constituency' });
/** Public constituency record. */
export type ConstituencyRecord = z.infer<typeof ConstituencyRecordSchema>;

const CandidateRecordSchema = z
  .object({
    memberId: z
      .string()
      .nullish()
      .describe(
        'Null for every candidate, winners included; reach a winner through mode=representations.',
      ),
    name: text.describe('Candidate name as published, source spacing kept.'),
    party: PartySchema.nullish().describe('Candidate party.'),
    resultChange: text.describe(
      'Source vote-share change as free text ("7.2%", "-7.4"), or empty.',
    ),
    rankOrder: integer.describe('Finishing position; candidates keep source order, not rank.'),
    votes: integer.describe('Votes cast for the candidate.'),
    voteShare: z.number().nullish().describe('Share of valid votes as a fraction of 1.'),
  })
  .describe('One candidate result.');

/** One election in one seat; list rows omit `candidates`, which that route always sends empty. */
export const ElectionResultRecordSchema = z
  .object({
    electionId: z
      .string()
      .describe('Shared by every seat at one general election; each by-election has its own.'),
    electionTitle: text.describe('Source election title.'),
    electionDate: text.describe('Source polling date.'),
    isGeneralElection: flag.describe('False for a by-election.'),
    isNotional: flag.describe('Source notional-result flag.'),
    constituencyName: text.describe('Seat name as recorded on the result.'),
    result: text.describe('Source result text, such as "LD Hold".'),
    winningParty: PartySchema.nullish().describe('Winning party.'),
    electorate: integer.describe('Registered electors.'),
    turnout: integer.describe('Valid votes cast, the sum of candidate votes; not a percentage.'),
    majority: integer.describe("Winner's votes minus the runner-up's."),
    candidates: z
      .array(CandidateRecordSchema)
      .nullish()
      .describe('Every candidate in source order; omitted on election_results rows.'),
  })
  .describe('Published election result for one seat.')
  .meta({ id: 'ElectionResult' });
/** Public election result. */
export type ElectionResultRecord = z.infer<typeof ElectionResultRecordSchema>;

/** Member wrapper flattened onto the row; `memberId` is the decimal join key for `ukparl_get_member`. */
export function toRepresentationRecord({
  member,
  representation,
}: RawRepresentation): RepresentationRecord {
  // A null wrapper and a null value both read as a null member; an absent one stays absent.
  const rawProfile = member === null ? null : member?.value;
  const profile = rawProfile == null ? rawProfile : toMemberRecord(rawProfile);
  return {
    ...(profile && { memberId: String(profile.id) }),
    ...(profile !== undefined && { member: profile }),
    ...(member?.links !== undefined && { links: member.links }),
    ...(representation !== undefined && { representation }),
  };
}

/** `wrapperLinks` are the constituency wrapper's own published links. */
export function toConstituencyRecord(
  { id, currentRepresentation, ...rest }: RawConstituency,
  wrapperLinks: z.infer<typeof MemberLinkSchema>[] | null | undefined,
): ConstituencyRecord {
  return {
    constituencyId: String(id),
    ...rest,
    ...(currentRepresentation !== undefined && {
      currentRepresentation:
        currentRepresentation === null ? null : toRepresentationRecord(currentRepresentation),
    }),
    ...(wrapperLinks !== undefined && { links: wrapperLinks }),
  };
}

/** The source's null `memberId` stays null; an omitted one stays omitted. */
function toCandidateRecord({ memberId, ...candidate }: RawCandidate) {
  return {
    ...(memberId !== undefined && { memberId: memberId === null ? null : String(memberId) }),
    ...candidate,
  };
}

/** `candidates` stays null or absent exactly as the source sent it. */
export function toElectionResultRecord({
  electionId,
  candidates,
  ...rest
}: RawElectionResult): ElectionResultRecord {
  return {
    electionId: String(electionId),
    ...rest,
    ...(candidates !== undefined && {
      candidates: candidates === null ? null : candidates.map(toCandidateRecord),
    }),
  };
}
