/**
 * AI Vision Core Module — WatermarkCreation
 * 
 * Handles vision analysis of photos for AI sorting:
 * - Downscales images to analysis copies (preserves originals)
 * - Builds vision payloads with step descriptions for comparison
 * - Hybrid routing: direct Groq (user key) OR Netlify proxy (server key)
 * - Token-aware throttling (TPM-based) for Groq free tier
 * - Sequential processing with retry/backoff
 * - JSON parsing with repair and validation
 */

import { getEffectiveSettings } from './ai.js';

// ============================================================================
// CONSTANTS & CONFIGURATION
// ============================================================================

/** Default vision model (must support vision in Groq) */
export const DEFAULT_VISION_MODEL = 'qwen/qwen3.8-27b';

/** Groq free tier limits */
export const GROQ_LIMITS = {
  tpm: 8000,        // tokens per minute (real bottleneck)
  rpm: 30,          // requests per minute
  rpd: 1000,        // requests per day
  tokensPerImage: 2048,  // per Groq docs
  baseTextTokens: 500,   // prompt + response overhead
  batchSize: 1          // 1 image per request by default
};

/** Minimum font size for auto-fit (from user requirements) */
export const MIN_FONT_SIZE = 6;

/** Analysis image constraints */
export const ANALYSIS_IMAGE = {
  maxEdge: 1600,
  quality: 0.8,
  format: 'image/jpeg'
};

/** JSON schema for vision response validation */
export const VISION_RESPONSE_SCHEMA = {
  type: 'object',
  required: ['watermark', 'content', 'stepMatches', 'addressCheck'],
  properties: {
    watermark: {
      type: 'object',
      required: ['present', 'rawText', 'date', 'time', 'city', 'address', 'other'],
      properties: {
        present: { type: 'boolean' },
        rawText: { type: 'string' },
        date: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        time: { type: ['string', 'null'], pattern: '^\\d{2}:\\d{2}$' },
        city: { type: ['string', 'null'] },
        address: { type: ['string', 'null'] },
        other: { type: 'object' }
      }
    },
    content: {
      type: 'object',
      required: ['sceneDescription', 'detectedElements'],
      properties: {
        sceneDescription: { type: 'string' },
        detectedElements: { type: 'array', items: { type: 'string' } }
      }
    },
    stepMatches: {
      type: 'array',
      items: {
        type: 'object',
        required: ['stepId', 'verdict', 'confidence', 'matched', 'missing', 'reason'],
        properties: {
          stepId: { type: 'string' },
          verdict: { type: 'string', enum: ['match', 'partial', 'no-match'] },
          confidence: { type: 'number', minimum: 0, maximum: 100 },
          matched: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' }
        }
      }
    },
    addressCheck: {
      type: 'object',
      required: ['verdict', 'note'],
      properties: {
        verdict: { type: 'string', enum: ['same', 'different', 'unknown'] },
        note: { type: 'string' }
      }
    }
  }
};

// ============================================================================
// GROQ TOKEN THROTTLE (TPM-based)
// ============================================================================

/**
 * Token-aware throttle for Groq API.
 * Based on TPM (tokens per minute) not RPM.
 * 1 image ≈ 2,550 tokens (2,048 image + ~500 prompt/response)
 * At 8,000 TPM → ~19 sec interval per request (with 20% buffer)
 */
export class GroqTokenThrottle {
  constructor(options = {}) {
    this.tpm = options.tpm ?? GROQ_LIMITS.tpm;
    this.rpm = options.rpm ?? GROQ_LIMITS.rpm;
    this.rpd = options.rpd ?? GROQ_LIMITS.rpd;
    this.tokensPerImage = options.tokensPerImage ?? GROQ_LIMITS.tokensPerImage;
    this.baseTextTokens = options.baseTextTokens ?? GROQ_LIMITS.baseTextTokens;
    this.batchSize = options.batchSize ?? GROQ_LIMITS.batchSize;
    this.now = options.now ?? (() => Date.now());
    this.delay = options.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

    // Calculate minimum interval between requests based on TPM
    const tokensPerRequest = this.batchSize * this.tokensPerImage + this.baseTextTokens;
    this.minIntervalMs = Math.ceil((tokensPerRequest / this.tpm) * 60000) * 1.2; // 20% buffer

    // Persistent state (survives reload via localStorage)
    this.storageKey = 'groq-throttle-state';
    this._loadState();
  }

  _loadState() {
    try {
      const stored = localStorage.getItem(this.storageKey);
      if (stored) {
        const state = JSON.parse(stored);
        const now = this.now();
        const midnight = new Date();
        midnight.setHours(24, 0, 0, 0);
        const nextReset = midnight.getTime();

        // Reset daily count if new day
        if (state.lastResetDate && now > state.lastResetDate) {
          this.dailyCount = 0;
          this.lastResetDate = nextReset;
        } else {
          this.dailyCount = state.dailyCount ?? 0;
          this.lastResetDate = state.lastResetDate ?? nextReset;
        }
        this.lastRequestAt = state.lastRequestAt ?? 0;
      } else {
        this._resetState();
      }
    } catch {
      this._resetState();
    }
  }

  _resetState() {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    this.dailyCount = 0;
    this.lastResetDate = midnight.getTime();
    this.lastRequestAt = 0;
    this._saveState();
  }

  _saveState() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({
        dailyCount: this.dailyCount,
        lastResetDate: this.lastResetDate,
        lastRequestAt: this.lastRequestAt
      }));
    } catch {
      // Ignore storage errors
    }
  }

  /**
   * Wait until next request is allowed (respects TPM + RPD limits).
   * Throws if daily quota exhausted.
   */
  async wait() {
    const now = this.now();

    // Check/reset daily quota
    if (now > this.lastResetDate) {
      this.dailyCount = 0;
      const nextMidnight = new Date();
      nextMidnight.setHours(24, 0, 0, 0);
      this.lastResetDate = nextMidnight.getTime();
    }

    if (this.dailyCount >= this.rpd) {
      const resetTime = new Date(this.lastResetDate).toLocaleTimeString();
      throw new Error(`Дневен квота изчерпан (${this.rpd} заявки/ден). Опитайте след ${resetTime}.`);
    }

    // Enforce minimum interval (TPM-based)
    const elapsed = now - this.lastRequestAt;
    if (elapsed < this.minIntervalMs) {
      const waitMs = this.minIntervalMs - elapsed;
      await this.delay(waitMs);
    }

    this.lastRequestAt = this.now();
    this.dailyCount++;
    this._saveState();
  }

  /**
   * Get current throttle status for UI.
   */
  getStatus() {
    const now = this.now();
    const remainingToday = Math.max(0, this.rpd - this.dailyCount);
    const nextAvailableAt = this.lastRequestAt + this.minIntervalMs;
    const waitMs = Math.max(0, nextAvailableAt - now);

    return {
      remainingToday,
      dailyLimit: this.rpd,
      nextAvailableAt: nextAvailableAt > now ? nextAvailableAt : null,
      waitMs,
      minIntervalMs: this.minIntervalMs,
      estimatedTotalTime: (photosLeft) => photosLeft * this.minIntervalMs
    };
  }

  /**
   * Reset throttle state (for testing or force).
   */
  reset() {
    this._resetState();
  }

  /**
   * Handle 429 response - reset last request time to enforce backoff.
   */
  onRateLimited() {
    this.lastRequestAt = 0; // Force full wait on next request
    this._saveState();
  }
}

// ============================================================================
// IMAGE PROCESSING
// ============================================================================

/**
 * Downscale image to analysis copy (maxEdge, JPEG quality).
 * Original blob is NOT modified.
 * Returns base64 JPEG string (without data URL prefix).
 */
export async function downscaleToBase64(blob, maxEdge = ANALYSIS_IMAGE.maxEdge, quality = ANALYSIS_IMAGE.quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);

    img.onload = () => {
      URL.revokeObjectURL(url);

      // Calculate new dimensions
      let { width, height } = img;
      if (width > maxEdge || height > maxEdge) {
        if (width > height) {
          height = Math.round((height * maxEdge) / width);
          width = maxEdge;
        } else {
          width = Math.round((width * maxEdge) / height);
          height = maxEdge;
        }
      }

      // Draw to canvas
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);

      // Convert to base64 JPEG
      const dataUrl = canvas.toDataURL(ANALYSIS_IMAGE.format, quality);
      const base64 = dataUrl.split(',')[1]; // Remove "data:image/jpeg;base64," prefix

      // Cleanup
      canvas.width = 1;
      canvas.height = 1;

      resolve(base64);
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to load image for downscaling'));
    };

    img.src = url;
  });
}

/**
 * Get image dimensions from blob (without full decode).
 */
export async function getImageDimensions(blob) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.width, height: img.height });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to get image dimensions'));
    };
    img.src = url;
  });
}

// ============================================================================
// PROMPT BUILDING
// ============================================================================

/**
 * Build system prompt for vision analysis.
 * Instructs model to return STRICT JSON with watermark extraction + content analysis + step matching.
 */
export function buildVisionSystemPrompt() {
  return `Ти си AI анализатор на снимки за документация на аварии/ремонти.
За даденото изображение върни СТРИКТЕН JSON (без markdown, без обяснения извън JSON):

1) WATERMARK: Извлечи водния знак (ако има). Запази суровия оригинален текст.
   Нормализирай: date → "YYYY-MM-DD", time → "HH:MM" (поддържай немски формати
   като DD.MM.YYYY, DD.MM.YY HH:MM:SS и др.). Извлечи city и address.
   Ако няма воден знак → present:false.

2) CONTENT: Опиши сцената КРАТКО на БЪЛГАРСКИ. Изброи откритите елементи
   (изкоп, скъсан кабел, наранена тръба, свързани елементи...).

3) STEP MATCHES: За всяка стъпка от списъка сравни съдържанието с нейното
   "description" (очаквано съдържание). Върни verdict: "match"|"partial"|"no-match",
   confidence 0-100, matched[] (кое точно съвпада), missing[] (кое липсва), reason (кратко,
   на български). Бъди строг: "скъсан кабел" НЕ е "свързан кабел".

4) ADDRESS CHECK: Сравни адреса от водния знак с categoryAddress. Разпознай
   един и същ адрес в различни формати/езици (Hauptstr.=Hauptstraße). Върни
   verdict: "same"|"different"|"unknown" + note.

Съдържанието е ВОДЕЩО. Адресът и времето са допълнителни проверки.`;
}

/**
 * Build user content for vision analysis.
 * Includes image + category info + steps with descriptions.
 */
export function buildVisionUserContent({ imageBase64, categoryName, categoryAddress, steps }) {
  const stepsText = steps.map((s, i) => 
    `- id:"${s.id}", name:"${s.name}", description:"${s.description || '(няма описание)'}"`
  ).join('\n');

  return [
    {
      type: 'image_url',
      image_url: { url: `data:${ANALYSIS_IMAGE.format};base64,${imageBase64}` }
    },
    {
      type: 'text',
      text: `Категория: "${categoryName}"
categoryAddress: "${categoryAddress || 'не е зададен'}"
Стъпки:
${stepsText}`
    }
  ];
}

/**
 * Build full payload for Groq vision API.
 */
export function buildVisionPayload({ imageBase64, categoryName, categoryAddress, steps, model = DEFAULT_VISION_MODEL }) {
  return {
    model,
    messages: [
      { role: 'system', content: buildVisionSystemPrompt() },
      { role: 'user', content: buildVisionUserContent({ imageBase64, categoryName, categoryAddress, steps }) }
    ],
    max_tokens: 2048,
    temperature: 0.1,
    response_format: { type: 'json_object' }
  };
}

// ============================================================================
// JSON PARSING & VALIDATION
// ============================================================================

/**
 * Parse and validate vision response.
 * Handles markdown fences, extra text, malformed JSON.
 * Returns { ok: true, data } or { ok: false, error, raw }.
 */
export function parseAndValidateResult(raw) {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, error: 'Empty response', raw };
  }

  let jsonStr = raw.trim();

  // Remove markdown code fences if present
  if (jsonStr.startsWith('```')) {
    const fenceEnd = jsonStr.indexOf('\n');
    if (fenceEnd > 0) {
      jsonStr = jsonStr.slice(fenceEnd + 1);
    }
    const closingFence = jsonStr.lastIndexOf('```');
    if (closingFence > 0) {
      jsonStr = jsonStr.slice(0, closingFence);
    }
  }

  // Try to extract JSON object from text
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    return { ok: false, error: `JSON parse failed: ${e.message}`, raw };
  }

  // Validate required structure
  const required = ['watermark', 'content', 'stepMatches', 'addressCheck'];
  for (const field of required) {
    if (!(field in parsed)) {
      return { ok: false, error: `Missing required field: ${field}`, raw };
    }
  }

  // Validate watermark
  const wm = parsed.watermark;
  if (typeof wm.present !== 'boolean' || typeof wm.rawText !== 'string') {
    return { ok: false, error: 'Invalid watermark structure', raw };
  }

  // Validate content
  if (typeof parsed.content.sceneDescription !== 'string' || !Array.isArray(parsed.content.detectedElements)) {
    return { ok: false, error: 'Invalid content structure', raw };
  }

  // Validate stepMatches
  if (!Array.isArray(parsed.stepMatches)) {
    return { ok: false, error: 'stepMatches must be array', raw };
  }
  for (const sm of parsed.stepMatches) {
    if (!sm.stepId || !['match', 'partial', 'no-match'].includes(sm.verdict) ||
        typeof sm.confidence !== 'number' || sm.confidence < 0 || sm.confidence > 100 ||
        !Array.isArray(sm.matched) || !Array.isArray(sm.missing) || typeof sm.reason !== 'string') {
      return { ok: false, error: 'Invalid stepMatch structure', raw };
    }
  }

  // Validate addressCheck
  if (!['same', 'different', 'unknown'].includes(parsed.addressCheck.verdict) ||
      typeof parsed.addressCheck.note !== 'string') {
    return { ok: false, error: 'Invalid addressCheck structure', raw };
  }

  return { ok: true, data: parsed };
}

/**
 * Attempt to repair common JSON issues and re-validate.
 * Used as second attempt after initial parse failure.
 */
export function repairAndValidate(raw) {
  if (!raw) return { ok: false, error: 'Empty response', raw };

  let jsonStr = raw.trim();

  // Remove markdown fences
  jsonStr = jsonStr.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

  // Remove comments (single-line and multi-line)
  jsonStr = jsonStr
    .replace(/\/\/.*$/gm, '')  // single-line comments
    .replace(/\/\*[\s\S]*?\*\//g, '');  // multi-line comments

  // Fix common issues
  jsonStr = jsonStr
    .replace(/,\s*}/g, '}')  // trailing commas before }
    .replace(/,\s*]/g, ']')  // trailing commas before ]
    .replace(/,\s*(?=\s*[}\]])/g, '')  // trailing commas before } or ] (with optional whitespace)
    .replace(/([{,]\s*)(\w+)(\s*:)/g, '$1"$2"$3'); // unquoted keys

  // Try to balance braces/brackets
  let openBraces = 0, openBrackets = 0;
  for (const ch of jsonStr) {
    if (ch === '{') openBraces++;
    else if (ch === '}') openBraces--;
    else if (ch === '[') openBrackets++;
    else if (ch === ']') openBrackets--;
  }
  jsonStr += '}'.repeat(Math.max(0, openBraces)) + ']'.repeat(Math.max(0, openBrackets));

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    return { ok: false, error: `Repair failed: ${e.message}`, raw };
  }

  // Re-validate
  return parseAndValidateResult(JSON.stringify(parsed));
}

// ============================================================================
// HYBRID ROUTING: analyzePhoto
// ============================================================================

/**
 * Analyze a single photo with vision model.
 * Routes to direct Groq (if user has API key) or Netlify proxy (fallback).
 * Returns parsed vision result or throws error.
 */
export async function analyzePhoto({ imageBase64, categoryName, categoryAddress, steps, categoryId, signal }) {
  // Get effective AI settings (merges global + category)
  const settings = await getEffectiveSettings(categoryId);

  const payload = buildVisionPayload({
    imageBase64,
    categoryName,
    categoryAddress,
    steps,
    model: settings.model
  });

  let response;
  let route = 'unknown';

  if (settings.apiKey && settings.apiKey.trim() !== '') {
    // DIRECT: Browser → Groq (user's key)
    route = 'direct';
    response = await fetch(settings.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.apiKey}`
      },
      body: JSON.stringify(payload),
      signal
    });
  } else {
    // PROXY: Browser → Netlify Function → Groq (server key)
    route = 'proxy';
    response = await fetch('/.netlify/functions/ai-process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'analyze-image',
        categoryId,
        input: imageBase64,
        prompt: buildVisionSystemPrompt(),
        model: settings.model
      }),
      signal
    });
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const message = errorData.error?.message || errorData.error || response.statusText;
    throw new Error(`${route} API error (${response.status}): ${message}`);
  }

  const data = await response.json();
  const rawResult = data.choices?.[0]?.message?.content || (route === 'proxy' ? data.result : '');

  // Parse & validate with repair retry
  let parsed = parseAndValidateResult(rawResult);
  if (!parsed.ok) {
    console.warn('[ai-vision] First parse failed, attempting repair:', parsed.error);
    parsed = repairAndValidate(rawResult);
    if (!parsed.ok) {
      throw new Error(`Invalid vision response after repair: ${parsed.error}`);
    }
  }

  return {
    ...parsed.data,
    _meta: {
      route,
      model: data.model || settings.model,
      usage: data.usage
    }
  };
}

// ============================================================================
// BATCH PROCESSING (Sequential with Throttle)
// ============================================================================

/**
 * Analyze multiple photos sequentially with token-aware throttling.
 * Calls progress callback for each photo.
 * Per-photo error isolation: one failure doesn't stop the batch.
 */
export async function analyzePhotosBatch(photos, options) {
  const {
    categoryId,
    categoryName,
    categoryAddress,
    steps,
    throttle,
    onProgress,        // (current, total, photoId, result?) => void
    onError,           // (photoId, error) => void
    signal,            // AbortSignal
    forceReanalyze = false
  } = options;

  const results = [];
  const total = photos.length;

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      throw new Error('Batch aborted');
    }

    const photo = photos[i];

    // Report progress start
    onProgress?.(i + 1, total, photo.id, { status: 'processing' });

    try {
      // Wait for throttle (respects TPM + RPD)
      await throttle.wait();

      // Downscale image
      const imageBase64 = await downscaleToBase64(photo.file);

      // Analyze
      const result = await analyzePhoto({
        imageBase64,
        categoryName,
        categoryAddress,
        steps,
        categoryId,
        signal
      });

      results.push({ photoId: photo.id, ok: true, result });
      onProgress?.(i + 1, total, photo.id, { status: 'done', result });

    } catch (error) {
      // Per-photo error isolation
      console.error(`[ai-vision] Photo ${photo.id} failed:`, error);
      results.push({ photoId: photo.id, ok: false, error: error.message });
      onProgress?.(i + 1, total, photo.id, { status: 'error', error: error.message });
      onError?.(photo.id, error);

      // If rate limited, throttle will handle on next iteration
      if (error.message.includes('429') || error.message.includes('rate limit')) {
        throttle.onRateLimited();
      }
    }
  }

  return results;
}

// ============================================================================
// EXPORTS
// ============================================================================

export default {
  // Constants
  DEFAULT_VISION_MODEL,
  GROQ_LIMITS,
  MIN_FONT_SIZE,
  ANALYSIS_IMAGE,
  VISION_RESPONSE_SCHEMA,

  // Classes
  GroqTokenThrottle,

  // Image processing
  downscaleToBase64,
  getImageDimensions,

  // Prompt building
  buildVisionSystemPrompt,
  buildVisionUserContent,
  buildVisionPayload,

  // JSON parsing
  parseAndValidateResult,
  repairAndValidate,

  // Core functions
  analyzePhoto,
  analyzePhotosBatch
};