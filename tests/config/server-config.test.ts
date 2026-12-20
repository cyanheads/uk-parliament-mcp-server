/**
 * @fileoverview Server configuration parsing tests for UKPARL_CLAMP_LIMITS.
 * @module tests/config/server-config.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServerConfig,
  readClampLimitsForSchema,
  resetServerConfig,
} from '@/config/server-config.js';
import {
  foldLocalSearchText,
  normalizeTypographicPunctuation,
  optionalBoolean,
  optionalBooleanDefault,
  resolveLimit,
} from '@/services/parliament-http/parliament-models.js';

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerConfig();
});

describe('server-config', () => {
  it('defaults clampLimits to true when UKPARL_CLAMP_LIMITS is unset or blank', () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', '');
    expect(getServerConfig()).toEqual({ clampLimits: true });
    expect(readClampLimitsForSchema()).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['true', true],
    ['1', true],
    ['yes', true],
  ])('parses UKPARL_CLAMP_LIMITS=%s as %s', (raw, expected) => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', raw);
    expect(getServerConfig()).toEqual({ clampLimits: expected });
    expect(readClampLimitsForSchema()).toBe(expected);
  });

  it('throws ConfigurationError naming UKPARL_CLAMP_LIMITS on invalid values while schema read falls back safely', () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'sometimes');
    expect(() => getServerConfig()).toThrow(/UKPARL_CLAMP_LIMITS/);
    expect(readClampLimitsForSchema()).toBe(true);
  });

  it('resolveLimit throws InvalidParams with data.reason=limit_exceeds_cap when UKPARL_CLAMP_LIMITS=false (#70)', () => {
    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'false');
    resetServerConfig();
    const ctx = createMockContext();
    expect(() => resolveLimit(25, 20, 'ukparl_test', ctx)).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.InvalidParams,
        data: expect.objectContaining({
          reason: 'limit_exceeds_cap',
          field: 'limit',
          requestedLimit: 25,
          cap: 20,
        }),
      }),
    );

    vi.stubEnv('UKPARL_CLAMP_LIMITS', 'true');
    resetServerConfig();
    expect(resolveLimit(25, 20, 'ukparl_test', ctx)).toEqual({
      limit: 20,
      requestedLimit: 25,
    });
  });

  it('folds diacritics, typographic punctuation, Greek Final_Sigma, and long combining runs safely (#68)', () => {
    expect(normalizeTypographicPunctuation('‘O’Brien’ “quote” a–b—c−d')).toBe(
      "'O'Brien' \"quote\" a-b-c-d",
    );
    expect(normalizeTypographicPunctuation('Ynys Môn')).toBe('Ynys Môn');
    expect(foldLocalSearchText('Sinn Féin')).toBe('sinn fein');
    expect(foldLocalSearchText('  Na   h–Eileanan  ')).toBe('na h-eileanan');
    expect(foldLocalSearchText('ΟΔΟΣ')).toBe(foldLocalSearchText('οδος'));
    expect(foldLocalSearchText('\u0301')).toBe('');
    expect(foldLocalSearchText(`e${'\u0301'.repeat(10_000)}`)).toBe('e');
  });

  it('optionalBoolean and optionalBooleanDefault accept blanks and exact true/false strings while rejecting others (#69)', () => {
    const opt = optionalBoolean();
    const def = optionalBooleanDefault(false);
    expect(opt.parse(undefined)).toBeUndefined();
    expect(opt.parse('')).toBeUndefined();
    expect(opt.parse('   ')).toBeUndefined();
    expect(opt.parse('true')).toBe(true);
    expect(opt.parse(' false ')).toBe(false);
    expect(opt.parse(true)).toBe(true);
    expect(opt.parse(false)).toBe(false);
    expect(def.parse('')).toBe(false);
    expect(def.parse('   ')).toBe(false);
    expect(def.parse('true')).toBe(true);
    expect(def.parse('false')).toBe(false);
    for (const bad of ['yes', 'no', 'TRUE', 'False', '1', '0', null]) {
      expect(opt.safeParse(bad).success).toBe(false);
      expect(def.safeParse(bad).success).toBe(false);
    }
  });
});
