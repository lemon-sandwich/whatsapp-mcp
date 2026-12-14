import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  proto,
  toNumber,
  useMultiFileAuthState,
  type AnyMessageContent,
  type Contact,
  type WAMessage,
  type WASocket,
} from 'baileys';
import type { Logger } from 'pino';
import type { Client } from './server.js';
import type { Media, Message, Store } from './store.js';

export type MessageListener = (chatJid: string, message: Message) => void;

export const NOT_LINKED =
  'WhatsApp is not linked. Ask the user for their WhatsApp number with country code, then call link_whatsapp.';

/**
 * Your own WhatsApp number as a linked device (Baileys). Connects on the first tool call, not at startup,
 * so Claude sessions that never touch WhatsApp do not take the connection from one that does.
 */
export class WhatsApp implements Client {
  private conn?: Promise<WASocket>;
  private sock?: WASocket;
  /** Stops the latest socket's login-file writes and resolves once those in flight have finished. */
  private retire?: () => Promise<void>;
  private readonly listeners: MessageListener[] = [];

  constructor(
    private readonly authDir: string,
    private readonly mediaDir: string,
    private readonly store: Store,
    private readonly logger: Logger,
  ) {}

  async link(phone: string, relink = false): Promise<string | undefined> {
    if (this.linked()) {
      if (!relink) return undefined;
      // Removes this device on the phone. The store stays, and the new link's history sync fills in missing download keys.
      await (await this.ready()).logout();
    }
    this.sock?.end(undefined);
    this.sock = undefined;
    await this.retire?.(); // a write landing after the wipe would crash the server or leave the old device's files behind
    rmSync(this.authDir, { recursive: true, force: true }); // drop a half-finished link
    return new Promise((resolve, reject) => {
      this.conn = this.start((sock) => sock.requestPairingCode(phone).then(resolve, reject));
      this.conn.catch(reject);
    });
  }

  async sync(): Promise<void> {
    await this.ready();
  }

  async exists(phone: string): Promise<string | undefined> {
    const [result] = (await (await this.ready()).onWhatsApp(phone)) ?? [];
    return result?.exists ? result.jid : undefined;
  }

  /** Returns the sent message's id. */
  async sendText(jid: string, text: string): Promise<string | undefined> {
    return (await (await this.ready()).sendMessage(jid, { text }))?.key.id ?? undefined;
  }

  /** Calls `listener` for each message WhatsApp delivers, live or held while offline; not for history syncs. */
  onMessage(listener: MessageListener): void {
    this.listeners.push(listener);
  }

  /** This account's own chat JIDs, phone-number and LID form, once connected. */
  me(): string[] {
    const user = this.sock?.user;
    return [user?.id, user?.lid].filter((jid): jid is string => !!jid).map((jid) => jidNormalizedUser(jid));
  }

  async sendFile(jid: string, path: string, caption?: string): Promise<void> {
    await (await this.ready()).sendMessage(jid, fileContent(path, caption));
  }

  async history(chatJid: string, before: Message, count: number): Promise<void> {
    const sock = await this.ready();
    // listen() was registered first, so the store holds the messages by the time this resolves.
    const received = new Promise<void>((resolve) => {
      const done = (history: { syncType?: proto.HistorySync.HistorySyncType | null }) => {
        if (history.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) return;
        sock.ev.off('messaging-history.set', done);
        resolve();
      };
      sock.ev.on('messaging-history.set', done);
      setTimeout(() => {
        sock.ev.off('messaging-history.set', done);
        resolve();
      }, 15_000).unref();
    });
    await sock.fetchMessageHistory(count, keyOf(chatJid, before), before.ts);
    await received;
  }

  async download(chatJid: string, message: Message & { media: Media }): Promise<string> {
    const sock = await this.ready();
    const { type, mediaKey, directPath, mimetype } = message.media;
    // downloadMediaMessage treats content without a `url` field as not media; the download itself uses directPath.
    const content = { mediaKey: Buffer.from(mediaKey, 'base64'), directPath, mimetype, url: undefined };
    const data = await downloadMediaMessage(
      { key: keyOf(chatJid, message), message: { [type]: content } },
      'buffer',
      {},
      { reuploadRequest: sock.updateMediaMessage, logger: this.logger }, // WhatsApp drops old media; the phone uploads it again
    );
    mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
    const path = join(this.mediaDir, mediaFileName(message.id, message.media));
    writeFileSync(path, data, { mode: 0o600 });
    return path;
  }

  /** Closes the connection without reconnecting. Baileys may still be writing its login files afterwards. */
  close(): void {
    const sock = this.sock;
    this.sock = undefined;
    this.conn = undefined;
    sock?.end(undefined);
  }

  /** The open connection, once WhatsApp has delivered what arrived while it was closed. */
  private ready(): Promise<WASocket> {
    if (!this.linked()) return Promise.reject(new Error(NOT_LINKED));
    this.conn ??= this.start();
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('WhatsApp did not connect within 30 seconds. Try again.')), 30_000).unref(),
    );
    return Promise.race([this.conn, timeout]);
  }

  private linked(): boolean {
    try {
      return !!JSON.parse(readFileSync(join(this.authDir, 'creds.json'), 'utf8')).account;
    } catch {
      return false;
    }
  }

  private async start(onQr?: (sock: WASocket) => void): Promise<WASocket> {
    mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    let retired = false;
    const writes = new Set<Promise<void>>();
    const save = (write: () => Promise<void>): Promise<void> => {
      if (retired) return Promise.resolve();
      const done: Promise<void> = write()
        .catch((e) => this.logger.warn(e, 'saving the WhatsApp login failed'))
        .finally(() => writes.delete(done));
      writes.add(done);
      return done;
    };
    const retire = async () => {
      retired = true;
      await Promise.allSettled(writes);
    };
    this.retire = retire;
    // Baileys keeps every message's secret forever, one file each (tens of thousands after one history sync).
    // Secrets only decrypt poll votes, encrypted reactions and edits, which this server ignores.
    const keys: typeof state.keys = {
      ...state.keys,
      set: ({ 'message-secret': _, ...data }) => save(async () => state.keys.set(data)),
    };
    // A browser, not 'Desktop': WhatsApp refuses phone-number pairing from desktop apps (bad-request).
    // markOnlineOnConnect false: an online linked device stops the phone's notifications.
    const sock = makeWASocket({
      auth: { ...state, keys },
      logger: this.logger,
      browser: Browsers.windows('Chrome'),
      markOnlineOnConnect: false,
    });
    this.sock = sock;
    sock.ev.on('creds.update', () => void save(saveCreds));
    this.listen(sock);

    return new Promise((resolve, reject) => {
      sock.ev.on('connection.update', (update) => {
        if (update.qr && onQr) {
          onQr(sock); // the socket can ask for a pairing code once WhatsApp offers a QR code
          onQr = undefined;
        }
        if (update.connection === 'open') this.fetchGroupNames(sock);
        if (update.receivedPendingNotifications) resolve(sock);
        if (update.connection !== 'close') return;

        const code = (update.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        reject(new Error(code === DisconnectReason.loggedOut ? NOT_LINKED : `WhatsApp closed the connection (code ${code}).`));
        if (this.sock !== sock) return; // a socket link() already replaced
        this.sock = undefined;
        this.conn = undefined;
        if (code === DisconnectReason.loggedOut) {
          void retire();
          rmSync(this.authDir, { recursive: true, force: true });
        }
        if (code === DisconnectReason.restartRequired) {
          // WhatsApp asks for this right after a new link, then sends the chat history.
          this.conn = this.start();
          this.conn.catch((e) => this.logger.warn(e, 'reconnect after linking failed'));
        }
        // Any other drop reconnects on the next tool call; WhatsApp holds messages until then.
      });
    });
  }

  private listen(sock: WASocket): void {
    const { store } = this;
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings }) => {
      for (const { lid, pn } of lidPnMappings ?? []) this.linkLid(lid, pn);
      for (const c of contacts) this.contact(c);
      for (const chat of chats) {
        if (chat.lidJid && chat.pnJid) this.linkLid(chat.lidJid, chat.pnJid);
        if (chat.id && chat.name) store.setName(jidNormalizedUser(chat.id), chat.name);
      }
      for (const m of messages) this.message(m);
    });
    sock.ev.on('lid-mapping.update', ({ lid, pn }) => this.linkLid(lid, pn));
    sock.ev.on('contacts.upsert', (contacts) => contacts.forEach((c) => this.contact(c)));
    sock.ev.on('contacts.update', (contacts) => contacts.forEach((c) => this.contact(c)));
    sock.ev.on('groups.upsert', (groups) => groups.forEach((g) => store.setName(g.id, g.subject)));
    sock.ev.on('groups.update', (groups) => groups.forEach((g) => g.id && g.subject && store.setName(g.id, g.subject)));
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) {
        const saved = this.message(m);
        if (!saved) continue;
        for (const listener of this.listeners) {
          try {
            listener(store.pn(saved.chat), saved.message);
          } catch (e) {
            this.logger.error(e, 'message listener failed');
          }
        }
      }
    });
  }

  private fetchGroupNames(sock: WASocket): void {
    sock.groupFetchAllParticipating().then(
      (groups) => Object.values(groups).forEach((g) => this.store.setName(g.id, g.subject)),
      (e) => this.logger.warn(e, 'could not fetch group names'),
    );
  }

  private linkLid(lid: string, pn: string): void {
    if (isLidUser(lid) && isPnUser(pn)) this.store.linkLid(jidNormalizedUser(lid), jidNormalizedUser(pn));
  }

  private contact(c: Partial<Contact>): void {
    if (!c.id) return;
    if (c.phoneNumber) this.linkLid(c.lid ?? c.id, c.phoneNumber);
    const id = jidNormalizedUser(c.id);
    if (c.name) this.store.setName(id, c.name);
    else if (c.notify || c.verifiedName) this.store.nameIfMissing(id, (c.notify || c.verifiedName)!);
  }

  private message(m: WAMessage): { chat: string; message: Message } | undefined {
    const { key } = m;
    const chat = jidNormalizedUser(key.remoteJid ?? undefined);
    if (!chat || !key.id || isJidBroadcast(chat) || isJidNewsletter(chat)) return undefined;
    if (key.remoteJidAlt) this.linkLid(chat, key.remoteJidAlt);
    if (key.participant && key.participantAlt) this.linkLid(key.participant, key.participantAlt);
    const text = textOf(m.message);
    if (!text) return undefined;
    const sender = key.fromMe ? undefined : jidNormalizedUser((isJidGroup(chat) ? key.participant : chat) ?? undefined);
    if (sender && m.pushName) this.store.nameIfMissing(sender, m.pushName);
    const message: Message = {
      id: key.id,
      ts: toNumber(m.messageTimestamp),
      fromMe: !!key.fromMe,
      sender: sender || undefined,
      text,
      media: mediaOf(m.message),
    };
    this.store.add(chat, message);
    return { chat, message };
  }
}

// Edits, deletes and reactions change other messages; they are not messages to show.
const SKIP = new Set(['protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage']);

/** What a message says, with media shown as "[image] caption" or "[document: file.pdf]". */
export function textOf(message: WAMessage['message']): string | undefined {
  const content = normalizeMessageContent(message);
  const type = getContentType(content);
  if (!content || !type || SKIP.has(type)) return undefined;
  if (type === 'conversation') return content.conversation || undefined;
  if (type === 'extendedTextMessage') return content.extendedTextMessage?.text || undefined;
  const media = content[type] as { caption?: string | null; fileName?: string | null } | null | undefined;
  const label = `[${type.replace(/Message$/, '')}${media?.fileName ? `: ${media.fileName}` : ''}]`;
  return media?.caption ? `${label} ${media.caption}` : label;
}

/** The download keys of a photo, video, voice note, document or sticker. */
export function mediaOf(message: WAMessage['message']): Media | undefined {
  const content = normalizeMessageContent(message);
  const type = getContentType(content);
  if (!content || !type) return undefined;
  const media = content[type] as
    | { mediaKey?: Uint8Array | null; directPath?: string | null; mimetype?: string | null; fileName?: string | null }
    | null
    | undefined;
  if (!media?.mediaKey || !media.directPath) return undefined;
  return {
    type,
    mimetype: media.mimetype || 'application/octet-stream',
    mediaKey: Buffer.from(media.mediaKey).toString('base64'),
    directPath: media.directPath,
    fileName: media.fileName || undefined,
  };
}

/** "<id>.<ext>", from the document's own name or else the MIME type; both come from the sender, so only word characters survive. */
export function mediaFileName(id: string, media: Media): string {
  const ext = media.fileName ? extname(media.fileName).slice(1) : media.mimetype.split(';')[0]!.split('/')[1];
  return `${id.replace(/\W/g, '')}.${ext?.replace(/\W/g, '') || 'bin'}`;
}

function keyOf(chatJid: string, message: Message): proto.IMessageKey {
  return { remoteJid: chatJid, fromMe: message.fromMe, id: message.id, participant: isJidGroup(chatJid) ? message.sender : undefined };
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  txt: 'text/plain',
  zip: 'application/zip',
};

/** Photos and MP4s go as media, so they show inline; anything else goes as a document with its file name. */
export function fileContent(path: string, caption?: string): AnyMessageContent {
  const ext = extname(path).slice(1).toLowerCase();
  if (['jpg', 'jpeg', 'png'].includes(ext)) return { image: { url: path }, caption };
  if (ext === 'mp4') return { video: { url: path }, caption };
  return { document: { url: path }, mimetype: MIME[ext] ?? 'application/octet-stream', fileName: basename(path), caption };
}
