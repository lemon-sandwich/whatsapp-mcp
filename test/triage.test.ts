import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Redis } from 'ioredis';
import pino from 'pino';
import { Store, type Media, type Message } from '../src/store.js';
import { slackNotifier, type Alert, type Notifier } from '../src/triage/alerts.js';
import { parseClients } from '../src/triage/clients.js';
import { ConfigError, loadConfig } from '../src/triage/config.js';
import { Engine, fillTicket } from '../src/triage/engine.js';
import { describe as adf, Jira, type NewIssue } from '../src/triage/jira.js';
import { buildPrompt, parseDecision, type Decision, type Prompt } from '../src/triage/llm.js';
import { geminiModel } from '../src/triage/llm-gemini.js';
import { openaiModel } from '../src/triage/llm-openai.js';
import { MemoryState, RedisState, type State } from '../src/triage/state.js';
import { openaiTranscriber, parseScriptOutput, type Recording, type Transcriber } from '../src/triage/transcribe.js';

const ACME = '15550001111@s.whatsapp.net';
const ACME_GROUP = '120363000000000009@g.us';
const STRANGER = '15550009999@s.whatsapp.net';
const SELF = '15550000000@s.whatsapp.net';
const T0 = 1_800_000_000_000;

const CLIENTS = {
  clients: [
    { name: 'Acme Corp', chats: ['+1 555 000 1111', ACME_GROUP], jiraProjectKey: 'ACME', defaultAssignee: 'acc-123', projectContext: 'Staging: https://staging.acme.example' },
    { name: 'Globex', chats: ['15550002222'], jiraProjectKey: 'GLX', autoReply: false },
  ],
};
const tempDir = () => mkdtempSync(join(tmpdir(), 'wa-triage-'));
const silent = pino({ level: 'silent' });

describe('clients.json', () => {
  it('maps phone numbers in any format and group IDs', () => {
    const directory = parseClients(CLIENTS);
    assert.equal(directory.find(ACME)?.name, 'Acme Corp');
    assert.equal(directory.find(ACME_GROUP)?.name, 'Acme Corp');
    assert.equal(directory.find('15550002222@s.whatsapp.net')?.autoReply, false);
    assert.equal(directory.find(STRANGER), undefined);
  });

  it('sends unmapped one-to-one chats to the fallback, never groups, and without auto-replies', () => {
    const directory = parseClients({ ...CLIENTS, fallback: { name: 'Inbox', jiraProjectKey: 'INBOX' } });
    assert.equal(directory.find(STRANGER)?.name, 'Inbox');
    assert.equal(directory.find(STRANGER)?.autoReply, false);
    assert.equal(directory.find('120363000000000001@g.us'), undefined);
  });

  it('lists every bad entry', () => {
    assert.throws(
      () => parseClients({ clients: [{ name: 'A', chats: ['12', ACME], jiraProjectKey: 'A1' }, { name: 'B', chats: [ACME], jiraProjectKey: 'BB' }] }),
      (e: Error) => /"12" is not a phone number/.test(e.message) && /already listed for A/.test(e.message),
    );
    assert.throws(() => parseClients({ clients: [{ name: 'A', chats: [ACME], jiraProjectKey: 'acme' }] }), /Jira project key/);
  });
});

describe('configuration', () => {
  const base = () => ({
    CLIENTS_JSON: JSON.stringify(CLIENTS),
    WHATSAPP_DATA_DIR: tempDir(),
    ANTHROPIC_API_KEY: 'sk-test',
    JIRA_BASE_URL: 'https://acme.atlassian.net/',
    JIRA_EMAIL: 'dev@acme.example',
    JIRA_API_TOKEN: 'token',
  });

  it('fails fast with every missing value and where to get it', () => {
    const { JIRA_BASE_URL, JIRA_API_TOKEN, ...env } = base();
    assert.throws(
      () => loadConfig({ ...env, JIRA_EMAIL: '' }, tempDir()),
      (e: ConfigError) =>
        e.problems.length === 3 &&
        e.problems.some((p) => p.startsWith('JIRA_API_TOKEN is missing. Create one at https://id.atlassian.com')) &&
        e.problems.some((p) => p.startsWith('JIRA_EMAIL is missing')),
    );
  });

  it('picks the provider from the one key set, with its default model', () => {
    const config = loadConfig(base(), tempDir());
    assert.deepEqual(config.llm, { provider: 'anthropic', apiKey: 'sk-test', model: 'claude-opus-5-5' });
    assert.equal(config.jira.baseUrl, 'https://acme.atlassian.net');
    assert.equal(config.debounceMs, 15_000);
    assert.match(config.rules, /urgent/i, 'falls back to the bundled example rules');
  });

  it('needs a sender and a way to send for email alerts, and a provider when keys are ambiguous', () => {
    assert.throws(
      () => loadConfig({ ...base(), ALERT_EMAIL_TO: 'oncall@acme.example', OPENAI_API_KEY: 'sk-2' }, tempDir()),
      (e: ConfigError) =>
        e.problems.some((p) => p.includes('ALERT_EMAIL_FROM')) &&
        e.problems.some((p) => p.includes('RESEND_API_KEY or SMTP_HOST')) &&
        e.problems.some((p) => p.includes('LLM_PROVIDER')),
    );
  });

  it('transcribes with OpenAI when an OpenAI key is at hand, and needs one when asked to', () => {
    assert.equal(loadConfig(base(), tempDir()).transcribe, undefined, 'Claude takes no audio, so off by default');
    const config = loadConfig({ ...base(), LLM_PROVIDER: 'anthropic', OPENAI_API_KEY: 'sk-oa', TRANSCRIBE_LANGUAGE: 'es' }, tempDir());
    assert.deepEqual(config.transcribe, { provider: 'openai', apiKey: 'sk-oa', model: 'gpt-4o-transcribe', language: 'es' });
    assert.equal(loadConfig({ ...base(), OPENAI_API_KEY: 'sk-oa', LLM_PROVIDER: 'anthropic', TRANSCRIBE_PROVIDER: 'off' }, tempDir()).transcribe, undefined);
    assert.throws(
      () => loadConfig({ ...base(), TRANSCRIBE_PROVIDER: 'openai', TRANSCRIBE_LANGUAGE: 'Spanish' }, tempDir()),
      (e: ConfigError) =>
        e.problems.length === 2 &&
        e.problems.some((p) => p.includes('needs OPENAI_API_KEY or TRANSCRIBE_API_KEY')) &&
        e.problems.some((p) => p.startsWith('TRANSCRIBE_LANGUAGE: must be a language code')),
    );
  });

  it('says where to find the clients file when it is missing', () => {
    const { CLIENTS_JSON, ...env } = base();
    assert.throws(() => loadConfig(env, tempDir()), (e: ConfigError) => e.problems.some((p) => p.includes('Copy clients.example.json')));
  });
});

function stateContract(name: string, make: () => Promise<State>) {
  describe(name, () => {
    let state: State;
    beforeEach(async () => (state = await make()));
    afterEach(() => state.close());
    const msg = (id: string, text: string) => ({ id, ts: T0 / 1000, sender: 'Jane', text });

    it('holds a batch until no message has come for the debounce window', async () => {
      await state.add(ACME, msg('1', 'the site is down'), T0);
      await state.add(ACME, msg('2', 'checkout too'), T0 + 10_000);
      assert.deepEqual(await state.takeDue(T0 + 20_000), []);
      const [batch] = await state.takeDue(T0 + 25_000);
      assert.deepEqual(batch?.messages.map((m) => m.text), ['the site is down', 'checkout too']);
      assert.deepEqual(await state.takeDue(T0 + 60_000), [], 'a batch is taken once');
    });

    it('triages a client who keeps typing once the maximum wait is up', async () => {
      for (let t = 0; t <= 120_000; t += 10_000) await state.add(ACME, msg(String(t), `part ${t}`), T0 + t);
      assert.equal((await state.takeDue(T0 + 120_000))[0]?.messages.length, 13);
    });

    it('pauses one key or everyone, until a time or a resume', async () => {
      await state.pause('client:acme corp', T0 + 60_000, T0);
      assert.equal(await state.pausedUntil('client:acme corp', T0), T0 + 60_000);
      assert.equal(await state.pausedUntil('client:acme corp', T0 + 61_000), undefined);
      assert.equal(await state.pausedUntil('client:globex', T0), undefined);
      await state.pause('*', T0 + 30_000, T0);
      assert.equal(await state.pausedUntil('client:globex', T0), T0 + 30_000);
      assert.equal((await state.pauses(T0)).length, 2);
      await state.resume('*');
      assert.equal(await state.pausedUntil('client:acme corp', T0), undefined);
    });
  });
}

stateContract('debounce buffer in memory', async () => new MemoryState(15_000, 120_000));
if (process.env.REDIS_URL) {
  stateContract('debounce buffer in Redis', async () => {
    const redis = new Redis(process.env.REDIS_URL!);
    const keys = await redis.keys('whatsapp-triage:*');
    if (keys.length) await redis.del(...keys);
    return new RedisState(redis, 15_000, 120_000);
  });
}

const decision = (over: Partial<Decision> = {}): Decision => ({
  action: 'CREATE_AND_REPLY',
  isUrgent: false,
  urgencyReason: null,
  jiraTicket: { summary: 'Fix checkout', description: 'Checkout fails.\n\nSteps: pay.', issueType: 'Bug', priority: 'High' },
  whatsappReply: 'Thanks, we are on it.\nTicket: {ticket}',
  ...over,
});

const VOICE: Media = { type: 'audioMessage', mimetype: 'audio/ogg; codecs=opus', mediaKey: 'a2V5', directPath: '/v/t62/voice' };

function setup(
  over: {
    decide?: (p: Prompt) => Promise<Decision>;
    jira?: () => Promise<{ key: string; url: string }>;
    dryRun?: boolean;
    fallback?: boolean;
    transcriber?: Transcriber;
    download?: () => Promise<string>;
  } = {},
) {
  let now = T0;
  const mediaDir = tempDir();
  const downloads: string[] = [];
  const store = new Store(join(tempDir(), 'store.json'));
  store.setName(ACME, 'Jane Doe');
  const prompts: Prompt[] = [];
  const issues: NewIssue[] = [];
  const sent: { jid: string; text: string }[] = [];
  const alerts: Alert[] = [];
  const notifier: Notifier = { name: 'test', send: async (a) => void alerts.push(a) };
  const engine = new Engine({
    config: { rules: 'Outages are urgent.', historyMessages: 10, humanPauseMs: 30 * 60_000, defaultPauseMs: 60 * 60_000, maxAgeMs: 30 * 60_000, dryRun: !!over.dryRun },
    directory: parseClients(over.fallback ? { ...CLIENTS, fallback: { name: 'Inbox', jiraProjectKey: 'INBOX' } } : CLIENTS),
    state: new MemoryState(15_000, 120_000),
    store,
    whatsapp: {
      sendText: async (jid, text) => {
        sent.push({ jid, text });
        return `SENT${sent.length}`;
      },
      me: () => [SELF],
      download: async (_chat, m) => {
        if (over.download) return over.download();
        const path = join(mediaDir, `${m.id}.ogg`);
        writeFileSync(path, 'OggS');
        downloads.push(path);
        return path;
      },
    },
    transcriber: over.transcriber,
    llm: {
      decide: async (p) => {
        prompts.push(p);
        return (over.decide ?? (async () => decision()))(p);
      },
    },
    jira: {
      create: async (issue) => {
        issues.push(issue);
        return (over.jira ?? (async () => ({ key: 'ACME-7', url: 'https://acme.atlassian.net/browse/ACME-7' })))();
      },
    },
    notifiers: [notifier],
    logger: silent,
    now: () => now,
  });
  let n = 0;
  // Like the WhatsApp class, store each message before the engine hears of it.
  const receive = (chat: string, text: string, fromMe = false, id = `M${++n}`, media?: Media) => {
    const message: Message = { id, ts: Math.floor(now / 1000), fromMe, sender: fromMe ? undefined : chat, text, media };
    store.add(chat, message);
    return engine.receive(chat, message);
  };
  const wait = async (ms: number) => {
    now += ms;
    await engine.tick();
  };
  return { engine, store, prompts, issues, sent, alerts, downloads, receive, wait };
}

/** A transcriber that answers from a list, and records what it was given. */
function fakeTranscriber(results: (string | Error)[]) {
  const calls: Recording[][] = [];
  const transcriber: Transcriber = {
    name: 'fake',
    transcribe: async (recordings) => {
      calls.push(recordings);
      return recordings.map((_, i) => results[i] ?? new Error('no result'));
    },
  };
  return { transcriber, calls };
}

describe('triage engine', () => {
  it('combines rapid messages into one model call, creates the ticket and replies with its key', async () => {
    const t = setup();
    await t.receive(ACME, 'Checkout is broken');
    await t.wait(5_000);
    await t.receive(ACME, 'card payments fail');
    await t.wait(10_000);
    assert.equal(t.prompts.length, 0, 'still inside the debounce window');
    await t.wait(6_000);
    assert.equal(t.prompts.length, 1);
    assert.match(t.prompts[0]!.user, /Jane Doe \(\+15550001111\): Checkout is broken\n.*card payments fail/);
    assert.match(t.prompts[0]!.user, /Staging: https:\/\/staging\.acme\.example/);
    assert.match(t.prompts[0]!.system, /Outages are urgent\./);
    assert.equal(t.issues[0]?.projectKey, 'ACME');
    assert.equal(t.issues[0]?.assignee, 'acc-123');
    assert.deepEqual(t.sent, [{ jid: ACME, text: 'Thanks, we are on it.\nTicket: ACME-7' }]);
    assert.deepEqual(t.alerts, [], 'not urgent');
  });

  it('ignores unmapped chats and messages older than the cut-off', async () => {
    const t = setup();
    await t.receive(STRANGER, 'hello');
    await t.engine.receive(ACME, { id: 'old', ts: Math.floor(T0 / 1000) - 3600, fromMe: false, sender: ACME, text: 'from an hour ago' });
    await t.wait(20_000);
    assert.equal(t.prompts.length, 0);
  });

  it('raises urgent alerts with the ticket link, and still alerts while replies are paused', async () => {
    const t = setup({ decide: async () => decision({ isUrgent: true, urgencyReason: 'Payments are down in production' }) });
    await t.receive(SELF, '/pause Acme Corp 10', true);
    await t.receive(ACME, 'payments down!!');
    await t.wait(16_000);
    assert.equal(t.alerts.length, 1);
    assert.equal(t.alerts[0]?.title, 'Urgent: Acme Corp');
    assert.equal(t.alerts[0]?.reason, 'Payments are down in production');
    assert.equal(t.alerts[0]?.ticket?.key, 'ACME-7');
    assert.deepEqual(t.sent.map((s) => s.jid), [SELF], 'only the /pause confirmation; the client reply is held');
    assert.match(t.sent[0]!.text, /paused for Acme Corp until/);
  });

  it('pauses auto-replies when you answer the client yourself, but still files the ticket', async () => {
    const t = setup();
    await t.receive(ACME, 'can you add a CSV export?');
    await t.receive(ACME, 'Sure, looking at it now', true);
    await t.wait(16_000);
    assert.equal(t.issues.length, 1);
    assert.deepEqual(t.sent, []);
  });

  it("does not mistake its own replies for yours", async () => {
    const t = setup({ decide: async () => decision({ action: 'REPLY_ONLY', jiraTicket: null, whatsappReply: 'Noted!' }) });
    await t.receive(ACME, 'thanks');
    await t.wait(16_000);
    await t.receive(ACME, 'Noted!', true, 'SENT1'); // WhatsApp echoes the engine's reply back
    await t.receive(ACME, 'one more thing');
    await t.wait(16_000);
    assert.equal(t.sent.length, 2, 'the second batch is answered too');
  });

  it('runs /resume and /status from your own chat, and rejects unknown clients', async () => {
    const t = setup();
    await t.receive(SELF, '/pause 15', true);
    await t.receive(SELF, '/status', true);
    await t.receive(SELF, '/resume', true);
    await t.receive(SELF, '/pause Initech', true);
    await t.receive(SELF, '/status', true);
    await t.receive(SELF, '/pause acme corp 5', true);
    await t.receive(SELF, '/status', true);
    assert.match(t.sent[0]!.text, /paused for every client/);
    assert.match(t.sent[1]!.text, /^Paused:\nevery client until/);
    assert.equal(t.sent[2]!.text, 'Auto-replies resumed for every client.');
    assert.equal(t.sent[3]!.text, 'No client is named "Initech".');
    assert.equal(t.sent[4]!.text, 'Auto-replies are on for every client.');
    assert.match(t.sent[6]!.text, /^Paused:\nAcme Corp until/, 'shows the name as clients.json spells it');
  });

  it('survives a Jira failure: no crash, a reply without the ticket line, and an alert', async () => {
    const t = setup({ jira: async () => Promise.reject(new Error('Jira returned 401')) });
    await t.receive(ACME, 'bug report');
    await t.wait(16_000);
    assert.deepEqual(t.sent, [{ jid: ACME, text: 'Thanks, we are on it.' }]);
    assert.equal(t.alerts[0]?.title, 'Jira ticket not created: Acme Corp');
    assert.equal(t.alerts[0]?.reason, 'Jira returned 401');
  });

  it('alerts when the model fails, so no message is dropped silently', async () => {
    const t = setup({ decide: async () => Promise.reject(new Error('429 rate limited')) });
    await t.receive(ACME, 'hello?');
    await t.wait(16_000);
    assert.equal(t.alerts[0]?.title, 'Triage failed: Acme Corp');
    assert.equal(t.sent.length, 0);
  });

  it('does nothing but decide in a dry run, and never replies where auto-reply is off', async () => {
    const dry = setup({ dryRun: true, decide: async () => decision({ isUrgent: true, urgencyReason: 'outage' }) });
    await dry.receive(ACME, 'down');
    await dry.wait(16_000);
    assert.equal(dry.prompts.length, 1);
    assert.deepEqual([dry.issues, dry.sent, dry.alerts], [[], [], []]);

    const off = setup();
    await off.receive('15550002222@s.whatsapp.net', 'please add SSO');
    await off.wait(16_000);
    assert.equal(off.issues[0]?.projectKey, 'GLX');
    assert.deepEqual(off.sent, []);
  });

  it('transcribes voice notes for the prompt and the ticket, deletes the download, and keeps the transcript for history', async () => {
    const { transcriber, calls } = fakeTranscriber(['the login page shows a blank screen']);
    const t = setup({ transcriber });
    await t.receive(ACME, '[audio]', false, 'V1', VOICE);
    await t.receive(ACME, '[image] see this', false, 'P1', { ...VOICE, type: 'imageMessage', mimetype: 'image/jpeg' });
    await t.wait(16_000);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.map((r) => r.mimetype), ['audio/ogg; codecs=opus'], 'only the voice note, not the photo');
    assert.match(t.prompts[0]!.user, /\[audio\]\nTranscript: the login page shows a blank screen/);
    assert.equal(t.issues[0]?.messages[0]?.text, '[audio]\nTranscript: the login page shows a blank screen');
    assert.equal(existsSync(t.downloads[0]!), false, 'the recording is deleted');

    await t.receive(ACME, 'any news?');
    await t.wait(16_000);
    assert.equal(calls.length, 1, 'not transcribed twice');
    assert.match(t.prompts[1]!.user, /Transcript: the login page shows a blank screen[\s\S]*any news\?/, 'history shows the transcript');
  });

  it('keeps the placeholder and still triages when a recording cannot be fetched or transcribed', async () => {
    const failing = setup({ transcriber: fakeTranscriber([new Error('quota exceeded')]).transcriber });
    await failing.receive(ACME, '[audio]', false, 'V1', VOICE);
    await failing.wait(16_000);
    assert.equal(failing.prompts.length, 1);
    assert.doesNotMatch(failing.prompts[0]!.user, /Transcript:/);
    assert.equal(existsSync(failing.downloads[0]!), false, 'deleted after a failed transcription too');

    const { transcriber, calls } = fakeTranscriber([]);
    const gone = setup({ transcriber, download: async () => Promise.reject(new Error('media expired')) });
    await gone.receive(ACME, '[audio]', false, 'V1', VOICE);
    await gone.wait(16_000);
    assert.equal(calls.length, 0);
    assert.equal(gone.prompts.length, 1);
    assert.equal(gone.issues[0]?.messages[0]?.text, '[audio]');
  });

  it('triages buffered messages at shutdown', async () => {
    const t = setup();
    await t.receive(ACME, 'last message before a deploy');
    await t.engine.drain();
    assert.equal(t.prompts.length, 1);
  });
});

describe('ticket keys in replies', () => {
  it('fills the token, appends the key when the model left it out, and drops the line without a ticket', () => {
    assert.equal(fillTicket('Logged as {ticket}.', 'ACME-1'), 'Logged as ACME-1.');
    assert.equal(fillTicket('Thanks!', 'ACME-1'), 'Thanks!\n\nTicket: ACME-1');
    assert.equal(fillTicket('Thanks!\n\nTicket: {ticket}\nTalk soon', undefined), 'Thanks!\n\nTalk soon');
  });
});

describe('Jira', () => {
  const issue: NewIssue = {
    projectKey: 'ACME',
    ticket: { summary: 'Fix checkout', description: 'Checkout fails.\n\nOnly on mobile.', issueType: 'Bug', priority: 'High' },
    assignee: 'dev@acme.example',
    client: 'Acme Corp',
    chat: 'Jane Doe (+15550001111)',
    messages: [{ id: '1', ts: T0 / 1000, sender: 'Jane Doe', text: 'checkout broken\nsince 9am' }],
  };

  it('writes the description in ADF with the original messages quoted', () => {
    const doc = adf(issue) as { type: string; content: { type: string; content?: unknown[] }[] };
    assert.equal(doc.type, 'doc');
    assert.deepEqual(doc.content.map((n) => n.type), ['paragraph', 'paragraph', 'heading', 'blockquote', 'paragraph']);
    const quote = JSON.stringify(doc.content[3]);
    assert.match(quote, /"text":"checkout broken"},\{"type":"hardBreak"\},\{"type":"text","text":"since 9am"/);
  });

  it('resolves an assignee email, and retries without a field the project refuses', async () => {
    const calls: { url: string; body?: { fields: Record<string, unknown> } }[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/user/search')) return Response.json([{ accountId: 'acc-9' }]);
      if (calls.filter((c) => c.body).length === 1) return Response.json({ errors: { priority: 'Field cannot be set.' } }, { status: 400 });
      return Response.json({ key: 'ACME-42' }, { status: 201 });
    }) as typeof fetch;
    const created = await new Jira({ baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.example', apiToken: 't' }, fake).create(issue);
    assert.deepEqual(created, { key: 'ACME-42', url: 'https://acme.atlassian.net/browse/ACME-42' });
    const [first, second] = calls.filter((c) => c.body);
    assert.deepEqual(first?.body?.fields.assignee, { accountId: 'acc-9' });
    assert.equal('priority' in first!.body!.fields, true);
    assert.equal('priority' in second!.body!.fields, false);
  });
});

describe('model adapters', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => (globalThis.fetch = realFetch));
  const answer = JSON.stringify(decision());
  const capture = (reply: unknown) => {
    const requests: { url: string; headers: Record<string, string>; body: Record<string, any> }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return Response.json(reply);
    }) as typeof fetch;
    return requests;
  };

  it('asks OpenAI for strict JSON-schema output', async () => {
    const requests = capture({ choices: [{ finish_reason: 'stop', message: { content: answer } }] });
    assert.equal(await openaiModel('sk', 'gpt-5-mini')({ system: 'S', user: 'U' }), answer);
    assert.equal(requests[0]?.headers.authorization, 'Bearer sk');
    assert.equal(requests[0]?.body.response_format.json_schema.strict, true);
    assert.deepEqual(requests[0]?.body.messages.map((m: { role: string }) => m.role), ['system', 'user']);
  });

  it('asks Gemini for JSON-schema output', async () => {
    const requests = capture({ candidates: [{ content: { parts: [{ text: answer }] } }] });
    assert.equal(await geminiModel('g-key', 'gemini-2.5-flash')({ system: 'S', user: 'U' }), answer);
    assert.match(requests[0]!.url, /models\/gemini-2\.5-flash:generateContent$/);
    assert.equal(requests[0]?.headers['x-goog-api-key'], 'g-key');
    assert.equal(requests[0]?.body.generationConfig.responseMimeType, 'application/json');
  });

  it('rejects a decision that does not match the schema', () => {
    assert.deepEqual(parseDecision(answer), decision());
    assert.throws(() => parseDecision('{"action":"ESCALATE"}'), /does not match the schema/);
    assert.throws(() => parseDecision('Sure! Here is'), /did not return JSON/);
  });

  it('puts the rules, context, history and new messages in the prompt', () => {
    const client = parseClients(CLIENTS).find(ACME)!;
    const prompt = buildPrompt(client, 'Rule one.', [{ ts: T0 / 1000, who: 'Us', text: 'Deployed v2' }], [{ id: '1', ts: T0 / 1000, sender: 'Jane', text: 'v2 broke login' }]);
    assert.match(prompt.system, /\{ticket\}/);
    assert.match(prompt.system, /# Rules\n\nRule one\./);
    assert.match(prompt.user, /Earlier conversation[^\n]*\n\[2027-01-15 08:00 UTC\] Us: Deployed v2/);
    assert.match(prompt.user, /New messages to triage, oldest first:\n\[2027-01-15 08:00 UTC\] Jane: v2 broke login/);
  });
});

describe('transcription', () => {
  const recording = (bytes: number) => {
    const path = join(tempDir(), 'V1.ogg');
    writeFileSync(path, 'OggS');
    if (bytes) truncateSync(path, bytes);
    return { path, mimetype: 'audio/ogg; codecs=opus' };
  };

  it('sends each recording to OpenAI with the model and language, and returns an error in place of a failed one', async () => {
    const forms: FormData[] = [];
    let status = 200;
    const fetcher = (async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.deepEqual(init.headers, { authorization: 'Bearer sk-oa' });
      forms.push(init.body as FormData);
      return status === 200 ? Response.json({ text: ' the site is down ' }) : new Response('rate limited', { status });
    }) as typeof fetch;
    const openai = openaiTranscriber('sk-oa', 'gpt-4o-transcribe', 'es', fetcher);
    assert.deepEqual(await openai.transcribe([recording(0)]), ['the site is down']);
    const file = forms[0]!.get('file') as File;
    assert.deepEqual([file.name, file.type, forms[0]!.get('model'), forms[0]!.get('language')], ['V1.ogg', 'audio/ogg', 'gpt-4o-transcribe', 'es']);

    status = 429;
    const [failed] = await openai.transcribe([recording(0)]);
    assert.match(String(failed), /OpenAI returned 429: rate limited/);
    const [tooBig] = await openai.transcribe([recording(26 * 1024 * 1024)]);
    assert.match(String(tooBig), /25 MB/);
    assert.equal(forms.length, 2, 'the large file is never uploaded');
  });

  it("splits the local script's output back into one transcript per file", () => {
    const stdout = '== A1.ogg (ur, 12s)\nfirst line\nsecond line\n\n== B2.mp4 (en, 3s)\nhello\n';
    const [a, b, missing] = parseScriptOutput(stdout, ['A1.ogg', 'B2.mp4', 'C3.ogg']);
    assert.deepEqual([a, b], ['first line\nsecond line', 'hello']);
    assert.ok(missing instanceof Error);
  });
});

describe('Slack alerts', () => {
  it('posts the client, reason, Jira link and an escaped snippet', async () => {
    let body: any;
    const fake = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response('ok');
    }) as typeof fetch;
    await slackNotifier('https://hooks.slack.com/services/T/B/X', '<@U123>', fake).send({
      title: 'Urgent: Acme Corp',
      client: 'Acme Corp',
      chat: 'Jane Doe (+15550001111)',
      reason: 'Payments down',
      snippet: 'Jane: <script> & checkout',
      ticket: { key: 'ACME-7', url: 'https://acme.atlassian.net/browse/ACME-7' },
    });
    assert.match(body.text, /^<@U123> Urgent: Acme Corp: Payments down$/);
    const blocks = JSON.stringify(body.blocks);
    assert.match(blocks, /<https:\/\/acme\.atlassian\.net\/browse\/ACME-7\|ACME-7>/);
    assert.match(blocks, /&lt;script&gt; &amp; checkout/);
  });
});
