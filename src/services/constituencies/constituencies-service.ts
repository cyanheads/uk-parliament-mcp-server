/**
 * @fileoverview Members API Location adapters: constituency search and detail, plus a seat's
 * representations and election results, each decided by the seat's own detail read.
 * @module services/constituencies/constituencies-service
 */
import { CompleteDirectoryCache } from '@/services/parliament-http/complete-directory-cache.js';
import {
  contractMismatch,
  getParliamentHttp,
  type ParliamentCall,
  type ParliamentHttpService,
} from '@/services/parliament-http/parliament-http-service.js';
import type { Source } from '@/services/parliament-http/parliament-models.js';
import {
  BrowseLocationRawSchema,
  type ConstituencyArea,
  ConstituencyItemRawSchema,
  type ConstituencyRecord,
  ConstituencySearchRawSchema,
  ElectionResultItemRawSchema,
  ElectionResultListRawSchema,
  type ElectionResultRecord,
  ENGLISH_REGIONS,
  NON_ENGLISH_NATIONS,
  RepresentationListRawSchema,
  type RepresentationRecord,
  toConstituencyRecord,
  toElectionResultRecord,
  toRepresentationRecord,
} from './constituency-models.js';

/** Largest page `/Constituency/Search` serves; a larger `take` still returns at most 20 rows. */
export const CONSTITUENCY_SEARCH_TAKE_MAX = 20;
const BASE = '/api/Location/Constituency';
const BROWSE_BASE = '/api/Location/Browse';
const NON_ENGLISH_SET = new Set<string>(NON_ENGLISH_NATIONS);

/** Current constituencies read from Browse for a nation or English region, unpaged. */
export interface ConstituencyBrowseResult {
  records: ConstituencyRecord[];
  source: Source;
}

/** One search page in source order, with the source's own match total. */
export interface ConstituencySearchPage {
  records: ConstituencyRecord[];
  /**
   * Source match basis as sent: `Constituency` (name), `FullPostcode` or `PartialPostcode` (the seats
   * a postcode or district falls in), `Other` (no query) or `None`.
   */
  resultType: string | null | undefined;
  source: Source;
  total: number;
}
/** A constituency read from `/Constituency/{id}`. */
export interface ConstituencyDetail {
  record: ConstituencyRecord;
  source: Source;
}
/** A known seat and one whole source list, in source order; `source` is the list request. */
export interface ConstituencyCollection<T> {
  constituency: ConstituencyDetail;
  records: T[];
  source: Source;
}
/** A known seat and its selected election; `result` is undefined when the source has none for it. */
export interface ConstituencyElectionResult {
  constituency: ConstituencyDetail;
  result: { record: ElectionResultRecord; source: Source } | undefined;
}

/** A representation period's `membershipFromId`, when the source sends one, must name this seat. */
function assertSeat(seat: number | null | undefined, constituencyId: number): void {
  if (typeof seat === 'number' && seat !== constituencyId)
    throw contractMismatch(
      `Members API listed a representation of constituency ${seat} under constituency ${constituencyId}.`,
    );
}

/**
 * Location routes over one caller-owned call. Seat-scoped reads run the detail request beside the
 * selected one, and only the detail decides whether the seat exists: the list routes answer an
 * unknown ID with an empty 200, and the result route's 404 does not say which part is missing.
 */
export class ConstituenciesService {
  private readonly http: ParliamentHttpService;
  private readonly directories = new CompleteDirectoryCache<
    ConstituencyArea,
    ConstituencyBrowseResult
  >();
  constructor(http: ParliamentHttpService) {
    this.http = http;
  }

  /**
   * Current constituencies whose name contains `query`, or that a postcode or postcode district falls
   * in; an omitted query lists every current seat.
   */
  async search(
    call: ParliamentCall,
    query: string | undefined,
    skip: number,
    take: number,
  ): Promise<ConstituencySearchPage> {
    const response = await this.http.get(
      call,
      'members',
      `${BASE}/Search`,
      ConstituencySearchRawSchema,
      { searchText: query, skip, take },
      ['searchText', 'skip', 'take'],
    );
    const { items, totalResults, resultType } = response.data;
    if (!items) throw contractMismatch('Members API returned no constituency search rows.');
    const records = items.map(({ value, links }) => {
      if (!value)
        throw contractMismatch('Members API returned a constituency search row with no value.');
      assertSeat(value.currentRepresentation?.representation?.membershipFromId, value.id);
      return toConstituencyRecord(value, links);
    });
    return { records, total: totalResults, resultType, source: response.source };
  }

  /**
   * Current constituencies within a UK nation or English region from `/api/Location/Browse`.
   * England expands `/Country/England` across its nine `/Region/{name}` routes and sorts
   * deterministically by `name` (tie-break `constituencyId`).
   */
  browse(call: ParliamentCall, area: ConstituencyArea): Promise<ConstituencyBrowseResult> {
    return this.directories.read(area, call.signal, () => this.readBrowse(call, area));
  }

  private async readBrowse(
    call: ParliamentCall,
    area: ConstituencyArea,
  ): Promise<ConstituencyBrowseResult> {
    const readChildren = async (
      kind: 'Country' | 'Region',
      name: string,
      expectedType: 'Constituency' | 'Region',
    ) => {
      const response = await this.http.get(
        call,
        'members',
        `${BROWSE_BASE}/${kind}/${encodeURIComponent(name)}`,
        BrowseLocationRawSchema,
      );
      const children = response.data.value?.childContexts;
      if (!children)
        throw contractMismatch(`Members API returned no childContexts for ${kind} ${name}.`);
      for (const child of children)
        if (child.typeName !== expectedType)
          throw contractMismatch(
            `Members API returned unexpected child typeName ${JSON.stringify(child.typeName)} under ${kind} ${name}; expected ${expectedType}.`,
          );
      return { children, source: response.source };
    };
    const toBrowseRow = (
      child: { id: number; name?: string | null | undefined },
      country: string,
      region: string | null,
    ): ConstituencyRecord => ({
      constituencyId: String(child.id),
      ...(child.name !== undefined ? { name: child.name } : {}),
      country,
      region,
    });
    if (NON_ENGLISH_SET.has(area)) {
      const { children, source } = await readChildren('Country', area, 'Constituency');
      return { records: children.map((child) => toBrowseRow(child, area, null)), source };
    }
    if (area !== 'England') {
      const { children, source } = await readChildren('Region', area, 'Constituency');
      return { records: children.map((child) => toBrowseRow(child, 'England', area)), source };
    }
    const { children: regions, source } = await readChildren('Country', 'England', 'Region');
    const regionNames = regions.map((region) => {
      if (!region.name?.trim())
        throw contractMismatch('Members API returned an English region with no name.');
      return region.name;
    });
    const availableRegions = new Set(regionNames);
    if (
      regionNames.length !== ENGLISH_REGIONS.length ||
      ENGLISH_REGIONS.some((region) => !availableRegions.has(region))
    )
      throw contractMismatch('Members API did not return all nine English regions.');
    const perRegion = await Promise.all(
      regionNames.map(async (regionName) => {
        const { children } = await readChildren('Region', regionName, 'Constituency');
        return children.map((child) => toBrowseRow(child, 'England', regionName));
      }),
    );
    const records = perRegion.flat().sort((a, b) => {
      const byName = (a.name ?? '').localeCompare(b.name ?? '', 'en');
      return byName !== 0
        ? byName
        : a.constituencyId.localeCompare(b.constituencyId, 'en', { numeric: true });
    });
    if (new Set(records.map((record) => record.constituencyId)).size !== records.length)
      throw contractMismatch(
        'Members API returned duplicate constituencies across English regions.',
      );
    return { records, source };
  }

  /** Undefined only for the source's 404; any answer for another seat is a contract mismatch. */
  async detail(
    call: ParliamentCall,
    constituencyId: string,
  ): Promise<ConstituencyDetail | undefined> {
    const response = await this.http.find(
      call,
      'members',
      `${BASE}/${constituencyId}`,
      ConstituencyItemRawSchema,
    );
    if (!response) return;
    const { value, links } = response.data;
    const requested = Number(constituencyId);
    if (!value)
      throw contractMismatch(`Members API returned no record for constituency ${constituencyId}.`);
    if (value.id !== requested)
      throw contractMismatch(
        `Members API answered constituency ${constituencyId} with constituency ${value.id}.`,
      );
    assertSeat(value.currentRepresentation?.representation?.membershipFromId, requested);
    return { record: toConstituencyRecord(value, links), source: response.source };
  }

  /** Every membership period, newest first as the source lists them; a member can repeat. */
  async representations(
    call: ParliamentCall,
    constituencyId: string,
  ): Promise<ConstituencyCollection<RepresentationRecord> | undefined> {
    const read = await this.withSeat(call, constituencyId, () =>
      this.http.get(
        call,
        'members',
        `${BASE}/${constituencyId}/Representations`,
        RepresentationListRawSchema,
      ),
    );
    if (!read) return;
    const rows = read.response.data.value;
    if (!rows)
      throw contractMismatch(
        `Members API returned no representation list for constituency ${constituencyId}.`,
      );
    for (const row of rows)
      assertSeat(row.representation?.membershipFromId, Number(constituencyId));
    return {
      constituency: read.constituency,
      records: rows.map(toRepresentationRecord),
      source: read.response.source,
    };
  }

  /** Every recorded election; rows omit `candidates`, which `electionResult` serves. */
  async electionResults(
    call: ParliamentCall,
    constituencyId: string,
  ): Promise<ConstituencyCollection<ElectionResultRecord> | undefined> {
    const read = await this.withSeat(call, constituencyId, () =>
      this.http.get(
        call,
        'members',
        `${BASE}/${constituencyId}/ElectionResults`,
        ElectionResultListRawSchema,
      ),
    );
    if (!read) return;
    const rows = read.response.data.value;
    if (!rows)
      throw contractMismatch(
        `Members API returned no election result list for constituency ${constituencyId}.`,
      );
    // The route sends candidates empty; any it does send stay out of the rows, as the output contract says.
    const records = rows.map(({ candidates: _candidates, ...row }) => toElectionResultRecord(row));
    return { constituency: read.constituency, records, source: read.response.source };
  }

  /** One election with its candidates; an omitted `electionId` reads the seat's latest result. */
  async electionResult(
    call: ParliamentCall,
    constituencyId: string,
    electionId: string | undefined,
  ): Promise<ConstituencyElectionResult | undefined> {
    const read = await this.withSeat(call, constituencyId, () =>
      this.http.find(
        call,
        'members',
        `${BASE}/${constituencyId}/ElectionResult/${electionId ?? 'Latest'}`,
        ElectionResultItemRawSchema,
      ),
    );
    if (!read) return;
    if (!read.response) return { constituency: read.constituency, result: undefined };
    const { value } = read.response.data;
    if (!value)
      throw contractMismatch(
        `Members API returned no election result record for constituency ${constituencyId}.`,
      );
    if (electionId !== undefined && value.electionId !== Number(electionId))
      throw contractMismatch(
        `Members API answered election ${electionId} for constituency ${constituencyId} with election ${value.electionId}.`,
      );
    return {
      constituency: read.constituency,
      result: { record: toElectionResultRecord(value), source: read.response.source },
    };
  }

  /**
   * Start the detail read, then the selected read beside it, and settle both. A missing seat wins
   * over any outcome of the selected read; otherwise the detail's failure, then the selected one's.
   */
  private async withSeat<T>(
    call: ParliamentCall,
    constituencyId: string,
    selected: () => Promise<T>,
  ): Promise<{ constituency: ConstituencyDetail; response: T } | undefined> {
    const [seat, response] = await Promise.allSettled([
      this.detail(call, constituencyId),
      selected(),
    ]);
    if (seat.status === 'rejected') throw seat.reason;
    if (!seat.value) return;
    if (response.status === 'rejected') throw response.reason;
    return { constituency: seat.value, response: response.value };
  }
}

let service: ConstituenciesService | undefined;
/** Initialize after the shared transport in createApp.setup. */
export function initConstituencies(http: ParliamentHttpService = getParliamentHttp()): void {
  service = new ConstituenciesService(http);
}
/** Access after setup; tests can instantiate ConstituenciesService directly. */
export function getConstituencies(): ConstituenciesService {
  if (!service)
    throw new Error('Constituencies service not initialized; call initConstituencies in setup.');
  return service;
}
/** Drop the process-local accessor; the shared transport owns teardown resources. */
export function disposeConstituencies(): void {
  service = undefined;
}
