import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseClients, type Directory } from './clients.js';

export const PROVIDERS = ['anthropic', 'openai', 'gemini'] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Used when LLM_MODEL is not set. Any model of the provider that supports JSON-schema output works. */
export const DEFAULT_MODELS: Record<Provider, string> = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-5-mini',
  gemini: 'gemini-2.5-flash',
};

const KEY_VARS: Record<Provider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
};

/** Where to get each required value, printed when it is missing. */
const HINTS: Record<string, string> = {
  JIRA_BASE_URL: 'Your Jira site, e.g. https://your-team.atlassian.net',
  JIRA_EMAIL: 'The email of the Atlassian account the API token belongs to.',
  JIRA_API_TOKEN: 'Create one at https://id.atlassian.com/manage-profile/security/api-tokens',
};

export interface Config {
  dataDir: string;
  phone?: string;
  logLevel: string;
  whatsappLogLevel: string;
  directory: Directory;
  rules: string;
  rulesFile: string;
  llm: { provider: Provider; apiKey: string; model: string };
  jira: { baseUrl: string; email: string; apiToken: string };
  slack?: { webhookUrl: string; mention?: string };
  /** Voice note and video transcription; undefined when off. */
  transcribe?:
    | { provider: 'openai'; apiKey: string; model: string; language?: string }
    | { provider: 'local'; script: string; model?: string; language?: string };
  email?: EmailConfig;
  debounceMs: number;
  maxWaitMs: number;
  historyMessages: number;
  humanPauseMs: number;
  defaultPauseMs: number;
  maxAgeMs: number;
  redisUrl?: string;
  port: number;
  dryRun: boolean;
}

export interface EmailConfig {
  to: string[];
  from: string;
  resendApiKey?: string;
  smtp?: { host: string; port: number; secure: boolean; user?: string; pass?: string };
}

/** Every problem found in the configuration, so one failed start shows all of them. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The triage engine is not configured:\n${problems.map((p) => `  - ${p}`).join('\n')}\n\nSee .env.example and the README.`);
  }
}

// An empty value in .env means "not set".
const blank = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), schema);
const text = () => blank(z.string().trim().optional());
const number = (fallback: number, min = 0) => blank(z.coerce.number().min(min).default(fallback));
const levels = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

const envSchema = z.object({
  WHATSAPP_DATA_DIR: text(),
  WHATSAPP_PHONE: blank(
    z.string().regex(/^\+?[\d\s()-]{8,20}$/, 'must be a phone number with country code, e.g. +14155550123').optional(),
  ),
  LOG_LEVEL: blank(levels.default('info')),
  WHATSAPP_LOG_LEVEL: blank(levels.default('warn')),
  CLIENTS_FILE: text(),
  CLIENTS_JSON: text(),
  RULES_FILE: text(),
  LLM_PROVIDER: blank(z.enum(PROVIDERS).optional()),
  LLM_API_KEY: text(),
  ANTHROPIC_API_KEY: text(),
  OPENAI_API_KEY: text(),
  GEMINI_API_KEY: text(),
  LLM_MODEL: text(),
  JIRA_BASE_URL: blank(z.url({ protocol: /^https?$/ })),
  JIRA_EMAIL: blank(z.email()),
  JIRA_API_TOKEN: blank(z.string().trim()),
  TRANSCRIBE_PROVIDER: blank(z.enum(['openai', 'local', 'off']).optional()),
  TRANSCRIBE_API_KEY: text(),
  TRANSCRIBE_MODEL: text(),
  TRANSCRIBE_LANGUAGE: blank(z.string().regex(/^[a-z]{2,3}$/, 'must be a language code such as en or ur').optional()),
  SLACK_WEBHOOK_URL: blank(z.url({ protocol: /^https$/ }).optional()),
  SLACK_MENTION: text(),
  ALERT_EMAIL_TO: text(),
  ALERT_EMAIL_FROM: text(),
  RESEND_API_KEY: text(),
  SMTP_HOST: text(),
  SMTP_PORT: number(587, 1),
  SMTP_SECURE: blank(z.stringbool().optional()),
  SMTP_USER: text(),
  SMTP_PASS: text(),
  DEBOUNCE_SECONDS: number(15),
  DEBOUNCE_MAX_SECONDS: number(120),
  HISTORY_MESSAGES: number(10),
  HUMAN_PAUSE_MINUTES: number(30),
  PAUSE_DEFAULT_MINUTES: number(60, 1),
  MAX_MESSAGE_AGE_MINUTES: number(30, 1),
  REDIS_URL: text(),
  PORT: number(3000, 1),
  DRY_RUN: blank(z.stringbool().default(false)),
});

/** Reads and checks the environment, clients and rules. Throws ConfigError listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Config {
  // Checks that only need the raw text run even when other values are invalid, so one start lists everything.
  const raw = (name: string) => (env[name]?.trim() ? env[name]!.trim() : undefined);
  const parsed = envSchema.safeParse(env);
  const problems: string[] = parsed.success
    ? []
    : parsed.error.issues.map((issue) => {
        const name = String(issue.path[0]);
        if (!raw(name)) return `${name} is missing. ${HINTS[name] ?? ''}`.trim();
        return `${name}: ${issue.message}`;
      });
  const path = (file: string) => (isAbsolute(file) ? file : resolve(cwd, file));

  const chosen = raw('LLM_PROVIDER');
  const provider = PROVIDERS.find((p) => p === chosen) ?? (chosen ? undefined : detectProvider(raw));
  if (!provider && !chosen) problems.push('Set LLM_PROVIDER (anthropic, openai or gemini) and its API key, e.g. ANTHROPIC_API_KEY.');
  const apiKey = provider && (raw('LLM_API_KEY') ?? raw(KEY_VARS[provider]));
  if (provider && !apiKey) problems.push(`${KEY_VARS[provider]} (or LLM_API_KEY) is missing.`);

  // Transcription is on by default when an OpenAI key is at hand; Claude's API takes no audio.
  const openaiKey = raw('TRANSCRIBE_API_KEY') ?? raw('OPENAI_API_KEY') ?? (provider === 'openai' ? raw('LLM_API_KEY') : undefined);
  const transcription = raw('TRANSCRIBE_PROVIDER') ?? (openaiKey ? 'openai' : 'off');
  if (transcription === 'openai' && !openaiKey) problems.push('TRANSCRIBE_PROVIDER=openai needs OPENAI_API_KEY or TRANSCRIBE_API_KEY.');
  if (transcription === 'local' && spawnSync('uv', ['--version']).status !== 0) {
    problems.push('TRANSCRIBE_PROVIDER=local needs uv (https://docs.astral.sh/uv/). The Docker image does not include it; use openai there.');
  }

  if (raw('ALERT_EMAIL_TO')) {
    if (!raw('ALERT_EMAIL_FROM')) problems.push('ALERT_EMAIL_FROM is missing; urgent emails need a sender address.');
    if (!raw('RESEND_API_KEY') && !raw('SMTP_HOST')) problems.push('ALERT_EMAIL_TO needs RESEND_API_KEY or SMTP_HOST to send with.');
  }

  let directory: Directory | undefined;
  try {
    let json: string;
    const inline = raw('CLIENTS_JSON');
    if (inline) json = inline;
    else {
      const file = path(raw('CLIENTS_FILE') ?? 'clients.json');
      if (!existsSync(file)) throw new Error(`${file} not found. Copy clients.example.json to clients.json and add your clients.`);
      json = readFileSync(file, 'utf8');
    }
    directory = parseClients(JSON.parse(json));
  } catch (err) {
    problems.push(`Clients: ${(err as Error).message.replace(/\n/g, '\n      ')}`);
  }

  // Custom rules from RULES_FILE or ./rules.md; otherwise the example rules shipped with the engine.
  const bundled = fileURLToPath(new URL('../../../rules.example.md', import.meta.url));
  const rulesSetting = raw('RULES_FILE');
  const rulesFile = rulesSetting ? path(rulesSetting) : existsSync(path('rules.md')) ? path('rules.md') : bundled;
  let rules = '';
  try {
    rules = readFileSync(rulesFile, 'utf8');
  } catch {
    problems.push(`RULES_FILE: cannot read ${rulesFile}.`);
  }

  const dataSetting = raw('WHATSAPP_DATA_DIR');
  const dataDir = dataSetting ? path(dataSetting) : join(homedir(), '.whatsapp-triage');
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    accessSync(dataDir, constants.W_OK);
  } catch {
    problems.push(
      `WHATSAPP_DATA_DIR: cannot write to ${dataDir}. In Docker, make sure the volume is writable by the container user; on Railway, set RAILWAY_RUN_UID=0.`,
    );
  }

  const e = parsed.data;
  if (e && e.DEBOUNCE_MAX_SECONDS < e.DEBOUNCE_SECONDS) problems.push('DEBOUNCE_MAX_SECONDS must be at least DEBOUNCE_SECONDS.');
  if (problems.length || !e || !provider || !apiKey || !directory) throw new ConfigError(problems);
  const email: EmailConfig | undefined = e.ALERT_EMAIL_TO
    ? {
        to: e.ALERT_EMAIL_TO.split(',').map((a) => a.trim()).filter(Boolean),
        from: e.ALERT_EMAIL_FROM!,
        resendApiKey: e.RESEND_API_KEY,
        smtp: e.SMTP_HOST
          ? { host: e.SMTP_HOST, port: e.SMTP_PORT, secure: e.SMTP_SECURE ?? e.SMTP_PORT === 465, user: e.SMTP_USER, pass: e.SMTP_PASS }
          : undefined,
      }
    : undefined;
  return {
    dataDir,
    phone: e.WHATSAPP_PHONE?.replace(/\D/g, ''),
    logLevel: e.LOG_LEVEL,
    whatsappLogLevel: e.WHATSAPP_LOG_LEVEL,
    directory,
    rules,
    rulesFile,
    llm: { provider, apiKey, model: e.LLM_MODEL ?? DEFAULT_MODELS[provider] },
    jira: { baseUrl: e.JIRA_BASE_URL.replace(/\/+$/, ''), email: e.JIRA_EMAIL, apiToken: e.JIRA_API_TOKEN },
    slack: e.SLACK_WEBHOOK_URL ? { webhookUrl: e.SLACK_WEBHOOK_URL, mention: e.SLACK_MENTION } : undefined,
    transcribe:
      transcription === 'openai'
        ? { provider: 'openai', apiKey: openaiKey!, model: e.TRANSCRIBE_MODEL ?? 'gpt-4o-transcribe', language: e.TRANSCRIBE_LANGUAGE }
        : transcription === 'local'
          ? {
              provider: 'local',
              script: fileURLToPath(new URL('../../../scripts/transcribe.py', import.meta.url)),
              model: e.TRANSCRIBE_MODEL,
              language: e.TRANSCRIBE_LANGUAGE,
            }
          : undefined,
    email,
    debounceMs: e.DEBOUNCE_SECONDS * 1000,
    maxWaitMs: e.DEBOUNCE_MAX_SECONDS * 1000,
    historyMessages: Math.floor(e.HISTORY_MESSAGES),
    humanPauseMs: e.HUMAN_PAUSE_MINUTES * 60_000,
    defaultPauseMs: e.PAUSE_DEFAULT_MINUTES * 60_000,
    maxAgeMs: e.MAX_MESSAGE_AGE_MINUTES * 60_000,
    redisUrl: e.REDIS_URL,
    port: Math.floor(e.PORT),
    dryRun: e.DRY_RUN,
  };
}

/** The provider whose key is set, when exactly one is. */
function detectProvider(raw: (name: string) => string | undefined): Provider | undefined {
  const set = PROVIDERS.filter((p) => raw(KEY_VARS[p]));
  return set.length === 1 ? set[0] : undefined;
}
