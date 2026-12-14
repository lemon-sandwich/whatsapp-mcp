#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { Store } from '../store.js';
import { NOT_LINKED, WhatsApp } from '../whatsapp.js';
import { createNotifiers } from './alerts.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { Engine } from './engine.js';
import { startHealthServer } from './health.js';
import { Jira } from './jira.js';
import { createLlm } from './providers.js';
import { openState } from './state.js';
import { createTranscriber } from './transcribe.js';

if (existsSync('.env')) process.loadEnvFile('.env');

let config: Config;
try {
  config = loadConfig();
} catch (e) {
  console.error(e instanceof ConfigError ? e.message : e);
  process.exit(1);
}

const logger = pino({ level: config.logLevel });
const store = new Store(join(config.dataDir, 'store.json'));
const whatsapp = new WhatsApp(
  join(config.dataDir, 'auth'),
  join(config.dataDir, 'media'),
  store,
  pino({ level: config.whatsappLogLevel }).child({ module: 'baileys' }),
);
const state = await openState(config.redisUrl, config.debounceMs, config.maxWaitMs, logger);
const notifiers = createNotifiers(config);
const transcriber = createTranscriber(config.transcribe);
const engine = new Engine({
  config,
  directory: config.directory,
  state,
  store,
  whatsapp,
  llm: createLlm(config.llm),
  transcriber,
  jira: new Jira(config.jira),
  notifiers,
  logger,
});
whatsapp.onMessage((chat, message) => void engine.receive(chat, message));

let connection = 'starting';
const health = startHealthServer(
  config.port,
  () => ({
    whatsapp: connection,
    dryRun: config.dryRun,
    clients: config.directory.clients().length,
    fallback: !!config.directory.fallback,
    llm: { provider: config.llm.provider, model: config.llm.model },
    transcription: transcriber?.name ?? 'off',
    jira: new URL(config.jira.baseUrl).host,
    alerts: notifiers.map((n) => n.name),
    buffer: state.kind,
  }),
  logger,
);
const ticker = setInterval(() => void engine.tick(), 1000);

logger.info(
  {
    clients: config.directory.clients().map((c) => c.name),
    llm: { provider: config.llm.provider, model: config.llm.model },
    transcription: transcriber?.name ?? 'off',
    rules: config.rulesFile,
    dryRun: config.dryRun,
  },
  'triage engine started',
);
if (config.dryRun) logger.warn('DRY_RUN is on: decisions are logged, nothing is created, sent or alerted');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;

/** Links on first run, then keeps the connection up; the WhatsApp class reconnects when asked after a drop. */
async function keepConnected(): Promise<void> {
  while (!stopping) {
    try {
      await whatsapp.sync();
      if (connection !== 'connected') logger.info('WhatsApp connected');
      connection = 'connected';
    } catch (e) {
      const message = (e as Error).message;
      if (message === NOT_LINKED) await link();
      else {
        connection = `disconnected: ${message}`;
        logger.warn(`WhatsApp: ${message}`);
      }
    }
    await sleep(connection === 'connected' ? 30_000 : 5_000);
  }
}

async function link(): Promise<void> {
  if (!config.phone) {
    connection = 'not linked: set WHATSAPP_PHONE';
    logger.error('WhatsApp is not linked. Set WHATSAPP_PHONE to your number with country code and restart to get a pairing code.');
    await sleep(55_000);
    return;
  }
  try {
    const code = await whatsapp.link(config.phone);
    if (!code) return;
    connection = 'waiting for the pairing code';
    logger.warn(
      `Pairing code: ${code.slice(0, 4)}-${code.slice(4)}. On your phone: WhatsApp > Settings > Linked devices > Link a device > ` +
        '"Link with phone number instead", then enter the code. It expires in about two minutes; a new one follows if it does.',
    );
    for (let waited = 0; waited < 150_000 && !stopping; waited += 5_000) {
      await sleep(5_000);
      try {
        await whatsapp.sync();
        return;
      } catch {
        // not linked yet
      }
    }
  } catch (e) {
    logger.warn({ err: e }, 'could not get a pairing code; retrying');
  }
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info('shutting down; triaging buffered messages first');
  clearInterval(ticker);
  await Promise.race([engine.drain(), sleep(15_000)]).catch((e) => logger.error({ err: e }, 'drain failed'));
  store.flush();
  whatsapp.close();
  health.close();
  await state.close().catch(() => {});
  // Leave time for Baileys to finish writing its login files; exiting mid-write can unlink the device.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

void keepConnected();
