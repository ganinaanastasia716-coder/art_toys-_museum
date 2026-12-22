import crypto from 'node:crypto';
import fs from 'node:fs';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';
import { getGeminiApiKey } from './envLoader.js';
import { decodeHeifIfNeeded } from './imageHelper.js';

// Active non-paid-only Gemini models from Gemini API guidelines.
// Primary fast pool rotates load across models with independent quota buckets;
// backup pool steps in automatically whenever primary models hit 429 or 503.
const PRIMARY_POOL = [
  'gemini-3.5-flash-lite',
  'gemini-helium'
];

const BACKUP_POOL = [
  'gemini-4-hydrogen'
];

const ALL_DEFAULT_MODELS = [...PRIMARY_POOL, ...BACKUP_POOL];

const PROHIBITED_OR_INVALID_MODEL_RE =
  /^(gemini-1\.|gemini-2\.0|gemini-pro$|gemini-2\.5-flash$|gemini-2\.5-flash-lite$|gemini-3\.8-flash$|gemini-3\.1-flash-lite$|lyria-realtime-exp$)/i;

// Separate cooldowns so a Google Search 429 or single-model limit NEVER stops toy intake.
const SEARCH_GROUNDING_COOLDOWN_MS = 30 * 60 * 1000;
const MODEL_DAILY_COOLDOWN_MS = 25 * 60 * 1000;
const MAX_AUTO_WAIT_ON_BRIEF_RPM_MS = 7500;

let lastApiKeyFingerprint = null;
let searchGroundingCooldownUntil = 0;

/** @type {Map<string, {
 *   cooldownUntil: number,
 *   dailyExhaustedUntil: number,
 *   consecutiveErrors: number,
 *   consecutive429s: number,
 *   successCount: number,
 *   lastUsedAt: number,
 *   lastSuccessAt: number,
 *   lastError: string
 * }>} */
const modelStates = new Map();

// Short-lived in-memory cache and in-flight deduplication to avoid duplicate API calls
// when researching the same photo twice (e.g. scan -> modal, or accidental double-click).
const RESULT_CACHE_TTL_MS = 30 * 60 * 1000;
const RESULT_CACHE_MAX_ENTRIES = 100;
const resultCache = new Map();
const inFlightRequests = new Map();

const TOY_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    visual_observations: {
      type: 'array',
      items: { type: 'string' },
      description: '3-5 concise Russian observations of silhouette, colors, print, pose, and accessories.'
    },
    markings_and_logos: { type: 'string' },
    name: { type: 'string' },
    brand: { type: 'string' },
    author: { type: 'string' },
    series: { type: 'string' },
    release_year: {
      type: 'integer',
      description: 'Exact 4-digit official release year (e.g. 2022), or 0 if genuinely unknown.'
    },
    market_price: {
      type: 'number',
      description: 'Realistic secondary market resale price in USD for the exact scale/size, or 0 if unknown.'
    },
    currency: { type: 'string' },
    year_source_note: { type: 'string' },
    price_source_note: { type: 'string' },
    height: { type: 'string' },
    material: { type: 'string' },
    production_country: { type: 'string' },
    rarity: { type: 'string' },
    toy_type: { type: 'string' },
    english_search_query: { type: 'string' },
    description: { type: 'string' },
    confidence: { type: 'number' },
    confidence_explanation: { type: 'string' }
  },
  required: ['name', 'brand', 'english_search_query', 'description']
};

function getModelState(model) {
  let state = modelStates.get(model);
  if (!state) {
    state = {
      cooldownUntil: 0,
      dailyExhaustedUntil: 0,
      consecutiveErrors: 0,
      consecutive429s: 0,
      successCount: 0,
      lastUsedAt: 0,
      lastSuccessAt: 0,
      lastError: ''
    };
    modelStates.set(model, state);
  }
  return state;
}

function syncCooldownsWithApiKey(apiKey) {
  const fingerprint = crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16);
  if (lastApiKeyFingerprint && lastApiKeyFingerprint !== fingerprint) {
    searchGroundingCooldownUntil = 0;
    modelStates.clear();
    console.log('[toyRecognizer] API key changed; cleared previous quota cooldowns.');
  }
  lastApiKeyFingerprint = fingerprint;
}

function parseConfiguredModels() {
  const list = [];
  const rawList = (process.env.GEMINI_MODELS || '').trim();
  if (rawList) {
    for (const part of rawList.split(',')) {
      const m = part.trim();
      if (m && !PROHIBITED_OR_INVALID_MODEL_RE.test(m) && /^[a-z0-9._-]+$/i.test(m)) {
        list.push(m);
      }
    }
  }
  const single = (process.env.GEMINI_MODEL || '').trim();
  if (single && !PROHIBITED_OR_INVALID_MODEL_RE.test(single) && /^[a-z0-9._-]+$/i.test(single)) {
    list.unshift(single);
  }
  return [...new Set([...list, ...ALL_DEFAULT_MODELS])];
}

export function getDefaultGeminiModel() {
  const all = parseConfiguredModels();
  return all[0] || PRIMARY_POOL[0];
}

function isModelAvailable(model, now = Date.now()) {
  const st = getModelState(model);
  return st.dailyExhaustedUntil <= now && st.cooldownUntil <= now;
}

/**
 * Selects active models ordered by:
 * 1) Healthy & not in cooldown (least-recently-used among fast primary models to balance quotas!)
 * 2) Backup models (e.g. gemini-4-hydrogen) when primary pool is cooling down or exhausted
 * On explicit fresh retries, prefers switching to a healthier alternative model for a second opinion.
 */
function selectOrderedModels(isFreshRetry = false, excludeModels = new Set()) {
  const now = Date.now();
  const configured = parseConfiguredModels().filter(m => !excludeModels.has(m));
  const primarySet = new Set(PRIMARY_POOL);

  const healthyPrimary = configured
    .filter(m => (primarySet.has(m) || !BACKUP_POOL.includes(m)) && isModelAvailable(m, now))
    .sort((a, b) => {
      const sa = getModelState(a);
      const sb = getModelState(b);
      if (isFreshRetry) {
        // On manual retry, prefer the model NOT used most recently if both are healthy
        return sa.lastUsedAt - sb.lastUsedAt;
      }
      // Spread quota evenly across healthy primary models (least-recently-used first)
      if (sa.consecutiveErrors !== sb.consecutiveErrors) {
        return sa.consecutiveErrors - sb.consecutiveErrors;
      }
      return sa.lastUsedAt - sb.lastUsedAt;
    });

  const healthyBackup = configured
    .filter(m => BACKUP_POOL.includes(m) && isModelAvailable(m, now))
    .sort((a, b) => getModelState(a).lastUsedAt - getModelState(b).lastUsedAt);

  return [...healthyPrimary, ...healthyBackup];
}

function getSoonestRecoverableModel(excludeModels = new Set()) {
  const now = Date.now();
  const configured = parseConfiguredModels().filter(m => !excludeModels.has(m));
  let best = null;
  for (const model of configured) {
    const st = getModelState(model);
    if (st.dailyExhaustedUntil > now) continue; // Daily exhausted models need much longer wait
    const waitMs = Math.max(0, st.cooldownUntil - now);
    if (!best || waitMs < best.waitMs) {
      best = { model, waitMs };
    }
  }
  return best;
}

function recordModelSuccess(model) {
  const now = Date.now();
  const st = getModelState(model);
  st.cooldownUntil = 0;
  st.dailyExhaustedUntil = 0;
  st.consecutiveErrors = 0;
  st.consecutive429s = 0;
  st.successCount += 1;
  st.lastUsedAt = now;
  st.lastSuccessAt = now;
  st.lastError = '';
}

function recordModelFailure(model, err) {
  const now = Date.now();
  const st = getModelState(model);
  st.lastUsedAt = now;
  st.consecutiveErrors += 1;
  st.lastError = String(err?.message || err || 'error').slice(0, 140);

  if (isDailyQuotaError(err)) {
    st.consecutive429s += 1;
    st.dailyExhaustedUntil = now + MODEL_DAILY_COOLDOWN_MS;
    st.cooldownUntil = st.dailyExhaustedUntil;
    console.warn(`[toyRecognizer] ${model}: daily quota exhausted; switching to other models for ${Math.round(MODEL_DAILY_COOLDOWN_MS / 60000)}m.`);
    return;
  }

  if (isRateLimitError(err)) {
    st.consecutive429s += 1;
    const baseDelay = parseRetryDelayMs(err);
    // Escalate cooldown if a model keeps returning 429s (bare 429 messages often lack PerDay label)
    let cooldownMs = baseDelay;
    if (st.consecutive429s === 2) cooldownMs = Math.max(baseDelay, 2 * 60 * 1000);
    if (st.consecutive429s >= 3) {
      cooldownMs = MODEL_DAILY_COOLDOWN_MS;
      st.dailyExhaustedUntil = now + MODEL_DAILY_COOLDOWN_MS;
    }
    st.cooldownUntil = now + cooldownMs;
    console.warn(`[toyRecognizer] ${model}: rate limit (#${st.consecutive429s}); cooled down for ${Math.round(cooldownMs / 1000)}s, failing over.`);
    return;
  }

  if (isOverloadError(err) || getErrorStatus(err) === 504) {
    const backoffTable = [25000, 90000, 4 * 60 * 1000];
    const cooldownMs = backoffTable[Math.min(st.consecutiveErrors - 1, backoffTable.length - 1)];
    st.cooldownUntil = now + cooldownMs;
    console.warn(`[toyRecognizer] ${model}: temporary 503/timeout (#${st.consecutiveErrors}); cooled down for ${Math.round(cooldownMs / 1000)}s, failing over.`);
    return;
  }

  st.cooldownUntil = now + 20000;
}

function getThinkingLevel(model, isFreshRetry = false) {
  if (model === 'gemini-3.5-flash-lite') {
    return isFreshRetry ? 'low' : 'minimal';
  }
  if (model === 'gemini-helium') {
    return 'minimal';
  }
  // gemini-4-hydrogen and gemini-4-* do not accept "minimal"; "low" works on all supported models.
  return 'low';
}

function getModelTimeoutMs(model) {
  if (model === 'gemini-3.5-flash-lite') return 15000;
  if (model === 'gemini-helium') return 22000;
  if (model === 'gemini-4-hydrogen') return 16000;
  return 20000;
}

function createGeminiClient(apiKey) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      },
      // Disable hidden SDK retries so 429/503s fail over immediately to another model.
      retryOptions: { attempts: 1 }
    }
  });
}

function getErrorStatus(err) {
  if (!err) return 0;
  if (typeof err.status === 'number') return err.status;
  if (typeof err.statusCode === 'number') return err.statusCode;
  if (typeof err.code === 'number') return err.code;
  const msg = String(err.message || err);
  const m = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return m ? parseInt(m[1], 10) : 0;
}

function isAuthError(err) {
  if (!err) return false;
  const status = getErrorStatus(err);
  const msg = String(err.message || err);
  return (
    status === 401 ||
    status === 403 ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.toLowerCase().includes('api key not valid')
  );
}

function isRateLimitError(err) {
  if (!err) return false;
  const status = getErrorStatus(err);
  const msg = String(err.message || err);
  return (
    status === 429 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.toLowerCase().includes('exceeded your current quota') ||
    msg.toLowerCase().includes('rate limit')
  );
}

function isDailyQuotaError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  return (
    msg.includes('PerDay') ||
    msg.includes('per_day') ||
    msg.includes('RequestsPerDay') ||
    msg.includes('GenerateRequestsPerDay') ||
    (msg.includes('FreeTier') && msg.includes('limit: 0'))
  );
}

function isOverloadError(err) {
  if (!err) return false;
  const status = getErrorStatus(err);
  const msg = String(err.message || err);
  return (
    status === 503 ||
    status === 502 ||
    status === 504 ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('service_unavailable') ||
    msg.toLowerCase().includes('high demand')
  );
}

function isSearchToolUnsupportedError(err) {
  if (!err) return false;
  const status = getErrorStatus(err);
  const msg = String(err.message || err).toLowerCase();
  return (
    (status === 400 || status === 403 || status === 404) &&
    (msg.includes('google_search') || msg.includes('grounding') || msg.includes('tool'))
  );
}

function parseRetryDelayMs(err) {
  const msg = String(err?.message || err || '');
  const m = msg.match(/retry(?:\s+in|\s*Delay["':\s]+)(\d+(?:\.\d+)?)s/i);
  if (m) {
    const sec = parseFloat(m[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(90000, Math.max(6000, Math.ceil(sec * 1000)));
    }
  }
  return 20000;
}

function createTypedError(message, httpStatus = 500, code = 'research_error') {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  err.code = code;
  return err;
}

function buildExhaustedError(candidates, lastError) {
  if (isAuthError(lastError)) {
    return createTypedError(
      'Ошибка доступа к Gemini API. Проверьте выбранный ключ в панели Settings > Secrets.',
      403,
      'auth_error'
    );
  }

  const now = Date.now();
  const dailyBlocked = candidates.every(m => getModelState(m).dailyExhaustedUntil > now);
  if (dailyBlocked || isDailyQuotaError(lastError)) {
    return createTypedError(
      'Квота всех доступных моделей Gemini на текущем ключе временно исчерпана (429). Выберите ключ с подключённой оплатой в панели Settings > Secrets или повторите чуть позже.',
      429,
      'daily_quota_exceeded'
    );
  }

  const waitTimes = candidates
    .map(m => getModelState(m).cooldownUntil - now)
    .filter(ms => ms > 0);
  if (waitTimes.length > 0 || isRateLimitError(lastError)) {
    const minWaitSec = waitTimes.length > 0
      ? Math.max(5, Math.ceil(Math.min(...waitTimes) / 1000))
      : 15;
    return createTypedError(
      `Все модели временно достигли минутного ограничения запросов (429). Подождите ~${minWaitSec} сек. и повторите попытку.`,
      429,
      'rpm_quota_exceeded'
    );
  }

  if (isOverloadError(lastError)) {
    return createTypedError(
      'Доступные модели Gemini сейчас перегружены (503). Повторите попытку через 10–15 секунд.',
      503,
      'service_unavailable'
    );
  }

  return createTypedError(
    lastError?.message || 'Не удалось получить ответ от моделей Gemini.',
    500,
    'research_error'
  );
}

/**
 * Builds direct clickable collector reference links (StockX, eBay Sold, HobbyDB, Google)
 * for manual appraisal and physical catalog cross-checking.
 */
function buildCuratorWebSources(queryText, toyName = '', brand = '') {
  const rawQuery = queryText || [brand, toyName].filter(Boolean).join(' ');
  const q = encodeURIComponent(rawQuery.trim());
  const accessedDate = new Date().toISOString().split('T')[0];
  const nameLabel = (toyName || rawQuery).trim();
  const list = [];

  if (q) {
    list.push({
      title: `StockX · Рыночные продажи «${nameLabel}» ↗`,
      url: `https://stockx.com/search?s=${q}`,
      accessed_at: accessedDate,
      confirms_info: 'Вторичные котировки и история подтверждённых сделок StockX',
      source_type: 'verified_marketplace_reference'
    });
    list.push({
      title: `eBay · Проданные лоты «${nameLabel}» ↗`,
      url: `https://www.ebay.com/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1`,
      accessed_at: accessedDate,
      confirms_info: 'Завершённые продажи и актуальный диапазон цен на eBay',
      source_type: 'verified_marketplace_reference'
    });
    list.push({
      title: `HobbyDB · Каталог и архив релизов «${nameLabel}» ↗`,
      url: `https://www.hobbydb.com/marketplaces/hobbydb/catalog_items?q=${q}`,
      accessed_at: accessedDate,
      confirms_info: 'Каталожные характеристики, размеры и архивные тиражи',
      source_type: 'verified_catalog_reference'
    });
    list.push({
      title: `Google · Дата релиза и ритейл «${nameLabel}» ↗`,
      url: `https://www.google.com/search?q=${q}+release+year+price`,
      accessed_at: accessedDate,
      confirms_info: 'Поисковые данные по году выпуска и официальной цене',
      source_type: 'verified_search_reference'
    });
  }
  return list;
}

function extractCitationsFromInteraction(interaction) {
  const accessedDate = new Date().toISOString().split('T')[0];
  const seen = new Set();
  const sources = [];

  for (const step of interaction?.steps ?? []) {
    if (step.type !== 'model_output') continue;
    for (const block of step.content ?? []) {
      if (block.type !== 'text') continue;
      for (const ann of block.annotations ?? []) {
        if (ann.type !== 'url_citation' || typeof ann.url !== 'string') continue;
        const url = ann.url.trim();
        if ((!url.startsWith('http://') && !url.startsWith('https://')) || seen.has(url)) continue;
        seen.add(url);
        sources.push({
          title: (ann.title && String(ann.title).trim()) || 'Источник Google Search',
          url,
          accessed_at: accessedDate,
          confirms_info: 'Подтверждено живым поиском Google Search',
          source_type: 'google_search_grounding'
        });
      }
    }
  }
  return sources;
}

async function createOptimizedThumbnail(inputPath) {
  try {
    const sourceBuffer = await decodeHeifIfNeeded(inputPath, { quality: 0.88 });
    return await sharp(sourceBuffer, { failOn: 'none', failOnError: false })
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
  } catch (err) {
    console.warn('[toyRecognizer] Could not optimize image; using original bytes:', err.message);
    return fs.readFileSync(inputPath);
  }
}

async function runInteraction(ai, body, timeoutMs = 22000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(createTypedError(`Превышено время ожидания ответа (${Math.round(timeoutMs / 1000)} сек.)`, 504, 'timeout')),
      timeoutMs
    );
  });

  try {
    return await Promise.race([
      ai.interactions.create({ store: false, ...body }, { maxRetries: 0, timeout: timeoutMs }),
      timeoutPromise
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseJsonSafe(rawText) {
  if (!rawText) return null;
  const trimmed = String(rawText).trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {}
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {}
    }
    return null;
  }
}

function normalizeYear(val) {
  if (val === undefined || val === null || val === '') return null;
  const currentMaxYear = new Date().getFullYear() + 1;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const y = Math.trunc(val);
    return y >= 1950 && y <= currentMaxYear ? y : null;
  }
  const m = String(val).match(/\b(19[5-9]\d|20[0-3]\d)\b/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  return y >= 1950 && y <= currentMaxYear ? y : null;
}

function normalizePrice(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const p = Math.round(val * 100) / 100;
    return p > 0 ? p : null;
  }
  const cleaned = String(val).replace(/,/g, '.').replace(/[^0-9.]/g, '');
  if (!cleaned) return null;
  const p = parseFloat(cleaned);
  return Number.isFinite(p) && p > 0 ? Math.round(p * 100) / 100 : null;
}

function isGenericOrCameraName(name) {
  if (!name) return true;
  const s = String(name).trim().toLowerCase();
  if (!s || s.length < 2) return true;
  if (s.includes('новый экспонат') || s === 'экспонат' || s === 'без названия' || s === 'unknown') {
    return true;
  }
  if (/^(img|dsc|pxl|mvimg|photo|image|pic|screenshot|снимок|фото)[ _-]?\d[\d _-]*$/i.test(s)) {
    return true;
  }
  if (/^\d{3,}$/.test(s)) return true;
  return false;
}

function getCachedResult(cacheKey) {
  const entry = resultCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    resultCache.delete(cacheKey);
    return null;
  }
  return structuredClone(entry.value);
}

function setCachedResult(cacheKey, value) {
  if (resultCache.size >= RESULT_CACHE_MAX_ENTRIES) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey) resultCache.delete(oldestKey);
  }
  resultCache.set(cacheKey, {
    value: structuredClone(value),
    expiresAt: Date.now() + RESULT_CACHE_TTL_MS
  });
}

function buildResearchPrompt({ hasImage, contextHint, retryInstruction, currentYear, withLiveSearch }) {
  const searchClause = withLiveSearch
    ? 'Используй инструмент Google Search, чтобы проверить официальное название, точный год релиза, масштаб, розничную и актуальную вторичную цену в USD на каталогах коллекционеров (Pop Mart, Medicom Toy, KAWS, ROBBi, Finding Unicorn, StockX, eBay, HobbyDB, Trampt).'
    : 'Опирайся на точный визуальный анализ и знания о каталогах дизайнерских игрушек (Pop Mart, Medicom Toy, KAWS, ROBBi, Finding Unicorn, 52Toys, StockX, HobbyDB, Trampt). Не выдумывай год или цену, если модель абсолютно неизвестна (в таком случае поставь 0).';

  const jsonReminder = withLiveSearch
    ? `\nВерни СТРОГО один валидный JSON-объект без пояснений до и после (не оборачивай в лишний текст):\n{\n  "visual_observations": ["Признак 1", "Признак 2", "Признак 3"],\n  "markings_and_logos": "Видимые надписи и клейма (или 'Маркировки и штампы на данном ракурсе не видны')",\n  "name": "Официальное название игрушки",\n  "brand": "Производитель / бренд",\n  "author": "Автор / дизайнер / коллаборация",\n  "series": "Серия или коллекция выпуска",\n  "release_year": 2022,\n  "market_price": 180,\n  "currency": "USD",\n  "year_source_note": "Краткое пояснение источника года",\n  "price_source_note": "Краткое пояснение оценки цены",\n  "height": "Размер / масштаб (например '28 см (400%)' или '10 см')",\n  "material": "Материал",\n  "production_country": "Страна производства",\n  "rarity": "Regular / Limited Edition / Secret Chase / Коллаборация",\n  "toy_type": "Тип фигурки",\n  "english_search_query": "Exact English toy name brand scale series",\n  "description": "Развёрнутое кураторское описание артефакта на русском языке (3-4 предложения).",\n  "confidence": 0.9,\n  "confidence_explanation": "Краткое обоснование идентификации"\n}`
    : `\nВерни СТРОГО валидный JSON-объект по заданной схеме. Для "english_search_query" укажи чистый короткий запрос на английском (название, бренд, масштаб/серия, без лишних слов вроде "release year price").`;

  return `Ты — ведущий эксперт-куратор и специалист по атрибуции дизайнерских игрушек ART TOYS MUSEUM.
Проведи точную полную идентификацию и оценку этой коллекционной игрушки ${hasImage ? 'по фотографии' : 'по каталожным данным'}.
Текущий год: ${currentYear}.
${searchClause}
${contextHint ? `Текстовая подсказка от хранителя: ${contextHint}. (Используй как ориентир, но если на фото явно другая модель — доверяй фотографии!)` : ''}${retryInstruction}

ЗАДАЧИ:
1. Опиши наблюдаемые визуальные признаки (силуэт, пропорции, цвет, покрытие, принт, поза, аксессуары) — 3–5 пунктов на русском.
2. Распознай видимые надписи, логотипы, клейма или маркировки (если не видны — так и напиши).
3. Определи официальное название, бренд, автора/дизайнера, серию и примерный масштаб/высоту (напр. '28 см (400%)', '70 см (1000%)', '7 см (100%)', '9 см (Blind Box)').
4. Укажи ТОЧНЫЙ 4-значный год официального релиза ("release_year", не путай с текущим годом) и реалистичную вторичную рыночную цену в USD ("market_price", число) ИМЕННО для указанного размера:
   - Bearbrick 100%: ~$15–45, 400%: ~$120–500, 1000%: ~$500–2500
   - Blind box (8–10 см): ~$15–35, Secret/Chase: ~$60–180
   - MEGA Space Molly 400%: ~$180–450, 1000%: ~$850–2000
5. Напиши краткое кураторское описание на русском языке (3–4 предложения).${jsonReminder}`;
}

function buildFinalDossier(parsed, { groundedSources, usedLiveSearch, searchRateLimited, usedModel, failedModels = [], extraContext = {} }) {
  const finalYear = normalizeYear(parsed.release_year);
  const finalPrice = normalizePrice(parsed.market_price);

  const hintName = !isGenericOrCameraName(extraContext.name) ? extraContext.name.trim() : '';
  const hintBrand = extraContext.brand && !extraContext.brand.toLowerCase().includes('designer') ? extraContext.brand.trim() : '';
  const hintSeries = extraContext.series ? extraContext.series.trim() : '';

  const finalName = hintName || (parsed.name && String(parsed.name).trim()) || '';
  const finalBrand = hintBrand || (parsed.brand && String(parsed.brand).trim()) || '';
  const finalAuthor = (parsed.author && String(parsed.author).trim()) || '';
  const finalSeries = hintSeries || (parsed.series && String(parsed.series).trim()) || '';
  const finalHeight = (parsed.height && String(parsed.height).trim()) || '10 см';
  const finalMaterial = (parsed.material && String(parsed.material).trim()) || 'Арт-винил';
  const finalCountry = (parsed.production_country && String(parsed.production_country).trim()) || 'Китай';
  const finalRarity = (parsed.rarity && String(parsed.rarity).trim()) || 'Regular';
  const finalToyType = (parsed.toy_type && String(parsed.toy_type).trim()) || 'Арт-винил';
  const finalDescription = (parsed.description && String(parsed.description).trim()) || '';
  const finalCurrency = (parsed.currency && String(parsed.currency).trim()) || 'USD';

  const fallbackQueryParts = [finalName, finalBrand, finalSeries].filter(Boolean);
  const rawSearchQuery = (parsed.english_search_query && String(parsed.english_search_query).trim())
    || fallbackQueryParts.join(' ');
  const cleanSearchQuery = rawSearchQuery.replace(/\b(release\s+year|price|retail|usd)\b/gi, '').replace(/\s+/g, ' ').trim() || rawSearchQuery;

  const curatorLinks = buildCuratorWebSources(cleanSearchQuery, finalName, finalBrand);
  const hasCitations = Array.isArray(groundedSources) && groundedSources.length > 0;
  const allSources = hasCitations
    ? [...groundedSources, ...curatorLinks.slice(0, 3)]
    : curatorLinks;

  const failoverNote = failedModels.length > 0
    ? ` Автопереключение после ограничения ${failedModels.join(', ')}.`
    : '';

  let searchStatus = 'success';
  let searchMessage = '';
  if (usedLiveSearch && hasCitations) {
    searchStatus = 'success';
    searchMessage = `Данные проверены через Google Search (источников: ${groundedSources.length}, модель ${usedModel}).${failoverNote}`;
  } else if (usedLiveSearch) {
    searchStatus = 'success';
    searchMessage = `Атрибуция выполнена с поддержкой Google Search (${usedModel}); добавлены ссылки для сверки на StockX, eBay и HobbyDB.${failoverNote}`;
  } else if (searchRateLimited) {
    searchStatus = 'knowledge_fallback';
    searchMessage = `Определено моделью ${usedModel}.${failoverNote} Живой Google Search на паузе по квоте тарифа — добавлены ссылки для сверки на StockX, eBay, HobbyDB и Google.`;
  } else {
    searchStatus = 'knowledge_fallback';
    searchMessage = `Определено моделью ${usedModel}.${failoverNote} Добавлены ссылки для сверки на StockX, eBay, HobbyDB и Google.`;
  }

  return {
    visual_observations: Array.isArray(parsed.visual_observations) ? parsed.visual_observations : [],
    markings_and_logos: parsed.markings_and_logos || 'Маркировки и штампы на данном ракурсе не видны',
    name: finalName,
    brand: finalBrand,
    author: finalAuthor,
    series: finalSeries,
    release_year: finalYear,
    height: finalHeight,
    material: finalMaterial,
    production_country: finalCountry,
    market_price: finalPrice,
    currency: finalCurrency,
    rarity: finalRarity,
    toy_type: finalToyType,
    year_source_note: parsed.year_source_note || '',
    price_source_note: parsed.price_source_note || '',
    hypotheses: {
      release_period: finalYear ? `${finalYear} г.` : 'Не установлен',
      release_year: finalYear,
      production_country: finalCountry,
      material: finalMaterial,
      toy_type: finalToyType
    },
    unidentified_fields: [
      ...(!finalYear ? ['Точный год релиза (не подтверждён)'] : []),
      ...(!finalPrice ? ['Текущая рыночная цена (требует ручной оценки)'] : []),
      'Точный лимитный номер экземпляра',
      'Фабричное клеймо на подошве (требует физического осмотра)'
    ],
    description: finalDescription,
    confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.88,
    confidence_explanation: parsed.confidence_explanation || '',
    search_status: searchStatus,
    search_message: searchMessage,
    verified_summary: '',
    sources: allSources,
    model_used: usedModel
  };
}

/**
 * Multi-model quota-aware identification and research via Gemini Interactions API.
 * Balances load across healthy models, cools down exhausted/overloaded models individually,
 * and seamlessly fails over so batch toy entry never stalls on a single model's limit.
 */
export async function identifyAndResearchToy(imageFilePath, extraContext = {}) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw createTypedError(
      'Ключ GEMINI_API_KEY не настроен. Проверьте настройки в панели Settings > Secrets.',
      500,
      'missing_api_key'
    );
  }
  syncCooldownsWithApiKey(apiKey);

  let base64Image = null;
  let imageHash = 'noimg';
  if (imageFilePath && fs.existsSync(imageFilePath)) {
    try {
      const imgBuffer = await createOptimizedThumbnail(imageFilePath);
      base64Image = imgBuffer.toString('base64');
      imageHash = crypto.createHash('sha256').update(imgBuffer).digest('hex').slice(0, 24);
    } catch (err) {
      console.warn('[toyRecognizer] Could not optimize image; proceeding:', err.message);
    }
  }

  const cleanName = !isGenericOrCameraName(extraContext.name) ? extraContext.name.trim() : '';
  const cleanBrand = extraContext.brand && !extraContext.brand.toLowerCase().includes('designer')
    ? extraContext.brand.trim()
    : '';
  const cleanSeries = extraContext.series ? extraContext.series.trim() : '';
  const isFreshRetry = Boolean(extraContext.isFreshRetry);

  const contextHint = [
    cleanName ? `Название: ${cleanName}` : '',
    cleanBrand ? `Бренд: ${cleanBrand}` : '',
    cleanSeries ? `Серия: ${cleanSeries}` : ''
  ].filter(Boolean).join(', ');

  if (!base64Image && !contextHint) {
    throw createTypedError(
      'Для исследования необходима фотография экспоната или указание реального названия игрушки.',
      400,
      'missing_input'
    );
  }

  const cacheKey = crypto
    .createHash('sha256')
    .update([imageHash, cleanName.toLowerCase(), cleanBrand.toLowerCase(), cleanSeries.toLowerCase()].join('|'))
    .digest('hex');

  if (!isFreshRetry) {
    const cached = getCachedResult(cacheKey);
    if (cached) {
      console.log('[toyRecognizer] Cache hit (0 Gemini calls).');
      return cached;
    }
    const pending = inFlightRequests.get(cacheKey);
    if (pending) {
      console.log('[toyRecognizer] Joining in-flight request (0 extra Gemini calls).');
      return structuredClone(await pending);
    }
  }

  const runPromise = (async () => {
    const allConfigured = parseConfiguredModels();
    let orderedModels = selectOrderedModels(isFreshRetry);

    // If all models are briefly cooling down (<= 7.5s RPM pause), wait cleanly instead of failing.
    if (orderedModels.length === 0) {
      const soonest = getSoonestRecoverableModel();
      if (soonest && soonest.waitMs <= MAX_AUTO_WAIT_ON_BRIEF_RPM_MS) {
        console.log(`[toyRecognizer] Waiting ${soonest.waitMs}ms for ${soonest.model} brief RPM cooldown...`);
        await new Promise(r => setTimeout(r, soonest.waitMs + 150));
        orderedModels = selectOrderedModels(isFreshRetry);
      }
    }

    if (orderedModels.length === 0) {
      throw buildExhaustedError(allConfigured, null);
    }

    const ai = createGeminiClient(apiKey);
    const currentYear = new Date().getFullYear();
    const retryInstruction = isFreshRetry
      ? `\nВАЖНО: Предыдущий поиск дал неверный или неточный результат${extraContext.previousGuess ? ` («${extraContext.previousGuess}»)` : ''}. Заново предельно внимательно изучи детали на фотографии (силуэт, уши, глаза, принт, материалы, аксессуары, надписи) и определи точную фигурку и её масштаб/серию.`
      : '';

    const buildInput = (promptText) => (
      base64Image
        ? [
          { type: 'image', mime_type: 'image/jpeg', data: base64Image },
          { type: 'text', text: promptText }
        ]
        : [{ type: 'text', text: promptText }]
    );

    let parsed = null;
    let groundedSources = [];
    let usedLiveSearch = false;
    let searchRateLimited = Date.now() < searchGroundingCooldownUntil;
    let usedModel = null;
    let lastError = null;
    const failedInThisRun = new Set();

    // Step 1: Single multimodal + Google Search grounding call (only when search is not in cooldown).
    if (!searchRateLimited) {
      const primaryModel = orderedModels[0];
      try {
        const prompt = buildResearchPrompt({
          hasImage: Boolean(base64Image),
          contextHint,
          retryInstruction,
          currentYear,
          withLiveSearch: true
        });
        const interaction = await runInteraction(
          ai,
          {
            model: primaryModel,
            input: buildInput(prompt),
            tools: [{ type: 'google_search' }],
            generation_config: { thinking_level: getThinkingLevel(primaryModel, isFreshRetry) }
          },
          getModelTimeoutMs(primaryModel) + 4000
        );

        const candidateJson = parseJsonSafe(interaction.output_text);
        if (candidateJson && typeof candidateJson === 'object' && (candidateJson.name || candidateJson.brand)) {
          parsed = candidateJson;
          groundedSources = extractCitationsFromInteraction(interaction);
          usedLiveSearch = true;
          usedModel = primaryModel;
          recordModelSuccess(primaryModel);
        } else {
          console.warn(`[toyRecognizer] Grounded response on ${primaryModel} was not valid JSON; falling back to structured call.`);
        }
      } catch (err) {
        lastError = err;
        if (isAuthError(err)) {
          throw buildExhaustedError(allConfigured, err);
        }
        if (isDailyQuotaError(err)) {
          // Daily error could belong to the model itself OR search grounding; pause search and rotate model!
          searchGroundingCooldownUntil = Date.now() + SEARCH_GROUNDING_COOLDOWN_MS;
          searchRateLimited = true;
          recordModelFailure(primaryModel, err);
          failedInThisRun.add(primaryModel);
        } else if (isRateLimitError(err)) {
          // Isolate Google Search 429 from model cooldown so the base model remains available for Step 2.
          searchGroundingCooldownUntil = Date.now() + SEARCH_GROUNDING_COOLDOWN_MS;
          searchRateLimited = true;
          console.warn(`[toyRecognizer] Google Search grounding hit 429 on ${primaryModel}; paused search for 30m without blocking model.`);
        } else if (isSearchToolUnsupportedError(err)) {
          searchGroundingCooldownUntil = Date.now() + SEARCH_GROUNDING_COOLDOWN_MS;
          console.warn(`[toyRecognizer] Google Search tool unavailable on ${primaryModel}; paused search for 30m.`);
        } else {
          recordModelFailure(primaryModel, err);
          failedInThisRun.add(primaryModel);
        }
      }
    }

    // Step 2: Structured multimodal call across remaining healthy models (automatic failover).
    if (!parsed) {
      const prompt = buildResearchPrompt({
        hasImage: Boolean(base64Image),
        contextHint,
        retryInstruction,
        currentYear,
        withLiveSearch: false
      });

      const directModels = selectOrderedModels(isFreshRetry, failedInThisRun);
      for (const model of directModels) {
        try {
          const interaction = await runInteraction(
            ai,
            {
              model,
              input: buildInput(prompt),
              generation_config: { thinking_level: getThinkingLevel(model, isFreshRetry) },
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: TOY_RESPONSE_SCHEMA
              }
            },
            getModelTimeoutMs(model)
          );

          const candidateJson = parseJsonSafe(interaction.output_text);
          if (candidateJson && typeof candidateJson === 'object') {
            parsed = candidateJson;
            usedModel = model;
            recordModelSuccess(model);
            break;
          }
          console.warn(`[toyRecognizer] Model ${model} returned non-JSON output; trying next model.`);
          failedInThisRun.add(model);
        } catch (err) {
          lastError = err;
          if (isAuthError(err)) {
            throw buildExhaustedError(allConfigured, err);
          }
          recordModelFailure(model, err);
          failedInThisRun.add(model);
        }
      }
    }

    if (!parsed) {
      throw buildExhaustedError(allConfigured, lastError);
    }

    const dossier = buildFinalDossier(parsed, {
      groundedSources,
      usedLiveSearch,
      searchRateLimited,
      usedModel,
      failedModels: [...failedInThisRun],
      extraContext
    });
    setCachedResult(cacheKey, dossier);
    return dossier;
  })();

  if (!isFreshRetry) {
    inFlightRequests.set(cacheKey, runPromise);
  }

  try {
    return structuredClone(await runPromise);
  } finally {
    if (!isFreshRetry) {
      inFlightRequests.delete(cacheKey);
    }
  }
}

/**
 * Lightweight health check for /api/admin/gemini-status across all configured models.
 * Does not trigger Google Search grounding so it never wastes search quota.
 */
export async function checkGeminiStatus() {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return {
      ok: false,
      message: 'GEMINI_API_KEY не обнаружен. Проверьте настройки в панели Settings > Secrets.'
    };
  }
  syncCooldownsWithApiKey(apiKey);

  const ai = createGeminiClient(apiKey);
  const candidates = selectOrderedModels(false);
  const listToProbe = candidates.length > 0 ? candidates : parseConfiguredModels();
  let lastErr = null;
  let activeModel = null;
  let sample = '';

  for (const model of listToProbe) {
    try {
      const res = await runInteraction(
        ai,
        {
          model,
          input: 'Ping',
          generation_config: { thinking_level: getThinkingLevel(model, false) }
        },
        Math.min(getModelTimeoutMs(model), 12000)
      );
      recordModelSuccess(model);
      activeModel = model;
      sample = (res.output_text || '').trim().slice(0, 50);
      break;
    } catch (err) {
      lastErr = err;
      if (isAuthError(err)) break;
      recordModelFailure(model, err);
    }
  }

  const now = Date.now();
  const modelsSummary = parseConfiguredModels().map(m => {
    const st = getModelState(m);
    const dailySec = Math.max(0, Math.ceil((st.dailyExhaustedUntil - now) / 1000));
    const cooldownSec = Math.max(0, Math.ceil((st.cooldownUntil - now) / 1000));
    return {
      model: m,
      status: dailySec > 0 ? 'daily_exhausted' : (cooldownSec > 0 ? 'cooldown' : 'ready'),
      cooldown_seconds: Math.max(dailySec, cooldownSec),
      success_count: st.successCount
    };
  });

  if (activeModel) {
    const searchCooldownRemainingSec = Math.max(0, Math.ceil((searchGroundingCooldownUntil - now) / 1000));
    return {
      ok: true,
      model: activeModel,
      models: modelsSummary,
      search_grounding_available: searchCooldownRemainingSec === 0,
      search_cooldown_seconds: searchCooldownRemainingSec,
      message: searchCooldownRemainingSec === 0
        ? `Gemini API активен и успешно отвечает (${activeModel})`
        : `Gemini API активен (${activeModel}); доступно моделей: ${modelsSummary.filter(x => x.status === 'ready').length}/${modelsSummary.length}`,
      sample
    };
  }

  const friendly = buildExhaustedError(parseConfiguredModels(), lastErr);
  return {
    ok: false,
    models: modelsSummary,
    message: friendly.message
  };
}
