import Anthropic from '@anthropic-ai/sdk';
import { DECISION_JSON_SCHEMA, type Model } from './llm.js';

// Models that take server-side refusal fallbacks; on a policy decline the API re-runs the request on a fallback model.
const FALLBACK_MODELS = /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/;

/** Claude with JSON-schema output. Effort is low: triage is classification, not deep reasoning. */
export function anthropicModel(apiKey: string, model: string): Model {
  const client = new Anthropic({ apiKey });
  return async ({ system, user }) => {
    const fallback = FALLBACK_MODELS.test(model);
    const response = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: DECISION_JSON_SCHEMA } },
    });
    if (response.stop_reason === 'refusal') {
      throw new Error(`Claude declined to triage this batch (${response.stop_details?.category ?? 'no category'}).`);
    }
    if (response.stop_reason === 'max_tokens') throw new Error('Claude ran out of output tokens before finishing the decision.');
    return response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
  };
}
