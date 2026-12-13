/**
 * @fileoverview Server-specific environment configuration parsed lazily via mcp-ts-core.
 * @module config/server-config
 */
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  clampLimits: z
    .stringbool()
    .default(true)
    .describe('Clamp over-cap limit values with a notice instead of rejecting them.'),
});

/** Parsed UK Parliament server configuration. */
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

const ENV_MAP = {
  clampLimits: 'UKPARL_CLAMP_LIMITS',
} as const;

let cached: { raw: string | undefined; value: ServerConfig } | undefined;

/**
 * Parse and cache server-specific configuration from the environment.
 * Re-parses automatically when `UKPARL_CLAMP_LIMITS` changes in `process.env`.
 */
export function getServerConfig(): ServerConfig {
  const raw = process.env.UKPARL_CLAMP_LIMITS;
  if (cached && cached.raw === raw) return cached.value;
  const value = parseEnvConfig(ServerConfigSchema, ENV_MAP);
  cached = { raw, value };
  return value;
}

/**
 * Read `clampLimits` for module-scope input-schema construction without crashing import on an
 * invalid env value (leaving `setup()` to surface `ConfigurationError` with the startup banner).
 */
export function readClampLimitsForSchema(): boolean {
  try {
    return getServerConfig().clampLimits;
  } catch {
    return true;
  }
}

/** Clear cached server configuration (called on server teardown and between tests). */
export function resetServerConfig(): void {
  cached = undefined;
}
