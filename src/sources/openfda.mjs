import { fetchJsonResponse, HttpError, redactUrl, ValidationError } from '../http.mjs';

export const OPENFDA_BASE_URL = 'https://api.fda.gov';

export const OPENFDA_ENDPOINTS = {
  fda_510k: '/device/510k.json',
  fda_recalls: '/drug/enforcement.json',
  fda_approvals: '/drug/drugsfda.json',
};

export function clampLimit(limit, fallback = 25) {
  const num = Number(limit ?? fallback);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(100, Math.floor(num)));
}

export function clampDaysBack(daysBack, fallback = 30) {
  const num = Number(daysBack ?? fallback);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(3650, Math.floor(num)));
}

export function formatFdaYmd(date) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

export function parseFdaDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  return s;
}

export function buildDateWindow(daysBack = 30, now = new Date()) {
  const endDate = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const safeDays = clampDaysBack(daysBack);
  const startDate = new Date(endDate.getTime() - safeDays * 86_400_000);
  return {
    fromYmd: formatFdaYmd(startDate),
    toYmd: formatFdaYmd(endDate),
    fromIso: `${formatFdaYmd(startDate).slice(0, 4)}-${formatFdaYmd(startDate).slice(4, 6)}-${formatFdaYmd(startDate).slice(6, 8)}`,
    toIso: `${formatFdaYmd(endDate).slice(0, 4)}-${formatFdaYmd(endDate).slice(4, 6)}-${formatFdaYmd(endDate).slice(6, 8)}`,
  };
}

function sanitizeSearchTerm(raw) {
  return String(raw ?? '')
    .replace(/["\\\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSearchClause(source, rawSearch, dateRange) {
  const dateField = {
    fda_510k: 'decision_date',
    fda_recalls: 'report_date',
    fda_approvals: 'submissions.submission_status_date',
  }[source];

  const dateClause = `${dateField}:[${dateRange.fromYmd} TO ${dateRange.toYmd}]`;
  const trimmed = String(rawSearch ?? '').trim();
  if (!trimmed) {
    return dateClause;
  }

  // Pass explicit openFDA field expressions directly (e.g. classification:"Class I")
  if (/^[a-z0-9_.]+\s*:/i.test(trimmed)) {
    return `(${trimmed}) AND ${dateClause}`;
  }

  const term = sanitizeSearchTerm(trimmed);
  if (!term) return dateClause;

  const fieldGroups = {
    fda_510k: ['device_name', 'applicant', 'product_code'],
    fda_recalls: ['reason_for_recall', 'product_description', 'recalling_firm', 'classification'],
    fda_approvals: ['sponsor_name', 'products.brand_name', 'products.active_ingredients.name', 'application_number'],
  };

  const fields = fieldGroups[source] ?? [];
  const orClause = fields.map((f) => `${f}:"${term}"`).join(' OR ');
  return `(${orClause}) AND ${dateClause}`;
}

function buildOpenFdaUrl({ source, search, dateRange, limit, apiKey, sortField }) {
  const endpoint = OPENFDA_ENDPOINTS[source];
  if (!endpoint) {
    throw new ValidationError(`Unsupported openFDA source: ${source}`);
  }
  const url = new URL(`${OPENFDA_BASE_URL}${endpoint}`);
  url.searchParams.set('search', buildSearchClause(source, search, dateRange));
  url.searchParams.set('limit', String(limit));
  if (sortField) {
    url.searchParams.set('sort', `${sortField}:desc`);
  }
  if (apiKey && String(apiKey).trim()) {
    url.searchParams.set('api_key', String(apiKey).trim());
  }
  return url.toString();
}

function uniqueSorted(values) {
  return [...new Set(values.map((v) => String(v ?? '').trim()).filter(Boolean))].sort();
}

export function normalize510kRecord(raw) {
  const kNumber = String(raw?.k_number ?? '').trim();
  if (!kNumber) return null;
  return {
    record_id: `fda_510k:${kNumber}`,
    source: 'fda_510k',
    k_number: kNumber,
    applicant: raw?.applicant ?? null,
    device_name: raw?.device_name ?? raw?.openfda?.device_name ?? null,
    decision_date: parseFdaDate(raw?.decision_date),
    decision_code: raw?.decision_code ?? null,
    product_code: raw?.product_code ?? null,
    advisory_committee: raw?.advisory_committee ?? null,
    url: `https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpmn/pmn.cfm?ID=${encodeURIComponent(kNumber)}`,
  };
}

export function normalizeRecallRecord(raw) {
  const recallNumber = String(raw?.recall_number ?? '').trim();
  if (!recallNumber) return null;
  const eventId = raw?.event_id ? String(raw.event_id).trim() : null;
  return {
    record_id: `fda_recalls:${recallNumber}`,
    source: 'fda_recalls',
    recall_number: recallNumber,
    event_id: eventId,
    classification: raw?.classification ?? null,
    status: raw?.status ?? null,
    recalling_firm: raw?.recalling_firm ?? null,
    reason_for_recall: raw?.reason_for_recall ?? null,
    product_description: raw?.product_description ?? null,
    report_date: parseFdaDate(raw?.report_date),
    distribution_pattern: raw?.distribution_pattern ?? null,
    state: raw?.state ?? null,
    country: raw?.country ?? null,
    url: eventId
      ? `https://www.accessdata.fda.gov/scripts/ires/index.cfm?Event=${encodeURIComponent(eventId)}`
      : 'https://www.accessdata.fda.gov/scripts/ires/index.cfm',
  };
}

export function normalizeApprovalRecords(raw, { fromIso = null, toIso = null } = {}) {
  const applicationNumber = String(raw?.application_number ?? '').trim();
  if (!applicationNumber) return [];

  const brandNames = uniqueSorted([
    ...(Array.isArray(raw?.products) ? raw.products.map((p) => p?.brand_name) : []),
    ...(Array.isArray(raw?.openfda?.brand_name) ? raw.openfda.brand_name : []),
  ]);

  const numericApplNo = applicationNumber.replace(/^[A-Za-z]+/, '');
  const url = `https://www.accessdata.fda.gov/scripts/cder/daf/index.cfm?event=overview.process&ApplNo=${encodeURIComponent(numericApplNo || applicationNumber)}`;

  const submissions = Array.isArray(raw?.submissions) ? raw.submissions : [];
  const normalizedSubs = submissions
    .map((sub) => ({
      submission_type: sub?.submission_type ?? null,
      submission_number: sub?.submission_number ?? null,
      submission_status: sub?.submission_status ?? null,
      submission_status_date: parseFdaDate(sub?.submission_status_date),
      submission_class_code: sub?.submission_class_code ?? null,
    }))
    .sort((a, b) => (b.submission_status_date ?? '').localeCompare(a.submission_status_date ?? ''));

  let selected = normalizedSubs;
  if (fromIso && toIso && normalizedSubs.length > 0) {
    const inWindow = normalizedSubs.filter(
      (s) => s.submission_status_date && s.submission_status_date >= fromIso && s.submission_status_date <= toIso,
    );
    selected = inWindow.length > 0 ? inWindow : [normalizedSubs[0]];
  }

  if (selected.length === 0) {
    return [
      {
        record_id: `fda_approvals:${applicationNumber}`,
        source: 'fda_approvals',
        application_number: applicationNumber,
        sponsor_name: raw?.sponsor_name ?? null,
        brand_names: brandNames,
        submission_type: null,
        submission_number: null,
        submission_status: null,
        submission_status_date: null,
        submission_class_code: null,
        url,
      },
    ];
  }

  return selected.map((sub) => {
    const subKey = `${sub.submission_type ?? 'SUB'}-${sub.submission_number ?? sub.submission_status_date ?? '0'}`;
    return {
      record_id: `fda_approvals:${applicationNumber}:${subKey}`,
      source: 'fda_approvals',
      application_number: applicationNumber,
      sponsor_name: raw?.sponsor_name ?? null,
      brand_names: brandNames,
      submission_type: sub.submission_type,
      submission_number: sub.submission_number,
      submission_status: sub.submission_status,
      submission_status_date: sub.submission_status_date,
      submission_class_code: sub.submission_class_code,
      url,
    };
  });
}

async function fetchOpenFdaEndpoint({
  source,
  search = '',
  daysBack = 30,
  limit = 25,
  apiKey = '',
  sortField,
  now = new Date(),
  fetchImpl,
  sleepImpl,
  timeoutMs,
  maxBytes,
}) {
  const safeLimit = clampLimit(limit);
  const dateRange = buildDateWindow(daysBack, now);
  const url = buildOpenFdaUrl({
    source,
    search,
    dateRange,
    limit: safeLimit,
    apiKey: apiKey || process.env.OPENFDA_API_KEY || '',
    sortField,
  });

  const response = await fetchJsonResponse(url, {
    fetchImpl,
    sleepImpl,
    timeoutMs,
    maxBytes,
    allowStatuses: [404],
  });

  if (response.status === 404) {
    if (response.data?.error?.code === 'NOT_FOUND') {
      return {
        source,
        records: [],
        total: 0,
        fetched_at: (now instanceof Date ? now : new Date(now)).toISOString(),
        date_window: { from: dateRange.fromIso, to: dateRange.toIso },
      };
    }
    throw new HttpError(`Unexpected HTTP 404 from openFDA ${source}`, {
      status: 404,
      url: redactUrl(url),
      bodySnippet: JSON.stringify(response.data ?? {}).slice(0, 200),
      code: 'HTTP_ERROR',
    });
  }

  const rawResults = Array.isArray(response.data?.results) ? response.data.results : [];
  let records = [];

  if (source === 'fda_510k') {
    records = rawResults
      .map(normalize510kRecord)
      .filter(Boolean)
      .sort((a, b) => (b.decision_date ?? '').localeCompare(a.decision_date ?? ''))
      .slice(0, safeLimit);
  } else if (source === 'fda_recalls') {
    records = rawResults
      .map(normalizeRecallRecord)
      .filter(Boolean)
      .sort((a, b) => (b.report_date ?? '').localeCompare(a.report_date ?? ''))
      .slice(0, safeLimit);
  } else if (source === 'fda_approvals') {
    records = rawResults
      .flatMap((row) => normalizeApprovalRecords(row, dateRange))
      .sort((a, b) => (b.submission_status_date ?? '').localeCompare(a.submission_status_date ?? ''))
      .slice(0, safeLimit);
  }

  return {
    source,
    records,
    total: Number(response.data?.meta?.results?.total ?? records.length),
    fetched_at: (now instanceof Date ? now : new Date(now)).toISOString(),
    date_window: { from: dateRange.fromIso, to: dateRange.toIso },
  };
}

export function fetchFda510k(options = {}) {
  return fetchOpenFdaEndpoint({ ...options, source: 'fda_510k', sortField: 'decision_date' });
}

export function fetchFdaRecalls(options = {}) {
  return fetchOpenFdaEndpoint({ ...options, source: 'fda_recalls', sortField: 'report_date' });
}

export function fetchFdaApprovals(options = {}) {
  return fetchOpenFdaEndpoint({
    ...options,
    source: 'fda_approvals',
    sortField: 'submissions.submission_status_date',
  });
}
