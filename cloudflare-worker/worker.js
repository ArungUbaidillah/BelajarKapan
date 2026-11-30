/* ==========================================================================
   BELAJAR KAPAN: CLOUDFLARE WORKER FULL GEMINI PROXY (VERTEX AQ. & AI STUDIO)
   - Auto-Deteksi Backend berdasarkan format key:
     * Key berawalan "AQ."  -> Vertex AI Express Mode (aiplatform.googleapis.com)
     * Key berawalan "AIza" -> Google AI Studio (generativelanguage.googleapis.com)
   - Membaca secret: GEMINI_API_KEYS, GEMINI_API_KEY, VERTEX_API_KEYS, VERTEX_API_KEY
   - Multi-Key Auto-Rotation & Failover saat HTTP 429 / 503
   - Sanitasi ID model ke ASCII hyphen-minus '-'
   ========================================================================== */

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const ALLOWED_STATIC_ORIGINS = new Set([
  'https://arungubaidillah.github.io'
]);

const VERTEX_EXPRESS_MODELS = [
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash (Vertex Express)' },
  { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite (Vertex Express)' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro (Vertex Express)' }
];

function isOriginAllowed(origin) {
  if (!origin) return false;
  if (ALLOWED_STATIC_ORIGINS.has(origin)) return true;
  if (/^http:\/\/localhost(?::\d+)?$/i.test(origin)) return true;
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?$/i.test(origin)) return true;
  return false;
}

function buildCorsHeaders(origin) {
  const allowOrigin = isOriginAllowed(origin)
    ? origin
    : 'https://arungubaidillah.github.io';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    'Access-Control-Expose-Headers': 'Retry-After, X-Proxy-Model, X-Proxy-Key-Slot, X-Proxy-Backend',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function jsonResponse(data, status, corsHeaders, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      ...extraHeaders
    }
  });
}

function isVertexExpressKey(apiKey) {
  return /^AQ\./i.test(String(apiKey || '').trim());
}

function getConfiguredApiKeys(env) {
  const collected = [];
  const rawSources = [
    env?.GEMINI_API_KEYS,
    env?.GEMINI_API_KEY,
    env?.VERTEX_API_KEYS,
    env?.VERTEX_API_KEY
  ];

  rawSources.forEach((source) => {
    if (typeof source === 'string' && source.trim()) {
      source.split(/[,;\n\r]+/).forEach((raw) => {
        const clean = raw.trim();
        if (clean) collected.push(clean);
      });
    }
  });

  return [...new Set(collected)];
}

function sanitizeModelId(rawModel) {
  const normalized = String(rawModel || DEFAULT_GEMINI_MODEL)
    .trim()
    .replace(/^models\//i, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, '');

  if (!normalized || !/^gemini-[a-z0-9._-]+$/i.test(normalized)) {
    return DEFAULT_GEMINI_MODEL;
  }
  return normalized.toLowerCase();
}

function buildRotatedKeyOrder(keys) {
  if (keys.length <= 1) return keys.map((key, idx) => ({ key, slot: idx + 1 }));
  const start = Math.floor(Math.random() * keys.length);
  const rotated = [];
  for (let i = 0; i < keys.length; i += 1) {
    const idx = (start + i) % keys.length;
    rotated.push({ key: keys[idx], slot: idx + 1 });
  }
  return rotated;
}

function normalizePayloadForVertex(payload) {
  const cloned = { ...payload };
  if (Array.isArray(cloned.contents)) {
    cloned.contents = cloned.contents.map((entry) => ({
      role: entry?.role || 'user',
      parts: Array.isArray(entry?.parts) ? entry.parts : []
    }));
  }
  return cloned;
}

function buildUpstreamGenerateUrl(cleanModel, apiKey) {
  if (isVertexExpressKey(apiKey)) {
    return {
      backend: 'vertex-express',
      url: `${VERTEX_EXPRESS_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`
    };
  }
  return {
    backend: 'ai-studio',
    url: `${AI_STUDIO_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`
  };
}

async function handleListModels(keys, corsHeaders) {
  if (!keys.length) {
    return jsonResponse(
      { error: { message: 'Secret GEMINI_API_KEYS atau GEMINI_API_KEY belum dipasang di Cloudflare Worker.' } },
      500,
      corsHeaders
    );
  }

  // Jika hanya memakai kunci Vertex AI Express Mode (AQ.), kembalikan daftar model Vertex Gemini aktif
  const aiStudioKeys = keys.filter((k) => !isVertexExpressKey(k));
  if (!aiStudioKeys.length) {
    return jsonResponse(
      {
        ok: true,
        backend: 'vertex-express',
        keyCount: keys.length,
        count: VERTEX_EXPRESS_MODELS.length,
        models: VERTEX_EXPRESS_MODELS
      },
      200,
      corsHeaders,
      { 'X-Proxy-Backend': 'vertex-express' }
    );
  }

  const rotatedKeys = buildRotatedKeyOrder(aiStudioKeys);
  let lastStatus = 502;
  let lastBody = JSON.stringify({ error: { message: 'Gagal mengambil daftar model dari Google Gemini API.' } });

  for (let i = 0; i < rotatedKeys.length; i += 1) {
    const { key, slot } = rotatedKeys[i];
    const url = `${AI_STUDIO_BASE}/models?key=${encodeURIComponent(key)}`;

    try {
      const upstream = await fetch(url, { method: 'GET' });
      const text = await upstream.text();

      if (upstream.ok) {
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }

        const models = Array.isArray(parsed?.models)
          ? parsed.models
              .filter(
                (m) =>
                  typeof m?.name === 'string' &&
                  m.name.includes('gemini') &&
                  Array.isArray(m.supportedGenerationMethods) &&
                  m.supportedGenerationMethods.includes('generateContent')
              )
              .map((m) => ({
                id: m.name.replace(/^models\//, ''),
                displayName: m.displayName || m.name,
                inputTokenLimit: m.inputTokenLimit || null,
                outputTokenLimit: m.outputTokenLimit || null
              }))
          : [];

        return jsonResponse(
          {
            ok: true,
            backend: 'ai-studio',
            keySlot: `${slot}/${aiStudioKeys.length}`,
            count: models.length,
            models
          },
          200,
          corsHeaders,
          { 'X-Proxy-Backend': 'ai-studio', 'X-Proxy-Key-Slot': `${slot}/${aiStudioKeys.length}` }
        );
      }

      lastStatus = upstream.status;
      lastBody = text;

      if ((upstream.status === 429 || upstream.status === 503) && i < rotatedKeys.length - 1) {
        continue;
      }

      return new Response(lastBody, {
        status: lastStatus,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...corsHeaders,
          'X-Proxy-Backend': 'ai-studio',
          'X-Proxy-Key-Slot': `${slot}/${aiStudioKeys.length}`
        }
      });
    } catch {
      if (i < rotatedKeys.length - 1) continue;
      return jsonResponse(
        { error: { message: 'Worker gagal menghubungi endpoint daftar model Google Gemini.' } },
        502,
        corsHeaders
      );
    }
  }

  return new Response(lastBody, {
    status: lastStatus,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders
    }
  });
}

async function handleGenerateContent(request, keys, corsHeaders) {
  if (!keys.length) {
    return jsonResponse(
      { error: { message: 'Secret GEMINI_API_KEYS atau GEMINI_API_KEY belum dipasang di Cloudflare Worker.' } },
      500,
      corsHeaders
    );
  }

  let bodyObj = null;
  try {
    const rawBody = await request.text();
    if (!rawBody) {
      return jsonResponse(
        { error: { message: 'Payload permintaan JSON kosong.' } },
        400,
        corsHeaders
      );
    }
    bodyObj = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      { error: { message: 'Format payload JSON tidak valid.' } },
      400,
      corsHeaders
    );
  }

  const cleanModel = sanitizeModelId(bodyObj?.model);
  const geminiPayload = bodyObj && typeof bodyObj.payload === 'object' && bodyObj.payload !== null
    ? bodyObj.payload
    : null;

  if (!geminiPayload || !Array.isArray(geminiPayload.contents)) {
    return jsonResponse(
      { error: { message: 'Payload Gemini harus berbentuk { model, payload: { contents: [...] } }.' } },
      400,
      corsHeaders
    );
  }

  const normalizedPayload = normalizePayloadForVertex(geminiPayload);
  const serializedPayload = JSON.stringify(normalizedPayload);
  const rotatedKeys = buildRotatedKeyOrder(keys);

  let lastStatus = 502;
  let lastText = JSON.stringify({ error: { message: 'Semua API key kelas sedang padat. Coba beberapa detik lagi.' } });
  let lastRetryAfter = '';
  let lastSlot = '1/1';
  let lastBackend = 'vertex-express';

  for (let i = 0; i < rotatedKeys.length; i += 1) {
    const { key, slot } = rotatedKeys[i];
    lastSlot = `${slot}/${keys.length}`;
    const target = buildUpstreamGenerateUrl(cleanModel, key);
    lastBackend = target.backend;

    try {
      const upstream = await fetch(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: serializedPayload
      });

      const responseText = await upstream.text();
      const retryAfter = upstream.headers.get('Retry-After') || '';

      if (upstream.ok) {
        return new Response(responseText, {
          status: upstream.status,
          headers: {
            'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8',
            ...corsHeaders,
            'X-Proxy-Model': cleanModel,
            'X-Proxy-Backend': lastBackend,
            'X-Proxy-Key-Slot': lastSlot
          }
        });
      }

      lastStatus = upstream.status;
      lastText = responseText;
      lastRetryAfter = retryAfter;

      if ((upstream.status === 429 || upstream.status === 503) && i < rotatedKeys.length - 1) {
        continue;
      }

      const errHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        ...corsHeaders,
        'X-Proxy-Model': cleanModel,
        'X-Proxy-Backend': lastBackend,
        'X-Proxy-Key-Slot': lastSlot
      };
      if (retryAfter) errHeaders['Retry-After'] = retryAfter;

      return new Response(responseText, {
        status: upstream.status,
        headers: errHeaders
      });
    } catch {
      if (i < rotatedKeys.length - 1) continue;
      return jsonResponse(
        { error: { message: 'Proxy gagal menghubungi server Google Gemini. Coba beberapa saat lagi.' } },
        502,
        corsHeaders,
        { 'X-Proxy-Model': cleanModel, 'X-Proxy-Backend': lastBackend }
      );
    }
  }

  const finalHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders,
    'X-Proxy-Model': cleanModel,
    'X-Proxy-Backend': lastBackend,
    'X-Proxy-Key-Slot': lastSlot
  };
  if (lastRetryAfter) finalHeaders['Retry-After'] = lastRetryAfter;

  return new Response(lastText, {
    status: lastStatus,
    headers: finalHeaders
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin);
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const keys = getConfiguredApiKeys(env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (origin && !isOriginAllowed(origin)) {
      return jsonResponse(
        { error: { message: 'Asal permintaan (Origin) tidak diizinkan oleh proxy Belajar Kapan.' } },
        403,
        corsHeaders
      );
    }

    if (request.method === 'GET') {
      if (pathname === '/models') {
        return handleListModels(keys, corsHeaders);
      }

      const backends = [...new Set(keys.map((k) => (isVertexExpressKey(k) ? 'vertex-express' : 'ai-studio')))];
      return jsonResponse(
        {
          ok: true,
          service: 'Belajar Kapan Gemini Proxy',
          configured: keys.length > 0,
          keyCount: keys.length,
          backends,
          defaultModel: DEFAULT_GEMINI_MODEL
        },
        200,
        corsHeaders
      );
    }

    if (request.method === 'POST' && (pathname === '/' || pathname === '/generate')) {
      return handleGenerateContent(request, keys, corsHeaders);
    }

    return jsonResponse(
      { error: { message: 'Endpoint atau metode HTTP tidak didukung.' } },
      405,
      corsHeaders
    );
  }
};
