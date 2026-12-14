import type { Config } from './config.js';
import { anthropicModel } from './llm-anthropic.js';
import { geminiModel } from './llm-gemini.js';
import { parseDecision, type Llm, type Model } from './llm.js';
import { openaiModel } from './llm-openai.js';

/** The configured provider, behind one interface. */
export function createLlm({ provider, apiKey, model }: Config['llm']): Llm {
  const complete: Model =
    provider === 'anthropic' ? anthropicModel(apiKey, model) : provider === 'openai' ? openaiModel(apiKey, model) : geminiModel(apiKey, model);
  return { decide: async (prompt) => parseDecision(await complete(prompt)) };
}
