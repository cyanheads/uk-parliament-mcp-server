/**
 * @fileoverview Validated Skip/Take reference directory reader tests.
 * @module tests/services/parliament-http/paged-directory.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { readPagedDirectory } from '@/services/parliament-http/paged-directory.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
  initParliamentHttp,
  type ParliamentExchange,
} from '@/services/parliament-http/parliament-http-service.js';

const RowSchema = z.object({ id: z.number().int(), name: z.string() });
const WithSkipPageSchema = z.object({
  skip: z.number().int().nonnegative(),
  take: z.number().int().positive(),
  totalResults: z.number().int().nonnegative(),
  items: z.array(RowSchema),
});
const WithoutSkipPageSchema = z.object({
  totalResults: z.number().int().nonnegative(),
  itemsPerPage: z.number().int().nonnegative(),
  items: z.array(RowSchema),
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => disposeParliamentHttp());

describe('readPagedDirectory', () => {
  it('pages multi-page directories with echoed skip and returns items plus sources', async () => {
    const requests: string[] = [];
    const exchange: ParliamentExchange = async (url) => {
      requests.push(url.href);
      const skip = Number(url.searchParams.get('Skip'));
      if (skip === 0) {
        return jsonResponse({
          skip: 0,
          take: 2,
          totalResults: 3,
          items: [
            { id: 1, name: 'Alpha' },
            { id: 2, name: 'Beta' },
          ],
        });
      }
      return jsonResponse({
        skip: 2,
        take: 2,
        totalResults: 3,
        items: [{ id: 3, name: 'Gamma' }],
      });
    };
    initParliamentHttp({ exchange });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await readPagedDirectory({
      http,
      call,
      api: 'interests',
      path: '/api/v1/Categories',
      schema: WithSkipPageSchema,
      take: 2,
      idOf: (row) => row.id,
      label: 'Interests categories',
    });
    expect(result.items.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(result.sources).toHaveLength(2);
    expect(requests).toEqual([
      'https://interests-api.parliament.uk/api/v1/Categories?Skip=0&Take=2',
      'https://interests-api.parliament.uk/api/v1/Categories?Skip=2&Take=2',
    ]);
  });

  it('supports directories whose schema omits skip (Bills Stages/BillTypes)', async () => {
    const exchange: ParliamentExchange = async (url) => {
      const skip = Number(url.searchParams.get('Skip'));
      return skip === 0
        ? jsonResponse({ totalResults: 2, itemsPerPage: 1, items: [{ id: 10, name: 'Stage A' }] })
        : jsonResponse({ totalResults: 2, itemsPerPage: 1, items: [{ id: 11, name: 'Stage B' }] });
    };
    initParliamentHttp({ exchange });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    const result = await readPagedDirectory({
      http,
      call,
      api: 'bills',
      path: '/api/v1/Stages',
      schema: WithoutSkipPageSchema,
      take: 1,
      idOf: (row) => row.id,
      label: 'Bills reference',
    });
    expect(result.items.map((row) => row.id)).toEqual([10, 11]);
    expect(result.sources).toHaveLength(2);
  });

  it('rejects mismatched echoed skip as upstream_contract_mismatch', async () => {
    initParliamentHttp({
      exchange: async () =>
        jsonResponse({ skip: 5, take: 2, totalResults: 1, items: [{ id: 1, name: 'A' }] }),
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      readPagedDirectory({
        http,
        call,
        api: 'interests',
        path: '/api/v1/Registers',
        schema: WithSkipPageSchema,
        take: 2,
        idOf: (row) => row.id,
        label: 'Interests registers',
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'upstream_contract_mismatch', retryable: false }),
    });
  });

  it('rejects totalResults drift between pages', async () => {
    let page = 0;
    initParliamentHttp({
      exchange: async () =>
        page++ === 0
          ? jsonResponse({ skip: 0, take: 1, totalResults: 2, items: [{ id: 1, name: 'A' }] })
          : jsonResponse({ skip: 1, take: 1, totalResults: 3, items: [{ id: 2, name: 'B' }] }),
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      readPagedDirectory({
        http,
        call,
        api: 'interests',
        path: '/api/v1/Categories',
        schema: WithSkipPageSchema,
        take: 1,
        idOf: (row) => row.id,
        label: 'Interests categories',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('totalResults changed'),
      data: expect.objectContaining({ reason: 'upstream_contract_mismatch' }),
    });
  });

  it('rejects overshoot past advertised total', async () => {
    initParliamentHttp({
      exchange: async () =>
        jsonResponse({
          skip: 0,
          take: 5,
          totalResults: 1,
          items: [
            { id: 1, name: 'A' },
            { id: 2, name: 'B' },
          ],
        }),
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      readPagedDirectory({
        http,
        call,
        api: 'interests',
        path: '/api/v1/Categories',
        schema: WithSkipPageSchema,
        take: 5,
        idOf: (row) => row.id,
        label: 'Interests categories',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('exceeded its advertised total'),
      data: expect.objectContaining({ reason: 'upstream_contract_mismatch' }),
    });
  });

  it('rejects early empty page before advertised total with caller label', async () => {
    initParliamentHttp({
      exchange: async () => jsonResponse({ totalResults: 2, itemsPerPage: 2, items: [] }),
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      readPagedDirectory({
        http,
        call,
        api: 'bills',
        path: '/api/v1/Stages',
        schema: WithoutSkipPageSchema,
        take: 2,
        idOf: (row) => row.id,
        label: 'Bills reference',
      }),
    ).rejects.toMatchObject({
      message: 'Bills reference pagination ended before its advertised total.',
      data: expect.objectContaining({ reason: 'upstream_contract_mismatch' }),
    });
  });

  it('rejects repeated identifier across pages', async () => {
    let page = 0;
    initParliamentHttp({
      exchange: async () =>
        page++ === 0
          ? jsonResponse({ skip: 0, take: 1, totalResults: 2, items: [{ id: 1, name: 'A' }] })
          : jsonResponse({ skip: 1, take: 1, totalResults: 2, items: [{ id: 1, name: 'A dup' }] }),
    });
    const http = getParliamentHttp();
    using call = http.beginCall(createMockContext());
    await expect(
      readPagedDirectory({
        http,
        call,
        api: 'interests',
        path: '/api/v1/Categories',
        schema: WithSkipPageSchema,
        take: 1,
        idOf: (row) => row.id,
        label: 'Interests categories',
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('repeated identifier 1'),
      data: expect.objectContaining({ reason: 'upstream_contract_mismatch' }),
    });
  });
});
