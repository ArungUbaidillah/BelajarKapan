/* ==========================================================================
   BELAJAR KAPAN CENTRAL ORCHESTRATOR (FINAL 60FPS MOTION & OPTICAL POLISH)
   Pure Apple iOS / Spatial Liquid Glass Architecture
   Academic Text Scramble, Specular Border Spotlight, Liquid Dropzone Ripple,
   AI Soft Blur-In Reveal, Exam Dimming, Tab Auto-Pause & Full 7 Core Features
   ========================================================================== */

import {
  initDB,
  generateId,
  getAll,
  getByIndex,
  putItem,
  clearChatByDocument,
  deleteDocumentCascade,
  deleteSubjectCascade,
  getSettings,
  saveSettings,
  getActiveModelName,
  exportAllData,
  importAllData
} from './db.js';
import {
  parseUploadedFile,
  formatFileSize,
  prepareImageForChat,
  renderDocumentPreview,
  stepPdfPreview,
  revokePreviewUrls
} from './file-parser.js';
import {
  escapeHtml,
  createRichFragmentHtml,
  enhanceRenderedContainer
} from './renderer.js';
import {
  testApiConnection,
  generateDocumentSummary,
  sendTutorMessage
} from './ai-agent.js';
import {
  applyTheme,
  applyAmbientMotion,
  setExamMotionPaused,
  initTabVisibilityPause,
  runTextScramble,
  initGlassSpotlight,
  showToast,
  openModal,
  closeModal,
  closeTopModal,
  isAnyModalOpen,
  initModalDismissListeners,
  confirmAction,
  updateSlidingIndicator,
  observeSlidingIndicators,
  openSidebarDrawer,
  closeSidebarDrawer,
  openChatSheet,
  closeChatSheet,
  renderStateCard,
  renderProgressiveLoading,
  initHighlightToAsk
} from './ui.js';
import { createQuizExamController } from './quiz-exam.js';
import { createFlashcardsController } from './flashcards.js';

const DEFAULT_UPLOAD_ACCEPT = '.pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv';

/* ==========================================================================
   APPLICATION STATE
   ========================================================================== */
const state = {
  subjects: [],
  documents: [],
  mistakes: [],
  flashcards: [],
  activeSubjectFilter: 'all',
  activeDocId: null,
  activeView: 'summary', // 'summary' | 'quiz' | 'flashcards' | 'mistakes'
  docSearchQuery: '',
  summaryStatus: 'idle', // 'idle' | 'loading' | 'error'
  summaryError: '',
  summaryProgressStep: 0,
  revealSummaryOnce: false,
  isPreviewOpen: false,

  chatMode: 'direct', // 'direct' | 'socratic' | 'feynman'
  chatMessages: [],
  chatStatus: 'idle', // 'idle' | 'loading' | 'error'
  chatError: '',
  lastFailedChatPayload: null,
  lastRevealedAiMsgId: null,
  pendingQuote: '',
  pendingChatImage: null,
  isExamLocked: false,

  selectedUploadFile: null
};

const CHAT_MODE_HINTS = {
  direct: 'Jawaban langsung, runtut, lengkap dengan langkah dan sitasi dokumen.',
  socratic: 'AI tidak langsung memberi jawaban akhir, melainkan memandu Anda lewat pertanyaan bertahap.',
  feynman: 'Jelaskan konsep dengan bahasa Anda sendiri. AI menilai akurasi (0% sampai 100%) dan membedah celahnya.'
};

let quizController = null;
let flashcardsController = null;
let highlightController = null;

/* ==========================================================================
   HELPERS
   ========================================================================== */
function getActiveDoc() {
  return state.documents.find((d) => d.id === state.activeDocId) || null;
}

function getSubjectById(subjectId) {
  return state.subjects.find((s) => s.id === subjectId) || null;
}

function getDocTypeIcon(fileType) {
  const map = {
    pdf: 'picture_as_pdf',
    docx: 'description',
    pptx: 'slideshow',
    image: 'image',
    text: 'article'
  };
  return map[fileType] || 'description';
}

function syncAllSlidingIndicators() {
  const dock = document.getElementById('desktopNavDock');
  const activeDockBtn = dock?.querySelector('.nav-dock-btn.is-active');
  const dockIndicator = document.getElementById('desktopDockIndicator');
  updateSlidingIndicator(dock, activeDockBtn, dockIndicator);

  const mobileDock = document.getElementById('mobileNavDock');
  const activeMobileBtn = mobileDock?.querySelector('.mobile-dock-btn.is-active');
  const mobileIndicator = document.getElementById('mobileDockIndicator');
  updateSlidingIndicator(mobileDock, activeMobileBtn, mobileIndicator);

  const quizToggle = document.getElementById('quizSubmodeToggle');
  const activeQuizBtn = quizToggle?.querySelector('.segmented-btn.is-active');
  const quizInd = document.getElementById('quizSubmodeIndicator');
  updateSlidingIndicator(quizToggle, activeQuizBtn, quizInd);

  const chatToggle = document.getElementById('chatModeToggle');
  const activeChatBtn = chatToggle?.querySelector('.segmented-btn.is-active');
  const chatInd = document.getElementById('chatModeIndicator');
  updateSlidingIndicator(chatToggle, activeChatBtn, chatInd);
}

/* ==========================================================================
   BADGES & HEADER IDENTITY
   ========================================================================== */
function updateNavigationBadges() {
  const now = Date.now();
  const dueCount = state.flashcards.filter((c) => !c.dueAt || c.dueAt <= now).length;
  const unmasteredCount = state.mistakes.filter((m) => !m.mastered).length;

  const setBadge = (id, count) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.hidden = count <= 0;
    el.textContent = count > 99 ? '99+' : String(count);
  };

  setBadge('dueBadgeDesktop', dueCount);
  setBadge('dueBadgeMobile', dueCount);
  setBadge('mistakeBadgeDesktop', unmasteredCount);
  setBadge('mistakeBadgeMobile', unmasteredCount);
}

function updateWorkspaceHeader() {
  const shell = document.getElementById('appShell');
  const titleEl = document.getElementById('workspaceTitle');
  const subtitleEl = document.getElementById('workspaceSubtitle');
  const chatContextEl = document.getElementById('chatDocContext');
  const doc = getActiveDoc();

  if (shell) shell.classList.toggle('has-active-doc', Boolean(doc));

  if (doc) {
    const subj = getSubjectById(doc.subjectId);
    if (titleEl) titleEl.textContent = doc.title;
    if (subtitleEl) {
      subtitleEl.textContent = `${subj ? subj.name : 'Umum'} | ${doc.fileType.toUpperCase()} (${formatFileSize(doc.fileSize)})`;
    }
    if (chatContextEl) chatContextEl.textContent = `Materi: ${doc.title}`;
  } else {
    if (titleEl) titleEl.textContent = 'Belajar Kapan';
    if (subtitleEl) subtitleEl.textContent = 'Belum ada dokumen dipilih';
    if (chatContextEl) chatContextEl.textContent = 'Belum ada materi aktif';
  }
}

/* ==========================================================================
   SIDEBAR RENDERING (SUBJECTS & DOCUMENTS)
   ========================================================================== */
function renderSubjectsSidebar() {
  const listEl = document.getElementById('subjectList');
  if (!listEl) return;

  const allCount = state.documents.length;
  const itemsHtml = [
    `
      <li class="subject-row">
        <button type="button" class="subject-btn ${state.activeSubjectFilter === 'all' ? 'is-active' : ''}" data-select-subject="all">
          <span class="subject-btn-left">
            <span class="material-symbols-rounded" aria-hidden="true">folder_copy</span>
            <span class="subject-name">Semua Materi</span>
          </span>
          <span class="count-pill">${allCount}</span>
        </button>
      </li>
    `
  ];

  state.subjects.forEach((subj) => {
    const count = state.documents.filter((d) => d.subjectId === subj.id).length;
    const isActive = state.activeSubjectFilter === subj.id;
    itemsHtml.push(`
      <li class="subject-row">
        <button type="button" class="subject-btn ${isActive ? 'is-active' : ''}" data-select-subject="${escapeHtml(subj.id)}">
          <span class="subject-btn-left">
            <span class="material-symbols-rounded" aria-hidden="true">folder</span>
            <span class="subject-name">${escapeHtml(subj.name)}</span>
          </span>
          <span class="count-pill">${count}</span>
        </button>
        ${subj.id !== 'subj_default' ? `
          <button type="button" class="icon-btn icon-btn-xs" data-delete-subject="${escapeHtml(subj.id)}" aria-label="Hapus mata pelajaran ${escapeHtml(subj.name)}">
            <span class="material-symbols-rounded" aria-hidden="true">delete</span>
          </button>
        ` : ''}
      </li>
    `);
  });

  listEl.innerHTML = itemsHtml.join('');
}

function renderDocumentsSidebar() {
  const listEl = document.getElementById('documentList');
  const countBadge = document.getElementById('docCountBadge');
  if (!listEl) return;

  const q = state.docSearchQuery.trim().toLowerCase();
  const filtered = state.documents
    .filter((doc) => {
      if (state.activeSubjectFilter !== 'all' && doc.subjectId !== state.activeSubjectFilter) return false;
      if (q && !doc.title.toLowerCase().includes(q) && !doc.fileName.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (countBadge) countBadge.textContent = String(filtered.length);

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="state-card state-card-compact">
        <p class="state-desc">${state.documents.length === 0 ? 'Belum ada dokumen diunggah.' : 'Tidak ada dokumen cocok dengan filter.'}</p>
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered
    .map((doc) => {
      const subj = getSubjectById(doc.subjectId);
      const isActive = doc.id === state.activeDocId;
      return `
        <div class="doc-item ${isActive ? 'is-active' : ''}" role="listitem">
          <button type="button" class="doc-item-main" data-select-doc="${escapeHtml(doc.id)}">
            <span class="doc-type-icon" aria-hidden="true">
              <span class="material-symbols-rounded">${getDocTypeIcon(doc.fileType)}</span>
            </span>
            <span class="doc-item-text">
              <span class="doc-item-title">${escapeHtml(doc.title)}</span>
              <span class="doc-item-meta">${escapeHtml(subj ? subj.name : 'Umum')} | ${doc.fileType.toUpperCase()}</span>
            </span>
          </button>
          <button type="button" class="icon-btn icon-btn-xs" data-delete-doc="${escapeHtml(doc.id)}" aria-label="Hapus dokumen ${escapeHtml(doc.title)}">
            <span class="material-symbols-rounded" aria-hidden="true">delete</span>
          </button>
        </div>
      `;
    })
    .join('');
}

/* ==========================================================================
   SUMMARY WORKSPACE & SPATIAL STUDY HUB RENDERING
   ========================================================================== */
function renderSummaryView() {
  const container = document.getElementById('summaryContainer');
  const toolbar = document.getElementById('summaryToolbar');
  const previewPanel = document.getElementById('docPreviewPanel');
  if (!container || !toolbar) return;

  const doc = getActiveDoc();

  if (state.summaryStatus === 'loading') {
    toolbar.hidden = true;
    if (previewPanel) previewPanel.hidden = true;
    container.innerHTML = renderProgressiveLoading({
      title: 'Memproses Dokumen Belajar',
      desc: 'AI membaca teks, rumus matematika, reaksi kimia, dan diagram secara multimodal.',
      steps: ['Membaca berkas lokal', 'Mengirim dokumen ke Gemini AI', 'Menyusun rangkuman dan sitasi'],
      activeIndex: state.summaryProgressStep
    });
    return;
  }

  if (state.summaryStatus === 'error') {
    toolbar.hidden = !doc;
    container.innerHTML = renderStateCard({
      icon: 'error_outline',
      title: 'Rangkuman Gagal Dibuat',
      desc: state.summaryError || 'Terjadi kendala saat memproses dokumen dengan Gemini API.',
      variant: 'error',
      actionsHtml: `
        ${doc ? `<button type="button" class="btn btn-primary btn-pill" data-summary-action="retry">Coba Lagi</button>` : ''}
        <button type="button" class="btn btn-glass-subtle btn-pill" data-global-action="open-settings">Periksa Pengaturan API</button>
      `
    });
    return;
  }

  // Empty State: Spatial Study Hub + Academic Text Scramble + Liquid Ripple + Spotlight
  if (!doc) {
    toolbar.hidden = true;
    if (previewPanel) previewPanel.hidden = true;
    const settings = getSettings();
    const hasKey = Boolean((settings.apiKey || '').trim());
    const activeModel = getActiveModelName();
    const mistakeCount = state.mistakes.filter((m) => !m.mastered).length;

    container.innerHTML = `
      <div class="study-hub">
        <header class="hub-header">
          <h2 class="hub-display-title" id="hero-heading" aria-label="Siap belajar apa hari ini?">Siap belajar apa hari ini?</h2>
          <p class="hub-subtitle">Unggah catatan, PDF pelajaran, atau slide materi untuk menyusun rangkuman bersitasi, latihan soal, dan flashcards SM-2.</p>
        </header>

        <div class="hub-dropzone glass-spotlight" id="hubDropzone" role="region" aria-label="Area unggah dokumen cepat">
          <span class="liquid-ripple-ring ring-1" aria-hidden="true"></span>
          <span class="liquid-ripple-ring ring-2" aria-hidden="true"></span>
          <span class="hub-dropzone-orb" aria-hidden="true">
            <span class="material-symbols-rounded">upload_file</span>
          </span>
          <div class="hub-dropzone-copy">
            <p class="hub-dropzone-title">Seret berkas materi ke sini atau unggah dari perangkat</p>
            <p class="hub-dropzone-hint">Membaca rumus LaTeX, reaksi kimia, diagram, dan foto soal tulis tangan secara multimodal.</p>
          </div>
          <button type="button" class="btn btn-primary btn-pill" data-global-action="open-upload">
            <span class="material-symbols-rounded" aria-hidden="true">upload_file</span>
            <span>Unggah Dokumen</span>
          </button>
          <div class="hub-format-chips" role="group" aria-label="Pilih format berkas untuk diunggah">
            <button type="button" class="hub-format-chip" data-hub-format=".pdf">PDF</button>
            <button type="button" class="hub-format-chip" data-hub-format=".docx">DOCX</button>
            <button type="button" class="hub-format-chip" data-hub-format=".pptx">PPTX</button>
            <button type="button" class="hub-format-chip" data-hub-format=".png,.jpg,.jpeg,.webp">PNG/JPG</button>
            <button type="button" class="hub-format-chip" data-hub-format=".md,.txt,.csv">MD</button>
          </div>
        </div>

        <div class="hub-strip">
          <section class="hub-action-card glass-spotlight" aria-label="Status Koneksi Gemini API">
            <div>
              <span class="hub-card-label">
                <span class="hub-status-dot ${hasKey ? 'is-ready' : ''}" aria-hidden="true"></span>
                <span>Koneksi Gemini API</span>
              </span>
              <h3 class="hub-card-title">${hasKey ? 'Gemini Siap Digunakan' : 'API Key Belum Diatur'}</h3>
              <p class="hub-card-desc">${hasKey ? `Model aktif: ${escapeHtml(activeModel)}` : 'Masukkan kunci pribadi dari Google AI Studio di Pengaturan untuk mulai memproses dokumen.'}</p>
            </div>
            <div class="hub-card-actions">
              <button type="button" class="btn ${hasKey ? 'btn-glass-subtle' : 'btn-glass-accent'} btn-pill btn-sm" data-global-action="open-settings">
                <span class="material-symbols-rounded" aria-hidden="true">${hasKey ? 'tune' : 'key'}</span>
                <span>${hasKey ? 'Kelola Pengaturan' : 'Atur API Key'}</span>
              </button>
            </div>
          </section>

          <section class="hub-action-card glass-spotlight" aria-label="Akses Cepat Mode Belajar">
            <div>
              <span class="hub-card-label">
                <span class="material-symbols-rounded" style="font-size: 16px;" aria-hidden="true">school</span>
                <span>Akses Cepat Mode Belajar</span>
              </span>
              <h3 class="hub-card-title">Uji Pemahaman &amp; Evaluasi</h3>
              <p class="hub-card-desc">${mistakeCount > 0 ? `${mistakeCount} soal belum tuntas menunggu di Bank Kesalahan.` : 'Siapkan simulasi ujian berwaktu atau tinjau Bank Kesalahan Anda.'}</p>
            </div>
            <div class="hub-card-actions">
              <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-global-action="goto-exam">Mode Simulasi Ujian</button>
              <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-global-action="goto-mistakes">Bank Kesalahan</button>
            </div>
          </section>
        </div>
      </div>
    `;

    const heroEl = document.getElementById('hero-heading');
    if (heroEl) {
      runTextScramble(heroEl, { durationMs: 700, force: true });
      heroEl.addEventListener('pointerenter', () => {
        runTextScramble(heroEl, { durationMs: 700, cooldownMs: 2200 });
      });
    }
    return;
  }

  toolbar.hidden = false;

  if (!doc.summary) {
    container.innerHTML = renderStateCard({
      icon: 'auto_stories',
      title: 'Dokumen Tersimpan Tanpa Rangkuman',
      desc: 'Klik tombol di bawah untuk memproses dokumen ini menjadi rangkuman terstruktur bersitasi.',
      actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-summary-action="retry">Buat Rangkuman Sekarang</button>`
    });
    return;
  }

  const s = doc.summary;
  const subj = getSubjectById(doc.subjectId);
  const revealClass = state.revealSummaryOnce ? 'ai-reveal' : '';
  state.revealSummaryOnce = false;

  const subtopicsHtml = Array.isArray(s.subtopics) && s.subtopics.length
    ? `<div class="summary-meta-row" style="margin-top: 14px; margin-bottom: 0;">${s.subtopics.map((t) => `<span class="meta-chip">${escapeHtml(t)}</span>`).join('')}</div>`
    : '';

  const conceptsHtml = Array.isArray(s.keyConcepts) && s.keyConcepts.length
    ? s.keyConcepts
        .map(
          (c) => `
          <div class="tonal-subcard" style="margin-bottom: 12px;">
            <div class="question-top-meta" style="margin-bottom: 6px;">
              <h3 style="font-size: 0.98rem;">${escapeHtml(c.title)}</h3>
              ${c.citation ? `<span class="citation-badge">${escapeHtml(c.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
            </div>
            <div class="summary-prose rendered-md">${createRichFragmentHtml(c.explanation)}</div>
          </div>
        `
        )
        .join('')
    : '<p class="section-meta">Belum ada poin konsep inti tercatat.</p>';

  const formulasHtml = Array.isArray(s.formulas) && s.formulas.length
    ? `
      <div class="formula-grid">
        ${s.formulas
          .map(
            (f) => `
            <div class="formula-card">
              <div class="question-top-meta" style="margin-bottom: 2px;">
                <span class="formula-card-title">${escapeHtml(f.name)}</span>
                ${f.citation ? `<span class="citation-badge">${escapeHtml(f.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
              </div>
              <div class="rendered-md">${createRichFragmentHtml(f.expression)}</div>
              <div class="rendered-md" style="font-size: 0.85rem; color: var(--text-secondary);">${createRichFragmentHtml(f.notes)}</div>
            </div>
          `
          )
          .join('')}
      </div>
    `
    : '<p class="section-meta">Tidak ada rumus khusus teridentifikasi pada dokumen ini.</p>';

  const pitfallsHtml = Array.isArray(s.pitfalls) && s.pitfalls.length
    ? `
      <div class="pitfall-list">
        ${s.pitfalls
          .map(
            (p) => `
            <div class="pitfall-item">
              <div class="question-top-meta" style="margin-bottom: 4px;">
                <strong>Poin Rawan Salah</strong>
                ${p.citation ? `<span class="citation-badge">${escapeHtml(p.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
              </div>
              <div class="rendered-md">${createRichFragmentHtml(`**Kesalahan Umum:** ${p.mistake}\n\n**Pelurusan:** ${p.correction}`)}</div>
            </div>
          `
          )
          .join('')}
      </div>
    `
    : '<p class="section-meta">Belum ada catatan poin rawan salah.</p>';

  container.innerHTML = `
    <div class="${revealClass}">
      <article class="summary-hero">
        <div class="summary-meta-row">
          <span class="meta-chip meta-chip-accent">${escapeHtml(subj ? subj.name : 'Umum')}</span>
          <span class="meta-chip">${doc.fileType.toUpperCase()}</span>
          <span class="meta-chip">${formatFileSize(doc.fileSize)}</span>
          <span class="meta-chip">Blok teks atau rumus untuk Tanya di Chat</span>
        </div>
        <h2 class="section-title" style="margin-bottom: 12px;">Ringkasan Eksekutif</h2>
        <div class="summary-prose rendered-md">${createRichFragmentHtml(s.executiveSummary)}</div>
        ${subtopicsHtml}
      </article>

      <section class="summary-section-card" aria-label="Peta Konsep Inti">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">account_tree</span>
          <span>Peta Konsep Inti</span>
        </h2>
        ${conceptsHtml}
      </section>

      <section class="summary-section-card" aria-label="Rumus dan Definisi Penting">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">functions</span>
          <span>Rumus &amp; Definisi Penting</span>
        </h2>
        ${formulasHtml}
      </section>

      <section class="summary-section-card" aria-label="Poin Rawan Salah">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">report_problem</span>
          <span>Poin Rawan Salah Saat Ujian</span>
        </h2>
        ${pitfallsHtml}
      </section>
    </div>
  `;

  enhanceRenderedContainer(container);
}

async function runSummaryGenerationForDoc(doc) {
  state.summaryStatus = 'loading';
  state.summaryError = '';
  state.summaryProgressStep = 1;
  renderSummaryView();

  try {
    const summaryObj = await generateDocumentSummary(doc, () => {
      state.summaryProgressStep = 2;
      renderSummaryView();
    });

    doc.summary = summaryObj;
    await putItem('documents', doc);
    state.summaryStatus = 'idle';
    state.revealSummaryOnce = true;
    renderSummaryView();
    showToast('Rangkuman bersitasi selesai disusun.', 'success');
  } catch (err) {
    state.summaryStatus = 'error';
    state.summaryError = err.message || 'Gagal menyusun rangkuman.';
    renderSummaryView();
  }
}

/* ==========================================================================
   AI TUTOR CHATBOX CONTROLLER
   ========================================================================== */
async function loadChatForActiveDoc() {
  const doc = getActiveDoc();
  if (!doc) {
    state.chatMessages = [];
  } else {
    const msgs = await getByIndex('chats', 'documentId', doc.id);
    state.chatMessages = msgs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }
  state.chatStatus = 'idle';
  state.chatError = '';
  state.lastRevealedAiMsgId = null;
  renderChatMessages();
}

function renderChatMessages() {
  const container = document.getElementById('chatMessages');
  if (!container) return;

  const doc = getActiveDoc();

  if (state.chatMessages.length === 0 && state.chatStatus === 'idle') {
    const starterList = doc
      ? [
          'Jelaskan inti konsep paling penting dari dokumen ini langkah demi langkah.',
          'Berikan 1 contoh soal aplikasi rumus dari materi ini dan pandu saya mengerjakannya.',
          'Saya ingin menguji pemahaman saya dengan metode Feynman.'
        ]
      : [
          'Bagaimana cara menggunakan mode Direct, Socratic, dan Feynman di Belajar Kapan?'
        ];

    container.innerHTML = `
      <div class="state-card state-card-compact">
        <div class="state-icon-wrap">
          <span class="material-symbols-rounded" aria-hidden="true">forum</span>
        </div>
        <h3 class="state-title">Siap Berdiskusi</h3>
        <p class="state-desc">${doc ? `Tanyakan konsep, turunan rumus, atau lampirkan foto coretan terkait "${doc.title}".` : 'Pilih atau unggah dokumen agar Tutor AI memberi jawaban dengan sitasi halaman.'}</p>
      </div>
      <div class="starter-prompts">
        ${starterList.map((txt) => `<button type="button" class="starter-prompt-btn" data-starter-prompt="${escapeHtml(txt)}">${escapeHtml(txt)}</button>`).join('')}
      </div>
    `;
    return;
  }

  const msgsHtml = state.chatMessages
    .map((msg) => {
      const isUser = msg.role === 'user';
      const shouldReveal = !isUser && msg.id === state.lastRevealedAiMsgId;
      const quoteHtml = msg.quotedText
        ? `<div class="chat-quoted-snippet">"${escapeHtml(msg.quotedText)}"</div>`
        : '';
      const imgHtml = msg.imageDataUrl
        ? `<img class="chat-msg-img" src="${msg.imageDataUrl}" alt="Lampiran gambar pengguna">`
        : '';
      const modeBadge = !isUser && msg.mode
        ? `<span class="mode-pill">${escapeHtml(msg.mode)}</span>`
        : '';

      return `
        <div class="chat-msg ${isUser ? 'chat-msg-user' : 'chat-msg-ai'} ${shouldReveal ? 'ai-reveal' : ''}">
          <div class="chat-bubble ${isUser ? 'user' : ''}">
            ${quoteHtml}
            ${imgHtml}
            <div class="rendered-md">${isUser ? escapeHtml(msg.content).replace(/\n/g, '<br>') : createRichFragmentHtml(msg.content)}</div>
          </div>
          <div class="chat-msg-meta">
            ${modeBadge}
            <span>${new Date(msg.createdAt || Date.now()).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
        </div>
      `;
    })
    .join('');

  state.lastRevealedAiMsgId = null;

  let tailHtml = '';
  if (state.chatStatus === 'loading') {
    tailHtml = `
      <div class="chat-msg chat-msg-ai">
        <div class="chat-bubble" style="display: flex; align-items: center; gap: 10px;">
          <div class="loading-spinner" style="width: 20px; height: 20px; border-width: 2px;" aria-hidden="true"></div>
          <span>Tutor AI sedang menyusun jawaban (${escapeHtml(state.chatMode)})...</span>
        </div>
      </div>
    `;
  } else if (state.chatStatus === 'error') {
    tailHtml = renderStateCard({
      icon: 'wifi_off',
      title: 'Pesan Gagal Terkirim',
      desc: state.chatError || 'Gagal menerima respons dari Gemini API.',
      variant: 'error',
      compact: true,
      actionsHtml: `<button type="button" class="btn btn-primary btn-pill btn-sm" data-chat-action="retry-last">Coba Kirim Lagi</button>`
    });
  }

  container.innerHTML = msgsHtml + tailHtml;
  enhanceRenderedContainer(container);
  container.scrollTop = container.scrollHeight;
}

function updateHighlightChipUi() {
  const chip = document.getElementById('chatHighlightChip');
  const chipText = document.getElementById('chatHighlightChipText');
  if (!chip || !chipText) return;

  if (state.pendingQuote) {
    chipText.textContent = state.pendingQuote;
    chip.hidden = false;
  } else {
    chipText.textContent = '';
    chip.hidden = true;
  }
}

function updateChatImagePreviewUi() {
  const bar = document.getElementById('chatImagePreviewBar');
  const thumb = document.getElementById('chatImageThumb');
  const nameEl = document.getElementById('chatImageFileName');
  if (!bar || !thumb || !nameEl) return;

  if (state.pendingChatImage) {
    thumb.src = state.pendingChatImage.dataUrl;
    nameEl.textContent = state.pendingChatImage.fileName;
    bar.hidden = false;
  } else {
    thumb.src = '';
    nameEl.textContent = '';
    bar.hidden = true;
  }
}

async function dispatchChatMessage({ text, quotedText = '', attachedImage = null, isRetry = false }) {
  if (state.isExamLocked) {
    showToast('Chatbox dikunci selama Simulasi Ujian berlangsung.', 'error');
    return;
  }

  const trimmed = String(text || '').trim();
  if (!trimmed && !attachedImage) return;

  const doc = getActiveDoc();
  const docId = doc ? doc.id : '_global';
  const mode = state.chatMode;

  const userMsgObj = {
    id: generateId('chat'),
    documentId: docId,
    role: 'user',
    mode,
    content: trimmed || 'Tolong analisis gambar lampiran ini.',
    quotedText: quotedText || '',
    imageDataUrl: attachedImage ? attachedImage.dataUrl : '',
    createdAt: Date.now()
  };

  if (!isRetry) {
    state.chatMessages.push(userMsgObj);
    if (doc) await putItem('chats', userMsgObj);
  }

  state.lastFailedChatPayload = { text: userMsgObj.content, quotedText, attachedImage };
  state.chatStatus = 'loading';
  state.chatError = '';
  renderChatMessages();

  try {
    const historyForApi = state.chatMessages.slice(0, -1);
    const replyText = await sendTutorMessage({
      doc,
      history: historyForApi,
      userMessage: userMsgObj.content,
      mode,
      quotedText,
      attachedImage
    });

    const aiMsgObj = {
      id: generateId('chat'),
      documentId: docId,
      role: 'assistant',
      mode,
      content: replyText,
      createdAt: Date.now()
    };

    state.chatMessages.push(aiMsgObj);
    if (doc) await putItem('chats', aiMsgObj);

    state.chatStatus = 'idle';
    state.lastFailedChatPayload = null;
    state.lastRevealedAiMsgId = aiMsgObj.id;
    renderChatMessages();
  } catch (err) {
    state.chatStatus = 'error';
    state.chatError = err.message || 'Gagal menghubungi Tutor AI.';
    renderChatMessages();
  }
}

function setExamChatLock(locked) {
  state.isExamLocked = Boolean(locked);
  setExamMotionPaused(state.isExamLocked);
  const lockOverlay = document.getElementById('chatExamLock');
  if (lockOverlay) lockOverlay.hidden = !state.isExamLocked;
}

/* ==========================================================================
   VIEW NAVIGATION & DOCUMENT SELECTION
   ========================================================================== */
function switchView(viewName) {
  const validViews = ['summary', 'quiz', 'flashcards', 'mistakes'];
  if (!validViews.includes(viewName)) return;

  state.activeView = viewName;
  highlightController?.hide();

  document.querySelectorAll('[data-view-panel]').forEach((panel) => {
    const match = panel.getAttribute('data-view-panel') === viewName;
    panel.hidden = !match;
    panel.classList.toggle('is-active', match);
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    const active = btn.getAttribute('data-view') === viewName;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (viewName === 'summary') renderSummaryView();
  else if (viewName === 'quiz') quizController?.renderQuizView();
  else if (viewName === 'flashcards') flashcardsController?.renderFlashcardsView();
  else if (viewName === 'mistakes') quizController?.renderMistakesView();

  window.requestAnimationFrame(syncAllSlidingIndicators);
}

async function selectDocument(docId) {
  state.activeDocId = docId;
  state.summaryStatus = 'idle';
  state.summaryError = '';
  state.isPreviewOpen = false;
  revokePreviewUrls();

  const previewPanel = document.getElementById('docPreviewPanel');
  const previewBtn = document.getElementById('btnToggleDocPreview');
  if (previewPanel) previewPanel.hidden = true;
  if (previewBtn) previewBtn.setAttribute('aria-expanded', 'false');

  updateWorkspaceHeader();
  renderDocumentsSidebar();
  flashcardsController?.resetSessionScope();

  await loadChatForActiveDoc();
  renderSummaryView();
  if (state.activeView === 'quiz') quizController?.renderQuizView();
  if (state.activeView === 'flashcards') flashcardsController?.renderFlashcardsView();

  closeSidebarDrawer();
}

/* ==========================================================================
   DATA LOADING & REFRESH
   ========================================================================== */
async function loadAllDataFromDb() {
  const [subjects, documents, mistakes, flashcards] = await Promise.all([
    getAll('subjects'),
    getAll('documents'),
    getAll('mistakes'),
    getAll('flashcards')
  ]);

  state.subjects = subjects.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  if (state.subjects.length === 0) {
    const defaultSubject = {
      id: 'subj_default',
      name: 'Umum',
      createdAt: Date.now()
    };
    await putItem('subjects', defaultSubject);
    state.subjects = [defaultSubject];
  }

  state.documents = documents.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  state.mistakes = mistakes;
  state.flashcards = flashcards;

  if (!state.activeDocId || !state.documents.some((d) => d.id === state.activeDocId)) {
    state.activeDocId = state.documents[0]?.id || null;
  }

  renderSubjectsSidebar();
  renderDocumentsSidebar();
  updateWorkspaceHeader();
  updateNavigationBadges();
  await loadChatForActiveDoc();
  renderSummaryView();
  quizController?.renderQuizView();
  quizController?.renderMistakesView();
  flashcardsController?.renderFlashcardsView();
}

/* ==========================================================================
   UPLOAD MODAL & SETTINGS MODAL LOGIC
   ========================================================================== */
function openUploadModal(acceptFilter = DEFAULT_UPLOAD_ACCEPT) {
  const selectEl = document.getElementById('uploadSubjectSelect');
  if (selectEl) {
    selectEl.innerHTML = state.subjects
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      .join('');
    if (state.activeSubjectFilter !== 'all' && state.subjects.some((s) => s.id === state.activeSubjectFilter)) {
      selectEl.value = state.activeSubjectFilter;
    }
  }

  state.selectedUploadFile = null;
  const fileInput = document.getElementById('uploadFileInput');
  const titleInput = document.getElementById('uploadCustomTitle');
  const fileInfo = document.getElementById('uploadFileInfo');
  if (fileInput) {
    fileInput.value = '';
    fileInput.accept = acceptFilter || DEFAULT_UPLOAD_ACCEPT;
  }
  if (titleInput) titleInput.value = '';
  if (fileInfo) fileInfo.hidden = true;

  openModal('uploadModal');
}

function setSelectedUploadFile(file) {
  if (!file) return;
  state.selectedUploadFile = file;
  const info = document.getElementById('uploadFileInfo');
  const nameEl = document.getElementById('uploadFileName');
  const sizeEl = document.getElementById('uploadFileSize');
  if (nameEl) nameEl.textContent = file.name;
  if (sizeEl) sizeEl.textContent = formatFileSize(file.size);
  if (info) info.hidden = false;
}

function openSettingsModal() {
  const settings = getSettings();
  const keyInput = document.getElementById('apiKeyInput');
  const visIcon = document.querySelector('#btnToggleApiKeyVis .material-symbols-rounded');
  const modelSelect = document.getElementById('modelSelect');
  const customGroup = document.getElementById('customModelGroup');
  const customInput = document.getElementById('customModelInput');
  const resultEl = document.getElementById('apiTestResult');

  if (keyInput) {
    keyInput.value = settings.apiKey || '';
    keyInput.type = 'password';
  }
  if (visIcon) {
    visIcon.textContent = 'visibility';
  }
  if (modelSelect) {
    modelSelect.value = settings.model || 'gemini-2.5-flash';
  }
  if (customInput) {
    customInput.value = settings.customModel || '';
  }
  if (customGroup) {
    customGroup.hidden = (settings.model || 'gemini-2.5-flash') !== 'custom';
  }
  if (resultEl) {
    resultEl.hidden = true;
    resultEl.textContent = '';
  }

  applyAmbientMotion(settings.ambientMotion !== false);
  openModal('settingsModal');
}

/* ==========================================================================
   EVENT BINDINGS
   ========================================================================== */
function bindAllEvents() {
  initModalDismissListeners();

  // Brand Home Link
  document.getElementById('brandHomeLink')?.addEventListener('click', (event) => {
    event.preventDefault();
    switchView('summary');
    closeSidebarDrawer();
  });

  // Sidebar Open / Close / Collapse (Breakpoint 900px)
  document.getElementById('btnOpenSidebar')?.addEventListener('click', () => {
    if (window.innerWidth >= 900) {
      const shell = document.getElementById('appShell');
      const collapsed = shell.classList.toggle('sidebar-collapsed');
      document.getElementById('btnCollapseSidebar')?.setAttribute('aria-expanded', String(!collapsed));
      window.setTimeout(syncAllSlidingIndicators, 350);
    } else {
      openSidebarDrawer();
    }
  });

  document.getElementById('btnCollapseSidebar')?.addEventListener('click', () => {
    const shell = document.getElementById('appShell');
    const collapsed = shell.classList.toggle('sidebar-collapsed');
    document.getElementById('btnCollapseSidebar')?.setAttribute('aria-expanded', String(!collapsed));
    window.setTimeout(syncAllSlidingIndicators, 350);
  });

  document.getElementById('btnCloseSidebar')?.addEventListener('click', closeSidebarDrawer);
  document.getElementById('sidebarBackdrop')?.addEventListener('click', closeSidebarDrawer);

  // Chat Panel Desktop Toggle & Mobile Slide-Up Glass Sheet
  document.getElementById('btnToggleChatDesktop')?.addEventListener('click', (event) => {
    const shell = document.getElementById('appShell');
    const btn = event.currentTarget;
    const collapsed = shell.classList.toggle('chat-collapsed');
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.classList.toggle('is-active', !collapsed);
    window.setTimeout(syncAllSlidingIndicators, 350);
  });

  document.getElementById('btnOpenChatMobile')?.addEventListener('click', openChatSheet);
  document.getElementById('btnCloseChatMobile')?.addEventListener('click', () => {
    closeChatSheet();
    window.setTimeout(syncAllSlidingIndicators, 350);
  });
  document.getElementById('chatBackdrop')?.addEventListener('click', closeChatSheet);

  // Unified Theme Toggle & Settings Opener (Top-Right Glass Capsule)
  document.getElementById('btnToggleTheme')?.addEventListener('click', () => {
    const nextTheme = getSettings().theme === 'dark' ? 'light' : 'dark';
    saveSettings({ theme: nextTheme });
    applyTheme(nextTheme);
  });

  document.getElementById('btnOpenSettings')?.addEventListener('click', openSettingsModal);

  // Eye-Comfort Ambient Motion Toggle in Settings
  document.getElementById('btnToggleAmbientMotion')?.addEventListener('click', () => {
    const nextVal = getSettings().ambientMotion === false;
    saveSettings({ ambientMotion: nextVal });
    applyAmbientMotion(nextVal);
  });

  // Upload Opener
  document.getElementById('btnOpenUpload')?.addEventListener('click', () => openUploadModal());

  // Add Subject Modal
  document.getElementById('btnAddSubject')?.addEventListener('click', () => {
    const input = document.getElementById('subjectNameInput');
    if (input) input.value = '';
    openModal('subjectModal');
  });

  document.getElementById('subjectForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = document.getElementById('subjectNameInput');
    const name = (input?.value || '').trim();
    if (!name) return;

    const newSubject = { id: generateId('subj'), name, createdAt: Date.now() };
    await putItem('subjects', newSubject);
    state.subjects.push(newSubject);
    state.activeSubjectFilter = newSubject.id;

    renderSubjectsSidebar();
    renderDocumentsSidebar();
    quizController?.renderMistakesView();
    closeModal('subjectModal');
    showToast(`Mata pelajaran "${name}" ditambahkan.`, 'success');
  });

  // Subject List Click Delegation
  document.getElementById('subjectList')?.addEventListener('click', async (event) => {
    const delBtn = event.target.closest('[data-delete-subject]');
    if (delBtn) {
      const subjId = delBtn.getAttribute('data-delete-subject');
      const subj = getSubjectById(subjId);
      const ok = await confirmAction({
        title: `Hapus "${subj?.name || 'Mata Pelajaran'}"?`,
        message: 'Seluruh dokumen, rangkuman, flashcard, dan riwayat chat di dalam mata pelajaran ini akan ikut terhapus.',
        confirmLabel: 'Hapus Semua',
        danger: true
      });
      if (!ok) return;

      await deleteSubjectCascade(subjId);
      if (state.activeSubjectFilter === subjId) state.activeSubjectFilter = 'all';
      await loadAllDataFromDb();
      showToast('Mata pelajaran dihapus.');
      return;
    }

    const selectBtn = event.target.closest('[data-select-subject]');
    if (selectBtn) {
      state.activeSubjectFilter = selectBtn.getAttribute('data-select-subject');
      renderSubjectsSidebar();
      renderDocumentsSidebar();
    }
  });

  // Document Search & Selection / Delete
  document.getElementById('docSearchInput')?.addEventListener('input', (event) => {
    state.docSearchQuery = event.target.value;
    renderDocumentsSidebar();
  });

  document.getElementById('documentList')?.addEventListener('click', async (event) => {
    const delBtn = event.target.closest('[data-delete-doc]');
    if (delBtn) {
      const docId = delBtn.getAttribute('data-delete-doc');
      const doc = state.documents.find((d) => d.id === docId);
      const ok = await confirmAction({
        title: 'Hapus Dokumen Ini?',
        message: `Dokumen "${doc?.title || ''}", rangkuman, flashcard, Bank Kesalahan terkait, dan riwayat chat akan dihapus permanen.`,
        confirmLabel: 'Hapus Dokumen',
        danger: true
      });
      if (!ok) return;

      await deleteDocumentCascade(docId);
      if (state.activeDocId === docId) state.activeDocId = null;
      await loadAllDataFromDb();
      showToast('Dokumen dihapus.');
      return;
    }

    const selectBtn = event.target.closest('[data-select-doc]');
    if (selectBtn) {
      await selectDocument(selectBtn.getAttribute('data-select-doc'));
    }
  });

  // View Switcher (Desktop Floating Capsule + Mobile Capsule Dock)
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView(btn.getAttribute('data-view'));
    });
  });

  // Quiz Submode Toggle (Practice vs Exam)
  document.querySelectorAll('[data-quiz-submode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-quiz-submode');
      const changed = quizController?.setSubmode(target);
      if (!changed) return;

      document.querySelectorAll('[data-quiz-submode]').forEach((b) => {
        const active = b.getAttribute('data-quiz-submode') === target;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      syncAllSlidingIndicators();
    });
  });

  // Summary Toolbar Actions
  document.getElementById('btnToggleReadingFont')?.addEventListener('click', (event) => {
    const canvas = document.getElementById('summaryContainer');
    const label = document.getElementById('readingFontLabel');
    const nextFont = getSettings().readingFont === 'serif' ? 'sans' : 'serif';
    saveSettings({ readingFont: nextFont });

    canvas.classList.toggle('font-serif', nextFont === 'serif');
    canvas.classList.toggle('font-sans', nextFont === 'sans');
    if (label) label.textContent = nextFont === 'serif' ? 'Font: Serif' : 'Font: Sans';
    event.currentTarget.setAttribute('aria-pressed', String(nextFont === 'sans'));
  });

  document.getElementById('btnToggleDocPreview')?.addEventListener('click', async (event) => {
    const panel = document.getElementById('docPreviewPanel');
    const body = document.getElementById('docPreviewBody');
    const title = document.getElementById('docPreviewTitle');
    const pdfControls = document.getElementById('pdfControls');
    const indicator = document.getElementById('pdfPageIndicator');
    const doc = getActiveDoc();

    if (!doc || !panel || !body) return;

    state.isPreviewOpen = !state.isPreviewOpen;
    panel.hidden = !state.isPreviewOpen;
    event.currentTarget.setAttribute('aria-expanded', String(state.isPreviewOpen));

    if (state.isPreviewOpen) {
      if (title) title.textContent = `Pratinjau: ${doc.fileName}`;
      await renderDocumentPreview(doc, body, pdfControls, indicator);
    } else {
      revokePreviewUrls();
    }
  });

  document.getElementById('btnCloseDocPreview')?.addEventListener('click', () => {
    state.isPreviewOpen = false;
    const panel = document.getElementById('docPreviewPanel');
    const btn = document.getElementById('btnToggleDocPreview');
    if (panel) panel.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
    revokePreviewUrls();
  });

  document.getElementById('btnPdfPrev')?.addEventListener('click', () => {
    stepPdfPreview(-1, document.getElementById('pdfPageIndicator'));
  });

  document.getElementById('btnPdfNext')?.addEventListener('click', () => {
    stepPdfPreview(1, document.getElementById('pdfPageIndicator'));
  });

  document.getElementById('btnSummaryRegenerate')?.addEventListener('click', async () => {
    const doc = getActiveDoc();
    if (doc) await runSummaryGenerationForDoc(doc);
  });

  document.getElementById('btnQuickQuiz')?.addEventListener('click', () => {
    switchView('quiz');
  });

  document.getElementById('btnQuickFlashcards')?.addEventListener('click', async () => {
    switchView('flashcards');
    await flashcardsController?.extractFromActiveDoc();
  });

  // Summary Container Actions (Retry + Study Hub Dropzone Liquid Ripple + Format Chips)
  const summaryEl = document.getElementById('summaryContainer');
  if (summaryEl) {
    summaryEl.addEventListener('click', async (event) => {
      const retryBtn = event.target.closest('[data-summary-action="retry"]');
      if (retryBtn) {
        const doc = getActiveDoc();
        if (doc) await runSummaryGenerationForDoc(doc);
        return;
      }

      const formatChip = event.target.closest('[data-hub-format]');
      if (formatChip) {
        const acceptVal = formatChip.getAttribute('data-hub-format') || DEFAULT_UPLOAD_ACCEPT;
        openUploadModal(acceptVal);
        const upInput = document.getElementById('uploadFileInput');
        if (upInput) upInput.click();
      }
    });

    summaryEl.addEventListener('dragenter', (event) => {
      const zone = event.target.closest('#hubDropzone');
      if (!zone) return;
      event.preventDefault();
      zone.classList.add('is-dragover');
    });

    summaryEl.addEventListener('dragover', (event) => {
      const zone = event.target.closest('#hubDropzone');
      if (!zone) return;
      event.preventDefault();
      zone.classList.add('is-dragover');
    });

    summaryEl.addEventListener('dragleave', (event) => {
      const zone = event.target.closest('#hubDropzone');
      if (zone && !zone.contains(event.relatedTarget)) {
        zone.classList.remove('is-dragover');
      }
    });

    summaryEl.addEventListener('drop', (event) => {
      const zone = event.target.closest('#hubDropzone');
      if (!zone) return;
      event.preventDefault();
      zone.classList.remove('is-dragover');
      zone.classList.add('is-dropped');

      const droppedFile = event.dataTransfer?.files?.[0];
      if (droppedFile) {
        window.setTimeout(() => {
          zone.classList.remove('is-dropped');
          openUploadModal();
          setSelectedUploadFile(droppedFile);
        }, 260);
      } else {
        window.setTimeout(() => zone.classList.remove('is-dropped'), 260);
      }
    });
  }

  // Global Delegated Actions from Empty States & Study Hub
  document.addEventListener('click', (event) => {
    const globalBtn = event.target.closest('[data-global-action]');
    if (!globalBtn) return;
    const act = globalBtn.getAttribute('data-global-action');
    if (act === 'open-upload') openUploadModal();
    else if (act === 'open-settings') openSettingsModal();
    else if (act === 'goto-quiz') switchView('quiz');
    else if (act === 'goto-exam') {
      switchView('quiz');
      const examTabBtn = document.querySelector('[data-quiz-submode="exam"]');
      examTabBtn?.click();
    } else if (act === 'goto-mistakes') switchView('mistakes');
  });

  // Upload Modal Dropzone (Liquid Ripple + Confirmation Pulse) & Submit
  const dropzone = document.getElementById('uploadDropzone');
  const fileInput = document.getElementById('uploadFileInput');

  if (dropzone && fileInput) {
    dropzone.addEventListener('click', () => {
      fileInput.accept = DEFAULT_UPLOAD_ACCEPT;
      fileInput.click();
    });

    dropzone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        fileInput.accept = DEFAULT_UPLOAD_ACCEPT;
        fileInput.click();
      }
    });

    dropzone.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dropzone.classList.add('is-dragover');
    });

    dropzone.addEventListener('dragover', (event) => {
      event.preventDefault();
      dropzone.classList.add('is-dragover');
    });

    dropzone.addEventListener('dragleave', (event) => {
      if (!dropzone.contains(event.relatedTarget)) {
        dropzone.classList.remove('is-dragover');
      }
    });

    dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      dropzone.classList.remove('is-dragover');
      dropzone.classList.add('is-dropped');
      window.setTimeout(() => dropzone.classList.remove('is-dropped'), 260);

      const file = event.dataTransfer?.files?.[0];
      if (file) setSelectedUploadFile(file);
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (file) setSelectedUploadFile(file);
    });
  }

  document.getElementById('btnClearUploadFile')?.addEventListener('click', () => {
    state.selectedUploadFile = null;
    if (fileInput) fileInput.value = '';
    const info = document.getElementById('uploadFileInfo');
    if (info) info.hidden = true;
  });

  document.getElementById('uploadForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.selectedUploadFile) {
      showToast('Pilih berkas materi terlebih dahulu.', 'error');
      return;
    }

    const subjectId = document.getElementById('uploadSubjectSelect')?.value || 'subj_default';
    const customTitle = document.getElementById('uploadCustomTitle')?.value || '';
    const submitBtn = document.getElementById('btnSubmitUpload');
    if (submitBtn) submitBtn.disabled = true;

    try {
      closeModal('uploadModal');
      switchView('summary');
      state.summaryStatus = 'loading';
      state.summaryProgressStep = 0;
      renderSummaryView();

      const parsed = await parseUploadedFile(state.selectedUploadFile, customTitle);
      const newDoc = {
        id: generateId('doc'),
        subjectId,
        ...parsed,
        summary: null,
        createdAt: Date.now()
      };

      await putItem('documents', newDoc);
      state.documents.unshift(newDoc);
      state.activeDocId = newDoc.id;

      renderSubjectsSidebar();
      renderDocumentsSidebar();
      updateWorkspaceHeader();
      await loadChatForActiveDoc();

      await runSummaryGenerationForDoc(newDoc);
    } catch (err) {
      state.summaryStatus = 'error';
      state.summaryError = err.message || 'Gagal membaca berkas unggahan.';
      renderSummaryView();
      showToast(state.summaryError, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Chat Mode Segmented Control (Direct / Socratic / Feynman)
  document.querySelectorAll('[data-chat-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-chat-mode');
      state.chatMode = mode;

      document.querySelectorAll('[data-chat-mode]').forEach((b) => {
        const active = b.getAttribute('data-chat-mode') === mode;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-checked', String(active));
      });

      const hintEl = document.getElementById('chatModeHint');
      if (hintEl) hintEl.textContent = CHAT_MODE_HINTS[mode] || '';
      syncAllSlidingIndicators();
    });
  });

  // Chatbox Actions
  document.getElementById('btnGoToExamFromLock')?.addEventListener('click', () => {
    if (window.innerWidth < 900) closeChatSheet();
    switchView('quiz');
  });

  document.getElementById('btnClearChatHistory')?.addEventListener('click', async () => {
    const doc = getActiveDoc();
    if (!state.chatMessages.length) {
      showToast('Riwayat chat sudah kosong.');
      return;
    }
    const ok = await confirmAction({
      title: 'Hapus Riwayat Chat?',
      message: 'Seluruh percakapan dengan Tutor AI pada materi ini akan dihapus.',
      confirmLabel: 'Hapus Riwayat',
      danger: true
    });
    if (!ok) return;

    if (doc) await clearChatByDocument(doc.id);
    state.chatMessages = [];
    state.chatStatus = 'idle';
    renderChatMessages();
    showToast('Riwayat chat dibersihkan.');
  });

  document.getElementById('btnClearHighlightChip')?.addEventListener('click', () => {
    state.pendingQuote = '';
    updateHighlightChipUi();
  });

  const chatImageInput = document.getElementById('chatImageInput');
  document.getElementById('btnAttachChatImage')?.addEventListener('click', () => {
    chatImageInput?.click();
  });

  chatImageInput?.addEventListener('change', async () => {
    const file = chatImageInput.files?.[0];
    if (!file) return;
    try {
      state.pendingChatImage = await prepareImageForChat(file);
      updateChatImagePreviewUi();
    } catch (err) {
      showToast(err.message || 'Gagal memuat gambar.', 'error');
    } finally {
      chatImageInput.value = '';
    }
  });

  document.getElementById('btnClearChatImage')?.addEventListener('click', () => {
    state.pendingChatImage = null;
    updateChatImagePreviewUi();
  });

  // Zero-Clip Auto-Resize Glass Capsule Chat Textarea (min 44px, max 140px)
  const chatInput = document.getElementById('chatInput');
  if (chatInput) {
    chatInput.addEventListener('input', () => {
      chatInput.style.height = 'auto';
      const nextHeight = Math.min(chatInput.scrollHeight, 140);
      chatInput.style.height = `${Math.max(44, nextHeight)}px`;
      chatInput.style.overflowY = chatInput.scrollHeight > 140 ? 'auto' : 'hidden';
    });

    chatInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        document.getElementById('chatForm')?.requestSubmit();
      }
    });
  }

  document.getElementById('chatForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = chatInput?.value || '';
    const quote = state.pendingQuote;
    const img = state.pendingChatImage;

    if (!text.trim() && !img) return;

    if (chatInput) {
      chatInput.value = '';
      chatInput.style.height = 'auto';
      chatInput.style.overflowY = 'hidden';
    }
    state.pendingQuote = '';
    state.pendingChatImage = null;
    updateHighlightChipUi();
    updateChatImagePreviewUi();

    await dispatchChatMessage({ text, quotedText: quote, attachedImage: img });
  });

  document.getElementById('chatMessages')?.addEventListener('click', async (event) => {
    const starterBtn = event.target.closest('[data-starter-prompt]');
    if (starterBtn) {
      const prompt = starterBtn.getAttribute('data-starter-prompt');
      await dispatchChatMessage({ text: prompt });
      return;
    }

    const retryBtn = event.target.closest('[data-chat-action="retry-last"]');
    if (retryBtn && state.lastFailedChatPayload) {
      await dispatchChatMessage({ ...state.lastFailedChatPayload, isRetry: true });
    }
  });

  // Settings Modal Controls (BYOK API Key, Test API, Export/Import Backup)
  document.getElementById('btnToggleApiKeyVis')?.addEventListener('click', (event) => {
    const input = document.getElementById('apiKeyInput');
    if (!input) return;
    const showText = input.type === 'password';
    input.type = showText ? 'text' : 'password';
    const icon = event.currentTarget.querySelector('.material-symbols-rounded');
    if (icon) icon.textContent = showText ? 'visibility_off' : 'visibility';
  });

  document.getElementById('modelSelect')?.addEventListener('change', (event) => {
    const customGroup = document.getElementById('customModelGroup');
    if (customGroup) customGroup.hidden = event.target.value !== 'custom';
  });

  document.getElementById('btnTestApi')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const keyVal = document.getElementById('apiKeyInput')?.value || '';
    const modelSel = document.getElementById('modelSelect')?.value || 'gemini-2.5-flash';
    const customVal = document.getElementById('customModelInput')?.value || '';
    const modelToTest = modelSel === 'custom' && customVal.trim() ? customVal.trim() : modelSel;
    const resultEl = document.getElementById('apiTestResult');

    btn.disabled = true;
    if (resultEl) {
      resultEl.hidden = false;
      resultEl.className = 'api-test-result';
      resultEl.textContent = `Menguji koneksi ke ${modelToTest}...`;
    }

    try {
      const res = await testApiConnection(keyVal, modelToTest);
      if (resultEl) {
        resultEl.className = 'api-test-result is-ok';
        resultEl.textContent = `Koneksi berhasil. Model aktif: ${res.model}.`;
      }
      showToast('Koneksi Gemini API berhasil diverifikasi.', 'success');
    } catch (err) {
      if (resultEl) {
        resultEl.className = 'api-test-result is-err';
        resultEl.textContent = err.message || 'Tes koneksi gagal.';
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('settingsForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const apiKey = (document.getElementById('apiKeyInput')?.value || '').trim();
    const model = document.getElementById('modelSelect')?.value || 'gemini-2.5-flash';
    const customModel = (document.getElementById('customModelInput')?.value || '').trim();

    saveSettings({ apiKey, model, customModel });
    closeModal('settingsModal');
    showToast('Pengaturan API disimpan di perangkat lokal.', 'success');
    renderSummaryView();
  });

  document.getElementById('btnExportBackup')?.addEventListener('click', async () => {
    try {
      const dataObj = await exportAllData();
      const jsonStr = JSON.stringify(dataObj, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);

      const dateTag = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `belajar-kapan-backup-${dateTag}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();

      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Cadangan data belajar (.json) berhasil diunduh.', 'success');
    } catch (err) {
      showToast(err.message || 'Gagal mengekspor cadangan data.', 'error');
    }
  });

  const importInput = document.getElementById('importBackupInput');
  document.getElementById('btnImportBackup')?.addEventListener('click', () => {
    importInput?.click();
  });

  importInput?.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);

      const ok = await confirmAction({
        title: 'Impor Cadangan Data?',
        message: 'Data belajar yang ada di perangkat ini akan digantikan oleh isi berkas cadangan JSON ini.',
        confirmLabel: 'Impor Sekarang',
        danger: true
      });
      if (!ok) return;

      await importAllData(parsed);
      await loadAllDataFromDb();
      closeModal('settingsModal');
      showToast('Seluruh data belajar berhasil dipulihkan dari cadangan.', 'success');
    } catch (err) {
      showToast(err.message || 'Berkas JSON cadangan tidak dapat dibaca.', 'error');
    } finally {
      importInput.value = '';
    }
  });

  // Global Keyboard Shortcuts (Escape & Space for Flashcards)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      highlightController?.hide();
      if (closeTopModal()) return;
      if (window.innerWidth < 900) {
        closeSidebarDrawer();
        closeChatSheet();
      }
      return;
    }

    if (
      event.code === 'Space' &&
      state.activeView === 'flashcards' &&
      !isAnyModalOpen() &&
      !['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(document.activeElement?.tagName || '')
    ) {
      const flipped = flashcardsController?.flipActiveCard();
      if (flipped) event.preventDefault();
    }
  });

  window.addEventListener('resize', () => {
    syncAllSlidingIndicators();
  });
}

/* ==========================================================================
   INITIALIZATION BOOTSTRAP
   ========================================================================== */
async function bootstrap() {
  const settings = getSettings();
  applyTheme(settings.theme);
  applyAmbientMotion(settings.ambientMotion !== false);

  const summaryCanvas = document.getElementById('summaryContainer');
  const fontLabel = document.getElementById('readingFontLabel');
  const fontToggleBtn = document.getElementById('btnToggleReadingFont');
  const isSans = settings.readingFont === 'sans';
  if (summaryCanvas) {
    summaryCanvas.classList.toggle('font-serif', !isSans);
    summaryCanvas.classList.toggle('font-sans', isSans);
  }
  if (fontLabel) {
    fontLabel.textContent = isSans ? 'Font: Sans' : 'Font: Serif';
  }
  if (fontToggleBtn) {
    fontToggleBtn.setAttribute('aria-pressed', String(isSans));
  }

  quizController = createQuizExamController({
    getSubjects: () => state.subjects,
    getDocuments: () => state.documents,
    getActiveDoc,
    getMistakes: () => state.mistakes,
    refreshMistakes: async (shouldRender = true) => {
      state.mistakes = await getAll('mistakes');
      updateNavigationBadges();
      if (shouldRender) quizController.renderMistakesView();
      if (state.activeView === 'summary' && !getActiveDoc()) renderSummaryView();
    },
    onExamLockChange: (locked) => setExamChatLock(locked)
  });

  flashcardsController = createFlashcardsController({
    getActiveDoc,
    getFlashcards: () => state.flashcards,
    refreshFlashcards: async () => {
      state.flashcards = await getAll('flashcards');
      updateNavigationBadges();
      flashcardsController.renderFlashcardsView();
    }
  });

  highlightController = initHighlightToAsk({
    rootEl: document.getElementById('summaryContainer'),
    onAsk: (snippet) => {
      if (state.isExamLocked) {
        showToast('Chatbox dikunci selama Simulasi Ujian berlangsung.', 'error');
        return;
      }
      state.pendingQuote = snippet;
      updateHighlightChipUi();
      openChatSheet();
      window.setTimeout(() => document.getElementById('chatInput')?.focus(), 180);
    },
    onExplain: async (snippet) => {
      if (state.isExamLocked) {
        showToast('Chatbox dikunci selama Simulasi Ujian berlangsung.', 'error');
        return;
      }
      openChatSheet();
      await dispatchChatMessage({
        text: 'Jelaskan kutipan ini secara sederhana dengan analogi yang mudah dipahami, tetap sesuai konteks dokumen.',
        quotedText: snippet
      });
    }
  });

  bindAllEvents();

  try {
    await initDB();
    await loadAllDataFromDb();
  } catch (err) {
    showToast(err.message || 'Gagal menginisialisasi penyimpanan IndexedDB.', 'error');
  }

  initGlassSpotlight();
  initTabVisibilityPause();
  observeSlidingIndicators(syncAllSlidingIndicators);
  window.requestAnimationFrame(syncAllSlidingIndicators);
}

bootstrap();