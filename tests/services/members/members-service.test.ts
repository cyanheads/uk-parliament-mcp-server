/**
 * @fileoverview Members adapters tested through the real JSON transport.
 * @module tests/services/members/members-service.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeMembers, getMembers } from '@/services/members/members-service.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { installMembers, member, page } from './members-fixtures.js';

afterEach(() => {
  disposeMembers();
  disposeParliamentHttp();
});
describe('MembersService network adapters', () => {
  it('keeps historical, voting and active-party wrapper metadata compatible', async () => {
    const requests = installMembers((url) => ({
      ...page([
        url.pathname.includes('Voting')
          ? { id: 8, inAffirmativeLobby: true }
          : url.pathname.includes('GetActive')
            ? { id: 3, name: 'Synthetic party' }
            : member(),
      ]),
      resultType: url.pathname.includes('Voting') ? 0 : null,
    }));
    using call = getParliamentHttp().beginCall(createMockContext());
    expect(
      (await getMembers().search(call, { currentOnly: false, asOf: '2001-01-01' }, 0, 10)).data
        .items![0]!.value,
    ).toEqual({
      id: 77,
      nameDisplayAs: 'Synthetic Member',
      latestParty: null,
      latestHouseMembership: null,
    });
    expect(
      (await getMembers().voting(call, '77', 'commons', 1)).data.items![0]!.value,
    ).toMatchObject({ id: 8, inAffirmativeLobby: true });
    expect(await getMembers().parties(call, 'commons')).toMatchObject({
      total: 1,
      items: [{ value: { id: 3 } }],
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Members/SearchHistorical',
      '/api/Members/77/Voting',
      '/api/Parties/GetActive/1',
    ]);
  });
  it('omits unrestricted membership status, sets true explicitly, and uses the historical route', async () => {
    const requests = installMembers(() => page([member()]));
    using call = getParliamentHttp().beginCall(createMockContext());
    await getMembers().search(call, { currentOnly: false }, 0, 10);
    await getMembers().search(call, { currentOnly: true, house: 'lords', partyId: '999' }, 10, 20);
    const historic = await getMembers().search(
      call,
      { currentOnly: false, asOf: '2001-01-01', name: 'Synthetic' },
      4,
      3,
    );
    expect(requests[0]!.searchParams.has('IsCurrentMember')).toBe(false);
    expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({
      PartyId: '999',
      House: '2',
      IsCurrentMember: 'true',
      skip: '10',
      take: '20',
    });
    expect(requests[2]!.pathname).toBe('/api/Members/SearchHistorical');
    expect(Object.fromEntries(requests[2]!.searchParams)).toEqual({
      name: 'Synthetic',
      dateToSearchFor: '2001-01-01',
      skip: '4',
      take: '3',
    });
    expect(historic.data.items![0]!.value).toEqual(member());
    expect(historic.source).toMatchObject({
      api: 'members',
      url: requests[2]!.href,
      retrievedAt: expect.any(String),
      licenceUrl: expect.stringContaining('parliament'),
    });
  });
  it('reads complete reference lists despite misleading party totals and null departments', async () => {
    installMembers((url) =>
      url.pathname.includes('GetActive')
        ? page(
            [
              { id: 1, name: 'Synthetic A' },
              { id: 2, name: 'Synthetic B' },
            ],
            0,
          )
        : url.pathname.endsWith('AnsweringBodies')
          ? [
              { id: 9, name: 'Synthetic body', department: null },
              { id: 10, department: { id: 3, name: 'Synthetic department' } },
            ]
          : [
              { id: 3, name: 'Synthetic department' },
              { id: 4, url: null },
            ],
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    expect(await getMembers().parties(call, 'commons')).toMatchObject({
      total: 2,
      items: [{ value: { id: 1 } }, { value: { id: 2 } }],
    });
    expect((await getMembers().departments(call)).data).toEqual([
      { id: 3, name: 'Synthetic department' },
      { id: 4, url: null },
    ]);
    expect((await getMembers().answeringBodies(call)).data).toEqual([
      { id: 9, name: 'Synthetic body', department: null },
      { id: 10, department: { id: 3, name: 'Synthetic department' } },
    ]);
  });
  it('reuses answering bodies with isolated departments and original request provenance', async () => {
    const requests = installMembers(() => [
      { id: 9, department: { id: 10, name: 'Original department' } },
    ]);
    using firstCall = getParliamentHttp().beginCall(createMockContext());
    const first = await getMembers().answeringBodies(firstCall);
    const provenance = { ...first.source };
    first.data[0]!.department!.name = 'Mutated department';
    first.source.url = 'https://example.org';
    using secondCall = getParliamentHttp().beginCall(createMockContext());
    expect(await getMembers().answeringBodies(secondCall)).toEqual({
      data: [{ id: 9, department: { id: 10, name: 'Original department' } }],
      source: provenance,
    });
    expect(requests).toHaveLength(1);
  });
  it('treats profile 404 as absence but rejects a malformed successful profile', async () => {
    installMembers((url) =>
      url.pathname.endsWith('/77') ? new Response(null, { status: 404 }) : { value: { id: 'bad' } },
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    expect(await getMembers().profile(call, '77')).toBeUndefined();
    await expect(getMembers().profile(call, '78')).rejects.toThrow('contract');
  });

  it('derives string partyId and House-1-only constituencyId while preserving verbatim integers', async () => {
    const commons4602 = {
      id: 4602,
      nameListAs: 'Hobhouse, Wera',
      nameDisplayAs: 'Wera Hobhouse',
      nameFullTitle: 'Wera Hobhouse MP',
      nameAddressAs: 'Wera Hobhouse',
      latestParty: {
        id: 17,
        name: 'Liberal Democrat',
        abbreviation: 'LD',
        backgroundColour: 'fc7d0b',
        foregroundColour: 'FFFFFF',
        isLordsMainParty: true,
        isLordsSpiritualParty: false,
        governmentType: null,
        isIndependentParty: false,
      },
      gender: 'F',
      latestHouseMembership: {
        membershipFrom: 'Bath',
        membershipFromId: 3895,
        house: 1,
        membershipStartDate: '2017-06-08T00:00:00',
        membershipEndDate: null,
        membershipEndReason: null,
        membershipEndReasonNotes: null,
        membershipEndReasonId: null,
        membershipStatus: {
          statusIsActive: true,
          statusDescription: 'Current Member',
          statusNotes: null,
          statusId: 0,
          status: 0,
          statusStartDate: '2024-07-04T00:00:00',
        },
      },
      thumbnailUrl: 'https://members-api.parliament.uk/api/Members/4602/Thumbnail',
    };
    const lords214 = {
      id: 214,
      nameListAs: 'Foster of Bath, L.',
      nameDisplayAs: 'Lord Foster of Bath',
      nameFullTitle: 'The Rt Hon. the Lord Foster of Bath',
      nameAddressAs: null,
      latestParty: commons4602.latestParty,
      gender: 'M',
      latestHouseMembership: {
        membershipFrom: 'Life peer',
        membershipFromId: 4,
        house: 2,
        membershipStartDate: '2015-10-07T00:00:00',
        membershipEndDate: null,
        membershipEndReason: null,
        membershipEndReasonNotes: null,
        membershipEndReasonId: null,
        membershipStatus: {
          statusIsActive: true,
          statusDescription: 'Current Member',
          statusNotes: null,
          statusId: 0,
          status: 0,
          statusStartDate: '2015-10-07T00:00:00',
        },
      },
      thumbnailUrl: 'https://members-api.parliament.uk/api/Members/214/Thumbnail',
    };
    const historical1081 = {
      id: 1081,
      nameListAs: 'Churchill, Winston',
      nameDisplayAs: 'Winston Churchill',
      nameFullTitle: 'Winston Churchill',
      nameAddressAs: '',
      latestParty: null,
      gender: 'M',
      latestHouseMembership: {
        membershipFrom: null,
        membershipFromId: null,
        house: null,
        membershipStartDate: null,
        membershipEndDate: null,
        membershipEndReason: null,
        membershipEndReasonNotes: null,
        membershipEndReasonId: null,
        membershipStatus: null,
      },
      thumbnailUrl: 'https://members-api.parliament.uk/api/Members/1081/Thumbnail',
    };
    const commonsNullSeat = {
      id: 9999,
      nameDisplayAs: 'Sparse Commons MP',
      latestHouseMembership: { house: 1, membershipFromId: null },
    };
    installMembers((url) =>
      url.pathname === '/api/Members/4602'
        ? { value: commons4602, links: [] }
        : url.pathname === '/api/Members/214'
          ? { value: lords214, links: [] }
          : url.pathname === '/api/Members/SearchHistorical'
            ? page([historical1081])
            : page([commons4602, lords214, commonsNullSeat]),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    const mp = (await getMembers().profile(call, '4602'))!.data.value!;
    expect(mp).toMatchObject({
      id: 4602,
      partyId: '17',
      constituencyId: '3895',
      latestParty: { id: 17 },
      latestHouseMembership: { house: 1, membershipFromId: 3895 },
    });
    const peer = (await getMembers().profile(call, '214'))!.data.value!;
    expect(peer).toMatchObject({
      id: 214,
      partyId: '17',
      latestHouseMembership: { house: 2, membershipFromId: 4 },
    });
    expect(peer).not.toHaveProperty('constituencyId');
    const hist = (
      await getMembers().search(
        call,
        { currentOnly: false, asOf: '1950-01-01', name: 'Churchill' },
        0,
        10,
      )
    ).data.items![0]!.value!;
    expect(hist.id).toBe(1081);
    expect(hist.latestParty).toBeNull();
    expect(hist).not.toHaveProperty('partyId');
    expect(hist).not.toHaveProperty('constituencyId');
    const search = (await getMembers().search(call, { currentOnly: false }, 0, 10)).data.items!;
    expect(search[0]!.value).toMatchObject({ partyId: '17', constituencyId: '3895' });
    expect(search[1]!.value).toMatchObject({ partyId: '17' });
    expect(search[1]!.value).not.toHaveProperty('constituencyId');
    expect(search[2]!.value).not.toHaveProperty('partyId');
    expect(search[2]!.value).not.toHaveProperty('constituencyId');
  });
});
