// AI利用記録を外部の利用状況ダッシュボードへ送る。AI_USAGE_URL と AI_USAGE_TOKEN が揃っていなければ何もしない。
// 送信は waitUntil で応答の後に行い、失敗しても本体の処理には影響させない。プロンプトや返信本文は送らない。

export interface AiUsageEnv {
  AI_USAGE_TOKEN?: string;
  AI_USAGE_URL?: string;
}

export interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export function openAiUsageEvent(input: {
  baseUrl: string;
  model: string;
  feature: string;
  ok: boolean;
  usage?: OpenAiUsage;
  latencyMs: number;
}): Record<string, unknown> {
  const prompt = input.usage?.prompt_tokens ?? 0;
  const cached = input.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    provider: /(^|\.)openai\.com/.test(new URL(input.baseUrl).hostname) ? 'openai' : 'other',
    model: input.model,
    feature: input.feature,
    status: input.ok ? 'ok' : 'error',
    latencyMs: Math.round(input.latencyMs),
    inputTokens: Math.max(0, prompt - cached),
    cachedInputTokens: cached,
    outputTokens: input.usage?.completion_tokens ?? 0,
  };
}

export function reportAiUsage(
  env: AiUsageEnv,
  ctx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  event: Record<string, unknown>,
): void {
  if (!env.AI_USAGE_URL || !env.AI_USAGE_TOKEN || !ctx) return;
  ctx.waitUntil(
    fetch(env.AI_USAGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.AI_USAGE_TOKEN}` },
      body: JSON.stringify({ ...event, occurredAt: new Date().toISOString() }),
    }).then(
      () => undefined,
      () => undefined,
    ),
  );
}
