/* ==========================================================================
   BELAJAR KAPAN: SELF-HEALING GOOGLE GEMINI AI AGENT (FAST-FAILOVER EDITION)
   - Dual-Route Priority:
     1) Gemini API Key Pribadi (AQ. / AIza) -> Direct ke Google Gemini API
     2) Default Kosong -> Otomatis ke GEMINI_PROXY_URL (Cloudflare Worker)
   - Live Model Auto-Discovery via GET /v1beta/models
   - Smart Model Ranking: prioritaskan gemini-3.6-flash & gemini-3.5-flash-lite
     di atas model berat/berbayar (neon/argon/carbon/hydrogen/pro)
   - Fast Failover: langsung lompat ke model berikutnya saat 404, 503,
     timeout, atau 429 kuota nol tanpa menunggu berulang kali
   - Native Multimodal inlineData (PDF <= 14 MB & gambar JPEG <= 1600px)
   - Structured JSON Mode + Safe LaTeX/mhchem Parser + 1x Auto-Repair
   ========================================================================== */

import { getLocalBlob, putItem } from './db.js';
import { prepareNativeMultimodalPart, formatFileSize, MAX_NATIVE_PDF_BYTES } from './file-parser.js';
import { safeJSONParse } from './renderer.js';
import { showToast } from './ui.js';

/* ==========================================================================
   KONFIGURASI ROUTE & DEFAULT MODEL (100% ASCII HYPHEN '-')
   ========================================================================== */
export const GEMINI_PROXY_URL = 'https://belajar-kapan-groq.arungubaidillah.workers.dev';
export const GEMINI_DIRECT_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_PRIMARY_MODEL = 'gemini-3.6-flash';
export const DEFAULT_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

const BUILTIN_MODEL_PRIORITY = [
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.0-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash'
];

const EXCLUDED_MODEL_PATTERNS = [
  /embedding/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /aqa/i,
  /tts/i,
  /audio/i,
  /speech/i,
  /live/i,
  /robotics/i,
  /computer-use/i,
  /deep-research/i,
  /nano/i,
  /learnlm/i,
  /gemma/i,
  /image-generation/i
];

const GEMINI_SETTINGS_STORAGE_KEY = 'belajar_kapan_gemini_settings_v2';
const LEGACY_GEMINI_SETTINGS_KEY = 'belajar_kapan_gemini_settings_v1';
const LEGACY_APP_SETTINGS_KEY = 'belajar_kapan_settings_v2';

const RETRY_DELAYS_MS = [2000, 4000];
const DEFAULT_TIMEOUT_MS = 75000;
const FAST_TIMEOUT_MS = 12000;

let cachedDiscovery = {
  routeSignature: '',
  fetchedAt: 0,
  models: []
};

const SCIENCE_FORMAT_RULES = `
ATURAN PENULISAN SIMBOL SAINS DAN MATEMATIKA (WAJIB DIPATUHI):
1. Tulis seluruh ekspresi matematika dan fisika dalam sintaks LaTeX standar: gunakan $...$ untuk rumus inline dan $$...$$ untuk persamaan blok.
2. Tulis seluruh rumus dan reaksi kimia menggunakan sintaks mhchem \\ce{...} di dalam tanda dolar, contoh: $\\ce{2H2 + O2 -> 2H2O}$ atau $\\ce{SO4^{2-}}$.
3. Pertahankan notasi asli dokumen, termasuk notasi logaritma Indonesia seperti \${}^{2}\\log 8\$, vektor $\\vec{F}$, integral, matriks, pangkat, dan satuan SI.
4. DILARANG menggunakan karakter em dash (tanda pisah panjang). Gunakan koma, titik, titik dua, atau tanda kurung.
5. Gunakan bahasa Indonesia yang jernih, akademis, presisi, dan mudah dipahami pelajar.
6. Selalu sertakan penanda sitasi sumber yang jujur sesuai dokumen seperti [Hal. 4], [Slide 2], [Nama File • Hal. 4], atau [Gambar]. Jangan mengarang halaman atau fakta yang tidak ada di dokumen.
`.trim();

const STRICT_JSON_RULES = `
ATURAN OUTPUT JSON KETAT:
- Keluarkan HANYA objek JSON murni yang valid tanpa teks pengantar, tanpa teks penutup, dan tanpa blok kode markdown.
- Setiap karakter backslash LaTeX di dalam string JSON wajib ditulis GANDA (\\\\), contoh: "$\\\\frac{a}{b}$" dan "$\\\\ce{H2O}$".
`.trim();

export class AiError extends Error {
  constructor(message, code = 'AI_ERROR', retryable = false, meta = {}) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.retryable = retryable;
    this.status = meta.status || 0;
    this.isZeroQuota = Boolean(meta.isZeroQuota);
    this.suggestedModels = Array.isArray(meta.suggestedModels) ? meta.suggestedModels : [];
    this.rawDetail = meta.rawDetail || '';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timerId = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new AiError(
        'Waktu tunggu respons server Google Gemini habis. Server sedang padat, coba lagi beberapa saat.',
        'TIMEOUT',
        true
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timerId);
  }
}

/* ==========================================================================
   MODEL SANITIZER (100% ASCII HYPHEN '-') & SMART RANKING
   ========================================================================== */
export function sanitizeGeminiModelId(rawModel, fallback = DEFAULT_PRIMARY_MODEL) {
  const cleaned = String(rawModel || '')
    .trim()
    .replace(/^models\//i, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, '')
    .toLowerCase();

  if (!cleaned || !/^gemini-[a-z0-9._-]+$/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function sanitizePersonalApiKey(rawKey) {
  const clean = String(rawKey || '').trim();
  if (!clean) return '';
  if (/^gsk_/i.test(clean)) return '';
  return clean;
}

function extractSuggestedModelsFromText(text) {
  const raw = String(text || '');
  const found = [];
  const regex = /(?:models\/)?(gemini-[0-9]+(?:\.[0-9]+)?(?:-[a-z0-9.]+)+)/gi;
  let match = regex.exec(raw);
  while (match) {
    const clean = sanitizeGeminiModelId(match[1], '');
    if (clean && !EXCLUDED_MODEL_PATTERNS.some((rx) => rx.test(clean))) {
      found.push(clean);
    }
    match = regex.exec(raw);
  }
  return [...new Set(found)];
}

function rankGeminiModel(modelId) {
  const id = String(modelId || '').toLowerCase();

  // Model yang terbukti stabil dan responsif selalu berada di puncak daftar
  if (id === 'gemini-3.6-flash') return 5000;
  if (id === 'gemini-3.5-flash-lite') return 4900;
  if (id === 'gemini-3.5-flash') return 4800;

  const verMatch = id.match(/^gemini-(\d+)(?:\.(\d+))?/);
  const major = verMatch ? Number(verMatch[1]) : 0;
  const minor = verMatch && verMatch[2] ? Number(verMatch[2]) : 0;
  const versionScore = major * 100 + minor * 10;

  let tierScore = 500;
  if (id.includes('flash') && !id.includes('lite')) tierScore = 2400;
  else if (id.includes('flash-lite')) tierScore = 2300;
  else if (id.includes('pro')) tierScore = 900;
  else if (/(neon|argon|carbon|hydrogen)/i.test(id)) tierScore = 400;

  let stabilityScore = 20;
  if (id.includes('exp') || id.includes('preview')) stabilityScore = 5;
  if (id.includes('-latest')) stabilityScore = 15;

  return tierScore + versionScore + stabilityScore;
}

export function getGeminiSettings() {
  try {
    let raw = localStorage.getItem(GEMINI_SETTINGS_STORAGE_KEY);
    if (!raw) {
      raw = localStorage.getItem(LEGACY_GEMINI_SETTINGS_KEY);
    }
    if (!raw) {
      return {
        apiKey: '',
        model: DEFAULT_PRIMARY_MODEL,
        fallbackModel: DEFAULT_FALLBACK_MODEL,
        discoveredModels: []
      };
    }
    const parsed = JSON.parse(raw) || {};
    const primary = sanitizeGeminiModelId(parsed.model, DEFAULT_PRIMARY_MODEL);
    const fallback = sanitizeGeminiModelId(parsed.fallbackModel, DEFAULT_FALLBACK_MODEL);
    const discovered = Array.isArray(parsed.discoveredModels)
      ? parsed.discoveredModels.map((m) => sanitizeGeminiModelId(m, '')).filter(Boolean)
      : [];

    return {
      apiKey: sanitizePersonalApiKey(parsed.apiKey),
      model: primary,
      fallbackModel: fallback,
      discoveredModels: [...new Set(discovered)].sort((a, b) => rankGeminiModel(b) - rankGeminiModel(a))
    };
  } catch {
    return {
      apiKey: '',
      model: DEFAULT_PRIMARY_MODEL,
      fallbackModel: DEFAULT_FALLBACK_MODEL,
      discoveredModels: []
    };
  }
}

export function saveGeminiSettings(patch = {}) {
  const current = getGeminiSettings();
  const nextModel = sanitizeGeminiModelId(
    patch.model !== undefined ? patch.model : current.model,
    DEFAULT_PRIMARY_MODEL
  );
  const nextFallback = sanitizeGeminiModelId(
    patch.fallbackModel !== undefined ? patch.fallbackModel : current.fallbackModel,
    DEFAULT_FALLBACK_MODEL
  );
  const nextApiKey = sanitizePersonalApiKey(
    patch.apiKey !== undefined ? patch.apiKey : current.apiKey
  );
  const nextDiscovered = Array.isArray(patch.discoveredModels)
    ? [...new Set(patch.discoveredModels.map((m) => sanitizeGeminiModelId(m, '')).filter(Boolean))]
        .sort((a, b) => rankGeminiModel(b) - rankGeminiModel(a))
    : current.discoveredModels;

  const finalSettings = {
    apiKey: nextApiKey,
    model: nextModel,
    fallbackModel: nextFallback,
    discoveredModels: nextDiscovered
  };

  try {
    localStorage.setItem(GEMINI_SETTINGS_STORAGE_KEY, JSON.stringify(finalSettings));
  } catch {
    // Abaikan jika storage penuh
  }
  return finalSettings;
}

export function autoHealGeminiSettings() {
  try {
    const legacyRaw = localStorage.getItem(LEGACY_APP_SETTINGS_KEY);
    if (legacyRaw) {
      const legacyObj = JSON.parse(legacyRaw);
      let dirty = false;
      if (legacyObj && typeof legacyObj === 'object') {
        const oldModel = String(legacyObj.model || '');
        if (!oldModel.startsWith('gemini-') || /[\u2010-\u2015\u2212]/.test(oldModel)) {
          legacyObj.model = DEFAULT_PRIMARY_MODEL;
          dirty = true;
        }
        if (legacyObj.visionModel) {
          delete legacyObj.visionModel;
          dirty = true;
        }
        if (typeof legacyObj.apiKey === 'string' && /^gsk_/i.test(legacyObj.apiKey.trim())) {
          legacyObj.apiKey = '';
          dirty = true;
        }
        if (dirty) {
          localStorage.setItem(LEGACY_APP_SETTINGS_KEY, JSON.stringify(legacyObj));
        }
      }
    }
  } catch {
    // Abaikan bila JSON lama rusak
  }

  const hasV2 = Boolean(localStorage.getItem(GEMINI_SETTINGS_STORAGE_KEY));
  const current = getGeminiSettings();
  if (!hasV2 && current.model === 'gemini-2.5-flash') {
    current.model = DEFAULT_PRIMARY_MODEL;
    if (current.fallbackModel === 'gemini-2.5-flash-lite') {
      current.fallbackModel = DEFAULT_FALLBACK_MODEL;
    }
  }
  return saveGeminiSettings(current);
}

/* ==========================================================================
   DUAL-ROUTE RESOLVER & LIVE MODEL DISCOVERY (AQ. & AIza -> AI STUDIO)
   ========================================================================== */
function isValidProxyUrl(url) {
  const clean = String(url || '').trim();
  return /^https?:\/\//i.test(clean) && !clean.includes('GANTI-SUBDOMAIN');
}

export function getGeminiConnectionInfo(overridePersonalKey = null) {
  const settings = getGeminiSettings();
  const personalKey = sanitizePersonalApiKey(
    overridePersonalKey !== null ? overridePersonalKey : settings.apiKey
  );

  if (personalKey) {
    return {
      ready: true,
      mode: 'personal',
      backend: 'ai-studio',
      endpoint: GEMINI_DIRECT_BASE,
      apiKey: personalKey,
      label: 'Menggunakan Gemini API Key Pribadi'
    };
  }

  if (isValidProxyUrl(GEMINI_PROXY_URL)) {
    return {
      ready: true,
      mode: 'proxy',
      backend: 'proxy',
      endpoint: GEMINI_PROXY_URL.trim().replace(/\/+$/, ''),
      apiKey: '',
      label: 'AI Kelas (Gemini) Siap Digunakan'
    };
  }

  return {
    ready: false,
    mode: 'unconfigured',
    backend: 'none',
    endpoint: '',
    apiKey: '',
    label: 'Masukkan Gemini API Key pribadi di Pengaturan atau pasang URL Cloudflare Worker.'
  };
}

function requireGeminiRoute(overridePersonalKey = null) {
  const info = getGeminiConnectionInfo(overridePersonalKey);
  if (!info.ready) {
    throw new AiError(
      'Koneksi AI Gemini belum aktif. Masukkan Gemini API Key pribadi di menu Pengaturan.',
      'NO_AI_ROUTE',
      false
    );
  }
  const settings = getGeminiSettings();
  return {
    ...info,
    primaryModel: sanitizeGeminiModelId(settings.model, DEFAULT_PRIMARY_MODEL),
    fallbackModel: sanitizeGeminiModelId(settings.fallbackModel, DEFAULT_FALLBACK_MODEL),
    discoveredModels: settings.discoveredModels || []
  };
}

export async function fetchAvailableGeminiModels(overridePersonalKey = null, options = {}) {
  const { force = false } = options;
  const info = getGeminiConnectionInfo(overridePersonalKey);
  if (!info.ready) return [];

  const signature = `${info.mode}:${info.apiKey ? info.apiKey.slice(-8) : info.endpoint}`;
  const cacheAgeMs = Date.now() - cachedDiscovery.fetchedAt;
  if (!force && cachedDiscovery.routeSignature === signature && cachedDiscovery.models.length > 0 && cacheAgeMs < 10 * 60 * 1000) {
    return cachedDiscovery.models;
  }

  const listUrl = info.mode === 'personal'
    ? `${GEMINI_DIRECT_BASE}/models?pageSize=100&key=${encodeURIComponent(info.apiKey)}`
    : `${info.endpoint}/models`;

  try {
    const response = await fetchWithTimeout(listUrl, { method: 'GET' }, FAST_TIMEOUT_MS);
    if (!response.ok) {
      return [];
    }
    const data = await response.json();
    const rawList = Array.isArray(data?.models) ? data.models : [];

    const filtered = rawList
      .map((item) => {
        if (typeof item === 'string') return { id: item, methods: ['generateContent'] };
        const rawId = item?.id || item?.name || '';
        const methods = Array.isArray(item?.supportedGenerationMethods)
          ? item.supportedGenerationMethods
          : ['generateContent'];
        return { id: String(rawId), methods };
      })
      .filter((entry) => entry.methods.includes('generateContent'))
      .map((entry) => sanitizeGeminiModelId(entry.id, ''))
      .filter((id) => id && id.startsWith('gemini-') && !EXCLUDED_MODEL_PATTERNS.some((rx) => rx.test(id)));

    const uniqueSorted = [...new Set(filtered)].sort((a, b) => rankGeminiModel(b) - rankGeminiModel(a));

    if (uniqueSorted.length > 0) {
      cachedDiscovery = {
        routeSignature: signature,
        fetchedAt: Date.now(),
        models: uniqueSorted
      };
      if (overridePersonalKey === null) {
        saveGeminiSettings({ discoveredModels: uniqueSorted });
      }
    }

    return uniqueSorted;
  } catch {
    return [];
  }
}

/* ==========================================================================
   PAYLOAD SANITIZER (ANTI-400 CONSECUTIVE ROLES & EMPTY PARTS)
   ========================================================================== */
function normalizeGeminiContents(rawContents) {
  const list = Array.isArray(rawContents) ? rawContents : [];
  const normalized = [];

  list.forEach((turn) => {
    const role = turn?.role === 'model' ? 'model' : 'user';
    const rawParts = Array.isArray(turn?.parts) ? turn.parts : [];
    const validParts = rawParts.filter((part) => {
      if (!part || typeof part !== 'object') return false;
      if (typeof part.text === 'string' && part.text.trim().length > 0) return true;
      if (part.inlineData && part.inlineData.mimeType && part.inlineData.data) return true;
      return false;
    });

    if (!validParts.length) return;

    const prev = normalized[normalized.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...validParts);
    } else {
      normalized.push({ role, parts: [...validParts] });
    }
  });

  while (normalized.length > 0 && normalized[0].role !== 'user') {
    normalized.shift();
  }

  return normalized;
}

async function mapGeminiHttpError(response, attemptedModel = '') {
  let detail = '';
  try {
    const errJson = await response.json();
    detail = errJson?.error?.message || errJson?.message || '';
  } catch {
    detail = '';
  }

  const status = response.status;
  const isZeroQuota = status === 429 && /limit:\s*0|free_tier|quota exceeded|billing/i.test(detail);
  const suggestedModels = extractSuggestedModelsFromText(detail).filter(
    (m) => m !== sanitizeGeminiModelId(attemptedModel, '')
  );
  const meta = { status, isZeroQuota, suggestedModels, rawDetail: detail };

  if (status === 401 || status === 403) {
    return new AiError(
      `Akses Gemini API ditolak (${status}). Periksa Gemini API Key Anda di Pengaturan.${detail ? ` Detail: ${detail}` : ''}`,
      'AUTH_ERROR',
      false,
      meta
    );
  }
  if (status === 404) {
    return new AiError(
      `Model Gemini (${attemptedModel || 'terpilih'}) tidak ditemukan atau sudah digantikan (${status}).${detail ? ` Detail: ${detail}` : ''}`,
      'MODEL_NOT_FOUND',
      true,
      meta
    );
  }
  if (status === 413) {
    return new AiError(
      `Ukuran berkas melebihi batas payload satu permintaan (${status}). Gunakan PDF di bawah 14 MB atau kompres berkas terlebih dahulu.`,
      'PAYLOAD_TOO_LARGE',
      false,
      meta
    );
  }
  if (status === 429) {
    return new AiError(
      `Kuota permintaan Gemini untuk model ${attemptedModel || 'terpilih'} sedang padat atau terbatas (429).${detail ? ` Detail: ${detail}` : ''}`,
      'RATE_LIMIT',
      !isZeroQuota,
      meta
    );
  }
  if (status === 400) {
    return new AiError(
      `Permintaan ditolak oleh Gemini API (400).${detail ? ` Detail: ${detail}` : ''}`,
      'BAD_REQUEST',
      false,
      meta
    );
  }
  if (status >= 500) {
    return new AiError(
      `Server Google Gemini sedang sibuk (${status}). Coba ulangi beberapa saat lagi.`,
      'SERVER_ERROR',
      true,
      meta
    );
  }
  return new AiError(`Terjadi kesalahan Gemini API (${status}). ${detail}`, 'HTTP_ERROR', false, meta);
}

function extractTextFromGeminiResponse(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  if (!candidates.length) {
    const blockReason = data?.promptFeedback?.blockReason;
    if (blockReason) {
      throw new AiError(`Permintaan dibatasi oleh filter keamanan Google (${blockReason}).`, 'BLOCKED', false);
    }
    throw new AiError('Server Gemini tidak mengembalikan kandidat jawaban. Coba ulangi.', 'EMPTY_RESPONSE', true);
  }

  const parts = Array.isArray(candidates[0]?.content?.parts) ? candidates[0].content.parts : [];
  const text = parts
    .filter((p) => typeof p?.text === 'string' && !p?.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (text) return text;

  const fallbackText = parts
    .filter((p) => typeof p?.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (!fallbackText) {
    throw new AiError('Server Gemini mengembalikan respons kosong. Coba ulangi.', 'EMPTY_RESPONSE', true);
  }
  return fallbackText;
}

function parseAiJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return safeJSONParse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      throw new AiError('Format respons AI bukan JSON yang valid.', 'JSON_PARSE_ERROR', true);
    }

    const slice = cleaned.slice(start, end + 1);
    try {
      return JSON.parse(slice);
    } catch {
      const fixedBackslashes = slice.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
      try {
        return JSON.parse(fixedBackslashes);
      } catch {
        throw new AiError('Format respons AI terpotong saat memuat rumus.', 'JSON_PARSE_ERROR', true);
      }
    }
  }
}

/* ==========================================================================
   CORE SELF-HEALING GEMINI CLIENT (FAST FAILOVER + AUTO-DISCOVERY)
   ========================================================================== */
function buildInitialModelQueue(preferredModel, fallbackModel, discoveredModels = []) {
  const queue = [];
  const pushUnique = (id) => {
    const clean = sanitizeGeminiModelId(id, '');
    if (clean && !queue.includes(clean)) queue.push(clean);
  };

  pushUnique(preferredModel);
  pushUnique(fallbackModel);
  BUILTIN_MODEL_PRIORITY.forEach(pushUnique);
  discoveredModels.forEach(pushUnique);

  return queue;
}

function buildDirectEndpointUrl(route, modelName) {
  if (route.mode === 'personal') {
    return `${route.endpoint}/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(route.apiKey)}`;
  }
  return `${route.endpoint}/generate`;
}

async function callGemini({
  contents,
  systemInstruction = '',
  expectJson = false,
  temperature = 0.2,
  maxOutputTokens = 8192,
  overrideKey = null,
  overrideModel = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxModelAttempts = 4,
  retryDelays = RETRY_DELAYS_MS,
  onStatus = null
}) {
  const route = requireGeminiRoute(overrideKey);
  const safeContents = normalizeGeminiContents(contents);
  if (!safeContents.length) {
    throw new AiError('Konten permintaan ke AI kosong.', 'EMPTY_REQUEST', false);
  }

  const queue = buildInitialModelQueue(
    overrideModel || route.primaryModel,
    route.fallbackModel,
    route.discoveredModels
  );
  const triedModels = new Set();

  let discoveryAttempted = false;
  let lastError = null;
  let notifiedBusy = false;
  let initialModelFailed404 = false;
  const initialPrimaryModel = queue[0];

  for (let qIdx = 0; qIdx < queue.length; qIdx += 1) {
    if (triedModels.size >= maxModelAttempts) break;

    const modelName = queue[qIdx];
    if (triedModels.has(modelName)) continue;
    triedModels.add(modelName);

    const hasMoreCandidates = triedModels.size < maxModelAttempts && qIdx < queue.length - 1;
    let useJsonMimeType = expectJson;

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      const payload = {
        contents: safeContents,
        generationConfig: {
          temperature,
          maxOutputTokens
        }
      };

      if (useJsonMimeType) {
        payload.generationConfig.responseMimeType = 'application/json';
      }

      if (systemInstruction) {
        payload.systemInstruction = {
          parts: [{ text: systemInstruction }]
        };
      }

      const startedAt = performance.now();
      const requestUrl = buildDirectEndpointUrl(route, modelName);
      const requestBody = route.mode === 'personal'
        ? JSON.stringify(payload)
        : JSON.stringify({ model: modelName, payload });

      try {
        const response = await fetchWithTimeout(
          requestUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: requestBody
          },
          timeoutMs
        );

        if (!response.ok) {
          const mapped = await mapGeminiHttpError(response, modelName);
          lastError = mapped;

          if (mapped.code === 'AUTH_ERROR' || mapped.code === 'PAYLOAD_TOO_LARGE') {
            throw mapped;
          }

          if (response.status === 400 && useJsonMimeType && /json|response_mime_type|responseMimeType/i.test(mapped.rawDetail)) {
            useJsonMimeType = false;
            continue;
          }

          if (response.status === 404) {
            if (modelName === initialPrimaryModel) {
              initialModelFailed404 = true;
            }

            if (mapped.suggestedModels.length > 0) {
              const inserts = mapped.suggestedModels.filter((m) => !triedModels.has(m) && !queue.includes(m));
              if (inserts.length > 0) {
                queue.splice(qIdx + 1, 0, ...inserts);
              }
            }

            if (!discoveryAttempted) {
              discoveryAttempted = true;
              if (onStatus) {
                onStatus(`Model ${modelName} tidak tersedia, mendeteksi model Gemini aktif...`);
              }
              const liveModels = await fetchAvailableGeminiModels(overrideKey, { force: true });
              const freshModels = liveModels.filter((m) => !triedModels.has(m) && !queue.includes(m));
              if (freshModels.length > 0) {
                queue.splice(qIdx + 1, 0, ...freshModels);
              }
            }

            break;
          }

          // Fast failover saat 503 (server padat) atau 429 kuota nol
          if (response.status === 503) {
            if (hasMoreCandidates) {
              if (onStatus) {
                onStatus(`Model ${modelName} sedang padat (503), beralih otomatis ke model cadangan...`);
              }
              break;
            }
            if (attempt < retryDelays.length) {
              const delayMs = retryDelays[attempt];
              if (!notifiedBusy) {
                notifiedBusy = true;
                showToast('Server Gemini sedang sibuk, mencoba ulang otomatis...');
              }
              if (onStatus) {
                onStatus(`Server Gemini sedang sibuk (503), mencoba ulang dalam ${Math.round(delayMs / 1000)} detik...`);
              }
              await sleep(delayMs);
              continue;
            }
            break;
          }

          if (response.status === 429) {
            if (mapped.isZeroQuota) {
              break;
            }
            if (hasMoreCandidates && attempt >= 1) {
              if (onStatus) {
                onStatus(`Antrean ${modelName} penuh (429), beralih ke model cadangan...`);
              }
              break;
            }
            if (attempt < retryDelays.length) {
              const retryAfterSec = Number(response.headers.get('Retry-After') || 0);
              const delayMs = retryAfterSec > 0 && retryAfterSec <= 10
                ? retryAfterSec * 1000
                : retryDelays[attempt];

              if (!notifiedBusy) {
                notifiedBusy = true;
                showToast('Antrean AI sedang padat, mencoba otomatis...');
              }
              if (onStatus) {
                onStatus(`Antrean AI sedang padat, mencoba otomatis dalam ${Math.round(delayMs / 1000)} detik...`);
              }
              await sleep(delayMs);
              continue;
            }
            break;
          }

          if (response.status >= 500) {
            if (hasMoreCandidates) break;
            if (attempt < Math.min(1, retryDelays.length)) {
              await sleep(retryDelays[attempt]);
              continue;
            }
            break;
          }

          throw mapped;
        }

        const data = await response.json();
        const text = extractTextFromGeminiResponse(data);
        const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));

        if (initialModelFailed404 && modelName !== initialPrimaryModel && overrideKey === null) {
          const nextFallback = queue.find((m) => m !== modelName && !triedModels.has(m)) || DEFAULT_FALLBACK_MODEL;
          saveGeminiSettings({
            model: modelName,
            fallbackModel: nextFallback
          });
        }

        return {
          text,
          usedModel: modelName,
          routeLabel: route.label,
          routeMode: route.mode,
          latencyMs,
          healedFromModel: initialModelFailed404 ? initialPrimaryModel : ''
        };
      } catch (err) {
        if (err instanceof AiError) {
          if (['AUTH_ERROR', 'NO_AI_ROUTE', 'PAYLOAD_TOO_LARGE', 'BLOCKED', 'BAD_REQUEST'].includes(err.code)) {
            throw err;
          }
          lastError = err;
          if (err.code === 'MODEL_NOT_FOUND' || (err.code === 'TIMEOUT' && hasMoreCandidates)) {
            break;
          }
          if (err.retryable && attempt < Math.min(1, retryDelays.length)) {
            await sleep(retryDelays[attempt]);
            continue;
          }
          if (hasMoreCandidates) break;
          throw err;
        }

        const netErr = new AiError(
          'Gagal terhubung ke server Google Gemini. Periksa koneksi internet Anda.',
          'NETWORK_ERROR',
          true
        );
        lastError = netErr;
        if (attempt < Math.min(1, retryDelays.length)) {
          await sleep(retryDelays[attempt]);
          continue;
        }
        throw netErr;
      }
    }
  }

  throw lastError || new AiError('Tidak ada model Gemini aktif yang merespons saat ini.', 'NO_ACTIVE_MODEL', false);
}

async function callGeminiJson(options) {
  const res = await callGemini({ ...options, expectJson: true });
  try {
    return parseAiJson(res.text);
  } catch {
    if (options.onStatus) {
      options.onStatus('Memperbaiki struktur format JSON dan rumus LaTeX...');
    }
    const repairPrompt = `Perbaiki teks berikut menjadi satu objek JSON murni yang 100% valid tanpa mengubah isi fakta atau rumus. Pastikan setiap backslash LaTeX di-escape ganda (\\\\).\n\nTEKS RUSAK:\n${res.text.slice(0, 28000)}`;
    const repaired = await callGemini({
      systemInstruction: 'Anda memperbaiki JSON rusak menjadi JSON murni yang valid tanpa teks tambahan.',
      contents: [{ role: 'user', parts: [{ text: repairPrompt }] }],
      expectJson: true,
      temperature: 0.05,
      maxOutputTokens: 8192,
      overrideKey: options.overrideKey,
      overrideModel: res.usedModel
    });
    return parseAiJson(repaired.text);
  }
}

/* ==========================================================================
   NATIVE MULTIMODAL DOCUMENT RESOLVER (PDF <= 14 MB & IMAGE DIRECT INLINE)
   ========================================================================== */
async function resolveDocumentBlob(doc, blobPrefix = 'documents') {
  if (!doc) return null;
  if (doc.fileBlob instanceof Blob) return doc.fileBlob;
  if (doc.id) {
    const localBlob = await getLocalBlob(`${blobPrefix}:${doc.id}`);
    if (localBlob instanceof Blob) {
      doc.fileBlob = localBlob;
      return localBlob;
    }
  }
  return null;
}

async function buildDocumentMultimodalParts(doc, blobPrefix = 'documents', textBudget = 48000) {
  if (!doc) return { parts: [], textOnlyParts: [], hasNativePart: false, hasText: false };

  const blob = await resolveDocumentBlob(doc, blobPrefix);
  let nativePart = null;
  if (blob) {
    try {
      nativePart = await prepareNativeMultimodalPart({ fileBlob: blob, fileType: doc.fileType });
    } catch {
      nativePart = null;
    }
  }

  const textContent = String(doc.extractedText || '').trim();
  const textOnlyParts = textContent ? [{ text: smartTrimText(textContent, textBudget) }] : [];

  if (nativePart) {
    const parts = [nativePart];
    if (textContent) {
      parts.push({
        text: `Catatan teks hasil ekstraksi cepat (opsional, prioritaskan pembacaan visual langsung pada berkas asli di atas):\n${smartTrimText(textContent, Math.min(18000, textBudget))}`
      });
    }
    return { parts, textOnlyParts, hasNativePart: true, hasText: Boolean(textContent) };
  }

  if (textContent) {
    return {
      parts: textOnlyParts,
      textOnlyParts,
      hasNativePart: false,
      hasText: true
    };
  }

  return { parts: [], textOnlyParts: [], hasNativePart: false, hasText: false };
}

function smartTrimText(text, maxChars = 42000) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;

  const headChars = Math.floor(maxChars * 0.72);
  const tailChars = Math.floor(maxChars * 0.25);
  return `${clean.slice(0, headChars)}\n\n[... sebagian teks tengah dipersingkat agar sesuai batas kapasitas ...]\n\n${clean.slice(-tailChars)}`;
}

function buildCompactSummaryContext(doc) {
  if (!doc || !doc.summary) return '';
  const s = doc.summary;
  const lines = [`Judul Dokumen: ${doc.title}`];
  if (s.executiveSummary) lines.push(`Ringkasan: ${s.executiveSummary}`);
  if (Array.isArray(s.keyConcepts) && s.keyConcepts.length) {
    lines.push('Konsep Inti:');
    s.keyConcepts.forEach((c) => lines.push(`- ${c.title}: ${c.explanation} ${c.citation || ''}`));
  }
  if (Array.isArray(s.formulas) && s.formulas.length) {
    lines.push('Rumus Penting:');
    s.formulas.forEach((f) => lines.push(`- ${f.name}: ${f.expression} (${f.notes || ''}) ${f.citation || ''}`));
  }
  return lines.join('\n');
}

function buildPinnedNoteDirective(pinnedNote) {
  const clean = String(pinnedNote || '').trim();
  if (!clean) return '';
  return `\n\nPENEKANAN KHUSUS DARI GURU / CATATAN PRIBADI PENGGUNA (PRIORITAS TINGGI):\n"${clean}"\nWajib perhatikan dan prioritaskan penekanan dari catatan pribadi ini dalam penjelasan maupun pemilihan fokus soal.`;
}

/* ==========================================================================
   1. TEST GEMINI API CONNECTION (CEPAT, 512 TOKEN, FAST FAILOVER)
   ========================================================================== */
export async function testApiConnection(overridePersonalKey = null, overrideModel = '') {
  const keyArg = overridePersonalKey === null ? null : sanitizePersonalApiKey(overridePersonalKey);
  const liveModels = await fetchAvailableGeminiModels(keyArg, { force: true });

  const requestedModel = sanitizeGeminiModelId(
    overrideModel || getGeminiSettings().model,
    DEFAULT_PRIMARY_MODEL
  );

  const startModel = liveModels.length > 0 && !liveModels.includes(requestedModel)
    ? liveModels[0]
    : requestedModel;

  const res = await callGemini({
    overrideKey: keyArg,
    overrideModel: startModel,
    systemInstruction: 'Balas sangat singkat.',
    contents: [{ role: 'user', parts: [{ text: 'Balas hanya dengan kata: OK' }] }],
    expectJson: false,
    temperature: 0,
    maxOutputTokens: 512,
    timeoutMs: FAST_TIMEOUT_MS,
    maxModelAttempts: 4,
    retryDelays: []
  });

  const bestFallback = liveModels.find((m) => m !== res.usedModel && m.includes('flash')) ||
    liveModels.find((m) => m !== res.usedModel) ||
    DEFAULT_FALLBACK_MODEL;

  const settingsPatch = {
    model: res.usedModel,
    fallbackModel: bestFallback,
    discoveredModels: liveModels.length > 0 ? liveModels : [res.usedModel]
  };
  if (keyArg !== null) {
    settingsPatch.apiKey = keyArg;
  }
  saveGeminiSettings(settingsPatch);

  return {
    ok: true,
    model: res.usedModel,
    fallbackModel: bestFallback,
    discoveredModels: liveModels.length > 0 ? liveModels : [res.usedModel],
    routeLabel: res.routeLabel,
    latencyMs: res.latencyMs,
    reply: res.text
  };
}

/* ==========================================================================
   2. STRUCTURED SUMMARY GENERATOR (NATIVE MULTIMODAL PDF / IMAGE + CLOUD NOTES)
   ========================================================================== */
function normalizeSummaryResult(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    executiveSummary: String(obj.executiveSummary || 'Ringkasan tidak tersedia.'),
    subtopics: Array.isArray(obj.subtopics) ? obj.subtopics.map(String) : [],
    keyConcepts: Array.isArray(obj.keyConcepts)
      ? obj.keyConcepts.map((c) => ({
          title: String(c?.title || 'Konsep Inti'),
          explanation: String(c?.explanation || ''),
          citation: String(c?.citation || '[Dokumen]')
        }))
      : [],
    formulas: Array.isArray(obj.formulas)
      ? obj.formulas.map((f) => ({
          name: String(f?.name || 'Rumus / Definisi'),
          expression: String(f?.expression || ''),
          notes: String(f?.notes || ''),
          citation: String(f?.citation || '[Dokumen]')
        }))
      : [],
    pitfalls: Array.isArray(obj.pitfalls)
      ? obj.pitfalls.map((p) => ({
          mistake: String(p?.mistake || ''),
          correction: String(p?.correction || ''),
          citation: String(p?.citation || '[Dokumen]')
        }))
      : [],
    extractedNotes: String(obj.extractedNotes || '').trim()
  };
}

export async function generateDocumentSummary(doc, onProgress = null) {
  if (onProgress) {
    onProgress('Menyiapkan berkas dokumen untuk pembacaan Native Multimodal Gemini...');
  }

  const { parts, textOnlyParts, hasNativePart, hasText } = await buildDocumentMultimodalParts(doc, 'documents', 56000);

  if (!hasNativePart && !hasText) {
    if (doc.fileType === 'pdf' && Number(doc.fileSize || 0) > MAX_NATIVE_PDF_BYTES) {
      throw new AiError(
        `Ukuran PDF (${formatFileSize(doc.fileSize)}) melebihi 14 MB dan tidak memiliki teks yang dapat diekstrak. Kompres PDF di bawah 14 MB lalu unggah ulang.`,
        'PDF_TOO_LARGE',
        false
      );
    }
    throw new AiError(
      'Berkas asli tidak ditemukan di perangkat ini dan catatan teks belum tersedia. Unggah ulang berkas PDF atau gambar tersebut untuk memproses rangkuman.',
      'MISSING_LOCAL_BLOB',
      false
    );
  }

  if (onProgress) {
    onProgress(
      hasNativePart
        ? 'Membaca halaman, tabel, grafik, dan rumus secara Native Multimodal dengan Gemini...'
        : 'Menyusun rangkuman terstruktur, rumus sains, dan sitasi...'
    );
  }

  const needsVisualNotes = Boolean(doc.isVisualPdf) || !hasText || (doc.extractedText || '').length < 160;
  const visualNotesRule = needsVisualNotes
    ? `- extractedNotes: WAJIB isi catatan inti terstruktur per halaman/gambar (diawali [Hal. 1], [Hal. 2], atau [Gambar]) yang merangkum seluruh teks penting, tabel, angka, dan rumus LaTeX/mhchem dari berkas visual ini agar tersimpan permanen sebagai konteks lintas perangkat.`
    : `- extractedNotes: boleh dikosongkan "" jika teks dokumen sudah utuh.`;

  const promptText = `
TUGAS:
Analisis dokumen belajar "${doc.title}" (${(doc.fileType || 'FILE').toUpperCase()}) secara menyeluruh, termasuk seluruh isi halaman, tabel, diagram, rumus Matematika/Fisika, dan reaksi Kimia, lalu hasilkan rangkuman belajar terstruktur dalam format JSON.

Instruksi spesifik:
- executiveSummary: ringkasan padat 1 sampai 2 paragraf yang mencakup inti seluruh dokumen beserta sitasinya.
- subtopics: daftar 3 sampai 8 nama sub-bab/topik spesifik yang dibahas di dokumen (selaras dengan judul pada keyConcepts agar mudah dinavigasi).
- keyConcepts: 4 sampai 10 konsep utama beserta penjelasan runtut dan sitasi tepat (misalnya "[Hal. 3]", "[Slide 5]", "[Bagian 2]", atau "[Gambar]").
- formulas: daftar seluruh rumus matematika, fisika, reaksi kimia, definisi formal, atau algoritma penting yang muncul. Jika materi non-eksakta, isi dengan definisi atau aturan kunci penting. Tulis rumus dengan LaTeX ($...$ / $$...$$) dan kimia dengan $\\ce{...}$.
- pitfalls: 3 sampai 5 poin rawan salah yang sering mengecoh pelajar saat ujian pada materi ini beserta koreksinya dan sitasi.
${visualNotesRule}

WAJIB kembalikan objek JSON dengan struktur persis berikut:
{
  "executiveSummary": "string",
  "subtopics": ["string"],
  "keyConcepts": [{ "title": "string", "explanation": "string", "citation": "[Hal. 1]" }],
  "formulas": [{ "name": "string", "expression": "$$...$$", "notes": "string", "citation": "[Hal. 1]" }],
  "pitfalls": [{ "mistake": "string", "correction": "string", "citation": "[Hal. 1]" }],
  "extractedNotes": "string"
}
`.trim();

  let parsed = null;
  try {
    parsed = await callGeminiJson({
      systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut berbasis Google Gemini Native Multimodal yang menyusun rangkuman super akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      contents: [{ role: 'user', parts: [...parts, { text: promptText }] }],
      temperature: 0.2,
      maxOutputTokens: 8192,
      onStatus: onProgress
    });
  } catch (err) {
    if (hasNativePart && textOnlyParts.length > 0 && ['BAD_REQUEST', 'PAYLOAD_TOO_LARGE'].includes(err?.code)) {
      if (onProgress) onProgress('Beralih otomatis ke mode teks terstruktur dokumen...');
      parsed = await callGeminiJson({
        systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut yang menyusun rangkuman super akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
        contents: [{ role: 'user', parts: [...textOnlyParts, { text: promptText }] }],
        temperature: 0.2,
        maxOutputTokens: 8192,
        onStatus: onProgress
      });
    } else {
      throw err;
    }
  }

  const normalized = normalizeSummaryResult(parsed);

  if (normalized.extractedNotes && (!doc.extractedText || doc.extractedText.trim().length < 120)) {
    doc.extractedText = normalized.extractedNotes;
  }

  return normalized;
}

/* ==========================================================================
   3. QUIZ & EXAM QUESTION GENERATOR (MULTIMODAL + KISI-KISI + PINNED NOTE)
   ========================================================================== */
function normalizeMcqAnswer(options, rawAnswer) {
  const ans = String(rawAnswer || '').trim();
  if (!Array.isArray(options) || options.length === 0) return ans;
  if (options.includes(ans)) return ans;

  const letterMatch = ans.match(/^([A-Ea-e])[\.\)\:\s]?$/);
  if (letterMatch) {
    const idx = letterMatch[1].toUpperCase().charCodeAt(0) - 65;
    if (options[idx]) return options[idx];
  }

  const strippedAns = ans.replace(/^[A-Ea-e][\.\)\:\-]\s*/, '').trim();
  const matched = options.find((opt) => opt.trim().toLowerCase() === strippedAns.toLowerCase());
  return matched || options[0];
}

function normalizeQuizList(parsed, fallbackTitle, fallbackIndicatorNumber = '') {
  const questions = Array.isArray(parsed?.questions)
    ? parsed.questions
    : Array.isArray(parsed)
      ? parsed
      : [];

  return questions.map((q, idx) => {
    const type = q?.type === 'essay' ? 'essay' : 'mcq';
    const options = type === 'mcq' && Array.isArray(q?.options)
      ? q.options.map((o) => String(o || '').replace(/^[A-Ea-e][\.\)\:\-]\s*/, '').trim()).filter(Boolean)
      : [];
    const correctAnswer = type === 'mcq'
      ? normalizeMcqAnswer(options, q?.correctAnswer)
      : String(q?.correctAnswer || '');

    return {
      id: `q_${Date.now()}_${idx}`,
      type,
      topic: String(q?.topic || 'Konsep Umum'),
      indicatorNumber: String(q?.indicatorNumber || fallbackIndicatorNumber || '').trim(),
      question: String(q?.question || ''),
      options,
      correctAnswer,
      explanation: String(q?.explanation || ''),
      citation: String(q?.citation || '[Dokumen]'),
      sourceDocTitle: String(q?.sourceDocTitle || fallbackTitle || 'Dokumen')
    };
  });
}

function buildKisiBenchmarkPrompt(config) {
  const blocks = [];

  if (config.focusIndicator) {
    const ind = config.focusIndicator;
    blocks.push(
      `FOKUS KHUSUS 1 INDIKATOR KISI-KISI (WAJIB):\nSemua soal HARUS menguji khusus Indikator No. ${ind.nomor} (${ind.bab}): "${ind.indikator}"${ind.levelKognitif ? ` | Level: ${ind.levelKognitif}` : ''}${ind.bentukSoal ? ` | Bentuk: ${ind.bentukSoal}` : ''}.\nIsi field "indicatorNumber" dengan "${ind.nomor}" dan "topic" dengan "No. ${ind.nomor}: ${ind.bab}".`
    );
  } else if (Array.isArray(config.kisiIndicators) && config.kisiIndicators.length > 0) {
    const listText = config.kisiIndicators
      .slice(0, 40)
      .map(
        (ind) =>
          `- No. ${ind.nomor} (${ind.bab}${ind.levelKognitif ? `, ${ind.levelKognitif}` : ''}${ind.bentukSoal ? `, ${ind.bentukSoal}` : ''}): ${ind.indikator}`
      )
      .join('\n');
    blocks.push(
      `PATOKAN KISI-KISI UJIAN AKTIF (${config.examPackTitle || 'Paket Ujian'}):\n${listText}\nInstruksi: Susun gaya soal, kedalaman analisis (C2/C3/C4/HOTS), dan distribusi materi mengikuti daftar indikator kisi-kisi di atas. Pada setiap soal, wajib isi field "indicatorNumber" dengan nomor indikator kisi-kisi yang diuji dan isi "topic" dengan format "No. <nomor>: <Bab/Topik>".`
    );
  }

  if (config.focusTopic) {
    blocks.push(
      `FOKUS KHUSUS SUB-BAB / TOPIK (WAJIB):\nSemua soal HARUS terfokus hanya pada sub-bab/topik: "${config.focusTopic}". Jangan menyimpang ke sub-bab lain.`
    );
  }

  if (config.pinnedNote) {
    blocks.push(buildPinnedNoteDirective(config.pinnedNote));
  }

  return blocks.length ? `\n\n${blocks.join('\n\n')}` : '';
}

export async function generateQuizQuestions(docs, config = {}) {
  const docList = Array.isArray(docs) ? docs.filter(Boolean) : docs ? [docs] : [];
  const fallbackTitle = config.examPackTitle || docList[0]?.title || 'Materi Ujian';
  const fallbackIndNum = config.focusIndicator?.nomor || '';

  const userParts = [];
  if (config.examMappedContext) {
    userParts.push({
      text: `=== RANGKUMAN HASIL PEMETAAN KISI-KISI ===\n${smartTrimText(config.examMappedContext, 22000)}`
    });
  }

  const remainingBudget = Math.max(8000, 32000 - (config.examMappedContext ? 12000 : 0));
  const perDocChars = docList.length > 0 ? Math.max(3500, Math.floor(remainingBudget / docList.length)) : 0;
  let attachedNativeCount = 0;

  for (const doc of docList) {
    const compactSummary = buildCompactSummaryContext(doc);
    const prefix = doc.examPackId ? 'examSources' : 'documents';
    const docText = String(doc.extractedText || '').trim();

    if (!docText && attachedNativeCount < 2) {
      const blob = await resolveDocumentBlob(doc, prefix);
      const nativePart = blob ? await prepareNativeMultimodalPart({ fileBlob: blob, fileType: doc.fileType }) : null;
      if (nativePart) {
        attachedNativeCount += 1;
        userParts.push({ text: `=== SUMBER VISUAL DOKUMEN: ${doc.title || doc.fileName} ===` });
        userParts.push(nativePart);
      }
    }

    if (compactSummary || docText) {
      userParts.push({
        text: `=== SUMBER DOKUMEN: ${doc.title || doc.fileName} ===\n${compactSummary}\n${smartTrimText(docText, perDocChars)}`
      });
    }
  }

  const typeDirective = config.questionType === 'mcq'
    ? 'Semua soal WAJIB bertipe "mcq" (pilihan ganda 4 opsi).'
    : config.questionType === 'essay'
      ? 'Semua soal WAJIB bertipe "essay" (isian/uraian singkat, array options dikosongkan []).'
      : 'Buat campuran proporsional sekitar 70% "mcq" dan 30% "essay".';

  const kisiDirective = buildKisiBenchmarkPrompt(config);

  const promptText = `
TUGAS:
Buat tepat ${config.count || 10} soal evaluasi belajar berdasarkan sumber materi di atas.
- Tingkat kesulitan: ${config.difficulty || 'Standar UAS'}.
- Aturan tipe soal: ${typeDirective}
- Untuk soal "mcq": array "options" harus berisi tepat 4 teks pilihan jawaban (tanpa huruf A./B. di depan), dan "correctAnswer" harus sama persis dengan salah satu isi teks di array "options".
- Untuk soal "essay": array "options" harus [] (kosong), dan "correctAnswer" berisi kunci jawaban lengkap dan ringkas.
- Field "topic" wajib berisi nama sub-bab/topik spesifik.
- Field "indicatorNumber" diisi nomor indikator kisi-kisi (kosongkan "" jika tidak menggunakan kisi-kisi).
- Field "explanation" wajib menjelaskan langkah penyelesaian konkret dan kenapa opsi lain salah.
- Field "citation" wajib menyertakan referensi sumber seperti "[Hal. 2]" atau "[Nama File • Hal. 4]".
- Field "sourceDocTitle" wajib diisi nama dokumen sumber soal tersebut.${kisiDirective}

WAJIB kembalikan objek JSON dengan format:
{
  "questions": [
    {
      "type": "mcq",
      "topic": "Nama Sub-bab atau No. 1: Bab",
      "indicatorNumber": "1",
      "question": "Teks soal",
      "options": ["Opsi 1", "Opsi 2", "Opsi 3", "Opsi 4"],
      "correctAnswer": "Opsi 1",
      "explanation": "Pembahasan lengkap",
      "citation": "[Hal. 2]",
      "sourceDocTitle": "${fallbackTitle}"
    }
  ]
}
`.trim();

  userParts.push({ text: promptText });

  const parsed = await callGeminiJson({
    systemInstruction: `Anda adalah pembuat soal ujian profesional dengan ketelitian matematis dan ilmiah tinggi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    contents: [{ role: 'user', parts: userParts }],
    temperature: 0.3,
    maxOutputTokens: 8192
  });

  return normalizeQuizList(parsed, fallbackTitle, fallbackIndNum);
}

/* ==========================================================================
   4. ESSAY AUTO-GRADER
   ========================================================================== */
export async function evaluateEssayAnswer(questionObj, userAnswer) {
  const prompt = `
Nilai jawaban esai pelajar berikut secara adil, objektif, dan presisi.
Soal: ${questionObj.question}
Kunci Jawaban Referensi: ${questionObj.correctAnswer}
Pembahasan: ${questionObj.explanation}
Jawaban Pelajar: ${userAnswer}

Aturan penilaian:
- score: bilangan bulat 0 sampai 100.
- isCorrect: true jika score >= 70, false jika score < 70.
- feedback: umpan balik spesifik bagian yang sudah tepat dan bagian yang kurang.
- mistakeAnalysis: jika score < 70, jelaskan secara konkret kekeliruan konsep/hitung pelajar dan langkah meluruskannya. Jika score >= 70, tulis catatan penguatan singkat.

WAJIB kembalikan objek JSON persis:
{
  "score": 85,
  "isCorrect": true,
  "feedback": "string",
  "mistakeAnalysis": "string"
}
`.trim();

  const raw = await callGeminiJson({
    systemInstruction: `Anda adalah penilai esai akademis yang teliti terhadap konsep, satuan, dan langkah matematis.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    temperature: 0.15,
    maxOutputTokens: 1600
  });

  const score = Math.max(0, Math.min(100, Math.round(Number(raw?.score || 0))));
  return {
    score,
    isCorrect: typeof raw?.isCorrect === 'boolean' ? raw.isCorrect : score >= 70,
    feedback: String(raw?.feedback || 'Evaluasi selesai.'),
    mistakeAnalysis: String(raw?.mistakeAnalysis || raw?.feedback || '')
  };
}

/* ==========================================================================
   5. FLASHCARDS EXTRACTOR
   ========================================================================== */
export async function generateFlashcards(doc, existingFronts = []) {
  const compactSummary = buildCompactSummaryContext(doc);
  const { parts } = await buildDocumentMultimodalParts(doc, 'documents', 28000);

  const avoidText = existingFronts.length
    ? `\nHindari mengulang pertanyaan yang sudah ada ini:\n- ${existingFronts.slice(0, 25).join('\n- ')}`
    : '';

  const promptText = `
${compactSummary}

TUGAS:
Ekstrak 8 sampai 12 flashcard belajar bernilai tinggi dari dokumen ini (definisi inti, rumus matematika/fisika, reaksi kimia, perbedaan konsep, atau kasus khusus).
- front: pertanyaan singkat dan tajam atau nama istilah/hukum.
- back: jawaban padat, akurat, rumus dalam LaTeX ($...$ / $$...$$) atau kimia ($\\ce{...}$).
- citation: sumber singkat tanpa kurung siku berlebihan, contoh "Hal. 5" atau "Slide 3".${avoidText}

WAJIB kembalikan objek JSON persis:
{
  "cards": [
    { "front": "Pertanyaan singkat", "back": "Jawaban padat dengan LaTeX bila perlu", "citation": "Hal. 3" }
  ]
}
`.trim();

  const parsed = await callGeminiJson({
    systemInstruction: `Anda merancang kartu Spaced Repetition (Active Recall) yang ringkas dan akurat.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    contents: [{ role: 'user', parts: [...parts, { text: promptText }] }],
    temperature: 0.3,
    maxOutputTokens: 4096
  });

  const cards = Array.isArray(parsed?.cards) ? parsed.cards : [];
  return cards
    .map((c) => ({
      front: String(c?.front || ''),
      back: String(c?.back || ''),
      citation: String(c?.citation || '')
    }))
    .filter((c) => c.front && c.back);
}

/* ==========================================================================
   6. AI TUTOR CHATBOX (DIRECT / SOCRATIC / FEYNMAN + NATIVE VISION + PINNED NOTE)
   ========================================================================== */
function getTutorSystemPrompt(mode, doc, pinnedNote = '', examPackContext = '') {
  const modeInstructions = {
    direct: `MODE DIRECT (JAWABAN LANGSUNG):
- Jawab pertanyaan pelajar secara langsung, sistematis, dan tuntas.
- Sertakan langkah pengerjaan bertahap bila berupa soal hitungan atau penalaran.
- Rujuk bukti langsung dari dokumen menggunakan badge sitasi seperti [Hal. X], [Slide X], atau [Nama File • Hal. X].`,

    socratic: `MODE SOCRATIC (PANDUAN BERTANYA):
- DILARANG memberikan jawaban akhir secara langsung pada giliran pertama maupun selama pelajar belum menyimpulkannya sendiri.
- Pandu pelajar menemukan jawaban melalui 1 sampai 2 pertanyaan pemantik bertahap yang mengacu pada konsep di materi aktif.
- Jika pelajar sudah menjawab sebagian dengan benar, apresiasi bagian tepatnya lalu ajukan langkah logis berikutnya. Hanya konfirmasi jawaban akhir setelah pelajar merumuskannya sendiri.`,

    feynman: `MODE FEYNMAN (EVALUATOR PEMAHAMAN):
- Pelajar sedang mencoba menjelaskan konsep dengan bahasanya sendiri.
- Berikan skor akurasi pemahaman secara eksplisit dalam rentang 0% sampai 100% (contoh: **Skor Pemahaman: 78%**).
- Tulis tiga bagian terstruktur singkat:
  1. **Poin yang Sudah Tepat**: konsep yang dijelaskan akurat oleh pelajar.
  2. **Celah atau Miskonsepsi**: bagian yang keliru, kurang presisi, atau terlewat dibandingkan materi sumber (sertakan sitasi).
  3. **Saran Penyempurnaan**: satu cara memperbaiki penjelasan agar utuh dan tajam.
- Jika pesan pelajar belum berupa penjelasan konsep, mintalah pelajar menjelaskan konsep tersebut terlebih dahulu dengan bahasanya sendiri dalam 2 sampai 4 kalimat.`
  };

  const contextBlock = examPackContext
    ? `KONTEKS PAKET PERSIAPAN UJIAN (KISI-KISI AKTIF):\n${smartTrimText(examPackContext, 18000)}`
    : buildCompactSummaryContext(doc) ||
      'Belum ada dokumen yang dipilih. Jawab secara akurat sesuai kaidah ilmiah sambil menyarankan pengguna mengunggah dokumen atau paket kisi-kisi untuk sitasi spesifik.';

  const noteBlock = buildPinnedNoteDirective(pinnedNote || doc?.pinnedNote || '');

  return `
Anda adalah Tutor AI pribadi di Belajar Kapan.
${modeInstructions[mode] || modeInstructions.direct}

${SCIENCE_FORMAT_RULES}

${contextBlock}${noteBlock}
`.trim();
}

export async function sendTutorMessage({
  doc,
  history = [],
  userMessage,
  mode = 'direct',
  quotedText = '',
  attachedImage = null,
  pinnedNote = '',
  examPackContext = ''
}) {
  const finalPrompt = quotedText
    ? `[Kutipan yang diblok pengguna dari rangkuman:\n"${quotedText}"]\n\nPertanyaan pengguna: ${userMessage}`
    : userMessage;

  const contents = [];

  if (doc && !examPackContext) {
    const readyText = String(doc.extractedText || '').trim();
    if (readyText) {
      contents.push({
        role: 'user',
        parts: [{ text: `Referensi dokumen utama (${doc.title}):\n${smartTrimText(readyText, 18000)}` }]
      });
      contents.push({
        role: 'model',
        parts: [{ text: 'Dokumen referensi telah diterima. Saya siap membantu sesuai mode belajar yang dipilih.' }]
      });
    } else if (doc.fileType === 'image' || doc.fileType === 'pdf') {
      const blob = await resolveDocumentBlob(doc, 'documents');
      const nativePart = blob ? await prepareNativeMultimodalPart({ fileBlob: blob, fileType: doc.fileType }) : null;
      if (nativePart) {
        contents.push({
          role: 'user',
          parts: [nativePart, { text: `Ini adalah dokumen referensi utama (${doc.title}).` }]
        });
        contents.push({
          role: 'model',
          parts: [{ text: 'Berkas referensi telah diterima. Silakan ajukan pertanyaan Anda.' }]
        });
      }
    }
  }

  const recentHistory = history.slice(-10);
  for (const msg of recentHistory) {
    const role = msg.role === 'user' ? 'user' : 'model';
    const textBody = msg.quotedText
      ? `[Kutipan materi: "${msg.quotedText}"]\n${msg.content}`
      : msg.content;
    if (String(textBody || '').trim()) {
      contents.push({ role, parts: [{ text: String(textBody) }] });
    }
  }

  const currentParts = [];
  if (attachedImage && attachedImage.base64 && attachedImage.mimeType) {
    currentParts.push({
      inlineData: {
        mimeType: attachedImage.mimeType,
        data: attachedImage.base64
      }
    });
  }
  currentParts.push({ text: finalPrompt });
  contents.push({ role: 'user', parts: currentParts });

  const res = await callGemini({
    systemInstruction: getTutorSystemPrompt(mode, doc, pinnedNote, examPackContext),
    contents,
    expectJson: false,
    temperature: mode === 'feynman' ? 0.3 : 0.45,
    maxOutputTokens: 3200
  });

  return res.text;
}

/* ==========================================================================
   7. EXAM PREP 3-STAGE SEPARATE SCANNING PIPELINE (NATIVE MULTIMODAL GEMINI)
   ========================================================================== */
export async function extractKisiKisiStructure(kisiFileDoc, onProgress = null, packId = '') {
  if (onProgress) {
    onProgress('Menyiapkan file kisi-kisi untuk pemindaian Native Multimodal Gemini...');
  }

  const blob = kisiFileDoc.fileBlob instanceof Blob
    ? kisiFileDoc.fileBlob
    : packId
      ? await getLocalBlob(`kisi:${packId}`)
      : null;

  if (blob) kisiFileDoc.fileBlob = blob;

  const nativePart = blob ? await prepareNativeMultimodalPart({ fileBlob: blob, fileType: kisiFileDoc.fileType }) : null;
  const textContent = String(kisiFileDoc.extractedText || '').trim();

  if (!nativePart && !textContent) {
    throw new AiError(
      'Isi file kisi-kisi tidak ditemukan. Pilih ulang file kisi-kisi (PDF, Word, PPT, gambar tabel, atau teks) dari perangkat Anda.',
      'EMPTY_KISI',
      false
    );
  }

  const userParts = [];
  if (nativePart) userParts.push(nativePart);
  if (textContent) {
    userParts.push({
      text: `TEKS KISI-KISI (${kisiFileDoc.fileName || 'Kisi-Kisi'}):\n${smartTrimText(textContent, 36000)}`
    });
  }

  const promptText = `
TUGAS:
Pindai dokumen Kisi-Kisi Ujian "${kisiFileDoc.fileName || 'Kisi-Kisi'}" secara teliti (termasuk struktur tabel, nomor soal/indikator, dan rumus sains dalam LaTeX/mhchem).
Ekstrak SELURUH poin atau nomor indikator kisi-kisi ke dalam JSON terstruktur:
- nomor: nomor soal atau nomor urut indikator sesuai dokumen (misal "1", "2", "1-3", atau "A.1").
- bab: nama bab, materi pokok, atau kompetensi dasar.
- indikator: kalimat lengkap indikator pencapaian/soal sesuai kisi-kisi.
- levelKognitif: level kognitif bila tertera (misal "C2", "C3", "C4", "L2", "HOTS"), kosongkan "" bila tidak tercantum.
- bentukSoal: bentuk soal bila tertera (misal "Pilihan Ganda", "Esai", "PG Kompleks"), kosongkan "" bila tidak tercantum.
- kataKunci: 3 sampai 6 kata kunci inti untuk pencocokan materi pendukung.
Jangan melewatkan nomor indikator dan jangan mengarang indikator yang tidak tertulis pada kisi-kisi.

WAJIB kembalikan objek JSON persis:
{
  "indicators": [
    {
      "nomor": "1",
      "bab": "Nama Bab",
      "indikator": "Kalimat lengkap indikator kisi-kisi",
      "levelKognitif": "C3",
      "bentukSoal": "Pilihan Ganda",
      "kataKunci": ["kata1", "kata2", "kata3"]
    }
  ]
}
`.trim();

  userParts.push({ text: promptText });

  const parsed = await callGeminiJson({
    systemInstruction: `Anda adalah ekstraktor dokumen kisi-kisi ujian berbasis Google Gemini Native Multimodal yang sangat presisi dan jujur.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    contents: [{ role: 'user', parts: userParts }],
    temperature: 0.15,
    maxOutputTokens: 8192,
    onStatus: onProgress
  });

  const list = Array.isArray(parsed?.indicators) ? parsed.indicators : [];

  return list
    .map((item, idx) => ({
      id: `ind_${Date.now()}_${idx}`,
      nomor: String(item?.nomor || idx + 1).trim(),
      bab: String(item?.bab || 'Materi Ujian').trim(),
      indikator: String(item?.indikator || '').trim(),
      levelKognitif: String(item?.levelKognitif || '').trim(),
      bentukSoal: String(item?.bentukSoal || '').trim(),
      kataKunci: Array.isArray(item?.kataKunci) ? item.kataKunci.map((k) => String(k).trim()).filter(Boolean) : [],
      mastered: false,
      coverageStatus: 'missing',
      mappedSummary: '',
      sourceFiles: []
    }))
    .filter((ind) => ind.indikator.length > 0);
}

export async function scanSingleSourceAgainstIndicators(sourceDoc, indicators, onProgress = null) {
  const safeFileName = sourceDoc.fileName || sourceDoc.title || 'Dokumen';
  const { parts, hasNativePart, hasText } = await buildDocumentMultimodalParts(sourceDoc, 'examSources', 48000);

  if (!hasNativePart && !hasText) {
    throw new AiError(
      `Berkas asli "${safeFileName}" tidak tersedia di perangkat ini dan teks ekstraksinya kosong. Hapus lalu unggah ulang file ini untuk memindai ulang.`,
      'MISSING_SOURCE_BLOB',
      false
    );
  }

  const compactIndicators = indicators.map((ind) => ({
    indicatorId: ind.id,
    nomor: ind.nomor,
    bab: ind.bab,
    indikator: ind.indikator,
    kataKunci: ind.kataKunci || []
  }));

  const validIds = new Set(indicators.map((i) => i.id));
  const nomorToId = new Map(indicators.map((i) => [String(i.nomor).trim().toLowerCase(), i.id]));

  const promptText = `
DAFTAR INDIKATOR KISI-KISI (FILTER EKSTRAKSI UNTUK FILE "${safeFileName}"):
${JSON.stringify(compactIndicators)}

ATURAN KETAT ANTI-HALUSINASI:
1. Baca berkas materi "${safeFileName}" di atas (termasuk tabel, grafik, gambar, dan rumus sains) secara menyeluruh.
2. Cari dan ekstrak HANYA konsep, definisi, rumus matematika/fisika ($...$ / $$...$$), reaksi kimia ($\\ce{...}$), contoh kasus, dan fakta yang BENAR-BENAR ADA di dalam dokumen "${safeFileName}".
3. DILARANG mengarang atau mengisi indikator yang materinya tidak dibahas di dokumen ini. Jika tidak ada yang cocok, kembalikan { "findings": [] }.
4. Field "depth" diisi "complete" jika dokumen membahas indikator secara memadai, atau "partial" jika hanya menyinggung sebagian.
5. Field "citation" WAJIB menyertakan nama file dan lokasi persis, contoh: "[${safeFileName} • Hal. 4]" atau "[${safeFileName} • Slide 6]" atau "[${safeFileName}]".

WAJIB kembalikan objek JSON persis:
{
  "findings": [
    {
      "indicatorId": "ind_...",
      "nomor": "1",
      "depth": "complete",
      "content": "Penjelasan padat fakta/konsep/rumus dari file ini beserta sitasi [${safeFileName} • Hal. 2]",
      "formulas": ["$$F = m \\\\cdot a$$"],
      "citation": "[${safeFileName} • Hal. 2]"
    }
  ]
}
`.trim();

  const parsed = await callGeminiJson({
    systemInstruction: `Anda adalah pemindai ekstraksi materi ujian Native Multimodal yang jujur dan ketat terhadap sumber dokumen.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    contents: [{ role: 'user', parts: [...parts, { text: promptText }] }],
    temperature: 0.15,
    maxOutputTokens: 8192,
    onStatus: onProgress
  });

  const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];
  const mergedByIndicator = new Map();

  rawFindings.forEach((f) => {
    let resolvedId = String(f?.indicatorId || '').trim();
    if (!validIds.has(resolvedId)) {
      const byNum = nomorToId.get(String(f?.nomor || '').trim().toLowerCase());
      if (byNum) resolvedId = byNum;
    }
    if (!validIds.has(resolvedId)) return;

    const content = String(f?.content || '').trim();
    if (!content) return;

    const findingObj = {
      indicatorId: resolvedId,
      nomor: String(f?.nomor || '').trim(),
      depth: f?.depth === 'partial' ? 'partial' : 'complete',
      content,
      formulas: Array.isArray(f?.formulas) ? f.formulas.map(String).filter(Boolean) : [],
      citation: String(f?.citation || `[${safeFileName}]`).trim(),
      sourceId: sourceDoc.id,
      sourceFileName: safeFileName
    };

    if (mergedByIndicator.has(resolvedId)) {
      const prev = mergedByIndicator.get(resolvedId);
      prev.depth = prev.depth === 'complete' || findingObj.depth === 'complete' ? 'complete' : 'partial';
      prev.content = `${prev.content}\n\n${findingObj.content}`;
      prev.formulas = [...new Set([...prev.formulas, ...findingObj.formulas])];
    } else {
      mergedByIndicator.set(resolvedId, findingObj);
    }
  });

  const finalFindings = Array.from(mergedByIndicator.values());
  if (!hasText && finalFindings.length > 0 && sourceDoc.id) {
    sourceDoc.extractedText = finalFindings
      .map((f) => `${f.citation}\n${f.content}`)
      .join('\n\n');
    try {
      await putItem('examSources', sourceDoc);
    } catch {
      // Abaikan kegagalan cache non-kritis
    }
  }

  return finalFindings;
}

function buildDeterministicFallbackSummary(findings) {
  if (!findings || findings.length === 0) return '';
  return findings
    .map((f) => {
      const formulaBlock = Array.isArray(f.formulas) && f.formulas.length
        ? `\n${f.formulas.map((fm) => `- ${fm}`).join('\n')}`
        : '';
      const cite = f.citation && !f.content.includes(f.citation) ? ` ${f.citation}` : '';
      return `**Sumber ${f.sourceFileName}:**\n${f.content}${cite}${formulaBlock}`;
    })
    .join('\n\n');
}

export async function synthesizeExamPackMap(indicators, allSources, onProgress = null) {
  const findingsByIndicator = new Map();
  indicators.forEach((ind) => findingsByIndicator.set(ind.id, []));

  allSources
    .filter((src) => src.scanStatus === 'done' && Array.isArray(src.extractedFindings))
    .forEach((src) => {
      src.extractedFindings.forEach((f) => {
        if (findingsByIndicator.has(f.indicatorId)) {
          findingsByIndicator.get(f.indicatorId).push({
            ...f,
            sourceFileName: f.sourceFileName || src.fileName || src.title
          });
        }
      });
    });

  const updatedIndicators = indicators.map((ind) => {
    const matches = findingsByIndicator.get(ind.id) || [];
    const sourceFiles = [...new Set(matches.map((m) => m.sourceFileName))];
    if (matches.length === 0) {
      return {
        ...ind,
        coverageStatus: 'missing',
        mappedSummary: '',
        sourceFiles: []
      };
    }
    const hasComplete = matches.some((m) => m.depth === 'complete');
    return {
      ...ind,
      coverageStatus: hasComplete ? 'covered' : 'partial',
      mappedSummary: buildDeterministicFallbackSummary(matches),
      sourceFiles
    };
  });

  const withFindings = updatedIndicators.filter((ind) => (findingsByIndicator.get(ind.id) || []).length > 0);
  const batchSize = 5;

  for (let i = 0; i < withFindings.length; i += batchSize) {
    const batch = withFindings.slice(i, i + batchSize);
    if (onProgress) {
      onProgress(`Menyusun rangkuman terpadu indikator ${i + 1} sampai ${Math.min(i + batchSize, withFindings.length)} dari ${withFindings.length}...`);
    }

    const batchPayload = batch.map((ind) => ({
      indicatorId: ind.id,
      nomor: ind.nomor,
      bab: ind.bab,
      indikator: ind.indikator,
      temuanLintasDokumen: (findingsByIndicator.get(ind.id) || []).map((f) => ({
        sumber: f.sourceFileName,
        depth: f.depth,
        sitasi: f.citation,
        isi: f.content,
        rumus: f.formulas || []
      }))
    }));

    const promptText = `
Gabungkan temuan lintas dokumen berikut menjadi Rangkuman Terpadu per Nomor Kisi-Kisi yang sangat jernih, sistematis, siap dipelajari untuk ujian, dan bebas duplikasi.
Data temuan hasil pemindaian:
${JSON.stringify(batchPayload)}

Aturan wajib:
1. Pertahankan seluruh rumus matematika/fisika ($...$ atau $$...$$), reaksi kimia ($\\ce{...}$), dan blok kode bila ada.
2. Wajib pertahankan badge sitasi lintas dokumen pada setiap poin penting, misalnya [Bab 2 VOC.pdf • Hal. 4] atau [Catatan Kelas.jpg].
3. Tentukan "coverageStatus":
   - "covered" jika materi sudah memadai untuk menjawab indikator kisi-kisi tersebut.
   - "partial" jika materi yang ditemukan masih sepotong atau kurang lengkap terhadap tuntutan indikator.
4. DILARANG menambah fakta baru yang tidak ada di data temuan.

WAJIB kembalikan objek JSON persis:
{
  "synthesized": [
    {
      "indicatorId": "ind_...",
      "coverageStatus": "covered",
      "mappedSummary": "Rangkuman terpadu Markdown + LaTeX + sitasi [Nama File • Hal. X]"
    }
  ]
}
`.trim();

    try {
      const parsed = await callGeminiJson({
        systemInstruction: `Anda menyintesis catatan ujian lintas dokumen secara presisi tanpa menambah fakta luar.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        temperature: 0.2,
        maxOutputTokens: 8192,
        onStatus: onProgress
      });

      const synthList = Array.isArray(parsed?.synthesized) ? parsed.synthesized : [];
      synthList.forEach((item) => {
        const target = updatedIndicators.find((ind) => ind.id === item.indicatorId);
        if (target && item.mappedSummary && String(item.mappedSummary).trim()) {
          target.mappedSummary = String(item.mappedSummary).trim();
          if (['covered', 'partial', 'missing'].includes(item.coverageStatus)) {
            target.coverageStatus = item.coverageStatus;
          }
        }
      });
    } catch {
      // Fallback aman: tetap pertahankan rangkuman terstruktur hasil pemindaian per file
    }
  }

  return updatedIndicators;
}
