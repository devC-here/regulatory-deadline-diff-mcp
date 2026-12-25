import { pathToFileURL } from 'node:url';
import { loadApifyActor } from './apify-adapter.mjs';
import { createMcpServer } from './mcp-server.mjs';
import { executeRegulatoryDiff } from './service.mjs';

export function isStandbyMode(input = {}, env = process.env) {
  return (
    env.APIFY_META_ORIGIN === 'STANDBY' ||
    env.APIFY_IS_STANDBY === '1' ||
    input?.mode === 'standby'
  );
}

export async function runMain(options = {}) {
  const actor = options.actor ?? (await loadApifyActor());
  await actor.init();

  const input = options.input ?? ((await actor.getInput()) ?? {});
  const env = options.env ?? process.env;
  const defaultStoreName =
    input.snapshotStoreName ||
    env.SNAPSHOT_STORE_NAME ||
    (actor.isAtHome?.() ? 'regulatory-diff-snapshots' : 'default');

  const kvStore = options.kvStore ?? (await actor.openKeyValueStore(defaultStoreName));

  if (isStandbyMode(input, env)) {
    const port = Number(env.ACTOR_STANDBY_PORT || env.PORT || 3000);
    const mcp = createMcpServer({
      actor,
      kvStore,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
      defaultSecUserAgent: input.secUserAgent || env.SEC_USER_AGENT || '',
      defaultOpenFdaApiKey: input.openFdaApiKey || env.OPENFDA_API_KEY || '',
    });

    const bound = await mcp.start(port, '0.0.0.0');
    await actor.setStatusMessage?.(`Standby MCP server listening on http://0.0.0.0:${bound.port}/mcp`);

    if (!options.skipSignalHandlers) {
      const shutdown = async () => {
        try {
          await mcp.close();
        } finally {
          await actor.exit();
        }
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    }

    return { mode: 'standby', mcp, port: bound.port };
  }

  try {
    const result = await executeRegulatoryDiff({
      input,
      actor,
      kvStore,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
      now: options.now ?? new Date(),
      billingEvent: 'record-emitted',
      defaultSecUserAgent: input.secUserAgent || env.SEC_USER_AGENT || '',
      defaultOpenFdaApiKey: input.openFdaApiKey || env.OPENFDA_API_KEY || '',
    });

    if (result.records.length > 0) {
      await actor.pushData(result.records);
    }

    const defaultKv = await actor.openKeyValueStore('default');
    const summary = {
      source: result.source,
      stats: result.stats,
      sources: result.sources,
      billing: result.billing,
      warnings: result.warnings,
      errors: result.errors,
    };
    await defaultKv.setValue('OUTPUT', summary);

    const statusMsg =
      `Done (${result.source}): emitted ${result.stats.emitted_count} ` +
      `(new=${result.stats.new_count}, changed=${result.stats.changed_count}, ` +
      `unchanged=${result.stats.unchanged_count}), charged=${result.billing.charged_count} ` +
      `${result.billing.event_name} ($${result.billing.estimated_usd.toFixed(4)})`;

    await actor.setStatusMessage?.(statusMsg);
    await actor.exit({ statusMessage: statusMsg });
    return { mode: 'batch', result, summary };
  } catch (err) {
    const errMsg = `Failed without charging: ${err?.message ?? String(err)}`;
    await actor.setStatusMessage?.(errMsg);
    await actor.exit({ exitCode: 1, statusMessage: errMsg });
    if (options.rethrowOnError) {
      throw err;
    }
    return { mode: 'batch', error: err };
  }
}

const isDirectExecution =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  runMain().catch((err) => {
    console.error('[regulatory-deadline-diff-mcp] Fatal error:', err?.message ?? err);
    process.exitCode = 1;
  });
}
