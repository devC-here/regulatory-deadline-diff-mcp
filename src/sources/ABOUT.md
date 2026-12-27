# `track1-direct-cash/apify-actors/regulatory-deadline-diff-mcp/src/sources` — Federal API Source Clients

## Purpose & Role

Polite rate-limited openFDA and SEC EDGAR API fetchers.

## Core Files & Key Symbols

| File | Size | Lines | Key Symbols / Summary |
| :--- | ---: | ---: | :--- |
| `openfda.mjs` | 10.6 KB | 318 | Exports: `clampLimit`, `clampDaysBack`, `formatFdaYmd`, `parseFdaDate`, `buildDateWindow`, `normalize510kRecord`, `normalizeRecallRecord`, `normalizeApprovalRecords`, `fetchFda510k`, `fetchFdaRecalls`... |
| `sec-edgar.mjs` | 11.2 KB | 334 | Exports: `validateSecUserAgent`, `normalizeCik`, `normalizeCikList`, `normalizeForms`, `parseSecItems`, `labelSecItems`, `buildEdgarFilingUrl`, `extractSecFilingsFromSubmission`, `fetchSecFilings`, `SEC_SUBMISSIONS_BASE_URL`... |

## Governing `AGENTS.md` Rules

- See [`../../../../../AGENTS.md`](../../../../../AGENTS.md).
