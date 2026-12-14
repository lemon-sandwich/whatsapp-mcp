import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, type Client as WhatsAppClient } from '../src/server.js';
import { KEEP, Store } from '../src/store.js';
import { fileContent, textOf } from '../src/whatsapp.js';

const BOBCE = '15550001111@s.whatsapp.net';
const BOBCE_LID = '111@lid';
const BOB = '15550002222@s.whatsapp.net';
const BOB_STONE = '15550003333@s.whatsapp.net';
const CLUB_GROUP = '120363000000000001@g.us';

const tempFile = (name: string) => join(mkdtempSync(join(tmpdir(), 'wa-mcp-')), name);

let store: Store;
let sent: { jid: string; text?: string; path?: string; caption?: string }[];

// Fake connection: these numbers are on WhatsApp, nothing else is.
const fake: WhatsAppClient = {
  link: async () => 'ABCD1234',
  sync: async () => {},
  exists: async (phone) => ([BOBCE, BOB, BOB_STONE].includes(`${phone}@s.whatsapp.net`) ? `${phone}@s.whatsapp.net` : undefined),
  sendText: async (jid, text) => void sent.push({ jid, text }),
  sendFile: async (jid, path, caption) => void sent.push({ jid, path, caption }),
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
  store.setName(BOBCE, 'Alice Smith');
  store.setName(BOB, 'Bob');
  store.setName(BOB_STONE, 'Bob Stone');
  store.setName(CLUB_GROUP, 'Book Club');
  store.add(BOBCE, { id: 'a', ts: 1_800_000_000, fromMe: false, sender: BOBCE, text: 'Are we still on for Friday' });
  store.add(BOBCE, { id: 'b', ts: 1_800_000_060, fromMe: true, text: 'Yes, see you there' });
  store.add(CLUB_GROUP, { id: 'c', ts: 1_800_000_030, fromMe: false, sender: BOB, text: 'Next book is Dune' });
});

describe('send_message', () => {
  it('sends to a contact named exactly, in any case', async () => {
    const result = await call('send_message', { to: 'alice smith', text: 'Done' });
    assert.equal(result.text, 'Sent to Alice Smith (+15550001111).');
    assert.deepEqual(sent, [{ jid: BOBCE, text: 'Done' }]);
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
    store.add(BOBCE_LID, { id: 'lid1', ts: 1_800_000_090, fromMe: false, sender: BOBCE_LID, text: 'From lid' });
    store.linkLid(BOBCE_LID, BOBCE);
    assert.deepEqual(store.chats('Alice').map((c) => c.jid), [BOBCE]);
    assert.equal(store.messages(BOBCE, 1)[0]!.text, 'From lid');
    assert.equal(store.label(BOBCE_LID), 'Alice Smith (+15550001111)');
  });

  it('does not let a self-chosen name replace a saved one', () => {
    store.nameIfMissing(BOBCE, 'alice🙂');
    assert.equal(store.label(BOBCE), 'Alice Smith (+15550001111)');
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

  it('sends photos and MP4s as media, other files as documents', () => {
    assert.ok('image' in fileContent('/a/photo.JPG'));
    assert.ok('video' in fileContent('/a/how-to.mp4'));
    const doc = fileContent('/a/bill.pdf', 'Bill');
    assert.ok('document' in doc);
    assert.equal(doc.mimetype, 'application/pdf');
    assert.equal(doc.fileName, 'bill.pdf');
  });
});
