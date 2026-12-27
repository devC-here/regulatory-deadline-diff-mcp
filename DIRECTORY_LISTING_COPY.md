# Free Directory Listing Copy — `regulatory-deadline-diff-mcp`

Live Actor `gtzm0YJMVTjiqrxmY` (`content_lease_szm`) built & Standby-enabled (`2026-12-26`). Standby MCP URL: `https://content-lease-szm--regulatory-deadline-diff-mcp.apify.actor/mcp` (intended Store URL once published: `https://apify.com/content_lease_szm/regulatory-deadline-diff-mcp`).

---

## 1. Shared Metadata

- **Name:** `Regulatory Deadline Diff MCP (FDA & SEC 8-K)`
- **Slug / Identifier:** `regulatory-deadline-diff-mcp`
- **Category:** Compliance / Legal / Life Sciences / Finance / Monitoring
- **Tags:** `mcp`, `openfda`, `fda-510k`, `fda-recalls`, `drugsfda`, `sec-edgar`, `8-k`, `compliance`, `regtech`, `change-detection`, `apify`
- **Pricing Model:** Pay-Per-Event (`$0.005/record` batch, `$0.02/valid non-empty MCP call`, `$0.00` on errors/empty/unchanged)
- **Transport:** Streamable HTTP (`POST /mcp`, `GET /health`)

---

## 2. `mcp.so` Submission Copy

- **Title:** Regulatory Deadline Diff MCP — FDA 510(k), Recalls, Approvals & SEC 8-K
- **Tagline (<=100 chars):** Track NEW & CHANGED FDA clearances, drug recalls, approvals, and SEC 8-K filings with zero ghost fees.
- **Description:**
  A lightweight 256 MB HTTP-only MCP Server hosted on Apify Standby (`POST /mcp`) that monitors four official US federal feeds: openFDA Device 510(k) clearances, Drug Enforcement recalls (Class I/II/III), Drugs@FDA approvals & supplements, and SEC EDGAR Form 8-K (plus optional 10-K/10-Q/S-1) filings with decoded item code labels. Uses deterministic SHA-256 snapshots to return only `NEW` and `CHANGED` records (including exact `changed_fields` like `status: Ongoing → Completed`), with strict zero-charge protection on empty responses, rate limits, and errors.
- **Tools Exposed:** `get_fda_510k_diff`, `get_fda_recall_alerts`, `get_fda_approvals_diff`, `get_sec_8k_diff`
- **URL:** `<APIFY_ACTOR_URL>`

---

## 3. `PulseMCP` Submission Copy

- **Server Name:** Regulatory Deadline Diff MCP
- **Provider:** Apify Store (Hosted Streamable HTTP)
- **Short Summary:**
  Real-time FDA & SEC EDGAR regulatory change-diff MCP server for medtech, pharma QA, biotech investors, and compliance agents. Polls openFDA (`510k`, `enforcement`, `drugsfda`) and `data.sec.gov/submissions` directly — no browser scraping, no LLM bloat — and tracks field-level mutations via persistent SHA-256 snapshots.
- **Key Features:**
  - 4 focused tools: 510(k) clearances, Class I–III drug recall transitions, NDA/ANDA/BLA approvals, and SEC 8-K filings with human-readable item labels.
  - Persistent diff state (`onlyNew: true`) prevents duplicate alerts and ignores volatile timestamps.
  - Polite federal API compliance (bounded 429/5xx backoff, SEC Fair Access `User-Agent` validation, openFDA `404 NOT_FOUND` handled cleanly).
  - Usage-based billing with `$0.00` charged on failed or empty calls.
- **Link:** `<APIFY_ACTOR_URL>`

---

## 4. `Smithery` Listing Copy

- **Display Name:** Regulatory Deadline Diff MCP
- **One-liner:** Change-diff alerts for FDA 510(k), drug recalls, Drugs@FDA approvals, and SEC EDGAR 8-K filings.
- **Overview:**
  Give AI agents structured, diff-aware monitoring over official US regulatory registries. Instead of dumping duplicate search results every run, `regulatory-deadline-diff-mcp` hashes canonical record fields with SHA-256 and returns only `NEW` filings and `CHANGED` updates with exact before/after field diffs. Connect via Streamable HTTP (`/mcp`) using your Apify API token.
- **Setup Config Example:**
  ```json
  {
    "url": "<STANDBY_MCP_URL>/mcp",
    "headers": {
      "Authorization": "Bearer <APIFY_API_TOKEN>"
    }
  }
  ```
- **Required Env / Arg Note:** Pass a compliant `secUserAgent` (`"YourApp/1.0 contact@yourcompany.com"`) when calling `get_sec_8k_diff`.

---

## 5. `Glama` Directory Copy

- **Name:** `regulatory-deadline-diff-mcp`
- **Summary:** Official openFDA + SEC EDGAR Streamable HTTP MCP server with persistent SHA-256 diff snapshots, field-level change detection, and strict zero-ghost-charge billing.
- **Target Audience:** MedTech RA/QA teams, Pharma pharmacovigilance, Healthcare & Biotech equity analysts, LegalTech & RegTech automation builders (Claude Desktop, Cursor, n8n).
- **Security & Reliability Notes:**
  - No headless browser, no arbitrary URL fetching (strictly allowlisted `api.fda.gov` and `data.sec.gov` endpoints).
  - Request body capped at `1 MB`; upstream responses capped at `5 MB` with `15 s` `AbortSignal` timeouts.
  - API keys (`openFdaApiKey`) are redacted from all error strings.
  - Zero ghost charges verified by automated offline tests (`npm test`).
- **Source / Store URL:** `<APIFY_ACTOR_URL>`
