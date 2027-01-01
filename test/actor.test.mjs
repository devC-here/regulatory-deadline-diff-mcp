import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLocalActorShim, loadApifyActor } from '../src/apify-adapter.mjs';
import { applyDiff, computeRecordHash, sanitizeSnapshotKey } from '../src/diff-store.mjs';
import {
  fetchJsonWithRetry,
  HttpError,
  ResponseTooLargeError,
  TimeoutError,
  ValidationError,
} from '../src/http.mjs';
import { runMain } from '../src/main.mjs';
import { createMcpServer, MCP_TOOLS } from '../src/mcp-server.mjs';
import { executeRegulatoryDiff } from '../src/service.mjs';
import {
  fetchFda510k,
  fetchFdaApprovals,
  fetchFdaRecalls,
} from '../src/sources/openfda.mjs';
import {
  buildEdgarFilingUrl,
  fetchSecFilings,
  normalizeCik,
  validateSecUserAgent,
} from '../src/sources/sec-edgar.mjs';

const FIXED_NOW = new Date('2026-12-25T08:00:00.000Z');
const VALID_SEC_UA = 'RegulatoryDiffTest/1.0 compliance@acme-medtech.org';
const noSleep = async () => {};

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

test('openFDA 510(k) normalizes fields, builds official URL, and formats search query', async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    seenUrls.push(new URL(url));
    return jsonResponse({
      meta: { results: { total: 2 } },
      results: [
        {
          k_number: 'K261001',
          applicant: 'PulseMed Corp',
          device_name: 'Smart Infusion Pump X2',
          decision_date: '20261220',
          decision_code: 'SESE',
          product_code: 'FRN',
          advisory_committee: 'GH',
        },
        {
          k_number: 'K261002',
          applicant: 'CardioFlow Inc',
          device_name: 'ECG Patch Monitor',
          decision_date: '20261223',
          decision_code: 'SESE',
          product_code: 'DXH',
          advisory_committee: 'CV',
        },
      ],
    });
  };

  const res = await fetchFda510k({
    search: 'infusion pump',
    daysBack: 30,
    limit: 10,
    now: FIXED_NOW,
    fetchImpl,
    sleepImpl: noSleep,
  });

  assert.equal(res.source, 'fda_510k');
  assert.equal(res.total, 2);
  assert.equal(res.records.length, 2);
  // Sorted newest decision_date first
  assert.equal(res.records[0].k_number, 'K261002');
  assert.equal(res.records[0].decision_date, '2026-12-23');
  assert.equal(res.records[1].record_id, 'fda_510k:K261001');
  assert.equal(res.records[1].applicant, 'PulseMed Corp');
  assert.equal(res.records[1].device_name, 'Smart Infusion Pump X2');
  assert.equal(res.records[1].decision_code, 'SESE');
  assert.equal(res.records[1].product_code, 'FRN');
  assert.equal(res.records[1].advisory_committee, 'GH');
  assert.equal(
    res.records[1].url,
    'https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=K261001',
  );

  const reqUrl = seenUrls[0];
  assert.equal(reqUrl.origin + reqUrl.pathname, 'https://api.fda.gov/device/510k.json');
  assert.match(reqUrl.searchParams.get('search'), /decision_date:\[20261125 TO 20261225\]/);
  assert.match(reqUrl.searchParams.get('search'), /device_name:"infusion pump"/);
  assert.equal(reqUrl.searchParams.get('limit'), '10');
});

test('openFDA drug recalls normalizes hazard class, status, firm, geography, and Event URL', async () => {
  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 1 } },
      results: [
        {
          recall_number: 'D-0456-2026',
          event_id: '99123',
          classification: 'Class I',
          status: 'Ongoing',
          recalling_firm: 'Beacon Pharma LLC',
          reason_for_recall: 'Subpotent sterile solution',
          product_description: 'Sterile Saline 0.9% 500mL',
          report_date: '20261218',
          distribution_pattern: 'Nationwide US',
          state: 'NJ',
          country: 'United States',
        },
      ],
    });

  const res = await fetchFdaRecalls({
    search: 'classification:"Class I"',
    daysBack: 14,
    limit: 5,
    now: FIXED_NOW,
    fetchImpl,
    sleepImpl: noSleep,
  });

  assert.equal(res.records.length, 1);
  const rec = res.records[0];
  assert.equal(rec.record_id, 'fda_recalls:D-0456-2026');
  assert.equal(rec.classification, 'Class I');
  assert.equal(rec.status, 'Ongoing');
  assert.equal(rec.recalling_firm, 'Beacon Pharma LLC');
  assert.equal(rec.reason_for_recall, 'Subpotent sterile solution');
  assert.equal(rec.report_date, '2026-12-18');
  assert.equal(rec.distribution_pattern, 'Nationwide US');
  assert.equal(rec.state, 'NJ');
  assert.equal(rec.country, 'United States');
  assert.equal(rec.url, 'https://www.accessdata.fda.gov/scripts/ires/index.cfm?Event=99123');
});

test('openFDA drug approvals expands in-window submissions and deduplicates brand names', async () => {
  const fetchImpl = async (url) => {
    assert.match(url, /\/drug\/drugsfda\.json/);
    return jsonResponse({
      meta: { results: { total: 1 } },
      results: [
        {
          application_number: 'NDA214567',
          sponsor_name: 'Helios Therapeutics',
          products: [
            { brand_name: 'HELIOVEX' },
            { brand_name: 'HELIOVEX' },
            { brand_name: 'HELIOVEX XR' },
          ],
          submissions: [
            {
              submission_type: 'ORIG',
              submission_number: '1',
              submission_status: 'AP',
              submission_status_date: '20240501',
              submission_class_code: 'TYPE 1',
            },
            {
              submission_type: 'SUPPL',
              submission_number: '4',
              submission_status: 'AP',
              submission_status_date: '20261210',
              submission_class_code: 'LABELING',
            },
            {
              submission_type: 'SUPPL',
              submission_number: '5',
              submission_status: 'AP',
              submission_status_date: '20261222',
              submission_class_code: 'EFFICACY',
            },
          ],
        },
      ],
    });
  };

  const res = await fetchFdaApprovals({
    daysBack: 30,
    limit: 10,
    now: FIXED_NOW,
    fetchImpl,
    sleepImpl: noSleep,
  });

  assert.equal(res.records.length, 2);
  assert.equal(res.records[0].record_id, 'fda_approvals:NDA214567:SUPPL-5');
  assert.deepEqual(res.records[0].brand_names, ['HELIOVEX', 'HELIOVEX XR']);
  assert.equal(res.records[0].sponsor_name, 'Helios Therapeutics');
  assert.equal(res.records[0].submission_class_code, 'EFFICACY');
  assert.equal(res.records[0].submission_status_date, '2026-12-22');
  assert.equal(
    res.records[0].url,
    'https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=214567',
  );
  assert.equal(res.records[1].record_id, 'fda_approvals:NDA214567:SUPPL-4');
});

test('openFDA 404 NOT_FOUND returns empty array while unexpected 404 throws HttpError', async () => {
  const notFoundFetch = async () =>
    jsonResponse(
      { error: { code: 'NOT_FOUND', message: 'No matches found!' } },
      { status: 404 },
    );

  const emptyRes = await fetchFda510k({
    search: 'nonexistent-xyz-device',
    now: FIXED_NOW,
    fetchImpl: notFoundFetch,
    sleepImpl: noSleep,
  });
  assert.deepEqual(emptyRes.records, []);
  assert.equal(emptyRes.total, 0);

  const bad404Fetch = async () =>
    jsonResponse({ error: { code: 'UNKNOWN_ROUTE', message: 'Bad route' } }, { status: 404 });

  await assert.rejects(
    () => fetchFda510k({ now: FIXED_NOW, fetchImpl: bad404Fetch, sleepImpl: noSleep }),
    (err) => err instanceof HttpError && err.status === 404,
  );
});

test('openFDA api_key is sent in query string and redacted from error messages', async () => {
  let capturedUrl = '';
  const fetchImpl = async (url) => {
    capturedUrl = url;
    return jsonResponse({ error: 'boom' }, { status: 403 });
  };

  await assert.rejects(
    () =>
      fetchFda510k({
        apiKey: 'super-secret-fda-key',
        now: FIXED_NOW,
        fetchImpl,
        sleepImpl: noSleep,
      }),
    (err) => {
      assert.ok(err instanceof HttpError);
      assert.ok(!err.message.includes('super-secret-fda-key'));
      assert.ok(!err.url.includes('super-secret-fda-key'));
      assert.match(err.url, /api_key=REDACTED/);
      return true;
    },
  );
  assert.match(capturedUrl, /api_key=super-secret-fda-key/);
});

test('SEC CIK normalization pads valid CIKs and rejects malformed values', () => {
  assert.equal(normalizeCik('320193'), '0000320193');
  assert.equal(normalizeCik('CIK 789019'), '0000789019');
  assert.equal(normalizeCik('0001045810'), '0001045810');

  assert.throws(() => normalizeCik(''), ValidationError);
  assert.throws(() => normalizeCik('0000000000'), ValidationError);
  assert.throws(() => normalizeCik('12345678901'), ValidationError);
  assert.throws(() => normalizeCik('abc123'), ValidationError);
});

test('SEC User-Agent validation rejects placeholders and accepts compliant headers', () => {
  assert.equal(validateSecUserAgent(VALID_SEC_UA), VALID_SEC_UA);

  const badInputs = [
    '',
    'short',
    'RegulatoryDiffMCP/1.0 contact@example.com',
    'MyApp/1.0 ops@yourdomain.com',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'curl/8.4.0',
    'just-email@realcompany.org',
    'MyApp/1.0 no-email-here',
    'MyApp/1.0 user@localhost',
  ];
  for (const bad of badInputs) {
    assert.throws(() => validateSecUserAgent(bad), ValidationError, `Expected rejection for: ${bad}`);
  }
});

test('SEC EDGAR parses columnar 8-K and 10-Q filings, labels item codes, and builds EDGAR URLs', async () => {
  const seenHeaders = [];
  const sleepDelays = [];
  const fetchImpl = async (url, init) => {
    seenHeaders.push({ url, ua: init.headers['User-Agent'] });
    return jsonResponse({
      cik: '0000320193',
      name: 'Apple Inc.',
      tickers: ['AAPL'],
      filings: {
        recent: {
          accessionNumber: [
            '0000320193-26-000110',
            '0000320193-26-000105',
            '0000320193-26-000001',
          ],
          form: ['8-K', '10-Q', '8-K'],
          filingDate: ['2026-12-20', '2026-12-10', '2026-01-15'],
          reportDate: ['2026-12-19', '2026-11-30', '2026-01-14'],
          acceptanceDateTime: [
            '2026-12-20T21:10:00.000Z',
            '2026-12-10T21:00:00.000Z',
            '2026-01-15T20:00:00.000Z',
          ],
          items: [['2.02', '5.02', '8.01'], '9.01', ['8.01']],
          primaryDocument: ['aapl-8k.htm', 'aapl-10q.htm', 'old-8k.htm'],
          primaryDocDescription: ['FORM 8-K', 'FORM 10-Q', 'OLD FORM 8-K'],
        },
      },
    });
  };

  const res = await fetchSecFilings({
    cikList: ['320193', 'CIK0000320193'],
    secForms: ['8-K', '10-Q'],
    daysBack: 30,
    limit: 10,
    secUserAgent: VALID_SEC_UA,
    now: FIXED_NOW,
    fetchImpl,
    sleepImpl: async (ms) => sleepDelays.push(ms),
  });

  // Duplicate CIKs deduplicated to 1 fetch
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0].url, 'https://data.sec.gov/submissions/CIK0000320193.json');
  assert.equal(seenHeaders[0].ua, VALID_SEC_UA);
  assert.equal(res.records.length, 2); // Old Jan filing filtered out by daysBack=30

  const f8k = res.records[0];
  assert.equal(f8k.record_id, 'sec_edgar:0000320193:0000320193-26-000110');
  assert.equal(f8k.cik, '0000320193');
  assert.equal(f8k.form, '8-K');
  assert.deepEqual(f8k.items, ['2.02', '5.02', '8.01']);
  assert.deepEqual(f8k.item_labels, [
    { code: '2.02', label: 'Results of Operations and Financial Condition' },
    { code: '5.02', label: 'Departure/Election of Directors or Certain Officers; Compensatory Arrangements' },
    { code: '8.01', label: 'Other Events' },
  ]);
  assert.equal(
    f8k.url,
    buildEdgarFilingUrl('0000320193', '0000320193-26-000110', 'aapl-8k.htm'),
  );
  assert.equal(
    f8k.url,
    'https://www.sec.gov/Archives/edgar/data/320193/000032019326000110/aapl-8k.htm',
  );
});

test('http.mjs retries 429 respecting Retry-After and 503 with exponential backoff', async () => {
  const delays = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) {
      return jsonResponse({ error: 'rate limit' }, { status: 429, headers: { 'retry-after': '2' } });
    }
    if (calls === 2) {
      return jsonResponse({ error: 'upstream error' }, { status: 503 });
    }
    return jsonResponse({ ok: true, count: 7 });
  };

  const data = await fetchJsonWithRetry('https://example.test/data', {
    fetchImpl,
    sleepImpl: async (ms) => delays.push(ms),
    baseBackoffMs: 100,
    maxBackoffMs: 1000,
    maxRetryAfterMs: 5000,
    maxRetries: 3,
  });

  assert.deepEqual(data, { ok: true, count: 7 });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 200]); // Retry-After: 2s, then 100 * 2^1
});

test('http.mjs enforces AbortSignal timeout and maxBytes limit on declared and streamed bodies', async () => {
  const slowFetch = async (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  await assert.rejects(
    () => fetchJsonWithRetry('https://example.test/slow', { fetchImpl: slowFetch, timeoutMs: 25, maxRetries: 1 }),
    TimeoutError,
  );

  const bigDeclaredFetch = async () =>
    new Response('{"big":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': '999999' },
    });

  await assert.rejects(
    () => fetchJsonWithRetry('https://example.test/big', { fetchImpl: bigDeclaredFetch, maxBytes: 100 }),
    ResponseTooLargeError,
  );

  const bigStreamFetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"pad":"${'a'.repeat(200)}"}`));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  await assert.rejects(
    () => fetchJsonWithRetry('https://example.test/stream', { fetchImpl: bigStreamFetch, maxBytes: 64 }),
    ResponseTooLargeError,
  );
});

test('diff-store classifies NEW, CHANGED (with changed_fields), and UNCHANGED accurately', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  const kvStore = await actor.openKeyValueStore('test');

  const recallV1 = {
    record_id: 'fda_recalls:D-0001-2026',
    source: 'fda_recalls',
    status: 'Ongoing',
    classification: 'Class II',
    fetched_at: '2026-12-24T00:00:00.000Z',
  };

  const first = await applyDiff({
    records: [recallV1],
    kvStore,
    snapshotKey: 'recalls-test',
    onlyNew: true,
    now: '2026-12-24T00:00:00.000Z',
  });
  assert.equal(first.records.length, 1);
  assert.equal(first.records[0].diff_status, 'NEW');
  assert.equal(first.stats.new_count, 1);
  assert.equal(first.stats.snapshot_updated, true);

  // Volatile fetched_at change must still be UNCHANGED
  const second = await applyDiff({
    records: [{ ...recallV1, fetched_at: '2026-12-25T00:00:00.000Z' }],
    kvStore,
    snapshotKey: 'recalls-test',
    onlyNew: true,
    now: '2026-12-25T00:00:00.000Z',
  });
  assert.equal(second.records.length, 0);
  assert.equal(second.stats.unchanged_count, 1);
  assert.equal(second.stats.snapshot_updated, false);

  // Real mutation: status Ongoing -> Completed + brand-new record
  const third = await applyDiff({
    records: [
      { ...recallV1, status: 'Completed', fetched_at: '2026-12-26T00:00:00.000Z' },
      { record_id: 'fda_recalls:D-0002-2026', source: 'fda_recalls', status: 'Ongoing', classification: 'Class I' },
    ],
    kvStore,
    snapshotKey: 'recalls-test',
    onlyNew: true,
    now: '2026-12-26T00:00:00.000Z',
  });
  assert.equal(third.records.length, 2);
  const changed = third.records.find((r) => r.record_id === 'fda_recalls:D-0001-2026');
  assert.equal(changed.diff_status, 'CHANGED');
  assert.deepEqual(changed.changed_fields, ['status']);
  assert.deepEqual(changed.field_changes.status, { before: 'Ongoing', after: 'Completed' });

  const brandNew = third.records.find((r) => r.record_id === 'fda_recalls:D-0002-2026');
  assert.equal(brandNew.diff_status, 'NEW');

  // Legacy flat `{ [record_id]: sha256 }` snapshot compatibility
  const legacyHash = computeRecordHash(recallV1);
  await kvStore.setValue('snapshot-legacy', { [recallV1.record_id]: legacyHash });
  const legacySame = await applyDiff({ records: [recallV1], kvStore, snapshotKey: 'legacy', onlyNew: true });
  assert.equal(legacySame.stats.unchanged_count, 1);
  const legacyDiff = await applyDiff({
    records: [{ ...recallV1, status: 'Terminated' }],
    kvStore,
    snapshotKey: 'legacy',
    onlyNew: true,
  });
  assert.equal(legacyDiff.records[0].diff_status, 'CHANGED');
  assert.deepEqual(legacyDiff.records[0].changed_fields, []);
});

test('diff-store atomic file persistence writes cleanly without temp files and respects dryRun', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reg-diff-snap-'));
  try {
    const snapPath = join(dir, 'snapshot.json');
    const records = [{ record_id: 'fda_510k:K260001', device_name: 'Monitor A' }];

    const dry = await applyDiff({
      records,
      snapshotFilePath: snapPath,
      dryRun: true,
      now: FIXED_NOW,
    });
    assert.equal(dry.records.length, 1);
    assert.equal(dry.stats.snapshot_updated, false);
    assert.deepEqual(await readdir(dir), []);

    const committed = await applyDiff({
      records,
      snapshotFilePath: snapPath,
      dryRun: false,
      now: FIXED_NOW,
    });
    assert.equal(committed.stats.snapshot_updated, true);
    assert.deepEqual(await readdir(dir), ['snapshot.json']);
    const saved = JSON.parse(await readFile(snapPath, 'utf8'));
    assert.equal(saved.version, 1);
    assert.ok(saved.records['fda_510k:K260001'].hash);

    const safeKey = sanitizeSnapshotKey('../../etc/passwd');
    assert.ok(!safeKey.includes('/'));
    assert.ok(!safeKey.includes('..'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('billing safety: zero charges on empty, unchanged, HTTP errors, and validation failures', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  const kvStore = await actor.openKeyValueStore('default');

  // 1) Valid 2-record batch -> charges 2 record-emitted events
  const okFetch = async () =>
    jsonResponse({
      meta: { results: { total: 2 } },
      results: [
        { k_number: 'K260100', applicant: 'A', device_name: 'D1', decision_date: '20261220' },
        { k_number: 'K260101', applicant: 'B', device_name: 'D2', decision_date: '20261221' },
      ],
    });
  const first = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'bill-test' },
    actor,
    kvStore,
    fetchImpl: okFetch,
    sleepImpl: noSleep,
    now: FIXED_NOW,
  });
  assert.equal(first.billing.charged_count, 2);
  assert.equal(first.billing.estimated_usd, 0.01);

  // 2) Repeat run with same data -> 0 new records -> 0 extra charges
  const second = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'bill-test' },
    actor,
    kvStore,
    fetchImpl: okFetch,
    sleepImpl: noSleep,
    now: FIXED_NOW,
  });
  assert.equal(second.records.length, 0);
  assert.equal(second.billing.charged_count, 0);

  // 3) openFDA 404 NOT_FOUND -> 0 extra charges
  const empty = await executeRegulatoryDiff({
    input: { source: 'fda_510k', search: 'missing', snapshotKey: 'bill-empty' },
    actor,
    kvStore,
    fetchImpl: async () => jsonResponse({ error: { code: 'NOT_FOUND' } }, { status: 404 }),
    sleepImpl: noSleep,
    now: FIXED_NOW,
  });
  assert.equal(empty.records.length, 0);
  assert.equal(empty.billing.charged_count, 0);

  // 4) Upstream HTTP 500 -> throws, 0 extra charges
  await assert.rejects(() =>
    executeRegulatoryDiff({
      input: { source: 'fda_recalls' },
      actor,
      kvStore,
      fetchImpl: async () => jsonResponse({ error: 'down' }, { status: 500 }),
      sleepImpl: noSleep,
      now: FIXED_NOW,
    }),
  );

  // 5) Invalid source -> throws, 0 extra charges
  await assert.rejects(
    () => executeRegulatoryDiff({ input: { source: 'bad_feed' }, actor, kvStore, now: FIXED_NOW }),
    ValidationError,
  );

  // Only the very first valid 2-record batch should ever have charged!
  assert.equal(actor._charges.length, 1);
  assert.deepEqual(
    { eventName: actor._charges[0].eventName, count: actor._charges[0].count },
    { eventName: 'record-emitted', count: 2 },
  );
});

test('batch mode runMain pushes records, saves OUTPUT summary, and handles source=all gracefully', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reg-diff-batch-'));
  try {
    const actor = createLocalActorShim({
      storageDir: dir,
      input: { source: 'all', snapshotKey: 'all-run' },
    });

    const fetchImpl = async (url) => {
      if (url.includes('/device/510k.json')) {
        return jsonResponse({
          meta: { results: { total: 1 } },
          results: [{ k_number: 'K269999', applicant: 'MedCo', device_name: 'Sensor', decision_date: '20261224' }],
        });
      }
      if (url.includes('/drug/enforcement.json')) {
        return jsonResponse({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      if (url.includes('/drug/drugsfda.json')) {
        return jsonResponse({ error: 'temp failure' }, { status: 500 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const run = await runMain({
      actor,
      fetchImpl,
      sleepImpl: noSleep,
      now: FIXED_NOW,
    });

    assert.equal(run.mode, 'batch');
    assert.equal(actor._pushedData.length, 1);
    assert.equal(actor._pushedData[0].k_number, 'K269999');
    assert.equal(run.summary.warnings.length, 1); // sec_8k skipped without cikList
    assert.equal(run.summary.errors.length, 1); // drugsfda failed cleanly without killing healthy 510k
    assert.equal(run.summary.billing.charged_count, 1);
    assert.equal(actor._exitedWith.exitCode, undefined);

    const defaultKv = await actor.openKeyValueStore('default');
    const outputSummary = await defaultKv.getValue('OUTPUT');
    assert.equal(outputSummary.stats.emitted_count, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MCP Streamable HTTP server handles /health, initialize, notifications, tools/list, and tools/call billing safety', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  const kvStore = await actor.openKeyValueStore('mcp');
  let recallStatus = 'Ongoing';
  let emptyMode = false;

  const fetchImpl = async (url) => {
    if (emptyMode) {
      return jsonResponse({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    }
    if (url.includes('/drug/enforcement.json')) {
      return jsonResponse({
        meta: { results: { total: 1 } },
        results: [
          {
            recall_number: 'D-9000-2026',
            event_id: '55112',
            classification: 'Class I',
            status: recallStatus,
            recalling_firm: 'Apex Bio',
            reason_for_recall: 'Contamination risk',
            product_description: 'Vial 10mL',
            report_date: '20261221',
            distribution_pattern: 'US',
            state: 'CA',
            country: 'US',
          },
        ],
      });
    }
    if (url.includes('/device/510k.json')) {
      return jsonResponse({
        meta: { results: { total: 1 } },
        results: [{ k_number: 'K265555', applicant: 'NovaMed', device_name: 'Scanner', decision_date: '20261222' }],
      });
    }
    if (url.includes('/drug/drugsfda.json')) {
      return jsonResponse({
        meta: { results: { total: 1 } },
        results: [
          {
            application_number: 'NDA999001',
            sponsor_name: 'BioNova',
            products: [{ brand_name: 'NOVACURE' }],
            submissions: [
              {
                submission_type: 'ORIG',
                submission_number: '1',
                submission_status: 'AP',
                submission_status_date: '20261220',
                submission_class_code: 'TYPE 1',
              },
            ],
          },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const mcp = createMcpServer({
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    nowImpl: () => FIXED_NOW,
  });

  const { port } = await mcp.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // GET /health and GET /
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.tools.length, 4);

    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);

    // HEAD / and HEAD /health return 200 with empty body, and OPTIONS advertises HEAD
    const headRoot = await fetch(`${baseUrl}/`, { method: 'HEAD' });
    assert.equal(headRoot.status, 200);
    assert.equal(await headRoot.text(), '');
    assert.match(headRoot.headers.get('content-type') ?? '', /application\/json/);

    const headHealth = await fetch(`${baseUrl}/health`, { method: 'HEAD' });
    assert.equal(headHealth.status, 200);
    assert.equal(await headHealth.text(), '');
    assert.match(headHealth.headers.get('content-type') ?? '', /application\/json/);

    const optionsRes = await fetch(`${baseUrl}/health`, { method: 'OPTIONS' });
    assert.equal(optionsRes.status, 204);
    assert.match(optionsRes.headers.get('allow') ?? '', /\bHEAD\b/);
    assert.match(optionsRes.headers.get('access-control-allow-methods') ?? '', /\bHEAD\b/);

    // POST /mcp helper
    const rpc = async (body) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    };

    // Invalid JSON -> -32700
    const badJson = await rpc('{broken');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.error.code, -32700);

    // initialize
    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, '2025-03-26');
    assert.equal(init.data.result.serverInfo.name, 'regulatory-deadline-diff-mcp');

    // notifications/initialized -> 202
    const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);
    assert.equal(notif.data, null);

    // Unknown method -> -32601
    const unknownMethod = await rpc({ jsonrpc: '2.0', id: 2, method: 'nope/method' });
    assert.equal(unknownMethod.data.error.code, -32601);

    // tools/list -> all 4 expected tools
    const toolsList = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepEqual(
      toolsList.data.result.tools.map((t) => t.name),
      MCP_TOOLS.map((t) => t.name),
    );
    assert.deepEqual(toolsList.data.result.tools.map((t) => t.name), [
      'get_fda_510k_diff',
      'get_fda_recall_alerts',
      'get_fda_approvals_diff',
      'get_sec_8k_diff',
    ]);

    // Unknown tool -> -32602, 0 charge
    const unknownTool = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });
    assert.equal(unknownTool.data.error.code, -32602);

    // 1) Valid recall alert -> charged 1 mcp-diff-query ($0.02)
    const call1 = await rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'get_fda_recall_alerts', arguments: { snapshotKey: 's1' } },
    });
    assert.equal(call1.data.result.isError, false);
    assert.equal(call1.data.result.structuredContent.records[0].diff_status, 'NEW');
    assert.equal(call1.data.result.structuredContent.billing.charged_count, 1);

    // 2) Same recall alert again -> 0 new records -> 0 charge
    const call2 = await rpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_fda_recall_alerts', arguments: { snapshotKey: 's1' } },
    });
    assert.equal(call2.data.result.structuredContent.records.length, 0);
    assert.equal(call2.data.result.structuredContent.billing.charged_count, 0);

    // 3) Status mutated Ongoing -> Completed -> CHANGED, charged 1 mcp-diff-query
    recallStatus = 'Completed';
    const call3 = await rpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'get_fda_recall_alerts', arguments: { snapshotKey: 's1' } },
    });
    assert.equal(call3.data.result.structuredContent.records[0].diff_status, 'CHANGED');
    assert.deepEqual(call3.data.result.structuredContent.records[0].changed_fields, ['status']);
    assert.equal(call3.data.result.structuredContent.billing.charged_count, 1);

    // 4) SEC 8-K call with placeholder User-Agent -> isError: true, 0 charge
    const badSec = await rpc({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'get_sec_8k_diff',
        arguments: { cikList: ['320193'], secUserAgent: 'Demo/1.0 test@example.com' },
      },
    });
    assert.equal(badSec.data.result.isError, true);
    assert.equal(JSON.parse(badSec.data.result.content[0].text).charged, false);

    // 5) Empty 404 NOT_FOUND -> isError: false, 0 records, 0 charge
    emptyMode = true;
    const emptyCall = await rpc({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'get_fda_510k_diff', arguments: { snapshotKey: 'empty' } },
    });
    assert.equal(emptyCall.data.result.isError, false);
    assert.equal(emptyCall.data.result.structuredContent.records.length, 0);
    assert.equal(emptyCall.data.result.structuredContent.billing.charged_count, 0);

    // 6) Valid 510(k) & approvals tool calls each charge 1
    emptyMode = false;
    const kCall = await rpc({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'get_fda_510k_diff', arguments: { snapshotKey: 'k1' } },
    });
    const aCall = await rpc({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_fda_approvals_diff', arguments: { snapshotKey: 'a1' } },
    });
    assert.equal(kCall.data.result.structuredContent.records[0].k_number, 'K265555');
    assert.equal(aCall.data.result.structuredContent.records[0].application_number, 'NDA999001');

    // Total charges: call1 (1) + call3 (1) + kCall (1) + aCall (1) = 4 mcp-diff-query events
    assert.equal(actor._charges.length, 4);
    assert.ok(actor._charges.every((c) => c.eventName === 'mcp-diff-query' && c.count === 1));

    // GET /mcp -> 405 Method Not Allowed
    const getMcp = await fetch(`${baseUrl}/mcp`);
    assert.equal(getMcp.status, 405);
  } finally {
    await mcp.close();
  }
});

test('loadApifyActor falls back cleanly to local shim with zero node_modules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reg-diff-shim-'));
  try {
    const actor = await loadApifyActor({ storageDir: dir, input: { source: 'fda_510k' } });
    assert.equal(actor.isLocalShim, true);
    await actor.init();
    assert.deepEqual(await actor.getInput(), { source: 'fda_510k' });
    const kv = await actor.openKeyValueStore('snapshots');
    await kv.setValue('snapshot-test', { ok: true });
    assert.deepEqual(await kv.getValue('snapshot-test'), { ok: true });
    await actor.pushData([{ record_id: 'r1' }]);
    const chargeRes = await actor.charge({ eventName: 'record-emitted', count: 0 });
    assert.equal(chargeRes.chargedCount, 0);
    await actor.exit({ statusMessage: 'ok' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('spend-cap protection: record-emitted chargedCount=0 emits 0 and preserves snapshot for retry', async () => {
  let limitActive = true;
  const actor = createLocalActorShim({ inMemory: true });
  const defaultCharge = actor.charge.bind(actor);
  actor.charge = async (params) => {
    if (limitActive) {
      actor._charges.push({ ...params, limited: true });
      return { chargedCount: 0, eventChargeLimitReached: true };
    }
    return defaultCharge(params);
  };
  const kvStore = await actor.openKeyValueStore('default');

  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 2 } },
      results: [
        { k_number: 'K261101', applicant: 'A', device_name: 'Device 1', decision_date: '20261222' },
        { k_number: 'K261102', applicant: 'B', device_name: 'Device 2', decision_date: '20261223' },
      ],
    });

  const blocked = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'cap-batch' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'record-emitted',
  });
  assert.equal(blocked.records.length, 0);
  assert.equal(blocked.stats.emitted_count, 0);
  assert.equal(blocked.stats.snapshot_updated, false);
  assert.equal(blocked.stats.truncated_by_charge_limit, true);
  assert.equal(blocked.billing.charged_count, 0);
  assert.equal(blocked.billing.charge_limit_reached, true);
  assert.equal(await kvStore.getValue('snapshot-cap-batch'), null);

  limitActive = false;
  const retried = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'cap-batch' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'record-emitted',
  });
  assert.equal(retried.records.length, 2);
  assert.ok(retried.records.every((r) => r.diff_status === 'NEW'));
  assert.equal(retried.stats.emitted_count, 2);
  assert.equal(retried.stats.snapshot_updated, true);
  assert.equal(retried.stats.truncated_by_charge_limit, false);
  assert.equal(retried.billing.charged_count, 2);

  const saved = await kvStore.getValue('snapshot-cap-batch');
  assert.deepEqual(Object.keys(saved.records).sort(), ['fda_510k:K261101', 'fda_510k:K261102']);
});

test('spend-cap protection: mcp-diff-query chargedCount=0 emits 0 and preserves snapshot for retry', async () => {
  let limitActive = true;
  const actor = createLocalActorShim({ inMemory: true });
  const defaultCharge = actor.charge.bind(actor);
  actor.charge = async (params) => {
    if (limitActive) {
      actor._charges.push({ ...params, limited: true });
      return { chargedCount: 0, eventChargeLimitReached: true };
    }
    return defaultCharge(params);
  };
  const kvStore = await actor.openKeyValueStore('mcp');

  let recallStatus = 'Ongoing';
  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 1 } },
      results: [
        {
          recall_number: 'D-7777-2026',
          event_id: '77777',
          classification: 'Class I',
          status: recallStatus,
          recalling_firm: 'SafeMed',
          reason_for_recall: 'Labeling issue',
          product_description: 'Tab 10mg',
          report_date: '20261220',
          distribution_pattern: 'US',
          state: 'NY',
          country: 'US',
        },
      ],
    });

  // 1) Initial NEW blocked on cap -> snapshot stays null
  const blockedNew = await executeRegulatoryDiff({
    input: { source: 'fda_recalls', onlyNew: true, snapshotKey: 'cap-mcp' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'mcp-diff-query',
  });
  assert.equal(blockedNew.records.length, 0);
  assert.equal(blockedNew.stats.emitted_count, 0);
  assert.equal(blockedNew.stats.snapshot_updated, false);
  assert.equal(blockedNew.stats.truncated_by_charge_limit, true);
  assert.equal(blockedNew.billing.charged_count, 0);
  assert.equal(await kvStore.getValue('snapshot-cap-mcp'), null);

  // 2) Funded retry succeeds and persists Ongoing snapshot
  limitActive = false;
  const fundedNew = await executeRegulatoryDiff({
    input: { source: 'fda_recalls', onlyNew: true, snapshotKey: 'cap-mcp' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'mcp-diff-query',
  });
  assert.equal(fundedNew.records.length, 1);
  assert.equal(fundedNew.records[0].diff_status, 'NEW');
  assert.equal(fundedNew.stats.snapshot_updated, true);
  assert.equal(fundedNew.stats.truncated_by_charge_limit, false);
  assert.equal(fundedNew.billing.charged_count, 1);
  const ongoingSnap = await kvStore.getValue('snapshot-cap-mcp');
  assert.equal(ongoingSnap.records['fda_recalls:D-7777-2026'].fields.status, 'Ongoing');

  // 3) CHANGED record blocked on cap -> existing Ongoing snapshot stays untouched
  recallStatus = 'Completed';
  limitActive = true;
  const blockedChanged = await executeRegulatoryDiff({
    input: { source: 'fda_recalls', onlyNew: true, snapshotKey: 'cap-mcp' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'mcp-diff-query',
  });
  assert.equal(blockedChanged.records.length, 0);
  assert.equal(blockedChanged.stats.snapshot_updated, false);
  assert.equal(blockedChanged.stats.truncated_by_charge_limit, true);
  const stillOngoing = await kvStore.getValue('snapshot-cap-mcp');
  assert.equal(stillOngoing.records['fda_recalls:D-7777-2026'].fields.status, 'Ongoing');
});

test('spend-cap protection: partial chargedCount=1 of 3 emits 1 and persists only that record', async () => {
  let chargeCap = 1;
  const actor = createLocalActorShim({ inMemory: true });
  actor.charge = async ({ eventName, count }) => {
    const allowed = Math.min(count, chargeCap);
    actor._charges.push({ eventName, count: allowed });
    return {
      chargedCount: allowed,
      eventChargeLimitReached: allowed < count,
    };
  };
  const kvStore = await actor.openKeyValueStore('default');

  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 3 } },
      results: [
        { k_number: 'K262001', applicant: 'A', device_name: 'D1', decision_date: '20261221' },
        { k_number: 'K262002', applicant: 'B', device_name: 'D2', decision_date: '20261222' },
        { k_number: 'K262003', applicant: 'C', device_name: 'D3', decision_date: '20261223' },
      ],
    });

  const partial = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'cap-partial' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'record-emitted',
  });
  assert.equal(partial.records.length, 1);
  assert.equal(partial.stats.emitted_count, 1);
  assert.equal(partial.stats.snapshot_updated, true);
  assert.equal(partial.stats.snapshot_size, 1);
  assert.equal(partial.stats.truncated_by_charge_limit, true);
  assert.equal(partial.billing.charged_count, 1);
  assert.equal(partial.billing.charge_limit_reached, true);

  const deliveredFirstId = partial.records[0].record_id;
  const snapAfterPartial = await kvStore.getValue('snapshot-cap-partial');
  assert.deepEqual(Object.keys(snapAfterPartial.records), [deliveredFirstId]);

  chargeCap = 10;
  const retry = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'cap-partial' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'record-emitted',
  });
  assert.equal(retry.records.length, 2);
  assert.ok(retry.records.every((r) => r.diff_status === 'NEW'));
  assert.ok(!retry.records.some((r) => r.record_id === deliveredFirstId));
  assert.equal(retry.stats.unchanged_count, 1);
  assert.equal(retry.stats.new_count, 2);
  assert.equal(retry.stats.emitted_count, 2);
  assert.equal(retry.stats.snapshot_updated, true);
  assert.equal(retry.stats.snapshot_size, 3);
  assert.equal(retry.stats.truncated_by_charge_limit, false);
  assert.equal(retry.billing.charged_count, 2);

  const snapAfterRetry = await kvStore.getValue('snapshot-cap-partial');
  assert.equal(Object.keys(snapAfterRetry.records).length, 3);
});

test('non-PPE Actor.charge() { chargedCount: 0, eventChargeLimitReached: false } still delivers records', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  actor.charge = async () => ({ chargedCount: 0, eventChargeLimitReached: false });
  const kvStore = await actor.openKeyValueStore('default');
  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 2 } },
      results: [
        { k_number: 'K263001', applicant: 'A', device_name: 'D1', decision_date: '20261221' },
        { k_number: 'K263002', applicant: 'B', device_name: 'D2', decision_date: '20261222' },
      ],
    });

  const batch = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'non-ppe-batch' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'record-emitted',
  });
  assert.equal(batch.records.length, 2);
  assert.equal(batch.stats.truncated_by_charge_limit, false);
  assert.equal(batch.stats.snapshot_updated, true);

  const mcpRes = await executeRegulatoryDiff({
    input: { source: 'fda_510k', onlyNew: true, snapshotKey: 'non-ppe-mcp' },
    actor,
    kvStore,
    fetchImpl,
    sleepImpl: noSleep,
    now: FIXED_NOW,
    billingEvent: 'mcp-diff-query',
  });
  assert.equal(mcpRes.records.length, 2);
  assert.equal(mcpRes.stats.truncated_by_charge_limit, false);
  assert.equal(mcpRes.stats.snapshot_updated, true);
});

test('Standby MCP forwards X-Actor-Request-ID and serializes concurrent snapshot-default commits', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  const seenRequestIds = [];
  actor.charge = async ({ eventName, count, requestId }) => {
    seenRequestIds.push(requestId);
    if (!requestId) {
      throw new Error(`Missing requestId for multi-tenant charge ${eventName}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    actor._charges.push({ eventName, count, requestId });
    return { chargedCount: count, eventChargeLimitReached: false };
  };
  const kvStore = await actor.openKeyValueStore('default');
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes('510k.json')) {
      return jsonResponse({
        meta: { results: { total: 1 } },
        results: [{ k_number: 'K269001', applicant: 'A', device_name: 'D1', decision_date: '20261221' }],
      });
    }
    return jsonResponse({
      meta: { results: { total: 1 } },
      results: [{ recall_number: 'D-1001-2026', classification: 'Class II', status: 'Ongoing', recalling_firm: 'F' }],
    });
  };

  const server = createMcpServer({ actor, kvStore, fetchImpl, sleepImpl: noSleep, nowImpl: () => FIXED_NOW });
  const bound = await server.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${bound.port}`;
  try {
    const optRes = await fetch(`${baseUrl}/mcp`, { method: 'OPTIONS' });
    assert.ok(optRes.headers.get('access-control-allow-headers').includes('X-Actor-Request-Id'));
    assert.ok(optRes.headers.get('access-control-allow-methods').includes('DELETE'));

    const callTool = (id, name, reqId) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': reqId },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { onlyNew: true } } }),
      }).then((r) => r.json());

    const [r1, r2] = await Promise.all([
      callTool(1, 'get_fda_510k_diff', 'req-510k-1'),
      callTool(2, 'get_fda_recall_alerts', 'req-rec-1'),
    ]);
    assert.equal(r1.result.isError, false);
    assert.equal(r2.result.isError, false);
    assert.equal(seenRequestIds.length, 2);
    assert.ok(seenRequestIds.includes('req-510k-1'));
    assert.ok(seenRequestIds.includes('req-rec-1'));

    const snap = await kvStore.getValue('snapshot-default');
    assert.deepEqual(
      Object.keys(snap.records).sort(),
      ['fda_510k:K269001', 'fda_recalls:D-1001-2026'],
    );

    const r3 = await callTool(3, 'get_fda_510k_diff', 'req-510k-2');
    assert.equal(r3.result.structuredContent.records.length, 0);
    assert.equal(actor._charges.length, 2);
  } finally {
    await server.close();
  }
});

test('MCP HTTP tools/call returns isError CHARGE_LIMIT_REACHED and leaves KV snapshot unchanged when spend cap blocks all records', async () => {
  const actor = createLocalActorShim({ inMemory: true });
  actor.charge = async ({ eventName, count }) => {
    actor._charges.push({ eventName, count, limited: true });
    return { chargedCount: 0, eventChargeLimitReached: true };
  };
  const kvStore = await actor.openKeyValueStore('mcp');
  const fetchImpl = async () =>
    jsonResponse({
      meta: { results: { total: 1 } },
      results: [
        { k_number: 'K269555', applicant: 'CapMed Inc', device_name: 'Infusion Monitor', decision_date: '20261224' },
      ],
    });

  const server = createMcpServer({ actor, kvStore, fetchImpl, sleepImpl: noSleep, nowImpl: () => FIXED_NOW });
  const bound = await server.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${bound.port}`;
  try {
    const httpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Actor-Request-ID': 'req-cap-1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'get_fda_510k_diff',
          arguments: { onlyNew: true, snapshotKey: 'mcp-http-cap' },
        },
      }),
    });
    assert.equal(httpRes.status, 200);
    const res = await httpRes.json();
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.errorCode, 'CHARGE_LIMIT_REACHED');
    assert.equal(res.result.structuredContent.code, 'CHARGE_LIMIT_REACHED');
    assert.equal(res.result.structuredContent.records.length, 0);
    assert.equal(res.result.structuredContent.stats.truncated_by_charge_limit, true);
    assert.equal(res.result.structuredContent.billing.charge_limit_reached, true);
    assert.equal(res.result.structuredContent.billing.charged_count, 0);
    assert.equal(JSON.parse(res.result.content[0].text).errorCode, 'CHARGE_LIMIT_REACHED');
    assert.equal(await kvStore.getValue('snapshot-mcp-http-cap'), null);
  } finally {
    await server.close();
  }
});
