/**
 * @fileoverview Shared validated Skip/Take reader for complete Parliament reference directories.
 * @module services/parliament-http/paged-directory
 */
import type { z } from '@cyanheads/mcp-ts-core';
import {
  contractMismatch,
  type ParliamentCall,
  type ParliamentHttpService,
} from './parliament-http-service.js';
import type { Api, Source } from './parliament-models.js';

/** Validated shape of one Skip/Take directory page (`skip` is checked whenever the schema carries it). */
export interface PagedDirectoryPage<T> {
  items: T[];
  skip?: number | undefined;
  totalResults: number;
}

/** Options for reading every page of a complete Skip/Take reference directory. */
export interface PagedDirectoryOptions<T> {
  api: Api;
  call: ParliamentCall;
  http: ParliamentHttpService;
  idOf: (item: T) => string | number;
  label: string;
  path: string;
  schema: z.ZodType<PagedDirectoryPage<T>>;
  take: number;
}

/**
 * Read every page of a Skip/Take reference directory, enforcing stable totals, no overshoot,
 * no early empty pages, no repeated identifiers, and echoed `skip` parity when present.
 */
export async function readPagedDirectory<T>(
  options: PagedDirectoryOptions<T>,
): Promise<{ items: T[]; sources: [Source, ...Source[]] }> {
  const { api, call, http, idOf, label, path, schema, take } = options;
  const items: T[] = [];
  const seen = new Set<string>();
  let firstSource: Source | undefined;
  const restSources: Source[] = [];
  let expectedTotal: number | undefined;

  for (;;) {
    const requestedSkip = items.length;
    const response = await http.get(call, api, path, schema, { Skip: requestedSkip, Take: take }, [
      'Skip',
      'Take',
    ]);
    const { items: rows, skip, totalResults } = response.data;
    if (skip !== undefined && skip !== requestedSkip) {
      throw contractMismatch(
        `${label} pagination skip ${skip} did not match requested ${requestedSkip}.`,
      );
    }
    expectedTotal ??= totalResults;
    if (totalResults !== expectedTotal) {
      throw contractMismatch(`${label} totalResults changed between pages.`);
    }
    if (items.length + rows.length > expectedTotal) {
      throw contractMismatch(`${label} pagination exceeded its advertised total.`);
    }
    if (rows.length === 0 && items.length < expectedTotal) {
      throw contractMismatch(`${label} pagination ended before its advertised total.`);
    }
    for (const row of rows) {
      const id = String(idOf(row));
      if (seen.has(id)) {
        throw contractMismatch(`${label} repeated identifier ${id}.`);
      }
      seen.add(id);
      items.push(row);
    }
    if (firstSource === undefined) firstSource = response.source;
    else restSources.push(response.source);
    if (items.length === expectedTotal) break;
  }

  return { items, sources: [firstSource, ...restSources] };
}
