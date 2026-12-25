# Regulatory Deadline Diff MCP — FDA 510(k), Recalls, Approvals & SEC 8-K

**Monitor official FDA and SEC EDGAR regulatory filings without headless browsers, LLM token burn, or ghost charges.**

`regulatory-deadline-diff-mcp` is a **256 MB HTTP-only Apify Actor & Standby MCP Server** (Streamable HTTP JSON-RPC 2.0 at `/mcp`) built directly on official public federal APIs:

- **FDA 510(k) Medical Device Clearances** (`https://api.fda.gov/device/510k.json`)
- **FDA Drug Enforcement / Recalls** (`https://api.fda.gov/drug/enforcement.json` — Class I / II / III & status transitions)
- **Drugs@FDA Approvals & Supplements** (`https://api.fda.gov/drug/drugsfda.json` — NDA / ANDA / BLA)
- **SEC EDGAR Form 8-K (+ optional 10-K / 10-Q / S-1)** (`https://data.sec.gov/submissions/CIK{10-digit}.json` with decoded item labels)

Every run computes a deterministic **SHA-256 snapshot diff** so you only receive (and only pay for) **`NEW`** filings and **`CHANGED`** records — complete with exact `changed_fields` (for example, a recall mutating from `"Ongoing"` to `"Completed"`).

---

## Why Use This Actor?

- **Persistent Change-Diff Engine (`onlyNew: true`)**: Stores per-record SHA-256 hashes and canonical field values in a named Apify Key-Value Store (`regulatory-diff-snapshots` by default). Volatile timestamps never cause false alerts.
- **Zero-Ghost-Charge Pay-Per-Event Billing**:
  - `record-emitted`: **$0.005** per valid emitted record (batch runs)
  - `mcp-diff-query`: **$0.02** once per valid non-empty MCP `tools/call` response
  - **$0.00 charged** on HTTP errors, rate limits (`429`), timeouts, validation errors, openFDA `404 NOT_FOUND` empty results, or `onlyNew: true` runs with zero new/changed records.
- **Ultra-Light Footprint**: Zero Playwright/Chromium, zero LLM API keys, pure Node.js ESM (`256 MB` default memory).
- **Polite Federal API Compliance**: Bounded `429`/`5xx` exponential backoff respecting `Retry-After`, 5 MB response byte guard, 15s `AbortSignal` timeouts, inter-CIK pacing under SEC's 10 req/s limit, and strict non-placeholder SEC `User-Agent` enforcement.

---

## 2-Command Deploy to Apify Store

```bash
apify login
apify push
```

> **Note:** Enable **Standby mode** and **Pay-Per-Event monetization** (`.actor/pay_per_event.json` defines `record-emitted` at `$0.005` and `mcp-diff-query` at `$0.02`) in the Apify Console after pushing.

---

## MCP Tools (Standby Mode — `POST /mcp`)

Health check: `GET /health`

| MCP Tool | Source Endpoint | Key Parameters |
| :--- | :--- | :--- |
| `get_fda_510k_diff` | `/device/510k.json` | `search`, `daysBack`, `limit`, `onlyNew`, `dryRun`, `snapshotKey` |
| `get_fda_recall_alerts` | `/drug/enforcement.json` | `search`, `daysBack`, `limit`, `onlyNew`, `dryRun`, `snapshotKey` |
| `get_fda_approvals_diff` | `/drug/drugsfda.json` | `search`, `daysBack`, `limit`, `onlyNew`, `dryRun`, `snapshotKey` |
| `get_sec_8k_diff` | `/submissions/CIK{10}.json` | `cikList` *(required)*, `secForms`, `search`, `daysBack`, `limit`, `onlyNew`, `dryRun`, `snapshotKey`, `secUserAgent` |

---

## Client Setup Snippets

### Claude Desktop / Cursor / Windsurf (`mcp.json`)

```json
{
  "mcpServers": {
    "regulatory-deadline-diff": {
      "url": "https://<YOUR_ACTOR_STANDBY_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_API_TOKEN>"
      }
    }
  }
}
```

### n8n — Scheduled Diff Workflow

1. **Schedule Trigger** (e.g., daily 08:00 UTC).
2. **Apify Run Actor** node (or HTTP `POST` to `https://api.apify.com/v2/acts/<ACTOR_ID>/run-sync-get-dataset-items?token=<TOKEN>`):
   ```json
   {
     "source": "fda_recalls",
     "search": "classification:\"Class I\"",
     "daysBack": 14,
     "limit": 25,
     "onlyNew": true,
     "snapshotKey": "class-1-recalls"
   }
   ```
3. **IF node**: `items.length > 0` → route to Slack / Teams / Email / PagerDuty. Zero-change days emit `0` items and incur **`$0.00`** event charges.

### Direct MCP `curl` Smoke Test

```bash
curl -sS -X POST "https://<YOUR_ACTOR_STANDBY_URL>/mcp" \
  -H "Authorization: Bearer <YOUR_APIFY_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "get_fda_recall_alerts",
      "arguments": {
        "search": "Class I",
        "daysBack": 30,
        "limit": 5,
        "onlyNew": true,
        "snapshotKey": "demo"
      }
    }
  }'
```

---

## Input Schema (Batch Mode)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `source` | `string` | `"fda_510k"` | `"fda_510k"`, `"fda_recalls"`, `"fda_approvals"`, `"sec_8k"`, or `"all"` |
| `search` | `string` | `""` | Keyword or openFDA field query (e.g., `classification:"Class I"`) |
| `cikList` | `string[]` | `[]` | 1–10 digit SEC CIKs (auto zero-padded). Required for `sec_8k`. |
| `secForms` | `string[]` | `["8-K"]` | Form types to filter (`8-K`, `8-K/A`, `10-K`, `10-Q`, `S-1`, etc.) |
| `daysBack` | `integer` | `30` | UTC lookback window in days (`1–3650`) |
| `limit` | `integer` | `25` | Max normalized records per source (`1–100`) |
| `onlyNew` | `boolean` | `true` | Emit only `NEW` or `CHANGED` records vs snapshot |
| `dryRun` | `boolean` | `false` | Compute diffs without mutating snapshot (still bills if valid non-empty data is returned) |
| `snapshotKey` | `string` | `"default"` | Logical key isolating diff state |
| `snapshotStoreName` | `string` | `"regulatory-diff-snapshots"` | Named Apify KV store for cross-run persistence |
| `secUserAgent` | `string` | env `SEC_USER_AGENT` | Real `"AppName/1.0 contact@real-domain.com"` header required for SEC EDGAR |
| `openFdaApiKey` | `string` | env `OPENFDA_API_KEY` | Optional secret key for 120k req/day openFDA quota (redacted in all errors) |

---

## Normalized Output Schemas

Every emitted record also carries diff metadata:
- `diff_status`: `"NEW"` | `"CHANGED"` | `"UNCHANGED"`
- `changed_fields`: `string[]` (e.g., `["status"]`)
- `field_changes`: `{ [field]: { "before": ..., "after": ... } }` *(present when `diff_status === "CHANGED"`)*

### FDA 510(k) (`fda_510k`)
```json
{
  "record_id": "fda_510k:K261001",
  "source": "fda_510k",
  "k_number": "K261001",
  "applicant": "PulseMed Corp",
  "device_name": "Smart Infusion Pump X2",
  "decision_date": "2026-12-20",
  "decision_code": "SESE",
  "product_code": "FRN",
  "advisory_committee": "GH",
  "url": "https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=K261001",
  "diff_status": "NEW",
  "changed_fields": []
}
```

### FDA Drug Recalls (`fda_recalls`)
```json
{
  "record_id": "fda_recalls:D-0456-2026",
  "source": "fda_recalls",
  "recall_number": "D-0456-2026",
  "event_id": "99123",
  "classification": "Class I",
  "status": "Completed",
  "recalling_firm": "Beacon Pharma LLC",
  "reason_for_recall": "Subpotent sterile solution",
  "product_description": "Sterile Saline 0.9% 500mL",
  "report_date": "2026-12-18",
  "distribution_pattern": "Nationwide US",
  "state": "NJ",
  "country": "United States",
  "url": "https://www.accessdata.fda.gov/scripts/ires/index.cfm?Event=99123",
  "diff_status": "CHANGED",
  "changed_fields": ["status"],
  "field_changes": {
    "status": { "before": "Ongoing", "after": "Completed" }
  }
}
```

### Drugs@FDA Approvals (`fda_approvals`)
```json
{
  "record_id": "fda_approvals:NDA214567:SUPPL-5",
  "source": "fda_approvals",
  "application_number": "NDA214567",
  "sponsor_name": "Helios Therapeutics",
  "brand_names": ["HELIOVEX", "HELIOVEX XR"],
  "submission_type": "SUPPL",
  "submission_number": "5",
  "submission_status": "AP",
  "submission_status_date": "2026-12-22",
  "submission_class_code": "EFFICACY",
  "url": "https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=214567",
  "diff_status": "NEW",
  "changed_fields": []
}
```

### SEC EDGAR 8-K (`sec_8k`)
```json
{
  "record_id": "sec_edgar:0000320193:0000320193-26-000110",
  "source": "sec_8k",
  "cik": "0000320193",
  "entity_name": "Apple Inc.",
  "tickers": ["AAPL"],
  "form": "8-K",
  "accession_number": "0000320193-26-000110",
  "filing_date": "2026-12-20",
  "report_date": "2026-12-19",
  "acceptance_date_time": "2026-12-20T21:10:00.000Z",
  "items": ["2.02", "5.02", "8.01"],
  "item_labels": [
    { "code": "2.02", "label": "Results of Operations and Financial Condition" },
    { "code": "5.02", "label": "Departure/Election of Directors or Certain Officers; Compensatory Arrangements" },
    { "code": "8.01", "label": "Other Events" }
  ],
  "primary_document": "aapl-8k.htm",
  "primary_doc_description": "FORM 8-K",
  "url": "https://www.sec.gov/Archives/edgar/data/320193/000032019326000110/aapl-8k.htm",
  "diff_status": "NEW",
  "changed_fields": []
}
```

---

## SEC EDGAR User-Agent Requirement

Per SEC Fair Access guidelines (`https://www.sec.gov/os/accessing-edgar-data`), `sec_8k` requests must supply a descriptive `User-Agent` containing your application/organization name and a real contact email (placeholder domains like `example.com` are rejected prior to making any HTTP request, with zero charges).

Set it per-call via `secUserAgent` or globally via the `SEC_USER_AGENT` environment variable:
```text
AcmeCompliance/1.0 regulatory@acme-med.org
```

---

## Local Development & Offline Tests

Requires Node.js >= 20. Zero `npm install` needed to run the test suite:

```bash
npm test
```

## License

MIT — Official federal data sourced from public openFDA and SEC EDGAR APIs.
