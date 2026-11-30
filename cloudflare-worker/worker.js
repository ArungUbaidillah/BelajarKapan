/* ==========================================================================
   BELAJAR KAPAN: CLOUDFLARE WORKER FULL GEMINI API PROXY
   - Multi-Key Auto-Rotation: mendukung env.GEMINI_API_KEYS (dipisah koma)
     dan fallback env.GEMINI_API_KEY
   - Auto-failover server-side saat HTTP 429 (Rate Limit) atau HTTP 503
   - Sanitasi ID model (konversi dash Unicode ke ASCII hyphen-minus '-')
   - Endpoint:
     * GET  /         : Health check status proxy & jumlah key aktif
     * GET  /models   : Daftar model Gemini aktif pendukung generateContent
     * POST /         : Forward { model, payload } ke Gemini generateContent
     * POST /generate : Alias untuk POST /
   ========================================================================== */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const ALLOWED_STATIC_ORIGINS = new Set([
  'https://arungubaidillah.github.io'
]);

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
    'Access-Control-Expose-Headers': 'Retry-After, X-Proxy-Model, X-Proxy-Key-Slot',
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

function getConfiguredApiKeys(env) {
  const collected = [];

  if (env && typeof env.GEMINI_API_KEYS === 'string' && env.GEMINI_API_KEYS.trim()) {
    env.GEMINI_API_KEYS.split(/[,;\n\r]+/).forEach((raw) => {
      const clean = raw.trim();
      if (clean) collected.push(clean);
    });
  }

  if (env && typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) {
    collected.push(env.GEMINI_API_KEY.trim());
  }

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

async function handleListModels(keys, corsHeaders) {
  if (!keys.length) {
    return jsonResponse(
      { error: { message: 'Secret GEMINI_API_KEYS atau GEMINI_API_KEY belum dipasang di Cloudflare Worker.' } },
      500,
      corsHeaders
    );
  }

  const rotatedKeys = buildRotatedKeyOrder(keys);
  let lastStatus = 502;
  let lastBody = JSON.stringify({ error: { message: 'Gagal mengambil daftar model dari Google Gemini API.' } });

  for (let i = 0; i < rotatedKeys.length; i += 1) {
    const { key, slot } = rotatedKeys[i];
    const url = `${GEMINI_API_BASE}/models?key=${encodeURIComponent(key)}`;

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
            keySlot: `${slot}/${keys.length}`,
            count: models.length,
            models
          },
          200,
          corsHeaders,
          { 'X-Proxy-Key-Slot': `${slot}/${keys.length}` }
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
          'X-Proxy-Key-Slot': `${slot}/${keys.length}`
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

  const serializedPayload = JSON.stringify(geminiPayload);
  const rotatedKeys = buildRotatedKeyOrder(keys);

  let lastStatus = 502;
  let lastText = JSON.stringify({ error: { message: 'Semua API key kelas sedang padat. Coba beberapa detik lagi.' } });
  let lastRetryAfter = '';
  let lastSlot = '1/1';

  for (let i = 0; i < rotatedKeys.length; i += 1) {
    const { key, slot } = rotatedKeys[i];
    lastSlot = `${slot}/${keys.length}`;
    const targetUrl = `${GEMINI_API_BASE}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(key)}`;

    try {
      const upstream = await fetch(targetUrl, {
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
            'X-Proxy-Key-Slot': lastSlot
          }
        });
      }

      lastStatus = upstream.status;
      lastText = responseText;
      lastRetryAfter = retryAfter;

      // Auto-rotate ke key berikutnya saat kena rate limit (429) atau overload (503)
      if ((upstream.status === 429 || upstream.status === 503) && i < rotatedKeys.length - 1) {
        continue;
      }

      const errHeaders = {
        'Content-Type': 'application/json; charset=utf-8',
        ...corsHeaders,
        'X-Proxy-Model': cleanModel,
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
        { error: { message: 'Proxy gagal menghubungi server Google Gemini API. Coba beberapa saat lagi.' } },
        502,
        corsHeaders,
        { 'X-Proxy-Model': cleanModel }
      );
    }
  }

  const finalHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders,
    'X-Proxy-Model': cleanModel,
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

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Tolak origin browser eksternal yang tidak diizinkan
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
      return jsonResponse(
        {
          ok: true,
          service: 'Belajar Kapan Gemini Proxy',
          configured: keys.length > 0,
          keyCount: keys.length,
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
