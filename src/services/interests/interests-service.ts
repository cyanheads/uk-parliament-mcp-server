/**
 * @fileoverview House of Commons Register of Interests API adapters and bounded category cache.
 * @module services/interests/interests-service
 */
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
  toCategoryReference,
  toInterestRecord,
} from './interests-models.js';

/** Upstream `/api/v1/Interests` enforces a hard `Take` maximum of 20. */
export const INTERESTS_PAGE_CAP = 20;
const CATEGORIES_TAKE = 50;
const CATEGORIES_CACHE_TTL_MS = 60 * 60 * 1000;

/** Normalized cross-member interest search filters. */
export interface InterestsSearchInput {
  categoryId?: string | undefined;
  memberId?: string | undefined;
  publishedFrom?: string | undefined;
  publishedTo?: string | undefined;
  registeredFrom?: string | undefined;
  registeredTo?: string | undefined;
}

/** Complete Commons interest categories directory and all request provenance. */
export interface InterestsCategoriesSet {
  items: InterestCategoryReference[];
  sources: [Source, ...Source[]];
}

/** Validated interests search page with normalized complete records and provenance. */
export interface InterestsSearchPage {
  items: InterestRecord[];
  source: Source;
  totalResults: number;
}

/** Source adapters for `https://interests-api.parliament.uk` (Commons latest published snapshot). */
export class InterestsService {
  private readonly http: ParliamentHttpService;
  private cachedCategories: { expiresAt: number; result: InterestsCategoriesSet } | undefined;

  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /**
   * Read the complete Commons interest categories directory.
   * Caches only completed validated results for 1 hour so callers never share abort signals.
   */
  async categories(call: ParliamentCall): Promise<InterestsCategoriesSet> {
    call.signal.throwIfAborted();
    if (this.cachedCategories && Date.now() < this.cachedCategories.expiresAt) {
      return {
        items: [...this.cachedCategories.result.items],
        sources: [...this.cachedCategories.result.sources] as [Source, ...Source[]],
      };
    }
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
    const result: InterestsCategoriesSet = { items, sources };
    this.cachedCategories = { result, expiresAt: Date.now() + CATEGORIES_CACHE_TTL_MS };
    return {
      items: [...items],
      sources: [...sources] as [Source, ...Source[]],
    };
  }

  /**
   * Search published Commons interests in the latest register snapshot.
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
      (rawItems.length === 0 && offset < response.data.totalResults)
    ) {
      throw contractMismatch(
        'Interests search page does not agree with its requested size or reported total.',
      );
    }
    return {
      items: rawItems.map(toInterestRecord),
      source: response.source,
      totalResults: response.data.totalResults,
    };
  }

  /** Clear the in-memory category cache on teardown or test isolation. */
  clearCache(): void {
    this.cachedCategories = undefined;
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

/** Dispose the service instance and clear its category cache on teardown. */
export function disposeInterests(): void {
  service?.clearCache();
  service = undefined;
}
