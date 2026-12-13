/**
 * @fileoverview Server configuration parsing tests for UKPARL_CLAMP_LIMITS.
 * @module tests/config/server-config.test
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServerConfig,
  readClampLimitsForSchema,
  resetServerConfig,
} from '@/config/server-config.js';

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
});
