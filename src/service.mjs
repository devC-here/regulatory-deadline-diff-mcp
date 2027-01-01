import { ValidationError } from './http.mjs';
import { applyDiff } from './diff-store.mjs';
import {
  clampDaysBack,
  clampLimit,
  fetchFda510k,
  fetchFdaApprovals,
  fetchFdaRecalls,
} from './sources/openfda.mjs';
import { fetchSecFilings } from './sources/sec-edgar.mjs';

export const SUPPORTED_SOURCES = new Set([
  'fda_510k',
  'fda_recalls',
  'fda_approvals',
  'sec_8k',
  'all',
]);

export const EVENT_PRICES_USD = {
  'record-emitted': 0.005,
  'mcp-diff-query': 0.02,
};

async function chargeIfBillable(actor, eventName, count, requestId) {
  const qty = Number(count);
  const unitPrice = EVENT_PRICES_USD[eventName] ?? 0;
  if (!eventName || !Number.isFinite(qty) || qty <= 0) {
    return {
      event_name: eventName ?? null,
      charged_count: 0,
      unit_price_usd: unitPrice,
      estimated_usd: 0,
      charge_limit_reached: false,
    };
  }
  if (!actor || typeof actor.charge !== 'function') {
    return {
      event_name: eventName,
      charged_count: 0,
      unit_price_usd: unitPrice,
      estimated_usd: 0,
      charge_limit_reached: false,
    };
  }
  const chargeParams = { eventName, count: qty, ...(requestId ? { requestId } : {}) };
  const chargeRes = await actor.charge(chargeParams);
  const rawCharged = chargeRes?.chargedCount;
  const parsedCharged = rawCharged === undefined || rawCharged === null ? qty : Number(rawCharged);
  const chargedCount = Number.isFinite(parsedCharged)
    ? Math.max(0, Math.min(qty, Math.floor(parsedCharged)))
    : 0;
  return {
    event_name: eventName,
    charged_count: chargedCount,
    unit_price_usd: unitPrice,
    estimated_usd: Number((chargedCount * unitPrice).toFixed(6)),
    charge_limit_reached: Boolean(chargeRes?.eventChargeLimitReached),
  };
}

function normalizeBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

export async function executeRegulatoryDiff({
  input = {},
  actor = null,
  kvStore = null,
  snapshotFilePath = null,
  fetchImpl,
  sleepImpl,
  now = new Date(),
  billingEvent = 'record-emitted',
  requestId = undefined,
  defaultSecUserAgent = '',
  defaultOpenFdaApiKey = '',
} = {}) {
  const source = String(input.source ?? 'fda_510k').trim();
  if (!SUPPORTED_SOURCES.has(source)) {
    throw new ValidationError(
      `Unsupported source "${source}". Must be one of: ${[...SUPPORTED_SOURCES].join(', ')}.`,
      'INVALID_SOURCE',
    );
  }

  const search = String(input.search ?? '').trim();
  const daysBack = clampDaysBack(input.daysBack, 30);
  const limit = clampLimit(input.limit, 25);
  const onlyNew = normalizeBoolean(input.onlyNew, true);
  const dryRun = normalizeBoolean(input.dryRun, false);
  const snapshotKey = String(input.snapshotKey ?? 'default').trim() || 'default';
  const cikList = Array.isArray(input.cikList) ? input.cikList : [];
  const secForms = Array.isArray(input.secForms) && input.secForms.length > 0 ? input.secForms : ['8-K'];
  const secUserAgent = String(input.secUserAgent ?? defaultSecUserAgent ?? process.env.SEC_USER_AGENT ?? '').trim();
  const apiKey = String(input.openFdaApiKey ?? defaultOpenFdaApiKey ?? process.env.OPENFDA_API_KEY ?? '').trim();

  const tasks = [];
  const warnings = [];

  const commonOpts = { daysBack, limit, search, now, fetchImpl, sleepImpl };

  if (source === 'fda_510k' || source === 'all') {
    tasks.push({
      name: 'fda_510k',
      run: () => fetchFda510k({ ...commonOpts, apiKey }),
    });
  }
  if (source === 'fda_recalls' || source === 'all') {
    tasks.push({
      name: 'fda_recalls',
      run: () => fetchFdaRecalls({ ...commonOpts, apiKey }),
    });
  }
  if (source === 'fda_approvals' || source === 'all') {
    tasks.push({
      name: 'fda_approvals',
      run: () => fetchFdaApprovals({ ...commonOpts, apiKey }),
    });
  }
  if (source === 'sec_8k') {
    tasks.push({
      name: 'sec_8k',
      run: () => fetchSecFilings({ ...commonOpts, cikList, secForms, secUserAgent }),
    });
  } else if (source === 'all') {
    if (cikList.length > 0) {
      tasks.push({
        name: 'sec_8k',
        run: () => fetchSecFilings({ ...commonOpts, cikList, secForms, secUserAgent }),
      });
    } else {
      warnings.push('sec_8k skipped because cikList is empty.');
    }
  }

  const collectedRecords = [];
  const sourceSummaries = {};
  const errors = [];
  let firstError = null;

  for (const task of tasks) {
    try {
      const res = await task.run();
      collectedRecords.push(...res.records);
      sourceSummaries[task.name] = {
        status: 'ok',
        fetched: res.records.length,
        total_available: res.total,
        date_window: res.date_window,
      };
    } catch (err) {
      if (!firstError) firstError = err;
      errors.push({
        source: task.name,
        code: err?.code ?? 'ERROR',
        message: err?.message ?? String(err),
        status: err?.status ?? 0,
      });
      sourceSummaries[task.name] = {
        status: 'error',
        code: err?.code ?? 'ERROR',
        message: err?.message ?? String(err),
      };
    }
  }

  // Zero ghost charges: abort on single-source failure or total failure in multi-source mode
  if (errors.length === tasks.length) {
    throw firstError;
  }

  const diffResult = await applyDiff({
    records: collectedRecords,
    kvStore,
    snapshotFilePath,
    snapshotKey,
    onlyNew,
    dryRun,
    persistSnapshot: false,
    now,
  });

  // Strict billing safety: ONLY charge on valid non-empty responses
  const emittedCount = diffResult.records.length;
  const chargeQty = billingEvent === 'mcp-diff-query'
    ? (emittedCount > 0 ? 1 : 0)
    : emittedCount;

  const billing = await chargeIfBillable(actor, billingEvent, chargeQty, requestId);
  const activeBillingAttempted = Boolean(actor && typeof actor.charge === 'function' && chargeQty > 0);
  // Only truncate when the platform reports a spend-cap hit or a positive partial charge;
  // non-PPE SDK runs return { chargedCount: 0, eventChargeLimitReached: false } and must still deliver.
  let deliveredRecords = diffResult.records;
  let truncatedByChargeLimit = false;
  if (billingEvent === 'mcp-diff-query') {
    if (emittedCount > 0 && activeBillingAttempted && billing.charge_limit_reached && billing.charged_count === 0) {
      deliveredRecords = [];
      truncatedByChargeLimit = true;
    }
  } else if (
    emittedCount > 0
    && activeBillingAttempted
    && ((billing.charge_limit_reached && billing.charged_count < chargeQty)
      || (billing.charged_count > 0 && billing.charged_count < chargeQty))
  ) {
    deliveredRecords = diffResult.records.slice(0, billing.charged_count);
    truncatedByChargeLimit = deliveredRecords.length < emittedCount;
  }

  const deliveredRecordIds = deliveredRecords.map((record) => record.record_id);
  const { snapshotUpdated, snapshotSize } = dryRun
    ? { snapshotUpdated: false, snapshotSize: diffResult.stats.snapshot_size }
    : await diffResult.commitSnapshot(deliveredRecordIds);

  const stats = {
    ...diffResult.stats,
    emitted_count: deliveredRecords.length,
    snapshot_updated: snapshotUpdated,
    snapshot_size: snapshotSize,
    truncated_by_charge_limit: truncatedByChargeLimit,
  };

  return {
    source,
    records: deliveredRecords,
    stats,
    sources: sourceSummaries,
    billing,
    warnings,
    errors,
  };
}
