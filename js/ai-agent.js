/* ==========================================================================
   BELAJAR KAPAN: UNIVERSAL MULTIMODAL AI AGENT CLIENT (EXAM-PREP READY)
   Supports Groq Free (gsk_...), OpenRouter Free (sk-or-...),
   Google AI Studio (AIza...), and Vertex AI Express (AQ....)
   Includes:
   - 3-Stage Separate Kisi-Kisi Scanning Pipeline (Anti-Overload & Anti-Hallucination)
   - Pinned Note & Active Kisi-Kisi Injection into Tutor AI & Quiz/Exam Generator
   - Focused Topic / Indicator Drill Generation
   - PDF.js Local Extraction + Scan Fallback + Exponential Backoff Anti-429
   ========================================================================== */

import { getSettings, getActiveModelName, putItem } from './db.js';
import { blobToBase64 } from './file-parser.js';
import { safeJSONParse } from './renderer.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google';
const UPLOAD_BASE = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const INLINE_SIZE_LIMIT = 15 * 1024 * 1024; // 15 MB

const GROQ_TEXT_FALLBACKS = [
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'qwen/qwen3-32b',
  'llama-3.1-8b-instant'
];

const GROQ_VISION_FALLBACKS = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct'
];

const OPENROUTER_FREE_FALLBACKS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
  'mistralai/mistral-small-3.1-24b-instruct:free'
];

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
  constructor(message, code = 'AI_ERROR', retryable = false) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.retryable = retryable;
  }
}

function detectProvider(apiKey) {
  const key = String(apiKey || '').trim();
  if (key.startsWith('gsk_')) return 'groq';
  if (key.startsWith('sk-or-')) return 'openrouter';
  if (key.startsWith('AQ.')) return 'vertex';
  return 'gemini';
}

function normalizeModelName(model) {
  return String(model || 'gemini-2.5-flash')
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/^models\//i, '');
}

function isDefaultGeminiModel(model) {
  return /^gemini-/i.test(normalizeModelName(model));
}

function requireApiConfig() {
  const settings = getSettings();
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    throw new AiError(
      'API Key belum diisi. Buka Pengaturan lalu masukkan API Key Groq (gsk_...), OpenRouter (sk-or-...), atau Gemini Anda.',
      'NO_API_KEY',
      false
    );
  }
  return {
    apiKey,
    provider: detectProvider(apiKey),
    model: normalizeModelName(getActiveModelName())
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapHttpError(response, providerLabel = 'AI API') {
  let detail = '';
  try {
    const errJson = await response.json();
    detail = errJson?.error?.message || errJson?.message || '';
  } catch {
    detail = '';
  }

  const status = response.status;
  if (status === 401 || status === 403) {
    return new AiError(
      `API Key tidak valid atau akses ditolak (${status}). Periksa kembali kunci di Pengaturan.${detail ? ` Detail: ${detail}` : ''}`,
      'AUTH_ERROR',
      false
    );
  }
  if (status === 404) {
    return new AiError(
      `Model ${providerLabel} tidak ditemukan (${status}).${detail ? ` Detail: ${detail}` : ' Cek nama model di Pengaturan.'}`,
      'MODEL_NOT_FOUND',
      false
    );
  }
  if (status === 413) {
    return new AiError(
      `Ukuran materi terlalu besar untuk satu permintaan (413).${detail ? ` Detail: ${detail}` : ''}`,
      'PAYLOAD_TOO_LARGE',
      false
    );
  }
  if (status === 429) {
    return new AiError(
      `Batas permintaan sementara ${providerLabel} penuh (429). Tunggu beberapa detik lalu coba lagi.${detail ? ` Detail: ${detail}` : ''}`,
      'RATE_LIMIT',
      true
    );
  }
  if (status === 400) {
    return new AiError(
      `Permintaan ditolak oleh server ${providerLabel} (400).${detail ? ` Detail: ${detail}` : ''}`,
      'BAD_REQUEST',
      false
    );
  }
  if (status >= 500) {
    return new AiError(
      `Server ${providerLabel} sedang sibuk (${status}). Coba ulangi beberapa saat lagi.`,
      'SERVER_ERROR',
      true
    );
  }
  return new AiError(`Terjadi kesalahan ${providerLabel} (${status}). ${detail}`, 'HTTP_ERROR', false);
}

function parseAiJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  try {
    return safeJSONParse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      throw new AiError('Format respons AI bukan JSON yang valid. Coba ulangi permintaan.', 'JSON_PARSE_ERROR', true);
    }

    const slice = cleaned.slice(start, end + 1);
    try {
      return JSON.parse(slice);
    } catch {
      const fixedBackslashes = slice.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
      try {
        return JSON.parse(fixedBackslashes);
      } catch {
        throw new AiError('Format respons AI terpotong saat memuat rumus. Klik Coba Lagi.', 'JSON_PARSE_ERROR', true);
      }
    }
  }
}

/* ==========================================================================
   LOCAL PDF TEXT & SCAN FALLBACK (FOR GROQ & OPENROUTER)
   ========================================================================== */

async function extractPdfFallbackViaPdfJs(doc) {
  if (!doc || doc.fileType !== 'pdf' || !(doc.fileBlob instanceof Blob)) {
    return { text: '', pageImages: [] };
  }
  if (typeof window === 'undefined' || !window.pdfjsLib) {
    return { text: '', pageImages: [] };
  }

  try {
    if (!window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    }
    const arrayBuffer = await doc.fileBlob.arrayBuffer();
    const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const maxPages = Math.min(pdf.numPages, 35);
    const pageTexts = [];

    for (let i = 1; i <= maxPages; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const line = content.items.map((item) => item.str || '').join(' ').replace(/\s+/g, ' ').trim();
      if (line) {
        pageTexts.push(`[Hal. ${i}]\n${line}`);
      }
    }

    const combinedText = pageTexts.join('\n\n').trim();
    if (combinedText.length >= 60) {
      return { text: combinedText, pageImages: [] };
    }

    const scanPages = Math.min(pdf.numPages, 3);
    const pageImages = [];
    for (let i = 1; i <= scanPages; i += 1) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.25 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;
      const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
      const base64 = dataUrl.split(',')[1];
      if (base64) {
        pageImages.push({ mimeType: 'image/jpeg', base64 });
      }
    }
    return { text: combinedText, pageImages };
  } catch {
    return { text: '', pageImages: [] };
  }
}

async function prepareOpenAiDocPayload(doc, maxChars = 18000, maxImages = 3, persistStore = 'documents') {
  if (!doc) return { text: '', images: [] };

  let text = String(doc.extractedText || '').trim();
  const images = [];

  if (doc.fileType === 'image' && doc.fileBlob instanceof Blob) {
    const base64 = await blobToBase64(doc.fileBlob);
    images.push({ mimeType: doc.mimeType || 'image/jpeg', base64 });
  } else if (doc.fileType === 'pdf' && text.length < 60) {
    const extracted = await extractPdfFallbackViaPdfJs(doc);
    if (extracted.text) {
      text = extracted.text;
      doc.extractedText = extracted.text;
      if (persistStore && doc.id) {
        try {
          await putItem(persistStore, doc);
        } catch {
          // Abaikan bila objek tidak disimpan di store ini
        }
      }
    }
    if (extracted.pageImages.length) {
      images.push(...extracted.pageImages.slice(0, maxImages));
    }
  }

  if (Array.isArray(doc.mediaImages) && doc.mediaImages.length > 0 && images.length < maxImages) {
    const remain = maxImages - images.length;
    doc.mediaImages.slice(0, remain).forEach((img) => {
      if (img?.base64 && img?.mimeType) {
        images.push({ mimeType: img.mimeType, base64: img.base64 });
      }
    });
  }

  const clippedText = text ? text.slice(0, maxChars) : '';
  return { text: clippedText, images };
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
  return `\n\nPENENEKANAN KHUSUS DARI GURU / CATATAN PRIBADI PENGGUNA (PRIORITAS TINGGI):\n"${clean}"\nWajib perhatikan dan prioritaskan penekanan dari catatan pribadi ini dalam penjelasan maupun pemilihan fokus soal.`;
}

/* ==========================================================================
   OPENAI-COMPATIBLE DISPATCHER (GROQ & OPENROUTER WITH EXPONENTIAL BACKOFF)
   ========================================================================== */

async function fetchActiveGroqFallbackModel(apiKey) {
  try {
    const res = await fetch(GROQ_MODELS_URL, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    if (!res.ok) return null;
    const json = await res.json();
    const ids = (json?.data || []).map((m) => m.id).filter(Boolean);
    const preferred = ids.find((id) => /llama-3\.3-70b|llama-4-scout|qwen|llama-3\.1-8b/i.test(id) && !/guard|whisper|tts/i.test(id));
    return preferred || ids.find((id) => !/guard|whisper|tts|embed/i.test(id)) || null;
  } catch {
    return null;
  }
}

function buildOpenAiModelCandidates({ provider, requestedModel, hasImages }) {
  const custom = !isDefaultGeminiModel(requestedModel) ? [requestedModel] : [];
  if (provider === 'groq') {
    const defaults = hasImages ? GROQ_VISION_FALLBACKS : GROQ_TEXT_FALLBACKS;
    return [...new Set([...custom, ...defaults])];
  }
  return [...new Set([...custom, ...OPENROUTER_FREE_FALLBACKS])];
}

function stripImagesFromMessages(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const textOnly = msg.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim();
    return { role: msg.role, content: textOnly || '(Lampiran gambar tidak didukung model cadangan teks)' };
  });
}

async function callOpenAiCompatible({
  provider,
  apiKey,
  requestedModel,
  systemInstruction,
  messages,
  expectJson = false,
  temperature = 0.35,
  maxTokens = 4096
}) {
  const endpoint = provider === 'groq' ? GROQ_CHAT_URL : OPENROUTER_CHAT_URL;
  const providerLabel = provider === 'groq' ? 'Groq' : 'OpenRouter';
  const hasImages = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((part) => part.type === 'image_url')
  );

  const candidates = buildOpenAiModelCandidates({ provider, requestedModel, hasImages });
  const baseMessages = systemInstruction
    ? [{ role: 'system', content: systemInstruction }, ...messages]
    : [...messages];

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey.trim()}`
  };
  if (provider === 'openrouter') {
    headers['X-Title'] = 'Belajar Kapan';
  }

  let lastError = null;
  let dynamicGroqTried = false;

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const modelName = candidates[idx];
    const hasMore = idx < candidates.length - 1;
    let useJsonFormat = expectJson && provider === 'groq';
    let currentMessages = baseMessages;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const payload = {
        model: modelName,
        messages: currentMessages,
        temperature,
        max_tokens: maxTokens
      };
      if (useJsonFormat) {
        payload.response_format = { type: 'json_object' };
      }

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });

        if (!response.ok) {
          const mapped = await mapHttpError(response, providerLabel);
          const msgLower = String(mapped.message || '').toLowerCase();

          if (response.status === 400 && useJsonFormat && /json|response_format/i.test(msgLower)) {
            useJsonFormat = false;
            continue;
          }

          if (response.status === 400 && hasImages && /image|vision|multimodal|content/i.test(msgLower)) {
            if (hasMore) {
              lastError = mapped;
              break;
            }
            currentMessages = stripImagesFromMessages(baseMessages);
            continue;
          }

          if (response.status === 429) {
            lastError = mapped;
            if (attempt < 3) {
              await sleep(1600 * Math.pow(2, attempt - 1));
              continue;
            }
            if (hasMore) break;
            throw mapped;
          }

          if ([404, 413, 500, 502, 503].includes(response.status) || /decommission|not found|does not exist/i.test(msgLower)) {
            lastError = mapped;
            if (hasMore) break;

            if (provider === 'groq' && !dynamicGroqTried && (response.status === 404 || /decommission/i.test(msgLower))) {
              dynamicGroqTried = true;
              const liveModel = await fetchActiveGroqFallbackModel(apiKey.trim());
              if (liveModel && !candidates.includes(liveModel)) {
                candidates.push(liveModel);
                break;
              }
            }

            if (mapped.retryable && attempt < 3) {
              await sleep(1400 * attempt);
              continue;
            }
            throw mapped;
          }

          throw mapped;
        }

        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        const outputText = typeof content === 'string'
          ? content.trim()
          : Array.isArray(content)
            ? content.map((c) => c?.text || '').join('\n').trim()
            : '';

        if (!outputText) {
          throw new AiError(`Server ${providerLabel} mengembalikan respons kosong. Coba ulangi.`, 'EMPTY_RESPONSE', true);
        }

        return { text: outputText, usedModel: modelName, providerLabel };
      } catch (err) {
        if (err instanceof AiError) {
          if (err.code === 'AUTH_ERROR') throw err;
          lastError = err;
          if (hasMore) break;
          if (err.retryable && attempt < 3) {
            await sleep(1400 * attempt);
            continue;
          }
          throw err;
        }

        const netErr = new AiError(
          `Gagal terhubung ke server ${providerLabel}. Periksa koneksi internet Anda lalu coba lagi.`,
          'NETWORK_ERROR',
          true
        );
        lastError = netErr;
        if (attempt < 3) {
          await sleep(1200 * attempt);
          continue;
        }
        throw netErr;
      }
    }
  }

  throw lastError || new AiError(`Permintaan ke ${providerLabel} gagal diselesaikan.`, 'UNKNOWN_ERROR', true);
}

/* ==========================================================================
   GEMINI & VERTEX EXPRESS DISPATCHER
   ========================================================================== */

async function uploadFileToGemini(blob, mimeType, displayName, apiKey) {
  if (detectProvider(apiKey) === 'vertex') {
    throw new AiError(
      'Kunci Vertex AI Express (AQ.) hanya mendukung dokumen hingga 15 MB. Kompres PDF di bawah 15 MB atau gunakan Groq/AI Studio.',
      'FILE_TOO_LARGE_VERTEX',
      false
    );
  }

  const startRes = await fetch(`${UPLOAD_BASE}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(blob.size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ file: { display_name: displayName } })
  });

  if (!startRes.ok) throw await mapHttpError(startRes, 'Gemini');
  const uploadUrl = startRes.headers.get('X-Goog-Upload-URL');
  if (!uploadUrl) {
    throw new AiError('Server Gemini tidak mengembalikan URL unggah File API.', 'UPLOAD_INIT_FAILED', true);
  }

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(blob.size),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize'
    },
    body: blob
  });

  if (!uploadRes.ok) throw await mapHttpError(uploadRes, 'Gemini');
  const uploadData = await uploadRes.json();
  const fileInfo = uploadData.file || uploadData;
  const fileName = fileInfo.name;
  let state = fileInfo.state;

  for (let attempt = 0; attempt < 20 && state === 'PROCESSING'; attempt += 1) {
    await sleep(1800);
    const pollRes = await fetch(`${AI_STUDIO_BASE}/${fileName}?key=${encodeURIComponent(apiKey)}`);
    if (!pollRes.ok) throw await mapHttpError(pollRes, 'Gemini');
    const pollJson = await pollRes.json();
    state = pollJson.state;
    if (state === 'FAILED') {
      throw new AiError('Gemini gagal memproses berkas besar ini.', 'FILE_PROCESS_FAILED', false);
    }
  }

  if (!fileInfo.uri) {
    throw new AiError('URI berkas Gemini tidak ditemukan setelah unggah.', 'UPLOAD_NO_URI', false);
  }

  return { uri: fileInfo.uri, expiry: Date.now() + 45 * 60 * 60 * 1000 };
}

async function buildGeminiDocumentParts(doc, apiKey, onProgress = null, persistStore = 'documents') {
  const parts = [];
  if (!doc) return parts;

  if (doc.fileType === 'pdf' || doc.fileType === 'image') {
    if (doc.fileBlob instanceof Blob) {
      if (doc.fileBlob.size <= INLINE_SIZE_LIMIT) {
        const base64 = await blobToBase64(doc.fileBlob);
        parts.push({
          inlineData: {
            mimeType: doc.mimeType || (doc.fileType === 'pdf' ? 'application/pdf' : 'image/jpeg'),
            data: base64
          }
        });
        return parts;
      }

      if (detectProvider(apiKey) === 'gemini' && doc.geminiFileUri && doc.geminiFileExpiry > Date.now()) {
        parts.push({
          fileData: { mimeType: doc.mimeType || 'application/pdf', fileUri: doc.geminiFileUri }
        });
        return parts;
      }

      if (onProgress) onProgress('Mengunggah berkas besar ke Gemini File API...');
      const uploaded = await uploadFileToGemini(
        doc.fileBlob,
        doc.mimeType || 'application/pdf',
        doc.title || doc.fileName,
        apiKey
      );
      doc.geminiFileUri = uploaded.uri;
      doc.geminiFileExpiry = uploaded.expiry;
      if (persistStore && doc.id) {
        try {
          await putItem(persistStore, doc);
        } catch {
          // Abaikan
        }
      }

      parts.push({
        fileData: { mimeType: doc.mimeType || 'application/pdf', fileUri: uploaded.uri }
      });
      return parts;
    }
  }

  if (doc.extractedText) {
    parts.push({
      text: `ISI DOKUMEN "${doc.title || doc.fileName}" (${(doc.fileType || 'text').toUpperCase()}):\n${doc.extractedText.slice(0, 90000)}`
    });
  }

  if (Array.isArray(doc.mediaImages) && doc.mediaImages.length > 0) {
    doc.mediaImages.slice(0, 8).forEach((img) => {
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
    });
  }

  return parts;
}

function buildGeminiCandidateEndpoints(model, apiKey) {
  const cleanModel = encodeURIComponent(normalizeModelName(model));
  const cleanKey = encodeURIComponent(apiKey.trim());
  const vertexUrl = `${VERTEX_EXPRESS_BASE}/models/${cleanModel}:generateContent?key=${cleanKey}`;
  const aiStudioUrl = `${AI_STUDIO_BASE}/models/${cleanModel}:generateContent?key=${cleanKey}`;
  return detectProvider(apiKey) === 'vertex' ? [vertexUrl, aiStudioUrl] : [aiStudioUrl, vertexUrl];
}

async function callGemini({ contents, systemInstruction, generationConfig = {}, overrideKey = null, overrideModel = null }) {
  const config = overrideKey && overrideModel
    ? { apiKey: overrideKey.trim(), model: normalizeModelName(overrideModel) }
    : requireApiConfig();

  const endpoints = buildGeminiCandidateEndpoints(config.model, config.apiKey);
  const body = { contents, generationConfig };
  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  let lastError = null;

  for (let epIdx = 0; epIdx < endpoints.length; epIdx += 1) {
    const endpoint = endpoints[epIdx];
    const hasNextEndpoint = epIdx < endpoints.length - 1;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

        if (!response.ok) {
          const mapped = await mapHttpError(response, 'Gemini');
          if (hasNextEndpoint && (response.status === 403 || response.status === 404)) {
            lastError = mapped;
            break;
          }
          if (mapped.retryable && attempt < 3) {
            lastError = mapped;
            await sleep(1600 * Math.pow(2, attempt - 1));
            continue;
          }
          throw mapped;
        }

        const data = await response.json();
        const candidate = data?.candidates?.[0];
        const textParts = candidate?.content?.parts?.filter((p) => typeof p.text === 'string') || [];
        const outputText = textParts.map((p) => p.text).join('\n').trim();

        if (!outputText) {
          const finishReason = candidate?.finishReason || 'UNKNOWN';
          throw new AiError(`AI tidak mengembalikan isi jawaban (status: ${finishReason}). Coba ulangi.`, 'EMPTY_RESPONSE', true);
        }

        return outputText;
      } catch (err) {
        if (err instanceof AiError) {
          if (err.retryable && attempt < 3) {
            lastError = err;
            await sleep(1500 * attempt);
            continue;
          }
          if (!hasNextEndpoint) throw err;
          lastError = err;
          break;
        }

        const netErr = new AiError(
          'Gagal terhubung ke server Gemini API. Periksa koneksi internet Anda lalu coba lagi.',
          'NETWORK_ERROR',
          true
        );
        if (attempt < 3) {
          lastError = netErr;
          await sleep(1000 * attempt);
          continue;
        }
        if (!hasNextEndpoint) throw lastError || netErr;
        lastError = netErr;
        break;
      }
    }
  }

  throw lastError || new AiError('Permintaan ke Gemini gagal diselesaikan.', 'UNKNOWN_ERROR', true);
}

/* ==========================================================================
   1. TEST API CONNECTION
   ========================================================================== */

export async function testApiConnection(apiKey, model) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new AiError('Masukkan API Key terlebih dahulu sebelum mengetes koneksi.', 'NO_API_KEY', false);
  }

  const provider = detectProvider(cleanKey);
  const requestedModel = normalizeModelName(model || 'gemini-2.5-flash');

  if (provider === 'groq' || provider === 'openrouter') {
    const res = await callOpenAiCompatible({
      provider,
      apiKey: cleanKey,
      requestedModel,
      systemInstruction: 'Balas sangat singkat.',
      messages: [{ role: 'user', content: 'Balas hanya dengan kata: OK' }],
      expectJson: false,
      temperature: 0,
      maxTokens: 16
    });
    return {
      ok: true,
      model: `${res.usedModel} (${res.providerLabel} Gratis)`,
      reply: res.text
    };
  }

  const providerLabel = provider === 'vertex' ? 'Vertex AI Express' : 'Google AI Studio';
  const reply = await callGemini({
    overrideKey: cleanKey,
    overrideModel: requestedModel,
    contents: [{ role: 'user', parts: [{ text: 'Balas hanya dengan kata: OK' }] }],
    generationConfig: { maxOutputTokens: 16, temperature: 0 }
  });
  return { ok: true, model: `${requestedModel} (${providerLabel})`, reply };
}

/* ==========================================================================
   2. STRUCTURED SUMMARY GENERATOR (WITH CITATIONS)
   ========================================================================== */

const SUMMARY_SCHEMA = {
  type: 'OBJECT',
  properties: {
    executiveSummary: { type: 'STRING' },
    subtopics: { type: 'ARRAY', items: { type: 'STRING' } },
    keyConcepts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          explanation: { type: 'STRING' },
          citation: { type: 'STRING' }
        },
        required: ['title', 'explanation', 'citation']
      }
    },
    formulas: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          expression: { type: 'STRING' },
          notes: { type: 'STRING' },
          citation: { type: 'STRING' }
        },
        required: ['name', 'expression', 'notes', 'citation']
      }
    },
    pitfalls: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          mistake: { type: 'STRING' },
          correction: { type: 'STRING' },
          citation: { type: 'STRING' }
        },
        required: ['mistake', 'correction', 'citation']
      }
    }
  },
  required: ['executiveSummary', 'subtopics', 'keyConcepts', 'formulas', 'pitfalls']
};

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
      : []
  };
}

export async function generateDocumentSummary(doc, onProgress = null) {
  const { apiKey, provider, model } = requireApiConfig();

  const promptText = `
Analisis dokumen belajar "${doc.title}" secara menyeluruh dan hasilkan rangkuman belajar terstruktur dalam format JSON.
Instruksi spesifik:
- executiveSummary: ringkasan padat 1 sampai 2 paragraf yang mencakup inti seluruh dokumen beserta sitasinya.
- subtopics: daftar 3 sampai 8 nama sub-bab/topik spesifik yang dibahas di dokumen (selaras dengan judul pada keyConcepts agar mudah dinavigasi).
- keyConcepts: 4 sampai 10 konsep utama beserta penjelasan runtut dan sitasi tepat (misalnya "[Hal. 3]" atau "[Slide 5]" atau "[Bagian 2]" atau "[Gambar]").
- formulas: daftar seluruh rumus matematika, fisika, reaksi kimia, definisi formal, atau algoritma penting yang muncul. Jika materi non-eksakta, isi dengan definisi atau aturan kunci penting. Pastikan penulisan rumus memakai LaTeX ($...$ atau $$...$$) dan reaksi kimia memakai $\\ce{...}$.
- pitfalls: 3 sampai 5 poin rawan salah yang sering mengecoh pelajar saat ujian pada materi ini beserta koreksinya dan sitasi.
`.trim();

  if (provider === 'groq' || provider === 'openrouter') {
    const maxChars = provider === 'groq' ? 18000 : 36000;
    const payload = await prepareOpenAiDocPayload(doc, maxChars, 3, 'documents');
    if (onProgress) onProgress('Menyusun rangkuman terstruktur, rumus, dan sitasi...');

    const jsonTemplate = `
WAJIB kembalikan objek JSON dengan struktur persis berikut:
{
  "executiveSummary": "string",
  "subtopics": ["string"],
  "keyConcepts": [{ "title": "string", "explanation": "string", "citation": "[Hal. 1]" }],
  "formulas": [{ "name": "string", "expression": "$$...$$", "notes": "string", "citation": "[Hal. 1]" }],
  "pitfalls": [{ "mistake": "string", "correction": "string", "citation": "[Hal. 1]" }]
}`.trim();

    const fullUserText = `${payload.text ? `ISI DOKUMEN "${doc.title}":\n${payload.text}\n\n` : ''}${promptText}\n\n${jsonTemplate}`;
    const userContent = payload.images.length
      ? [
          { type: 'text', text: fullUserText },
          ...payload.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          }))
        ]
      : fullUserText;

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut yang menyusun rangkuman akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      expectJson: true,
      temperature: 0.25,
      maxTokens: 4096
    });

    return normalizeSummaryResult(parseAiJson(res.text));
  }

  const docParts = await buildGeminiDocumentParts(doc, apiKey, onProgress, 'documents');
  if (onProgress) onProgress('Menyusun rangkuman terstruktur, rumus, dan sitasi...');

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut yang menyusun rangkuman akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: SUMMARY_SCHEMA,
      temperature: 0.25
    }
  });

  return normalizeSummaryResult(parseAiJson(rawJson));
}

/* ==========================================================================
   3. QUIZ & EXAM QUESTION GENERATOR (KISI-KISI & PINNED NOTE AWARE)
   ========================================================================== */

const QUIZ_SCHEMA = {
  type: 'OBJECT',
  properties: {
    questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          type: { type: 'STRING', enum: ['mcq', 'essay'] },
          topic: { type: 'STRING' },
          indicatorNumber: { type: 'STRING' },
          question: { type: 'STRING' },
          options: { type: 'ARRAY', items: { type: 'STRING' } },
          correctAnswer: { type: 'STRING' },
          explanation: { type: 'STRING' },
          citation: { type: 'STRING' },
          sourceDocTitle: { type: 'STRING' }
        },
        required: ['type', 'topic', 'question', 'options', 'correctAnswer', 'explanation', 'citation', 'sourceDocTitle']
      }
    }
  },
  required: ['questions']
};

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
  const matched = options.find(
    (opt) => opt.trim().toLowerCase() === strippedAns.toLowerCase()
  );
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
      .slice(0, 35)
      .map(
        (ind) =>
          `- No. ${ind.nomor} (${ind.bab}${ind.levelKognitif ? `, ${ind.levelKognitif}` : ''}${ind.bentukSoal ? `, ${ind.bentukSoal}` : ''}): ${ind.indikator}`
      )
      .join('\n');
    blocks.push(
      `PATOKAN KISI-KISI UJIAN AKTIF (${config.examPackTitle || 'Paket Ujian'}):\n${listText}\nInstruksi: Susun gaya soal, kedalaman analisis (C2/C3/C4/HOTS), dan distribusi materi mengikuti daftar indikator kisi-kisi di atas. Pada setiap soal, wajib isi field "indicatorNumber" dengan nomor indikator kisi-kisi yang diuji (misal "1", "2", "3") dan isi "topic" dengan format "No. <nomor>: <Bab/Topik>".`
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
  const { apiKey, provider, model } = requireApiConfig();
  const docList = Array.isArray(docs) ? docs.filter(Boolean) : docs ? [docs] : [];

  const typeDirective = config.questionType === 'mcq'
    ? 'Semua soal WAJIB bertipe "mcq" (pilihan ganda 4 opsi).'
    : config.questionType === 'essay'
      ? 'Semua soal WAJIB bertipe "essay" (isian/uraian singkat, array options dikosongkan []).'
      : 'Buat campuran proporsional sekitar 70% "mcq" dan 30% "essay".';

  const kisiDirective = buildKisiBenchmarkPrompt(config);
  const examMappedBlock = config.examMappedContext
    ? `\n=== RANGKUMAN HASIL PEMETAAN KISI-KISI ===\n${config.examMappedContext.slice(0, 16000)}\n`
    : '';

  const promptText = `
Buat tepat ${config.count || 10} soal evaluasi belajar berdasarkan sumber materi di atas.
- Tingkat kesulitan: ${config.difficulty || 'Standar UAS'}.
- Aturan tipe soal: ${typeDirective}
- Untuk soal "mcq": array "options" harus berisi tepat 4 teks pilihan jawaban (tanpa huruf A./B. di depan), dan "correctAnswer" harus sama persis dengan salah satu isi teks di array "options".
- Untuk soal "essay": array "options" harus [] (kosong), dan "correctAnswer" berisi kunci jawaban lengkap dan ringkas.
- Field "topic" wajib berisi nama sub-bab/topik spesifik (konsisten antar soal dengan sub-bab sama).
- Field "indicatorNumber" diisi nomor indikator kisi-kisi (kosongkan "" jika tidak menggunakan kisi-kisi).
- Field "explanation" wajib menjelaskan langkah penyelesaian konkret dan kenapa opsi lain salah.
- Field "citation" wajib menyertakan referensi sumber seperti "[Hal. 2]" atau "[Nama File • Hal. 4]".
- Field "sourceDocTitle" wajib diisi nama dokumen sumber soal tersebut.${kisiDirective}
`.trim();

  const fallbackTitle = config.examPackTitle || docList[0]?.title || 'Materi Ujian';
  const fallbackIndNum = config.focusIndicator?.nomor || '';

  if (provider === 'groq' || provider === 'openrouter') {
    const budget = provider === 'groq' ? 15000 : 30000;
    const perDocChars = docList.length > 0 ? Math.max(2500, Math.floor(budget / docList.length)) : 0;
    const textBlocks = [];
    const images = [];

    if (examMappedBlock) {
      textBlocks.push(examMappedBlock);
    }

    for (const doc of docList) {
      const payload = await prepareOpenAiDocPayload(doc, perDocChars, docList.length === 1 ? 2 : 0, null);
      const compactSummary = buildCompactSummaryContext(doc);
      textBlocks.push(`=== SUMBER DOKUMEN: ${doc.title || doc.fileName} ===\n${compactSummary}\n${payload.text}`);
      images.push(...payload.images);
    }

    const jsonTemplate = `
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
}`.trim();

    const fullText = `${textBlocks.join('\n\n')}\n\n${promptText}\n\n${jsonTemplate}`;
    const userContent = images.length
      ? [
          { type: 'text', text: fullText },
          ...images.slice(0, 2).map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          }))
        ]
      : fullText;

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda adalah pembuat soal ujian profesional dengan ketelitian matematis dan ilmiah tinggi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      expectJson: true,
      temperature: 0.35,
      maxTokens: 6000
    });

    return normalizeQuizList(parseAiJson(res.text), fallbackTitle, fallbackIndNum);
  }

  const parts = [];
  if (examMappedBlock) {
    parts.push({ text: examMappedBlock });
  }
  for (const doc of docList) {
    if (docList.length <= 2 && !examMappedBlock) {
      const dParts = await buildGeminiDocumentParts(doc, apiKey, null, null);
      parts.push({ text: `=== SUMBER DOKUMEN: ${doc.title || doc.fileName} ===` }, ...dParts);
    } else {
      const textChunk = doc.extractedText ? doc.extractedText.slice(0, 18000) : '';
      parts.push({
        text: `=== SUMBER DOKUMEN: ${doc.title || doc.fileName} ===\n${buildCompactSummaryContext(doc)}\n${textChunk}`
      });
    }
  }

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah pembuat soal ujian profesional dengan ketelitian matematis dan ilmiah tinggi.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...parts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: QUIZ_SCHEMA,
      temperature: 0.4
    }
  });

  return normalizeQuizList(parseAiJson(rawJson), fallbackTitle, fallbackIndNum);
}

/* ==========================================================================
   4. ESSAY AUTO-GRADER
   ========================================================================== */

const ESSAY_EVAL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    score: { type: 'INTEGER' },
    isCorrect: { type: 'BOOLEAN' },
    feedback: { type: 'STRING' },
    mistakeAnalysis: { type: 'STRING' }
  },
  required: ['score', 'isCorrect', 'feedback', 'mistakeAnalysis']
};

function normalizeEssayEval(raw) {
  const score = Math.max(0, Math.min(100, Math.round(Number(raw?.score || 0))));
  return {
    score,
    isCorrect: typeof raw?.isCorrect === 'boolean' ? raw.isCorrect : score >= 70,
    feedback: String(raw?.feedback || 'Evaluasi selesai.'),
    mistakeAnalysis: String(raw?.mistakeAnalysis || raw?.feedback || '')
  };
}

export async function evaluateEssayAnswer(questionObj, userAnswer) {
  const { apiKey, provider, model } = requireApiConfig();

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
`.trim();

  if (provider === 'groq' || provider === 'openrouter') {
    const jsonTemplate = `
WAJIB kembalikan objek JSON persis:
{
  "score": 85,
  "isCorrect": true,
  "feedback": "string",
  "mistakeAnalysis": "string"
}`.trim();

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda adalah penilai esai akademis yang teliti terhadap konsep, satuan, dan langkah matematis.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: `${prompt}\n\n${jsonTemplate}` }],
      expectJson: true,
      temperature: 0.15,
      maxTokens: 1200
    });
    return normalizeEssayEval(parseAiJson(res.text));
  }

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah penilai esai akademis yang teliti terhadap konsep, satuan, dan langkah matematis.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: ESSAY_EVAL_SCHEMA,
      temperature: 0.15
    }
  });

  return normalizeEssayEval(parseAiJson(rawJson));
}

/* ==========================================================================
   5. FLASHCARDS EXTRACTOR
   ========================================================================== */

const FLASHCARD_SCHEMA = {
  type: 'OBJECT',
  properties: {
    cards: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          front: { type: 'STRING' },
          back: { type: 'STRING' },
          citation: { type: 'STRING' }
        },
        required: ['front', 'back', 'citation']
      }
    }
  },
  required: ['cards']
};

export async function generateFlashcards(doc, existingFronts = []) {
  const { apiKey, provider, model } = requireApiConfig();

  const avoidText = existingFronts.length
    ? `\nHindari mengulang pertanyaan yang sudah ada ini:\n- ${existingFronts.slice(0, 25).join('\n- ')}`
    : '';

  const promptText = `
Ekstrak 8 sampai 12 flashcard belajar bernilai tinggi dari dokumen ini (definisi inti, rumus matematika/fisika, reaksi kimia, perbedaan konsep, atau kasus khusus).
- front: pertanyaan singkat dan tajam atau nama istilah/hukum.
- back: jawaban padat, akurat, rumus dalam LaTeX ($...$ / $$...$$) atau kimia ($\\ce{...}$).
- citation: sumber singkat tanpa kurung siku berlebihan, contoh "Hal. 5" atau "Slide 3".${avoidText}
`.trim();

  if (provider === 'groq' || provider === 'openrouter') {
    const payload = await prepareOpenAiDocPayload(doc, provider === 'groq' ? 16000 : 30000, 2, 'documents');
    const compactSummary = buildCompactSummaryContext(doc);
    const jsonTemplate = `
WAJIB kembalikan objek JSON persis:
{
  "cards": [
    { "front": "Pertanyaan singkat", "back": "Jawaban padat dengan LaTeX bila perlu", "citation": "Hal. 3" }
  ]
}`.trim();

    const fullText = `${compactSummary}\n\n${payload.text ? `TEKS DOKUMEN:\n${payload.text}\n\n` : ''}${promptText}\n\n${jsonTemplate}`;
    const userContent = payload.images.length
      ? [
          { type: 'text', text: fullText },
          ...payload.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          }))
        ]
      : fullText;

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda merancang kartu Spaced Repetition (Active Recall) yang ringkas dan akurat.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      expectJson: true,
      temperature: 0.35,
      maxTokens: 3200
    });

    const parsed = parseAiJson(res.text);
    const cards = Array.isArray(parsed?.cards) ? parsed.cards : [];
    return cards.map((c) => ({
      front: String(c?.front || ''),
      back: String(c?.back || ''),
      citation: String(c?.citation || '')
    })).filter((c) => c.front && c.back);
  }

  const docParts = await buildGeminiDocumentParts(doc, apiKey, null, 'documents');
  const rawJson = await callGemini({
    systemInstruction: `Anda merancang kartu Spaced Repetition (Active Recall) yang ringkas dan akurat.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: FLASHCARD_SCHEMA,
      temperature: 0.35
    }
  });

  const parsed = parseAiJson(rawJson);
  return Array.isArray(parsed.cards) ? parsed.cards : [];
}

/* ==========================================================================
   6. AI TUTOR CHATBOX (DIRECT / SOCRATIC / FEYNMAN + PINNED NOTE + EXAM PACK)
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
    ? `KONTEKS PAKET PERSIAPAN UJIAN (KISI-KISI AKTIF):\n${examPackContext.slice(0, 14000)}`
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
  const { apiKey, provider, model } = requireApiConfig();

  const finalPrompt = quotedText
    ? `[Kutipan yang diblok pengguna dari rangkuman:\n"${quotedText}"]\n\nPertanyaan pengguna: ${userMessage}`
    : userMessage;

  const sysPrompt = getTutorSystemPrompt(mode, doc, pinnedNote, examPackContext);

  if (provider === 'groq' || provider === 'openrouter') {
    const messages = [];
    if (doc && !examPackContext) {
      const payload = await prepareOpenAiDocPayload(doc, provider === 'groq' ? 11000 : 22000, attachedImage ? 0 : 1, 'documents');
      if (payload.text || payload.images.length) {
        const refText = `Referensi dokumen utama (${doc.title}):\n${payload.text}`;
        messages.push({
          role: 'user',
          content: payload.images.length
            ? [
                { type: 'text', text: refText },
                ...payload.images.map((img) => ({
                  type: 'image_url',
                  image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
                }))
              ]
            : refText
        });
        messages.push({
          role: 'assistant',
          content: 'Dokumen referensi telah diterima. Saya siap membantu sesuai mode belajar yang dipilih.'
        });
      }
    }

    const recentHistory = history.slice(-10);
    for (const msg of recentHistory) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      const textBody = msg.quotedText
        ? `[Kutipan materi: "${msg.quotedText}"]\n${msg.content}`
        : msg.content;
      messages.push({ role, content: textBody });
    }

    if (attachedImage && attachedImage.base64 && attachedImage.mimeType) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: finalPrompt },
          {
            type: 'image_url',
            image_url: { url: `data:${attachedImage.mimeType};base64,${attachedImage.base64}` }
          }
        ]
      });
    } else {
      messages.push({ role: 'user', content: finalPrompt });
    }

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: sysPrompt,
      messages,
      expectJson: false,
      temperature: mode === 'feynman' ? 0.3 : 0.45,
      maxTokens: 2500
    });
    return res.text;
  }

  const contents = [];
  if (doc && !examPackContext) {
    const docParts = await buildGeminiDocumentParts(doc, apiKey, null, 'documents');
    if (docParts.length > 0) {
      contents.push({
        role: 'user',
        parts: [
          { text: `Berikut dokumen materi referensi utama untuk sesi belajar ini (${doc.title}). Gunakan sebagai rujukan utama dan sertakan sitasi saat menjawab.` },
          ...docParts
        ]
      });
      contents.push({
        role: 'model',
        parts: [{ text: 'Dokumen referensi telah diterima. Saya siap membantu sesuai mode belajar yang dipilih.' }]
      });
    }
  }

  const recentHistory = history.slice(-10);
  for (const msg of recentHistory) {
    const role = msg.role === 'user' ? 'user' : 'model';
    const textBody = msg.quotedText
      ? `[Kutipan materi: "${msg.quotedText}"]\n${msg.content}`
      : msg.content;
    contents.push({ role, parts: [{ text: textBody }] });
  }

  const currentParts = [];
  if (attachedImage && attachedImage.base64 && attachedImage.mimeType) {
    currentParts.push({
      inlineData: { mimeType: attachedImage.mimeType, data: attachedImage.base64 }
    });
  }
  currentParts.push({ text: finalPrompt });
  contents.push({ role: 'user', parts: currentParts });

  return callGemini({
    systemInstruction: sysPrompt,
    contents,
    generationConfig: {
      temperature: mode === 'feynman' ? 0.3 : 0.45
    }
  });
}

/* ==========================================================================
   7. EXAM PREP 3-STAGE SEPARATE SCANNING PIPELINE
   ========================================================================== */

// STAGE 1: Extract Structured Kisi-Kisi Indicators from 1 Kisi-Kisi File
const KISI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    indicators: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          nomor: { type: 'STRING' },
          bab: { type: 'STRING' },
          indikator: { type: 'STRING' },
          levelKognitif: { type: 'STRING' },
          bentukSoal: { type: 'STRING' },
          kataKunci: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: ['nomor', 'bab', 'indikator', 'kataKunci']
      }
    }
  },
  required: ['indicators']
};

export async function extractKisiKisiStructure(kisiFileDoc) {
  const { apiKey, provider, model } = requireApiConfig();

  const promptText = `
Pindai dokumen Kisi-Kisi Ujian ini secara teliti (termasuk struktur tabel, nomor soal/indikator, dan rumus sains dalam LaTeX/mhchem).
Ekstrak SELURUH poin atau nomor indikator kisi-kisi ke dalam JSON terstruktur:
- nomor: nomor soal atau nomor urut indikator sesuai dokumen (misal "1", "2", "1-3", atau "A.1").
- bab: nama bab, materi pokok, atau kompetensi dasar.
- indikator: kalimat lengkap indikator pencapaian/soal sesuai kisi-kisi.
- levelKognitif: level kognitif bila tertera (misal "C2", "C3", "C4", "L2", "HOTS"), kosongkan "" bila tidak tercantum.
- bentukSoal: bentuk soal bila tertera (misal "Pilihan Ganda", "Esai", "PG Kompleks"), kosongkan "" bila tidak tercantum.
- kataKunci: 3 sampai 6 kata kunci inti untuk pencocokan materi pendukung.
Jangan melewatkan nomor indikator dan jangan mengarang indikator yang tidak tertulis pada kisi-kisi.
`.trim();

  let parsed = null;

  if (provider === 'groq' || provider === 'openrouter') {
    const payload = await prepareOpenAiDocPayload(kisiFileDoc, provider === 'groq' ? 18000 : 34000, 3, null);
    const jsonTemplate = `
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
}`.trim();

    const fullText = `${payload.text ? `ISI FILE KISI-KISI (${kisiFileDoc.fileName}):\n${payload.text}\n\n` : ''}${promptText}\n\n${jsonTemplate}`;
    const userContent = payload.images.length
      ? [
          { type: 'text', text: fullText },
          ...payload.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          }))
        ]
      : fullText;

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda adalah ekstraktor dokumen kisi-kisi ujian yang sangat presisi dan jujur.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      expectJson: true,
      temperature: 0.15,
      maxTokens: 4500
    });
    parsed = parseAiJson(res.text);
  } else {
    const docParts = await buildGeminiDocumentParts(kisiFileDoc, apiKey, null, null);
    const rawJson = await callGemini({
      systemInstruction: `Anda adalah ekstraktor dokumen kisi-kisi ujian yang sangat presisi dan jujur.\n${SCIENCE_FORMAT_RULES}`,
      contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: KISI_SCHEMA,
        temperature: 0.15
      }
    });
    parsed = parseAiJson(rawJson);
  }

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

// STAGE 2: Separate Deep Scan of ONE Source File Against All Indicators (Strict Anti-Hallucination)
const SCAN_SOURCE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          indicatorId: { type: 'STRING' },
          nomor: { type: 'STRING' },
          depth: { type: 'STRING', enum: ['complete', 'partial'] },
          content: { type: 'STRING' },
          formulas: { type: 'ARRAY', items: { type: 'STRING' } },
          citation: { type: 'STRING' }
        },
        required: ['indicatorId', 'nomor', 'depth', 'content', 'citation']
      }
    }
  },
  required: ['findings']
};

export async function scanSingleSourceAgainstIndicators(sourceDoc, indicators) {
  const { apiKey, provider, model } = requireApiConfig();
  const safeFileName = sourceDoc.fileName || sourceDoc.title || 'Dokumen';

  const compactIndicators = indicators.map((ind) => ({
    indicatorId: ind.id,
    nomor: ind.nomor,
    bab: ind.bab,
    indikator: ind.indikator,
    kataKunci: ind.kataKunci || []
  }));

  const promptText = `
Anda sedang memindai SATU dokumen materi berjudul "${safeFileName}" secara terpisah.
Berikut daftar JSON seluruh indikator kisi-kisi ujian sebagai filter ekstraksi:
${JSON.stringify(compactIndicators)}

ATURAN KETAT ANTI-HALUSINASI:
1. Cari dan ekstrak HANYA konsep, definisi, rumus matematika/fisika ($...$ / $$...$$), reaksi kimia ($\\ce{...}$), contoh kasus, dan fakta yang BENAR-BENAR ADA di dalam dokumen "${safeFileName}".
2. DILARANG mengarang atau mengisi indikator yang materinya tidak dibahas di dokumen "${safeFileName}". Jika hanya 2 indikator yang dibahas di file ini, kembalikan hanya 2 item di array "findings". Jika tidak ada satu pun yang cocok, kembalikan { "findings": [] }.
3. Field "depth" diisi "complete" jika dokumen membahas indikator secara memadai, atau "partial" jika hanya menyinggung sepintas/sebagian.
4. Field "citation" WAJIB menyertakan nama file dan lokasi persis, contoh: "[${safeFileName} • Hal. 4]" atau "[${safeFileName} • Slide 6]" atau "[${safeFileName}]".
5. Sertakan rumus penting di dalam "content" (serta ringkasan rumus di array "formulas") dengan LaTeX valid.
`.trim();

  let parsed = null;

  if (provider === 'groq' || provider === 'openrouter') {
    const payload = await prepareOpenAiDocPayload(sourceDoc, provider === 'groq' ? 16000 : 32000, 3, 'examSources');
    if (!payload.text && payload.images.length === 0) {
      return [];
    }

    const jsonTemplate = `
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
}`.trim();

    const fullText = `${payload.text ? `ISI DOKUMEN "${safeFileName}":\n${payload.text}\n\n` : ''}${promptText}\n\n${jsonTemplate}`;
    const userContent = payload.images.length
      ? [
          { type: 'text', text: fullText },
          ...payload.images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
          }))
        ]
      : fullText;

    const res = await callOpenAiCompatible({
      provider,
      apiKey,
      requestedModel: model,
      systemInstruction: `Anda adalah pemindai ekstraksi materi ujian yang jujur dan ketat terhadap sumber dokumen.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      expectJson: true,
      temperature: 0.15,
      maxTokens: 4500
    });
    parsed = parseAiJson(res.text);
  } else {
    const docParts = await buildGeminiDocumentParts(sourceDoc, apiKey, null, 'examSources');
    if (docParts.length === 0) return [];

    const rawJson = await callGemini({
      systemInstruction: `Anda adalah pemindai ekstraksi materi ujian yang jujur dan ketat terhadap sumber dokumen.\n${SCIENCE_FORMAT_RULES}`,
      contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: SCAN_SOURCE_SCHEMA,
        temperature: 0.15
      }
    });
    parsed = parseAiJson(rawJson);
  }

  const validIds = new Set(indicators.map((i) => i.id));
  const nomorToId = new Map(indicators.map((i) => [String(i.nomor).trim().toLowerCase(), i.id]));
  const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];

  return rawFindings
    .map((f) => {
      let resolvedId = String(f?.indicatorId || '').trim();
      if (!validIds.has(resolvedId)) {
        const byNum = nomorToId.get(String(f?.nomor || '').trim().toLowerCase());
        if (byNum) resolvedId = byNum;
      }
      if (!validIds.has(resolvedId)) return null;

      const content = String(f?.content || '').trim();
      if (!content) return null;

      return {
        indicatorId: resolvedId,
        nomor: String(f?.nomor || '').trim(),
        depth: f?.depth === 'partial' ? 'partial' : 'complete',
        content,
        formulas: Array.isArray(f?.formulas) ? f.formulas.map(String).filter(Boolean) : [],
        citation: String(f?.citation || `[${safeFileName}]`).trim(),
        sourceId: sourceDoc.id,
        sourceFileName: safeFileName
      };
    })
    .filter(Boolean);
}

// STAGE 3: Synthesize Unified Cross-Document Summary per Indicator & Automatic Gap Check
const SYNTHESIS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    synthesized: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          indicatorId: { type: 'STRING' },
          coverageStatus: { type: 'STRING', enum: ['covered', 'partial', 'missing'] },
          mappedSummary: { type: 'STRING' }
        },
        required: ['indicatorId', 'coverageStatus', 'mappedSummary']
      }
    }
  },
  required: ['synthesized']
};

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
  const { apiKey, provider, model } = requireApiConfig();

  // Kumpulkan semua temuan dari source yang berstatus 'done'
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

  // Batching AI synthesis hanya untuk indikator yang punya temuan (4 indikator per batch agar rapi & hemat kuota)
  const withFindings = updatedIndicators.filter((ind) => (findingsByIndicator.get(ind.id) || []).length > 0);
  const batchSize = 4;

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
`.trim();

    try {
      let parsed = null;
      if (provider === 'groq' || provider === 'openrouter') {
        const jsonTemplate = `
WAJIB kembalikan objek JSON persis:
{
  "synthesized": [
    {
      "indicatorId": "ind_...",
      "coverageStatus": "covered",
      "mappedSummary": "Rangkuman terpadu Markdown + LaTeX + sitasi [Nama File • Hal. X]"
    }
  ]
}`.trim();

        const res = await callOpenAiCompatible({
          provider,
          apiKey,
          requestedModel: model,
          systemInstruction: `Anda menyintesis catatan ujian lintas dokumen secara presisi tanpa menambah fakta luar.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
          messages: [{ role: 'user', content: `${promptText}\n\n${jsonTemplate}` }],
          expectJson: true,
          temperature: 0.2,
          maxTokens: 4200
        });
        parsed = parseAiJson(res.text);
      } else {
        const rawJson = await callGemini({
          systemInstruction: `Anda menyintesis catatan ujian lintas dokumen secara presisi tanpa menambah fakta luar.\n${SCIENCE_FORMAT_RULES}`,
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: SYNTHESIS_SCHEMA,
            temperature: 0.2
          }
        });
        parsed = parseAiJson(rawJson);
      }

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
      // Fallback aman: tetap pertahankan rangkuman terstruktur hasil pemindaian per file agar data tidak pernah hilang
    }
  }

  return updatedIndicators;
}
