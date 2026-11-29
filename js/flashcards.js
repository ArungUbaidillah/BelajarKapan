/* ==========================================================================
   SPACED REPETITION FLASHCARDS (ADAPTIVE SM-2), 3D FLIP, SPECULAR SPOTLIGHT
   & MANUAL CRUD CONTROLLER
   ========================================================================== */

import { generateId, putItem, deleteItem } from './db.js';
import { generateFlashcards } from './ai-agent.js';
import { escapeHtml, createRichFragmentHtml, enhanceRenderedContainer } from './renderer.js';
import { openModal, closeModal, confirmAction, showToast, renderStateCard, renderProgressiveLoading } from './ui.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;

export function createFlashcardsController(deps) {
  const container = document.getElementById('flashcardsContainer');
  const dueStatEl = document.getElementById('fcDueStat');
  const btnExtract = document.getElementById('btnExtractFlashcards');
  const btnAddManual = document.getElementById('btnAddManualFlashcard');

  const modalTitleEl = document.getElementById('flashcardModalTitle');
  const formEl = document.getElementById('flashcardForm');
  const editIdInput = document.getElementById('fcEditId');
  const frontInput = document.getElementById('fcFrontInput');
  const backInput = document.getElementById('fcBackInput');
  const citationInput = document.getElementById('fcCitationInput');

  let viewState = 'idle'; // 'idle' | 'loading' | 'error'
  let errorMsg = '';
  let isFlipped = false;
  let studyQueue = [];
  let showAllMode = false;
  let justExtracted = false;

  function getScopedCards() {
    const activeDoc = deps.getActiveDoc();
    const allCards = deps.getFlashcards();
    if (activeDoc) {
      return allCards.filter((c) => c.documentId === activeDoc.id);
    }
    return allCards;
  }

  function getDueCards(cards) {
    const now = Date.now();
    return cards
      .filter((c) => !c.dueAt || c.dueAt <= now)
      .sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
  }

  function rebuildQueue() {
    const scoped = getScopedCards();
    const pool = showAllMode ? scoped : getDueCards(scoped);
    const validIds = new Set(pool.map((c) => c.id));
    studyQueue = studyQueue.filter((id) => validIds.has(id));
    pool.forEach((c) => {
      if (!studyQueue.includes(c.id)) studyQueue.push(c.id);
    });
  }

  /**
   * Algoritma SM-2 adaptif:
   * - again (Lupa): ulangi pada sesi ini, reset interval ke 10 menit
   * - hard (Ragu): jadwalkan ulang +1 hari
   * - good (Paham): +3 hari -> +7 hari -> +14 hari -> +30 hari -> bertahap
   */
  function computeNextSm2(card, rating) {
    const now = Date.now();
    const prevReps = Number(card.repetitions || 0);
    const prevInterval = Number(card.intervalDays || 0);
    let ease = Number(card.easeFactor || 2.5);

    if (rating === 'again') {
      ease = Math.max(1.3, ease - 0.2);
      return {
        repetitions: 0,
        intervalDays: 0,
        easeFactor: Number(ease.toFixed(2)),
        dueAt: now + TEN_MIN_MS,
        lastReviewedAt: now
      };
    }

    if (rating === 'hard') {
      ease = Math.max(1.3, ease - 0.1);
      return {
        repetitions: Math.max(1, prevReps),
        intervalDays: 1,
        easeFactor: Number(ease.toFixed(2)),
        dueAt: now + 1 * DAY_MS,
        lastReviewedAt: now
      };
    }

    let nextDays = 3;
    if (prevReps === 0) nextDays = 3;
    else if (prevReps === 1) nextDays = 7;
    else if (prevReps === 2) nextDays = 14;
    else if (prevReps === 3) nextDays = 30;
    else nextDays = Math.round(Math.max(30, prevInterval) * ease);

    ease = Math.min(3.0, ease + 0.1);
    return {
      repetitions: prevReps + 1,
      intervalDays: nextDays,
      easeFactor: Number(ease.toFixed(2)),
      dueAt: now + nextDays * DAY_MS,
      lastReviewedAt: now
    };
  }

  function formatDueLabel(card) {
    const now = Date.now();
    if (!card.dueAt || card.dueAt <= now) return 'Jatuh tempo sekarang';
    const diffMs = card.dueAt - now;
    if (diffMs < DAY_MS) {
      const mins = Math.max(1, Math.round(diffMs / 60000));
      return mins < 60 ? `${mins} menit lagi` : `${Math.round(mins / 60)} jam lagi`;
    }
    const days = Math.round(diffMs / DAY_MS);
    return `+${days} hari lagi`;
  }

  function getGoodPreviewLabel(card) {
    const next = computeNextSm2(card, 'good');
    return `+${next.intervalDays} hari`;
  }

  function renderFlashcardsView() {
    if (!container) return;

    const activeDoc = deps.getActiveDoc();
    const scopedCards = getScopedCards();
    const dueCards = getDueCards(scopedCards);

    if (dueStatEl) {
      const scopeLabel = activeDoc ? ` pada "${activeDoc.title}"` : ' di seluruh materi';
      dueStatEl.textContent = `${dueCards.length} kartu jatuh tempo hari ini (${scopedCards.length} total${scopeLabel})`;
    }

    if (btnExtract) {
      btnExtract.disabled = !activeDoc || viewState === 'loading';
    }

    if (viewState === 'loading') {
      container.innerHTML = renderProgressiveLoading({
        title: 'Mengekstrak Flashcards dari Materi',
        desc: 'AI sedang mengidentifikasi definisi, rumus, dan reaksi penting untuk Active Recall.',
        steps: ['Membaca dokumen aktif', 'Menyusun kartu tanya jawab', 'Menyimpan jadwal SM-2'],
        activeIndex: 1
      });
      return;
    }

    if (viewState === 'error') {
      container.innerHTML = renderStateCard({
        icon: 'warning',
        title: 'Gagal Mengekstrak Flashcards',
        desc: errorMsg || 'Terjadi kendala saat menghubungi Gemini API.',
        variant: 'error',
        actionsHtml: `
          <button type="button" class="btn btn-primary btn-pill" data-fc-action="retry-extract">Coba Lagi</button>
          <button type="button" class="btn btn-glass-subtle btn-pill" data-fc-action="dismiss-error">Tutup</button>
        `
      });
      return;
    }

    if (scopedCards.length === 0) {
      container.innerHTML = renderStateCard({
        icon: 'style',
        title: activeDoc ? 'Belum Ada Flashcard untuk Dokumen Ini' : 'Belum Ada Flashcard Tersimpan',
        desc: activeDoc
          ? 'Klik "Ekstrak Flashcards" agar AI membuat kartu rumus dan definisi otomatis, atau tambah kartu secara manual.'
          : 'Unggah dan pilih dokumen materi terlebih dahulu, atau buat kartu belajar manual.',
        actionsHtml: `
          ${activeDoc ? `<button type="button" class="btn btn-primary btn-pill" data-fc-action="extract">Ekstrak Flashcards</button>` : ''}
          <button type="button" class="btn btn-glass-subtle btn-pill" data-fc-action="open-add">Tambah Kartu Manual</button>
        `
      });
      return;
    }

    rebuildQueue();
    const currentCard = scopedCards.find((c) => c.id === studyQueue[0]) || null;
    const revealClass = justExtracted ? 'ai-reveal' : '';
    justExtracted = false;

    let stageHtml = '';
    if (!currentCard) {
      stageHtml = renderStateCard({
        icon: 'task_alt',
        title: 'Semua Kartu Jatuh Tempo Sudah Selesai',
        desc: `Tidak ada kartu jatuh tempo tersisa saat ini. Anda masih bisa meninjau ulang seluruh ${scopedCards.length} kartu kapan saja.`,
        compact: true,
        actionsHtml: `<button type="button" class="btn btn-glass-accent btn-pill" data-fc-action="study-all">Latih Ulang Semua Kartu</button>`
      });
    } else {
      const citationBadge = currentCard.citation
        ? `<span class="citation-badge">${escapeHtml(currentCard.citation.replace(/^\[|\]$/g, ''))}</span>`
        : '';

      stageHtml = `
        <div class="flashcard-stage ${revealClass}">
          <div class="flashcard-progress-bar">
            <span>Tersisa dalam antrean: <strong>${studyQueue.length}</strong> kartu</span>
            <span>${showAllMode ? 'Mode Tinjau Semua' : 'Mode Jatuh Tempo SM-2'}</span>
          </div>

          <div class="flashcard-scene ${isFlipped ? 'is-flipped' : ''}" id="activeFlashcardScene" tabindex="0" role="button" aria-label="Balik flashcard. Tekan Spasi atau klik untuk melihat jawaban." aria-pressed="${isFlipped}">
            <div class="flashcard-inner">
              <div class="flashcard-face flashcard-face-front glass-spotlight">
                <div class="question-top-meta">
                  <span class="flashcard-face-label">Pertanyaan / Istilah</span>
                  ${citationBadge}
                </div>
                <div class="flashcard-content rendered-md">${createRichFragmentHtml(currentCard.front)}</div>
                <span class="flashcard-hint">Klik kartu atau tekan tombol Spasi untuk melihat jawaban</span>
              </div>

              <div class="flashcard-face flashcard-face-back glass-spotlight">
                <div class="question-top-meta">
                  <span class="flashcard-face-label">Jawaban / Rumus</span>
                  ${citationBadge}
                </div>
                <div class="flashcard-content rendered-md">${createRichFragmentHtml(currentCard.back)}</div>
                <span class="flashcard-hint">Nilai penguasaan Anda di bawah ini untuk menjadwalkan ulang kartu</span>
              </div>
            </div>
          </div>

          ${isFlipped ? `
            <div class="sm2-actions" role="group" aria-label="Evaluasi ingatan flashcard">
              <button type="button" class="sm2-btn sm2-again" data-fc-rate="again">
                <span>Lupa</span>
                <small>Ulangi sesi ini (10m)</small>
              </button>
              <button type="button" class="sm2-btn sm2-hard" data-fc-rate="hard">
                <span>Ragu</span>
                <small>+1 hari</small>
              </button>
              <button type="button" class="sm2-btn sm2-good" data-fc-rate="good">
                <span>Paham</span>
                <small>${escapeHtml(getGoodPreviewLabel(currentCard))}</small>
              </button>
            </div>
          ` : `
            <div style="margin-top: 14px; display: flex; justify-content: center;">
              <button type="button" class="btn btn-glass-accent btn-pill" data-fc-action="flip">
                <span class="material-symbols-rounded" aria-hidden="true">flip</span>
                <span>Balik Kartu</span>
              </button>
            </div>
          `}
        </div>
      `;
    }

    const deckListHtml = scopedCards
      .map((card) => `
        <div class="deck-card-row">
          <div class="deck-card-texts">
            <div class="rendered-md" style="font-weight: 600;">${createRichFragmentHtml(card.front)}</div>
            <div class="rendered-md" style="font-size: 0.86rem; color: var(--text-secondary);">${createRichFragmentHtml(card.back)}</div>
            <div class="toolbar-group" style="margin-top: 4px;">
              <span class="meta-chip">${escapeHtml(formatDueLabel(card))}</span>
              ${card.citation ? `<span class="citation-badge">${escapeHtml(card.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
            </div>
          </div>
          <div class="toolbar-group">
            <button type="button" class="icon-btn icon-btn-sm" data-fc-edit="${escapeHtml(card.id)}" aria-label="Edit flashcard">
              <span class="material-symbols-rounded" aria-hidden="true">edit</span>
            </button>
            <button type="button" class="icon-btn icon-btn-sm" data-fc-delete="${escapeHtml(card.id)}" aria-label="Hapus flashcard">
              <span class="material-symbols-rounded" aria-hidden="true">delete</span>
            </button>
          </div>
        </div>
      `)
      .join('');

    container.innerHTML = `
      ${stageHtml}

      <div class="tonal-card" style="margin-top: 24px;">
        <div class="question-top-meta" style="margin-bottom: 12px;">
          <h3 style="font-size: 1rem;">Daftar Kartu (${scopedCards.length})</h3>
          ${showAllMode ? `<button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-fc-action="study-due">Kembali ke Jatuh Tempo</button>` : ''}
        </div>
        <div class="deck-manager-list">${deckListHtml}</div>
      </div>
    `;

    enhanceRenderedContainer(container);
  }

  function flipActiveCard() {
    const scene = document.getElementById('activeFlashcardScene');
    if (!scene) return false;
    isFlipped = !isFlipped;
    renderFlashcardsView();
    return true;
  }

  async function rateCurrentCard(rating) {
    const cardId = studyQueue[0];
    const card = deps.getFlashcards().find((c) => c.id === cardId);
    if (!card) return;

    const nextSchedule = computeNextSm2(card, rating);
    const updated = { ...card, ...nextSchedule };
    await putItem('flashcards', updated);

    studyQueue.shift();
    if (rating === 'again') {
      studyQueue.push(card.id);
    }

    isFlipped = false;
    await deps.refreshFlashcards();
  }

  async function extractFromActiveDoc() {
    const activeDoc = deps.getActiveDoc();
    if (!activeDoc) {
      showToast('Pilih dokumen materi terlebih dahulu sebelum mengekstrak flashcards.', 'error');
      return;
    }

    viewState = 'loading';
    errorMsg = '';
    renderFlashcardsView();

    try {
      const existingFronts = getScopedCards().map((c) => c.front);
      const generated = await generateFlashcards(activeDoc, existingFronts);

      if (!generated.length) {
        throw new Error('AI tidak menghasilkan kartu dari dokumen ini.');
      }

      const now = Date.now();
      for (const item of generated) {
        await putItem('flashcards', {
          id: generateId('fc'),
          documentId: activeDoc.id,
          subjectId: activeDoc.subjectId,
          front: item.front,
          back: item.back,
          citation: item.citation || '',
          repetitions: 0,
          intervalDays: 0,
          easeFactor: 2.5,
          dueAt: now,
          createdAt: now
        });
      }

      viewState = 'idle';
      showAllMode = false;
      isFlipped = false;
      justExtracted = true;
      await deps.refreshFlashcards();
      showToast(`${generated.length} flashcard baru berhasil diekstrak.`, 'success');
    } catch (err) {
      viewState = 'error';
      errorMsg = err.message || 'Gagal mengekstrak flashcards.';
      renderFlashcardsView();
    }
  }

  function openManualModal(card = null) {
    if (card) {
      modalTitleEl.textContent = 'Edit Flashcard';
      editIdInput.value = card.id;
      frontInput.value = card.front;
      backInput.value = card.back;
      citationInput.value = card.citation || '';
    } else {
      modalTitleEl.textContent = 'Tambah Flashcard Manual';
      editIdInput.value = '';
      frontInput.value = '';
      backInput.value = '';
      citationInput.value = '';
    }
    openModal('flashcardModal');
  }

  function bindEvents() {
    if (btnExtract) {
      btnExtract.addEventListener('click', extractFromActiveDoc);
    }

    if (btnAddManual) {
      btnAddManual.addEventListener('click', () => openManualModal(null));
    }

    if (formEl) {
      formEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        const front = frontInput.value.trim();
        const back = backInput.value.trim();
        const citation = citationInput.value.trim();
        if (!front || !back) return;

        const existingId = editIdInput.value;
        const activeDoc = deps.getActiveDoc();

        if (existingId) {
          const existing = deps.getFlashcards().find((c) => c.id === existingId);
          if (existing) {
            await putItem('flashcards', { ...existing, front, back, citation });
            showToast('Flashcard berhasil diperbarui.', 'success');
          }
        } else {
          const now = Date.now();
          await putItem('flashcards', {
            id: generateId('fc'),
            documentId: activeDoc ? activeDoc.id : '',
            subjectId: activeDoc ? activeDoc.subjectId : 'general',
            front,
            back,
            citation,
            repetitions: 0,
            intervalDays: 0,
            easeFactor: 2.5,
            dueAt: now,
            createdAt: now
          });
          showToast('Flashcard manual berhasil ditambahkan.', 'success');
        }

        closeModal('flashcardModal');
        await deps.refreshFlashcards();
      });
    }

    if (container) {
      container.addEventListener('click', async (event) => {
        const scene = event.target.closest('#activeFlashcardScene');
        if (scene) {
          flipActiveCard();
          return;
        }

        const rateBtn = event.target.closest('[data-fc-rate]');
        if (rateBtn) {
          await rateCurrentCard(rateBtn.getAttribute('data-fc-rate'));
          return;
        }

        const editBtn = event.target.closest('[data-fc-edit]');
        if (editBtn) {
          const card = deps.getFlashcards().find((c) => c.id === editBtn.getAttribute('data-fc-edit'));
          if (card) openManualModal(card);
          return;
        }

        const delBtn = event.target.closest('[data-fc-delete]');
        if (delBtn) {
          const id = delBtn.getAttribute('data-fc-delete');
          const ok = await confirmAction({
            title: 'Hapus Flashcard?',
            message: 'Kartu ini beserta riwayat jadwal SM-2 miliknya akan dihapus permanen.',
            confirmLabel: 'Hapus Kartu',
            danger: true
          });
          if (!ok) return;
          await deleteItem('flashcards', id);
          studyQueue = studyQueue.filter((qId) => qId !== id);
          isFlipped = false;
          await deps.refreshFlashcards();
          showToast('Flashcard dihapus.');
          return;
        }

        const actBtn = event.target.closest('[data-fc-action]');
        if (!actBtn) return;
        const action = actBtn.getAttribute('data-fc-action');

        if (action === 'flip') {
          flipActiveCard();
        } else if (action === 'extract' || action === 'retry-extract') {
          await extractFromActiveDoc();
        } else if (action === 'dismiss-error') {
          viewState = 'idle';
          renderFlashcardsView();
        } else if (action === 'open-add') {
          openManualModal(null);
        } else if (action === 'study-all') {
          showAllMode = true;
          isFlipped = false;
          studyQueue = [];
          renderFlashcardsView();
        } else if (action === 'study-due') {
          showAllMode = false;
          isFlipped = false;
          studyQueue = [];
          renderFlashcardsView();
        }
      });

      container.addEventListener('keydown', (event) => {
        if (event.target.id === 'activeFlashcardScene' && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          flipActiveCard();
        }
      });
    }
  }

  bindEvents();

  return {
    renderFlashcardsView,
    extractFromActiveDoc,
    flipActiveCard,
    resetSessionScope: () => {
      studyQueue = [];
      isFlipped = false;
      showAllMode = false;
    }
  };
}