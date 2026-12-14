import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from './config.js';

export interface Recording {
  path: string;
  mimetype: string;
}

/** Turns voice notes and videos into text: one transcript, or the error that stopped it, per recording. */
export interface Transcriber {
  readonly name: string;
  transcribe(recordings: Recording[]): Promise<(string | Error)[]>;
}

export function createTranscriber(config: Config['transcribe']): Transcriber | undefined {
  if (!config) return undefined;
  return config.provider === 'openai'
    ? openaiTranscriber(config.apiKey, config.model, config.language)
    : localTranscriber(config.script, config.language, config.model);
}

const OPENAI_LIMIT = 25 * 1024 * 1024;

/** OpenAI's transcription endpoint. It takes OGG voice notes and MP4 videos up to 25 MB. */
export function openaiTranscriber(apiKey: string, model: string, language?: string, fetcher: typeof fetch = fetch): Transcriber {
  const one = async ({ path, mimetype }: Recording): Promise<string> => {
    if (statSync(path).size > OPENAI_LIMIT) throw new Error('larger than the 25 MB OpenAI transcribes');
    const form = new FormData();
    form.append('file', new Blob([readFileSync(path)], { type: mimetype.split(';')[0] }), basename(path));
    form.append('model', model);
    if (language) form.append('language', language);
    const res = await fetcher('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`OpenAI returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return ((await res.json()) as { text?: string }).text?.trim() ?? '';
  };
  return {
    name: `openai (${model})`,
    transcribe: (recordings) => Promise.all(recordings.map((r) => one(r).catch((e: Error) => e))),
  };
}

const run = promisify(execFile);

/** The bundled faster-whisper script, run through uv on this machine. One run per batch, so the model loads once. */
export function localTranscriber(script: string, language?: string, model?: string): Transcriber {
  return {
    name: 'local (faster-whisper)',
    async transcribe(recordings) {
      const args = ['run', script, ...(language ? ['--language', language] : []), ...(model ? ['--model', model] : [])];
      try {
        // The first run downloads the model (about 1.6 GB), hence the long timeout.
        const { stdout } = await run('uv', [...args, ...recordings.map((r) => r.path)], { timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 });
        return parseScriptOutput(stdout, recordings.map((r) => basename(r.path)));
      } catch (e) {
        return recordings.map(() => e as Error);
      }
    },
  };
}

/** Splits the script's "== name (lang, 12s)" sections back into one transcript per file. */
export function parseScriptOutput(stdout: string, names: string[]): (string | Error)[] {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of stdout.split('\n')) {
    const header = line.match(/^== (.+) \([^)]*\)$/);
    if (header) sections.set(header[1]!, (current = []));
    else current?.push(line);
  }
  return names.map((name) => sections.get(name)?.join('\n').trim() ?? new Error('the script printed no transcript for this file'));
}
