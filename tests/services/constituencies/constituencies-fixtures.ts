/**
 * @fileoverview Captured Members API Location responses and the injected network boundary.
 * @module tests/services/constituencies/constituencies-fixtures
 */
import { initConstituencies } from '@/services/constituencies/constituencies-service.js';
import {
  getParliamentHttp,
  initParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import browseCaptures from './members-browse-captures.json' with { type: 'json' };
import captures from './members-location-captures.json' with { type: 'json' };

/**
 * Status and body of real responses from members-api.parliament.uk, captured 2026-11-28 and keyed by
 * request path and query. The query-less search page (skip=640) and the BA1 postcode-district page
 * each keep the first two of their ten rows.
 */
type Captures = typeof captures;
type BrowseCaptures = typeof browseCaptures;
/** A captured request path and query. */
export type CaptureRoute = keyof Captures;
/** A captured Browse request path. */
export type BrowseCaptureRoute = keyof BrowseCaptures;
/** A routed response: a capture, or a test's own status and body. */
export interface RoutedResponse {
  body?: unknown;
  status: number;
}

/** A fresh, mutable copy of one captured body. */
export function capture<R extends CaptureRoute>(route: R): Captures[R]['body'] {
  return structuredClone(captures[route].body);
}

/** A fresh, mutable copy of one captured Browse body. */
export function browseCapture<R extends BrowseCaptureRoute>(route: R): BrowseCaptures[R]['body'] {
  return structuredClone(browseCaptures[route].body);
}

/**
 * Install the real transport and service, replacing only the HTTP exchange. `overrides` replace or add
 * routes; any other unrouted request fails the test.
 */
export function installConstituencies(overrides: Record<string, RoutedResponse> = {}): URL[] {
  const requests: URL[] = [];
  const routes = new Map<string, RoutedResponse>([
    ...Object.entries(captures),
    ...Object.entries(browseCaptures),
    ...Object.entries(overrides),
  ]);
  initParliamentHttp({
    exchange: async (url) => {
      requests.push(new URL(url));
      const routed = routes.get(`${url.pathname}${url.search}`);
      if (!routed) throw new Error(`No captured response for ${url.pathname}${url.search}`);
      return Response.json(routed.body ?? null, { status: routed.status });
    },
  });
  initConstituencies(getParliamentHttp());
  return requests;
}
