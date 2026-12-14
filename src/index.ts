#!/usr/bin/env node
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import pino from 'pino';
import { createServer } from './server.js';
import { Store } from './store.js';
import { WhatsApp } from './whatsapp.js';

// stdout carries the MCP protocol, so library logging must go to stderr.
console.log = console.info = console.debug = console.error;

const dataDir = process.env.WHATSAPP_DATA_DIR || join(homedir(), '.whatsapp-mcp');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

const logger = pino({ level: process.env.WHATSAPP_LOG_LEVEL || 'warn' }, pino.destination(2));
const store = new Store(join(dataDir, 'store.json'));
const whatsapp = new WhatsApp(join(dataDir, 'auth'), join(dataDir, 'media'), store, logger);
const server = createServer(whatsapp, store);
await server.connect(new StdioServerTransport());

// The WhatsApp socket keeps the process alive, so leave when Claude Code closes the pipe or stops us.
// Exiting at once can kill Baileys between the renames that save creds.json, which unlinks the device.
// Closing the socket lets pending writes finish; the timer only ends a process something else holds open.
const exit = () => {
  store.flush();
  whatsapp.close();
  setTimeout(() => process.exit(0), 3000).unref();
};
process.stdin.on('close', exit);
process.on('SIGTERM', exit);
process.on('SIGINT', exit);
