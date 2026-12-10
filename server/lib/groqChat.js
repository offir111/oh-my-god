/**
 * Groq chat helpers: model fallback + Hebrew user-facing error messages.
 */
import { withKb } from './kbContext.js';

// Groq כיבו את מודלי Llama ב-16.8.2026 — מחליפים אוטומטית גם אם משתנה סביבה ישן עדיין מוגדר ב-Railway
const RETIRED_MODELS = {
  'llama-3.3-70b-versatile': 'openai/gpt-oss-120b',
  'llama-3.1-8b-instant': 'openai/gpt-oss-20b',
  'llama3-70b-8192': 'openai/gpt-oss-120b',
  'llama3-8b-8192': 'openai/gpt-oss-20b',
  'qwen/qwen3-32b': 'openai/gpt-oss-120b',
  'qwen/qwen3.6-27b': 'openai/gpt-oss-120b',
  'meta-llama/llama-4-scout-17b-16e-instruct': 'openai/gpt-oss-120b',
  'groq/compound': 'openai/gpt-oss-120b',
  'groq/compound-mini': 'openai/gpt-oss-20b',
};

export function resolveModel(id) {
  const m = String(id || '').trim();
  return RETIRED_MODELS[m] || m;
}

function primaryModel() {
  return resolveModel(process.env.GROQ_MODEL || 'openai/gpt-oss-120b');
}

function fallbackModel() {
  return resolveModel(process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-20b');
}

/**
 * מודלי gpt-oss "חושבים" לפני התשובה, וטוקני החשיבה נספרים במכסת max_tokens.
 * חשיבה קצרה + תוספת מכסה כדי שהתשובה עצמה לא תיחתך / תצא ריקה.
 */
export function adaptParamsForModel(params, model) {
  if (!/gpt-oss/.test(model)) return params;
  const out = { ...params, reasoning_effort: 'low', include_reasoning: false };
  // תוספת קטנה בלבד לחשיבה: תוספת גדולה גורמת למודל לכתוב תשובות ארוכות מדי (התגלה בדיון מול AI)
  const extra = 320;
  if (typeof params.max_tokens === 'number') out.max_tokens = params.max_tokens + extra;
  if (typeof params.max_completion_tokens === 'number') out.max_completion_tokens = params.max_completion_tokens + extra;
  return out;
}

function modelCandidates() {
  const a = primaryModel();
  const b = fallbackModel();
  return a === b ? [a] : [a, b];
}

/** If the first model fails (wrong id, overload, etc.), try the lighter backup model once. */
export function shouldTryFallback(err) {
  const s = err?.status ?? err?.response?.status;
  if (s === 401 || s === 403) return false;
  if (s === 429) return true;
  if (s === 404) return true;
  if (s === 400 || s === 422) {
    const m = `${err?.message || ''} ${err?.error?.message || ''}`.toLowerCase();
    if (/model|invalid|unsupported|deactivat/.test(m)) return true;
  }
  if (s >= 500) return true;
  const name = err?.name || '';
  if (/timeout|connection|network|fetch/i.test(name + (err?.message || ''))) return true;
  return false;
}

/**
 * @param {import('groq-sdk').default} groq
 * @param {Omit<import('groq-sdk').Groq.Chat.ChatCompletionCreateParams, 'model'>} params
 */
export async function chatCompletionWithFallback(groq, rawParams, logTag = 'groq') {
  /* מאגר «מקורות» קודם לכל — מצורף להודעות לפני השליחה ל־AI */
  const params = withKb(rawParams);
  const models = modelCandidates();
  let lastErr;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const res = await groq.chat.completions.create({ ...adaptParamsForModel(params, model), model });
      if (i > 0) console.warn(`[${logTag}] used fallback model=${model}`);
      return res;
    } catch (e) {
      lastErr = e;
      console.error(`[${logTag}] model=${model} failed:`, e?.status, e?.message, e?.error);
      if (i < models.length - 1 && shouldTryFallback(e)) continue;
      throw e;
    }
  }
  throw lastErr;
}

/**
 * @param {import('groq-sdk').default} groq
 * @param {Omit<import('groq-sdk').Groq.Chat.ChatCompletionCreateParamsStreaming, 'model'>} params
 */
export async function streamCompletionWithFallback(groq, rawParams, logTag = 'groq') {
  const params = withKb(rawParams);
  const models = modelCandidates();
  let lastErr;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const stream = await groq.chat.completions.create({ ...adaptParamsForModel(params, model), model, stream: true });
      if (i > 0) console.warn(`[${logTag}] stream fallback model=${model}`);
      return stream;
    } catch (e) {
      lastErr = e;
      console.error(`[${logTag}] stream model=${model} failed:`, e?.status, e?.message, e?.error);
      if (i < models.length - 1 && shouldTryFallback(e)) continue;
      throw e;
    }
  }
  throw lastErr;
}

/** Readable Hebrew line for API routes; optional `code` for client hints. */
export function groqErrorForClient(err) {
  const status = err?.status ?? err?.response?.status;
  const apiMsg = String(err?.error?.message || err?.message || '').slice(0, 200);

  if (status === 401 || status === 403) {
    return {
      error: 'בעיית הרשאה עם מפתח Groq — צור מפתח חדש ב-console.groq.com והדבק ב-server/.env תחת GROQ_API_KEY.',
      code: 'GROQ_AUTH_FAILED',
    };
  }
  if (status === 429) {
    return {
      error: 'Groq מגביל בקשות לרגע — נסה שוב בעוד דקה.',
      code: 'GROQ_RATE_LIMIT',
    };
  }
  if (status >= 500 || /timeout|ETIMEDOUT|ECONNRESET|network/i.test(apiMsg + (err?.cause?.message || ''))) {
    return {
      error: 'שרת Groq לא ענה בזמן — נסה שוב בעוד רגע.',
      code: 'GROQ_UNAVAILABLE',
    };
  }
  return {
    error: 'לא ניתן לקבל תשובה כרגע. נסה שוב בעוד רגע.',
    code: 'GROQ_ERROR',
    detail: apiMsg || undefined,
  };
}
