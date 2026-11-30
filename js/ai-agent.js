/* ==========================================================================
   BELAJAR KAPAN: GROQ AI AGENT CLIENT (CLOUDFLARE WORKER PROXY EDITION)
   - Priority Routing:
     1) Custom Groq API Key di Pengaturan (opsional per siswa)
     2) GROQ_PROXY_URL (Cloudflare Worker — default aman untuk sekelas)
     3) DEFAULT_GROQ_API_KEY (darurat lokal saja; KOSONGKAN di repo publik!)
   - Text Models: llama-3.3-70b-versatile (default) / llama-3.1-8b-instant
   - Vision Model: meta-llama/llama-4-scout-17b-16e-instruct (max 4 img/req)
   - Hybrid PDF Scan Auto-Vision Transcription + Smart Chunking Anti-413
   - Exponential Backoff Auto-Retry (2s -> 4s -> 8s) for HTTP 429
   - Strict JSON Mode + Safe LaTeX/mhchem Parser
   ========================================================================== */

import {
  getSettings,
  getActiveModelName,
  getActiveVisionModelName,
  putItem
} from './db.js';
import {
  compressImageBlobToJpeg,
  renderPdfPagesToJpeg
} from './file-parser.js';
import { safeJSONParse } from './renderer.js';
import { showToast } from './ui.js';

/* ==========================================================================
   KONFIGURASI GROQ PROXY (TEMPEL URL CLOUDFLARE WORKER ANDA DI SINI)
   ========================================================================== */
export const GROQ_PROXY_URL = 'https://belajar-kapan-groq.GANTI-SUBDOMAIN-ANDA.workers.dev';
export const DEFAULT_GROQ_API_KEY = ''; // HANYA untuk uji lokal darurat. WAJIB kosong saat push ke GitHub!

export const GROQ_DIRECT_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_TEXT_MODEL = 'llama-3.3-70b-versatile';
export const DEFAULT_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';

const GROQ_TEXT_FALLBACKS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'meta-llama/llama-4-scout-17b-16e-instruct'
];

const GROQ_VISION_FALLBACKS = [
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct'
];

const RETRY_DELAYS_MS = [2000, 4000, 8000];
const VISION_BATCH_SIZE = 4; // Maksimal 4 gambar per permintaan (< 4 MB payload Groq)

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidProxyUrl(url) {
  const clean = String(url || '').trim();
  return /^https?:\/\//i.test(clean) && !clean.includes('GANTI-SUBDOMAIN');
}

export function getGroqConnectionInfo(overridePersonalKey = null) {
  const settings = getSettings();
  const personalKey = String(
    overridePersonalKey !== null ? overridePersonalKey : settings.apiKey || ''
  ).trim();

  if (personalKey) {
    return {
      ready: true,
      mode: 'personal',
      endpoint: GROQ_DIRECT_URL,
      apiKey: personalKey,
      label: 'Menggunakan Groq API Key Pribadi'
    };
  }

  if (isValidProxyUrl(GROQ_PROXY_URL)) {
    return {
      ready: true,
      mode: 'proxy',
      endpoint: GROQ_PROXY_URL.trim(),
      apiKey: '',
      label: 'AI Kelas (Groq) Siap Digunakan'
    };
  }

  if (String(DEFAULT_GROQ_API_KEY || '').trim()) {
    return {
      ready: true,
      mode: 'default-local',
      endpoint: GROQ_DIRECT_URL,
      apiKey: DEFAULT_GROQ_API_KEY.trim(),
      label: 'Mode Lokal Darurat (Groq)'
    };
  }

  return {
    ready: false,
    mode: 'unconfigured',
    endpoint: '',
    apiKey: '',
    label: 'Proxy Worker belum dipasang. Isi URL Worker di js/ai-agent.js atau masukkan Groq API Key pribadi di Pengaturan.'
  };
}

function requireGroqRoute(overridePersonalKey = null) {
  const info = getGroqConnectionInfo(overridePersonalKey);
  if (!info.ready) {
    throw new AiError(
      'Koneksi AI Groq belum aktif. Admin kelas perlu memasang URL Cloudflare Worker di js/ai-agent.js, atau Anda dapat memasukkan Groq API Key pribadi (gsk_...) di Pengaturan.',
      'NO_AI_ROUTE',
      false
    );
  }
  return {
    ...info,
    textModel: getActiveModelName() || DEFAULT_TEXT_MODEL,
    visionModel: getActiveVisionModelName() || DEFAULT_VISION_MODEL
  };
}

async function mapGroqHttpError(response) {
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
      `Akses Groq API ditolak (${status}). Periksa Groq API Key pribadi Anda atau pengaturan Cloudflare Worker.${detail ? ` Detail: ${detail}` : ''}`,
      'AUTH_ERROR',
      false
    );
  }
  if (status === 404) {
    return new AiError(
      `Model Groq tidak ditemukan (${status}).${detail ? ` Detail: ${detail}` : ''}`,
      'MODEL_NOT_FOUND',
      false
    );
  }
  if (status === 413) {
    return new AiError(
      `Ukuran materi melebihi batas satu permintaan Groq (413). Sistem akan memotong materi secara otomatis.${detail ? ` Detail: ${detail}` : ''}`,
      'PAYLOAD_TOO_LARGE',
      false
    );
  }
  if (status === 429) {
    return new AiError(
      `Antrean AI kelas sedang padat (429). Tunggu beberapa detik lalu coba kembali.${detail ? ` Detail: ${detail}` : ''}`,
      'RATE_LIMIT',
      true
    );
  }
  if (status === 400) {
    return new AiError(
      `Permintaan ditolak oleh server Groq (400).${detail ? ` Detail: ${detail}` : ''}`,
      'BAD_REQUEST',
      false
    );
  }
  if (status >= 500) {
    return new AiError(
      `Server AI Groq sedang sibuk (${status}). Coba ulangi beberapa saat lagi.`,
      'SERVER_ERROR',
      true
    );
  }
  return new AiError(`Terjadi kesalahan Groq API (${status}). ${detail}`, 'HTTP_ERROR', false);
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
      throw new AiError('Format respons AI bukan JSON yang valid. Klik Coba Lagi.', 'JSON_PARSE_ERROR', true);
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
   CORE GROQ CHAT COMPLETIONS CLIENT (EXPONENTIAL BACKOFF 2s -> 4s -> 8s)
   ========================================================================== */
function buildModelCandidates(preferredModel, isVision) {
  const defaults = isVision ? GROQ_VISION_FALLBACKS : GROQ_TEXT_FALLBACKS;
  const cleanPref = String(preferredModel || '').trim();
  const list = cleanPref ? [cleanPref, ...defaults] : [...defaults];
  return [...new Set(list)];
}

async function callGroq({
  messages,
  systemInstruction = '',
  expectJson = false,
  isVision = false,
  temperature = 0.3,
  maxTokens = 4096,
  overrideKey = null,
  overrideModel = null,
  onStatus = null
}) {
  const route = requireGroqRoute(overrideKey);
  const preferredModel = overrideModel || (isVision ? route.visionModel : route.textModel);
  const candidates = buildModelCandidates(preferredModel, isVision);

  const fullMessages = systemInstruction
    ? [{ role: 'system', content: systemInstruction }, ...messages]
    : [...messages];

  const headers = { 'Content-Type': 'application/json' };
  if (route.apiKey) {
    headers.Authorization = `Bearer ${route.apiKey}`;
  }

  let lastError = null;
  let notifiedBusy429 = false;

  for (let mIdx = 0; mIdx < candidates.length; mIdx += 1) {
    const modelName = candidates[mIdx];
    const hasMoreModels = mIdx < candidates.length - 1;
    let useJsonFormat = expectJson;

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      const payload = {
        model: modelName,
        messages: fullMessages,
        temperature,
        max_tokens: maxTokens
      };
      if (useJsonFormat) {
        payload.response_format = { type: 'json_object' };
      }

      try {
        const response = await fetch(route.endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });

        if (!response.ok) {
          const mapped = await mapGroqHttpError(response);
          const msgLower = String(mapped.message || '').toLowerCase();

          // Fallback bila model menolak response_format json_object
          if (response.status === 400 && useJsonFormat && /json|response_format/i.test(msgLower)) {
            useJsonFormat = false;
            continue;
          }

          // Exponential backoff 2s -> 4s -> 8s saat HTTP 429 (kelas ramai)
          if (response.status === 429) {
            lastError = mapped;
            if (attempt < RETRY_DELAYS_MS.length) {
              const retryAfterSec = Number(response.headers.get('Retry-After') || 0);
              const delayMs = retryAfterSec > 0 && retryAfterSec <= 12
                ? retryAfterSec * 1000
                : RETRY_DELAYS_MS[attempt];

              if (!notifiedBusy429) {
                notifiedBusy429 = true;
                showToast('Antrean AI sedang padat, mencoba ulang otomatis...');
              }
              if (onStatus) {
                onStatus(`Antrean AI sedang padat, mencoba ulang otomatis dalam ${Math.round(delayMs / 1000)} detik...`);
              }
              await sleep(delayMs);
              continue;
            }
            if (hasMoreModels) break;
            throw mapped;
          }

          // Pindah model cadangan bila 404 / decommissioned / 5xx
          if (
            [404, 500, 502, 503].includes(response.status) ||
            /decommission|not found|does not exist/i.test(msgLower)
          ) {
            lastError = mapped;
            if (hasMoreModels) break;
            if (attempt < 2) {
              await sleep(RETRY_DELAYS_MS[attempt]);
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
            ? content.map((part) => part?.text || '').join('\n').trim()
            : '';

        if (!outputText) {
          throw new AiError('Server AI Groq mengembalikan respons kosong. Coba ulangi.', 'EMPTY_RESPONSE', true);
        }

        return {
          text: outputText,
          usedModel: modelName,
          routeLabel: route.label
        };
      } catch (err) {
        if (err instanceof AiError) {
          if (err.code === 'AUTH_ERROR' || err.code === 'NO_AI_ROUTE') throw err;
          lastError = err;
          if (hasMoreModels && err.code !== 'PAYLOAD_TOO_LARGE') break;
          if (err.retryable && attempt < 2) {
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }
          throw err;
        }

        const netErr = new AiError(
          'Gagal terhubung ke server AI Groq. Periksa koneksi internet atau URL Cloudflare Worker.',
          'NETWORK_ERROR',
          true
        );
        lastError = netErr;
        if (attempt < 2) {
          await sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw netErr;
      }
    }
  }

  throw lastError || new AiError('Permintaan ke Groq AI gagal diselesaikan.', 'UNKNOWN_ERROR', true);
}

/* ==========================================================================
   HYBRID VISION TRANSCRIPTION (PDF SCAN & FOTO RUMUS, MAX 4 IMAGES / REQ)
   ========================================================================== */
async function ensureDocumentTextReady(doc, onProgress = null, persistStore = null) {
  if (!doc) return '';

  let existingText = String(doc.extractedText || '').trim();
  const needsVision = Boolean(doc.needsVisionExtraction) || (doc.fileType === 'image' && existingText.length < 40);

  if (!needsVision && existingText.length >= 40) {
    return existingText;
  }

  // Siapkan gambar JPEG terkompresi dari mediaImages atau dari fileBlob lokal
  let images = Array.isArray(doc.mediaImages) ? [...doc.mediaImages] : [];

  if (!images.length && doc.fileBlob instanceof Blob) {
    if (doc.fileType === 'image') {
      const comp = await compressImageBlobToJpeg(doc.fileBlob, 1400, 0.82);
      images = [{ pageNumber: 1, label: 'Gambar', mimeType: comp.mimeType, base64: comp.base64 }];
    } else if (doc.fileType === 'pdf') {
      if (onProgress) onProgress('Merender halaman PDF scan menjadi gambar jernih...');
      images = await renderPdfPagesToJpeg(doc.fileBlob, {
        maxPages: 16,
        maxWidth: 1400,
        quality: 0.8
      });
    }
  }

  if (!images.length) {
    return existingText;
  }

  const transcribedChunks = [];
  const totalBatches = Math.ceil(images.length / VISION_BATCH_SIZE);

  for (let b = 0; b < totalBatches; b += 1) {
    const batch = images.slice(b * VISION_BATCH_SIZE, (b + 1) * VISION_BATCH_SIZE);
    const labels = batch.map((img) => img.label || `Hal. ${img.pageNumber || b + 1}`).join(', ');

    if (onProgress) {
      onProgress(`Membaca teks & rumus visual (${labels}) dengan Groq Vision (${b + 1}/${totalBatches})...`);
    }

    const userContent = [
      {
        type: 'text',
        text: `Transkripsikan secara lengkap, akurat, dan terstruktur seluruh teks, judul, tabel, diagram, rumus matematika/fisika (dalam LaTeX $...$ dan $$...$$), serta reaksi kimia (dalam $\\ce{...}$) dari gambar berikut (${labels}). Awali setiap bagian halaman dengan penanda persis seperti [Hal. 1] atau [Gambar]. Jangan mengarang isi yang tidak tertulis pada gambar.`
      },
      ...batch.map((img) => ({
        type: 'image_url',
        image_url: { url: `data:${img.mimeType || 'image/jpeg'};base64,${img.base64}` }
      }))
    ];

    const res = await callGroq({
      systemInstruction: `Anda adalah pembaca OCR akademis sains & matematika presisi tinggi.\n${SCIENCE_FORMAT_RULES}`,
      messages: [{ role: 'user', content: userContent }],
      isVision: true,
      expectJson: false,
      temperature: 0.1,
      maxTokens: 3200,
      onStatus: onProgress
    });

    if (res.text) {
      transcribedChunks.push(res.text);
    }
  }

  const combinedVisionText = transcribedChunks.join('\n\n').trim();
  if (combinedVisionText) {
    existingText = existingText
      ? `${existingText}\n\n${combinedVisionText}`
      : combinedVisionText;
    doc.extractedText = existingText;
    doc.needsVisionExtraction = false;

    if (persistStore && doc.id) {
      try {
        await putItem(persistStore, doc);
      } catch {
        // Abaikan jika gagal menyimpan cache teks sementara
      }
    }
  }

  return existingText;
}

/* ==========================================================================
   SMART CHUNKING HELPER (PREVENTS 413 / CONTEXT LENGTH EXCEEDED)
   ========================================================================== */
function smartTrimText(text, maxChars = 16000) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) return clean;

  // Pertahankan bagian awal (70%) dan bagian akhir (30%) agar kesimpulan/halaman akhir tetap terbaca
  const headChars = Math.floor(maxChars * 0.72);
  const tailChars = Math.floor(maxChars * 0.25);
  return `${clean.slice(0, headChars)}\n\n[... sebagian teks tengah dipersingkat agar sesuai batas kapasitas model ...]\n\n${clean.slice(-tailChars)}`;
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
   1. TEST GROQ API CONNECTION
   ========================================================================== */
export async function testApiConnection(overridePersonalKey = '', overrideModel = '') {
  const cleanKey = String(overridePersonalKey || '').trim();
  const cleanModel = String(overrideModel || '').trim() || getActiveModelName();

  const res = await callGroq({
    overrideKey: cleanKey || null,
    overrideModel: cleanModel,
    systemInstruction: 'Balas sangat singkat.',
    messages: [{ role: 'user', content: 'Balas hanya dengan kata: OK' }],
    expectJson: false,
    isVision: false,
    temperature: 0,
    maxTokens: 16
  });

  return {
    ok: true,
    model: `${res.usedModel} (${res.routeLabel})`,
    reply: res.text
  };
}

/* ==========================================================================
   2. STRUCTURED SUMMARY GENERATOR (WITH CITATIONS & SMART CHUNKING)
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
      : []
  };
}

export async function generateDocumentSummary(doc, onProgress = null) {
  const fullText = await ensureDocumentTextReady(doc, onProgress, 'documents');
  if (!fullText) {
    throw new AiError(
      'Tidak ada teks maupun gambar terbaca dari dokumen ini. Pastikan berkas tidak rusak atau terkunci password.',
      'EMPTY_DOCUMENT',
      false
    );
  }

  if (onProgress) onProgress('Menyusun rangkuman terstruktur, rumus sains, dan sitasi...');
  const safeText = smartTrimText(fullText, 18000);

  const promptText = `
ISI DOKUMEN "${doc.title}" (${(doc.fileType || 'FILE').toUpperCase()}):
${safeText}

TUGAS:
Analisis dokumen belajar "${doc.title}" secara menyeluruh dan hasilkan rangkuman belajar terstruktur dalam format JSON.
Instruksi spesifik:
- executiveSummary: ringkasan padat 1 sampai 2 paragraf yang mencakup inti seluruh dokumen beserta sitasinya.
- subtopics: daftar 3 sampai 8 nama sub-bab/topik spesifik yang dibahas di dokumen (selaras dengan judul pada keyConcepts agar mudah dinavigasi).
- keyConcepts: 4 sampai 10 konsep utama beserta penjelasan runtut dan sitasi tepat (misalnya "[Hal. 3]", "[Slide 5]", "[Bagian 2]", atau "[Gambar]").
- formulas: daftar seluruh rumus matematika, fisika, reaksi kimia, definisi formal, atau algoritma penting yang muncul. Jika materi non-eksakta, isi dengan definisi atau aturan kunci penting. Tulis rumus dengan LaTeX ($...$ / $$...$$) dan kimia dengan $\\ce{...}$.
- pitfalls: 3 sampai 5 poin rawan salah yang sering mengecoh pelajar saat ujian pada materi ini beserta koreksinya dan sitasi.

WAJIB kembalikan objek JSON dengan struktur persis berikut:
{
  "executiveSummary": "string",
  "subtopics": ["string"],
  "keyConcepts": [{ "title": "string", "explanation": "string", "citation": "[Hal. 1]" }],
  "formulas": [{ "name": "string", "expression": "$$...$$", "notes": "string", "citation": "[Hal. 1]" }],
  "pitfalls": [{ "mistake": "string", "correction": "string", "citation": "[Hal. 1]" }]
}
`.trim();

  const res = await callGroq({
    systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut yang menyusun rangkuman akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    messages: [{ role: 'user', content: promptText }],
    expectJson: true,
    isVision: false,
    temperature: 0.25,
    maxTokens: 4096,
    onStatus: onProgress
  });

  return normalizeSummaryResult(parseAiJson(res.text));
}

/* ==========================================================================
   3. QUIZ & EXAM QUESTION GENERATOR (KISI-KISI & PINNED NOTE AWARE)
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
      .slice(0, 35)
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

  const textBlocks = [];
  if (config.examMappedContext) {
    textBlocks.push(`=== RANGKUMAN HASIL PEMETAAN KISI-KISI ===\n${smartTrimText(config.examMappedContext, 12000)}`);
  }

  const remainingBudget = Math.max(4000, 16000 - (config.examMappedContext ? 8000 : 0));
  const perDocChars = docList.length > 0 ? Math.max(2200, Math.floor(remainingBudget / docList.length)) : 0;

  for (const doc of docList) {
    const readyText = await ensureDocumentTextReady(doc, null, null);
    const compactSummary = buildCompactSummaryContext(doc);
    textBlocks.push(
      `=== SUMBER DOKUMEN: ${doc.title || doc.fileName} ===\n${compactSummary}\n${smartTrimText(readyText, perDocChars)}`
    );
  }

  const typeDirective = config.questionType === 'mcq'
    ? 'Semua soal WAJIB bertipe "mcq" (pilihan ganda 4 opsi).'
    : config.questionType === 'essay'
      ? 'Semua soal WAJIB bertipe "essay" (isian/uraian singkat, array options dikosongkan []).'
      : 'Buat campuran proporsional sekitar 70% "mcq" dan 30% "essay".';

  const kisiDirective = buildKisiBenchmarkPrompt(config);

  const promptText = `
${textBlocks.join('\n\n')}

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

  const res = await callGroq({
    systemInstruction: `Anda adalah pembuat soal ujian profesional dengan ketelitian matematis dan ilmiah tinggi.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    messages: [{ role: 'user', content: promptText }],
    expectJson: true,
    isVision: false,
    temperature: 0.35,
    maxTokens: 6000
  });

  return normalizeQuizList(parseAiJson(res.text), fallbackTitle, fallbackIndNum);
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

  const res = await callGroq({
    systemInstruction: `Anda adalah penilai esai akademis yang teliti terhadap konsep, satuan, dan langkah matematis.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    messages: [{ role: 'user', content: prompt }],
    expectJson: true,
    isVision: false,
    temperature: 0.15,
    maxTokens: 1200
  });

  const raw = parseAiJson(res.text);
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
  const readyText = await ensureDocumentTextReady(doc, null, 'documents');
  const compactSummary = buildCompactSummaryContext(doc);

  const avoidText = existingFronts.length
    ? `\nHindari mengulang pertanyaan yang sudah ada ini:\n- ${existingFronts.slice(0, 25).join('\n- ')}`
    : '';

  const promptText = `
${compactSummary}

TEKS DOKUMEN:
${smartTrimText(readyText, 14000)}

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

  const res = await callGroq({
    systemInstruction: `Anda merancang kartu Spaced Repetition (Active Recall) yang ringkas dan akurat.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    messages: [{ role: 'user', content: promptText }],
    expectJson: true,
    isVision: false,
    temperature: 0.35,
    maxTokens: 3200
  });

  const parsed = parseAiJson(res.text);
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
   6. AI TUTOR CHATBOX (DIRECT / SOCRATIC / FEYNMAN + VISION + PINNED NOTE)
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
    ? `KONTEKS PAKET PERSIAPAN UJIAN (KISI-KISI AKTIF):\n${smartTrimText(examPackContext, 11000)}`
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

  const messages = [];

  if (doc && !examPackContext) {
    const readyText = String(doc.extractedText || '').trim();
    if (readyText) {
      messages.push({
        role: 'user',
        content: `Referensi dokumen utama (${doc.title}):\n${smartTrimText(readyText, 9500)}`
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

  const hasImage = Boolean(attachedImage && attachedImage.base64 && attachedImage.mimeType);
  if (hasImage) {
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

  const res = await callGroq({
    systemInstruction: getTutorSystemPrompt(mode, doc, pinnedNote, examPackContext),
    messages,
    expectJson: false,
    isVision: hasImage,
    temperature: mode === 'feynman' ? 0.3 : 0.45,
    maxTokens: 2500
  });

  return res.text;
}

/* ==========================================================================
   7. EXAM PREP 3-STAGE SEPARATE SCANNING PIPELINE (GROQ HYBRID)
   ========================================================================== */

// STAGE 1: Extract Structured Kisi-Kisi Indicators from 1 File
export async function extractKisiKisiStructure(kisiFileDoc, onProgress = null) {
  const readyText = await ensureDocumentTextReady(kisiFileDoc, onProgress, null);
  if (!readyText) {
    throw new AiError('Isi file kisi-kisi tidak dapat dibaca. Coba unggah PDF/Word/foto yang lebih jelas.', 'EMPTY_KISI', false);
  }

  const promptText = `
ISI FILE KISI-KISI (${kisiFileDoc.fileName || 'Kisi-Kisi'}):
${smartTrimText(readyText, 18000)}

TUGAS:
Pindai dokumen Kisi-Kisi Ujian ini secara teliti (termasuk struktur tabel, nomor soal/indikator, dan rumus sains dalam LaTeX/mhchem).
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

  const res = await callGroq({
    systemInstruction: `Anda adalah ekstraktor dokumen kisi-kisi ujian yang sangat presisi dan jujur.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
    messages: [{ role: 'user', content: promptText }],
    expectJson: true,
    isVision: false,
    temperature: 0.15,
    maxTokens: 4500,
    onStatus: onProgress
  });

  const parsed = parseAiJson(res.text);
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

// STAGE 2: Separate Deep Scan of ONE Source File Against All Indicators (Smart Chunking)
function splitTextIntoChunks(text, chunkSize = 14000) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) return [clean];

  const chunks = [];
  let cursor = 0;
  while (cursor < clean.length && chunks.length < 3) {
    let end = Math.min(clean.length, cursor + chunkSize);
    if (end < clean.length) {
      const breakIdx = clean.lastIndexOf('\n\n', end);
      if (breakIdx > cursor + Math.floor(chunkSize * 0.6)) {
        end = breakIdx;
      }
    }
    chunks.push(clean.slice(cursor, end).trim());
    cursor = end;
  }
  return chunks.filter(Boolean);
}

export async function scanSingleSourceAgainstIndicators(sourceDoc, indicators, onProgress = null) {
  const safeFileName = sourceDoc.fileName || sourceDoc.title || 'Dokumen';
  const readyText = await ensureDocumentTextReady(sourceDoc, onProgress, 'examSources');
  if (!readyText) return [];

  const compactIndicators = indicators.map((ind) => ({
    indicatorId: ind.id,
    nomor: ind.nomor,
    bab: ind.bab,
    indikator: ind.indikator,
    kataKunci: ind.kataKunci || []
  }));

  const chunks = splitTextIntoChunks(readyText, 13500);
  const validIds = new Set(indicators.map((i) => i.id));
  const nomorToId = new Map(indicators.map((i) => [String(i.nomor).trim().toLowerCase(), i.id]));
  const mergedByIndicator = new Map();

  for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
    const chunkLabel = chunks.length > 1 ? ` (Bagian ${cIdx + 1}/${chunks.length})` : '';
    const promptText = `
ISI DOKUMEN "${safeFileName}"${chunkLabel}:
${chunks[cIdx]}

DAFTAR INDIKATOR KISI-KISI (FILTER EKSTRAKSI):
${JSON.stringify(compactIndicators)}

ATURAN KETAT ANTI-HALUSINASI:
1. Cari dan ekstrak HANYA konsep, definisi, rumus matematika/fisika ($...$ / $$...$$), reaksi kimia ($\\ce{...}$), contoh kasus, dan fakta yang BENAR-BENAR ADA di dalam teks dokumen "${safeFileName}" di atas.
2. DILARANG mengarang atau mengisi indikator yang materinya tidak dibahas di dokumen ini. Jika tidak ada yang cocok, kembalikan { "findings": [] }.
3. Field "depth" diisi "complete" jika dokumen membahas indikator secara memadai, atau "partial" jika hanya menyinggung sebagian.
4. Field "citation" WAJIB menyertakan nama file dan lokasi persis, contoh: "[${safeFileName} • Hal. 4]" atau "[${safeFileName} • Slide 6]" atau "[${safeFileName}]".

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

    const res = await callGroq({
      systemInstruction: `Anda adalah pemindai ekstraksi materi ujian yang jujur dan ketat terhadap sumber dokumen.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
      messages: [{ role: 'user', content: promptText }],
      expectJson: true,
      isVision: false,
      temperature: 0.15,
      maxTokens: 4200,
      onStatus: onProgress
    });

    const parsed = parseAiJson(res.text);
    const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];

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
  }

  return Array.from(mergedByIndicator.values());
}

// STAGE 3: Synthesize Unified Cross-Document Summary per Indicator & Gap Check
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
      const res = await callGroq({
        systemInstruction: `Anda menyintesis catatan ujian lintas dokumen secara presisi tanpa menambah fakta luar.\n${SCIENCE_FORMAT_RULES}\n${STRICT_JSON_RULES}`,
        messages: [{ role: 'user', content: promptText }],
        expectJson: true,
        isVision: false,
        temperature: 0.2,
        maxTokens: 4200,
        onStatus: onProgress
      });

      const parsed = parseAiJson(res.text);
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
