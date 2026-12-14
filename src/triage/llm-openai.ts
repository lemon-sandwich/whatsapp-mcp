import { DECISION_JSON_SCHEMA, postJson, type Model } from './llm.js';

interface ChatCompletion {
  choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
}

/** OpenAI Chat Completions with strict JSON-schema output. */
export function openaiModel(apiKey: string, model: string): Model {
  return async ({ system, user }) => {
    const body = (await postJson(
      'https://api.openai.com/v1/chat/completions',
      { authorization: `Bearer ${apiKey}` },
      {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'triage_decision', strict: true, schema: DECISION_JSON_SCHEMA } },
      },
      'OpenAI',
    )) as ChatCompletion;
    const choice = body.choices?.[0];
    if (choice?.message?.refusal) throw new Error(`OpenAI declined to triage this batch: ${choice.message.refusal}`);
    if (choice?.finish_reason === 'length') throw new Error('OpenAI ran out of output tokens before finishing the decision.');
    if (!choice?.message?.content) throw new Error('OpenAI returned no content.');
    return choice.message.content;
  };
}
