import { Redis } from 'ioredis';
import type { Logger } from 'pino';

/** A client message waiting in the debounce buffer. */
export interface Pending {
  id: string;
  /** Unix seconds, as WhatsApp sends it. */
  ts: number;
  sender: string;
  text: string;
}

/** Consecutive messages from one chat, triaged together. */
export interface Batch {
  chat: string;
  messages: Pending[];
}

/** The pause key that pauses every client. */
export const ALL = '*';

/**
 * Debounce buffers and auto-reply pauses. A chat's batch is due `debounceMs` after its latest message,
 * but never later than `maxWaitMs` after its first, so a client who keeps typing still gets triaged.
 */
export interface State {
  readonly kind: 'memory' | 'redis';
  add(chat: string, message: Pending, now: number): Promise<void>;
  /** Removes and returns every batch due by `now`. */
  takeDue(now: number): Promise<Batch[]>;
  pause(key: string, until: number, now: number): Promise<void>;
  resume(key: string): Promise<void>;
  /** When auto-replies for `key` resume, counting a pause of everyone; undefined when not paused. */
  pausedUntil(key: string, now: number): Promise<number | undefined>;
  /** Pause keys with their end times, for /status. */
  pauses(now: number): Promise<[string, number][]>;
  close(): Promise<void>;
}

export class MemoryState implements State {
  readonly kind = 'memory';
  private readonly batches = new Map<string, { messages: Pending[]; first: number; due: number }>();
  private readonly paused = new Map<string, number>();

  constructor(
    private readonly debounceMs: number,
    private readonly maxWaitMs: number,
  ) {}

  async add(chat: string, message: Pending, now: number): Promise<void> {
    const batch = this.batches.get(chat) ?? { messages: [], first: now, due: now };
    batch.messages.push(message);
    batch.due = Math.min(now + this.debounceMs, batch.first + this.maxWaitMs);
    this.batches.set(chat, batch);
  }

  async takeDue(now: number): Promise<Batch[]> {
    const due: Batch[] = [];
    for (const [chat, batch] of this.batches) {
      if (batch.due > now) continue;
      this.batches.delete(chat);
      due.push({ chat, messages: batch.messages });
    }
    return due;
  }

  async pause(key: string, until: number): Promise<void> {
    this.paused.set(key, until);
  }

  async resume(key: string): Promise<void> {
    if (key === ALL) this.paused.clear();
    else this.paused.delete(key);
  }

  async pausedUntil(key: string, now: number): Promise<number | undefined> {
    const until = Math.max(this.paused.get(key) ?? 0, this.paused.get(ALL) ?? 0);
    return until > now ? until : undefined;
  }

  async pauses(now: number): Promise<[string, number][]> {
    return [...this.paused].filter(([, until]) => until > now);
  }

  async close(): Promise<void> {}
}

const PREFIX = 'whatsapp-triage:';
const DUE = `${PREFIX}due`;
const FIRST = `${PREFIX}first`;
const batchKey = (chat: string) => `${PREFIX}batch:${chat}`;
const pauseKey = (key: string) => `${PREFIX}pause:${key}`;

/** The same state in Redis, so buffered messages and pauses survive a restart. */
export class RedisState implements State {
  readonly kind = 'redis';

  constructor(
    private readonly redis: Redis,
    private readonly debounceMs: number,
    private readonly maxWaitMs: number,
  ) {}

  async add(chat: string, message: Pending, now: number): Promise<void> {
    await this.redis.hsetnx(FIRST, chat, String(now));
    const first = Number(await this.redis.hget(FIRST, chat)) || now;
    const due = Math.min(now + this.debounceMs, first + this.maxWaitMs);
    await this.redis.multi().rpush(batchKey(chat), JSON.stringify(message)).zadd(DUE, due, chat).exec();
  }

  async takeDue(now: number): Promise<Batch[]> {
    const chats = await this.redis.zrangebyscore(DUE, '-inf', now);
    const due: Batch[] = [];
    for (const chat of chats) {
      const results = await this.redis.multi().lrange(batchKey(chat), 0, -1).del(batchKey(chat)).zrem(DUE, chat).hdel(FIRST, chat).exec();
      const items = (results?.[0]?.[1] as string[] | undefined) ?? [];
      if (items.length) due.push({ chat, messages: items.map((item) => JSON.parse(item) as Pending) });
    }
    return due;
  }

  async pause(key: string, until: number, now: number): Promise<void> {
    await this.redis.set(pauseKey(key), String(until), 'PX', Math.max(1, until - now));
  }

  async resume(key: string): Promise<void> {
    const keys = key === ALL ? await this.redis.keys(pauseKey('*')) : [pauseKey(key)];
    if (keys.length) await this.redis.del(...keys);
  }

  async pausedUntil(key: string, now: number): Promise<number | undefined> {
    const values = await this.redis.mget(pauseKey(key), pauseKey(ALL));
    const until = Math.max(...values.map((v) => Number(v) || 0));
    return until > now ? until : undefined;
  }

  async pauses(now: number): Promise<[string, number][]> {
    const keys = await this.redis.keys(pauseKey('*'));
    if (!keys.length) return [];
    const values = await this.redis.mget(...keys);
    return keys
      .map((k, i): [string, number] => [k.slice(pauseKey('').length), Number(values[i]) || 0])
      .filter(([, until]) => until > now);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/** Redis when REDIS_URL is set and reachable; memory otherwise, so local setup needs no extra services. */
export async function openState(redisUrl: string | undefined, debounceMs: number, maxWaitMs: number, logger: Logger): Promise<State> {
  if (!redisUrl) return new MemoryState(debounceMs, maxWaitMs);
  const redis = new Redis(redisUrl, { lazyConnect: true, connectTimeout: 5000, maxRetriesPerRequest: 3 });
  redis.on('error', (e) => logger.warn({ err: e }, 'redis error'));
  try {
    await redis.connect();
    await redis.ping();
    logger.info('debounce buffer: redis');
    return new RedisState(redis, debounceMs, maxWaitMs);
  } catch (e) {
    logger.warn({ err: e }, 'redis is not reachable; keeping the debounce buffer in memory');
    redis.disconnect();
    return new MemoryState(debounceMs, maxWaitMs);
  }
}
