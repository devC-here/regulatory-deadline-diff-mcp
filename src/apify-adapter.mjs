import { mkdir, readFile, writeFile, rename, appendFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export async function atomicWriteJson(filePath, value) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(value, null, 2);
  try {
    await writeFile(tmpPath, payload, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function sanitizeName(name, fallback = 'default') {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned.slice(0, 80) || fallback;
}

/**
 * Zero-dependency local shim matching the subset of Apify SDK v3 used by this Actor.
 * Enables offline execution and `node --test` with zero installed `node_modules`.
 */
export function createLocalActorShim(options = {}) {
  const {
    storageDir = join(process.cwd(), 'storage'),
    input = undefined,
    inMemory = false,
  } = options;

  const kvMemory = new Map();
  const pushedData = [];
  const charges = [];
  const statusMessages = [];
  let exitedWith = null;

  function getMemoryStore(storeName) {
    const safeStore = sanitizeName(storeName, 'default');
    if (!kvMemory.has(safeStore)) {
      kvMemory.set(safeStore, new Map());
    }
    return kvMemory.get(safeStore);
  }

  function createKvStore(storeName = 'default') {
    const safeStore = sanitizeName(storeName, 'default');
    const storeDir = join(storageDir, 'key_value_stores', safeStore);

    return {
      name: safeStore,
      async getValue(key) {
        const safeKey = sanitizeName(key, 'value');
        if (inMemory) {
          const map = getMemoryStore(safeStore);
          return map.has(safeKey) ? structuredClone(map.get(safeKey)) : null;
        }
        const filePath = join(storeDir, `${safeKey}.json`);
        try {
          const raw = await readFile(filePath, 'utf8');
          return JSON.parse(raw);
        } catch (err) {
          if (err?.code === 'ENOENT') return null;
          throw err;
        }
      },
      async setValue(key, value) {
        const safeKey = sanitizeName(key, 'value');
        if (inMemory) {
          const map = getMemoryStore(safeStore);
          if (value === null || value === undefined) {
            map.delete(safeKey);
          } else {
            map.set(safeKey, structuredClone(value));
          }
          return;
        }
        const filePath = join(storeDir, `${safeKey}.json`);
        if (value === null || value === undefined) {
          await unlink(filePath).catch((err) => {
            if (err?.code !== 'ENOENT') throw err;
          });
          return;
        }
        await atomicWriteJson(filePath, value);
      },
    };
  }

  return {
    isLocalShim: true,
    _charges: charges,
    _pushedData: pushedData,
    _statusMessages: statusMessages,
    get _exitedWith() {
      return exitedWith;
    },

    isAtHome() {
      return false;
    },

    async init() {
      // No-op locally
    },

    async exit(exitOptions = {}) {
      exitedWith = exitOptions;
    },

    async setStatusMessage(message) {
      statusMessages.push(String(message ?? ''));
    },

    async getInput() {
      if (input !== undefined) return structuredClone(input);
      if (process.env.APIFY_INPUT_JSON) {
        return JSON.parse(process.env.APIFY_INPUT_JSON);
      }
      const defaultStore = createKvStore('default');
      return (await defaultStore.getValue('INPUT')) ?? {};
    },

    async pushData(items) {
      const batch = Array.isArray(items) ? items : [items];
      pushedData.push(...batch);
      if (!inMemory && batch.length > 0) {
        const datasetDir = join(storageDir, 'datasets');
        await mkdir(datasetDir, { recursive: true });
        const lines = `${batch.map((item) => JSON.stringify(item)).join('\n')}\n`;
        await appendFile(join(datasetDir, 'default.jsonl'), lines, 'utf8');
      }
    },

    async charge({ eventName, count = 1 } = {}) {
      const qty = Number(count);
      if (!eventName || !Number.isFinite(qty) || qty <= 0) {
        return { chargedCount: 0, eventChargeLimitReached: false };
      }
      charges.push({ eventName, count: qty, timestamp: new Date().toISOString() });
      return { chargedCount: qty, eventChargeLimitReached: false };
    },

    async openKeyValueStore(storeName) {
      return createKvStore(storeName || 'default');
    },
  };
}

function isMissingApifyError(err) {
  const code = err?.code;
  const msg = String(err?.message ?? '');
  return (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && /'apify'|"apify"|\bapify\b/.test(msg);
}

/**
 * Dynamically loads the official `apify` SDK when installed (Apify cloud / Docker build),
 * and falls back transparently to a zero-dependency local shim for offline tests.
 */
export async function loadApifyActor(options = {}) {
  if (process.env.FORCE_LOCAL_APIFY_SHIM === '1') {
    return createLocalActorShim(options);
  }
  try {
    const mod = await import('apify');
    if (mod?.Actor) {
      return mod.Actor;
    }
    return createLocalActorShim(options);
  } catch (err) {
    if (isMissingApifyError(err)) {
      return createLocalActorShim(options);
    }
    throw err;
  }
}
