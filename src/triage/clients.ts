import { z } from 'zod';

/** A client the engine triages for, from clients.json. */
export interface Client {
  name: string;
  jiraProjectKey: string;
  /** Jira account ID or email of the person new tickets go to. */
  defaultAssignee?: string;
  /** Staging URLs, scope notes and anything else the model should know about this client's project. */
  projectContext?: string;
  /** Whether the engine may reply on WhatsApp; tickets and alerts happen either way. */
  autoReply: boolean;
}

const clientFields = {
  name: z.string().trim().min(1),
  jiraProjectKey: z.string().regex(/^[A-Z][A-Z0-9_]+$/, 'must be a Jira project key such as ACME'),
  defaultAssignee: z.string().trim().min(1).optional(),
  projectContext: z.string().optional(),
};

const fileSchema = z.object({
  clients: z.array(
    z.object({
      ...clientFields,
      chats: z.array(z.string().trim().min(1)).min(1, 'list at least one phone number or group ID'),
      autoReply: z.boolean().default(true),
    }),
  ),
  fallback: z.object({ ...clientFields, autoReply: z.boolean().default(false) }).optional(),
});

/** Finds the client a chat belongs to. */
export class Directory {
  constructor(
    private readonly byChat: ReadonlyMap<string, Client>,
    readonly fallback?: Client,
  ) {}

  /** The mapped client, else the fallback for one-to-one chats; groups are never caught by the fallback. */
  find(chatJid: string): Client | undefined {
    return this.byChat.get(chatJid) ?? (this.fallback && isDirectChat(chatJid) ? this.fallback : undefined);
  }

  /** Clients by name, case-insensitive, for the /pause command. */
  named(name: string): Client | undefined {
    const wanted = name.trim().toLowerCase();
    return this.clients().find((c) => c.name.toLowerCase() === wanted);
  }

  clients(): Client[] {
    return [...new Set(this.byChat.values())];
  }
}

/** Parses clients.json; throws one error that lists every problem. */
export function parseClients(json: unknown): Directory {
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('\n'));
  }
  const byChat = new Map<string, Client>();
  const problems: string[] = [];
  for (const { chats, ...client } of parsed.data.clients) {
    for (const entry of chats) {
      const jid = chatJid(entry);
      if (!jid) problems.push(`${client.name}: "${entry}" is not a phone number with country code or a WhatsApp group ID`);
      else if (byChat.has(jid)) problems.push(`${client.name}: "${entry}" is already listed for ${byChat.get(jid)!.name}`);
      else byChat.set(jid, client);
    }
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return new Directory(byChat, parsed.data.fallback);
}

/** "+1 415 555 0100" → "14155550100@s.whatsapp.net"; group and user JIDs pass through. */
export function chatJid(entry: string): string | undefined {
  const value = entry.trim().toLowerCase();
  if (value.includes('@')) return /^[\w.-]+@(g\.us|s\.whatsapp\.net|lid)$/.test(value) ? value : undefined;
  const digits = value.replace(/[\s()+-]/g, '');
  return /^\d{8,15}$/.test(digits) ? `${digits}@s.whatsapp.net` : undefined;
}

function isDirectChat(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}
