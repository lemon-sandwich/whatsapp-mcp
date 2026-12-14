import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export interface Message {
  id: string;
  /** Unix seconds */
  ts: number;
  fromMe: boolean;
  /** JID of who sent it; unset for your own messages */
  sender?: string;
  text: string;
  /** Download keys of a photo, video, voice note, document or sticker */
  media?: Media;
}

export interface Media {
  /** The message content field it came from, e.g. audioMessage */
  type: string;
  mimetype: string;
  /** base64 */
  mediaKey: string;
  directPath: string;
  fileName?: string;
}

interface Data {
  chats: Record<string, { ts: number; messages: Message[] }>;
  /** Contact and group names by JID */
  names: Record<string, string>;
  /** WhatsApp's private @lid IDs mapped to phone-number JIDs */
  lids: Record<string, string>;
}

/** Messages kept per chat */
export const KEEP = 100;

/**
 * Local cache of chats, names and recent messages. WhatsApp hands a linked device each message once,
 * so this file is the only place Claude can read them back from.
 */
export class Store {
  private data: Data;
  private timer?: NodeJS.Timeout;

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8')) as Data;
    } catch {
      // A missing or unreadable cache starts empty; WhatsApp still holds the messages.
      this.data = { chats: {}, names: {}, lids: {} };
    }
  }

  /** The phone-number JID for a @lid, when known. */
  pn(jid: string): string {
    return this.data.lids[jid] ?? jid;
  }

  linkLid(lid: string, pn: string): void {
    if (this.data.lids[lid] === pn) return;
    this.data.lids[lid] = pn;
    const { chats, names } = this.data;
    if (names[lid]) {
      names[pn] ??= names[lid];
      delete names[lid];
    }
    const split = chats[lid];
    if (split) {
      delete chats[lid];
      for (const m of split.messages) this.add(pn, m);
    }
    this.save();
  }

  /** A saved contact name or group subject; replaces what was there. */
  setName(jid: string, name: string): void {
    this.data.names[this.pn(jid)] = name;
    this.save();
  }

  /** A name people gave themselves; used only until a saved name arrives. */
  nameIfMissing(jid: string, name: string): void {
    this.data.names[this.pn(jid)] ??= name;
    this.save();
  }

  add(chatJid: string, message: Message): void {
    const chat = (this.data.chats[this.pn(chatJid)] ??= { ts: 0, messages: [] });
    const known = chat.messages.find((m) => m.id === message.id);
    if (known) {
      // A message fetched again from the phone brings the download keys an older cache entry lacks.
      if (message.media && !known.media) {
        known.media = message.media;
        this.save();
      }
      return;
    }
    chat.messages.push(message);
    chat.messages.sort((a, b) => a.ts - b.ts);
    chat.messages.splice(0, chat.messages.length - KEEP);
    chat.ts = Math.max(chat.ts, message.ts);
    this.save();
  }

  /** Chats with stored messages, latest first. */
  chats(query?: string): { jid: string; last: Message }[] {
    const q = query?.toLowerCase();
    return Object.entries(this.data.chats)
      .filter(([jid]) => !q || this.label(jid).toLowerCase().includes(q))
      .sort(([, a], [, b]) => b.ts - a.ts)
      .map(([jid, chat]) => ({ jid, last: chat.messages.at(-1)! }));
  }

  messages(jid: string, limit: number): Message[] {
    return this.data.chats[this.pn(jid)]?.messages.slice(-limit) ?? [];
  }

  /** JIDs whose name matches: exact (any case) matches, else, unless `exact`, names that contain the query. */
  find(query: string, exact: boolean): string[] {
    const q = query.trim().toLowerCase();
    const named = Object.entries(this.data.names);
    let hits = named.filter(([, name]) => name.toLowerCase() === q);
    if (!hits.length && !exact) hits = named.filter(([, name]) => name.toLowerCase().includes(q));
    return [...new Set(hits.map(([jid]) => this.pn(jid)))];
  }

  /** "Name (+phone)", whichever parts are known. */
  label(jid: string): string {
    const pn = this.pn(jid);
    const name = this.data.names[pn];
    const phone = pn.endsWith('@s.whatsapp.net') ? `+${pn.split('@')[0]}` : undefined;
    return name && phone ? `${name} (${phone})` : (name ?? phone ?? pn);
  }

  /** Writes are batched, since a history sync brings thousands of messages at once. */
  private save(): void {
    this.timer ??= setTimeout(() => this.flush(), 1000);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}
