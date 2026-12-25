import { fetchJsonResponse, ValidationError } from '../http.mjs';

export const SEC_SUBMISSIONS_BASE_URL = 'https://data.sec.gov/submissions';
export const SEC_ARCHIVES_BASE_URL = 'https://www.sec.gov/Archives/edgar/data';

export const SEC_8K_ITEM_LABELS = {
  '1.01': 'Entry into a Material Definitive Agreement',
  '1.02': 'Termination of a Material Definitive Agreement',
  '1.03': 'Bankruptcy or Receivership',
  '1.04': 'Mine Safety - Reporting of Shutdowns and Patterns of Violations',
  '1.05': 'Material Cybersecurity Incidents',
  '2.01': 'Completion of Acquisition or Disposition of Assets',
  '2.02': 'Results of Operations and Financial Condition',
  '2.03': 'Creation of a Direct Financial Obligation or Off-Balance Sheet Arrangement',
  '2.04': 'Triggering Events That Accelerate or Increase a Direct Financial Obligation',
  '2.05': 'Costs Associated with Exit or Disposal Activities',
  '2.06': 'Material Impairments',
  '3.01': 'Notice of Delisting or Failure to Satisfy a Continued Listing Rule',
  '3.02': 'Unregistered Sales of Equity Securities',
  '3.03': 'Material Modification to Rights of Security Holders',
  '4.01': 'Changes in Registrant Certifying Accountant',
  '4.02': 'Non-Reliance on Previously Issued Financial Statements',
  '5.01': 'Changes in Control of Registrant',
  '5.02': 'Departure/Election of Directors or Certain Officers; Compensatory Arrangements',
  '5.03': 'Amendments to Articles of Incorporation or Bylaws; Change in Fiscal Year',
  '5.04': 'Temporary Suspension of Trading Under Employee Benefit Plans',
  '5.05': 'Amendments to Code of Ethics or Waiver',
  '5.06': 'Change in Shell Company Status',
  '5.07': 'Submission of Matters to a Vote of Security Holders',
  '5.08': 'Shareholder Director Nominations',
  '6.01': 'ABS Informational and Computational Material',
  '6.02': 'Change of Servicer or Trustee',
  '6.03': 'Change in Credit Enhancement or Other External Support',
  '6.04': 'Failure to Make a Required Distribution',
  '6.05': 'Securities Act Updating Disclosure',
  '6.06': 'Static Pool',
  '7.01': 'Regulation FD Disclosure',
  '8.01': 'Other Events',
  '9.01': 'Financial Statements and Exhibits',
};

const PLACEHOLDER_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'localhost',
  'invalid',
  'yourcompany.com',
  'yourdomain.com',
  'domain.com',
  'samplecompany.com',
  'company.com',
  'email.com',
]);

const GENERIC_UA_PATTERNS = [
  /^mozilla\//i,
  /^curl\//i,
  /^python-requests\//i,
  /^node-fetch\//i,
  /^undici\b/i,
  /\bchangeme\b/i,
  /\bplaceholder\b/i,
  /\btodo\b/i,
  /\buser@email\.com\b/i,
  /\byour@email\.com\b/i,
];

const EMAIL_PATTERN = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/;

export function validateSecUserAgent(rawUserAgent) {
  const ua = String(rawUserAgent ?? '').trim();
  if (!ua || ua.length < 10 || ua.length > 200) {
    throw new ValidationError(
      'SEC EDGAR requires a descriptive User-Agent header with your app/org name and real contact email (e.g. "AcmeCompliance/1.0 regulatory@acme-med.org").',
      'INVALID_SEC_USER_AGENT',
    );
  }

  for (const pattern of GENERIC_UA_PATTERNS) {
    if (pattern.test(ua)) {
      throw new ValidationError(
        `SEC EDGAR User-Agent "${ua}" looks generic or placeholder. Provide "<AppName/Version> <contact@your-real-domain.com>".`,
        'INVALID_SEC_USER_AGENT',
      );
    }
  }

  const emailMatch = ua.match(EMAIL_PATTERN);
  if (!emailMatch) {
    throw new ValidationError(
      'SEC EDGAR User-Agent must include a valid contact email address (e.g. "AcmeCompliance/1.0 regulatory@acme-med.org").',
      'INVALID_SEC_USER_AGENT',
    );
  }

  const domain = emailMatch[2].toLowerCase();
  if (
    PLACEHOLDER_DOMAINS.has(domain) ||
    domain.endsWith('.example') ||
    domain.endsWith('.invalid') ||
    domain.endsWith('.localhost')
  ) {
    throw new ValidationError(
      `SEC EDGAR User-Agent uses placeholder domain "${domain}". Provide a real contact email via secUserAgent or SEC_USER_AGENT.`,
      'INVALID_SEC_USER_AGENT',
    );
  }

  const beforeEmail = ua.slice(0, emailMatch.index).trim();
  if (beforeEmail.length < 2 || !/[A-Za-z]/.test(beforeEmail)) {
    throw new ValidationError(
      'SEC EDGAR User-Agent must include an app or organization name before the contact email.',
      'INVALID_SEC_USER_AGENT',
    );
  }

  return ua;
}

export function normalizeCik(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^CIK\s*/i, '');

  if (!/^\d{1,10}$/.test(cleaned)) {
    throw new ValidationError(`Invalid SEC CIK "${raw}". Expected 1 to 10 numeric digits.`, 'INVALID_CIK');
  }

  const padded = cleaned.padStart(10, '0');
  if (padded === '0000000000') {
    throw new ValidationError('Invalid SEC CIK "0000000000".', 'INVALID_CIK');
  }
  return padded;
}

export function normalizeCikList(cikList) {
  const arr = Array.isArray(cikList) ? cikList : cikList ? [cikList] : [];
  if (arr.length === 0) {
    throw new ValidationError('sec_8k requires at least one CIK in cikList.', 'MISSING_CIK_LIST');
  }
  return [...new Set(arr.map(normalizeCik))];
}

export function normalizeForms(secForms) {
  const arr = Array.isArray(secForms) && secForms.length > 0 ? secForms : ['8-K'];
  return new Set(arr.map((f) => String(f ?? '').trim().toUpperCase()).filter(Boolean));
}

export function parseSecItems(rawItems) {
  if (!rawItems) return [];
  const rawList = Array.isArray(rawItems)
    ? rawItems
    : String(rawItems).split(/[,\s;]+/);
  return [...new Set(rawList.map((code) => String(code ?? '').trim()).filter(Boolean))];
}

export function labelSecItems(itemCodes) {
  return itemCodes.map((code) => ({
    code,
    label: SEC_8K_ITEM_LABELS[code] ?? 'Other / Unmapped SEC Item',
  }));
}

export function buildEdgarFilingUrl(cik10, accessionNumber, primaryDocument) {
  const cikNumeric = String(Number(cik10));
  const accessionClean = String(accessionNumber ?? '').replace(/-/g, '');
  const doc = String(primaryDocument ?? '').trim() || `${accessionClean}-index.htm`;
  const encodedDoc = doc
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${SEC_ARCHIVES_BASE_URL}/${cikNumeric}/${accessionClean}/${encodedDoc}`;
}

function getCutoffIso(daysBack, now) {
  const endDate = now instanceof Date ? now : new Date(now);
  const clampedDays = Math.max(1, Math.min(3650, Math.floor(Number(daysBack ?? 30) || 30)));
  const startDate = new Date(endDate.getTime() - clampedDays * 86_400_000);
  return startDate.toISOString().slice(0, 10);
}

function matchesSearch(record, searchTerm) {
  const q = String(searchTerm ?? '').trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    record.entity_name,
    record.form,
    record.accession_number,
    record.primary_doc_description,
    record.items.join(' '),
    record.item_labels.map((item) => `${item.code} ${item.label}`).join(' '),
    record.tickers.join(' '),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

export function extractSecFilingsFromSubmission(payload, {
  cik10,
  formsSet,
  cutoffIso,
  search = '',
}) {
  const recent = payload?.filings?.recent;
  if (!recent || typeof recent !== 'object') return [];

  const accessionNumbers = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [];
  const forms = Array.isArray(recent.form) ? recent.form : [];
  const filingDates = Array.isArray(recent.filingDate) ? recent.filingDate : [];
  const reportDates = Array.isArray(recent.reportDate) ? recent.reportDate : [];
  const acceptanceDates = Array.isArray(recent.acceptanceDateTime) ? recent.acceptanceDateTime : [];
  const primaryDocuments = Array.isArray(recent.primaryDocument) ? recent.primaryDocument : [];
  const primaryDescriptions = Array.isArray(recent.primaryDocDescription) ? recent.primaryDocDescription : [];
  const itemsColumn = Array.isArray(recent.items) ? recent.items : [];

  const entityName = payload?.name ?? null;
  const tickers = Array.isArray(payload?.tickers) ? payload.tickers : [];
  const rowCount = Math.min(accessionNumbers.length, forms.length, filingDates.length);

  const results = [];
  for (let i = 0; i < rowCount; i++) {
    const form = String(forms[i] ?? '').trim().toUpperCase();
    const filingDate = String(filingDates[i] ?? '').trim().slice(0, 10);
    const accessionNumber = String(accessionNumbers[i] ?? '').trim();

    if (!accessionNumber || !formsSet.has(form)) continue;
    if (cutoffIso && filingDate && filingDate < cutoffIso) continue;

    const items = parseSecItems(itemsColumn[i]);
    const itemLabels = labelSecItems(items);
    const primaryDocument = primaryDocuments[i] ? String(primaryDocuments[i]).trim() : null;

    const record = {
      record_id: `sec_edgar:${cik10}:${accessionNumber}`,
      source: 'sec_8k',
      cik: cik10,
      entity_name: entityName,
      tickers,
      form,
      accession_number: accessionNumber,
      filing_date: filingDate || null,
      report_date: reportDates[i] ? String(reportDates[i]).trim().slice(0, 10) : null,
      acceptance_date_time: acceptanceDates[i] ?? null,
      items,
      item_labels: itemLabels,
      primary_document: primaryDocument,
      primary_doc_description: primaryDescriptions[i] ?? null,
      url: buildEdgarFilingUrl(cik10, accessionNumber, primaryDocument),
    };

    if (matchesSearch(record, search)) {
      results.push(record);
    }
  }

  return results;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchSecFilings({
  cikList,
  secForms = ['8-K'],
  daysBack = 30,
  limit = 25,
  search = '',
  secUserAgent = '',
  now = new Date(),
  fetchImpl,
  sleepImpl = defaultSleep,
  timeoutMs,
  maxBytes,
  minDelayMs = 120,
} = {}) {
  const userAgent = validateSecUserAgent(secUserAgent || process.env.SEC_USER_AGENT || '');
  const normalizedCiks = normalizeCikList(cikList);
  const formsSet = normalizeForms(secForms);
  const cutoffIso = getCutoffIso(daysBack, now);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit ?? 25) || 25)));

  const collected = [];
  for (let i = 0; i < normalizedCiks.length; i++) {
    const cik10 = normalizedCiks[i];
    if (i > 0 && minDelayMs > 0) {
      await sleepImpl(minDelayMs);
    }
    const url = `${SEC_SUBMISSIONS_BASE_URL}/CIK${cik10}.json`;
    const res = await fetchJsonResponse(url, {
      fetchImpl,
      sleepImpl,
      timeoutMs,
      maxBytes,
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
      },
    });
    const rows = extractSecFilingsFromSubmission(res.data, {
      cik10,
      formsSet,
      cutoffIso,
      search,
    });
    collected.push(...rows);
  }

  collected.sort((a, b) => {
    const byDate = (b.filing_date ?? '').localeCompare(a.filing_date ?? '');
    if (byDate !== 0) return byDate;
    return (b.acceptance_date_time ?? b.accession_number ?? '').localeCompare(
      a.acceptance_date_time ?? a.accession_number ?? '',
    );
  });

  const records = collected.slice(0, safeLimit);

  return {
    source: 'sec_8k',
    records,
    total: collected.length,
    fetched_at: (now instanceof Date ? now : new Date(now)).toISOString(),
    date_window: {
      from: cutoffIso,
      to: (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 10),
    },
    ciks_queried: normalizedCiks,
  };
}
