<div align="center">
  <h1>@cyanheads/uk-parliament-mcp-server</h1>
  <p><b>Search UK Parliament bills, members, constituencies, votes, Hansard, written questions, ministerial statements, and committees via MCP. STDIO or Streamable HTTP.</b>
  <div>12 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.4.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/uk-parliament-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.4.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/uk-parliament-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/uk-parliament-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/uk-parliament-mcp-server/releases/latest/download/uk-parliament-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22uk-parliament-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fuk-parliament-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://uk-parliament.caseyjhand.com/mcp](https://uk-parliament.caseyjhand.com/mcp)

</div>

---

## Overview

Westminster records from the official UK Parliament Bills, Members, Commons and Lords Votes, Hansard, Written Questions and Statements, Committees, and Register of Interests APIs. Search parliamentary business, retrieve selected records and source links, and trace members, constituencies, bills, votes, answers, statements, committee publications, and Commons registered interests across their distinct identifiers. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above; no API key is required.

### Tools

| Tool | Description |
|:---|:---|
| `ukparl_lookup_reference` | Resolve filter IDs, identifier namespaces, and historical coverage guidance |
| `ukparl_search_bills` | Search and order bill summaries by title, House, session, sponsor, department, stage, type, and status |
| `ukparl_get_bill` | Retrieve bill details, stages, publications, amendments, and ping-pong motions |
| `ukparl_search_members` | Find current and former MPs and peers, including dated membership searches |
| `ukparl_get_member` | Retrieve profiles, roles, committee seats, official contacts, interests, and voting history |
| `ukparl_get_constituency` | Find current constituencies by name, postcode, or nation/region; read a seat's MPs and election results |
| `ukparl_search_divisions` | Search House-scoped divisions and member votes; inspect metadata, voters, and party totals |
| `ukparl_search_hansard` | Search spoken contributions and published Hansard corrections with complete source text where supplied |
| `ukparl_search_questions` | Search question and answer previews (including correction dates) or retrieve complete question details |
| `ukparl_search_statements` | Search written ministerial statement previews or retrieve complete statement details |
| `ukparl_get_committee` | Discover committees and business; retrieve memberships, publications, written/oral evidence metadata, and the evidence Html rendition |
| `ukparl_search_interests` | Search House of Commons registered financial interests in the latest or a selected published register edition |

## Capability reference

### `ukparl_lookup_reference` <sub>tool</sub>

- `topic`: `identifiers`, `coverage`, `bill_stages`, `bill_types`, `parties`, `departments`, `answering_bodies`, `publication_types`, `interest_categories`, or `registers`; live directories default to 10 rows, capped at 20, with optional `nameContains` AND-token filtering on named directories. The `registers` topic lists dated editions newest first (retaining each edition's official CSV and register/updates document `links`) and takes no name filter
- `house` is required only for `parties`; that directory covers active parties in the selected House, not every historical party. Static guides accept neither House nor name filters
- Identifier guidance distinguishes reference `stageId` from bill-specific `billStageId`, House-scoped division IDs, Questions API IDs from UINs, committee person IDs from Members API IDs, `constituencyId` (each boundary set has its own) from `electionId`, `publicationTypeId` from `publicationId`, and `interestId` / `categoryId`
- `departments` IDs feed `ukparl_search_bills.departmentId` (distinct from `answering_bodies` for questions and statements), `publication_types` feeds `ukparl_get_committee` `publicationTypeIds`, and `interest_categories` lists House of Commons categories for `ukparl_search_interests`

---

### `ukparl_search_bills` <sub>tool</sub>

- Optional `query`, current `house`, `originatingHouse`, `sessionId`, `memberId`, `departmentId`, `stageIds` (up to 49 entries), and `billTypeIds` (up to 20 entries). Defaults to 10 bills, capped at 1,800
- `sortOrder`: `TitleAscending`, `TitleDescending`, `DateUpdatedAscending`, or `DateUpdatedDescending`; omission preserves source ordering. Optional `isDefeated` and `isWithdrawn` accept true or false. `inAmendableStage: true` restricts to amendable stages; false is the same as omitting it
- Results are `detailLevel: "summary"` with `billId`; one payload `source` covers the request, and `page` carries collection continuation. No current-session scope is inferred. Resolve reference filters with `ukparl_lookup_reference`

---

### `ukparl_get_bill` <sub>tool</sub>

- Required `billId`; `section` defaults to `overview`, or selects `stages`, `stage`, `publications`, `amendments`, `amendment`, `motions`, or `motion`. Collections default to 20 records, capped at 800
- Stage, amendment, and motion selections require the bill-specific `billStageId` from `stages`; singular amendment/motion retrieval also needs `itemId` from the parent collection (`amendmentId` for amendments, `motion.id` for motions). Amendment/motion lists are summaries; singular selectors retrieve complete text
- Only `section: "amendments"` accepts `amendmentNumber` (a string retaining letter suffixes), official `decision`, and sponsoring `memberId` filters. Filters apply before source pagination; singular retrieval still uses `itemId`. `NotCalled`, `NegativedOnDivision`, and `AgreedOnDivision` apply to Commons stages only — when upstream ignores a non-`All` `decision` filter on a Lords stage, returns an empty page (`items: []`, `total: 0`) with an ignored-filter notice
- Missing entities return `found: false` with `guidance`. `section: "publications"` derives `legislationHandoff` (`authoritative_link`, `not_enacted`, or `unavailable`) from the bill's published documents; only supplied legislation.gov.uk links establish a statute handoff
- Overview reads metadata only. Unless `isAct` is explicitly false, its `unavailable` handoff explains that publications remain unchecked; repeat with the same `billId` and `section: "publications"` to discover statute links

---

### `ukparl_search_members` <sub>tool</sub>

- Optional `name`, `constituency` (location text: constituency name or postcode), `partyId`, and `house`; `currentOnly` defaults to `false`, including current and former members. Defaults to 10 rows, capped at 20
- `constituency` matches each member's latest seat, not seat history: a seat's earlier MPs whose latest seat is another or an abolished seat, or the Lords, are absent, with or without `currentOnly`. `ukparl_get_constituency` `mode: "representations"` lists a seat's MPs
- `asOf` queries historical candidate name matches on a real `YYYY-MM-DD` date and accepts `name`, pagination, and `currentOnly: false` alongside it; the source returns `latestParty`, `latestHouseMembership`, and the display name as they stood on that date, not the member's current values. `totalCount` and `page.total` count candidates, and each row carries `asOfMembership: "confirmed" | "unconfirmed"` — verify unconfirmed rows with `ukparl_get_member` `section: "roles"`, `category: "houseMemberships"`
- Summary hits carry `memberId` for `ukparl_get_member`; the payload carries one `source` and the `page`. Unknown source fields remain absent or null

---

### `ukparl_get_member` <sub>tool</sub>

- Required `memberId`; `section`: `profile` (default), `roles`, `committee_seats`, `contact`, `interests`, or `voting`. Roles without `category` returns an availability outline; select a returned category for whole role periods
- `house` is required for interests and voting, and omitted elsewhere. Local histories default to 20 rows, capped at 50; voting reads native 20-row pages sliced locally to `limit` (default 20, cap 20)
- `found` and `guidance` distinguish missing members and unavailable source collections. Interest trees and committee relationships retain source pointers; voting preserves recorded lobby and teller facts without inferring abstention or lifetime participation
- A roles `representations` or `electionsContested` row carries decimal-string `constituencyId` (alongside `value.id`) for `ukparl_get_constituency`

---

### `ukparl_get_constituency` <sub>tool</sub>

- `mode: "search"` (default) accepts optional `query` (part of a current seat name or a postcode; `resultType` reports how the source matched it), optional `area` (exclusive with `query`; 4 UK nations + 9 English regions, paged locally; `England` fans out across its 9 regions sorted by name; area rows return `{ constituencyId, name, country, region }` and omit detail fields — use `mode: "detail"` for dates and current MP), or neither to list all 650 current seats. Defaults to 10 rows. Area browse can return up to 650 seats from a directory cached for one hour; other constituency searches and seat histories return up to 20. Over-cap limits clamp with a notice and `requestedLimit` (or reject when `UKPARL_CLAMP_LIMITS=false`)
- The other modes require `constituencyId`: `detail`; `representations`, membership periods with `memberId` for `ukparl_get_member` (a member can repeat); `election_results`, a seat's elections without candidates; `election_result`, one election with its candidates, the latest unless `electionId` from `election_results` is set
- Each boundary set has its own `constituencyId` (Bath is 3895 since 2024 and 3308 before). Search covers current seats only: an abolished seat's ID is the `constituencyId` on a `ukparl_get_member` roles `representations` or `electionsContested` row
- `turnout` counts valid votes, not a percentage; `voteShare` is a fraction of 1. Candidate `memberId` is null in the source, winners included, so reach winners through `representations`. Older seats have partial coverage: an empty list never means no MP or election
- An unknown `constituencyId` returns `found: false` with `guidance`; a known seat without the requested election returns `found: true`, no record, and `guidance` naming `mode: "election_results"`

---

### `ukparl_search_divisions` <sub>tool</sub>

- Required `house`: `commons` or `lords`; `mode`: `search` (default), `detail`, `voters`, or `party_totals`. Search accepts `query`, `memberId`, and inclusive `startDate` / `endDate`; defaults to 5 divisions, capped at 24 for Commons and 10 for Lords
- Other modes require a `divisionId` from the same House. Voters default to 20 rows, capped at 1000, with exact source `party` labels and `lobby`: Commons `aye`, `no`, `not_recorded`; Lords `content`, `not_content`
- Detail preserves headline counts and teller identities; `partyTotals` counts listed non-tellers and tellers separately. `not_recorded` is the source list, never an abstention claim; member searches include teller participation
- Search with `memberId` returns `memberVote: { memberId, lobby, wasTeller }` on each result using the House's recorded lobby; when a Commons member voted in both lobbies, `memberVote` is omitted and `memberLobbies: ["aye", "no"]` is emitted with a notice. A missing result does not imply abstention
- A first search page adds `totalCount` from the official House count when available; when it is not, a notice says why and `page.nextCursor` still pages while `hasMore` is true. Voters report their roster total

---

### `ukparl_search_hansard` <sub>tool</sub>

- Optional `contributionKind` (`spoken` default, or `corrections` for published Hansard corrections), `query`, `memberId`, `house`, inclusive `startDate` / `endDate`, numeric `debateSectionId`, `sectionOrder`, and `sortOrder`; defaults to 5 contributions, capped at 100. Dates are `YYYY-MM-DD`, with no inferred window. Query `contributionKind: "corrections"` directly when checking corrections, since `Spoken.json` can report `correctionsResultCount: 0` on topic queries
- `sortOrder`: `SittingDateDesc` (newest sitting first, the source default) or `SittingDateAsc`; text searches (`query`) order by `rank` descending within a sitting date. Within a `debateSectionId` without `query`, source order is reverse speaking order unless `sectionOrder: "speaking"` (ascending `orderInDebateSection`, incompatible with `query`); `sectionOrder` (`speaking` or `source`) requires `debateSectionId` and works for both spoken contributions and corrections
- `detailLevel: "complete"` carries full source contribution text, including HTML; `summary` means the source supplied only a preview. Section filtering does not establish a complete debate transcript
- `coverage` reports historical limitations, including the 2004–2006 website warning; empty results do not prove no debate occurred. Narrow date windows after timeouts; use `ukparl_lookup_reference` with `topic: "coverage"` for archive guidance

---

### `ukparl_search_questions` <sub>tool</sub>

- `mode: "search"` (default) accepts `query`, `uin`, asking-member `memberId`, `answeringMemberId`, `house`, up to 51 `answeringBodyIds`, `answered`, and inclusive `tabledFrom` / `tabledTo` / `answeredFrom` / `answeredTo` / `correctedFrom` / `correctedTo` dates (`YYYY-MM-DD`; correction dates filter independently of answer dates). Defaults to 10 previews, capped at 500
- Space-separated `query` terms match any term (OR; boolean `AND` unsupported); wrap a phrase in double quotes (`"..."`) for an exact match. Multi-term unquoted or partially-quoted queries append an OR notice
- Search includes all sessions and withdrawn questions. Omitted `answered` includes either state. A holding reply counts as answered and can match answer-date filters. `mode: "detail"` takes a returned `questionId` alone for complete question/answer HTML, corrections, and attachment metadata; a UIN is not a `questionId`
- `uin` retains leading zeros and normalizes the `HL` prefix. Without dates, reused UINs can return candidates across sessions; combine `tabledFrom` / `tabledTo` and House filters to narrow them, then retrieve a returned `questionId`
- Results distinguish `detailLevel: "summary"` from `"complete"`; detail misses return `found: false` with `guidance`. Attachments are links and metadata, not downloaded files

---

### `ukparl_search_statements` <sub>tool</sub>

- `mode: "search"` (default) accepts `query`, `uin`, making-minister `memberId`, `house`, up to 51 `answeringBodyIds`, and inclusive `madeFrom` / `madeTo` dates (`YYYY-MM-DD`). Defaults to 10 previews, capped at 1,250; search covers all sessions
- Space-separated `query` terms match any term (OR; boolean `AND` unsupported); wrap a phrase in double quotes (`"..."`) for an exact match. Multi-term unquoted or partially-quoted queries append an OR notice
- `mode: "detail"` takes a returned `statementId` alone for the complete HTML, attachment metadata, and linked statements; a UIN is not a `statementId`. UINs such as `HLWS419` are reused across sessions, so combine `uin` with `madeFrom` / `madeTo`
- A `linkedStatements` entry with `linkType: "CorrectedAnswer"` carries a `questionId` for `ukparl_search_questions` `mode: "detail"`, not a `statementId`. `noticeNumber` is present for Commons statements only
- Results distinguish `detailLevel: "summary"` (plain-text preview) from `"complete"`; detail misses return `found: false` with `guidance`. Attachments are links and metadata, not downloaded files

---

### `ukparl_get_committee` <sub>tool</sub>

- `mode: "search"` (default) accepts `query`, `house` (`commons`, `lords`, `joint`), and `status: Current|Former|All`. `detail` and `members` require `committeeId`. Both `inquiries` and `publications` accept it for a committee-specific search or can search across committees. Every collection mode defaults to 10 records, capped at 400 (`search`), 800 (`members`), 550 (`inquiries`), 250 (`publications`), 400 (`evidence` written), and 200 (`evidence` oral)
- `inquiry` requires `businessId`; `publication` requires `publicationId`. `businessId` can also filter publications. `membership` selects `all` (default), `current`, or `former` in members mode; `query` in inquiries/publications requires at least two characters
- `inquiries` accepts `status: Open|Closed`, `acceptingEvidence`, inclusive `openedFrom` / `openedTo` dates, and `sortOrder: DateOpenedNewest|DateOpenedOldest|PublicationDateAscending|PublicationDateDescending`. `acceptingEvidence: true` restricts to accepting businesses; false is the same as omitting it. All business types remain labelled by `isInquiry`
- `publications` accepts repeated `publicationTypeIds` (resolved via `ukparl_lookup_reference` `topic: "publication_types"`), inclusive `publishedFrom` / `publishedTo` dates, and `sortOrder: PublicationDateAscending|PublicationDateDescending|ResponseDateAscending|ResponseDateDescending`. Omitted filters preserve source defaults. Pagination deduplicates leading duplicate rows across raw upstream windows, and `page.total` reflects the source's raw `totalResults` (which can count duplicate join rows on short or deduplicated pages)
- `evidence` requires `businessId` and `evidenceType: written|oral`; `evidence_detail` and `evidence_document` require `evidenceId` and the same `evidenceType`. These IDs occupy separate written/oral namespaces. Records retain typed entities and `sourcePath` relationships, witnesses, organisations, dates, source state, and supplied document links. Publications remain separate reports, responses, and correspondence
- `evidence_document` returns the evidence record plus `documentHtml`, the published Html rendition decoded verbatim (no text extraction), and `documentSource` for that request. A record with no Html rendition, or a document 404, stays `found: true` with a notice. No other mode downloads a file
- Every file entity with a `fileDataFormat` carries `apiRoute`, a relative Committees API route that returns base64 JSON, not a public page; `url` stays as supplied, null when the source gives none. List items omit what every row repeats: committee-scoped publication items omit `committee`, and written-evidence items omit `committees` and `committeeBusiness`. The detail modes return them

---

### `ukparl_search_interests` <sub>tool</sub>

- Optional `categoryId` (from `ukparl_lookup_reference` `topic: "interest_categories"`), `memberId`, and inclusive `registeredFrom` / `registeredTo` / `publishedFrom` / `publishedTo` / `updatedFrom` / `updatedTo` (`YYYY-MM-DD`, no implicit window; `updatedFrom`/`updatedTo` filter updates to older declarations); defaults to 10 records, capped at 20. No donor-name filter exists upstream — inspect returned `summary` and `fields`
- Scope: House of Commons only (House of Lords interests remain in `ukparl_get_member` `section: "interests"`, `house: "lords"`) and one published edition per search. Every search resolves and exposes `register: { id, publishedDate }` and `applied.registerId` / `applied.registerPublishedDate`, pinning default latest-edition continuations to that edition; pass `registerId` from `ukparl_lookup_reference` `topic: "registers"` for an earlier snapshot. Expired entries can survive in earlier editions
- Returns `detailLevel: "complete"` records identical to the singular interest endpoint; child employment payments (categories `1` and `2`) appear as top-level items carrying `parentInterestId`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

UK Parliament-specific:

- Keyless, read-only access to eight official Westminster API origins; devolved legislatures are outside scope
- Separate identifier namespaces and explicit source selections, with no inferred current session or date window
- Shared per-origin backpressure and a 45-second call deadline across related requests. An attempt may use all of the remaining budget; a transient failure retries at most twice, and only while the budget left after the wait covers an attempt as long as the one that failed
- Hansard coverage is source-specific: the archive starts on 22 November 1803, the Spoken API minimum date is unknown, and there is no automatic historical-archive fallback

Agent-friendly output:

- Provenance — source API, request URL, retrieval timestamp, and licence link accompany source records; `applied` reports effective selections and limits
- Whole-record pagination — `page.returned`, `hasMore`, and `nextCursor` describe actually emitted records, with `total` only when known. The caller's `limit` sets the page size (clamped to per-call caps with a notice and `requestedLimit` by default, or rejected before I/O when `UKPARL_CLAMP_LIMITS=false`); collection cursors resume at their offset under any `limit`, and member voting slices native 20-row pages locally to `limit` (cap 20)
- Lossless large records — `delivery: "full" | "outline" | "fragment"`; a record whose own JSON passes 24,000 UTF-8 bytes returns `contentPage` descriptors in replies that fit 24,000 bytes across both output surfaces, and repeating the original inputs plus each `contentCursor` reconstructs it exactly
- Compact JSON — content renders complete values as reversible JSON blocks with clickable source links. An outline entry's optional `jsonValue` is complete JSON text you can decode directly; its `contentCursor` still retrieves the same value. Fragment sizes adapt to the response budget; concatenate their JSON text before decoding
- Explicit recovery — `invalid_cursor` restarts a selection; `source_changed` restarts content retrieval after an upstream revision. An upstream 5xx is `http_server_error`, a spent call budget is `call_deadline_exceeded`, and data that fails its expected shape or contradicts its own totals is `upstream_contract_mismatch`; each tool's hint names its next step, including the narrower inputs that reduce upstream work where the tool has them. Search previews, missing records, and unavailable collections remain distinct
- Selector errors name each missing or incompatible field and its repair in deterministic order, before network requests; existing error reasons and recovery hints remain stable
- The `uk-parliament-guide` skill carries the identifier chains across Members, Constituencies, Bills, Votes, Hansard, Questions, Statements, Committees, and Commons Interests IDs, plus the gates for choosing a House, a member's past party, unrecorded votes, official counts, written versus spoken records, and Commons register editions; MCP clients read it as the resource `skill://uk-parliament-guide/SKILL.md`, and it ships in the npm package under `skills/`

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http uk-parliament-mcp-server https://uk-parliament.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add uk-parliament-mcp-server -- npx -y @cyanheads/uk-parliament-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "uk-parliament-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/uk-parliament-mcp-server"]
    }
  }
}
```

No API key is required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Initial HTTP server port; startup logs report the bound port after collision retries. | `3010` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP MCP endpoint. | `/mcp` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `UKPARL_CLAMP_LIMITS` | Clamp over-cap `limit` values with a notice, `ctx.log.info`, and the `ukparl.limit.clamped` counter (`true`), or advertise strict JSON Schema `maximum` values and reject over-cap values with `InvalidParams` before I/O (`false`). | `true` |

See [`.env.example`](./.env.example) for common framework and server-specific overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+) and internet access to the official Parliament APIs.

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/uk-parliament-mcp-server.git
  cd uk-parliament-mcp-server && bun install
  cp .env.example .env
  # edit .env for transport, logging, or authentication overrides as needed
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/uk-parliament-mcp-server:latest
```

The image defaults to HTTP transport, stateless sessions, and logs to `/var/log/uk-parliament-mcp-server`. For an MCP client using stdio, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/uk-parliament-mcp-server:latest"]`. Build locally with `docker build -t uk-parliament-mcp-server .`; `--build-arg OTEL_ENABLED=false` omits the optional OpenTelemetry peers.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/config` | Lazy server-specific environment configuration (`UKPARL_CLAMP_LIMITS`). |
| `src/mcp-server/tools/definitions` | Twelve tool definitions (`*.tool.ts`). |
| `src/services/parliament-http` | Fixed-origin transport, provenance, cursors, shared paged directory reader, answering-body filter check, and lossless content delivery. |
| `src/services/bills` | Bill search, scrutiny records, publications, and reference directories. |
| `src/services/members` | Member discovery, profiles, biographies, interests, and voting history. |
| `src/services/constituencies` | Constituency search, seat detail, representation history, and election results. |
| `src/services/divisions` | Commons/Lords division metadata, recorded voter collections, and the official search count. |
| `src/services/hansard` | Spoken contribution search and historical coverage metadata. |
| `src/services/questions` | Written question previews and complete question/answer records. |
| `src/services/statements` | Written ministerial statement previews and complete statement records. |
| `src/services/committees` | Committee business, memberships, publications, evidence metadata, and typed relationships. |
| `src/services/interests` | House of Commons Register of Interests search and category directory. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools and resources in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) for details.

Contains Parliamentary information licensed under the [Open Parliament Licence v3.0](https://www.parliament.uk/site-information/copyright-parliament/open-parliament-licence/) where applicable. Personal data, parliamentary marks, and third-party rights are excluded; preserve the source's notices and check rights before reusing excluded material. This software is independent and does not imply parliamentary endorsement.
