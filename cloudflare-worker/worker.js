/* ==========================================================================
   BELAJAR KAPAN: CLOUDFLARE WORKER GROQ API PROXY
   Keeps GROQ_API_KEY safely on Cloudflare server-side secrets while allowing
   GitHub Pages & local development origins to call Groq Chat Completions.
   ========================================================================== */

const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';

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
    'Access-Control-Expose-Headers': 'Retry-After, X-RateLimit-Remaining-Requests, X-RateLimit-Reset-Requests',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders
    }
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const corsHeaders = buildCorsHeaders(origin);

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Health check endpoint (bisa dibuka langsung di browser untuk cek status Worker)
    if (request.method === 'GET') {
      return jsonResponse(
        {
          ok: true,
          service: 'Belajar Kapan Groq Proxy',
          configured: Boolean(env && env.GROQ_API_KEY)
        },
        200,
        corsHeaders
      );
    }

    if (request.method !== 'POST') {
      return jsonResponse(
        { error: { message: 'Metode tidak diizinkan. Gunakan POST.' } },
        405,
        corsHeaders
      );
    }

    // Tolak origin publik tak dikenal agar kuota kelas tidak dipakai pihak luar
    if (origin && !isOriginAllowed(origin)) {
      return jsonResponse(
        { error: { message: 'Asal permintaan (Origin) tidak diizinkan oleh proxy Belajar Kapan.' } },
        403,
        corsHeaders
      );
    }

    if (!env || !env.GROQ_API_KEY) {
      return jsonResponse(
        { error: { message: 'Secret GROQ_API_KEY belum dipasang di pengaturan Cloudflare Worker.' } },
        500,
        corsHeaders
      );
    }

    let rawBody = '';
    try {
      rawBody = await request.text();
      if (!rawBody) {
        return jsonResponse(
          { error: { message: 'Payload JSON permintaan kosong.' } },
          400,
          corsHeaders
        );
      }
      JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        { error: { message: 'Format payload JSON tidak valid.' } },
        400,
        corsHeaders
      );
    }

    try {
      const groqResponse = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`
        },
        body: rawBody
      });

      const responseHeaders = new Headers(corsHeaders);
      responseHeaders.set(
        'Content-Type',
        groqResponse.headers.get('Content-Type') || 'application/json; charset=utf-8'
      );

      const passthroughHeaders = [
        'Retry-After',
        'x-ratelimit-remaining-requests',
        'x-ratelimit-reset-requests'
      ];
      passthroughHeaders.forEach((headerName) => {
        const val = groqResponse.headers.get(headerName);
        if (val) responseHeaders.set(headerName, val);
      });

      const responseText = await groqResponse.text();
      return new Response(responseText, {
        status: groqResponse.status,
        headers: responseHeaders
      });
    } catch {
      return jsonResponse(
        { error: { message: 'Proxy gagal menghubungi server Groq API. Coba beberapa saat lagi.' } },
        502,
        corsHeaders
      );
    }
  }
};