/* ==========================================================================
   BELAJAR KAPAN: MAIN APPLICATION ORCHESTRATOR
   - Clean Fluid Study Hub Hero (tanpa subjudul, heading scramble besar adaptif)
   - Interactive Clickable Citations (Mode Belajar, Peta Kisi-Kisi, & Tutor AI)
   - Ultra-Smooth Split-View PDF Viewer + Smart Space Ergonomics (< 1520px)
   - Full Gemini Self-Healing AI Agent + Firebase Auth + Cloud Firestore
   ========================================================================== */

import * as dbModule from './db.js';
import {
  initDB,
  setActiveUser,
  onSyncStatusChange,
  getAll,
  getByIndex,
  putItem,
  getLocalBlob,
  deleteDocumentCascade,
  deleteSubjectCascade,
  clearChatByDocument,
  generateId,
  getSettings,
  saveSettings,
  loadCloudPreferences,
  exportAllData,
  importAllData
} from './db.js';
import { createAuthGateController, signOutUser } from './auth.js';
import {
  parseUploadedFile,
  compressImageBlobToJpeg,
  formatFileSize
} from './file-parser.js';
import {
  escapeHtml,
  normalizeForMatch,
  slugifyTopicId,
  createRichFragmentHtml,
  renderCitationBadgesHtml,
  enhanceRenderedContainer
} from './renderer.js';
import {
  autoHealGeminiSettings,
  getGeminiSettings,
  saveGeminiSettings,
  getGeminiConnectionInfo,
  fetchAvailableGeminiModels,
  testApiConnection,
  generateDocumentSummary,
  sendTutorMessage,
  DEFAULT_PRIMARY_MODEL,
  DEFAULT_FALLBACK_MODEL
} from './ai-agent.js';
import { createPdfViewerController } from './pdf-viewer.js';
import { createQuizExamController } from './quiz-exam.js';
import { createFlashcardsController } from './flashcards.js';
import { createExamPrepController } from './exam-prep.js';
import {
  applyTheme,
  applyAmbientMotion,
  positionSlidingIndicator,
  initSpotlightEffects,
  scrambleHeroText,
  stopHeroScramble,
  openModal,
  closeModal,
  initModalHandlers,
  confirmAction,
  showToast,
  renderStateCard,
  renderProgressiveLoading,
  formatRelativeTime
} from './ui.js';

const CHAT_MODE_HINTS = {
  direct: 'Jawaban langsung, runtut, lengkap dengan langkah dan sitasi dokumen.',
  socratic: 'Tutor memandu dengan pertanyaan bertahap tanpa langsung membocorkan jawaban akhir.',
  feynman: 'Jelaskan konsep dengan bahasa sendiri, lalu Tutor menilai akurasi 0% sampai 100%.'
};

const HERO_SCRAMBLE_PHRASES = [
  'Mau belajar kapan woi',
  'Belajar apa hari ini?',
   'Blublublub',
   'Hihu'
];

const SMART_COLLAPSE_BREAKPOINT = 1520;

const state = {
  uid: null,
  username: '',
  appMode: 'study',
  activeView: 'summary',
  subjects: [],
  documents: [],
  flashcards: [],
  mistakes: [],
  examPacks: [],
  examSources: [],
  selectedSubjectId: 'all',
  docSearchQuery: '',
  activeDocId: null,
  chatMode: 'direct',
  chatHistory: [],
  quotedHighlight: '',
  pendingChatImage: null,
  pendingUploadFile: null,
  docPinnedNoteOpen: false,
  docPinnedNoteTimer: null,
  wasTutorOpenBeforeSplit: false,
  isChatBusy: false
};

let pdfViewer = null;
let quizController = null;
let flashcardsController = null;
let examPrepController = null;

/* ==========================================================================
   DOM REFERENCES
   ========================================================================== */
const appShell = document.getElementById('appShell');
const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');
const chatPanel = document.getElementById('chatPanel');
const chatBackdrop = document.getElementById('chatBackdrop');

const workspaceTitle = document.getElementById('workspaceTitle');
const workspaceSubtitle = document.getElementById('workspaceSubtitle');
const desktopNavDock = document.getElementById('desktopNavDock');
const desktopDockIndicator = document.getElementById('desktopDockIndicator');
const mobileNavDock = document.getElementById('mobileNavDock');
const mobileDockIndicator = document.getElementById('mobileDockIndicator');

const sidebarModeToggle = document.getElementById('sidebarModeToggle');
const sidebarModeIndicator = document.getElementById('sidebarModeIndicator');
const btnSidebarHome = document.getElementById('btnSidebarHome');
const sidebarStudyPane = document.getElementById('sidebarStudyPane');
const sidebarExamPane = document.getElementById('sidebarExamPane');

const userAvatarInitial = document.getElementById('userAvatarInitial');
const userAccountHandle = document.getElementById('userAccountHandle');
const syncStatusDot = document.getElementById('syncStatusDot');
const syncStatusLabel = document.getElementById('syncStatusLabel');
const settingsAccountSummary = document.getElementById('settingsAccountSummary');

const subjectListEl = document.getElementById('subjectList');
const documentListEl = document.getElementById('documentList');
const docCountBadge = document.getElementById('docCountBadge');
const docSearchInput = document.getElementById('docSearchInput');

const summaryToolbar = document.getElementById('summaryToolbar');
const summaryPinnedNoteSlot = document.getElementById('summaryPinnedNoteSlot');
const summaryContainer = document.getElementById('summaryContainer');

const chatDocContext = document.getElementById('chatDocContext');
const chatModeToggle = document.getElementById('chatModeToggle');
const chatModeIndicator = document.getElementById('chatModeIndicator');
const chatModeHint = document.getElementById('chatModeHint');
const chatExamLock = document.getElementById('chatExamLock');
const chatMessagesEl = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatHighlightChip = document.getElementById('chatHighlightChip');
const chatHighlightChipText = document.getElementById('chatHighlightChipText');
const chatImageInput = document.getElementById('chatImageInput');
const chatImagePreviewBar = document.getElementById('chatImagePreviewBar');
const chatImageThumb = document.getElementById('chatImageThumb');
const chatImageFileName = document.getElementById('chatImageFileName');

const highlightPopover = document.getElementById('highlightPopover');

/* ==========================================================================
   HELPERS, LOCAL BLOB PERSISTENCE & ACCOUNT UI SYNC
   ========================================================================== */
async function persistLocalBlobSafe(key, blob) {
  if (!key || !(blob instanceof Blob)) return;
  if (typeof dbModule.saveLocalBlob === 'function') {
    try {
      await dbModule.saveLocalBlob(key, blob);
    } catch {
      // Fallback ditangani putItem
    }
  }
}

function getActiveDoc() {
  if (!state.activeDocId) return null;
  return state.documents.find((d) => d.id === state.activeDocId) || null;
}

function getSubjectName(subjectId) {
  return state.subjects.find((s) => s.id === subjectId)?.name || 'Umum';
}

function getActiveChatContextKey() {
  if (state.appMode === 'exam-prep') {
    const pack = examPrepController?.getActivePack();
    return pack ? `exampack_${pack.id}` : 'exampack_general';
  }
  const doc = getActiveDoc();
  return doc ? doc.id : 'general';
}

function isMobileViewport() {
  return window.innerWidth < 900;
}

function closeAllDrawers() {
  sidebar?.classList.remove('is-open');
  chatPanel?.classList.remove('is-open');
  if (sidebarBackdrop) sidebarBackdrop.hidden = true;
  if (chatBackdrop) chatBackdrop.hidden = true;
}

function setDesktopTutorCollapsed(collapsed) {
  if (!appShell) return;
  appShell.classList.toggle('chat-collapsed', Boolean(collapsed));
  const btn = document.getElementById('btnToggleChatDesktop');
  if (btn) {
    btn.classList.toggle('is-active', !collapsed);
    btn.setAttribute('aria-expanded', String(!collapsed));
  }
}

function handleSplitPreviewStateChange(isOpen) {
  const previewBtn = document.getElementById('btnToggleDocPreview');
  if (previewBtn) {
    previewBtn.setAttribute('aria-expanded', String(isOpen));
    previewBtn.classList.toggle('btn-glass-accent', isOpen);
    previewBtn.classList.toggle('btn-glass-subtle', !isOpen);
  }

  // Smart Space Ergonomics: otomatis ciutkan panel Tutor AI di layar laptop < 1520px
  if (!isMobileViewport()) {
    if (isOpen) {
      if (window.innerWidth < SMART_COLLAPSE_BREAKPOINT) {
        const isTutorCurrentlyOpen = !appShell?.classList.contains('chat-collapsed');
        if (isTutorCurrentlyOpen) {
          state.wasTutorOpenBeforeSplit = true;
          setDesktopTutorCollapsed(true);
        }
      }
    } else if (state.wasTutorOpenBeforeSplit) {
      state.wasTutorOpenBeforeSplit = false;
      setDesktopTutorCollapsed(false);
    }
  } else if (isOpen) {
    // Pada HP, pastikan drawer sidebar/chat tidak menumpuk di bawah Slide-Up PDF Sheet
    closeAllDrawers();
  }
}

function updateUserAccountPill() {
  const uname = state.username || 'pengguna';
  const initial = uname.charAt(0).toUpperCase() || 'U';
  if (userAvatarInitial) userAvatarInitial.textContent = initial;
  if (userAccountHandle) userAccountHandle.textContent = `@${uname}`;
  if (settingsAccountSummary) {
    settingsAccountSummary.textContent = `Masuk sebagai @${uname}. Seluruh progres belajar tersimpan permanen di Cloud Firestore.`;
  }
}

function updateSyncStatusUI(status) {
  if (!syncStatusDot || !syncStatusLabel) return;
  syncStatusDot.classList.remove('is-saved', 'is-syncing', 'is-offline');

  if (status === 'syncing') {
    syncStatusDot.classList.add('is-syncing');
    syncStatusLabel.textContent = 'Menyinkronkan...';
  } else if (status === 'offline') {
    syncStatusDot.classList.add('is-offline');
    syncStatusLabel.textContent = 'Offline';
  } else {
    syncStatusDot.classList.add('is-saved');
    syncStatusLabel.textContent = 'Tersimpan';
  }
}

function resetInMemoryWorkspaceState() {
  window.clearTimeout(state.docPinnedNoteTimer);
  stopHeroScramble();
  pdfViewer?.closeSplitPreview();

  state.uid = null;
  state.username = '';
  state.appMode = 'study';
  state.activeView = 'summary';
  state.subjects = [];
  state.documents = [];
  state.flashcards = [];
  state.mistakes = [];
  state.examPacks = [];
  state.examSources = [];
  state.selectedSubjectId = 'all';
  state.docSearchQuery = '';
  state.activeDocId = null;
  state.chatHistory = [];
  state.quotedHighlight = '';
  state.pendingChatImage = null;
  state.pendingUploadFile = null;
  state.docPinnedNoteOpen = false;
  state.wasTutorOpenBeforeSplit = false;
  state.isChatBusy = false;

  if (docSearchInput) docSearchInput.value = '';
  setHighlightQuote('');
  clearPendingChatImage();
  closeAllDrawers();
  quizController?.resetSession();
  examPrepController?.resetState();
}

/* ==========================================================================
   CLEAN HOME NAVIGATION (TOMBOL BERANDA & TOMBOL CLOSE x RANGKUMAN)
   ========================================================================== */
function syncSidebarHomeButtonState() {
  if (!btnSidebarHome) return;
  const isAtHome =
    state.appMode === 'study' &&
    state.activeView === 'summary' &&
    !state.activeDocId;

  btnSidebarHome.classList.toggle('is-active', isAtHome);
  if (isAtHome) {
    btnSidebarHome.setAttribute('aria-current', 'page');
  } else {
    btnSidebarHome.removeAttribute('aria-current');
  }
}

async function goToHome() {
  if (quizController?.isExamRunning()) {
    showToast('Selesaikan atau batalkan Simulasi Ujian terlebih dahulu sebelum kembali ke Beranda.', 'error');
    return;
  }

  state.activeDocId = null;
  state.docPinnedNoteOpen = false;
  pdfViewer?.closeSplitPreview();

  state.appMode = 'study';
  document.documentElement.setAttribute('data-app-mode', 'study');
  if (sidebarStudyPane) sidebarStudyPane.hidden = false;
  if (sidebarExamPane) sidebarExamPane.hidden = true;

  navigateView('summary');
  renderSidebarStudy();
  syncWorkspaceHeader();
  syncSidebarHomeButtonState();
  await refreshChatContextAndHistory();

  if (isMobileViewport()) {
    closeAllDrawers();
  }
}

/* ==========================================================================
   DUAL-MODE SWITCHING & DYNAMIC NAVIGATION PILL SYNCHRONIZATION
   ========================================================================== */
function syncWorkspaceHeader() {
  if (!workspaceTitle || !workspaceSubtitle) return;

  if (state.appMode === 'exam-prep') {
    const pack = examPrepController?.getActivePack();
    if (pack) {
      const indCount = Array.isArray(pack.indicators) ? pack.indicators.length : 0;
      const srcCount = examPrepController?.getSourcesForPack(pack.id)?.length || 0;
      workspaceTitle.textContent = pack.title;
      workspaceSubtitle.textContent = `Persiapan Ujian | ${getSubjectName(pack.subjectId)} | ${indCount} indikator, ${srcCount} materi`;
    } else {
      workspaceTitle.textContent = 'Persiapan Ujian';
      workspaceSubtitle.textContent = 'Buat Paket Kisi-Kisi Ujian untuk memulai';
    }
    return;
  }

  const doc = getActiveDoc();
  if (doc) {
    workspaceTitle.textContent = doc.title;
    workspaceSubtitle.textContent = `${getSubjectName(doc.subjectId)} | ${(doc.fileType || 'FILE').toUpperCase()} (${formatFileSize(doc.fileSize || 0)})`;
  } else {
    workspaceTitle.textContent = 'Belajar Kapan';
    workspaceSubtitle.textContent = 'Belum ada dokumen dipilih';
  }
}

function syncDynamicNavigationBars() {
  const mode = state.appMode;

  let activeDesktopBtn = null;
  desktopNavDock?.querySelectorAll('.nav-dock-btn').forEach((btn) => {
    const matchesMode = btn.getAttribute('data-mode-group') === mode;
    btn.hidden = !matchesMode;
    const isAct = matchesMode && btn.getAttribute('data-view') === state.activeView;
    btn.classList.toggle('is-active', isAct);
    if (isAct) {
      btn.setAttribute('aria-current', 'page');
      activeDesktopBtn = btn;
    } else {
      btn.removeAttribute('aria-current');
    }
  });
  if (activeDesktopBtn && desktopDockIndicator) {
    positionSlidingIndicator(desktopNavDock, activeDesktopBtn, desktopDockIndicator);
  }

  let activeMobileBtn = null;
  mobileNavDock?.querySelectorAll('.mobile-dock-btn').forEach((btn) => {
    const matchesMode = btn.getAttribute('data-mode-group') === mode;
    btn.hidden = !matchesMode;
    const isAct = matchesMode && btn.getAttribute('data-view') === state.activeView;
    btn.classList.toggle('is-active', isAct);
    if (isAct) {
      btn.setAttribute('aria-current', 'page');
      activeMobileBtn = btn;
    } else {
      btn.removeAttribute('aria-current');
    }
  });
  if (activeMobileBtn && mobileDockIndicator) {
    positionSlidingIndicator(mobileNavDock, activeMobileBtn, mobileDockIndicator);
  }

  let activeSidebarModeBtn = null;
  sidebarModeToggle?.querySelectorAll('[data-app-mode]').forEach((btn) => {
    const isAct = btn.getAttribute('data-app-mode') === mode;
    btn.classList.toggle('is-active', isAct);
    btn.setAttribute('aria-selected', String(isAct));
    if (isAct) activeSidebarModeBtn = btn;
  });
  if (activeSidebarModeBtn && sidebarModeIndicator) {
    positionSlidingIndicator(sidebarModeToggle, activeSidebarModeBtn, sidebarModeIndicator);
  }

  syncSidebarHomeButtonState();
}

function setAppMode(nextMode, targetView = null) {
  if (quizController?.isExamRunning()) {
    showToast('Selesaikan atau batalkan Simulasi Ujian terlebih dahulu sebelum berpindah mode.', 'error');
    return;
  }

  const normalized = nextMode === 'exam-prep' ? 'exam-prep' : 'study';
  if (normalized !== state.appMode) {
    pdfViewer?.closeSplitPreview();
  }

  state.appMode = normalized;
  document.documentElement.setAttribute('data-app-mode', normalized);

  if (sidebarStudyPane) sidebarStudyPane.hidden = normalized !== 'study';
  if (sidebarExamPane) sidebarExamPane.hidden = normalized !== 'exam-prep';

  const defaultView = normalized === 'exam-prep' ? 'exam-map' : 'summary';
  const nextView = targetView || defaultView;

  navigateView(nextView, { forceSubmode: normalized === 'exam-prep' && nextView === 'quiz' ? 'exam' : null });
  syncWorkspaceHeader();
  refreshChatContextAndHistory();
}

function navigateView(viewName, options = {}) {
  const allowedStudy = ['summary', 'quiz', 'flashcards', 'mistakes'];
  const allowedExam = ['exam-map', 'exam-sources', 'quiz', 'mistakes'];
  const allowed = state.appMode === 'exam-prep' ? allowedExam : allowedStudy;
  const safeView = allowed.includes(viewName) ? viewName : allowed[0];

  state.activeView = safeView;

  document.querySelectorAll('.workspace-view').forEach((panel) => {
    const match = panel.getAttribute('data-view-panel') === safeView;
    panel.hidden = !match;
    panel.classList.toggle('is-active', match);
  });

  if (safeView === 'quiz') {
    stopHeroScramble();
    if (options.forceSubmode) {
      quizController?.setSubmode(options.forceSubmode);
    } else {
      quizController?.renderQuizView();
    }
  } else if (safeView === 'flashcards') {
    stopHeroScramble();
    flashcardsController?.render?.();
  } else if (safeView === 'mistakes') {
    stopHeroScramble();
    quizController?.renderMistakesView();
  } else if (safeView === 'exam-map') {
    stopHeroScramble();
    examPrepController?.renderMapView();
  } else if (safeView === 'exam-sources') {
    stopHeroScramble();
    examPrepController?.renderSourcesView();
  } else if (safeView === 'summary') {
    renderSummaryView();
  }

  hideHighlightPopover();
  syncDynamicNavigationBars();
}

function updateNavBadges() {
  const now = Date.now();
  const dueCount = state.flashcards.filter((c) => !c.nextReview || c.nextReview <= now).length;
  const unmasteredMistakes = state.mistakes.filter((m) => !m.mastered).length;
  const gapCount = examPrepController?.getGapCount?.() || 0;

  document.querySelectorAll('[data-badge="due"]').forEach((el) => {
    el.textContent = String(dueCount);
    el.hidden = dueCount === 0;
  });

  document.querySelectorAll('[data-badge="mistakes"]').forEach((el) => {
    el.textContent = String(unmasteredMistakes);
    el.hidden = unmasteredMistakes === 0;
  });

  document.querySelectorAll('[data-badge="exam-gaps"]').forEach((el) => {
    el.textContent = String(gapCount);
    el.hidden = gapCount === 0;
  });
}

/* ==========================================================================
   SIDEBAR RENDERING (MODE BELAJAR)
   ========================================================================== */
function renderSidebarStudy() {
  if (subjectListEl) {
    const allCount = state.documents.length;
    const rows = [
      `
        <li class="subject-row">
          <button type="button" class="subject-btn ${state.selectedSubjectId === 'all' ? 'is-active' : ''}" data-select-subject="all">
            <span class="subject-btn-left">
              <span class="material-symbols-rounded" aria-hidden="true">folder_copy</span>
              <span class="subject-name">Semua Mata Pelajaran</span>
            </span>
            <span class="count-pill">${allCount}</span>
          </button>
        </li>
      `
    ];

    state.subjects.forEach((subj) => {
      const count = state.documents.filter((d) => d.subjectId === subj.id).length;
      const isDefault = subj.id === 'subj_default';
      rows.push(`
        <li class="subject-row">
          <button type="button" class="subject-btn ${state.selectedSubjectId === subj.id ? 'is-active' : ''}" data-select-subject="${escapeHtml(subj.id)}">
            <span class="subject-btn-left">
              <span class="material-symbols-rounded" aria-hidden="true">folder</span>
              <span class="subject-name">${escapeHtml(subj.name)}</span>
            </span>
            <span class="count-pill">${count}</span>
          </button>
          ${!isDefault ? `
            <button type="button" class="icon-btn icon-btn-xs" data-delete-subject="${escapeHtml(subj.id)}" aria-label="Hapus mata pelajaran ${escapeHtml(subj.name)}">
              <span class="material-symbols-rounded" aria-hidden="true">delete</span>
            </button>
          ` : ''}
        </li>
      `);
    });

    subjectListEl.innerHTML = rows.join('');
  }

  const query = state.docSearchQuery.trim().toLowerCase();
  const filteredDocs = state.documents
    .filter((doc) => {
      if (state.selectedSubjectId !== 'all' && doc.subjectId !== state.selectedSubjectId) return false;
      if (query && !doc.title.toLowerCase().includes(query) && !(doc.fileName || '').toLowerCase().includes(query)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (docCountBadge) docCountBadge.textContent = String(filteredDocs.length);
  if (!documentListEl) return;

  if (!filteredDocs.length) {
    documentListEl.innerHTML = `
      <div class="state-card state-card-compact">
        <p class="state-desc">${query ? 'Tidak ada dokumen yang cocok dengan pencarian.' : 'Belum ada dokumen di folder ini.'}</p>
      </div>
    `;
    return;
  }

  documentListEl.innerHTML = filteredDocs
    .map((doc) => {
      const isActive = doc.id === state.activeDocId;
      const iconName = doc.fileType === 'pdf'
        ? 'picture_as_pdf'
        : doc.fileType === 'image'
          ? 'image'
          : doc.fileType === 'pptx'
            ? 'slideshow'
            : 'description';
      return `
        <div class="doc-item ${isActive ? 'is-active' : ''}" role="listitem">
          <button type="button" class="doc-item-main" data-select-doc="${escapeHtml(doc.id)}" title="${escapeHtml(doc.title)}">
            <span class="doc-type-icon" aria-hidden="true">
              <span class="material-symbols-rounded">${iconName}</span>
            </span>
            <span class="doc-item-text">
              <span class="doc-item-title">${escapeHtml(doc.title)}</span>
              <span class="doc-item-meta">${escapeHtml(getSubjectName(doc.subjectId))} | ${(doc.fileType || 'FILE').toUpperCase()}</span>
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
   SUMMARY VIEW (CLEAN FLUID STUDY HUB HOME + INTERACTIVE CITATIONS)
   ========================================================================== */
function renderDocPinnedNote(doc) {
  if (!summaryPinnedNoteSlot) return;
  if (!doc) {
    summaryPinnedNoteSlot.hidden = true;
    summaryPinnedNoteSlot.innerHTML = '';
    return;
  }

  const noteText = String(doc.pinnedNote || '');
  const isOpen = state.docPinnedNoteOpen || noteText.length > 0;
  summaryPinnedNoteSlot.hidden = false;

  summaryPinnedNoteSlot.innerHTML = `
    <section class="pinned-note-card" aria-label="Catatan Kisi-Kisi Pribadi Dokumen">
      <div class="pinned-note-header">
        <button type="button" class="pinned-note-toggle" id="btnToggleDocPinnedNote" aria-expanded="${isOpen}">
          <span class="material-symbols-rounded" aria-hidden="true">push_pin</span>
          <span>Catatan Pribadi / Penekanan Guru (Terhubung ke Tutor AI &amp; Latihan)</span>
        </button>
        <span class="pinned-note-status ${noteText ? 'is-saved' : ''}" id="docPinnedNoteStatus">${noteText ? 'Tersimpan' : 'Opsional'}</span>
      </div>
      <div class="pinned-note-body" id="docPinnedNoteBody" ${isOpen ? '' : 'hidden'}>
        <label for="docPinnedNoteInput" class="sr-only">Catatan pribadi untuk dokumen ini</label>
        <textarea id="docPinnedNoteInput" class="pinned-note-textarea" placeholder="Tulis bocoran atau penekanan dari guru (contoh: Bagian perbandingan kebijakan dan tahun penting pasti keluar di esai)...">${escapeHtml(noteText)}</textarea>
        <p class="pinned-note-hint">Disimpan otomatis ke Cloud Firestore dan langsung dijadikan prioritas saat membuat soal latihan atau berdiskusi dengan Tutor AI.</p>
      </div>
    </section>
  `;
}

function findBestConceptElementForTopic(topicText) {
  if (!summaryContainer) return null;
  const cards = Array.from(summaryContainer.querySelectorAll('[data-concept-card]'));
  if (!cards.length) return null;

  const targetNorm = normalizeForMatch(topicText);
  if (!targetNorm) return cards[0];
  const targetTokens = targetNorm.split(' ').filter((w) => w.length > 2);

  let bestCard = null;
  let bestScore = -1;

  cards.forEach((card) => {
    const titleNorm = normalizeForMatch(card.getAttribute('data-concept-title') || '');
    const bodyNorm = normalizeForMatch(card.textContent || '');
    let score = 0;

    if (titleNorm === targetNorm) score += 100;
    else if (titleNorm.includes(targetNorm) || targetNorm.includes(titleNorm)) score += 65;

    targetTokens.forEach((tok) => {
      if (titleNorm.includes(tok)) score += 12;
      else if (bodyNorm.includes(tok)) score += 3;
    });

    if (score > bestScore) {
      bestScore = score;
      bestCard = card;
    }
  });

  return bestScore > 0 ? bestCard : cards[0];
}

function renderStudyHubEmptyState() {
  summaryContainer.innerHTML = `
    <section class="study-hub">
      <div class="hub-header">
        <h2 class="hub-display-title" id="hubHeroTitle">${escapeHtml(HERO_SCRAMBLE_PHRASES[0])}</h2>
      </div>

      <div class="hub-dropzone glass-spotlight" id="hubDropzone" tabindex="0" role="button" aria-label="Seret atau klik untuk mengunggah dokumen belajar">
        <span class="hub-dropzone-orb" aria-hidden="true">
          <span class="material-symbols-rounded">cloud_upload</span>
        </span>
        <p class="hub-dropzone-title">Seret berkas materi ke sini atau klik untuk mengunggah</p>
        <p class="hub-dropzone-hint">Rangkuman bersitasi interaktif, rumus KaTeX + mhchem, latihan soal, dan flashcards otomatis disiapkan.</p>
        <div class="hub-format-chips">
          <span class="hub-format-chip">PDF</span>
          <span class="hub-format-chip">DOCX</span>
          <span class="hub-format-chip">PPTX</span>
          <span class="hub-format-chip">PNG / JPG</span>
          <span class="hub-format-chip">TXT / MD</span>
        </div>
      </div>
    </section>
  `;

  const heroTitle = document.getElementById('hubHeroTitle');
  if (heroTitle) {
    scrambleHeroText(heroTitle, HERO_SCRAMBLE_PHRASES, 7000);
  }
}

function renderSummaryView() {
  const doc = getActiveDoc();
  syncWorkspaceHeader();
  syncSidebarHomeButtonState();

  if (!doc) {
    if (summaryToolbar) summaryToolbar.hidden = true;
    renderDocPinnedNote(null);
    renderStudyHubEmptyState();
    return;
  }

  stopHeroScramble();
  if (summaryToolbar) summaryToolbar.hidden = false;
  renderDocPinnedNote(doc);

  if (doc.summaryStatus === 'loading') {
    summaryContainer.innerHTML = renderProgressiveLoading({
      title: `Menganalisis "${doc.title}"`,
      desc: doc.summaryProgressMsg || 'Membaca isi dokumen dengan Gemini Native Multimodal, menyusun konsep inti, rumus LaTeX, dan sitasi...',
      steps: ['Menyiapkan berkas', 'Pembacaan Native Multimodal', 'Penyusunan rangkuman bersitasi'],
      activeIndex: 1
    });
    return;
  }

  if (doc.summaryStatus === 'error' || !doc.summary) {
    summaryContainer.innerHTML = renderStateCard({
      icon: 'error_outline',
      title: 'Rangkuman Belum Tersedia',
      desc: doc.summaryError || 'Dokumen tersimpan, klik tombol di bawah untuk memproses rangkuman AI.',
      isError: Boolean(doc.summaryError),
      actionsHtml: `
        <button type="button" class="btn btn-primary btn-pill" data-summary-action="regenerate">Proses Rangkuman AI</button>
        <button type="button" class="btn btn-glass-subtle btn-pill" data-summary-action="close-home">Kembali ke Beranda</button>
      `
    });
    return;
  }

  const s = doc.summary;
  const subtopicsHtml = Array.isArray(s.subtopics) && s.subtopics.length
    ? `
      <div class="topic-chips-wrap" aria-label="Pintasan sub-bab dan latihan topik">
        ${s.subtopics
          .map(
            (topic) => `
            <div class="topic-chip-pill">
              <button type="button" class="topic-chip-jump" data-topic-jump="${escapeHtml(topic)}" title="Lompat ke bagian ${escapeHtml(topic)}">
                <span class="material-symbols-rounded" aria-hidden="true">south_east</span>
                <span>${escapeHtml(topic)}</span>
              </button>
              <button type="button" class="topic-chip-drill" data-topic-drill="${escapeHtml(topic)}" title="Latihan soal khusus topik ${escapeHtml(topic)}" aria-label="Latih topik ${escapeHtml(topic)}">
                <span class="material-symbols-rounded" aria-hidden="true">quiz</span>
                <span>Latih</span>
              </button>
            </div>
          `
          )
          .join('')}
      </div>
    `
    : '';

  const conceptsHtml = Array.isArray(s.keyConcepts) && s.keyConcepts.length
    ? `
      <section class="summary-section-card">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">hub</span>
          <span>Peta Konsep Inti</span>
        </h2>
        <div style="display: flex; flex-direction: column; gap: 12px;">
          ${s.keyConcepts
            .map((c, idx) => {
              const cid = slugifyTopicId(`${c.title}-${idx}`, 'concept');
              return `
                <article class="tonal-subcard" id="${escapeHtml(cid)}" data-concept-card="true" data-concept-title="${escapeHtml(c.title)}">
                  <div class="question-top-meta" style="margin-bottom: 6px;">
                    <h3 style="font-size: 0.98rem; font-weight: 700;">${escapeHtml(c.title)}</h3>
                    ${c.citation ? renderCitationBadgesHtml(c.citation) : ''}
                  </div>
                  <div class="summary-prose rendered-md">${createRichFragmentHtml(c.explanation)}</div>
                </article>
              `;
            })
            .join('')}
        </div>
      </section>
    `
    : '';

  const formulasHtml = Array.isArray(s.formulas) && s.formulas.length
    ? `
      <section class="summary-section-card">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">functions</span>
          <span>Rumus &amp; Definisi Penting</span>
        </h2>
        <div class="formula-grid">
          ${s.formulas
            .map(
              (f) => `
              <article class="formula-card">
                <div class="question-top-meta" style="margin-bottom: 0;">
                  <span class="formula-card-title">${escapeHtml(f.name)}</span>
                  ${f.citation ? renderCitationBadgesHtml(f.citation) : ''}
                </div>
                <div class="rendered-md">${createRichFragmentHtml(f.expression)}</div>
                ${f.notes ? `<div class="section-meta rendered-md">${createRichFragmentHtml(f.notes)}</div>` : ''}
              </article>
            `
            )
            .join('')}
        </div>
      </section>
    `
    : '';

  const pitfallsHtml = Array.isArray(s.pitfalls) && s.pitfalls.length
    ? `
      <section class="summary-section-card">
        <h2 class="summary-section-heading">
          <span class="material-symbols-rounded" aria-hidden="true">warning</span>
          <span>Poin Rawan Salah Saat Ujian</span>
        </h2>
        <div class="pitfall-list">
          ${s.pitfalls
            .map(
              (p) => `
              <article class="pitfall-item">
                <div class="question-top-meta" style="margin-bottom: 6px;">
                  <strong style="font-size: 0.88rem; color: var(--warning);">Jebakan Umum</strong>
                  ${p.citation ? renderCitationBadgesHtml(p.citation) : ''}
                </div>
                <div class="summary-prose rendered-md" style="margin-bottom: 6px;">${createRichFragmentHtml(p.mistake)}</div>
                <div class="summary-prose rendered-md"><strong>Koreksi:</strong> ${createRichFragmentHtml(p.correction)}</div>
              </article>
            `
            )
            .join('')}
        </div>
      </section>
    `
    : '';

  summaryContainer.innerHTML = `
    <section class="summary-hero ai-reveal">
      <div class="summary-hero-top">
        <div class="summary-meta-row">
          <span class="meta-chip meta-chip-accent">${escapeHtml(getSubjectName(doc.subjectId))}</span>
          <span class="meta-chip">${escapeHtml((doc.fileType || 'FILE').toUpperCase())}</span>
          <span class="meta-chip">${formatFileSize(doc.fileSize || 0)}</span>
        </div>
        <button
          type="button"
          class="summary-close-btn"
          id="btnCloseSummaryToHome"
          data-summary-action="close-home"
          aria-label="Tutup rangkuman dan kembali ke beranda"
          title="Kembali ke Beranda"
        >
          <span class="material-symbols-rounded" aria-hidden="true">close</span>
        </button>
      </div>
      <h2 class="summary-section-heading">
        <span class="material-symbols-rounded" aria-hidden="true">auto_awesome</span>
        <span>Ringkasan Eksekutif</span>
      </h2>
      <div class="summary-prose rendered-md">${createRichFragmentHtml(s.executiveSummary)}</div>
      ${subtopicsHtml}
    </section>
    ${conceptsHtml}
    ${formulasHtml}
    ${pitfallsHtml}
  `;

  enhanceRenderedContainer(summaryContainer);
}

async function processDocumentSummary(doc) {
  if (!(doc.fileBlob instanceof Blob) && (doc.fileType === 'pdf' || doc.fileType === 'image')) {
    const localBlob = await getLocalBlob(`documents:${doc.id}`);
    if (localBlob instanceof Blob) {
      doc.fileBlob = localBlob;
    }
  }

  doc.summaryStatus = 'loading';
  doc.summaryError = '';
  doc.summaryProgressMsg = 'Menghubungkan ke Gemini Native Multimodal...';
  await putItem('documents', doc);
  renderSummaryView();

  try {
    const summary = await generateDocumentSummary(doc, (msg) => {
      doc.summaryProgressMsg = msg;
      if (state.activeDocId === doc.id && state.activeView === 'summary') {
        renderSummaryView();
      }
    });

    doc.summary = {
      executiveSummary: summary.executiveSummary,
      subtopics: summary.subtopics,
      keyConcepts: summary.keyConcepts,
      formulas: summary.formulas,
      pitfalls: summary.pitfalls
    };
    doc.topics = Array.isArray(summary.subtopics) ? summary.subtopics : [];
    if (summary.extractedNotes && (!doc.extractedText || doc.extractedText.trim().length < 120)) {
      doc.extractedText = summary.extractedNotes;
    }
    doc.summaryStatus = 'ready';
    doc.summaryError = '';

    await putItem('documents', doc);
    if (state.activeDocId === doc.id) {
      renderSummaryView();
    }
    showToast(`Rangkuman "${doc.title}" selesai disusun dan tersimpan ke cloud.`, 'success');
  } catch (err) {
    doc.summaryStatus = 'error';
    doc.summaryError = err.message || 'Gagal menyusun rangkuman.';
    await putItem('documents', doc);
    if (state.activeDocId === doc.id) {
      renderSummaryView();
    }
    showToast(doc.summaryError, 'error');
  }
}

/* ==========================================================================
   TUTOR AI CHAT
   ========================================================================== */
function syncChatModeUI() {
  if (!chatModeToggle) return;
  let activeBtn = null;
  chatModeToggle.querySelectorAll('[data-chat-mode]').forEach((btn) => {
    const isAct = btn.getAttribute('data-chat-mode') === state.chatMode;
    btn.classList.toggle('is-active', isAct);
    btn.setAttribute('aria-checked', String(isAct));
    if (isAct) activeBtn = btn;
  });
  if (activeBtn && chatModeIndicator) {
    positionSlidingIndicator(chatModeToggle, activeBtn, chatModeIndicator);
  }
  if (chatModeHint) {
    chatModeHint.textContent = CHAT_MODE_HINTS[state.chatMode] || CHAT_MODE_HINTS.direct;
  }
}

async function refreshChatContextAndHistory() {
  if (!state.uid) return;
  const key = getActiveChatContextKey();
  if (chatDocContext) {
    if (state.appMode === 'exam-prep') {
      const pack = examPrepController?.getActivePack();
      chatDocContext.textContent = pack ? `Kisi-Kisi: ${pack.title}` : 'Persiapan Ujian (Belum ada paket)';
    } else {
      const doc = getActiveDoc();
      chatDocContext.textContent = doc ? `Materi: ${doc.title}` : 'Obrolan Umum (Belum ada dokumen)';
    }
  }

  const msgs = await getByIndex('chats', 'documentId', key);
  state.chatHistory = msgs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  renderChatMessages();
}

function renderChatMessages() {
  if (!chatMessagesEl) return;

  if (!state.chatHistory.length) {
    const isExam = state.appMode === 'exam-prep';
    const starters = isExam
      ? [
          'Jelaskan indikator kisi-kisi mana yang paling sering keluar dan perlu saya kuasai dulu.',
          'Buatkan perbandingan singkat konsep penting dari kisi-kisi aktif.',
          'Uji pemahaman saya dengan mode Socratic untuk indikator nomor 1.'
        ]
      : [
          'Jelaskan inti paling penting dari dokumen ini dengan bahasa yang mudah dipahami.',
          'Berikan contoh soal beserta langkah pengerjaannya dari rumus utama di materi ini.',
          'Apa kesalahan paling sering terjadi saat ujian pada bab ini?'
        ];

    chatMessagesEl.innerHTML = `
      <div class="state-card state-card-compact" style="margin-bottom: 10px;">
        <span class="state-icon-wrap" aria-hidden="true">
          <span class="material-symbols-rounded">forum</span>
        </span>
        <h3 class="state-title" style="font-size: 0.94rem;">Tutor AI Siap Membantu</h3>
        <p class="state-desc" style="font-size: 0.8rem;">Pilih mode Direct, Socratic, atau Feynman, atau blok teks di area baca untuk bertanya langsung.</p>
      </div>
      <div class="starter-prompts">
        ${starters
          .map((q) => `<button type="button" class="starter-prompt-btn" data-starter-prompt="${escapeHtml(q)}">${escapeHtml(q)}</button>`)
          .join('')}
      </div>
    `;
    return;
  }

  chatMessagesEl.innerHTML = state.chatHistory
    .map((msg) => {
      const isUser = msg.role === 'user';
      return `
        <div class="chat-msg ${isUser ? 'chat-msg-user' : 'chat-msg-ai'}">
          <div class="chat-bubble ${isUser ? 'user' : 'ai'}">
            ${msg.quotedText ? `<div class="chat-quoted-snippet">"${escapeHtml(msg.quotedText)}"</div>` : ''}
            ${msg.imageDataUrl ? `<img class="chat-msg-img" src="${msg.imageDataUrl}" alt="Lampiran gambar">` : ''}
            ${!msg.imageDataUrl && msg.hadAttachedImage ? `<div class="chat-quoted-snippet">[Lampiran gambar sebelumnya]</div>` : ''}
            <div class="rendered-md">${createRichFragmentHtml(msg.content)}</div>
          </div>
          <div class="chat-msg-meta">
            ${!isUser && msg.mode ? `<span class="mode-pill">${escapeHtml(msg.mode)}</span>` : ''}
            <span>${formatRelativeTime(msg.createdAt)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  enhanceRenderedContainer(chatMessagesEl);
  chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
}

function setHighlightQuote(text) {
  const clean = String(text || '').trim().slice(0, 400);
  state.quotedHighlight = clean;
  if (chatHighlightChip && chatHighlightChipText) {
    chatHighlightChipText.textContent = clean;
    chatHighlightChip.hidden = !clean;
  }
}

function clearPendingChatImage() {
  state.pendingChatImage = null;
  if (chatImageInput) chatImageInput.value = '';
  if (chatImagePreviewBar) chatImagePreviewBar.hidden = true;
}

function openChatDrawerIfMobile() {
  if (isMobileViewport()) {
    sidebar?.classList.remove('is-open');
    if (sidebarBackdrop) sidebarBackdrop.hidden = true;
    chatPanel?.classList.add('is-open');
    if (chatBackdrop) chatBackdrop.hidden = false;
  } else if (appShell?.classList.contains('chat-collapsed')) {
    state.wasTutorOpenBeforeSplit = false;
    setDesktopTutorCollapsed(false);
  }
}

async function handleSendChat(overrideMessage = null) {
  if (state.isChatBusy || !state.uid) return;
  if (quizController?.isExamRunning()) {
    showToast('Tutor AI dikunci selama Simulasi Ujian berlangsung.', 'error');
    return;
  }

  const text = (overrideMessage !== null ? overrideMessage : chatInput?.value || '').trim();
  if (!text && !state.pendingChatImage) return;

  const contextKey = getActiveChatContextKey();
  const doc = state.appMode === 'study' ? getActiveDoc() : null;
  const activePack = state.appMode === 'exam-prep' ? examPrepController?.getActivePack() : null;
  const pinnedNote = state.appMode === 'exam-prep'
    ? activePack?.pinnedNote || ''
    : doc?.pinnedNote || '';
  const examPackContext = state.appMode === 'exam-prep'
    ? examPrepController?.getActivePackChatContext() || ''
    : '';

  const quotedText = state.quotedHighlight;
  const attachedImg = state.pendingChatImage;

  const userRecord = {
    id: generateId('msg'),
    documentId: contextKey,
    role: 'user',
    content: text || 'Tolong bantu jelaskan gambar ini.',
    quotedText,
    imageDataUrl: attachedImg ? `data:${attachedImg.mimeType};base64,${attachedImg.base64}` : '',
    mode: state.chatMode,
    createdAt: Date.now()
  };

  if (chatInput && overrideMessage === null) {
    chatInput.value = '';
    chatInput.style.height = 'auto';
  }
  setHighlightQuote('');
  clearPendingChatImage();

  state.chatHistory.push(userRecord);
  await putItem('chats', userRecord);
  renderChatMessages();

  state.isChatBusy = true;
  const typingEl = document.createElement('div');
  typingEl.className = 'chat-msg chat-msg-ai';
  typingEl.id = 'chatTypingPlaceholder';
  typingEl.innerHTML = `<div class="chat-bubble ai">Menyusun penjelasan...</div>`;
  chatMessagesEl?.appendChild(typingEl);
  if (chatMessagesEl) chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;

  try {
    const replyText = await sendTutorMessage({
      doc,
      history: state.chatHistory.slice(0, -1),
      userMessage: userRecord.content,
      mode: state.chatMode,
      quotedText,
      attachedImage: attachedImg,
      pinnedNote,
      examPackContext
    });

    const aiRecord = {
      id: generateId('msg'),
      documentId: contextKey,
      role: 'model',
      content: replyText,
      mode: state.chatMode,
      createdAt: Date.now()
    };

    state.chatHistory.push(aiRecord);
    await putItem('chats', aiRecord);
  } catch (err) {
    showToast(err.message || 'Gagal menerima balasan Tutor AI.', 'error');
  } finally {
    state.isChatBusy = false;
    document.getElementById('chatTypingPlaceholder')?.remove();
    renderChatMessages();
  }
}

/* ==========================================================================
   HIGHLIGHT-TO-ASK POPOVER
   ========================================================================== */
function hideHighlightPopover() {
  if (highlightPopover) highlightPopover.hidden = true;
}

function handleTextSelection() {
  if (!highlightPopover) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) {
    hideHighlightPopover();
    return;
  }

  const selectedText = sel.toString().trim();
  if (selectedText.length < 4) {
    hideHighlightPopover();
    return;
  }

  const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  const insideSummary = summaryContainer && anchorEl && summaryContainer.contains(anchorEl);
  const insideExamMap = document.getElementById('examMapContainer') && anchorEl && document.getElementById('examMapContainer').contains(anchorEl);

  if (!insideSummary && !insideExamMap) {
    hideHighlightPopover();
    return;
  }

  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    hideHighlightPopover();
    return;
  }

  const clampedLeft = Math.max(130, Math.min(window.innerWidth - 130, rect.left + rect.width / 2));
  const clampedTop = Math.max(58, rect.top - 10);

  highlightPopover.style.left = `${clampedLeft}px`;
  highlightPopover.style.top = `${clampedTop}px`;
  highlightPopover.dataset.selectedText = selectedText;
  highlightPopover.hidden = false;
}

/* ==========================================================================
   CLOUD DATA LOADING & REFRESHERS
   ========================================================================== */
async function loadAllData() {
  const [subjects, documents, flashcards, mistakes, examPacks, examSources] = await Promise.all([
    getAll('subjects'),
    getAll('documents'),
    getAll('flashcards'),
    getAll('mistakes'),
    getAll('examPacks'),
    getAll('examSources')
  ]);

  if (!subjects.length) {
    const defSubj = { id: 'subj_default', name: 'Umum', createdAt: Date.now() };
    await putItem('subjects', defSubj);
    state.subjects = [defSubj];
  } else {
    state.subjects = subjects.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  state.documents = documents;
  state.flashcards = flashcards;
  state.mistakes = mistakes;
  state.examPacks = examPacks;
  state.examSources = examSources;
}

async function refreshExamData(fullRender = true) {
  const [examPacks, examSources] = await Promise.all([getAll('examPacks'), getAll('examSources')]);
  state.examPacks = examPacks;
  state.examSources = examSources;
  if (fullRender) {
    examPrepController?.renderSidebar();
    examPrepController?.renderMapView();
    examPrepController?.renderSourcesView();
    syncWorkspaceHeader();
    updateNavBadges();
  }
}

async function refreshMistakes() {
  state.mistakes = await getAll('mistakes');
  updateNavBadges();
  if (state.activeView === 'mistakes') {
    quizController?.renderMistakesView();
  }
}

async function refreshFlashcards() {
  state.flashcards = await getAll('flashcards');
  updateNavBadges();
  if (state.activeView === 'flashcards') {
    flashcardsController?.render?.();
  }
}

/* ==========================================================================
   UPLOAD MODAL, SETTINGS MODAL & LOGOUT FLOW
   ========================================================================== */
function openUploadModalWithFile(file = null) {
  const sel = document.getElementById('uploadSubjectSelect');
  if (sel) {
    sel.innerHTML = state.subjects
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      .join('');
    if (state.selectedSubjectId !== 'all' && state.subjects.some((s) => s.id === state.selectedSubjectId)) {
      sel.value = state.selectedSubjectId;
    }
  }

  const titleInput = document.getElementById('uploadCustomTitle');
  if (titleInput) titleInput.value = '';
  setPendingUploadFile(file);
  openModal('uploadModal');
}

function setPendingUploadFile(file) {
  state.pendingUploadFile = file || null;
  const infoBar = document.getElementById('uploadFileInfo');
  const nameEl = document.getElementById('uploadFileName');
  const sizeEl = document.getElementById('uploadFileSize');
  if (!infoBar) return;

  if (file) {
    if (nameEl) nameEl.textContent = file.name;
    if (sizeEl) sizeEl.textContent = formatFileSize(file.size);
    infoBar.hidden = false;
  } else {
    infoBar.hidden = true;
    const inp = document.getElementById('uploadFileInput');
    if (inp) inp.value = '';
  }
}

function refreshAiStatusBanner(overrideKey = null) {
  const banner = document.getElementById('aiStatusBanner');
  const textEl = document.getElementById('aiStatusText');
  if (!banner || !textEl) return;

  const info = getGeminiConnectionInfo(overrideKey);
  textEl.textContent = info.label;
  banner.classList.toggle('is-warning', !info.ready);
  const dot = banner.querySelector('.sync-status-dot');
  if (dot) {
    dot.classList.toggle('is-saved', info.ready);
    dot.classList.toggle('is-offline', !info.ready);
  }
}

function syncModelDropdownOptions(models = [], selectedPrimary = '', selectedFallback = '') {
  const modelSel = document.getElementById('modelSelect');
  const fallbackSel = document.getElementById('fallbackModelSelect');
  const merged = [...new Set([
    ...models,
    selectedPrimary,
    selectedFallback,
    DEFAULT_PRIMARY_MODEL,
    DEFAULT_FALLBACK_MODEL
  ].filter(Boolean))];

  if (modelSel) {
    modelSel.innerHTML = merged
      .map((id, idx) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}${idx === 0 ? ' (Rekomendasi)' : ''}</option>`)
      .join('');
    if (selectedPrimary && merged.includes(selectedPrimary)) {
      modelSel.value = selectedPrimary;
    }
  }

  if (fallbackSel) {
    fallbackSel.innerHTML = merged
      .map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`)
      .join('');
    if (selectedFallback && merged.includes(selectedFallback)) {
      fallbackSel.value = selectedFallback;
    } else if (merged.length > 1) {
      fallbackSel.value = merged[1];
    }
  }
}

async function populateSettingsModal() {
  const appSettings = getSettings();
  const geminiSettings = getGeminiSettings();
  const keyInput = document.getElementById('apiKeyInput');
  const testResult = document.getElementById('apiTestResult');

  if (keyInput) keyInput.value = geminiSettings.apiKey || '';
  if (testResult) testResult.hidden = true;

  syncModelDropdownOptions(
    geminiSettings.discoveredModels || [],
    geminiSettings.model || DEFAULT_PRIMARY_MODEL,
    geminiSettings.fallbackModel || DEFAULT_FALLBACK_MODEL
  );

  refreshAiStatusBanner();
  updateUserAccountPill();
  applyAmbientMotion(appSettings.ambientMotion !== false);

  if (geminiSettings.apiKey) {
    const live = await fetchAvailableGeminiModels(geminiSettings.apiKey);
    if (live.length > 0) {
      const latest = getGeminiSettings();
      const chosenPrimary = live.includes(latest.model) ? latest.model : live[0];
      const chosenFallback = live.includes(latest.fallbackModel) ? latest.fallbackModel : (live[1] || live[0]);
      syncModelDropdownOptions(live, chosenPrimary, chosenFallback);
    }
  }
}

async function handleLogoutRequest() {
  if (quizController?.isExamRunning()) {
    showToast('Selesaikan atau batalkan Simulasi Ujian terlebih dahulu sebelum keluar akun.', 'error');
    return;
  }

  const ok = await confirmAction({
    title: `Keluar dari @${state.username || 'akun'}?`,
    message: 'Seluruh progres Anda aman tersimpan di Cloud Firestore. Anda dapat masuk kembali kapan saja dari perangkat mana pun.',
    confirmLabel: 'Keluar Akun',
    danger: true
  });
  if (!ok) return;

  closeModal('settingsModal');
  try {
    await signOutUser();
    showToast('Anda telah keluar dari akun.');
  } catch (err) {
    showToast(err.message || 'Gagal keluar dari akun.', 'error');
  }
}

function toggleThemePreference() {
  const current = getSettings().theme;
  const next = current === 'dark' ? 'light' : 'dark';
  saveSettings({ theme: next });
  applyTheme(next);
}

function applyReadingFont(font) {
  const safeFont = font === 'sans' ? 'sans' : 'serif';
  [summaryContainer, document.getElementById('examMapContainer')].forEach((el) => {
    if (!el) return;
    el.classList.toggle('font-serif', safeFont === 'serif');
    el.classList.toggle('font-sans', safeFont === 'sans');
  });
  const label = document.getElementById('readingFontLabel');
  if (label) label.textContent = safeFont === 'serif' ? 'Font: Serif' : 'Font: Sans';
}

/* ==========================================================================
   EVENT BINDINGS (INCLUDING GLOBAL INTERACTIVE CITATION CLICK DELEGATION)
   ========================================================================== */
function bindGlobalEvents() {
  window.addEventListener('resize', () => {
    syncDynamicNavigationBars();
    syncChatModeUI();
    quizController?.syncSubmodeUI();
  });

  // GLOBAL CLICK DELEGATION UNTUK SEMUA BADGE SITASI (BELAJAR, KISI-KISI, TUTOR AI)
  document.addEventListener('click', (event) => {
    const citeBtn = event.target.closest?.('.citation-badge.is-clickable');
    if (!citeBtn) return;

    event.preventDefault();
    event.stopPropagation();

    const fileName = citeBtn.getAttribute('data-cite-file') || '';
    const pageRaw = citeBtn.getAttribute('data-cite-page') || '1';
    const pageNum = Number.parseInt(pageRaw, 10) || 1;

    if (isMobileViewport() && chatMessagesEl?.contains(citeBtn)) {
      closeAllDrawers();
    }

    pdfViewer?.openSplitPreview({
      fileName,
      page: pageNum,
      mode: state.appMode,
      triggerEl: citeBtn
    });
  });

  document.getElementById('btnOpenSidebar')?.addEventListener('click', () => {
    if (isMobileViewport()) {
      chatPanel?.classList.remove('is-open');
      if (chatBackdrop) chatBackdrop.hidden = true;
      sidebar?.classList.add('is-open');
      if (sidebarBackdrop) sidebarBackdrop.hidden = false;
    } else {
      const collapsed = appShell?.classList.toggle('sidebar-collapsed');
      document.getElementById('btnCollapseSidebar')?.setAttribute('aria-expanded', String(!collapsed));
    }
  });

  document.getElementById('btnCollapseSidebar')?.addEventListener('click', () => {
    appShell?.classList.add('sidebar-collapsed');
    document.getElementById('btnCollapseSidebar')?.setAttribute('aria-expanded', 'false');
  });

  document.getElementById('btnCloseSidebar')?.addEventListener('click', closeAllDrawers);
  sidebarBackdrop?.addEventListener('click', closeAllDrawers);
  chatBackdrop?.addEventListener('click', closeAllDrawers);

  document.getElementById('btnToggleChatDesktop')?.addEventListener('click', () => {
    const nextCollapsed = !appShell?.classList.contains('chat-collapsed');
    state.wasTutorOpenBeforeSplit = false;
    setDesktopTutorCollapsed(nextCollapsed);
  });

  document.getElementById('btnOpenChatMobile')?.addEventListener('click', openChatDrawerIfMobile);
  document.getElementById('btnCloseChatMobile')?.addEventListener('click', () => {
    if (isMobileViewport()) {
      closeAllDrawers();
    } else {
      state.wasTutorOpenBeforeSplit = false;
      setDesktopTutorCollapsed(true);
    }
  });

  document.getElementById('btnToggleTheme')?.addEventListener('click', toggleThemePreference);

  document.getElementById('btnOpenSettings')?.addEventListener('click', () => {
    openModal('settingsModal');
    populateSettingsModal();
  });

  btnSidebarHome?.addEventListener('click', goToHome);
  document.getElementById('brandHomeLink')?.addEventListener('click', (event) => {
    event.preventDefault();
    goToHome();
  });

  document.getElementById('btnLogout')?.addEventListener('click', handleLogoutRequest);
  document.getElementById('btnLogoutSettings')?.addEventListener('click', handleLogoutRequest);

  sidebarModeToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-app-mode]');
    if (!btn) return;
    setAppMode(btn.getAttribute('data-app-mode'));
  });

  const handleDockClick = (event) => {
    const btn = event.target.closest('[data-view]');
    if (!btn) return;
    const view = btn.getAttribute('data-view');
    const forceSubmode = btn.getAttribute('data-force-submode') || null;
    navigateView(view, { forceSubmode });
  };
  desktopNavDock?.addEventListener('click', handleDockClick);
  mobileNavDock?.addEventListener('click', handleDockClick);

  document.getElementById('btnOpenUpload')?.addEventListener('click', () => openUploadModalWithFile(null));
  document.getElementById('btnAddSubject')?.addEventListener('click', () => {
    const inp = document.getElementById('subjectNameInput');
    if (inp) inp.value = '';
    openModal('subjectModal');
  });
  document.getElementById('btnAddSubjectExam')?.addEventListener('click', () => {
    const inp = document.getElementById('subjectNameInput');
    if (inp) inp.value = '';
    openModal('subjectModal');
  });

  docSearchInput?.addEventListener('input', () => {
    state.docSearchQuery = docSearchInput.value || '';
    renderSidebarStudy();
  });

  subjectListEl?.addEventListener('click', async (event) => {
    const delBtn = event.target.closest('[data-delete-subject]');
    if (delBtn) {
      const subjId = delBtn.getAttribute('data-delete-subject');
      const subj = state.subjects.find((s) => s.id === subjId);
      const ok = await confirmAction({
        title: `Hapus Mata Pelajaran "${subj?.name || ''}"?`,
        message: 'Seluruh dokumen belajar, paket ujian, flashcard, dan catatan kesalahan di mata pelajaran ini akan dihapus.',
        confirmLabel: 'Hapus Semua',
        danger: true
      });
      if (!ok) return;
      await deleteSubjectCascade(subjId);
      if (state.selectedSubjectId === subjId) state.selectedSubjectId = 'all';
      if (state.activeDocId && !state.documents.some((d) => d.id === state.activeDocId && d.subjectId !== subjId)) {
        state.activeDocId = null;
        pdfViewer?.closeSplitPreview();
      }
      await loadAllData();
      renderSidebarStudy();
      examPrepController?.renderSidebar();
      renderSummaryView();
      updateNavBadges();
      showToast('Mata pelajaran dihapus.');
      return;
    }

    const selBtn = event.target.closest('[data-select-subject]');
    if (selBtn) {
      state.selectedSubjectId = selBtn.getAttribute('data-select-subject');
      renderSidebarStudy();
    }
  });

  documentListEl?.addEventListener('click', async (event) => {
    const delBtn = event.target.closest('[data-delete-doc]');
    if (delBtn) {
      const docId = delBtn.getAttribute('data-delete-doc');
      const doc = state.documents.find((d) => d.id === docId);
      const ok = await confirmAction({
        title: `Hapus "${doc?.title || 'Dokumen'}"?`,
        message: 'Dokumen, rangkuman, flashcard, dan riwayat chat terkait akan dihapus permanen dari cloud.',
        confirmLabel: 'Hapus Dokumen',
        danger: true
      });
      if (!ok) return;
      await deleteDocumentCascade(docId);
      if (state.activeDocId === docId) {
        state.activeDocId = null;
        pdfViewer?.closeSplitPreview();
      }
      await loadAllData();
      renderSidebarStudy();
      renderSummaryView();
      updateNavBadges();
      await refreshChatContextAndHistory();
      showToast('Dokumen dihapus.');
      return;
    }

    const selBtn = event.target.closest('[data-select-doc]');
    if (selBtn) {
      const nextDocId = selBtn.getAttribute('data-select-doc');
      if (nextDocId !== state.activeDocId) {
        pdfViewer?.closeSplitPreview();
      }
      state.activeDocId = nextDocId;
      state.docPinnedNoteOpen = false;
      renderSidebarStudy();
      if (state.activeView !== 'summary') navigateView('summary');
      else renderSummaryView();
      await refreshChatContextAndHistory();
      if (isMobileViewport()) closeAllDrawers();
    }
  });

  document.getElementById('btnToggleReadingFont')?.addEventListener('click', (event) => {
    const current = getSettings().readingFont === 'sans' ? 'sans' : 'serif';
    const next = current === 'serif' ? 'sans' : 'serif';
    saveSettings({ readingFont: next });
    applyReadingFont(next);
    event.currentTarget.setAttribute('aria-pressed', String(next === 'sans'));
  });

  // Unifikasi tombol Pratinjau lama -> langsung buka/tutup Split-View PDF Viewer
  document.getElementById('btnToggleDocPreview')?.addEventListener('click', () => {
    const doc = getActiveDoc();
    if (!doc) return;
    if (pdfViewer?.isOpen()) {
      pdfViewer.closeSplitPreview();
    } else {
      pdfViewer?.openSplitPreview({
        sourceId: doc.id,
        fileName: doc.fileName || doc.title || '',
        page: 1,
        mode: 'study'
      });
    }
  });

  document.getElementById('btnSummaryRegenerate')?.addEventListener('click', () => {
    const doc = getActiveDoc();
    if (doc) processDocumentSummary(doc);
  });

  document.getElementById('btnQuickQuiz')?.addEventListener('click', () => {
    navigateView('quiz', { forceSubmode: 'practice' });
  });

  document.getElementById('btnQuickFlashcards')?.addEventListener('click', () => {
    navigateView('flashcards');
  });

  summaryPinnedNoteSlot?.addEventListener('click', (event) => {
    const toggleBtn = event.target.closest('#btnToggleDocPinnedNote');
    if (!toggleBtn) return;
    const body = document.getElementById('docPinnedNoteBody');
    if (!body) return;
    const nextOpen = body.hidden;
    body.hidden = !nextOpen;
    state.docPinnedNoteOpen = nextOpen;
    toggleBtn.setAttribute('aria-expanded', String(nextOpen));
  });

  summaryPinnedNoteSlot?.addEventListener('input', (event) => {
    if (event.target.id !== 'docPinnedNoteInput') return;
    const doc = getActiveDoc();
    if (!doc) return;
    const val = event.target.value;
    const statusEl = document.getElementById('docPinnedNoteStatus');
    if (statusEl) {
      statusEl.textContent = 'Menyimpan...';
      statusEl.classList.remove('is-saved');
    }

    window.clearTimeout(state.docPinnedNoteTimer);
    state.docPinnedNoteTimer = window.setTimeout(async () => {
      doc.pinnedNote = val;
      await putItem('documents', doc);
      const st = document.getElementById('docPinnedNoteStatus');
      if (st) {
        st.textContent = val.trim() ? 'Tersimpan' : 'Opsional';
        st.classList.toggle('is-saved', Boolean(val.trim()));
      }
    }, 500);
  });

  summaryContainer?.addEventListener('click', async (event) => {
    if (event.target.closest('#hubDropzone')) {
      openUploadModalWithFile(null);
      return;
    }

    const actionBtn = event.target.closest('[data-summary-action]');
    if (actionBtn) {
      const act = actionBtn.getAttribute('data-summary-action');
      if (act === 'close-home') {
        await goToHome();
        return;
      }
      if (act === 'regenerate') {
        const doc = getActiveDoc();
        if (doc) processDocumentSummary(doc);
        return;
      }
    }

    const jumpChip = event.target.closest('[data-topic-jump]');
    if (jumpChip) {
      const topic = jumpChip.getAttribute('data-topic-jump');
      const targetCard = findBestConceptElementForTopic(topic);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetCard.classList.remove('focus-pulse-highlight');
        void targetCard.offsetWidth;
        targetCard.classList.add('focus-pulse-highlight');
        window.setTimeout(() => targetCard.classList.remove('focus-pulse-highlight'), 1250);
      }
      return;
    }

    const drillChip = event.target.closest('[data-topic-drill]');
    if (drillChip) {
      const topic = drillChip.getAttribute('data-topic-drill');
      const doc = getActiveDoc();
      if (doc && topic) {
        navigateView('quiz', { forceSubmode: 'practice' });
        await quizController?.startTopicDrill(doc, topic);
      }
    }
  });

  summaryContainer?.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.id === 'hubDropzone') {
      event.preventDefault();
      openUploadModalWithFile(null);
    }
  });

  ['dragenter', 'dragover'].forEach((evtName) => {
    summaryContainer?.addEventListener(evtName, (event) => {
      const zone = event.target.closest('#hubDropzone');
      if (!zone) return;
      event.preventDefault();
      zone.classList.add('is-dragover');
    });
  });

  summaryContainer?.addEventListener('dragleave', (event) => {
    const zone = event.target.closest('#hubDropzone');
    if (zone && !zone.contains(event.relatedTarget)) {
      zone.classList.remove('is-dragover');
    }
  });

  summaryContainer?.addEventListener('drop', (event) => {
    const zone = event.target.closest('#hubDropzone');
    if (!zone) return;
    event.preventDefault();
    zone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) openUploadModalWithFile(file);
  });

  const uploadDropzone = document.getElementById('uploadDropzone');
  const uploadFileInput = document.getElementById('uploadFileInput');

  uploadDropzone?.addEventListener('click', () => uploadFileInput?.click());
  uploadDropzone?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      uploadFileInput?.click();
    }
  });
  uploadFileInput?.addEventListener('change', () => {
    const file = uploadFileInput.files?.[0];
    if (file) setPendingUploadFile(file);
  });
  document.getElementById('btnClearUploadFile')?.addEventListener('click', () => setPendingUploadFile(null));

  ['dragenter', 'dragover'].forEach((evtName) => {
    uploadDropzone?.addEventListener(evtName, (event) => {
      event.preventDefault();
      uploadDropzone.classList.add('is-dragover');
    });
  });
  uploadDropzone?.addEventListener('dragleave', () => uploadDropzone.classList.remove('is-dragover'));
  uploadDropzone?.addEventListener('drop', (event) => {
    event.preventDefault();
    uploadDropzone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) setPendingUploadFile(file);
  });

  document.getElementById('uploadForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.pendingUploadFile) {
      showToast('Pilih berkas dokumen terlebih dahulu.', 'error');
      return;
    }

    const subjectId = document.getElementById('uploadSubjectSelect')?.value || 'subj_default';
    const customTitle = (document.getElementById('uploadCustomTitle')?.value || '').trim();
    const submitBtn = document.getElementById('btnSubmitUpload');
    if (submitBtn) submitBtn.disabled = true;

    try {
      const parsed = await parseUploadedFile(state.pendingUploadFile, customTitle);
      if (parsed.isOversizedPdf) {
        showToast('PDF di atas 14 MB diproses memakai mode ekstraksi teks terstruktur.');
      }

      const docId = generateId('doc');
      const docRecord = {
        id: docId,
        subjectId,
        ...parsed,
        pinnedNote: '',
        topics: [],
        summary: null,
        summaryStatus: 'loading',
        summaryError: '',
        createdAt: Date.now()
      };

      if (parsed.fileBlob instanceof Blob) {
        await persistLocalBlobSafe(`documents:${docId}`, parsed.fileBlob);
      }

      await putItem('documents', docRecord);
      state.documents.push(docRecord);
      state.activeDocId = docRecord.id;
      pdfViewer?.closeSplitPreview();
      closeModal('uploadModal');
      setPendingUploadFile(null);

      if (state.appMode !== 'study') setAppMode('study', 'summary');
      else navigateView('summary');
      renderSidebarStudy();
      await refreshChatContextAndHistory();
      await processDocumentSummary(docRecord);
    } catch (err) {
      showToast(err.message || 'Gagal membaca berkas dokumen.', 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  document.getElementById('subjectForm')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const nameInput = document.getElementById('subjectNameInput');
    const name = (nameInput?.value || '').trim();
    if (!name) return;

    const newSubj = { id: generateId('subj'), name, createdAt: Date.now() };
    await putItem('subjects', newSubj);
    state.subjects.push(newSubj);
    closeModal('subjectModal');
    renderSidebarStudy();
    examPrepController?.renderSidebar();
    showToast(`Mata pelajaran "${name}" ditambahkan.`, 'success');
  });

  // Settings Modal (Self-Healing Gemini + Dynamic Live Model List)
  document.getElementById('btnToggleApiKeyVis')?.addEventListener('click', () => {
    const inp = document.getElementById('apiKeyInput');
    if (!inp) return;
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('apiKeyInput')?.addEventListener('input', (event) => {
    refreshAiStatusBanner(event.target.value);
  });

  document.getElementById('btnToggleAmbientMotion')?.addEventListener('click', () => {
    const current = getSettings().ambientMotion !== false;
    const next = !current;
    saveSettings({ ambientMotion: next });
    applyAmbientMotion(next);
  });

  document.getElementById('btnTestApi')?.addEventListener('click', async () => {
    const apiKey = (document.getElementById('apiKeyInput')?.value || '').trim();
    const model = document.getElementById('modelSelect')?.value || DEFAULT_PRIMARY_MODEL;
    const resultEl = document.getElementById('apiTestResult');

    if (resultEl) {
      resultEl.hidden = false;
      resultEl.className = 'api-test-result';
      resultEl.textContent = 'Mendeteksi model Gemini aktif dan menguji koneksi...';
    }

    try {
      const res = await testApiConnection(apiKey, model);
      syncModelDropdownOptions(res.discoveredModels || [], res.model, res.fallbackModel);
      refreshAiStatusBanner(apiKey);
      if (resultEl) {
        resultEl.className = 'api-test-result is-ok';
        resultEl.textContent = `Koneksi berhasil (${res.latencyMs} ms). Model aktif otomatis: ${res.model} (${res.routeLabel}).`;
      }
    } catch (err) {
      if (resultEl) {
        resultEl.className = 'api-test-result is-err';
        resultEl.textContent = err.message || 'Gagal terhubung ke AI Gemini.';
      }
    }
  });

  document.getElementById('settingsForm')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const apiKey = (document.getElementById('apiKeyInput')?.value || '').trim();
    const model = document.getElementById('modelSelect')?.value || DEFAULT_PRIMARY_MODEL;
    const fallbackModel = document.getElementById('fallbackModelSelect')?.value || DEFAULT_FALLBACK_MODEL;

    saveGeminiSettings({ apiKey, model, fallbackModel });
    refreshAiStatusBanner();
    closeModal('settingsModal');
    showToast('Pengaturan Gemini berhasil disimpan.', 'success');
  });

  document.getElementById('btnExportBackup')?.addEventListener('click', async () => {
    try {
      const data = await exportAllData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `belajar-kapan-${state.username || 'backup'}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Cadangan data belajar berhasil diekspor.', 'success');
    } catch (err) {
      showToast(err.message || 'Gagal mengekspor data.', 'error');
    }
  });

  const importBackupInput = document.getElementById('importBackupInput');
  document.getElementById('btnImportBackup')?.addEventListener('click', () => importBackupInput?.click());
  importBackupInput?.addEventListener('change', async () => {
    const file = importBackupInput.files?.[0];
    importBackupInput.value = '';
    if (!file) return;

    const ok = await confirmAction({
      title: 'Impor Cadangan Data Belajar?',
      message: 'Data akun ini di Cloud Firestore akan digantikan oleh isi berkas cadangan JSON (Gemini API Key pribadi tetap dipertahankan).',
      confirmLabel: 'Impor Sekarang',
      danger: true
    });
    if (!ok) return;

    try {
      const text = await file.text();
      await importAllData(JSON.parse(text));
      state.activeDocId = null;
      pdfViewer?.closeSplitPreview();
      await loadAllData();
      renderSidebarStudy();
      examPrepController?.renderSidebar();
      renderSummaryView();
      examPrepController?.renderMapView();
      examPrepController?.renderSourcesView();
      updateNavBadges();
      await refreshChatContextAndHistory();
      closeModal('settingsModal');
      showToast('Data belajar berhasil dipulihkan ke Cloud Firestore.', 'success');
    } catch (err) {
      showToast(err.message || 'Berkas JSON tidak valid.', 'error');
    }
  });

  chatModeToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-chat-mode]');
    if (!btn) return;
    state.chatMode = btn.getAttribute('data-chat-mode');
    syncChatModeUI();
  });

  document.getElementById('btnClearChatHistory')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Hapus Riwayat Chat?',
      message: 'Seluruh percakapan pada materi atau paket ujian aktif ini akan dibersihkan dari cloud.',
      confirmLabel: 'Hapus Riwayat',
      danger: true
    });
    if (!ok) return;
    await clearChatByDocument(getActiveChatContextKey());
    state.chatHistory = [];
    renderChatMessages();
    showToast('Riwayat chat dibersihkan.');
  });

  document.getElementById('btnGoToExamFromLock')?.addEventListener('click', () => {
    if (isMobileViewport()) closeAllDrawers();
    navigateView('quiz');
  });

  chatMessagesEl?.addEventListener('click', (event) => {
    const starterBtn = event.target.closest('[data-starter-prompt]');
    if (starterBtn) {
      handleSendChat(starterBtn.getAttribute('data-starter-prompt'));
    }
  });

  document.getElementById('btnClearHighlightChip')?.addEventListener('click', () => setHighlightQuote(''));

  document.getElementById('btnAttachChatImage')?.addEventListener('click', () => chatImageInput?.click());
  chatImageInput?.addEventListener('change', async () => {
    const file = chatImageInput.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageBlobToJpeg(file, 1600, 0.85);
      state.pendingChatImage = {
        mimeType: compressed.mimeType,
        base64: compressed.base64,
        name: file.name
      };
      if (chatImageThumb) chatImageThumb.src = `data:${compressed.mimeType};base64,${compressed.base64}`;
      if (chatImageFileName) chatImageFileName.textContent = file.name;
      if (chatImagePreviewBar) chatImagePreviewBar.hidden = false;
    } catch {
      showToast('Gagal memuat atau mengompres gambar lampiran.', 'error');
    }
  });
  document.getElementById('btnClearChatImage')?.addEventListener('click', clearPendingChatImage);

  chatInput?.addEventListener('input', () => {
    chatInput.style.height = 'auto';
    chatInput.style.height = `${Math.min(140, Math.max(44, chatInput.scrollHeight))}px`;
  });

  chatInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSendChat();
    }
  });

  chatForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    handleSendChat();
  });

  document.addEventListener('mouseup', () => window.setTimeout(handleTextSelection, 10));
  document.addEventListener('touchend', () => window.setTimeout(handleTextSelection, 40));
  document.addEventListener('mousedown', (event) => {
    if (highlightPopover && !highlightPopover.hidden && !highlightPopover.contains(event.target)) {
      hideHighlightPopover();
    }
  });

  document.getElementById('btnHighlightAsk')?.addEventListener('click', () => {
    const selected = highlightPopover?.dataset.selectedText || '';
    hideHighlightPopover();
    window.getSelection()?.removeAllRanges();
    if (!selected) return;
    setHighlightQuote(selected);
    openChatDrawerIfMobile();
    chatInput?.focus();
  });

  document.getElementById('btnHighlightExplain')?.addEventListener('click', () => {
    const selected = highlightPopover?.dataset.selectedText || '';
    hideHighlightPopover();
    window.getSelection()?.removeAllRanges();
    if (!selected) return;
    setHighlightQuote(selected);
    openChatDrawerIfMobile();
    handleSendChat('Jelaskan bagian kutipan ini dengan bahasa yang sangat sederhana, analogi konkret, dan langkah mudah diingat.');
  });
}

/* ==========================================================================
   AUTH-DRIVEN WORKSPACE LIFECYCLE
   ========================================================================== */
async function handleAuthResolved({ user, uid, username }) {
  if (!user || !uid) {
    setActiveUser(null, '');
    resetInMemoryWorkspaceState();
    if (appShell) appShell.hidden = true;
    return;
  }

  resetInMemoryWorkspaceState();
  state.uid = uid;
  state.username = username || 'pengguna';
  setActiveUser(uid, state.username);
  updateUserAccountPill();

  if (appShell) appShell.hidden = false;

  try {
    await initDB();
    const prefs = await loadCloudPreferences();
    applyTheme(prefs.theme);
    applyAmbientMotion(prefs.ambientMotion !== false);
    applyReadingFont(prefs.readingFont);

    await loadAllData();

    renderSidebarStudy();
    examPrepController?.renderSidebar();
    navigateView('summary');
    syncWorkspaceHeader();
    syncChatModeUI();
    updateNavBadges();
    syncDynamicNavigationBars();
    await refreshChatContextAndHistory();
  } catch (err) {
    console.error('Gagal memuat data cloud:', err);
    showToast('Gagal memuat sebagian data dari Cloud Firestore. Periksa koneksi atau Security Rules.', 'error');
  }
}

/* ==========================================================================
   APPLICATION BOOTSTRAP
   ========================================================================== */
function bootstrap() {
  autoHealGeminiSettings();

  initModalHandlers();
  initSpotlightEffects();

  const initialSettings = getSettings();
  applyTheme(initialSettings.theme);
  applyAmbientMotion(initialSettings.ambientMotion !== false);
  applyReadingFont(initialSettings.readingFont);

  onSyncStatusChange(updateSyncStatusUI);

  pdfViewer = createPdfViewerController({
    getAppMode: () => state.appMode,
    getActiveDoc,
    getDocuments: () => state.documents,
    getActiveExamPack: () => examPrepController?.getActivePack(),
    getExamSourcesForPack: (packId) => examPrepController?.getSourcesForPack(packId) || [],
    onSplitStateChange: handleSplitPreviewStateChange,
    onLocalFileRelinked: async (record, file, blobPrefix) => {
      if (record?.id && file instanceof Blob) {
        await persistLocalBlobSafe(`${blobPrefix}:${record.id}`, file);
      }
      if (blobPrefix === 'documents' || blobPrefix === 'examSources') {
        await putItem(blobPrefix, record);
      } else if (blobPrefix === 'kisi') {
        const pack = examPrepController?.getActivePack();
        if (pack && pack.kisiFile) {
          pack.kisiFile.fileBlob = file;
          await putItem('examPacks', pack);
        }
      }
    }
  });

  examPrepController = createExamPrepController({
    getExamPacks: () => state.examPacks,
    getExamSources: () => state.examSources,
    getSubjects: () => state.subjects,
    refreshExamData,
    onActivePackChanged: async () => {
      pdfViewer?.closeSplitPreview();
      syncWorkspaceHeader();
      updateNavBadges();
      await refreshChatContextAndHistory();
      if (isMobileViewport()) closeAllDrawers();
    },
    onNavigateView: (view, opts) => navigateView(view, opts),
    onOpenPreview: (opts) => pdfViewer?.openSplitPreview(opts),
    onStartIndicatorDrill: async (pack, ind, sources) => {
      navigateView('quiz', { forceSubmode: 'practice' });
      await quizController?.startIndicatorDrill(pack, ind, sources);
    },
    onAskIndicatorInChat: (ind) => {
      setHighlightQuote(`Indikator No. ${ind.nomor} (${ind.bab}): ${ind.indikator}`);
      openChatDrawerIfMobile();
      chatInput?.focus();
    }
  });

  quizController = createQuizExamController({
    getAppMode: () => state.appMode,
    getActiveDoc,
    getDocuments: () => state.documents,
    getSubjects: () => state.subjects,
    getMistakes: () => state.mistakes,
    getExamPacks: () => state.examPacks,
    getActiveExamPack: () => examPrepController?.getActivePack(),
    getActiveExamPackForSubject: (subjectId) => examPrepController?.getActivePackForSubject(subjectId),
    getExamSourcesForPack: (packId) => examPrepController?.getSourcesForPack(packId) || [],
    refreshMistakes,
    onExamLockChange: (locked) => {
      if (chatExamLock) chatExamLock.hidden = !locked;
    },
    onOpenUpload: () => openUploadModalWithFile(null),
    onNavigateView: (view, opts) => navigateView(view, opts)
  });

  flashcardsController = createFlashcardsController({
    getActiveDoc,
    getDocuments: () => state.documents,
    getFlashcards: () => state.flashcards,
    getSubjects: () => state.subjects,
    refreshFlashcards,
    onDataChanged: refreshFlashcards,
    onBadgesChanged: updateNavBadges
  });

  bindGlobalEvents();

  createAuthGateController({
    onAuthResolved: handleAuthResolved,
    onToggleTheme: toggleThemePreference
  });
}

bootstrap();
