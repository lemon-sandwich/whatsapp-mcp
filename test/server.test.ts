import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, type Client as WhatsAppClient } from '../src/server.js';
import { KEEP, Store, type Media, type Message } from '../src/store.js';
import { fileContent, mediaFileName, mediaOf, textOf } from '../src/whatsapp.js';

const ALICE = '15550001111@s.whatsapp.net';
const ALICE_LID = '111@lid';
const BOB = '15550002222@s.whatsapp.net';
const BOB_STONE = '15550003333@s.whatsapp.net';
const CLUB_GROUP = '120363000000000001@g.us';

const tempFile = (name: string) => join(mkdtempSync(join(tmpdir(), 'wa-mcp-')), name);

let store: Store;
let sent: { jid: string; text?: string; path?: string; caption?: string }[];
let histories: { jid: string; before: string; count: number }[];
let downloads: { jid: string; id: string; media: Media }[];
/** Download keys the phone still has, for messages cached without them */
let phone: Map<string, Media>;

const VOICE: Media = { type: 'audioMessage', mimetype: 'audio/ogg; codecs=opus', mediaKey: 'a2V5', directPath: '/v/t62/voice' };

// Fake connection: already linked, and these numbers are on WhatsApp, nothing else is.
const fake: WhatsAppClient = {
  link: async (_phone, relink) => (relink ? 'ABCD1234' : undefined),
  sync: async () => {},
  exists: async (phone) => ([ALICE, BOB, BOB_STONE].includes(`${phone}@s.whatsapp.net`) ? `${phone}@s.whatsapp.net` : undefined),
  sendText: async (jid, text) => void sent.push({ jid, text }),
  sendFile: async (jid, path, caption) => void sent.push({ jid, path, caption }),
  // The phone answers with the messages before `before`, as WhatsApp's on-demand history does.
  history: async (jid, before, count) => {
    histories.push({ jid, before: before.id, count });
    for (const m of store.messages(jid, KEEP).filter((m) => m.ts < before.ts)) {
      const media = phone.get(m.id);
      if (media) store.add(jid, { ...m, media });
    }
  },
  download: async (jid, message) => {
    downloads.push({ jid, id: message.id, media: message.media });
    return `/media/${message.id}.ogg`;
  },
};

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(fake, store).connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

async function call(name: string, args: Record<string, unknown>) {
  const client = await connect();
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: result.content.map((c) => c.text).join('\n'), isError: !!result.isError };
}

beforeEach(() => {
  store = new Store(tempFile('store.json'));
  sent = [];
  histories = [];
  downloads = [];
  phone = new Map();
  store.setName(ALICE, 'Alice Smith');
  store.setName(BOB, 'Bob');
  store.setName(BOB_STONE, 'Bob Stone');
  store.setName(CLUB_GROUP, 'Book Club');
  store.add(ALICE, { id: 'a', ts: 1_800_000_000, fromMe: false, sender: ALICE, text: 'Are we still on for Friday' });
  store.add(ALICE, { id: 'b', ts: 1_800_000_060, fromMe: true, text: 'Yes, see you there' });
  store.add(CLUB_GROUP, { id: 'c', ts: 1_800_000_030, fromMe: false, sender: BOB, text: 'Next book is Dune' });
});

describe('link_whatsapp', () => {
  it('leaves an existing link alone', async () => {
    assert.equal((await call('link_whatsapp', { phone: '+1 555 000 1111' })).text, 'WhatsApp is already linked.');
  });

  it('pairs again on relink, so the phone re-sends history with download keys', async () => {
    assert.match((await call('link_whatsapp', { phone: '+1 555 000 1111', relink: true })).text, /^Pairing code: ABCD-1234/);
  });
});

describe('send_message', () => {
  it('sends to a contact named exactly, in any case', async () => {
    const result = await call('send_message', { to: 'alice smith', text: 'Done' });
    assert.equal(result.text, 'Sent to Alice Smith (+15550001111).');
    assert.deepEqual(sent, [{ jid: ALICE, text: 'Done' }]);
  });

  it('refuses a partial name, so a near match never gets the message', async () => {
    const result = await call('send_message', { to: 'Alice', text: 'Done' });
    assert.ok(result.isError);
    assert.match(result.text, /No contact or group is named exactly "Alice"/);
    assert.deepEqual(sent, []);
  });

  it('refuses a name two contacts share', async () => {
    store.setName('15550004444@s.whatsapp.net', 'Bob');
    const result = await call('send_message', { to: 'Bob', text: 'Hi' });
    assert.ok(result.isError);
    assert.match(result.text, /\+15550002222.*\+15550004444/);
    assert.deepEqual(sent, []);
  });

  it('takes a number written with + and spaces', async () => {
    await call('send_message', { to: '+1 555 000 2222', text: 'Hi' });
    assert.deepEqual(sent, [{ jid: BOB, text: 'Hi' }]);
  });

  it('refuses a number that is not on WhatsApp, such as one missing its country code', async () => {
    const result = await call('send_message', { to: '5550002222', text: 'Hi' });
    assert.ok(result.isError);
    assert.match(result.text, /country code/);
    assert.deepEqual(sent, []);
  });
});

describe('send_file', () => {
  it('sends a file that exists', async () => {
    const path = tempFile('summary.pdf');
    writeFileSync(path, '%PDF');
    await call('send_file', { to: 'Book Club', path, caption: 'Meeting notes' });
    assert.deepEqual(sent, [{ jid: CLUB_GROUP, path, caption: 'Meeting notes' }]);
  });

  it('refuses a missing file before sending anything', async () => {
    const result = await call('send_file', { to: 'Book Club', path: '/nonexistent/file.pdf' });
    assert.ok(result.isError);
    assert.deepEqual(sent, []);
  });
});

describe('reading', () => {
  it('lists chats latest first with their last message', async () => {
    const { text } = await call('list_chats', {});
    const lines = text.split('\n');
    assert.match(lines[0]!, /^Alice Smith \(\+15550001111\)/);
    assert.match(lines[1]!, /You: Yes, see you there$/);
    assert.match(lines[2]!, /^Book Club \[120363000000000001@g.us\]/);
    assert.match(lines[3]!, /Bob \(\+15550002222\): Next book is Dune$/);
  });

  it('reads a chat by part of its name, oldest first, naming each sender', async () => {
    const { text } = await call('read_messages', { chat: 'alice' });
    assert.match(text, /Alice Smith \(\+15550001111\): Are we still on for Friday\n.*You: Yes, see you there$/);
  });
});

describe('download_media', () => {
  const voiceNote = (id: string, ts: number, media?: Media): Message => ({ id, ts, fromMe: false, sender: BOB, text: '[audio]', media });

  it('shows the id of each media message, and only of media messages', async () => {
    store.add(BOB, voiceNote('v1', 1_800_000_100, VOICE));
    store.add(BOB, { id: 't1', ts: 1_800_000_200, fromMe: true, text: 'Got it' });
    const { text } = await call('read_messages', { chat: 'Bob' });
    assert.match(text, /\[audio\] \(id v1\)$/m);
    assert.match(text, /You: Got it$/m);
  });

  it('downloads a voice note and says how to transcribe it', async () => {
    store.add(BOB, voiceNote('v1', 1_800_000_100, VOICE));
    const result = await call('download_media', { chat: 'Bob', id: 'v1' });
    assert.deepEqual(downloads, [{ jid: BOB, id: 'v1', media: VOICE }]);
    assert.match(result.text, /^Saved to \/media\/v1\.ogg\nTo transcribe it: uv run \S+transcribe\.py \/media\/v1\.ogg$/);
    assert.deepEqual(histories, []);
  });

  it('fetches the download keys of a message cached without them, anchored on the next newer message', async () => {
    store.add(BOB, voiceNote('old', 1_800_000_100));
    store.add(BOB, { id: 'newer', ts: 1_800_000_200, fromMe: true, text: 'Listening now' });
    phone.set('old', VOICE);
    await call('download_media', { chat: 'Bob', id: 'old' });
    assert.deepEqual(histories, [{ jid: BOB, before: 'newer', count: 50 }]);
    assert.deepEqual(downloads, [{ jid: BOB, id: 'old', media: VOICE }]);
  });

  it('explains why the newest message cannot be fetched again yet', async () => {
    store.add(BOB, voiceNote('latest', 1_800_000_100));
    const result = await call('download_media', { chat: 'Bob', id: 'latest' });
    assert.ok(result.isError);
    assert.match(result.text, /newest in the chat/);
    assert.deepEqual(histories, []);
    assert.deepEqual(downloads, []);
  });

  it('reports a message the phone sends back without a file', async () => {
    store.add(BOB, voiceNote('gone', 1_800_000_100));
    store.add(BOB, { id: 'newer', ts: 1_800_000_200, fromMe: true, text: 'Hm?' });
    const result = await call('download_media', { chat: 'Bob', id: 'gone' });
    assert.ok(result.isError);
    assert.match(result.text, /did not send a file/);
    assert.deepEqual(downloads, []);
  });
});

describe('store', () => {
  it('keeps the latest messages per chat, without duplicates', () => {
    for (let i = 0; i < KEEP + 5; i++) store.add(BOB, { id: `m${i}`, ts: i, fromMe: false, sender: BOB, text: `${i}` });
    store.add(BOB, { id: 'm104', ts: 104, fromMe: false, sender: BOB, text: 'again' });
    const kept = store.messages(BOB, 1000);
    assert.equal(kept.length, KEEP);
    assert.equal(kept[0]!.text, '5');
    assert.equal(kept.at(-1)!.text, '104');
  });

  it('merges a chat that arrived under a private @lid ID into the phone number chat', () => {
    store.add(ALICE_LID, { id: 'lid1', ts: 1_800_000_090, fromMe: false, sender: ALICE_LID, text: 'From lid' });
    store.linkLid(ALICE_LID, ALICE);
    assert.deepEqual(store.chats('Alice').map((c) => c.jid), [ALICE]);
    assert.equal(store.messages(ALICE, 1)[0]!.text, 'From lid');
    assert.equal(store.label(ALICE_LID), 'Alice Smith (+15550001111)');
  });

  it('fills in download keys when a cached message arrives again with them', () => {
    store.add(BOB, { id: 'v', ts: 1, fromMe: false, sender: BOB, text: '[audio]' });
    store.add(BOB, { id: 'v', ts: 1, fromMe: false, sender: BOB, text: '[audio]', media: VOICE });
    assert.deepEqual(store.messages(BOB, 5), [{ id: 'v', ts: 1, fromMe: false, sender: BOB, text: '[audio]', media: VOICE }]);
  });

  it('does not let a self-chosen name replace a saved one', () => {
    store.nameIfMissing(ALICE, 'alice🙂');
    assert.equal(store.label(ALICE), 'Alice Smith (+15550001111)');
  });

  it('survives a restart', () => {
    const file = tempFile('store.json');
    const first = new Store(file);
    first.setName(BOB, 'Bob');
    first.add(BOB, { id: 'x', ts: 1, fromMe: false, sender: BOB, text: 'hello' });
    first.flush();
    assert.equal(new Store(file).messages(BOB, 5)[0]!.text, 'hello');
  });
});

describe('message text', () => {
  it('reads text, captions and file names, and skips reactions', () => {
    assert.equal(textOf({ conversation: 'hi' }), 'hi');
    assert.equal(textOf({ extendedTextMessage: { text: 'see link' } }), 'see link');
    assert.equal(textOf({ ephemeralMessage: { message: { conversation: 'vanishing' } } }), 'vanishing');
    assert.equal(textOf({ imageMessage: { caption: 'site photo' } }), '[image] site photo');
    assert.equal(textOf({ documentMessage: { fileName: 'bill.pdf' } }), '[document: bill.pdf]');
    assert.equal(textOf({ reactionMessage: { text: '👍' } }), undefined);
  });

  it('keeps the download keys of media messages', () => {
    const media = mediaOf({ audioMessage: { mediaKey: Buffer.from('key'), directPath: '/v/t62/x', mimetype: 'audio/ogg; codecs=opus', ptt: true } });
    assert.deepEqual(media, { type: 'audioMessage', mimetype: 'audio/ogg; codecs=opus', mediaKey: 'a2V5', directPath: '/v/t62/x', fileName: undefined });
    assert.equal(mediaOf({ conversation: 'hi' }), undefined);
  });

  it('names downloads by message id and a safe extension', () => {
    assert.equal(mediaFileName('3A52EF', VOICE), '3A52EF.ogg');
    assert.equal(mediaFileName('3A52EF', { ...VOICE, type: 'documentMessage', mimetype: 'application/pdf', fileName: 'Bill (final).PDF' }), '3A52EF.PDF');
    assert.equal(mediaFileName('../3A', { ...VOICE, fileName: 'x.s/h' }), '3A.bin');
  });

  it('sends photos and MP4s as media, other files as documents', () => {
    assert.ok('image' in fileContent('/a/photo.JPG'));
    assert.ok('video' in fileContent('/a/how-to.mp4'));
    const doc = fileContent('/a/bill.pdf', 'Bill');
    assert.ok('document' in doc);
    assert.equal(doc.mimetype, 'application/pdf');
    assert.equal(doc.fileName, 'bill.pdf');
  });
});
