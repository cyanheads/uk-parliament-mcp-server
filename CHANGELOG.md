# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-12-20

Fix Hansard corrections notices and empty-token queries, diacritic and typographic punctuation matching, blank optional booleans, and UKPARL_CLAMP_LIMITS=false error reasons; validate categoryId and publicationTypeIds, echo constituency selectors in applied, and adopt mcp-ts-core ^0.13.27.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-12-13

Add Hansard corrections, written question correction-date and interest update-date filters, Commons register edition pinning, raised filter and page caps with UKPARL_CLAMP_LIMITS, and fixes for publication cursors, register links, dual-lobby votes, historical members, and voting limits.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-12-10

Search dated Commons register editions and publications across committees, and retrieve larger voter roster pages.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-12-05

Adds ukparl_search_interests for the Commons Register of Interests, constituency area browse, Hansard speaking-order section paging, decimal-string join keys, reference topics, opt-in usage reports, and Bills/Questions/Statements fixes.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-11-28 · ⚠️ Breaking

A new ukparl_get_constituency tool for seats, their MPs and election results; every upstream failure now carries a typed reason; ukparl_search_questions IDs become decimal strings; ukparl_search_divisions first pages report the official total.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-11-15 · ⚠️ Breaking

Written ministerial statements search, limit-sized pages, shared output schemas that shrink tools/list from 354,951 B to 267,492 B, and a published agent skill. Removes per-item fields every page repeated and replaces attempt_timeout with a 45 s call deadline.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-10-25

Retrieve committee evidence and filter Parliament records with lossless compact delivery.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-10-25

Nine read-only tools for Westminster research through official UK Parliament APIs.
