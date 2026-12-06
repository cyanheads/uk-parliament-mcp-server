/**
 * @fileoverview Every tool declares the transport's upstream-failure reasons it can receive.
 * @module tests/tools/upstream-failure-contract.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { ukparlGetBill } from '@/mcp-server/tools/definitions/ukparl-get-bill.tool.js';
import { ukparlGetCommittee } from '@/mcp-server/tools/definitions/ukparl-get-committee.tool.js';
import { ukparlGetConstituency } from '@/mcp-server/tools/definitions/ukparl-get-constituency.tool.js';
import { ukparlGetMember } from '@/mcp-server/tools/definitions/ukparl-get-member.tool.js';
import { ukparlLookupReference } from '@/mcp-server/tools/definitions/ukparl-lookup-reference.tool.js';
import { ukparlSearchBills } from '@/mcp-server/tools/definitions/ukparl-search-bills.tool.js';
import { ukparlSearchDivisions } from '@/mcp-server/tools/definitions/ukparl-search-divisions.tool.js';
import { ukparlSearchHansard } from '@/mcp-server/tools/definitions/ukparl-search-hansard.tool.js';
import { ukparlSearchInterests } from '@/mcp-server/tools/definitions/ukparl-search-interests.tool.js';
import { ukparlSearchMembers } from '@/mcp-server/tools/definitions/ukparl-search-members.tool.js';
import { ukparlSearchQuestions } from '@/mcp-server/tools/definitions/ukparl-search-questions.tool.js';
import { ukparlSearchStatements } from '@/mcp-server/tools/definitions/ukparl-search-statements.tool.js';

const tools = [
  ukparlGetBill,
  ukparlGetCommittee,
  ukparlGetConstituency,
  ukparlGetMember,
  ukparlLookupReference,
  ukparlSearchBills,
  ukparlSearchDivisions,
  ukparlSearchHansard,
  ukparlSearchInterests,
  ukparlSearchMembers,
  ukparlSearchQuestions,
  ukparlSearchStatements,
];
/** The transport's reason table: code and `retryable` for each failure it throws without a hint. */
const upstreamReasons = [
  { reason: 'http_route_missing', code: JsonRpcErrorCode.ServiceUnavailable, retryable: false },
  { reason: 'http_timeout', code: JsonRpcErrorCode.Timeout, retryable: true },
  { reason: 'upstream_html', code: JsonRpcErrorCode.ServiceUnavailable, retryable: true },
  { reason: 'upstream_not_json', code: JsonRpcErrorCode.SerializationError, retryable: undefined },
  {
    reason: 'upstream_contract_mismatch',
    code: JsonRpcErrorCode.ServiceUnavailable,
    retryable: false,
  },
  { reason: 'network_error', code: JsonRpcErrorCode.ServiceUnavailable, retryable: true },
] as const;

describe('upstream failure contract', () => {
  it.each(tools.map((definition) => [definition.name, definition] as const))(
    '%s declares each upstream reason it can receive with a same-tool recovery',
    (name, definition) => {
      const errors = definition.errors ?? [];
      const declared = new Map(errors.map((entry) => [entry.reason, entry]));
      // ukparl_get_bill reaches only `find` routes, where a 404 is a miss rather than a missing route.
      const expected = upstreamReasons.filter(
        ({ reason }) => name !== 'ukparl_get_bill' || reason !== 'http_route_missing',
      );
      for (const { reason, code, retryable } of expected) {
        const entry = declared.get(reason);
        expect(entry, `${name} declares ${reason}`).toMatchObject({
          code,
          thrownBy: 'service',
          recovery: expect.stringContaining(name),
        });
        if (retryable === undefined) expect(entry).not.toHaveProperty('retryable');
        else expect(entry).toMatchObject({ retryable });
      }
      if (name === 'ukparl_get_bill') expect(declared.has('http_route_missing')).toBe(false);
      expect(declared.get('http_invalid_params')).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        when: expect.stringMatching(/\b400 or 422\b/),
      });
    },
  );
});
