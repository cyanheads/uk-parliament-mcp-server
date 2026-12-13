/**
 * @fileoverview Filter binding and native-page continuation tests.
 * @module tests/services/parliament-http/parliament-cursors.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import {
  advanceCollectionCursor,
  CollectionCursorSchema,
  decodeCursor,
  encodeCursor,
  readCollectionCursor,
} from '@/services/parliament-http/parliament-cursors.js';
import {
  DateSchema,
  HouseSchema,
  IdSchema,
  limitInputSchema,
  numericHouse,
  optionalText,
  resolveLimit,
  validateDateRange,
} from '@/services/parliament-http/parliament-models.js';

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
});

const binding = {
  source: 'members',
  selector: 'voting',
  filters: { memberId: '42', house: 'commons' },
  nativePageSize: 20,
};

describe('collection cursors', () => {
  it('keeps native-page remainders and advances only after the last row', () => {
    const initial = {
      ...readCollectionCursor(undefined, binding),
      nativePage: 1,
      intraPageOffset: 0,
    };
    const remainder = readCollectionCursor(advanceCollectionCursor(initial, 3), binding);
    expect(remainder).toMatchObject({ offset: 3, nativePage: 1, intraPageOffset: 3 });
    expect(readCollectionCursor(advanceCollectionCursor(remainder, 17), binding)).toMatchObject({
      offset: 20,
      nativePage: 2,
      intraPageOffset: 0,
    });
  });

  it('binds source, selector and filters', () => {
    const token = encodeCursor(readCollectionCursor(undefined, binding));
    for (const changed of [
      { source: 'bills' },
      { selector: 'profile' },
      { filters: { memberId: '43', house: 'commons' } },
    ]) {
      expect(() => readCollectionCursor(token, { ...binding, ...changed })).toThrow(
        expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
      );
    }
  });

  it.each([10, 50])(
    'resumes an offset cursor minted at limit 20 at its offset under limit %i',
    (limit) => {
      const offsetBinding = { ...binding, selector: 'interests' };
      const token = advanceCollectionCursor(readCollectionCursor(undefined, offsetBinding), 20);
      const resumed = readCollectionCursor(token, { ...offsetBinding, nativePageSize: limit });
      expect(resumed).toMatchObject({ offset: 20, nativePageSize: limit });
      expect(resumed).not.toHaveProperty('nativePage');
      expect(
        decodeCursor(advanceCollectionCursor(resumed, limit), CollectionCursorSchema),
      ).toMatchObject({ offset: 20 + limit, nativePageSize: limit });
    },
  );

  it('keeps the page-size binding on native-page cursors', () => {
    const token = advanceCollectionCursor(
      { ...readCollectionCursor(undefined, binding), nativePage: 1, intraPageOffset: 0 },
      3,
    );
    expect(readCollectionCursor(token, binding)).toMatchObject({
      offset: 3,
      nativePage: 1,
      intraPageOffset: 3,
      nativePageSize: 20,
    });
    expect(() => readCollectionCursor(token, { ...binding, nativePageSize: 10 })).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
  });

  it('rejects malformed, unknown-key, unsupported and inconsistent cursors', () => {
    const valid = readCollectionCursor(undefined, binding);
    for (const value of [
      '!',
      'e30',
      Buffer.from(JSON.stringify({ ...valid, v: 2 })).toString('base64url'),
      Buffer.from(JSON.stringify({ ...valid, origin: 'https://evil.test' })).toString('base64url'),
      encodeCursor({ ...valid, nativePage: 2, offset: 0 }),
      encodeCursor({ ...valid, offset: -1 }),
      encodeCursor({ ...valid, offset: 2147483648 }),
    ]) {
      expect(() => readCollectionCursor(value, binding)).toThrow(
        expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
      );
    }
    expect(decodeCursor(encodeCursor(valid), CollectionCursorSchema)).toEqual(valid);
    expect(
      readCollectionCursor(encodeCursor({ ...valid, offset: 2147483647 }), binding).offset,
    ).toBe(2147483647);
  });

  it('validates pinned edition and windowed cursor fields only on tools that opt in', () => {
    const interestsBinding = {
      source: 'interests',
      selector: 'search',
      filters: { categoryId: '3' },
      nativePageSize: 10,
      requireEdition: true,
    };
    const editionCursor = encodeCursor({
      ...readCollectionCursor(undefined, interestsBinding),
      offset: 10,
      edition: { id: '832', publishedDate: '2026-12-07' },
    });
    expect(readCollectionCursor(editionCursor, interestsBinding).edition).toEqual({
      id: '832',
      publishedDate: '2026-12-07',
    });
    // Missing edition fails on interests; edition fails on non-interests; mismatched editionId fails.
    const missingEdition = encodeCursor({
      ...readCollectionCursor(undefined, interestsBinding),
      offset: 10,
    });
    expect(() => readCollectionCursor(missingEdition, interestsBinding)).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
    expect(() =>
      readCollectionCursor(editionCursor, { ...interestsBinding, editionId: '829' }),
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
    expect(() =>
      readCollectionCursor(
        encodeCursor({
          ...readCollectionCursor(undefined, binding),
          edition: { id: '832', publishedDate: '2026-12-07' },
        }),
        binding,
      ),
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );

    const pubBinding = {
      source: 'committees',
      selector: 'publications',
      filters: { committeeId: '135', businessId: '4658' },
      nativePageSize: 2,
      allowWindowed: true,
    };
    const windowedToken = encodeCursor({
      ...readCollectionCursor(undefined, pubBinding),
      offset: 2,
      lastRecordId: '14009',
      windowTake: 2,
      intraPageOffset: 1,
    });
    expect(readCollectionCursor(windowedToken, pubBinding)).toMatchObject({
      offset: 2,
      lastRecordId: '14009',
      windowTake: 2,
      intraPageOffset: 1,
    });
    // Non-windowed tool rejects windowed fields; intraPageOffset >= windowTake fails.
    expect(() =>
      readCollectionCursor(
        encodeCursor({ ...readCollectionCursor(undefined, binding), lastRecordId: '14009' }),
        binding,
      ),
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
    expect(() =>
      readCollectionCursor(
        encodeCursor({
          ...readCollectionCursor(undefined, pubBinding),
          windowTake: 2,
          intraPageOffset: 2,
        }),
        pubBinding,
      ),
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
  });
});

describe('limit resolution and schema caps', () => {
  it('clamps with info log by default and rejects with InvalidParams when UKPARL_CLAMP_LIMITS=false', () => {
    const ctx = createMockContext();
    const infoSpy = vi.spyOn(ctx.log, 'info');
    expect(resolveLimit(10, 100, 'ukparl_search_bills', ctx)).toEqual({ limit: 10 });
    expect(infoSpy).not.toHaveBeenCalled();

    expect(resolveLimit(500, 100, 'ukparl_search_bills', ctx)).toEqual({
      limit: 100,
      requestedLimit: 500,
    });
    expect(infoSpy).toHaveBeenCalledWith(
      'Clamped limit to per-call cap.',
      expect.objectContaining({ tool: 'ukparl_search_bills', requestedLimit: 500, cap: 100 }),
    );

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    expect(() => resolveLimit(500, 100, 'ukparl_search_bills', ctx)).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ field: 'limit', cap: 100, requestedLimit: 500 }),
      }),
    );
    expect(limitInputSchema({ defaultLimit: 10, maxCap: 100 }).safeParse(101).success).toBe(false);
    expect(limitInputSchema({ defaultLimit: 10, maxCap: 100 }).safeParse(100).success).toBe(true);
  });
});

describe('shared edge schemas', () => {
  it('normalizes only decimal int32 IDs and official House aliases', () => {
    expect(IdSchema.parse('00042')).toBe('42');
    for (const id of ['0', '-1', '2147483648', '1.0', 'https://example.test/42', 'bill-42'])
      expect(IdSchema.safeParse(id).success).toBe(false);
    expect(numericHouse(HouseSchema.parse(' House of Commons '))).toBe(1);
    expect(numericHouse(HouseSchema.parse('LORDS'))).toBe(2);
    expect(HouseSchema.safeParse('joint').success).toBe(false);
    expect(optionalText(IdSchema).parse('   ')).toBeUndefined();
  });

  it('rejects impossible/reversed dates while retaining leap days', () => {
    expect(DateSchema.parse('2024-02-29')).toBe('2024-02-29');
    for (const date of ['2023-02-29', '2024-04-31', '2024-1-01'])
      expect(DateSchema.safeParse(date).success).toBe(false);
    expect(() => validateDateRange('2024-02-02', '2024-02-01')).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_date_range' }) }),
    );
  });
});
