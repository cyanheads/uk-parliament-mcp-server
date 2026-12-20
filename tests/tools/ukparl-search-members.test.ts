/**
 * @fileoverview Member discovery contracts across both MCP consumption paths.
 * @module tests/tools/ukparl-search-members.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { ukparlSearchMembers } from '@/mcp-server/tools/definitions/ukparl-search-members.tool.js';
import { disposeMembers } from '@/services/members/members-service.js';
import {
  advanceCollectionCursor,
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

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
  disposeMembers();
  disposeParliamentHttp();
});
describe('ukparl_search_members', () => {
  it('accepts modern string resultType metadata and preserves member discovery on both surfaces', async () => {
    const requests = installMembers(() => ({
      ...page([member()]),
      resultType: 'MemberName, House',
    }));
    const result = await runToolContract(ukparlSearchMembers, {
      name: 'Synthetic',
      house: 'commons',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      mode: 'search',
      items: [{ memberId: '77', nameDisplayAs: 'Synthetic Member' }],
      source: { url: requests[0]!.href },
      page: { returned: 1, total: 1, hasMore: false },
    });
    // Provenance is carried once by the payload, never repeated on each summary hit.
    expect(Reflect.get(result.structuredContent!, 'items')[0]).not.toHaveProperty('source');
    const rendered = renderedPayload(text(result));
    expect(rendered).toMatchObject({ source: { url: requests[0]!.href } });
    expect((rendered.items as object[])[0]).not.toHaveProperty('source');
    for (const value of ['Synthetic Member', '77', requests[0]!.href, 'retrievedAt', 'licenceUrl'])
      expect(text(result)).toContain(value);
  });

  it('still rejects malformed member records in a modern string resultType wrapper', async () => {
    installMembers(() => ({
      ...page([{ id: 'invalid', nameDisplayAs: 'Malformed' }]),
      resultType: 'MemberName, House',
    }));
    const result = await runToolContract(ukparlSearchMembers, {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      // -32000 ServiceUnavailable
      error: { code: -32000, data: { reason: 'upstream_contract_mismatch', retryable: false } },
    });
    expect(text(result)).toContain('Parliament JSON did not match');
  });
  it.each([
    ['a null member record', () => page([null])],
    ['no records before the reported collection end', () => page([], 3)],
  ])('fails %s as upstream_contract_mismatch with exact-tool recovery', async (_name, body) => {
    installMembers(body);
    const result = await runToolContract(ukparlSearchMembers, {});
    const hint = ukparlSearchMembers.errors?.find(
      (entry) => entry.reason === 'upstream_contract_mismatch',
    )?.recovery;
    expect(hint).toContain('ukparl_search_members');
    expect(result.structuredContent).toMatchObject({
      // -32000 ServiceUnavailable
      error: {
        code: -32000,
        data: { reason: 'upstream_contract_mismatch', retryable: false, recovery: { hint } },
      },
    });
    expect(text(result)).toContain(`Recovery: ${hint}`);
    expect(text(result)).toContain('(reason upstream_contract_mismatch · not retryable)');
  });
  it('renders queue saturation with exact-tool recovery on both surfaces', async () => {
    await withFullMembersQueue(async () => {
      const result = await runToolContract(ukparlSearchMembers, {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'queue_full',
            recovery: { hint: expect.stringContaining('ukparl_search_members') },
          },
        },
      });
      expect(text(result)).toContain('queue_full');
      expect(text(result)).toContain(
        'Wait briefly, then repeat ukparl_search_members with the same filters.',
      );
    });
  });
  it('renders an upstream 5xx and declares the call deadline with exact-tool recovery', async () => {
    installMembers(() => new Response('', { status: 501 }));
    const result = await runToolContract(ukparlSearchMembers, {});
    const hint = ukparlSearchMembers.errors?.find(
      (entry) => entry.reason === 'http_server_error',
    )?.recovery;
    expect(hint).toContain('ukparl_search_members');
    expect(result.structuredContent).toMatchObject({
      // -32000 ServiceUnavailable
      error: { code: -32000, data: { reason: 'http_server_error', recovery: { hint } } },
    });
    expect(text(result)).toContain('http_server_error');
    expect(text(result)).toContain(hint);
    expect(ukparlSearchMembers.errors).toContainEqual(
      expect.objectContaining({
        reason: 'call_deadline_exceeded',
        code: -32004, // Timeout
        thrownBy: 'service',
        recovery: expect.stringContaining('ukparl_search_members'),
      }),
    );
  });
  it('preserves sparse historical membership and full provenance on both surfaces', async () => {
    const requests = installMembers(() => page([member()]));
    const result = await runToolContract(ukparlSearchMembers, {
      asOf: '2001-01-01',
      name: ' Synthetic ',
    });
    expect(result.isError).not.toBe(true);
    // Every as-of field is named: names, latestParty and latestHouseMembership all reflect asOf.
    const asOfNotice =
      'latestParty, latestHouseMembership and names are as they stood on asOf, not current values';
    expect(result.structuredContent).toMatchObject({
      mode: 'historical',
      query: { asOf: '2001-01-01', name: 'Synthetic', currentOnly: false },
      items: [{ memberId: '77', latestParty: null, latestHouseMembership: null }],
      source: { url: requests[0]!.href },
      notice: expect.stringContaining(asOfNotice),
    });
    for (const value of [
      'historical',
      asOfNotice,
      '2001-01-01',
      'latestHouseMembership',
      'null',
      'retrievedAt',
      'licenceUrl',
      requests[0]!.href,
    ])
      expect(text(result)).toContain(value);
  });
  it.each([{}, { currentOnly: false }])(
    'keeps historical searches valid with unrestricted membership %j',
    async (filter) => {
      const requests = installMembers(() => page([member()]));
      const result = await runToolContract(ukparlSearchMembers, {
        asOf: '2001-01-01',
        ...filter,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        mode: 'historical',
        query: { asOf: '2001-01-01', currentOnly: false },
        items: [{ memberId: '77' }],
      });
      expect(requests).toHaveLength(1);
    },
  );
  it.each([
    { house: 'commons' },
    { currentOnly: true },
    { partyId: '1' },
    { constituency: 'Synthetic' },
  ])('rejects incompatible historical filters %j before I/O', async (filter) => {
    const requests = installMembers(() => page([]));
    const result = await runToolContract(ukparlSearchMembers, { asOf: '2001-01-01', ...filter });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: -32602,
        message: `asOf cannot be combined with ${Object.keys(filter)[0] === 'currentOnly' ? 'currentOnly=true' : Object.keys(filter)[0]}; remove the conflicting filter or asOf.`,
        data: {
          reason: 'invalid_mode_arguments',
          recovery: {
            hint: 'Repeat ukparl_search_members with asOf and optional name only, or remove asOf to use modern filters.',
          },
        },
      },
    });
    expect(text(result)).toContain('asOf');
    expect(text(result)).toContain('ukparl_search_members');
    expect(requests).toEqual([]);
  });
  it('names every conflicting historical filter in deterministic order', async () => {
    const requests = installMembers(() => page([]));
    const result = await runToolContract(ukparlSearchMembers, {
      asOf: '2001-01-01',
      house: 'commons',
      currentOnly: true,
      partyId: '1',
      constituency: 'Synthetic',
    });
    const message =
      'asOf cannot be combined with constituency, partyId, house, currentOnly=true; remove the conflicting filter or asOf.';
    expect(result.structuredContent).toMatchObject({ error: { message } });
    expect(text(result)).toContain(message);
    expect(requests).toEqual([]);
  });
  it.each([
    [{ constituency: ' Bath ' }, { Location: 'Bath' }],
    [{ constituency: 'region:Somerset', currentOnly: false }, { Location: 'region:Somerset' }],
    [
      { constituency: 'BA1 1AA', currentOnly: true },
      { Location: 'BA1 1AA', IsCurrentMember: 'true' },
    ],
  ])(
    'sends constituency %j to Location verbatim and IsCurrentMember only for true',
    async (input, params) => {
      const requests = installMembers(() => page([member()]));
      const result = await runToolContract(ukparlSearchMembers, input);
      expect(result.isError).not.toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.pathname).toBe('/api/Members/Search');
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        ...params,
        skip: '0',
        take: '10',
      });
    },
  );
  it.each([
    [{ constituency: 'Bath' }, true],
    [{ constituency: 'Bath', currentOnly: true }, true],
    [{}, false],
    [{ name: 'Howlett' }, false],
  ])('states the latest-seat constituency match only for %j', async (input, latestSeat) => {
    installMembers(() => page([member()]));
    const result = await runToolContract(ukparlSearchMembers, input);
    expect(result.isError).not.toBe(true);
    const notice = String(Reflect.get(result.structuredContent!, 'notice'));
    for (const surface of [notice, text(result)])
      if (latestSeat)
        for (const term of [
          "each member's latest seat",
          'ukparl_get_constituency mode=representations',
        ])
          expect(surface).toContain(term);
      else
        for (const term of ['latest seat', 'ukparl_get_constituency'])
          expect(surface).not.toContain(term);
  });
  it.each([
    [{}, false],
    [{ currentOnly: false, constituency: 'Wansdyke' }, false],
    [{ currentOnly: true }, true],
  ])(
    'zero-hit guidance for %j suggests currentOnly=false only after currentOnly=true: %s',
    async (input, suggested) => {
      installMembers(() => page([]));
      const result = await runToolContract(ukparlSearchMembers, input);
      expect(result.isError).not.toBe(true);
      for (const guidance of [
        Reflect.get(result.structuredContent!, 'guidance'),
        renderedPayload(text(result)).guidance,
      ]) {
        expect(guidance).toContain('No members matched. Repeat ukparl_search_members');
        if (suggested) expect(guidance).toContain('currentOnly=false');
        else expect(guidance).not.toContain('currentOnly');
      }
    },
  );
  it('discloses empty results and overcap limits, without adding current status', async () => {
    const requests = installMembers(() => page([]));
    const result = await runToolContract(ukparlSearchMembers, { limit: 1000 });
    expect(result.structuredContent).toMatchObject({
      items: [],
      totalCount: 0,
      requestedLimit: 1000,
      cap: 20,
      page: { returned: 0, hasMore: false },
    });
    expect(text(result)).toContain('currentOnly=false');
    expect(text(result)).toContain('capped at 20');
    expect(requests[0]!.searchParams.has('IsCurrentMember')).toBe(false);
    expect(requests[0]!.searchParams.get('take')).toBe('20');
  });
  it('pages min(limit, cap) UTF-8 whole records and resumes under changed limits without duplicates', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => member(77 + i, `${i} ${'文🏛️'.repeat(400)}`));
    const requests = installMembers((url) =>
      page(
        rows.slice(
          Number(url.searchParams.get('skip')),
          Number(url.searchParams.get('skip')) + Number(url.searchParams.get('take')),
        ),
        6,
      ),
    );
    const ids: string[] = [];
    let cursor: string | undefined;
    for (const [limit, returned] of [
      [4, 4],
      [1, 1],
      [20, 1],
    ] as const) {
      const result = await runToolContract(ukparlSearchMembers, {
        limit,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError).not.toBe(true);
      // The page is sized by limit alone, even when the whole reply exceeds 24,000 bytes.
      if (returned === 4) expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(24000);
      const output = ukparlSearchMembers.output.parse(result.structuredContent);
      expect(output.delivery).toBe('full');
      expect(requests.at(-1)!.searchParams.get('skip')).toBe(String(ids.length));
      expect(requests.at(-1)!.searchParams.get('take')).toBe(String(limit));
      // cap is the mode ceiling, independent of the effective limit in applied.limit.
      expect(result.structuredContent).toMatchObject({
        page: { returned, total: 6 },
        applied: { limit },
        shown: returned,
        cap: 20,
      });
      for (const row of output.items!) {
        ids.push(row.memberId);
        expect(text(result)).toContain(JSON.stringify(row.nameDisplayAs));
      }
      cursor = output.page!.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(ids).toEqual(['77', '78', '79', '80', '81', '82']);
  });
  it('rejects malformed and rebound cursors with recovery on both surfaces', async () => {
    installMembers(() => page([member()], 2));
    const first = await runToolContract(ukparlSearchMembers, { limit: 1 });
    const cursor = ukparlSearchMembers.output.parse(first.structuredContent).page!.nextCursor!;
    // The tool's own declared recovery, not a generic throw-site hint, reaches both surfaces.
    const hint =
      'Repeat ukparl_search_members with the same filters and no cursor or contentCursor to restart.';
    for (const input of [{ cursor: 'bad!' }, { cursor, limit: 1, name: 'changed' }]) {
      const result = await runToolContract(ukparlSearchMembers, input);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_cursor', recovery: { hint } } },
      });
      expect(text(result)).toContain(hint);
    }
  });
  it('handles a valid offset beyond the source end without inferring more records', async () => {
    const requests = installMembers(() => page([], 3));
    const cursor = advanceCollectionCursor(
      readCollectionCursor(undefined, {
        source: 'members',
        selector: 'search',
        filters: { currentOnly: false },
        nativePageSize: 10,
      }),
      99,
    );
    const result = await runToolContract(ukparlSearchMembers, { cursor });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      items: [],
      totalCount: 3,
      page: { returned: 0, hasMore: false },
    });
    expect(requests[0]!.searchParams.get('skip')).toBe('99');
    expect(text(result)).toContain('returned');
  });
  it('reports changed content revisions and rebound content selections on both surfaces', async () => {
    let name = 'Synthetic 文'.repeat(4000);
    installMembers(() => page([member(77, name)]));
    const first = await runToolContract(ukparlSearchMembers, {});
    const cursor = ukparlSearchMembers.output.parse(first.structuredContent).contentPage!
      .entries![0]!.contentCursor;
    const rebound = await runToolContract(ukparlSearchMembers, {
      name: 'Different',
      contentCursor: cursor,
    });
    expect(rebound.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(text(rebound)).toContain('no cursor or contentCursor');
    name = 'Changed synthetic';
    const changed = await runToolContract(ukparlSearchMembers, { contentCursor: cursor });
    const hint =
      'Repeat ukparl_search_members with original filters and any collection cursor, but no contentCursor, then follow the new content cursors.';
    expect(changed.structuredContent).toMatchObject({
      error: { data: { reason: 'source_changed', recovery: { hint } } },
    });
    expect(text(changed)).toContain(hint);
  });

  it('emits string partyId and House-1-only constituencyId on both surfaces beside verbatim integers', async () => {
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
    const nullParty = {
      id: 1081,
      nameDisplayAs: 'Winston Churchill',
      latestParty: null,
      latestHouseMembership: { house: null, membershipFrom: null, membershipFromId: null },
    };
    installMembers(() => page([commons, lords, nullParty]));
    const result = await runToolContract(ukparlSearchMembers, {});
    expect(result.isError).not.toBe(true);
    const items = Reflect.get(result.structuredContent!, 'items') as Record<string, unknown>[];
    expect(items[0]).toMatchObject({
      memberId: '4602',
      id: 4602,
      partyId: '17',
      constituencyId: '3895',
      latestParty: { id: 17 },
      latestHouseMembership: { house: 1, membershipFromId: 3895 },
    });
    expect(items[1]).toMatchObject({
      memberId: '214',
      id: 214,
      partyId: '17',
      latestHouseMembership: { house: 2, membershipFromId: 4 },
    });
    expect(items[1]).not.toHaveProperty('constituencyId');
    expect(items[2]).toMatchObject({ memberId: '1081', id: 1081, latestParty: null });
    expect(items[2]).not.toHaveProperty('partyId');
    expect(items[2]).not.toHaveProperty('constituencyId');
    for (const item of items) expect(item).not.toHaveProperty('asOfMembership');
    expect(renderedPayload(text(result)).items).toEqual(items);
  });

  it.each([
    {
      label: 'Fairfax between terms (2015-10-01)',
      name: 'Fairfax of Cameron',
      asOf: '2015-10-01',
      expected: 'unconfirmed' as const,
      row: {
        id: 2760,
        nameListAs: 'Fairfax of Cameron, L.',
        nameDisplayAs: 'Lord Fairfax of Cameron',
        nameFullTitle: 'The Lord Fairfax of Cameron',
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
        thumbnailUrl: 'https://members-api.parliament.uk/api/Members/2760/Thumbnail',
      },
    },
    {
      label: 'Fairfax sitting (2015-11-27)',
      name: 'Fairfax of Cameron',
      asOf: '2015-11-27',
      expected: 'confirmed' as const,
      row: {
        id: 2760,
        nameListAs: 'Fairfax of Cameron, L.',
        nameDisplayAs: 'Lord Fairfax of Cameron',
        nameFullTitle: 'The Lord Fairfax of Cameron',
        nameAddressAs: '',
        latestParty: { id: 4, name: 'Conservative', abbreviation: 'Con' },
        gender: 'M',
        latestHouseMembership: {
          membershipFrom: 'Excepted Hereditary',
          membershipFromId: 10,
          house: 2,
          membershipStartDate: '2015-11-26T00:00:00',
          membershipEndDate: '2026-04-29T00:00:00',
          membershipStatus: null,
        },
        thumbnailUrl: 'https://members-api.parliament.uk/api/Members/2760/Thumbnail',
      },
    },
    {
      label: 'Blair former MP (2015-01-01)',
      name: 'Tony Blair',
      asOf: '2015-01-01',
      expected: 'unconfirmed' as const,
      row: {
        id: 512,
        nameListAs: 'Blair, Mr Tony',
        nameDisplayAs: 'Mr Tony Blair',
        nameFullTitle: 'Rt Hon Tony Blair',
        nameAddressAs: '',
        latestParty: null,
        gender: 'M',
        latestHouseMembership: {
          membershipFrom: null,
          membershipFromId: null,
          house: null,
          membershipStartDate: null,
          membershipEndDate: null,
          membershipStatus: null,
        },
      },
    },
    {
      label: 'Churchill pre-entry (1950-01-01)',
      name: 'Winston Churchill',
      asOf: '1950-01-01',
      expected: 'unconfirmed' as const,
      row: {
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
          membershipStatus: null,
        },
      },
    },
    {
      label: 'null latestHouseMembership wrapper',
      name: 'Synthetic',
      asOf: '2015-10-01',
      expected: 'unconfirmed' as const,
      row: member(77, 'Synthetic Member'),
    },
  ])(
    'classifies $label as asOfMembership=$expected with 1 upstream request on both surfaces',
    async ({ name, asOf, expected, row }) => {
      const requests = installMembers(() => page([row], 1));
      const result = await runToolContract(ukparlSearchMembers, { name, asOf });
      expect(result.isError).not.toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.pathname).toBe('/api/Members/SearchHistorical');
      const output = ukparlSearchMembers.output.parse(result.structuredContent);
      expect(output.items).toHaveLength(1);
      expect(output.items![0]!.asOfMembership).toBe(expected);
      expect(renderedPayload(text(result))).toEqual(
        JSON.parse(JSON.stringify(result.structuredContent)),
      );
      const notice = String(Reflect.get(result.structuredContent!, 'notice'));
      expect(notice).toContain(
        'latestParty, latestHouseMembership and names are as they stood on asOf, not current values',
      );
      expect(notice).toContain('candidate');
      if (expected === 'unconfirmed') {
        expect(notice).toContain('unconfirmed');
        expect(notice).toContain('houseMemberships');
      } else {
        expect(notice).not.toContain('houseMemberships');
      }
    },
  );

  it('preserves all rows, totalCount, and cursor pagination on mixed historical pages', async () => {
    const smithRows = [
      {
        id: 727,
        nameDisplayAs: 'Alick Buchanan-Smith',
        latestParty: null,
        latestHouseMembership: { house: null, membershipFrom: null, membershipFromId: null },
      },
      {
        id: 2713,
        nameDisplayAs: 'Lord Dixon-Smith',
        latestParty: { id: 4, name: 'Conservative' },
        latestHouseMembership: { house: 2, membershipFrom: 'Life peer', membershipFromId: 4 },
      },
      {
        id: 152,
        nameDisplayAs: 'Mr Iain Duncan Smith',
        latestParty: { id: 4, name: 'Conservative' },
        latestHouseMembership: {
          house: 1,
          membershipFrom: 'Chingford and Woodford Green',
          membershipFromId: 3410,
        },
      },
    ];
    const requests = installMembers(() => page(smithRows, 37));
    const result = await runToolContract(ukparlSearchMembers, {
      name: 'Smith',
      asOf: '2015-10-01',
      limit: 3,
    });
    expect(result.isError).not.toBe(true);
    expect(requests).toHaveLength(1);
    const output = ukparlSearchMembers.output.parse(result.structuredContent);
    expect(output.totalCount).toBe(37);
    expect(output.page).toMatchObject({ returned: 3, total: 37, hasMore: true });
    expect(output.page!.nextCursor).toEqual(expect.any(String));
    expect(output.items!.map((item) => [item.memberId, item.asOfMembership])).toEqual([
      ['727', 'unconfirmed'],
      ['2713', 'confirmed'],
      ['152', 'confirmed'],
    ]);
    expect(renderedPayload(text(result))).toEqual(
      JSON.parse(JSON.stringify(result.structuredContent)),
    );
    const notice = String(Reflect.get(result.structuredContent!, 'notice'));
    expect(notice).toContain('candidate');
    expect(notice).toContain('houseMemberships');
  });

  it('rejects over-cap limit before I/O with limit_exceeds_cap and recovery when UKPARL_CLAMP_LIMITS=false (#70)', async () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const requests = installMembers(() => page([]));
    const result = await runToolContract(ukparlSearchMembers, { limit: 21 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining('20'),
        data: {
          reason: 'limit_exceeds_cap',
          recovery: { hint: expect.stringContaining('ukparl_search_members') },
        },
      },
    });
    expect(text(result)).toContain('Recovery:');
    expect(requests).toEqual([]);
  });

  it('normalizes typographic quotes and dashes on name/constituency and adds diacritics guidance only on text-filtered misses (#68)', async () => {
    const requests = installMembers(() => page([], 0));

    // Modern search normalizes curly apostrophe and en-dash in 1 request, with literal-match empty guidance.
    const modern = await runToolContract(ukparlSearchMembers, {
      name: 'O’Brien',
      constituency: 'Na h–Eileanan an Iar',
    });
    expect(modern.isError).not.toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get('Name')).toBe("O'Brien");
    expect(requests[0]!.searchParams.get('Location')).toBe('Na h-Eileanan an Iar');
    expect(String((modern.structuredContent as { guidance?: string }).guidance)).toContain(
      'accents or diacritics',
    );
    expect(renderedPayload(text(modern))).toMatchObject({
      query: { name: "O'Brien", constituency: 'Na h-Eileanan an Iar' },
    });

    // Historical asOf search also normalizes typographic punctuation in 1 request.
    const hist = await runToolContract(ukparlSearchMembers, {
      name: 'O’Brien',
      asOf: '2020-01-01',
    });
    expect(hist.isError).not.toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.searchParams.get('name')).toBe("O'Brien");
    expect(String((hist.structuredContent as { guidance?: string }).guidance)).toContain(
      'accents or diacritics',
    );

    // Non-text-filtered miss omits the diacritics hint.
    const partyOnly = await runToolContract(ukparlSearchMembers, { partyId: '4' });
    expect(partyOnly.isError).not.toBe(true);
    expect(String((partyOnly.structuredContent as { guidance?: string }).guidance)).not.toContain(
      'accents or diacritics',
    );
  });

  it('treats blank currentOnly as default false, preserves true/false strings, rejects other strings, and keeps JSON Schema boolean (#69)', async () => {
    const requests = installMembers(() => page([], 0));
    for (const currentOnly of ['', '   ', 'false', false]) {
      const res = await runToolContract(ukparlSearchMembers, { name: 'Starmer', currentOnly });
      expect(res.isError).not.toBe(true);
      expect(ukparlSearchMembers.output.parse(res.structuredContent).query?.currentOnly).toBe(
        false,
      );
      expect(requests.at(-1)!.searchParams.has('IsCurrentMember')).toBe(false);
    }

    const strTrue = await runToolContract(ukparlSearchMembers, {
      name: 'Starmer',
      currentOnly: 'true',
    });
    expect(strTrue.isError).not.toBe(true);
    expect(ukparlSearchMembers.output.parse(strTrue.structuredContent).query?.currentOnly).toBe(
      true,
    );
    expect(requests.at(-1)!.searchParams.get('IsCurrentMember')).toBe('true');

    const beforeBad = requests.length;
    for (const bad of ['yes', 'TRUE', '1', 'maybe']) {
      const res = await runToolContract(ukparlSearchMembers, { name: 'Starmer', currentOnly: bad });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
    expect(requests).toHaveLength(beforeBad);

    const schema = z.toJSONSchema(ukparlSearchMembers.input, {
      io: 'input',
      target: 'draft-2020-12',
    });
    expect(schema.properties?.currentOnly).toMatchObject({ type: 'boolean', default: false });
  });
});
