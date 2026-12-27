# `track1-direct-cash/apify-actors/regulatory-deadline-diff-mcp/src` — Actor Source Modules

## Purpose & Role

HTTP-light ESM runtime, Apify adapter, MCP server, SSRF/HTTP guards, and core service logic.

## Key Subfolders

| Subfolder | Role / Contents |
| :--- | :--- |
| `sources/` | `openfda.mjs`, `sec-edgar.mjs` |

## Core Files & Key Symbols

| File | Size | Lines | Key Symbols / Summary |
| :--- | ---: | ---: | :--- |
| `apify-adapter.mjs` | 5.3 KB | 182 | Exports: `atomicWriteJson`, `createLocalActorShim`, `loadApifyActor` |
| `diff-store.mjs` | 7.3 KB | 262 | Exports: `sanitizeSnapshotKey`, `stableStringify`, `canonicalizeRecord`, `computeRecordHash`, `diffRecordFields`, `applyDiff`, `DEFAULT_MAX_SNAPSHOT_ENTRIES` |
| `http.mjs` | 8.2 KB | 291 | Exports: `ValidationError`, `HttpError`, `ResponseTooLargeError`, `TimeoutError`, `redactUrl`, `parseRetryAfterMs`, `fetchJsonResponse`, `fetchJsonWithRetry`, `DEFAULT_TIMEOUT_MS`, `DEFAULT_MAX_BYTES`... |
| `main.mjs` | 3.6 KB | 112 | Exports: `isStandbyMode`, `runMain` |
| `mcp-server.mjs` | 12.6 KB | 449 | Exports: `createMcpServer`, `MCP_TOOLS` |
| `service.mjs` | 5.5 KB | 197 | Exports: `executeRegulatoryDiff`, `SUPPORTED_SOURCES`, `EVENT_PRICES_USD` |

## Governing `AGENTS.md` Rules

- See [`../../../../AGENTS.md`](../../../../AGENTS.md).
