/**
 * @fileoverview Commons interests searches and cached category and register directories.
 * @module services/interests/interests-service
 */
import { invalidParams } from '@cyanheads/mcp-ts-core/errors';
import { CompleteDirectoryCache } from '@/services/parliament-http/complete-directory-cache.js';
import {
  contractMismatch,
  getParliamentHttp,
  type ParliamentCall,
  type ParliamentHttpService,
} from '@/services/parliament-http/parliament-http-service.js';
import type { Source } from '@/services/parliament-http/parliament-models.js';
import {
  type InterestCategoryReference,
  type InterestRecord,
  RawCategoriesPageSchema,
  RawInterestsPageSchema,
  type RawRegister,
  RawRegisterSchema,
  RawRegistersPageSchema,
  toCategoryReference,
  toInterestRecord,
} from './interests-models.js';

/** Upstream `/api/v1/Interests` enforces a hard `Take` maximum of 20. */
export const INTERESTS_PAGE_CAP = 20;
const CATEGORIES_TAKE = 50;
const REGISTERS_TAKE = 100;
const REGISTERS_PATH = '/api/v1/Registers';

/** Normalized cross-member interest search filters. */
export interface InterestsSearchInput {
  categoryId?: string | undefined;
  memberId?: string | undefined;
  publishedFrom?: string | undefined;
  publishedTo?: string | undefined;
  registeredFrom?: string | undefined;
  registeredTo?: string | undefined;
  registerId?: string | undefined;
}

/** Complete Commons interest categories directory and all request provenance. */
export interface InterestsCategoriesSet {
  items: InterestCategoryReference[];
  sources: [Source, ...Source[]];
}

/** Complete Commons edition directory and the requests that supplied it. */
interface InterestsRegistersSet {
  items: { id: string; publishedDate: string; type: 'Commons' }[];
  sources: [Source, ...Source[]];
}

/** Validated interests search page with normalized complete records and provenance. */
export interface InterestsSearchPage {
  items: InterestRecord[];
  source: Source;
  totalResults: number;
}

/** Source adapters for the official Commons Register of Interests API. */
export class InterestsService {
  private readonly http: ParliamentHttpService;
  private readonly categoryCache = new CompleteDirectoryCache<
    'categories',
    InterestsCategoriesSet
  >();
  private readonly registerCache = new CompleteDirectoryCache<'registers', InterestsRegistersSet>();

  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /**
   * Read the complete Commons interest categories directory.
   * Caches only completed validated results for 1 hour so callers never share abort signals.
   */
  categories(call: ParliamentCall): Promise<InterestsCategoriesSet> {
    return this.categoryCache.read('categories', call.signal, () => this.fetchCategories(call));
  }

  private async fetchCategories(call: ParliamentCall): Promise<InterestsCategoriesSet> {
    const fetchPage = (skip: number) =>
      this.http.get(
        call,
        'interests',
        '/api/v1/Categories',
        RawCategoriesPageSchema,
        { Skip: skip, Take: CATEGORIES_TAKE },
        ['Skip', 'Take'],
      );
    const items: InterestCategoryReference[] = [];
    let response = await fetchPage(0);
    const sources: [Source, ...Source[]] = [response.source];
    while (true) {
      const rows = response.data.items ?? [];
      if (!rows.length && items.length < response.data.totalResults) {
        throw contractMismatch('Interests category pagination ended before its advertised total.');
      }
      items.push(...rows.map(toCategoryReference));
      if (items.length >= response.data.totalResults) break;
      response = await fetchPage(items.length);
      sources.push(response.source);
    }
    return { items, sources };
  }

  /** Fetch the complete Commons edition directory, newest first, before caching for one hour. */
  registers(call: ParliamentCall): Promise<InterestsRegistersSet> {
    return this.registerCache.read('registers', call.signal, () => this.fetchRegisters(call));
  }

  private async fetchRegisters(call: ParliamentCall): Promise<InterestsRegistersSet> {
    const fetchPage = (skip: number) =>
      this.http.get(
        call,
        'interests',
        REGISTERS_PATH,
        RawRegistersPageSchema,
        { Skip: skip, Take: REGISTERS_TAKE },
        ['Skip', 'Take'],
      );
    const byId = new Map<number, RawRegister>();
    let response = await fetchPage(0);
    const sources: [Source, ...Source[]] = [response.source];
    const total = response.data.totalResults;
    while (true) {
      const { skip, totalResults, items } = response.data;
      const rows = items ?? [];
      if (skip !== byId.size || total !== totalResults || byId.size + rows.length > total)
        throw contractMismatch(
          'Interests register pages disagree with the requested offset or total.',
        );
      if (rows.length === 0 && byId.size < total)
        throw contractMismatch('Interests register pagination ended before its advertised total.');
      for (const row of rows) {
        if (byId.has(row.id))
          throw contractMismatch('Interests register pages repeated an edition ID.');
        byId.set(row.id, row);
      }
      if (byId.size === total) break;
      response = await fetchPage(byId.size);
      sources.push(response.source);
    }
    const items = [...byId.values()]
      .sort((a, b) => b.publishedDate.localeCompare(a.publishedDate) || b.id - a.id)
      .map(({ id, ...row }) => ({ id: String(id), ...row }));
    return { items, sources };
  }

  /** The interests search returns zero for both unknown editions and authentic empty selections. */
  private async assertRegisterExists(call: ParliamentCall, registerId: string): Promise<void> {
    const result = await this.http.find(
      call,
      'interests',
      `${REGISTERS_PATH}/${registerId}`,
      RawRegisterSchema,
    );
    if (!result)
      throw invalidParams(
        `registerId ${registerId} is not a published Commons edition; call ukparl_lookup_reference with topic=registers.`,
        { reason: 'unknown_reference_id' },
      );
    if (String(result.data.id) !== registerId)
      throw contractMismatch('Interests register detail returned a different edition ID.');
  }

  /**
   * Search published Commons interests in the selected edition or the latest snapshot.
   * Omits `ExpandChildInterests` so child payment categories (1, 2) return top-level items with `parentInterestId`.
   */
  async search(
    call: ParliamentCall,
    input: InterestsSearchInput,
    offset: number,
    take: number,
  ): Promise<InterestsSearchPage> {
    const clampedTake = Math.min(take, INTERESTS_PAGE_CAP);
    const response = await this.http.get(
      call,
      'interests',
      '/api/v1/Interests',
      RawInterestsPageSchema,
      {
        CategoryId: input.categoryId === undefined ? undefined : Number(input.categoryId),
        MemberId: input.memberId === undefined ? undefined : Number(input.memberId),
        RegisterId: input.registerId,
        RegisteredFrom: input.registeredFrom,
        RegisteredTo: input.registeredTo,
        PublishedFrom: input.publishedFrom,
        PublishedTo: input.publishedTo,
        Skip: offset,
        Take: clampedTake,
      },
      [
        'CategoryId',
        'MemberId',
        'RegisterId',
        'RegisteredFrom',
        'RegisteredTo',
        'PublishedFrom',
        'PublishedTo',
        'Skip',
        'Take',
      ],
    );
    const rawItems = response.data.items ?? [];
    if (
      rawItems.length > clampedTake ||
      (rawItems.length === 0 && offset < response.data.totalResults) ||
      (input.registerId !== undefined && response.data.totalResults === 0 && rawItems.length > 0)
    ) {
      throw contractMismatch(
        'Interests search page does not agree with its requested size or reported total.',
      );
    }
    if (input.registerId !== undefined && response.data.totalResults === 0)
      await this.assertRegisterExists(call, input.registerId);
    return {
      items: rawItems.map(toInterestRecord),
      source: response.source,
      totalResults: response.data.totalResults,
    };
  }
}

let service: InterestsService | undefined;

/** Initialize after the shared Parliament transport in `createApp.setup`. */
export function initInterests(http: ParliamentHttpService = getParliamentHttp()): void {
  service = new InterestsService(http);
}

/** Access the initialized Interests service. */
export function getInterestsService(): InterestsService {
  if (!service) throw new Error('Interests service not initialized; call initInterests in setup.');
  return service;
}

/** Release the service instance and its reference directories on teardown. */
export function disposeInterests(): void {
  service = undefined;
}
