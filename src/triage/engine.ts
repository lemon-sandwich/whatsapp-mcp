import { rmSync } from 'node:fs';
import type { Logger } from 'pino';
import { KEEP, type Media, type Message, type Store } from '../store.js';
import type { Alert, Notifier } from './alerts.js';
import type { Client, Directory } from './clients.js';
import type { Config } from './config.js';
import type { CreatedIssue, Jira } from './jira.js';
import { buildPrompt, TICKET_TOKEN, type Decision, type Line, type Llm } from './llm.js';
import { ALL, type Batch, type Pending, type State } from './state.js';
import type { Transcriber } from './transcribe.js';

export interface EngineDeps {
  config: Pick<Config, 'rules' | 'historyMessages' | 'humanPauseMs' | 'defaultPauseMs' | 'maxAgeMs' | 'dryRun'>;
  directory: Directory;
  state: State;
  store: Pick<Store, 'messages' | 'label'>;
  whatsapp: {
    sendText(jid: string, text: string): Promise<string | undefined>;
    me(): string[];
    download(chatJid: string, message: Message & { media: Media }): Promise<string>;
  };
  llm: Llm;
  /** Turns voice notes and videos into text for the model; without one it sees only "[audio]". */
  transcriber?: Transcriber;
  jira: Pick<Jira, 'create'>;
  notifiers: Notifier[];
  logger: Logger;
  now?: () => number;
}

const CREATES = new Set<Decision['action']>(['CREATE_JIRA', 'CREATE_AND_REPLY']);
const REPLIES = new Set<Decision['action']>(['REPLY_ONLY', 'CREATE_AND_REPLY']);
/** Media types with speech in them: voice notes and audio files, videos, and round video notes. */
const SPOKEN = new Set(['audioMessage', 'videoMessage', 'ptvMessage']);

/**
 * Message intake and batch triage. Intake buffers client messages, pauses auto-replies when you answer a
 * client yourself, and runs /pause, /resume and /status from your "Message yourself" chat. Each due batch
 * goes to the model; its decision creates the Jira ticket, raises urgent alerts and sends the reply.
 */
export class Engine {
  private readonly seen = new Recent(5000);
  private readonly sent = new Recent(1000);
  /** Transcripts by message id, so a voice note reads as text when it comes back as history. */
  private readonly transcripts = new Map<string, string>();
  private ticking = false;

  constructor(private readonly deps: EngineDeps) {}

  /** Takes one message from WhatsApp. Never throws: one bad message must not stop the ones after it. */
  async receive(chat: string, message: Message): Promise<void> {
    try {
      await this.intake(chat, message);
    } catch (e) {
      this.deps.logger.error({ err: e, chat }, 'could not take a message');
    }
  }

  /** Triages every batch whose debounce window has closed. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.run(await this.deps.state.takeDue(this.now()));
    } catch (e) {
      this.deps.logger.error({ err: e }, 'could not read the debounce buffer');
    } finally {
      this.ticking = false;
    }
  }

  /** Triages everything still buffered, for shutdown. */
  async drain(): Promise<void> {
    await this.run(await this.deps.state.takeDue(Number.MAX_SAFE_INTEGER));
  }

  /** Triages one batch and acts on the decision. Never throws. */
  async handle(batch: Batch): Promise<void> {
    const { directory, llm, jira, config, logger } = this.deps;
    const client = directory.find(batch.chat);
    if (!client) return;
    const chat = this.deps.store.label(batch.chat);
    const log = logger.child({ client: client.name, chat, messages: batch.messages.length });
    const messages = await this.transcribe(batch, log);
    const snippet = messages.map((m) => `${m.sender}: ${m.text}`).join('\n');
    const base = { client: client.name, chat, snippet };

    let decision: Decision;
    try {
      decision = await llm.decide(buildPrompt(client, config.rules, this.history(batch), messages));
    } catch (e) {
      log.error({ err: e }, 'triage failed');
      await this.alert({ ...base, title: `Triage failed: ${client.name}`, reason: (e as Error).message });
      return;
    }
    log.info(
      { action: decision.action, isUrgent: decision.isUrgent, urgencyReason: decision.urgencyReason, ticket: decision.jiraTicket?.summary },
      'decided',
    );
    if (config.dryRun) {
      log.info({ decision }, 'dry run: no ticket, alert or reply');
      return;
    }

    let ticket: CreatedIssue | undefined;
    if (CREATES.has(decision.action) && decision.jiraTicket) {
      try {
        ticket = await jira.create({
          projectKey: client.jiraProjectKey,
          ticket: decision.jiraTicket,
          assignee: client.defaultAssignee,
          client: client.name,
          chat,
          messages,
        });
        log.info({ key: ticket.key }, 'created Jira ticket');
      } catch (e) {
        log.error({ err: e }, 'could not create the Jira ticket');
        if (!decision.isUrgent) {
          await this.alert({ ...base, title: `Jira ticket not created: ${client.name}`, reason: (e as Error).message });
        }
      }
    }
    if (decision.isUrgent) {
      await this.alert({ ...base, title: `Urgent: ${client.name}`, reason: decision.urgencyReason || 'Marked urgent', ticket });
    }
    if (REPLIES.has(decision.action) && decision.whatsappReply) {
      await this.reply(client, batch.chat, fillTicket(decision.whatsappReply, ticket?.key), log);
    }
  }

  /**
   * The batch with a transcript under each voice note and video. Downloads are deleted once transcribed.
   * A recording that cannot be fetched or transcribed keeps its "[audio]" placeholder.
   */
  private async transcribe(batch: Batch, log: Logger): Promise<Pending[]> {
    const { transcriber, store, whatsapp } = this.deps;
    if (!transcriber) return batch.messages;
    // The buffered message has only its text; the stored copy has the download keys.
    const stored = new Map(store.messages(batch.chat, KEEP).map((m) => [m.id, m]));
    const spoken = batch.messages.flatMap((p) => {
      const m = stored.get(p.id);
      return m?.media && SPOKEN.has(m.media.type) && !this.transcripts.has(m.id) ? [{ ...m, media: m.media }] : [];
    });
    const recordings: { id: string; path: string; mimetype: string }[] = [];
    try {
      for (const m of spoken) {
        try {
          recordings.push({ id: m.id, path: await whatsapp.download(batch.chat, m), mimetype: m.media.mimetype });
        } catch (e) {
          log.warn({ err: e, id: m.id }, 'could not download a recording; the model sees only its placeholder');
        }
      }
      if (recordings.length) {
        const results = await transcriber.transcribe(recordings);
        results.forEach((result, i) => {
          const { id } = recordings[i]!;
          if (result instanceof Error) log.warn({ err: result, id }, 'could not transcribe a recording; the model sees only its placeholder');
          else if (result) this.remember(id, result);
        });
        log.info({ recordings: recordings.length, with: transcriber.name }, 'transcribed');
      }
    } catch (e) {
      log.warn({ err: e }, 'transcription failed; the model sees only the placeholders');
    } finally {
      for (const r of recordings) rmSync(r.path, { force: true });
    }
    return batch.messages.map((p) => ({ ...p, text: this.withTranscript(p.id, p.text) }));
  }

  private withTranscript(id: string, text: string): string {
    const transcript = this.transcripts.get(id);
    return transcript ? `${text}\nTranscript: ${transcript}` : text;
  }

  private remember(id: string, transcript: string): void {
    this.transcripts.set(id, transcript);
    if (this.transcripts.size > 2000) this.transcripts.delete(this.transcripts.keys().next().value!);
  }

  private async intake(chat: string, message: Message): Promise<void> {
    const { config, directory, state, store, whatsapp, logger } = this.deps;
    if (this.seen.has(message.id) || this.sent.has(message.id)) return;
    this.seen.add(message.id);
    const now = this.now();
    if (now - message.ts * 1000 > config.maxAgeMs) return; // a backlog from long ago is a human's job

    if (message.fromMe) {
      if (whatsapp.me().includes(chat)) {
        if (message.text.startsWith('/')) await this.command(chat, message.text);
        return;
      }
      const client = directory.find(chat);
      if (client && config.humanPauseMs > 0) {
        await state.pause(pauseKey(client), now + config.humanPauseMs, now);
        logger.info({ client: client.name }, `you replied yourself; auto-replies paused for ${config.humanPauseMs / 60_000} min`);
      }
      return;
    }

    if (!directory.find(chat)) {
      logger.debug({ chat, from: store.label(chat) }, 'not a client chat; ignored');
      return;
    }
    await state.add(chat, { id: message.id, ts: message.ts, sender: store.label(message.sender ?? chat), text: message.text }, now);
  }

  /** /pause [client] [minutes], /resume [client] and /status, typed in your "Message yourself" chat. */
  private async command(selfChat: string, text: string): Promise<void> {
    const { state, directory, config } = this.deps;
    const now = this.now();
    const [verb = '', ...rest] = text.trim().split(/\s+/);
    const [, name = '', mins] = rest.join(' ').match(/^(.*?)\s*(\d+)?$/) ?? [];
    const client = name.trim() ? directory.named(name) : undefined;
    let reply: string;
    switch (verb.toLowerCase()) {
      case '/pause': {
        if (name.trim() && !client) {
          reply = `No client is named "${name.trim()}".`;
          break;
        }
        const until = now + (mins ? Number(mins) * 60_000 : config.defaultPauseMs);
        await state.pause(client ? pauseKey(client) : ALL, until, now);
        reply = `Auto-replies paused for ${client?.name ?? 'every client'} until ${clock(until)}. Tickets and urgent alerts continue.`;
        break;
      }
      case '/resume': {
        if (name.trim() && !client) {
          reply = `No client is named "${name.trim()}".`;
          break;
        }
        await state.resume(client ? pauseKey(client) : ALL);
        reply = `Auto-replies resumed for ${client?.name ?? 'every client'}.`;
        break;
      }
      case '/status': {
        const pauses = await state.pauses(now);
        reply = pauses.length
          ? `Paused:\n${pauses.map(([key, until]) => `${key === ALL ? 'every client' : this.clientName(key)} until ${clock(until)}`).join('\n')}`
          : 'Auto-replies are on for every client.';
        if (config.dryRun) reply += '\nDry run is on: nothing is created, sent or alerted.';
        break;
      }
      default:
        return;
    }
    await this.say(selfChat, reply);
  }

  private clientName(key: string): string {
    const name = key.replace(/^client:/, '');
    return this.deps.directory.named(name)?.name ?? name;
  }

  private async reply(client: Client, chat: string, text: string, log: Logger): Promise<void> {
    if (!text) return;
    if (!client.autoReply) {
      log.info('auto-reply is off for this client; reply not sent');
      return;
    }
    const until = await this.deps.state.pausedUntil(pauseKey(client), this.now());
    if (until) {
      log.info({ until: new Date(until).toISOString() }, 'auto-replies are paused; reply not sent');
      return;
    }
    try {
      await this.say(chat, text);
      log.info('replied on WhatsApp');
    } catch (e) {
      log.error({ err: e }, 'could not send the WhatsApp reply');
    }
  }

  private async say(chat: string, text: string): Promise<void> {
    const id = await this.deps.whatsapp.sendText(chat, text);
    if (id) this.sent.add(id);
  }

  private async alert(alert: Alert): Promise<void> {
    const { notifiers, logger } = this.deps;
    if (!notifiers.length) {
      logger.warn({ alert }, 'no SLACK_WEBHOOK_URL or ALERT_EMAIL_TO is set, so this alert is only logged');
      return;
    }
    const results = await Promise.allSettled(notifiers.map((n) => n.send(alert)));
    results.forEach((result, i) => {
      if (result.status === 'rejected') logger.error({ err: result.reason, notifier: notifiers[i]!.name }, 'alert failed');
    });
  }

  /** The last messages before the batch, the team's included, for context. */
  private history(batch: Batch): Line[] {
    const { store, config } = this.deps;
    if (config.historyMessages <= 0) return [];
    const ids = new Set(batch.messages.map((m) => m.id));
    return store
      .messages(batch.chat, config.historyMessages + batch.messages.length)
      .filter((m) => !ids.has(m.id))
      .slice(-config.historyMessages)
      .map((m) => ({ ts: m.ts, who: m.fromMe ? 'Us' : store.label(m.sender ?? batch.chat), text: this.withTranscript(m.id, m.text) }));
  }

  private async run(batches: Batch[]): Promise<void> {
    await Promise.all(batches.map((b) => this.handle(b)));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

/** Puts the ticket key where the model left the token; without a ticket, drops the lines that mention it. */
export function fillTicket(reply: string, key: string | undefined): string {
  if (key) return reply.includes(TICKET_TOKEN) ? reply.split(TICKET_TOKEN).join(key) : `${reply.trim()}\n\nTicket: ${key}`;
  return reply
    .split('\n')
    .filter((line) => !line.includes(TICKET_TOKEN))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pauseKey(client: Client): string {
  return `client:${client.name.toLowerCase()}`;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** A set that forgets its oldest entries past `max`. */
class Recent {
  private readonly items = new Set<string>();

  constructor(private readonly max: number) {}

  has(id: string): boolean {
    return this.items.has(id);
  }

  add(id: string): void {
    this.items.add(id);
    if (this.items.size > this.max) this.items.delete(this.items.values().next().value!);
  }
}
