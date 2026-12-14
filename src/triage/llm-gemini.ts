import { DECISION_JSON_SCHEMA, postJson, type Model } from './llm.js';

interface GenerateContentResponse {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[];
  promptFeedback?: { blockReason?: string };
}

/** Gemini generateContent with JSON-schema output. */
export function geminiModel(apiKey: string, model: string): Model {
  return async ({ system, user }) => {
    const body = (await postJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': apiKey },
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: DECISION_JSON_SCHEMA },
      },
      'Gemini',
    )) as GenerateContentResponse;
    if (body.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt (${body.promptFeedback.blockReason}).`);
    const candidate = body.candidates?.[0];
    const text = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) throw new Error(`Gemini returned no content (${candidate?.finishReason ?? 'no candidate'}).`);
    return text;
  };
}
