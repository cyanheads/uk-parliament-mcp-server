/**
 * @fileoverview Synthetic House-specific wire records and the injected HTTP boundary.
 * @module tests/services/divisions/divisions-fixtures
 */
import { initParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';

/** Commons fields deliberately distinguish unknown values and teller identities. */
export function commonsDivision(id = 42) {
  return {
    DivisionId: id,
    Title: 'Synthetic "Éire"\n<em>division</em> ```',
    Number: 7,
    Date: '2024-03-01T12:00:00',
    PublicationUpdated: '2024-03-02T13:00:00',
    AyeCount: 101,
    NoCount: null,
    DoubleMajorityAyeCount: 0,
    IsDeferred: false,
    FriendlyDescription: 'Complete\nsource description',
    Ayes: [
      {
        MemberId: 1,
        Name: 'Élodie "A"\n文',
        Party: 'Synthetic Labour',
        MemberFrom: 'North 🏛️',
        ProxyName: 'Proxy \\ one',
      },
      { MemberId: 2, Name: 'Teller α', Party: 'Synthetic Labour' },
      { MemberId: 3, Name: null, Party: null, MemberFrom: null },
      { MemberId: 4 },
    ],
    AyeTellers: [
      { MemberId: 2, Name: 'Teller α', Party: 'Synthetic Labour' },
      { MemberId: 5, Name: 'Teller β', Party: 'Synthetic Labour' },
    ],
    Noes: [{ MemberId: 6, Name: 'Negative', Party: 'Synthetic Labour Co-operative' }],
    NoTellers: [],
    NoVoteRecorded: [{ MemberId: 7, Name: 'No recorded vote', Party: 'Synthetic Labour' }],
  };
}

/** Lords casing follows DivisionViewModel, with distinct official/member/teller totals. */
export function lordsDivision(id = 42) {
  return {
    divisionId: id,
    title: 'Synthetic Lords 文',
    number: 8,
    notes: 'Notes\n"verbatim"',
    authoritativeContentCount: 90,
    authoritativeNotContentCount: 91,
    tellerContentCount: 90,
    tellerNotContentCount: 91,
    memberContentCount: 88,
    memberNotContentCount: 89,
    divisionHadTellers: true,
    isGovernmentWin: false,
    sponsoringMemberId: 123,
    amendmentMotionNotes: '<p>Amendment &amp; text</p>',
    contents: [
      {
        memberId: 11,
        name: 'Lord 文',
        party: 'Crossbench',
        memberFrom: 'Peerage',
        partyIsMainParty: false,
      },
      { memberId: 12, name: 'Lady teller', party: 'Crossbench' },
      { memberId: 13, party: null },
    ],
    contentTellers: [{ memberId: 12, name: 'Lady teller', party: 'Crossbench' }],
    notContents: [
      { memberId: 14, name: null },
      { memberId: 15, party: 'Crossbench Independent' },
    ],
    notContentTellers: [{ memberId: 16, name: 'Other teller', party: 'Crossbench' }],
  };
}

/** `length` search rows from ID 100; with a member, each wraps its division in that member's vote. */
export function searchRows(
  house: 'commons' | 'lords',
  memberId: string | undefined,
  length: number,
) {
  return Array.from({ length }, (_, index) => {
    const id = 100 + index;
    if (!memberId) return house === 'commons' ? commonsDivision(id) : lordsDivision(id);
    return house === 'commons'
      ? {
          MemberId: Number(memberId),
          MemberVotedAye: true,
          MemberVotedNo: false,
          MemberWasTeller: index === 0,
          PublishedDivision: commonsDivision(id),
        }
      : {
          memberId: Number(memberId),
          memberWasContent: true,
          memberWasTeller: index === 0,
          publishedDivision: lordsDivision(id),
        };
  });
}

/** The House count route a first search page sends beside its rows. */
export function isCountRequest(url: URL): boolean {
  return url.pathname.endsWith('/searchTotalResults');
}

/** An answer that never arrives; it rejects only when its request is aborted. */
export function stalled(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/**
 * Replace only ParliamentExchange; services and tool delivery remain real. A route may answer with a
 * JSON value, a Response, or a promise of one (`stalled` for an upstream that never answers).
 */
export function installDivisions(
  route: (url: URL, signal: AbortSignal) => unknown | Response | Promise<unknown>,
) {
  const requests: URL[] = [];
  initParliamentHttp({
    exchange: async (url, _timeoutMs, _ctx, signal) => {
      requests.push(new URL(url));
      const value = await route(url, signal);
      return value instanceof Response ? value : Response.json(value);
    },
  });
  return requests;
}
