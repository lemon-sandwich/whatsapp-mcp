import type { Config } from './config.js';
import type { Decision } from './llm.js';
import type { Pending } from './state.js';

type Ticket = NonNullable<Decision['jiraTicket']>;

export interface NewIssue {
  projectKey: string;
  ticket: Ticket;
  /** Jira account ID or email. */
  assignee?: string;
  client: string;
  chat: string;
  messages: Pending[];
}

export interface CreatedIssue {
  key: string;
  url: string;
}

type Fetch = typeof fetch;
type Fields = Record<string, unknown>;

/** Jira Cloud REST API v3. */
export class Jira {
  private readonly accounts = new Map<string, string | undefined>();

  constructor(
    private readonly config: Config['jira'],
    private readonly fetcher: Fetch = fetch,
  ) {}

  async create(issue: NewIssue): Promise<CreatedIssue> {
    const fields: Fields = {
      project: { key: issue.projectKey },
      summary: issue.ticket.summary.replace(/\s+/g, ' ').trim().slice(0, 255),
      issuetype: { name: issue.ticket.issueType },
      priority: { name: issue.ticket.priority },
      description: describe(issue),
    };
    const accountId = issue.assignee && (await this.accountId(issue.assignee));
    if (accountId) fields.assignee = { accountId };

    let res = await this.post(fields);
    // Projects differ: some have no Bug type, hide priority, or refuse the assignee. Drop what Jira names and retry once.
    if (res.status === 400) {
      const errors = ((await res.clone().json().catch(() => ({}))) as { errors?: Record<string, string> }).errors ?? {};
      const retry = { ...fields };
      if (errors.priority) delete retry.priority;
      if (errors.assignee) delete retry.assignee;
      if (errors.issuetype && issue.ticket.issueType !== 'Task') retry.issuetype = { name: 'Task' };
      if (JSON.stringify(retry) !== JSON.stringify(fields)) res = await this.post(retry);
    }
    if (!res.ok) throw new Error(`Jira returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const { key } = (await res.json()) as { key: string };
    return { key, url: `${this.config.baseUrl}/browse/${key}` };
  }

  private post(fields: Fields): Promise<Response> {
    return this.fetcher(`${this.config.baseUrl}/rest/api/3/issue`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ fields }),
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** An email resolves to its account ID once; anything else is taken to be an account ID already. */
  private async accountId(assignee: string): Promise<string | undefined> {
    if (!assignee.includes('@')) return assignee;
    if (this.accounts.has(assignee)) return this.accounts.get(assignee);
    const res = await this.fetcher(`${this.config.baseUrl}/rest/api/3/user/search?query=${encodeURIComponent(assignee)}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(30_000),
    });
    const users = res.ok ? ((await res.json()) as { accountId: string }[]) : [];
    const id = users[0]?.accountId;
    this.accounts.set(assignee, id);
    return id;
  }

  private headers(): Record<string, string> {
    const auth = Buffer.from(`${this.config.email}:${this.config.apiToken}`).toString('base64');
    return { authorization: `Basic ${auth}`, accept: 'application/json', 'content-type': 'application/json' };
  }
}

type Node = Record<string, unknown>;

/** The ticket description in Atlassian Document Format: the model's description, then the original messages. */
export function describe(issue: NewIssue): Node {
  const paragraphs = issue.ticket.description
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map(paragraph);
  const quotes = issue.messages.map((m) => paragraph(`${m.sender}, ${new Date(m.ts * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC:\n${m.text}`));
  return {
    type: 'doc',
    version: 1,
    content: [
      ...paragraphs,
      { type: 'heading', attrs: { level: 3 }, content: [textNode('Original WhatsApp messages')] },
      { type: 'blockquote', content: quotes.length ? quotes : [paragraph('(none)')] },
      paragraph(`Client: ${issue.client}\nChat: ${issue.chat}\nCreated by the WhatsApp triage engine.`),
    ],
  };
}

/** A paragraph whose line breaks become hardBreak nodes; ADF rejects empty text nodes. */
function paragraph(text: string): Node {
  const content: Node[] = [];
  text.split('\n').forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    if (line) content.push(textNode(line));
  });
  return { type: 'paragraph', content };
}

function textNode(text: string): Node {
  return { type: 'text', text };
}
