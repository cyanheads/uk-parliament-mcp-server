/**
 * @fileoverview Commons interests searches and cached category and register directories.
 * @module services/interests/interests-service
 */
import { invalidParams } from '@cyanheads/mcp-ts-core/errors';
import { CompleteDirectoryCache } from '@/services/parliament-http/complete-directory-cache.js';
import { readPagedDirectory } from '@/services/parliament-http/paged-directory.js';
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
  type InterestsRegisterReference,
  RawCategoriesPageSchema,
  RawInterestsPageSchema,
  RawRegisterSchema,
  RawRegistersPageSchema,
  toCategoryReference,
  toInterestRecord,
  toRegisterReference,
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
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
}

/** Resolved Commons register edition metadata. */
export interface InterestsRegisterEdition {
  id: string;
  publishedDate: string;
}

/** Complete Commons interest categories directory and all request provenance. */
export interface InterestsCategoriesSet {
  items: InterestCategoryReference[];
  sources: [Source, ...Source[]];
}

/** Complete Commons edition directory and the requests that supplied it. */
interface InterestsRegistersSet {
  items: InterestsRegisterReference[];
  sources: [Source, ...Source[]];
}

/** Validated interests search page with normalized complete records, edition, and provenance. */
export interface InterestsSearchPage {
  items: InterestRecord[];
  register: InterestsRegisterEdition;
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
  private readonly editionCache = new CompleteDirectoryCache<string, InterestsRegisterEdition>();

  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /**
   * Read the complete Commons interest categories directory, refreshing once if a requested ID is
   * missing from a warm entry. Caches only completed validated results for 1 hour so callers never
   * share abort signals.
   */
  categories(
    call: ParliamentCall,
    requiredIds: readonly string[] = [],
  ): Promise<InterestsCategoriesSet> {
    return this.categoryCache.read(
      'categories',
      call.signal,
      () => this.fetchCategories(call),
      ({ items }) => requiredIds.every((id) => items.some((item) => item.id === id)),
    );
  }

  private async fetchCategories(call: ParliamentCall): Promise<InterestsCategoriesSet> {
    const { items, sources } = await readPagedDirectory({
      http: this.http,
      call,
      api: 'interests',
      path: '/api/v1/Categories',
      schema: RawCategoriesPageSchema,
      take: CATEGORIES_TAKE,
      idOf: (row) => row.id,
      label: 'Interests categories',
    });
    return {
      items: items.map(toCategoryReference),
      sources,
    };
  }

  /** Fetch the complete Commons edition directory, newest first, before caching for one hour. */
  registers(call: ParliamentCall): Promise<InterestsRegistersSet> {
    return this.registerCache.read('registers', call.signal, () => this.fetchRegisters(call));
  }

  private async fetchRegisters(call: ParliamentCall): Promise<InterestsRegistersSet> {
    const { items, sources } = await readPagedDirectory({
      http: this.http,
      call,
      api: 'interests',
      path: REGISTERS_PATH,
      schema: RawRegistersPageSchema,
      take: REGISTERS_TAKE,
      idOf: (row) => row.id,
      label: 'Interests registers',
    });
    return {
      items: items
        .toSorted((a, b) => b.publishedDate.localeCompare(a.publishedDate) || b.id - a.id)
        .map(toRegisterReference),
      sources,
    };
  }

  /** Fetch the newest Commons edition uncached so fresh default searches pick up new editions immediately. */
  async latestRegister(call: ParliamentCall): Promise<InterestsRegisterEdition> {
    const response = await this.http.get(
      call,
      'interests',
      REGISTERS_PATH,
      RawRegistersPageSchema,
      { Skip: 0, Take: 1 },
      ['Skip', 'Take'],
    );
    const { skip, items } = response.data;
    if (skip !== 0 || items.length > 1) {
      throw contractMismatch('Interests latest register lookup disagreed with its requested page.');
    }
    const [latest] = items;
    if (!latest) {
      throw contractMismatch(
        'Interests latest register lookup returned no published Commons edition.',
      );
    }
    return { id: String(latest.id), publishedDate: latest.publishedDate };
  }

  /** Resolve one explicit Commons edition ID using 1-hour caches before querying `/api/v1/Registers/{id}`. */
  async registerEdition(
    call: ParliamentCall,
    registerId: string,
  ): Promise<InterestsRegisterEdition> {
    call.signal.throwIfAborted();
    const cachedEdition = this.editionCache.peek(registerId);
    if (cachedEdition) return cachedEdition;
    const cachedDirectory = this.registerCache.peek('registers');
    const matched = cachedDirectory?.items.find((item) => item.id === registerId);
    if (matched) return { id: matched.id, publishedDate: matched.publishedDate };
    return await this.editionCache.read(registerId, call.signal, () =>
      this.fetchRegisterEdition(call, registerId),
    );
  }

  private async fetchRegisterEdition(
    call: ParliamentCall,
    registerId: string,
  ): Promise<InterestsRegisterEdition> {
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
    return { id: String(result.data.id), publishedDate: result.data.publishedDate };
  }

  /**
   * Search published Commons interests in the pinned, explicitly selected, or latest published edition.
   * Omits `ExpandChildInterests` so child payment categories (1, 2) return top-level items with `parentInterestId`.
   */
  async search(
    call: ParliamentCall,
    input: InterestsSearchInput,
    offset: number,
    take: number,
    pinnedEdition?: InterestsRegisterEdition,
  ): Promise<InterestsSearchPage> {
    if (input.categoryId !== undefined) {
      const directory = await this.categories(call, [input.categoryId]);
      if (!directory.items.some((item) => item.id === input.categoryId))
        throw invalidParams(
          `categoryId ${input.categoryId} is not a Commons interest category ID; call ukparl_lookup_reference with topic=interest_categories.`,
          { reason: 'unknown_reference_id' },
        );
    }
    const edition =
      pinnedEdition ??
      (input.registerId !== undefined
        ? await this.registerEdition(call, input.registerId)
        : await this.latestRegister(call));
    const clampedTake = Math.min(take, INTERESTS_PAGE_CAP);
    const response = await this.http.get(
      call,
      'interests',
      '/api/v1/Interests',
      RawInterestsPageSchema,
      {
        CategoryId: input.categoryId === undefined ? undefined : Number(input.categoryId),
        MemberId: input.memberId === undefined ? undefined : Number(input.memberId),
        RegisterId: edition.id,
        RegisteredFrom: input.registeredFrom,
        RegisteredTo: input.registeredTo,
        PublishedFrom: input.publishedFrom,
        PublishedTo: input.publishedTo,
        UpdatedFrom: input.updatedFrom,
        UpdatedTo: input.updatedTo,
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
        'UpdatedFrom',
        'UpdatedTo',
        'Skip',
        'Take',
      ],
    );
    const rawItems = response.data.items ?? [];
    if (
      rawItems.length > clampedTake ||
      (rawItems.length === 0 && offset < response.data.totalResults) ||
      (response.data.totalResults === 0 && rawItems.length > 0)
    ) {
      throw contractMismatch(
        'Interests search page does not agree with its requested size or reported total.',
      );
    }
    return {
      items: rawItems.map(toInterestRecord),
      register: edition,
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
