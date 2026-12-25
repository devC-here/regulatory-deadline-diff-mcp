import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicWriteJson } from './apify-adapter.mjs';

export const DEFAULT_MAX_SNAPSHOT_ENTRIES = 50_000;

const VOLATILE_FIELDS = new Set([
  'diff_status',
  'changed_fields',
  'field_changes',
  'previous_hash',
  'current_hash',
  'fetched_at',
  '_hash',
]);

export function sanitizeSnapshotKey(rawKey = 'default') {
  const cleaned = String(rawKey ?? 'default')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '_');
  const sliced = cleaned.slice(0, 80);
  return sliced || 'default';
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
  return `{${entries.join(',')}}`;
}

export function canonicalizeRecord(record) {
  const clean = {};
  for (const [k, v] of Object.entries(record ?? {})) {
    if (VOLATILE_FIELDS.has(k) || v === undefined) continue;
    clean[k] = v;
  }
  return clean;
}

export function computeRecordHash(record) {
  return createHash('sha256')
    .update(stableStringify(canonicalizeRecord(record)), 'utf8')
    .digest('hex');
}

export function diffRecordFields(previousFields, currentFields) {
  if (!previousFields || typeof previousFields !== 'object') {
    return { changedFields: [], fieldChanges: {} };
  }
  const allKeys = new Set([...Object.keys(previousFields), ...Object.keys(currentFields)]);
  const changedFields = [];
  const fieldChanges = {};

  for (const key of [...allKeys].sort()) {
    const prevVal = previousFields[key];
    const currVal = currentFields[key];
    if (stableStringify(prevVal) !== stableStringify(currVal)) {
      changedFields.push(key);
      fieldChanges[key] = {
        before: prevVal ?? null,
        after: currVal ?? null,
      };
    }
  }

  return { changedFields, fieldChanges };
}

async function readSnapshot({ kvStore, snapshotFilePath, kvRecordKey }) {
  if (kvStore && typeof kvStore.getValue === 'function') {
    const data = await kvStore.getValue(kvRecordKey);
    return data ?? null;
  }
  if (snapshotFilePath) {
    try {
      const raw = await readFile(snapshotFilePath, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }
  return null;
}

async function writeSnapshot({ kvStore, snapshotFilePath, kvRecordKey, payload }) {
  if (kvStore && typeof kvStore.setValue === 'function') {
    await kvStore.setValue(kvRecordKey, payload);
    return;
  }
  if (snapshotFilePath) {
    await atomicWriteJson(snapshotFilePath, payload);
  }
}

function normalizeStoredEntries(rawSnapshot) {
  if (!rawSnapshot || typeof rawSnapshot !== 'object') {
    return new Map();
  }
  const rawRecords = rawSnapshot.records && typeof rawSnapshot.records === 'object'
    ? rawSnapshot.records
    : rawSnapshot;

  const map = new Map();
  for (const [id, entry] of Object.entries(rawRecords)) {
    if (typeof entry === 'string') {
      // Legacy flat `{ [record_id]: sha256 }` map compatibility
      map.set(id, { hash: entry, fields: null, updatedAt: null });
    } else if (entry && typeof entry === 'object' && typeof entry.hash === 'string') {
      map.set(id, {
        hash: entry.hash,
        fields: entry.fields && typeof entry.fields === 'object' ? entry.fields : null,
        updatedAt: entry.updatedAt ?? null,
      });
    }
  }
  return map;
}

function pruneSnapshotMap(map, maxEntries) {
  if (map.size <= maxEntries) return;
  const sorted = [...map.entries()].sort((a, b) => {
    const ta = a[1].updatedAt ?? '';
    const tb = b[1].updatedAt ?? '';
    return ta.localeCompare(tb);
  });
  const dropCount = map.size - maxEntries;
  for (let i = 0; i < dropCount; i++) {
    map.delete(sorted[i][0]);
  }
}

/**
 * Classifies records as NEW / CHANGED / UNCHANGED against a persistent SHA-256 snapshot.
 * Supports Apify KV stores and atomic local JSON file fallback.
 */
export async function applyDiff({
  records,
  kvStore = null,
  snapshotFilePath = null,
  snapshotKey = 'default',
  onlyNew = true,
  dryRun = false,
  maxEntries = DEFAULT_MAX_SNAPSHOT_ENTRIES,
  now = new Date(),
} = {}) {
  const safeKey = sanitizeSnapshotKey(snapshotKey);
  const kvRecordKey = `snapshot-${safeKey}`;
  const timestamp = (now instanceof Date ? now : new Date(now)).toISOString();

  const existingRaw = await readSnapshot({ kvStore, snapshotFilePath, kvRecordKey });
  const existed = existingRaw !== null;
  const snapshotMap = normalizeStoredEntries(existingRaw);

  const seenIds = new Set();
  const annotated = [];
  let newCount = 0;
  let changedCount = 0;
  let unchangedCount = 0;
  let snapshotMutated = false;

  for (const record of records ?? []) {
    const recordId = String(record?.record_id ?? '').trim();
    if (!recordId || seenIds.has(recordId)) continue;
    seenIds.add(recordId);

    const canonical = canonicalizeRecord(record);
    const currentHash = createHash('sha256')
      .update(stableStringify(canonical), 'utf8')
      .digest('hex');

    const prev = snapshotMap.get(recordId);

    if (!prev) {
      newCount++;
      snapshotMutated = true;
      annotated.push({
        ...record,
        diff_status: 'NEW',
        changed_fields: [],
      });
      snapshotMap.set(recordId, {
        hash: currentHash,
        fields: canonical,
        updatedAt: timestamp,
      });
    } else if (prev.hash === currentHash) {
      unchangedCount++;
      annotated.push({
        ...record,
        diff_status: 'UNCHANGED',
        changed_fields: [],
      });
    } else {
      changedCount++;
      snapshotMutated = true;
      const { changedFields, fieldChanges } = diffRecordFields(prev.fields, canonical);
      annotated.push({
        ...record,
        diff_status: 'CHANGED',
        changed_fields: changedFields,
        ...(changedFields.length > 0 ? { field_changes: fieldChanges } : {}),
      });
      snapshotMap.set(recordId, {
        hash: currentHash,
        fields: canonical,
        updatedAt: timestamp,
      });
    }
  }

  const emitted = onlyNew
    ? annotated.filter((item) => item.diff_status !== 'UNCHANGED')
    : annotated;

  let snapshotUpdated = false;
  if (!dryRun && (kvStore || snapshotFilePath) && (snapshotMutated || !existed)) {
    pruneSnapshotMap(snapshotMap, maxEntries);
    const serializedRecords = {};
    for (const [id, entry] of snapshotMap.entries()) {
      serializedRecords[id] = entry;
    }
    await writeSnapshot({
      kvStore,
      snapshotFilePath,
      kvRecordKey,
      payload: {
        version: 1,
        snapshotKey: safeKey,
        updatedAt: timestamp,
        records: serializedRecords,
      },
    });
    snapshotUpdated = true;
  }

  return {
    records: emitted,
    stats: {
      total_fetched: annotated.length,
      new_count: newCount,
      changed_count: changedCount,
      unchanged_count: unchangedCount,
      emitted_count: emitted.length,
      only_new: Boolean(onlyNew),
      dry_run: Boolean(dryRun),
      snapshot_key: safeKey,
      snapshot_updated: snapshotUpdated,
      snapshot_size: snapshotMap.size,
    },
  };
}
