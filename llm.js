import settings from './settings.js';
import { sleep } from './util.js';

let reasoningUnsupported = false;

/**
 * Запрос к OpenAI-совместимому API. Возвращает текст ответа (message.content).
 */
export async function chat(messages, { effort, maxTokens, temperature } = {}) {
  const cfg = settings.llm;
  if (!cfg.apiKey) throw new Error('Не задан DEPLOY_API_KEY (файл .env)');

  const url = cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const eff = effort ?? cfg.reasoningEffort;

  let lastErr;
  for (let attempt = 0; attempt <= cfg.retries; attempt++) {
    const body = {
      model: cfg.model,
      messages,
      stream: false,
      max_completion_tokens: maxTokens || cfg.maxTokens,
      temperature: temperature ?? cfg.temperature,
    };
    if (eff && !reasoningUnsupported) body.reasoning_effort = eff;

    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // некоторые провайдеры не принимают reasoning_effort — убираем и повторяем
        if (res.status === 400 && /reasoning/i.test(text) && body.reasoning_effort) {
          reasoningUnsupported = true;
          console.log('[llm] провайдер не поддерживает reasoning_effort, отключаю');
          attempt--;
          continue;
        }
        const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.retry = res.status === 429 || res.status >= 500;
        throw err;
      }

      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        const err = new Error('Пустой ответ от модели');
        err.retry = true;
        throw err;
      }
      console.log(`[llm] ответ за ${((Date.now() - t0) / 1000).toFixed(1)} c (reasoning=${body.reasoning_effort ?? 'off'})`);
      return content;
    } catch (e) {
      lastErr = e;
      const retry = e.retry || e.name === 'TimeoutError' || e.name === 'TypeError';
      if (!retry || attempt >= cfg.retries) break;
      await sleep(1000 * (attempt + 1));
    }
  }
  throw lastErr;
}
