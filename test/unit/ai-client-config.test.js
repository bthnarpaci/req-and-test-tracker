'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadAiConfig, createAiClient, AiError } = require('../../src/ai/client');
const { loadConfig } = require('../../src/config');

const silent = { info() {}, warn() {}, error() {} };
const KEY = 'vk-secret-key-123';
const env = (extra = {}) => ({
  VK_LLM_API_KEY: KEY,
  VK_LLM_BASE_URL: 'https://gateway.example/',
  VK_AVAILABLE_LLM_MODELS: '["model-a","model-b"]',
  ...extra,
});

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return {
      status: next.status ?? 200,
      ok: (next.status ?? 200) < 400,
      headers: { get: (h) => (next.headers || {})[h.toLowerCase()] ?? null },
      json: async () => next.json,
    };
  };
  return { impl, calls };
}
const reply = (content) => ({ json: { choices: [{ message: { content } }] } });

test.describe('loadAiConfig', () => {
  test.it('is disabled without a key, base URL or model', () => {
    assert.equal(loadAiConfig({}).enabled, false);
    assert.equal(loadAiConfig(env({ VK_LLM_API_KEY: '' })).enabled, false);
    assert.equal(loadAiConfig(env({ VK_AVAILABLE_LLM_MODELS: '[]' })).enabled, false);
    assert.equal(loadAiConfig(env({ VK_AVAILABLE_LLM_MODELS: 'not json' })).enabled, false);
  });

  test.it('says why AI is off without revealing any value', () => {
    assert.match(loadAiConfig({}).disabledReason, /VK_LLM_API_KEY is not set/);
    assert.match(loadAiConfig(env({ VK_LLM_BASE_URL: '' })).disabledReason, /VK_LLM_BASE_URL is not set/);
    // The live case seen on VibeHub: key and URL present, model list empty.
    const empty = loadAiConfig(env({ VK_AVAILABLE_LLM_MODELS: '[]' }));
    assert.match(empty.disabledReason, /VK_AVAILABLE_LLM_MODELS has no usable model/);
    assert.ok(!empty.disabledReason.includes(empty.apiKey));
    assert.equal(loadAiConfig(env()).disabledReason, null);
  });

  test.it('normalises the base URL to end with /v1 exactly once', () => {
    assert.equal(loadAiConfig(env()).baseUrl, 'https://gateway.example/v1');
    assert.equal(loadAiConfig(env({ VK_LLM_BASE_URL: 'https://g.example/v1/' })).baseUrl, 'https://g.example/v1');
  });

  test.it('uses LLM_MODEL only when the gateway allows it, else the first model', () => {
    assert.equal(loadAiConfig(env()).model, 'model-a');
    assert.equal(loadAiConfig(env({ LLM_MODEL: 'model-b' })).model, 'model-b');
    assert.equal(loadAiConfig(env({ LLM_MODEL: 'gpt-unlisted' })).model, 'model-a');
  });
});

test.describe('createAiClient', () => {
  test.it('when disabled, chat() fails with 503 and makes no request', async () => {
    const client = createAiClient(loadAiConfig({}), { log: silent });
    assert.equal(client.enabled, false);
    await assert.rejects(client.chat([]), (err) => err instanceof AiError && err.status === 503);
  });

  test.it('posts an OpenAI-compatible request with the key only in the auth header', async () => {
    const { impl, calls } = fakeFetch([reply('hello')]);
    const client = createAiClient(loadAiConfig(env()), { fetchImpl: impl, log: silent });
    assert.equal(await client.chat([{ role: 'user', content: 'hi' }]), 'hello');
    assert.equal(calls[0].url, 'https://gateway.example/v1/chat/completions');
    assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(calls[0].body.model, 'model-a');
    assert.ok(!JSON.stringify(calls[0].body).includes(KEY));
  });

  test.it('retries once after a short 429, then succeeds', async () => {
    const { impl, calls } = fakeFetch([{ status: 429, headers: { 'retry-after': '0' } }, reply('ok')]);
    const client = createAiClient(loadAiConfig(env()), { fetchImpl: impl, log: silent });
    assert.equal(await client.chat([]), 'ok');
    assert.equal(calls.length, 2);
  });

  test.it('fails fast on a long Retry-After and on other 4xx (budget / blocked)', async () => {
    for (const first of [{ status: 429, headers: { 'retry-after': '60' } }, { status: 402 }, { status: 403 }]) {
      const { impl, calls } = fakeFetch([first, reply('never')]);
      const client = createAiClient(loadAiConfig(env()), { fetchImpl: impl, log: silent });
      await assert.rejects(client.chat([]), (err) => err instanceof AiError && err.status === 503);
      assert.equal(calls.length, 1, `status ${first.status} must not be retried`);
    }
  });

  test.it('maps timeouts, network errors and empty answers to friendly errors', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    const cases = [
      [[timeout], 504],
      [[new TypeError('fetch failed')], 503],
      [[{ json: { choices: [] } }], 502],
      [[{ json: { choices: [{ message: { content: '  ' } }] } }], 502],
    ];
    for (const [responses, status] of cases) {
      const { impl } = fakeFetch(responses);
      const client = createAiClient(loadAiConfig(env()), { fetchImpl: impl, log: silent });
      await assert.rejects(client.chat([]), (err) => err.status === status);
    }
  });

  test.it('never puts the key into errors or logs', async () => {
    const logged = [];
    const log = { info() {}, warn() {}, error: (m) => logged.push(m) };
    const { impl } = fakeFetch([{ status: 401 }]);
    const client = createAiClient(loadAiConfig(env()), { fetchImpl: impl, log });
    await assert.rejects(client.chat([]), (err) => !err.message.includes(KEY));
    assert.ok(logged.length > 0 && logged.every((m) => !m.includes(KEY)));
  });
});

test.describe('loadConfig shutdown timeout', () => {
  test.it('defaults to 20 s (course requirement) and accepts an override', () => {
    assert.equal(loadConfig({}).shutdownTimeoutMs, 20000);
    assert.equal(loadConfig({ SHUTDOWN_TIMEOUT_MS: '15000' }).shutdownTimeoutMs, 15000);
    assert.equal(loadConfig({ SHUTDOWN_TIMEOUT_MS: 'abc' }).shutdownTimeoutMs, 20000);
  });
});
