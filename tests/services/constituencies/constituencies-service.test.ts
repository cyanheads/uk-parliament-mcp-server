/**
 * @fileoverview Constituency adapters tested through the real transport over captured Location responses.
 * @module tests/services/constituencies/constituencies-service.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  disposeConstituencies,
  getConstituencies,
} from '@/services/constituencies/constituencies-service.js';
import {
  ConstituencyRecordSchema,
  ElectionResultRecordSchema,
  RepresentationRecordSchema,
} from '@/services/constituencies/constituency-models.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { capture, installConstituencies } from './constituencies-fixtures.js';

const BASE = '/api/Location/Constituency';
const mismatch = {
  code: JsonRpcErrorCode.ServiceUnavailable,
  data: { reason: 'upstream_contract_mismatch', retryable: false },
};
const beginCall = () => getParliamentHttp().beginCall(createMockContext());

afterEach(() => {
  disposeConstituencies();
  disposeParliamentHttp();
});

describe('ConstituenciesService search', () => {
  it('maps a name search to searchText, skip and take, keeping rows, total and the text resultType', async () => {
    const requests = installConstituencies();
    using call = beginCall();
    const page = await getConstituencies().search(call, 'Bath', 0, 10);
    expect(requests.map((url) => url.href)).toEqual([
      `https://members-api.parliament.uk${BASE}/Search?searchText=Bath&skip=0&take=10`,
    ]);
    expect(page).toMatchObject({ total: 2, resultType: 'Constituency' });
    expect(page.source).toMatchObject({ api: 'members', url: requests[0]!.href });
    expect(page.records.map((record) => record.constituencyId)).toEqual(['3895', '4457']);
    expect(page.records[0]).toEqual({
      constituencyId: '3895',
      name: 'Bath',
      startDate: '2024-05-31T00:00:00',
      endDate: null,
      currentRepresentation: expect.objectContaining({
        memberId: '4602',
        member: expect.objectContaining({ id: 4602, nameDisplayAs: 'Wera Hobhouse' }),
        links: expect.arrayContaining([{ rel: 'self', href: '/Members/4602', method: 'GET' }]),
        representation: expect.objectContaining({
          membershipFrom: 'Bath',
          membershipFromId: 3895,
          membershipStatus: null,
        }),
      }),
      links: [{ rel: 'self', href: '/Constituency/3895/Bath', method: 'GET' }],
    });
    for (const record of page.records)
      expect(record).toEqual(expect.schemaMatching(ConstituencyRecordSchema));
  });

  it('sends no searchText when the query is omitted, listing current seats', async () => {
    const requests = installConstituencies();
    using call = beginCall();
    const page = await getConstituencies().search(call, undefined, 640, 20);
    expect(requests[0]!.searchParams.has('searchText')).toBe(false);
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({ skip: '640', take: '20' });
    expect(page).toMatchObject({ total: 650, resultType: 'Other' });
    expect(page.records).toHaveLength(2);
  });

  it('returns an empty page when no current constituency matches', async () => {
    installConstituencies();
    using call = beginCall();
    expect(await getConstituencies().search(call, 'Wansdyke', 0, 10)).toMatchObject({
      records: [],
      total: 0,
      resultType: 'None',
    });
  });

  it('sends postcodes verbatim as searchText and keeps their postcode resultType', async () => {
    const cases = [
      ['BA1 1AA', 'FullPostcode', 1, ['3895']],
      ['BA1', 'PartialPostcode', 11, ['3895', '4032']],
    ] as const;
    for (const [query, resultType, total, ids] of cases) {
      const requests = installConstituencies();
      using call = beginCall();
      const page = await getConstituencies().search(call, query, 0, 10);
      expect(requests[0]!.searchParams.get('searchText')).toBe(query);
      expect(page).toMatchObject({ total, resultType });
      expect(page.records.map((record) => record.constituencyId)).toEqual(ids);
    }
  });

  it('rejects a search page with missing rows, a missing row value, or a row naming another seat', async () => {
    const route = `${BASE}/Search?searchText=Bath&skip=0&take=10` as const;
    const nullValue = capture(route);
    (nullValue.items[1] as { value: unknown }).value = null;
    const otherSeat = capture(route);
    otherSeat.items[0]!.value.currentRepresentation.representation.membershipFromId = 4457;
    for (const body of [{ ...capture(route), items: null }, nullValue, otherSeat]) {
      installConstituencies({ [route]: { status: 200, body } });
      using call = beginCall();
      await expect(getConstituencies().search(call, 'Bath', 0, 10)).rejects.toMatchObject(mismatch);
    }
  });
});

describe('ConstituenciesService detail', () => {
  it('keeps a null current representation and the source dates of an abolished seat', async () => {
    installConstituencies();
    using call = beginCall();
    const detail = await getConstituencies().detail(call, '3308');
    expect(detail?.record).toEqual({
      constituencyId: '3308',
      name: 'Bath',
      startDate: '2010-04-13T00:00:00',
      endDate: '2024-05-30T00:00:00',
      currentRepresentation: null,
      links: [{ rel: 'self', href: '/Constituency/3308/Bath', method: 'GET' }],
    });
    expect(detail?.source.url).toBe(`https://members-api.parliament.uk${BASE}/3308`);
  });

  it('resolves an unknown constituencyId as absence', async () => {
    installConstituencies();
    using call = beginCall();
    expect(await getConstituencies().detail(call, '1999999999')).toBeUndefined();
  });

  it('rejects a detail answer for another seat, a missing value, or another seat representation', async () => {
    const otherSeat = capture(`${BASE}/3895`);
    otherSeat.value.currentRepresentation.representation.membershipFromId = 4457;
    for (const body of [capture(`${BASE}/3308`), { value: null, links: [] }, otherSeat]) {
      installConstituencies({ [`${BASE}/3895`]: { status: 200, body } });
      using call = beginCall();
      await expect(getConstituencies().detail(call, '3895')).rejects.toMatchObject(mismatch);
    }
  });
});

describe('ConstituenciesService representations', () => {
  it('reads the seat and every period in source order, string memberIds beside each member', async () => {
    const requests = installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().representations(call, '3308');
    expect(requests.map((url) => url.pathname)).toEqual([
      `${BASE}/3308`,
      `${BASE}/3308/Representations`,
    ]);
    expect(read?.constituency.record).toMatchObject({ constituencyId: '3308', name: 'Bath' });
    expect(read?.source.url).toBe(`https://members-api.parliament.uk${BASE}/3308/Representations`);
    expect(read?.records.map((row) => row.memberId)).toEqual(['4602', '4445', '214']);
    expect(read?.records[2]).toMatchObject({
      memberId: '214',
      member: {
        id: 214,
        nameDisplayAs: 'Lord Foster of Bath',
        latestHouseMembership: { membershipFrom: 'Life peer', membershipFromId: 4, house: 2 },
      },
      representation: {
        membershipFrom: null,
        membershipFromId: 3308,
        membershipStartDate: '2010-05-06T00:00:00',
        membershipEndDate: '2015-03-30T00:00:00',
        membershipEndReasonId: 7,
      },
    });
    for (const row of read?.records ?? [])
      expect(row).toEqual(expect.schemaMatching(RepresentationRecordSchema));
  });

  it('keeps every period when one member holds the seat twice', async () => {
    installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().representations(call, '4270');
    expect(read?.records.map((row) => row.memberId)).toEqual(['5403', '4667', '4667']);
    expect(read?.records.map((row) => row.representation?.membershipStartDate)).toEqual([
      '2025-05-01T00:00:00',
      '2024-10-27T00:00:00',
      '2024-07-04T00:00:00',
    ]);
  });

  it('tells a known seat with no recorded periods from an unknown id the list route also answers', async () => {
    installConstituencies();
    using call = beginCall();
    expect(await getConstituencies().representations(call, '1')).toMatchObject({
      constituency: { record: { constituencyId: '1', name: 'Aberavon' } },
      records: [],
    });
    expect(await getConstituencies().representations(call, '1999999999')).toBeUndefined();
  });

  it('lets the detail read decide when the list request fails', async () => {
    const failing = { status: 400, body: 'Bad Request' };
    installConstituencies({
      [`${BASE}/1999999999/Representations`]: failing,
      [`${BASE}/3308/Representations`]: failing,
    });
    using call = beginCall();
    expect(await getConstituencies().representations(call, '1999999999')).toBeUndefined();
    await expect(getConstituencies().representations(call, '3308')).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'http_invalid_params' },
    });
  });

  it('rejects a period naming another seat and a missing list', async () => {
    const route = `${BASE}/3308/Representations` as const;
    const otherSeat = capture(route);
    otherSeat.value[1]!.representation.membershipFromId = 3895;
    for (const body of [otherSeat, { value: null, links: [] }]) {
      installConstituencies({ [route]: { status: 200, body } });
      using call = beginCall();
      await expect(getConstituencies().representations(call, '3308')).rejects.toMatchObject(
        mismatch,
      );
    }
  });
});

describe('ConstituenciesService election results', () => {
  it('lists every election in source order without the empty candidates the route sends', async () => {
    installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().electionResults(call, '3308');
    expect(read?.constituency.record.constituencyId).toBe('3308');
    expect(read?.records.map((row) => row.electionId)).toEqual(['397', '377', '369', '19']);
    for (const row of read?.records ?? []) {
      expect(row).not.toHaveProperty('candidates');
      expect(row).toEqual(expect.schemaMatching(ElectionResultRecordSchema));
    }
    expect(read?.records[0]).toEqual({
      electionId: '397',
      result: 'LD Hold',
      isNotional: false,
      electorate: 67805,
      turnout: 52138,
      majority: 12322,
      winningParty: expect.objectContaining({
        id: 17,
        name: 'Liberal Democrat',
        governmentType: null,
      }),
      electionTitle: '2019 General Election',
      electionDate: '2019-12-12T00:00:00',
      isGeneralElection: true,
      constituencyName: 'Bath',
    });
  });

  it('returns an empty list for a known seat and absence for an unknown id', async () => {
    installConstituencies();
    using call = beginCall();
    expect(await getConstituencies().electionResults(call, '159')).toMatchObject({
      constituency: { record: { constituencyId: '159' } },
      records: [],
    });
    expect(await getConstituencies().electionResults(call, '1999999999')).toBeUndefined();
  });

  it('keeps candidates a list row carries out of the rows, as the output contract says', async () => {
    const route = `${BASE}/3308/ElectionResults` as const;
    const withCandidates = capture(route);
    const [winner] = capture(`${BASE}/3308/ElectionResult/397`).value.candidates;
    (withCandidates.value[3]!.candidates as unknown[]).push(winner);
    installConstituencies({ [route]: { status: 200, body: withCandidates } });
    using call = beginCall();
    const read = await getConstituencies().electionResults(call, '3308');
    expect(read?.records.map((row) => row.electionId)).toEqual(['397', '377', '369', '19']);
    for (const row of read?.records ?? []) expect(row).not.toHaveProperty('candidates');
  });

  it('reads one election with every candidate in source order, null memberIds kept', async () => {
    const requests = installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().electionResult(call, '3308', '397');
    expect(requests.map((url) => url.pathname)).toEqual([
      `${BASE}/3308`,
      `${BASE}/3308/ElectionResult/397`,
    ]);
    const record = read?.result?.record;
    expect(record).toEqual(expect.schemaMatching(ElectionResultRecordSchema));
    expect(record?.electionId).toBe('397');
    expect(record?.candidates?.map((candidate) => candidate.rankOrder)).toEqual([1, 5, 3, 4, 2]);
    expect(record?.candidates?.map((candidate) => candidate.name)).toEqual([
      'Wera Hobhouse',
      'Bill  Blockhead',
      'Mike  Davies',
      'Jimi Ogunnusi',
      'Annabel  Tall ',
    ]);
    for (const candidate of record?.candidates ?? [])
      expect(candidate).toHaveProperty('memberId', null);
    expect(record?.candidates?.[0]).toMatchObject({
      votes: 28419,
      voteShare: 0.5450726917027887,
      resultChange: '7.2%',
    });
    expect(record?.candidates?.reduce((sum, candidate) => sum + (candidate.votes ?? 0), 0)).toBe(
      record?.turnout,
    );
    expect(read?.result?.source.url).toBe(
      `https://members-api.parliament.uk${BASE}/3308/ElectionResult/397`,
    );
  });

  it('reads the latest result when no electionId is given', async () => {
    const requests = installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().electionResult(call, '3308', undefined);
    expect(requests.map((url) => url.pathname)).toContain(`${BASE}/3308/ElectionResult/Latest`);
    expect(read?.result?.record.electionId).toBe('397');
  });

  it('returns a known seat without a record when the source has no such election', async () => {
    installConstituencies();
    using call = beginCall();
    const read = await getConstituencies().electionResult(call, '3895', '397');
    expect(read?.constituency.record.constituencyId).toBe('3895');
    expect(read).toHaveProperty('result', undefined);
    expect(await getConstituencies().electionResult(call, '1999999999', '397')).toBeUndefined();
  });

  it('rejects a result for another election', async () => {
    installConstituencies({
      [`${BASE}/3308/ElectionResult/377`]: {
        status: 200,
        body: capture(`${BASE}/3308/ElectionResult/397`),
      },
    });
    using call = beginCall();
    await expect(getConstituencies().electionResult(call, '3308', '377')).rejects.toMatchObject(
      mismatch,
    );
  });

  it('keeps omitted fields omitted and turns a published candidate memberId into a string', async () => {
    const route = `${BASE}/3308/ElectionResult/397` as const;
    const sparse = capture(route) as {
      value: Record<string, unknown> & { candidates: Record<string, unknown>[] };
    };
    delete sparse.value.majority;
    delete sparse.value.candidates[1]!.memberId;
    sparse.value.candidates[0]!.memberId = 4602;
    installConstituencies({ [route]: { status: 200, body: sparse } });
    using call = beginCall();
    const record = (await getConstituencies().electionResult(call, '3308', '397'))?.result?.record;
    expect(record).not.toHaveProperty('majority');
    expect(record?.candidates?.[0]).toHaveProperty('memberId', '4602');
    expect(record?.candidates?.[1]).not.toHaveProperty('memberId');
    expect(record?.candidates?.[2]).toHaveProperty('memberId', null);
    expect(record).toEqual(expect.schemaMatching(ElectionResultRecordSchema));
  });
});

describe('constituency record schemas', () => {
  it('emit the shared member, party and House membership shapes once through $defs', () => {
    const schema = z.toJSONSchema(
      z.object({
        record: ConstituencyRecordSchema,
        items: z.array(RepresentationRecordSchema),
        result: ElectionResultRecordSchema,
      }),
    );
    expect(Object.keys(schema.$defs ?? {}).sort()).toEqual([
      'Constituency',
      'ConstituencyRepresentation',
      'ElectionResult',
      'HouseMembership',
      'Member',
      'MemberLink',
      'Party',
    ]);
  });
});
