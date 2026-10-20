import { afterEach, describe, expect, it, vi } from 'vitest';
import { openAiUsageEvent, reportAiUsage } from './ai-usage.js';

describe('openAiUsageEvent', () => {
  it('キャッシュ分を入力から分けて記録する', () => {
    const event = openAiUsageEvent({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      feature: '返信下書き',
      ok: true,
      usage: { prompt_tokens: 1200, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 200 } },
      latencyMs: 812.4,
    });
    expect(event).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      feature: '返信下書き',
      status: 'ok',
      latencyMs: 812,
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 80,
    });
  });

  it('OpenAI以外の互換APIは other として記録する', () => {
    const event = openAiUsageEvent({ baseUrl: 'https://example.com/v1', model: 'm', feature: 'f', ok: false, latencyMs: 1 });
    expect(event).toMatchObject({ provider: 'other', status: 'error', inputTokens: 0, outputTokens: 0 });
  });
});

describe('reportAiUsage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('送信先かトークンが未設定なら送らない', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const waitUntil = vi.fn();
    reportAiUsage({}, { waitUntil }, { model: 'm' });
    reportAiUsage({ AI_USAGE_TOKEN: 'tok' }, { waitUntil }, { model: 'm' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('送信先とトークンがあれば Bearer 付きで送り、失敗しても例外にしない', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network'));
    vi.stubGlobal('fetch', fetchMock);
    const promises: Promise<unknown>[] = [];
    reportAiUsage({ AI_USAGE_URL: 'https://usage.example/ingest', AI_USAGE_TOKEN: 'tok' }, { waitUntil: (p) => promises.push(p) }, { model: 'm' });
    await expect(Promise.all(promises)).resolves.toBeDefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://usage.example/ingest');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'm' });
  });
});
