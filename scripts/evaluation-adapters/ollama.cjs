const assert = require('node:assert/strict');
const url = new URL('/api/chat', process.env.CONTEXTSYNC_OLLAMA_URL ?? 'http://127.0.0.1:11434');
assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname),
  'The evaluation adapter requires a local Ollama endpoint');

const model = process.env.CONTEXTSYNC_OLLAMA_MODEL ?? 'qwen3:8b';
const guidance = 'Answer the engineering question concisely. When given team context, cite the exact source IDs in square brackets. Say if you lack enough information to answer.';
const options = { temperature: 0, seed: 42, num_ctx: 4096, num_predict: 128 };

module.exports = {
  model: `ollama/${model}`,
  configuration: { guidance, think: false, options },
  async generate(messages) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: guidance }, ...messages], stream: false, think: false, options }),
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
    const result = await response.json();
    return { text: result.message?.content, inputTokens: result.prompt_eval_count, finishReason: result.done_reason };
  },
};
