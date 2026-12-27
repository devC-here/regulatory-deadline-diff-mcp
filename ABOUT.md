---
project_id: "regulatory-deadline-diff-mcp"
name: "Regulatory Deadline Diff MCP Actor"
folder: "BROWSER/BROWSER-AUTO/track1-direct-cash/apify-actors/regulatory-deadline-diff-mcp"
category: "apify-actor-mcp"
tags:
  - apify
  - mcp
  - ppe
  - nodejs-esm
status: "ready-to-deploy"
priority: "high"
tech_stack:
  - Node.js ESM
  - Apify Actor SDK
  - MCP
git_repo: true
git_remote: "git@github.com:devC-here/regulatory-deadline-diff-mcp.git"
related_or_duplicate_of: null
entrypoints:
  - "src/main.mjs"
  - "src/mcp-server.mjs"
  - "test/actor.test.mjs"
ports: []
last_modified: "2026-12-27"
---

# `regulatory-deadline-diff-mcp` — Regulatory Deadline Diff MCP Actor

## Overview & Goal

Zero-browser Apify PPE Actor + Standby `/mcp` server diffing FDA 510(k), Drug Recalls, Drugs@FDA, and SEC EDGAR 8-K filings with persistent Key-Value Store SHA-256 snapshots. Git: `main` @ `d0ebe04`.

## Key Subfolders

| Subfolder | Role |
| :--- | :--- |
| `.actor/` | Apify `actor.json`, `input_schema.json`, `pay_per_event.json` |
| `src/` | Core ESM modules & MCP server |
| `test/` | Node unit & contract tests (`npm test`) |
| `src/sources/` | Official federal API clients (`openfda.mjs`, `sec-edgar.mjs`) |

## Core Files & Key Symbols

| File | Size | Lines | Key Symbols / Summary |
| :--- | ---: | ---: | :--- |
| `.gitignore` | 77 B | 9 | 9 lines |
| `DIRECTORY_LISTING_COPY.md` | 4.6 KB | 73 | H1: Free Directory Listing Copy — `regulatory-deadline-diff-mcp` · Sections: 1. Shared Metadata; 2. `mcp.so` Submission Copy; 3. `PulseMCP` Submission Copy; 4. `Smithery` Listing Copy |
| `Dockerfile` | 182 B | 9 | 9 lines |
| `README.md` | 9.3 KB | 248 | H1: Regulatory Deadline Diff MCP — FDA 510(k), Recalls, Approvals & SEC 8-K · Sections: Why Use This Actor?; 2-Command Deploy to Apify Store; MCP Tools (Standby Mode — `POST /mcp`); Client Setup Snippets |
| `package.json` | 635 B | 30 | pkg `regulatory-deadline-diff-mcp@1.0.0` · scripts: `start`, `test` · deps: `apify` |

## Run / Test

```powershell
cd "d:\PROJECT\BROWSER\BROWSER-AUTO\track1-direct-cash\\apify-actors\\regulatory-deadline-diff-mcp"; npm test
```
