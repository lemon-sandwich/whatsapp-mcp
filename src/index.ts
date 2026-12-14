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
const server = createServer(new WhatsApp(join(dataDir, 'auth'), join(dataDir, 'media'), store, logger), store);
await server.connect(new StdioServerTransport());

// The WhatsApp socket keeps the process alive, so leave when Claude Code closes the pipe or stops us.
const exit = () => {
  store.flush();
  process.exit(0);
};
process.stdin.on('close', exit);
process.on('SIGTERM', exit);
process.on('SIGINT', exit);
