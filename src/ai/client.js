'use strict';

/**
 * Minimal client for the VibeHub AI gateway (OpenAI-compatible /v1/chat/completions).
 * Config comes only from env (VK_LLM_API_KEY, VK_LLM_BASE_URL, VK_AVAILABLE_LLM_MODELS, optional
 * LLM_MODEL). With no key, AI is simply disabled. The key is never logged or returned.
 * Uses the built-in fetch, so no extra npm dependency.
 */

class AiError extends Error {
  /** status is the HTTP status our API should answer with (503 / 502 / 504). */
  constructor(status, message) {
    super(message);
    this.name = 'AiError';
    this.status = status;
  }
}

function parseModels(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list.filter((m) => typeof m === 'string' && m.trim()) : [];
  } catch {
    return [];
  }
}

function loadAiConfig(env = process.env) {
  const apiKey = env.VK_LLM_API_KEY || '';
  let baseUrl = String(env.VK_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  if (baseUrl && !baseUrl.endsWith('/v1')) baseUrl += '/v1';
  const models = parseModels(env.VK_AVAILABLE_LLM_MODELS);
  const preferred = env.LLM_MODEL && models.includes(env.LLM_MODEL) ? env.LLM_MODEL : null;
  const model = preferred || models[0] || null;
  // Why AI is off, for the startup log. Names variables only, never values.
  let disabledReason = null;
  if (!apiKey) disabledReason = 'VK_LLM_API_KEY is not set (AI gateway not enabled for this service)';
  else if (!baseUrl) disabledReason = 'VK_LLM_BASE_URL is not set';
  else if (!model) disabledReason = 'VK_AVAILABLE_LLM_MODELS has no usable model (empty list or not a JSON array)';
  return { enabled: !disabledReason, disabledReason, apiKey, baseUrl, models, model };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @returns {{ enabled: boolean, model: string|null, chat: (messages, opts?) => Promise<string> }}
 */
function createAiClient(config, { fetchImpl = globalThis.fetch, timeoutMs = 45000, log = console } = {}) {
  if (!config || !config.enabled) {
    return {
      enabled: false,
      model: null,
      async chat() {
        throw new AiError(503, 'AI assistant is not enabled for this service');
      },
    };
  }

  async function once(messages, maxTokens) {
    let res;
    try {
      res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({ model: config.model, messages, temperature: 0.2, max_tokens: maxTokens }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      log.error(`[ai] request failed (${timedOut ? 'timeout' : 'network'}), model=${config.model}`);
      throw new AiError(timedOut ? 504 : 503, timedOut ? 'AI assistant timed out' : 'AI assistant is unreachable');
    }
    return res;
  }

  return {
    enabled: true,
    model: config.model,
    /** Sends chat messages; returns the assistant's text. */
    async chat(messages, { maxTokens = 1500 } = {}) {
      let res = await once(messages, maxTokens);
      if (res.status === 429) {
        // Back off once, honouring a short Retry-After; longer waits fail fast.
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 1000;
        if (waitMs > 5000) {
          log.error(`[ai] rate limited (429), retry-after ${retryAfter}s, model=${config.model}`);
          throw new AiError(503, 'AI assistant is busy, try again in a minute');
        }
        await sleep(waitMs);
        res = await once(messages, maxTokens);
      }
      if (!res.ok) {
        // Budget exhausted / key blocked / model not allowed: not retryable. Log status + model only.
        log.error(`[ai] gateway answered ${res.status}, model=${config.model}`);
        throw new AiError(503, res.status === 429
          ? 'AI assistant is busy, try again in a minute'
          : 'AI assistant is temporarily unavailable');
      }
      let data;
      try {
        data = await res.json();
      } catch {
        throw new AiError(502, 'AI assistant returned an unreadable response');
      }
      const text = data && data.choices && data.choices[0] && data.choices[0].message
        && data.choices[0].message.content;
      if (typeof text !== 'string' || !text.trim()) {
        throw new AiError(502, 'AI assistant returned an empty response');
      }
      return text;
    },
  };
}

module.exports = { AiError, loadAiConfig, createAiClient, parseModels };
