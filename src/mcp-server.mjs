import http from 'node:http';
import { executeRegulatoryDiff } from './service.mjs';

const SERVER_NAME = 'regulatory-deadline-diff-mcp';
const SERVER_VERSION = '1.0.0';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_REQUEST_BODY_BYTES = 1024 * 1024; // 1 MB

const COMMON_FDA_PROPERTIES = {
  search: {
    type: 'string',
    description: 'Optional keyword or openFDA field expression (e.g. "infusion pump", "classification:\\"Class I\\"").',
  },
  daysBack: {
    type: 'integer',
    minimum: 1,
    maximum: 3650,
    default: 30,
    description: 'Calendar days back from today (UTC) to inspect.',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    default: 25,
    description: 'Maximum records to return (1-100).',
  },
  onlyNew: {
    type: 'boolean',
    default: true,
    description: 'Return only NEW or CHANGED records compared to the persistent SHA-256 snapshot.',
  },
  dryRun: {
    type: 'boolean',
    default: false,
    description: 'Compute diffs without modifying the persistent snapshot.',
  },
  snapshotKey: {
    type: 'string',
    default: 'default',
    description: 'Logical key isolating diff state.',
  },
  openFdaApiKey: {
    type: 'string',
    description: 'Optional openFDA API key for higher rate limits.',
  },
};

export const MCP_TOOLS = [
  {
    name: 'get_fda_510k_diff',
    description: 'Fetch NEW or CHANGED FDA 510(k) medical device clearances from openFDA (/device/510k.json) with persistent SHA-256 diff tracking.',
    inputSchema: {
      type: 'object',
      properties: COMMON_FDA_PROPERTIES,
    },
  },
  {
    name: 'get_fda_recall_alerts',
    description: 'Fetch NEW or CHANGED FDA drug recall enforcement alerts (Class I/II/III, status transitions like Ongoing -> Completed) from openFDA (/drug/enforcement.json).',
    inputSchema: {
      type: 'object',
      properties: COMMON_FDA_PROPERTIES,
    },
  },
  {
    name: 'get_fda_approvals_diff',
    description: 'Fetch NEW or CHANGED FDA Drugs@FDA NDA/ANDA/BLA approvals and supplements from openFDA (/drug/drugsfda.json).',
    inputSchema: {
      type: 'object',
      properties: COMMON_FDA_PROPERTIES,
    },
  },
  {
    name: 'get_sec_8k_diff',
    description: 'Fetch NEW or CHANGED SEC EDGAR Form 8-K (and optional 10-K/10-Q/S-1) filings with decoded item code labels from data.sec.gov. Requires a non-placeholder SEC User-Agent.',
    inputSchema: {
      type: 'object',
      required: ['cikList'],
      properties: {
        cikList: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'SEC Central Index Keys (1-10 digits, automatically zero-padded).',
        },
        secForms: {
          type: 'array',
          items: { type: 'string' },
          default: ['8-K'],
          description: 'SEC form types to filter (default ["8-K"]).',
        },
        search: {
          type: 'string',
          description: 'Optional keyword filter across company name, form, item code/label, and doc description.',
        },
        daysBack: {
          type: 'integer',
          minimum: 1,
          maximum: 3650,
          default: 30,
          description: 'Calendar days back from today (UTC) to inspect.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'Maximum filings to return (1-100).',
        },
        onlyNew: {
          type: 'boolean',
          default: true,
          description: 'Return only NEW or CHANGED filings compared to the persistent SHA-256 snapshot.',
        },
        dryRun: {
          type: 'boolean',
          default: false,
          description: 'Compute diffs without modifying the persistent snapshot.',
        },
        snapshotKey: {
          type: 'string',
          default: 'default',
          description: 'Logical key isolating diff state.',
        },
        secUserAgent: {
          type: 'string',
          description: 'Compliant SEC User-Agent ("AppName/1.0 contact@real-domain.com"). Falls back to server SEC_USER_AGENT env/input.',
        },
      },
    },
  },
];

const TOOL_SOURCE_MAP = {
  get_fda_510k_diff: 'fda_510k',
  get_fda_recall_alerts: 'fda_recalls',
  get_fda_approvals_diff: 'fda_approvals',
  get_sec_8k_diff: 'sec_8k',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeded ${maxBytes} bytes`);
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        const err = new Error('Empty JSON-RPC body');
        err.statusCode = 400;
        err.isParseError = true;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('Parse error: invalid JSON');
        err.statusCode = 400;
        err.isParseError = true;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

export function createMcpServer(options = {}) {
  const {
    actor = null,
    kvStore = null,
    snapshotFilePath = null,
    fetchImpl,
    sleepImpl,
    nowImpl = () => new Date(),
    defaultSecUserAgent = '',
    defaultOpenFdaApiKey = '',
  } = options;

  async function handleJsonRpcMessage(message, requestId) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return jsonRpcError(null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object.');
    }

    const { jsonrpc, id, method, params } = message;
    const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');

    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return isNotification
        ? null
        : jsonRpcError(id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0" and method must be a string.');
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      return isNotification
        ? null
        : jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION,
            },
          });
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return isNotification ? null : jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolSource = TOOL_SOURCE_MAP[toolName];
      if (!toolSource) {
        return isNotification
          ? null
          : jsonRpcError(id, -32602, `Unknown tool: "${String(toolName ?? '')}".`);
      }

      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const result = await executeRegulatoryDiff({
          input: {
            ...args,
            source: toolSource,
          },
          actor,
          kvStore,
          snapshotFilePath,
          fetchImpl,
          sleepImpl,
          now: nowImpl(),
          billingEvent: 'mcp-diff-query',
          requestId,
          defaultSecUserAgent,
          defaultOpenFdaApiKey,
        });

        const chargeBlocked = Boolean(
          result.stats?.truncated_by_charge_limit
          && result.billing?.charge_limit_reached
          && result.billing?.charged_count === 0,
        );
        const payload = chargeBlocked
          ? {
              ...result,
              error: 'Apify Pay-Per-Event spend limit reached; increase maxTotalChargeUsd to receive diff records.',
              code: 'CHARGE_LIMIT_REACHED',
              errorCode: 'CHARGE_LIMIT_REACHED',
            }
          : result;

        return isNotification
          ? null
          : jsonRpcResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(payload, null, 2),
                },
              ],
              structuredContent: payload,
              isError: chargeBlocked,
            });
      } catch (err) {
        const errorPayload = {
          error: err?.message ?? String(err),
          code: err?.code ?? 'TOOL_ERROR',
          status: err?.status ?? 0,
          charged: false,
        };
        return isNotification
          ? null
          : jsonRpcResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(errorPayload, null, 2),
                },
              ],
              isError: true,
            });
      }
    }

    return isNotification
      ? null
      : jsonRpcError(id, -32601, `Method not found: "${method}".`);
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        Allow: 'GET, HEAD, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, Authorization, X-Actor-Request-Id',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/health' || pathname === '/')) {
      const healthPayload = {
        status: 'ok',
        service: SERVER_NAME,
        version: SERVER_VERSION,
        protocol: 'mcp-streamable-http',
        mcpPath: '/mcp',
        standby: true,
        tools: MCP_TOOLS.map((t) => t.name),
      };
      if (req.method === 'HEAD') {
        const body = JSON.stringify(healthPayload);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      sendJson(res, 200, healthPayload);
      return;
    }

    if (pathname === '/mcp') {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== 'POST') {
        sendJson(
          res,
          405,
          jsonRpcError(null, -32600, `Method ${req.method} not allowed on /mcp. Use POST.`),
          { Allow: 'POST, DELETE, OPTIONS' },
        );
        return;
      }

      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (err) {
        if (err?.statusCode === 413) {
          sendJson(res, 413, jsonRpcError(null, -32600, err.message));
          return;
        }
        sendJson(res, 400, jsonRpcError(null, -32700, err?.message ?? 'Parse error'));
        return;
      }

      const rawRequestId = req.headers['x-actor-request-id'];
      const requestId = typeof rawRequestId === 'string' && rawRequestId.trim()
        ? rawRequestId.trim()
        : undefined;

      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          sendJson(res, 400, jsonRpcError(null, -32600, 'Invalid Request: empty batch.'));
          return;
        }
        const responses = [];
        for (const item of payload) {
          const out = await handleJsonRpcMessage(item, requestId);
          if (out !== null) responses.push(out);
        }
        if (responses.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        sendJson(res, 200, responses);
        return;
      }

      const response = await handleJsonRpcMessage(payload, requestId);
      if (response === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, response);
      return;
    }

    sendJson(res, 404, { error: 'Not found', paths: ['/health', '/mcp'] });
  });

  return {
    server,
    start(port = 3000, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const address = server.address();
          resolve({
            host,
            port: typeof address === 'object' && address ? address.port : port,
          });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
