import nodemailer from 'nodemailer';
import type { Config, EmailConfig } from './config.js';
import type { CreatedIssue } from './jira.js';

export interface Alert {
  /** e.g. "Urgent: Acme Corp" */
  title: string;
  client: string;
  chat: string;
  reason: string;
  snippet: string;
  ticket?: CreatedIssue;
}

/** Somewhere an alert goes. */
export interface Notifier {
  readonly name: string;
  send(alert: Alert): Promise<void>;
}

type Fetch = typeof fetch;

export function createNotifiers(config: Pick<Config, 'slack' | 'email'>, fetcher: Fetch = fetch): Notifier[] {
  const notifiers: Notifier[] = [];
  if (config.slack) notifiers.push(slackNotifier(config.slack.webhookUrl, config.slack.mention, fetcher));
  if (config.email) notifiers.push(config.email.resendApiKey ? resendNotifier(config.email, fetcher) : smtpNotifier(config.email));
  return notifiers;
}

/** A Slack incoming webhook. `mention` (e.g. <@U012AB3CD> or <!channel>) pings someone in that channel. */
export function slackNotifier(webhookUrl: string, mention: string | undefined, fetcher: Fetch = fetch): Notifier {
  return {
    name: 'slack',
    async send(alert) {
      const ticket = alert.ticket ? `<${alert.ticket.url}|${alert.ticket.key}>` : 'not created';
      const body = {
        text: `${mention ? `${mention} ` : ''}${escapeSlack(alert.title)}: ${escapeSlack(alert.reason)}`,
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: alert.title.slice(0, 150) } },
          ...(mention ? [{ type: 'section', text: { type: 'mrkdwn', text: mention } }] : []),
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: `*Client*\n${escapeSlack(alert.client)}` },
              { type: 'mrkdwn', text: `*Jira*\n${ticket}` },
              { type: 'mrkdwn', text: `*Why*\n${escapeSlack(alert.reason)}` },
              { type: 'mrkdwn', text: `*Chat*\n${escapeSlack(alert.chat)}` },
            ],
          },
          { type: 'section', text: { type: 'mrkdwn', text: quote(escapeSlack(alert.snippet.slice(0, 2500))) } },
        ],
      };
      const res = await fetcher(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Slack returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
  };
}

export function resendNotifier(email: EmailConfig, fetcher: Fetch = fetch): Notifier {
  return {
    name: 'email (Resend)',
    async send(alert) {
      const res = await fetcher('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${email.resendApiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: email.from, to: email.to, subject: alert.title, text: emailText(alert) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
  };
}

export function smtpNotifier(email: EmailConfig): Notifier {
  const smtp = email.smtp!;
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
  });
  return {
    name: 'email (SMTP)',
    async send(alert) {
      await transport.sendMail({ from: email.from, to: email.to, subject: alert.title, text: emailText(alert) });
    },
  };
}

export function emailText(alert: Alert): string {
  return [
    `Client: ${alert.client}`,
    `Chat: ${alert.chat}`,
    `Why: ${alert.reason}`,
    `Jira: ${alert.ticket ? `${alert.ticket.key} ${alert.ticket.url}` : 'not created'}`,
    '',
    'Messages:',
    alert.snippet,
  ].join('\n');
}

/** Slack treats &, < and > as markup. */
function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}
