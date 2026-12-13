/**
 * @fileoverview Selected member contracts through real services and synthetic HTTP.
 * @module tests/tools/ukparl-get-member.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlGetMember } from '@/mcp-server/tools/definitions/ukparl-get-member.tool.js';
import { BiographyCategorySchema } from '@/services/members/member-models.js';
import { disposeMembers } from '@/services/members/members-service.js';
import {
  advanceCollectionCursor,
  CollectionCursorSchema,
  decodeCursor,
  encodeCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import { disposeParliamentHttp } from '@/services/parliament-http/parliament-http-service.js';
import {
  installMembers,
  member,
  page,
  withFullMembersQueue,
} from '../services/members/members-fixtures.js';
import { renderedPayload, text } from './rendered-payload.js';

function installSection(value: unknown) {
  return installMembers((url) =>
    url.pathname === '/api/Members/77'
      ? { value: member(), links: [{ rel: 'self', href: '/77', method: 'GET' }] }
      : { value, links: [] },
  );
}
/**
 * Rebuild the value behind one content cursor through actual bounded replies to `input`, checking
 * that every reply fits 24,000 bytes and retains member identity and Members provenance.
 */
async function reconstruct(
  input: { memberId: string; [key: string]: unknown },
  contentCursor: string,
): Promise<unknown> {
  const reply = async (cursor: string) => {
    const result = await runToolContract(ukparlGetMember, { ...input, contentCursor: cursor });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(24000);
    const output = ukparlGetMember.output.parse(result.structuredContent);
    expect(text(result)).toContain(output.contentPage!.path);
    expect(output.identity).toEqual({ memberId: '77' });
    expect(output.provenance).toMatchObject({
      api: 'members',
      licenceUrl: expect.any(String),
      retrievedAt: expect.any(String),
    });
    return output.contentPage!;
  };
  const cp = await reply(contentCursor);
  if (cp.fragment !== undefined) {
    let fragments = cp.fragment;
    let nextCursor = cp.nextCursor;
    while (nextCursor) {
      const part = await reply(nextCursor);
      fragments += part.fragment!;
      nextCursor = part.nextCursor;
    }
    return JSON.parse(fragments);
  }
  const value: Record<string, unknown> | unknown[] = cp.kind === 'array' ? [] : Object.create(null);
  let entries = cp.entries!;
  let nextCursor = cp.nextCursor;
  while (true) {
    for (const entry of entries) {
      const key = entry.path
        .slice(entry.path.lastIndexOf('/') + 1)
        .replaceAll('~1', '/')
        .replaceAll('~0', '~');
      Reflect.set(value, key, await reconstruct(input, entry.contentCursor));
    }
    if (!nextCursor) break;
    const part = await reply(nextCursor);
    entries = part.entries!;
    nextCursor = part.nextCursor;
  }
  return value;
}
/** Synthetic recorded votes; the vote at `oversizedIndex` alone exceeds the per-record limit. */
function votes(count: number, oversizedIndex?: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: 100 + i,
    house: 1,
    title: `${i}: ${'文🏛️'.repeat(i === oversizedIndex ? 2500 : 200)}`,
    inAffirmativeLobby: i % 2 === 0,
    inNegativeLobby: false,
    actedAsTeller: null,
  }));
}
/** Serve native 20-row Voting pages by `page` only, with the fixture's misleading skip metadata. */
function installVoting(rows: ReturnType<typeof votes>) {
  return installMembers((url) =>
    url.pathname.endsWith('/Voting')
      ? page(
          rows.slice(
            (Number(url.searchParams.get('page')) - 1) * 20,
            Number(url.searchParams.get('page')) * 20,
          ),
          rows.length,
        )
      : { value: member() },
  );
}
const voting = { memberId: '77', section: 'voting', house: 'commons' } as const;
/** A handler-level source contradiction, carrying this tool's declared recovery on both surfaces. */
function expectContractMismatch(result: Awaited<ReturnType<typeof runToolContract>>) {
  const hint = ukparlGetMember.errors?.find(
    (entry) => entry.reason === 'upstream_contract_mismatch',
  )?.recovery;
  expect(hint).toContain('ukparl_get_member');
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    // -32000 ServiceUnavailable
    error: {
      code: -32000,
      data: { reason: 'upstream_contract_mismatch', retryable: false, recovery: { hint } },
    },
  });
  expect(text(result)).toContain(`Recovery: ${hint}`);
  expect(text(result)).toContain('(reason upstream_contract_mismatch · not retryable)');
}
afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
  disposeMembers();
  disposeParliamentHttp();
});
describe('ukparl_get_member', () => {
  it('renders queue saturation with exact-tool recovery on both surfaces', async () => {
    await withFullMembersQueue(async () => {
      const result = await runToolContract(ukparlGetMember, { memberId: '77' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'queue_full',
            recovery: { hint: expect.stringContaining('ukparl_get_member') },
          },
        },
      });
      expect(text(result)).toContain('queue_full');
      expect(text(result)).toContain(
        'Wait briefly, then repeat ukparl_get_member with the same selectors.',
      );
    });
  });
  it('renders an upstream 5xx and declares the call deadline with exact-tool recovery', async () => {
    installMembers(() => new Response('', { status: 501 }));
    const result = await runToolContract(ukparlGetMember, { memberId: '77' });
    const hint = ukparlGetMember.errors?.find(
      (entry) => entry.reason === 'http_server_error',
    )?.recovery;
    expect(hint).toContain('ukparl_get_member');
    expect(result.structuredContent).toMatchObject({
      // -32000 ServiceUnavailable
      error: { code: -32000, data: { reason: 'http_server_error', recovery: { hint } } },
    });
    expect(text(result)).toContain('http_server_error');
    expect(text(result)).toContain(hint);
    expect(ukparlGetMember.errors).toContainEqual(
      expect.objectContaining({
        reason: 'call_deadline_exceeded',
        code: -32004, // Timeout
        thrownBy: 'service',
        recovery: expect.stringContaining('ukparl_get_member'),
      }),
    );
  });
  it('preserves sparse profile and relationship links without fetching other sections', async () => {
    const requests = installSection(null);
    const result = await runToolContract(ukparlGetMember, { memberId: '077' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      found: true,
      memberId: '77',
      record: { kind: 'profile', value: member(), links: [{ href: '/77' }] },
    });
    expect(requests).toHaveLength(1);
    for (const term of ['latestHouseMembership', 'null', '/77', 'licenceUrl', 'retrievedAt'])
      expect(text(result)).toContain(term);
  });
  it('returns a successful miss and actionable search recovery for a missing parent', async () => {
    const requests = installMembers(() => new Response(null, { status: 404 }));
    const result = await runToolContract(ukparlGetMember, { memberId: '77', section: 'contact' });
    expect(result.structuredContent).toMatchObject({ found: false });
    expect(text(result)).toContain('ukparl_search_members');
    expect(requests).toHaveLength(1);
  });
  it('lists every biography category and distinguishes null, missing and empty histories', async () => {
    installSection({
      representations: [{ id: 1, name: 'Synthetic seat' }],
      electionsContested: [],
      houseMemberships: null,
    });
    const result = await runToolContract(ukparlGetMember, { memberId: '77', section: 'roles' });
    expect(result.structuredContent).toMatchObject({
      record: {
        kind: 'role_categories',
        categories: [
          { category: 'representations', available: true, count: 1 },
          { category: 'electionsContested', available: true, count: 0 },
          { category: 'houseMemberships', available: false, count: null },
          ...[
            'governmentPosts',
            'oppositionPosts',
            'otherPosts',
            'partyAffiliations',
            'committeeMemberships',
          ].map((category) => ({ category, available: false, count: null })),
        ],
      },
    });
    for (const category of BiographyCategorySchema.options)
      expect(text(result)).toContain(category);
  });
  it.each(BiographyCategorySchema.options)(
    'retrieves complete %s periods and local past-end pages',
    async (category) => {
      const period = {
        id: 91,
        name: 'Synthetic period',
        startDate: '2001-01-01',
        endDate: null,
        additionalInfo: 'Complete notes',
        additionalInfoLink: 'https://example.org/synthetic',
        constituencyStart: '2000-01-01',
        constituencyEnd: null,
      };
      installSection({ [category]: [period] });
      const result = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section: 'roles',
        category,
        limit: 1000,
      });
      expect(result.structuredContent).toMatchObject({
        items: [{ kind: 'role', value: period }],
        requestedLimit: 1000,
        cap: 50,
      });
      for (const value of [
        'Complete notes',
        'constituencyStart',
        'https://example.org/synthetic',
        'capped at 50',
      ])
        expect(text(result)).toContain(value);
      const cursor = advanceCollectionCursor(
        readCollectionCursor(undefined, {
          source: 'members',
          selector: 'roles',
          filters: { memberId: '77', category },
          nativePageSize: 50,
        }),
        99,
      );
      const end = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section: 'roles',
        category,
        limit: 1000,
        cursor,
      });
      expect(end.structuredContent).toMatchObject({
        items: [],
        totalCount: 1,
        page: { returned: 0, total: 1, hasMore: false },
      });
      expect(text(end)).toContain('no rows');
    },
  );
  it('preserves complete official contact caveats on both consumption surfaces', async () => {
    const contact = {
      type: 'Synthetic office',
      typeDescription: 'Official office only',
      notes: 'Synthetic fixture; do not use for personal requests.\nSecond caveat Ω',
      line1: 'Synthetic address',
      line5: null,
      phone: null,
      email: 'synthetic@example.invalid',
      website: 'https://example.invalid/contact',
      isPreferred: false,
    };
    installSection([contact]);
    const result = await runToolContract(ukparlGetMember, { memberId: '77', section: 'contact' });
    expect(result.structuredContent).toMatchObject({
      items: [{ kind: 'contact', value: contact }],
    });
    expect(text(result)).toContain(JSON.stringify(contact.notes));
    expect(text(result)).toContain('personal data is excluded');
    expect(text(result)).toContain(contact.email);
  });
  it.each(['contact', 'interests', 'roles'] as const)(
    'does not turn unavailable %s collections into empty facts',
    async (section) => {
      installSection(null);
      const result = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section,
        ...(section === 'interests' ? { house: 'commons' } : {}),
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).not.toHaveProperty('items');
      expect(text(result)).toContain('no');
    },
  );
  it('retains every nested interest with ordered parent/source paths and missing/null child states', async () => {
    installSection([
      {
        id: 1,
        name: 'Synthetic category',
        interests: [
          {
            id: 10,
            interest: 'root',
            childInterests: [
              { id: 11, interest: 'first', childInterests: null },
              { id: 12, interest: 'second', childInterests: [{ id: 13, interest: 'grandchild' }] },
            ],
          },
          { id: 14, interest: 'second root', childInterests: [] },
        ],
      },
      { id: 2, interests: null },
      { id: 3 },
    ]);
    const result = await runToolContract(ukparlGetMember, {
      memberId: '77',
      section: 'interests',
      house: 'lords',
    });
    expect(result.isError).not.toBe(true);
    const output = ukparlGetMember.output.parse(result.structuredContent);
    const item = output.items![0]!;
    if (item.kind !== 'interest_category') throw new Error('Wrong interest kind');
    expect(item.value.rootPaths).toEqual(['/interests/0', '/interests/1']);
    expect(
      item.value.interests!.map((node) => [node.id, node.path, node.parentPath, node.childPaths]),
    ).toEqual([
      [
        10,
        '/interests/0',
        undefined,
        ['/interests/0/childInterests/0', '/interests/0/childInterests/1'],
      ],
      [11, '/interests/0/childInterests/0', '/interests/0', null],
      [
        12,
        '/interests/0/childInterests/1',
        '/interests/0',
        ['/interests/0/childInterests/1/childInterests/0'],
      ],
      [
        13,
        '/interests/0/childInterests/1/childInterests/0',
        '/interests/0/childInterests/1',
        undefined,
      ],
      [14, '/interests/1', undefined, []],
    ]);
    expect(output.items![1]).toMatchObject({ value: { interests: null, rootPaths: null } });
    expect(output.items![2]).not.toHaveProperty('value.rootPaths');
    const nodes = new Map(item.value.interests!.map((node) => [node.path, node]));
    type RebuiltInterest = {
      id: number;
      interest?: string | null | undefined;
      childInterests?: RebuiltInterest[] | null;
    };
    const rebuild = (path: string): RebuiltInterest => {
      const node = nodes.get(path)!;
      return {
        id: node.id,
        interest: node.interest,
        ...(node.childPaths === undefined
          ? {}
          : { childInterests: node.childPaths === null ? null : node.childPaths.map(rebuild) }),
      };
    };
    expect(item.value.rootPaths!.map(rebuild)).toEqual([
      {
        id: 10,
        interest: 'root',
        childInterests: [
          { id: 11, interest: 'first', childInterests: null },
          { id: 12, interest: 'second', childInterests: [{ id: 13, interest: 'grandchild' }] },
        ],
      },
      { id: 14, interest: 'second root', childInterests: [] },
    ]);
    for (const value of [
      'grandchild',
      'second root',
      '/interests/0/childInterests/1/childInterests/0',
      'null',
    ])
      expect(text(result)).toContain(value);
  });
  it('rejects a committee join on a different MNIS member instead of accepting matching personId', async () => {
    installMembers((url) =>
      url.origin.includes('members-api')
        ? { value: member() }
        : [{ id: 1, personId: 77, memberInfo: { mnisId: 88 }, committees: [] }],
    );
    const result = await runToolContract(ukparlGetMember, {
      memberId: '77',
      section: 'committee_seats',
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('inconsistent MNIS');
    expectContractMismatch(result);
  });
  it.each([
    ['a null vote record', page([null], 1)],
    ['no votes before the reported collection end', page([], 5)],
  ])('fails voting with %s as a source contradiction', async (_name, votingPage) => {
    installMembers((url) => (url.pathname.endsWith('/Voting') ? votingPage : { value: member() }));
    expectContractMismatch(await runToolContract(ukparlGetMember, voting));
  });
  it.each(['contact', 'interests', 'voting'] as const)(
    'returns explicit empty %s pages and same-selection continuation facts',
    async (section) => {
      installMembers((url) =>
        url.pathname === '/api/Members/77'
          ? { value: member() }
          : section === 'voting'
            ? page([])
            : { value: [] },
      );
      const result = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section,
        ...(section === 'contact' ? {} : { house: 'commons' }),
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        items: [],
        totalCount: 0,
        page: { returned: 0, hasMore: false },
      });
      expect(text(result)).toContain('no rows');
    },
  );
  it('rejects malformed and selector-rebound member collection cursors', async () => {
    installSection([{ id: 1 }, { id: 2 }]);
    const first = await runToolContract(ukparlGetMember, {
      memberId: '77',
      section: 'roles',
      category: 'representations',
      cursor: 'malformed!',
    });
    expect(first.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(first)).toContain('no cursor or contentCursor');
    const cursor = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'members',
        selector: 'contact',
        filters: { memberId: '77' },
        nativePageSize: 20,
      }),
      1,
    );
    const rebound = await runToolContract(ukparlGetMember, {
      memberId: '78',
      section: 'contact',
      cursor,
    });
    expect(rebound.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(rebound)).toContain(
      'Repeat ukparl_get_member with the same memberId, section, category and house and no cursor or contentCursor to restart.',
    );
  });
  it('keeps committee person and MNIS namespaces, all nested occurrences and unknown collection states', async () => {
    const requests = installMembers((url) =>
      url.origin.includes('members-api')
        ? { value: member() }
        : [
            {
              id: 900,
              personId: 888,
              memberInfo: { mnisId: 77 },
              committees: [
                {
                  id: 5,
                  name: 'Root',
                  contact: { contactDisclaimer: 'Complete synthetic disclaimer' },
                  parentCommittee: {
                    id: 6,
                    subCommittees: [{ id: 7 }, { id: 8, parentCommittee: null }],
                  },
                  subCommittees: [{ id: 9 }, { id: 10, subCommittees: null }],
                  roles: [
                    {
                      role: {
                        id: 3,
                        name: 'Chair',
                        roleType: { id: 4, name: 'Elected' },
                        isChair: true,
                      },
                      exOfficio: false,
                    },
                  ],
                },
              ],
            },
            { id: 901, personId: 889, memberInfo: { mnisId: 77 }, committees: null },
            { id: 902, memberInfo: { mnisId: 77 } },
          ],
    );
    const result = await runToolContract(ukparlGetMember, {
      memberId: '77',
      section: 'committee_seats',
    });
    expect(result.isError).not.toBe(true);
    expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({
      Members: '77',
      MembershipStatus: 'All',
      ShowOnWebsiteOnly: 'true',
    });
    const output = ukparlGetMember.output.parse(result.structuredContent);
    const item = output.items![0]!;
    if (item.kind !== 'committee_seat') throw new Error('Wrong committee kind');
    expect(item.member).toMatchObject({ id: 900, personId: 888, memberInfo: { mnisId: 77 } });
    expect(new Map(item.relatedCommittees.map((node) => [node.path, node.id]))).toEqual(
      new Map([
        ['/parentCommittee/subCommittees/0', 7],
        ['/parentCommittee/subCommittees/1', 8],
        ['/parentCommittee', 6],
        ['/subCommittees/0', 9],
        ['/subCommittees/1', 10],
      ]),
    );
    expect(item.value.parentCommitteePath).toBe('/parentCommittee');
    expect(item.value.subCommitteePaths).toEqual(['/subCommittees/0', '/subCommittees/1']);
    expect(output.membershipContexts!.map((context) => context.committeesState)).toEqual([
      'present',
      'null',
      'missing',
    ]);
    expect(output.totalCount).toBeUndefined();
    for (const value of [
      '888',
      'mnisId',
      '77',
      'Complete synthetic disclaimer',
      'Elected',
      '/parentCommittee/subCommittees/1',
    ])
      expect(text(result)).toContain(value);
  });
  it.each(['profile', 'roles'] as const)(
    'keeps explicit limit accepted for singular %s responses',
    async (section) => {
      const requests = installSection({});
      const result = await runToolContract(ukparlGetMember, { memberId: '77', section, limit: 3 });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ found: true, section });
      expect(requests.length).toBe(section === 'profile' ? 1 : 2);
    },
  );
  it.each([
    [{ section: 'interests' }, 'section=interests requires house=commons or house=lords.'],
    [{ section: 'voting' }, 'section=voting requires house=commons or house=lords.'],
    [
      { section: 'profile', house: 'commons' },
      'house is unsupported for section=profile; omit house or select interests or voting.',
    ],
    [
      { section: 'contact', category: 'representations' },
      'category is unsupported for section=contact; omit category or select roles.',
    ],
    [
      { section: 'roles', cursor: 'bad' },
      'cursor is unsupported for section=roles without category; select a category or omit cursor.',
    ],
    [
      { section: 'profile', cursor: 'bad' },
      'cursor is unsupported for section=profile; omit cursor.',
    ],
  ] as const)('rejects incompatible selector %j before I/O', async (input, message) => {
    const requests = installSection([]);
    const result = await runToolContract(ukparlGetMember, { memberId: '77', ...input });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32602,
        message,
        data: {
          reason: 'invalid_mode_arguments',
          recovery: {
            hint: 'Repeat ukparl_get_member with house for interests or voting, category only for roles, and no collection cursor for profile or the role-category outline.',
          },
        },
      },
    });
    expect(text(result)).toContain('ukparl_get_member');
    expect(text(result)).toContain('house');
    expect(text(result)).toContain(message);
    expect(requests).toEqual([]);
  });
  it('reports each incompatible member selector in deterministic order', async () => {
    const requests = installSection([]);
    const result = await runToolContract(ukparlGetMember, {
      memberId: '77',
      section: 'profile',
      house: 'commons',
      category: 'representations',
      cursor: 'bad',
    });
    const message =
      'house is unsupported for section=profile; omit house or select interests or voting. category is unsupported for section=profile; omit category or select roles. cursor is unsupported for section=profile; omit cursor.';
    expect(result.structuredContent).toMatchObject({ error: { message } });
    expect(text(result)).toContain(message);
    expect(requests).toEqual([]);
  });
  it('reconstructs oversized UTF-8 profile text losslessly and rejects changed source or selectors', async () => {
    let title = 'Synthetic 文🏛️\n"quoted" '.repeat(2000);
    installMembers(() => ({ value: { ...member(), nameFullTitle: title } }));
    const first = await runToolContract(ukparlGetMember, { memberId: '77' });
    expect(first.isError).not.toBe(true);
    const initial = ukparlGetMember.output.parse(first.structuredContent);
    expect(initial.delivery).toBe('outline');
    const firstCursor = initial.contentPage!.entries![0]!.contentCursor;
    const rebuilt: Record<string, unknown> = Object.create(null);
    for (const entry of initial.contentPage!.entries!)
      Reflect.set(
        rebuilt,
        entry.path.slice(1),
        await reconstruct({ memberId: '77' }, entry.contentCursor),
      );
    expect(rebuilt).toMatchObject({
      record: { value: { nameFullTitle: title } },
      source: { api: 'members', url: 'https://members-api.parliament.uk/api/Members/77' },
    });
    const rebound = await runToolContract(ukparlGetMember, {
      memberId: '78',
      contentCursor: firstCursor,
    });
    expect(rebound.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(rebound)).toContain('no cursor or contentCursor');
    title = 'Changed synthetic title';
    const changed = await runToolContract(ukparlGetMember, {
      memberId: '77',
      contentCursor: firstCursor,
    });
    expect(changed.structuredContent).toMatchObject({
      error: { data: { reason: 'source_changed' } },
    });
    expect(text(changed)).toContain(
      'Repeat ukparl_get_member with original selectors and any collection cursor, but no contentCursor, then follow the new content cursors.',
    );
  });
  it('honors voting limit locally on native 20-row pages without skipping, duplicating, or prefetching', async () => {
    const lordsPage1 = [
      3748, 3747, 3746, 3655, 3650, 3649, 3648, 3607, 3601, 3562, 3561, 3560, 3549, 3548, 3520,
      3514, 3509, 3502, 3501, 3500,
    ].map((id, i) => ({
      house: 2,
      id,
      inAffirmativeLobby: true,
      inNegativeLobby: false,
      actedAsTeller: false,
      title: `Lords vote ${i + 1}`,
      date: '2026-01-01T00:00:00',
      divisionNumber: i + 1,
      numberInFavour: 200,
      numberAgainst: 150,
    }));
    const lordsPage2 = [
      3499, 3498, 3472, 3429, 3428, 3427, 3396, 3394, 3392, 3391, 3390, 3387, 3379, 3378, 3377,
      3376, 3349, 3348, 3331, 3330,
    ].map((id, i) => ({
      house: 2,
      id,
      inAffirmativeLobby: true,
      inNegativeLobby: false,
      actedAsTeller: false,
      title: `Lords vote ${21 + i}`,
      date: '2025-10-01T00:00:00',
      divisionNumber: i + 1,
      numberInFavour: 200,
      numberAgainst: 150,
    }));
    const requests = installMembers((url) =>
      url.pathname.endsWith('/Voting')
        ? page(url.searchParams.get('page') === '1' ? lordsPage1 : lordsPage2, 79)
        : { value: member(1467, 'Lord Synthetic') },
    );
    const lordsVoting = { memberId: '1467', section: 'voting', house: 'lords' } as const;
    // 20 one-row calls walk native page 1 before call 21 fetches page 2 (1 /Voting fetch per call).
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 21; step++) {
      const beforeVoting = requests.filter((url) => url.pathname.endsWith('/Voting')).length;
      const result = await runToolContract(ukparlGetMember, {
        ...lordsVoting,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      if (step === 0) {
        expect(text(result)).toContain('Neither lobby flag alone establishes abstention');
      }
      const output = ukparlGetMember.output.parse(result.structuredContent);
      const expectedNativePage = step < 20 ? 1 : 2;
      expect(output).toMatchObject({
        delivery: 'full',
        nativePage: expectedNativePage,
        nativePageSize: 20,
        page: { returned: 1, total: 79, hasMore: true },
      });
      expect(result.structuredContent).toMatchObject({
        applied: { limit: 1 },
        shown: 1,
        cap: 20,
      });
      expect(result.structuredContent).not.toHaveProperty('requestedLimit');
      expect(renderedPayload(text(result))).toEqual(
        JSON.parse(JSON.stringify(result.structuredContent)),
      );
      const votingReqs = requests.filter((url) => url.pathname.endsWith('/Voting'));
      expect(votingReqs.length).toBe(beforeVoting + 1);
      expect(votingReqs.at(-1)!.searchParams.get('page')).toBe(String(expectedNativePage));
      expect(votingReqs.at(-1)!.searchParams.get('house')).toBe('2');
      expect(votingReqs.at(-1)!.searchParams.has('skip')).toBe(false);
      const item = output.items![0]!;
      if (item.kind !== 'vote') throw new Error('Wrong vote kind');
      seen.push(item.divisionId);
      cursor = output.page!.nextCursor;
    }
    expect(seen).toEqual([...lordsPage1.map((v) => String(v.id)), '3499']);
  });

  it('supports omitted voting limit, clamping >20, changing limit across cursors, and crossing the 20-row boundary', async () => {
    const rows = votes(23);
    const requests = installVoting(rows);
    // Omitted limit returns 20 with no requestedLimit.
    const full = await runToolContract(ukparlGetMember, voting);
    const fullOut = ukparlGetMember.output.parse(full.structuredContent);
    expect(fullOut).toMatchObject({
      delivery: 'full',
      nativePage: 1,
      nativePageSize: 20,
      page: { returned: 20, total: 23, hasMore: true },
    });
    expect(full.structuredContent).toMatchObject({ applied: { limit: 20 }, shown: 20, cap: 20 });
    expect(full.structuredContent).not.toHaveProperty('requestedLimit');
    // Limit > 20 clamps to 20 with requestedLimit.
    const clamped = await runToolContract(ukparlGetMember, { ...voting, limit: 50 });
    expect(clamped.structuredContent).toMatchObject({
      applied: { limit: 20 },
      requestedLimit: 50,
      shown: 20,
      cap: 20,
      notice: expect.stringContaining('Requested limit 50 is capped at 20.'),
    });
    // Walk all 23 rows changing limit across cursors and crossing the 20-row native boundary:
    // 15 (page 1: 0..14) -> limit 10 at offset 15 delivers remaining 5 (page 1: 15..19, NO page 2 fetch)
    // -> limit 10 at offset 20 fetches page 2 and delivers remaining 3 (page 2: 20..22).
    const before = requests.filter((url) => url.pathname.endsWith('/Voting')).length;
    const ids: string[] = [];
    let cursor: string | undefined;
    for (const [limit, expectedPage, expectedReturned, expectedMore] of [
      [15, 1, 15, true],
      [10, 1, 5, true],
      [10, 2, 3, false],
    ] as const) {
      const result = await runToolContract(ukparlGetMember, {
        ...voting,
        limit,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      const out = ukparlGetMember.output.parse(result.structuredContent);
      expect(out).toMatchObject({
        delivery: 'full',
        nativePage: expectedPage,
        nativePageSize: 20,
        page: { returned: expectedReturned, total: 23, hasMore: expectedMore },
      });
      expect(result.structuredContent).toMatchObject({
        applied: { limit },
        shown: expectedReturned,
      });
      expect(result.structuredContent).not.toHaveProperty('requestedLimit');
      for (const vote of out.items!) {
        if (vote.kind !== 'vote') throw new Error('Wrong vote kind');
        ids.push(vote.divisionId);
      }
      cursor = out.page!.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(ids).toEqual(rows.map((v) => String(v.id)));
    const walkVotingReqs = requests.filter((url) => url.pathname.endsWith('/Voting')).slice(before);
    expect(walkVotingReqs.map((url) => url.searchParams.get('page'))).toEqual(['1', '1', '2']);
  });

  it('returns 1 Commons vote for member 163 under limit 1 and enforces UKPARL_CLAMP_LIMITS=false per section cap', async () => {
    const commons163Page = Array.from({ length: 20 }, (_, i) => ({
      house: 1,
      id: 2526 - i,
      inAffirmativeLobby: i % 2 === 1,
      inNegativeLobby: i % 2 === 0,
      actedAsTeller: false,
      title: `Commons vote ${i + 1}`,
      date: '2026-12-09T00:00:00',
      divisionNumber: 164 - i,
      numberInFavour: 95,
      numberAgainst: 289,
    }));
    const requests = installMembers((url) =>
      url.pathname.endsWith('/Voting')
        ? page(commons163Page, 1930)
        : { value: member(163, 'Commons Member') },
    );
    const one = await runToolContract(ukparlGetMember, {
      memberId: '163',
      section: 'voting',
      house: 'commons',
      limit: 1,
    });
    expect(one.isError).not.toBe(true);
    const out = ukparlGetMember.output.parse(one.structuredContent);
    expect(out).toMatchObject({
      nativePage: 1,
      nativePageSize: 20,
      page: { returned: 1, total: 1930, hasMore: true },
      items: [{ kind: 'vote', divisionId: '2526' }],
    });
    expect(one.structuredContent).toMatchObject({ applied: { limit: 1 }, shown: 1, cap: 20 });
    expect(one.structuredContent).not.toHaveProperty('requestedLimit');
    expect(requests.filter((url) => url.pathname.endsWith('/Voting'))).toHaveLength(1);

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const beforeReject = requests.length;
    const votingOver = await runToolContract(ukparlGetMember, {
      memberId: '163',
      section: 'voting',
      house: 'commons',
      limit: 21,
    });
    expect(votingOver.isError).toBe(true);
    expect(votingOver.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining('20') },
    });
    const historyOver = await runToolContract(ukparlGetMember, {
      memberId: '163',
      section: 'contact',
      limit: 51,
    });
    expect(historyOver.isError).toBe(true);
    expect(historyOver.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining('50') },
    });
    expect(requests).toHaveLength(beforeReject);
  });
  it('stops before an oversized vote, re-fetches the native remainder and keeps the page-size binding', async () => {
    const rows = votes(23, 7);
    const requests = installVoting(rows);
    const votingPage = () => requests.filter((url) => url.pathname.endsWith('/Voting')).at(-1);
    const ids: string[] = [];
    const collect = (items: ReturnType<typeof ukparlGetMember.output.parse>['items']) => {
      for (const vote of items!) {
        if (vote.kind !== 'vote') throw new Error('Wrong vote kind');
        ids.push(vote.divisionId);
      }
    };
    const first = await runToolContract(ukparlGetMember, { ...voting, limit: 20 });
    const head = ukparlGetMember.output.parse(first.structuredContent);
    expect(head).toMatchObject({
      delivery: 'full',
      nativePage: 1,
      page: { returned: 7, total: 23, hasMore: true },
    });
    collect(head.items);
    const remainder = head.page!.nextCursor!;
    expect(decodeCursor(remainder, CollectionCursorSchema)).toMatchObject({
      offset: 7,
      nativePage: 1,
      nativePageSize: 20,
      intraPageOffset: 7,
    });
    // A native-page cursor stays bound to its page size; it is rejected before any request.
    const before = requests.length;
    const rebound = await runToolContract(ukparlGetMember, {
      ...voting,
      cursor: encodeCursor({
        ...decodeCursor(remainder, CollectionCursorSchema),
        nativePageSize: 10,
      }),
    });
    expect(rebound.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(requests).toHaveLength(before);
    // The remainder re-fetches native page one; its oversized leading vote is served alone.
    const outlined = await runToolContract(ukparlGetMember, {
      ...voting,
      limit: 1,
      cursor: remainder,
    });
    expect(outlined.isError).not.toBe(true);
    expect(votingPage()!.searchParams.get('page')).toBe('1');
    const root = ukparlGetMember.output.parse(outlined.structuredContent);
    expect(root).toMatchObject({
      delivery: 'outline',
      identity: { memberId: '77' },
      collectionPage: { returned: 1, total: 23, hasMore: true },
    });
    expect(outlined.structuredContent).toMatchObject({ shown: 1, truncated: true, cap: 20 });
    const rebuilt: Record<string, unknown> = Object.create(null);
    for (const entry of root.contentPage!.entries!)
      Reflect.set(
        rebuilt,
        entry.path.slice(1),
        await reconstruct({ ...voting, limit: 1, cursor: remainder }, entry.contentCursor),
      );
    expect(rebuilt).toMatchObject({
      nativePage: 1,
      items: [{ kind: 'vote', divisionId: '107', value: { title: rows[7]!.title } }],
      page: root.collectionPage,
    });
    expect(rebuilt.items).toHaveLength(1);
    ids.push('107');
    const rest = await runToolContract(ukparlGetMember, {
      ...voting,
      cursor: root.collectionPage!.nextCursor,
    });
    expect(votingPage()!.searchParams.get('page')).toBe('1');
    const tail = ukparlGetMember.output.parse(rest.structuredContent);
    expect(tail).toMatchObject({
      delivery: 'full',
      nativePage: 1,
      page: { returned: 12, total: 23, hasMore: true },
    });
    collect(tail.items);
    const last = await runToolContract(ukparlGetMember, {
      ...voting,
      cursor: tail.page!.nextCursor,
    });
    expect(votingPage()!.searchParams.get('page')).toBe('2');
    const end = ukparlGetMember.output.parse(last.structuredContent);
    expect(end).toMatchObject({ nativePage: 2, page: { returned: 3, total: 23, hasMore: false } });
    collect(end.items);
    expect(ids).toEqual(rows.map((vote) => String(vote.id)));
  });
  it('reports the 50-row history ceiling as cap and resumes an offset cursor under a changed limit', async () => {
    const periods = [91, 92, 93].map((id) => ({ id, name: `Synthetic period ${id}` }));
    installSection({ representations: periods });
    const selection = { memberId: '77', section: 'roles', category: 'representations' } as const;
    const first = await runToolContract(ukparlGetMember, { ...selection, limit: 2 });
    expect(first.structuredContent).toMatchObject({
      items: periods.slice(0, 2).map((value) => ({ kind: 'role', value })),
      page: { returned: 2, total: 3, hasMore: true },
      applied: { limit: 2 },
      shown: 2,
      cap: 50,
    });
    expect(first.structuredContent).not.toHaveProperty('requestedLimit');
    const cursor = ukparlGetMember.output.parse(first.structuredContent).page!.nextCursor!;
    const rest = await runToolContract(ukparlGetMember, { ...selection, limit: 50, cursor });
    expect(rest.isError).not.toBe(true);
    expect(rest.structuredContent).toMatchObject({
      items: [{ kind: 'role', value: periods[2] }],
      page: { returned: 1, total: 3, hasMore: false },
      applied: { limit: 50 },
      cap: 50,
    });
  });

  it('emits string partyId and House-1-only constituencyId on profile records on both surfaces', async () => {
    const commons = {
      id: 4602,
      nameDisplayAs: 'Wera Hobhouse',
      latestParty: { id: 17, name: 'Liberal Democrat', abbreviation: 'LD' },
      latestHouseMembership: { house: 1, membershipFrom: 'Bath', membershipFromId: 3895 },
    };
    const lords = {
      id: 214,
      nameDisplayAs: 'Lord Foster of Bath',
      latestParty: { id: 17, name: 'Liberal Democrat', abbreviation: 'LD' },
      latestHouseMembership: { house: 2, membershipFrom: 'Life peer', membershipFromId: 4 },
    };
    installMembers((url) => ({
      value: url.pathname.endsWith('/4602') ? commons : lords,
      links: [],
    }));
    const mp = await runToolContract(ukparlGetMember, { memberId: '4602', section: 'profile' });
    expect(mp.isError).not.toBe(true);
    expect(mp.structuredContent).toMatchObject({
      record: {
        kind: 'profile',
        value: {
          id: 4602,
          partyId: '17',
          constituencyId: '3895',
          latestParty: { id: 17 },
          latestHouseMembership: { house: 1, membershipFromId: 3895 },
        },
      },
    });
    expect(renderedPayload(text(mp))).toEqual(JSON.parse(JSON.stringify(mp.structuredContent)));
    const peer = await runToolContract(ukparlGetMember, { memberId: '214', section: 'profile' });
    expect(peer.isError).not.toBe(true);
    const peerValue = (peer.structuredContent as { record: { value: Record<string, unknown> } })
      .record.value;
    expect(peerValue).toMatchObject({
      id: 214,
      partyId: '17',
      latestHouseMembership: { house: 2, membershipFromId: 4 },
    });
    expect(peerValue).not.toHaveProperty('constituencyId');
    expect(renderedPayload(text(peer))).toEqual(JSON.parse(JSON.stringify(peer.structuredContent)));
    expect(text(peer)).not.toContain('"constituencyId"');
  });

  it('emits constituencyId on roles representations and electionsContested only', async () => {
    const biography = {
      representations: [
        {
          constituencyStart: '2024-05-31T00:00:00',
          constituencyEnd: null,
          house: 1,
          name: 'Bath',
          id: 3895,
          startDate: '2024-07-04T00:00:00',
          endDate: null,
          additionalInfo: 'Elected 1 time',
          additionalInfoLink: null,
        },
        {
          constituencyStart: '2010-04-13T00:00:00',
          constituencyEnd: '2024-05-30T00:00:00',
          house: 1,
          name: 'Bath',
          id: 3308,
          startDate: '2017-06-08T00:00:00',
          endDate: '2024-05-30T00:00:00',
          additionalInfo: 'Elected 2 times',
          additionalInfoLink: null,
        },
      ],
      electionsContested: [
        {
          house: 1,
          name: 'North East Somerset',
          id: 3645,
          startDate: '2015-05-07T00:00:00',
          endDate: null,
          additionalInfo: null,
          additionalInfoLink: null,
        },
      ],
      houseMemberships: [{ house: 1, name: 'Commons', id: 1, startDate: '2017-06-08T00:00:00' }],
      oppositionPosts: [{ house: 1, name: 'Spokesperson', id: 1255 }],
      partyAffiliations: [{ house: 1, name: 'Liberal Democrat', id: 17 }],
      committeeMemberships: [{ house: 1, name: 'Panel of Chairs', id: 11 }],
    };
    installSection(biography);
    for (const [category, expectedIds] of [
      ['representations', ['3895', '3308']],
      ['electionsContested', ['3645']],
    ] as const) {
      const result = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section: 'roles',
        category,
      });
      expect(result.isError).not.toBe(true);
      const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
      expect(items.map((item) => item.constituencyId)).toEqual(expectedIds);
      expect(items.map((item) => (item.value as { id: number }).id)).toEqual(
        expectedIds.map(Number),
      );
      expect(renderedPayload(text(result))).toEqual(
        JSON.parse(JSON.stringify(result.structuredContent)),
      );
    }
    for (const category of [
      'houseMemberships',
      'oppositionPosts',
      'partyAffiliations',
      'committeeMemberships',
    ] as const) {
      const result = await runToolContract(ukparlGetMember, {
        memberId: '77',
        section: 'roles',
        category,
      });
      expect(result.isError).not.toBe(true);
      const items = (result.structuredContent as { items: Record<string, unknown>[] }).items;
      for (const item of items) expect(item).not.toHaveProperty('constituencyId');
      expect(text(result)).not.toContain('"constituencyId"');
    }
  });
});
