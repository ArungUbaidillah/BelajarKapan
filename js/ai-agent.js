/* ==========================================================================
   BELAJAR KAPAN: GEMINI MULTIMODAL AI AGENT CLIENT
   Auto-detects Google AI Studio (AIza...) & Vertex AI Express Mode (AQ....)
   Supports inlineData (<=15MB), Gemini File API (>15MB for AIza),
   Structured JSON, Direct/Socratic/Feynman Modes & Resilient Error Handling
   ========================================================================== */

import { getSettings, getActiveModelName, putItem } from './db.js';
import { blobToBase64 } from './file-parser.js';
import { safeJSONParse } from './renderer.js';

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google';
const UPLOAD_BASE = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const INLINE_SIZE_LIMIT = 15 * 1024 * 1024; // 15 MB

const SCIENCE_FORMAT_RULES = `
ATURAN PENULISAN SIMBOL SAINS DAN MATEMATIKA (WAJIB DIPATUHI):
1. Tulis seluruh ekspresi matematika dan fisika dalam sintaks LaTeX standar: gunakan $...$ untuk rumus inline dan $$...$$ untuk persamaan blok.
2. Tulis seluruh rumus dan reaksi kimia menggunakan sintaks mhchem \\ce{...} di dalam tanda dolar, contoh: $\\ce{2H2 + O2 -> 2H2O}$ atau $\\ce{SO4^{2-}}$.
3. Pertahankan notasi asli dokumen, termasuk notasi logaritma Indonesia seperti \${}^{2}\\log 8\$, vektor $\\vec{F}$, integral, matriks, pangkat, dan satuan SI.
4. DILARANG menggunakan karakter em dash (tanda pisah panjang). Gunakan koma, titik, titik dua, atau tanda kurung.
5. Gunakan bahasa Indonesia yang jernih, akademis, presisi, dan mudah dipahami pelajar.
6. Selalu sertakan penanda sitasi sumber yang jujur sesuai dokumen seperti [Hal. 4], [Slide 2], [Bagian 3], atau [Gambar]. Jangan mengarang halaman yang tidak ada.
`.trim();

export class AiError extends Error {
  constructor(message, code = 'AI_ERROR', retryable = false) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.retryable = retryable;
  }
}

function isVertexExpressKey(apiKey) {
  return String(apiKey || '').trim().startsWith('AQ.');
}

function normalizeModelName(model) {
  return String(model || 'gemini-2.5-flash')
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/^models\//i, '');
}

function buildGenerateEndpoint(model, apiKey) {
  const cleanModel = encodeURIComponent(normalizeModelName(model));
  const cleanKey = encodeURIComponent(apiKey.trim());
  if (isVertexExpressKey(apiKey)) {
    return `${VERTEX_EXPRESS_BASE}/models/${cleanModel}:generateContent?key=${cleanKey}`;
  }
  return `${AI_STUDIO_BASE}/models/${cleanModel}:generateContent?key=${cleanKey}`;
}

function requireApiConfig() {
  const settings = getSettings();
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    throw new AiError(
      'Gemini API Key belum diisi. Buka Pengaturan lalu masukkan API Key pribadi Anda.',
      'NO_API_KEY',
      false
    );
  }
  return { apiKey, model: normalizeModelName(getActiveModelName()) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapHttpError(response) {
  let detail = '';
  try {
    const errJson = await response.json();
    detail = errJson?.error?.message || '';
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
      `Model Gemini tidak ditemukan (${status}).${detail ? ` Detail: ${detail}` : ' Cek nama model di Pengaturan atau gunakan gemini-2.5-flash.'}`,
      'MODEL_NOT_FOUND',
      false
    );
  }
  if (status === 429) {
    return new AiError(
      'Kuota permintaan Gemini API sedang mencapai batas sementara (429). Tunggu beberapa detik lalu coba lagi.',
      'RATE_LIMIT',
      true
    );
  }
  if (status === 400) {
    return new AiError(
      `Permintaan ditolak oleh server Gemini (400).${detail ? ` Detail: ${detail}` : ' Periksa ukuran berkas atau nama model.'}`,
      'BAD_REQUEST',
      false
    );
  }
  if (status >= 500) {
    return new AiError(
      `Server Gemini sedang sibuk (${status}). Coba ulangi beberapa saat lagi.`,
      'SERVER_ERROR',
      true
    );
  }
  return new AiError(`Terjadi kesalahan API (${status}). ${detail}`, 'HTTP_ERROR', false);
}

/* ==========================================================================
   GEMINI FILE API (RESUMABLE UPLOAD FOR FILES > 15 MB, AI STUDIO KEYS ONLY)
   ========================================================================== */

async function uploadFileToGemini(blob, mimeType, displayName, apiKey) {
  if (isVertexExpressKey(apiKey)) {
    throw new AiError(
      'Kunci Vertex AI Express (AQ.) hanya mendukung unggah dokumen hingga 15 MB. Kompres PDF di bawah 15 MB atau gunakan API Key AIza... dari aistudio.google.com.',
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

  if (!startRes.ok) {
    throw await mapHttpError(startRes);
  }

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

  if (!uploadRes.ok) {
    throw await mapHttpError(uploadRes);
  }

  const uploadData = await uploadRes.json();
  const fileInfo = uploadData.file || uploadData;
  const fileName = fileInfo.name;
  let state = fileInfo.state;

  const maxPollAttempts = 20;
  for (let attempt = 0; attempt < maxPollAttempts && state === 'PROCESSING'; attempt += 1) {
    await sleep(1800);
    const pollRes = await fetch(`${AI_STUDIO_BASE}/${fileName}?key=${encodeURIComponent(apiKey)}`);
    if (!pollRes.ok) throw await mapHttpError(pollRes);
    const pollJson = await pollRes.json();
    state = pollJson.state;
    if (state === 'FAILED') {
      throw new AiError('Gemini gagal memproses berkas besar ini.', 'FILE_PROCESS_FAILED', false);
    }
  }

  if (!fileInfo.uri) {
    throw new AiError('URI berkas Gemini tidak ditemukan setelah unggah.', 'UPLOAD_NO_URI', false);
  }

  return {
    uri: fileInfo.uri,
    expiry: Date.now() + 45 * 60 * 60 * 1000
  };
}

/**
 * Menyusun parts multimodal dari satu dokumen belajar (PDF/Gambar native, DOCX/PPTX teks + media).
 */
async function buildDocumentParts(doc, apiKey, onProgress = null) {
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

      // File > 15 MB: gunakan Gemini File API (khusus AIza...)
      if (!isVertexExpressKey(apiKey) && doc.geminiFileUri && doc.geminiFileExpiry && doc.geminiFileExpiry > Date.now()) {
        parts.push({
          fileData: {
            mimeType: doc.mimeType || 'application/pdf',
            fileUri: doc.geminiFileUri
          }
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
      await putItem('documents', doc);

      parts.push({
        fileData: {
          mimeType: doc.mimeType || 'application/pdf',
          fileUri: uploaded.uri
        }
      });
      return parts;
    }

    if (doc.mediaImages && doc.mediaImages.length > 0) {
      doc.mediaImages.forEach((img) => {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
      });
    }
    if (doc.extractedText) {
      parts.push({ text: `TEKS DOKUMEN (${doc.title}):\n${doc.extractedText.slice(0, 60000)}` });
    }
    return parts;
  }

  if (doc.extractedText) {
    parts.push({
      text: `ISI DOKUMEN "${doc.title}" (${doc.fileType.toUpperCase()}):\n${doc.extractedText.slice(0, 90000)}`
    });
  }

  if (Array.isArray(doc.mediaImages) && doc.mediaImages.length > 0) {
    doc.mediaImages.slice(0, 8).forEach((img) => {
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.base64
        }
      });
    });
  }

  return parts;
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

/* ==========================================================================
   CORE REQUEST DISPATCHER WITH BACKOFF RETRY
   ========================================================================== */

async function callGemini({ contents, systemInstruction, generationConfig = {}, overrideKey = null, overrideModel = null }) {
  const config = overrideKey && overrideModel
    ? { apiKey: overrideKey.trim(), model: normalizeModelName(overrideModel) }
    : requireApiConfig();

  const endpoint = buildGenerateEndpoint(config.model, config.apiKey);
  const body = { contents, generationConfig };

  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        const mapped = await mapHttpError(response);
        if (mapped.retryable && attempt < maxAttempts) {
          lastError = mapped;
          await sleep(1200 * attempt);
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
        throw new AiError(`AI tidak mengembalikan isi jawaban (status: ${finishReason}). Coba ulangi permintaan.`, 'EMPTY_RESPONSE', true);
      }

      return outputText;
    } catch (err) {
      if (err instanceof AiError) {
        if (err.retryable && attempt < maxAttempts) {
          lastError = err;
          await sleep(1200 * attempt);
          continue;
        }
        throw err;
      }

      const netErr = new AiError(
        'Gagal terhubung ke server Gemini API. Periksa koneksi internet Anda lalu coba lagi.',
        'NETWORK_ERROR',
        true
      );
      if (attempt < maxAttempts) {
        lastError = netErr;
        await sleep(1000 * attempt);
        continue;
      }
      throw lastError || netErr;
    }
  }

  throw lastError || new AiError('Permintaan ke AI gagal diselesaikan.', 'UNKNOWN_ERROR', true);
}

/* ==========================================================================
   1. TEST API CONNECTION
   ========================================================================== */

export async function testApiConnection(apiKey, model) {
  if (!apiKey || !apiKey.trim()) {
    throw new AiError('Masukkan Gemini API Key terlebih dahulu sebelum mengetes koneksi.', 'NO_API_KEY', false);
  }
  const activeModel = normalizeModelName(model || 'gemini-2.5-flash');
  const providerLabel = isVertexExpressKey(apiKey) ? 'Vertex AI Express' : 'Google AI Studio';

  const reply = await callGemini({
    overrideKey: apiKey,
    overrideModel: activeModel,
    contents: [{ role: 'user', parts: [{ text: 'Balas hanya dengan kata: OK' }] }],
    generationConfig: { maxOutputTokens: 16, temperature: 0 }
  });
  return { ok: true, model: `${activeModel} (${providerLabel})`, reply };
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

export async function generateDocumentSummary(doc, onProgress = null) {
  const { apiKey } = requireApiConfig();
  const docParts = await buildDocumentParts(doc, apiKey, onProgress);

  if (onProgress) onProgress('Menyusun rangkuman terstruktur, rumus, dan sitasi...');

  const promptText = `
Analisis dokumen belajar ini secara menyeluruh dan hasilkan rangkuman belajar terstruktur dalam format JSON.
Instruksi spesifik:
- executiveSummary: ringkasan padat 1 sampai 2 paragraf yang mencakup inti seluruh dokumen beserta sitasinya.
- subtopics: daftar 3 sampai 8 nama sub-bab/topik spesifik yang dibahas di dokumen.
- keyConcepts: 4 sampai 10 konsep utama beserta penjelasan runtut dan sitasi tepat (misalnya "[Hal. 3]" atau "[Slide 5]" atau "[Bagian 2]" atau "[Gambar]").
- formulas: daftar seluruh rumus matematika, fisika, reaksi kimia, definisi formal, atau algoritma penting yang muncul. Jika materi non-eksakta, isi dengan definisi atau aturan kunci penting. Pastikan penulisan rumus memakai LaTeX ($...$ atau $$...$$) dan reaksi kimia memakai $\\ce{...}$.
- pitfalls: 3 sampai 5 poin rawan salah yang sering mengecoh pelajar saat ujian pada materi ini beserta koreksinya dan sitasi.
`.trim();

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah asisten studi akademis tingkat lanjut yang menyusun rangkuman akurat tanpa halusinasi.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: SUMMARY_SCHEMA,
      temperature: 0.25
    }
  });

  return safeJSONParse(rawJson);
}

/* ==========================================================================
   3. QUIZ & EXAM QUESTION GENERATOR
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

export async function generateQuizQuestions(docs, config) {
  const { apiKey } = requireApiConfig();
  const docList = Array.isArray(docs) ? docs : [docs];
  const parts = [];

  for (const doc of docList) {
    if (docList.length <= 2) {
      const dParts = await buildDocumentParts(doc, apiKey);
      parts.push({ text: `=== SUMBER DOKUMEN: ${doc.title} ===` }, ...dParts);
    } else {
      const textChunk = doc.extractedText ? doc.extractedText.slice(0, 22000) : '';
      parts.push({
        text: `=== SUMBER DOKUMEN: ${doc.title} ===\n${buildCompactSummaryContext(doc)}\n${textChunk}`
      });
    }
  }

  const typeDirective = config.questionType === 'mcq'
    ? 'Semua soal WAJIB bertipe "mcq" (pilihan ganda 4 opsi A, B, C, D).'
    : config.questionType === 'essay'
      ? 'Semua soal WAJIB bertipe "essay" (isian/uraian singkat, array options dikosongkan []).'
      : 'Buat campuran proporsional sekitar 70% "mcq" dan 30% "essay".';

  const promptText = `
Buat tepat ${config.count} soal evaluasi belajar berdasarkan dokumen sumber di atas.
- Tingkat kesulitan: ${config.difficulty}.
- Aturan tipe soal: ${typeDirective}
- Untuk soal "mcq": array "options" harus berisi tepat 4 teks pilihan jawaban (tanpa huruf A./B. di depan), dan "correctAnswer" harus sama persis dengan salah satu isi teks di array "options".
- Untuk soal "essay": array "options" harus [] (kosong), dan "correctAnswer" berisi kunci jawaban lengkap dan ringkas.
- Field "topic" wajib berisi nama sub-bab/topik spesifik (konsisten antar soal dengan sub-bab sama agar akurat untuk laporan breakdown per sub-bab).
- Field "explanation" wajib menjelaskan langkah penyelesaian konkret dan kenapa opsi lain salah.
- Field "citation" wajib menyertakan referensi sumber seperti "[Hal. 2]" atau "[Slide 4]".
- Field "sourceDocTitle" wajib diisi nama dokumen sumber soal tersebut.
`.trim();

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah pembuat soal ujian profesional dengan ketelitian matematis dan ilmiah tinggi.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...parts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: QUIZ_SCHEMA,
      temperature: 0.4
    }
  });

  const parsed = safeJSONParse(rawJson);
  const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
  return questions.map((q, idx) => ({
    id: `q_${Date.now()}_${idx}`,
    type: q.type === 'essay' ? 'essay' : 'mcq',
    topic: q.topic || 'Konsep Umum',
    question: q.question || '',
    options: Array.isArray(q.options) ? q.options : [],
    correctAnswer: q.correctAnswer || '',
    explanation: q.explanation || '',
    citation: q.citation || '[Dokumen]',
    sourceDocTitle: q.sourceDocTitle || docList[0]?.title || 'Dokumen'
  }));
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
`.trim();

  const rawJson = await callGemini({
    systemInstruction: `Anda adalah penilai esai akademis yang teliti terhadap konsep, satuan, dan langkah matematis.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: ESSAY_EVAL_SCHEMA,
      temperature: 0.15
    }
  });

  return safeJSONParse(rawJson);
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
  const { apiKey } = requireApiConfig();
  const docParts = await buildDocumentParts(doc, apiKey);

  const avoidText = existingFronts.length
    ? `\nHindari mengulang pertanyaan yang sudah ada ini:\n- ${existingFronts.slice(0, 25).join('\n- ')}`
    : '';

  const promptText = `
Ekstrak 8 sampai 12 flashcard belajar bernilai tinggi dari dokumen ini (definisi inti, rumus matematika/fisika, reaksi kimia, perbedaan konsep, atau kasus khusus).
- front: pertanyaan singkat dan tajam atau nama istilah/hukum.
- back: jawaban padat, akurat, rumus dalam LaTeX ($...$ / $$...$$) atau kimia ($\\ce{...}$).
- citation: sumber singkat tanpa kurung siku berlebihan, contoh "Hal. 5" atau "Slide 3".${avoidText}
`.trim();

  const rawJson = await callGemini({
    systemInstruction: `Anda merancang kartu Spaced Repetition (Active Recall) yang ringkas dan akurat.\n${SCIENCE_FORMAT_RULES}`,
    contents: [{ role: 'user', parts: [...docParts, { text: promptText }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: FLASHCARD_SCHEMA,
      temperature: 0.35
    }
  });

  const parsed = safeJSONParse(rawJson);
  return Array.isArray(parsed.cards) ? parsed.cards : [];
}

/* ==========================================================================
   6. AI TUTOR CHATBOX (DIRECT / SOCRATIC / FEYNMAN)
   ========================================================================== */

function getTutorSystemPrompt(mode, doc) {
  const modeInstructions = {
    direct: `MODE DIRECT (JAWABAN LANGSUNG):
- Jawab pertanyaan pelajar secara langsung, sistematis, dan tuntas.
- Sertakan langkah pengerjaan bertahap bila berupa soal hitungan atau penalaran.
- Rujuk bukti langsung dari dokumen menggunakan badge sitasi seperti [Hal. X], [Slide X], atau [Bagian X].`,

    socratic: `MODE SOCRATIC (PANDUAN BERTANYA):
- DILARANG memberikan jawaban akhir secara langsung pada giliran pertama maupun selama pelajar belum menyimpulkannya sendiri.
- Pandu pelajar menemukan jawaban melalui 1 sampai 2 pertanyaan pemantik bertahap yang mengacu pada konsep di dokumen aktif.
- Jika pelajar sudah menjawab sebagian dengan benar, apresiasi bagian tepatnya lalu ajukan langkah logis berikutnya. Hanya konfirmasi jawaban akhir setelah pelajar merumuskannya sendiri.`,

    feynman: `MODE FEYNMAN (EVALUATOR PEMAHAMAN):
- Pelajar sedang mencoba menjelaskan konsep dengan bahasanya sendiri.
- Berikan skor akurasi pemahaman secara eksplisit dalam rentang 0% sampai 100% (contoh: **Skor Pemahaman: 78%**).
- Tulis tiga bagian terstruktur singkat:
  1. **Poin yang Sudah Tepat**: konsep yang dijelaskan akurat oleh pelajar.
  2. **Celah atau Miskonsepsi**: bagian yang keliru, kurang presisi, atau terlewat dibandingkan dokumen sumber (sertakan sitasi).
  3. **Saran Penyempurnaan**: satu cara memperbaiki penjelasan agar utuh dan tajam.
- Jika pesan pelajar belum berupa penjelasan konsep, mintalah pelajar menjelaskan konsep tersebut terlebih dahulu dengan bahasanya sendiri dalam 2 sampai 4 kalimat.`
  };

  const summaryBlock = buildCompactSummaryContext(doc);

  return `
Anda adalah Tutor AI pribadi di Belajar Kapan.
${modeInstructions[mode] || modeInstructions.direct}

${SCIENCE_FORMAT_RULES}

KONTEKS MATERI AKTIF:
${summaryBlock || 'Belum ada dokumen yang dipilih. Jawab secara akurat sesuai kaidah ilmiah sambil menyarankan pengguna mengunggah dokumen untuk sitasi spesifik.'}
`.trim();
}

export async function sendTutorMessage({ doc, history = [], userMessage, mode = 'direct', quotedText = '', attachedImage = null }) {
  const { apiKey } = requireApiConfig();
  const contents = [];

  if (doc) {
    const docParts = await buildDocumentParts(doc, apiKey);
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
    contents.push({
      role,
      parts: [{ text: textBody }]
    });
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

  const finalPrompt = quotedText
    ? `[Kutipan yang diblok pengguna dari rangkuman:\n"${quotedText}"]\n\nPertanyaan pengguna: ${userMessage}`
    : userMessage;

  currentParts.push({ text: finalPrompt });
  contents.push({ role: 'user', parts: currentParts });

  return callGemini({
    systemInstruction: getTutorSystemPrompt(mode, doc),
    contents,
    generationConfig: {
      temperature: mode === 'feynman' ? 0.3 : 0.45
    }
  });
}
