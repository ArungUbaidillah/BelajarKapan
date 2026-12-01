/* ==========================================================================
   BELAJAR KAPAN: CUSTOM SMOKED LIQUID GLASS PDF & PREVIEW VIEWER ENGINE
   - HiDPI PDF.js 3.11.174 Continuous Scroll + IntersectionObserver Lazy Render
   - Instant Smooth Jump-to-Page + Active Ocean-Cyan Rim Pulse (1.45s)
   - Smart File Matcher untuk Mode Belajar & Mode Persiapan Ujian (Kisi-Kisi)
   - Draggable Split Resizer (35% - 68%) dengan 0ms drag latency + Keyboard A11y
   - Zero Dead End: Image Viewer dengan Zoom + Structured Text Fallback &
     Tombol "Muat File PDF Lokal" untuk dokumen lintas perangkat
   - Pembersihan Memori Canvas & ObjectURL Aman Setelah Animasi Tutup Selesai
   ========================================================================== */

import { getLocalBlob, putItem } from './db.js';
import { openPdfDocumentWithCMap } from './file-parser.js';
import { escapeHtml, normalizeForMatch } from './renderer.js';
import { showToast } from './ui.js';

const MIN_SPLIT_PCT = 35;
const MAX_SPLIT_PCT = 68;
const DEFAULT_SPLIT_PCT = 50;

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 0.15;

const CLOSE_CLEANUP_DELAY_MS = 400;
const LAZY_BUFFER_PAGES = 2;

function decodeEntities(text) {
  const raw = String(text || '');
  if (!raw || !raw.includes('&')) return raw;
  const textarea = document.createElement('textarea');
  textarea.innerHTML = raw;
  return textarea.value;
}

function stripFileExtension(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}

function normalizeFileKey(name) {
  return normalizeForMatch(stripFileExtension(decodeEntities(name)));
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function isMobileViewport() {
  return window.innerWidth < 900;
}

export function createPdfViewerController(deps = {}) {
  const splitShell = document.getElementById('stageSplitShell');
  const panePreview = document.getElementById('stagePanePreview');
  const resizerEl = document.getElementById('stageSplitResizer');
  const previewBackdrop = document.getElementById('previewBackdrop');

  const toolbarIconEl = document.getElementById('pdfToolbarIcon');
  const titleEl = document.getElementById('pdfViewerTitle');
  const pagePillEl = document.getElementById('pdfViewerPagePill');
  const closeBtn = document.getElementById('btnCloseSplitPreview');

  const controlsBarEl = document.getElementById('pdfViewerControls');
  const navGroupEl = document.getElementById('pdfNavGroup');
  const prevBtn = document.getElementById('btnPdfSplitPrev');
  const pageJumpInput = document.getElementById('pdfPageJumpInput');
  const pageTotalLabel = document.getElementById('pdfPageTotalLabel');
  const nextBtn = document.getElementById('btnPdfSplitNext');

  const zoomGroupEl = document.getElementById('pdfZoomGroup');
  const zoomOutBtn = document.getElementById('btnPdfZoomOut');
  const zoomFitBtn = document.getElementById('btnPdfZoomFit');
  const zoomInBtn = document.getElementById('btnPdfZoomIn');

  const bannerEl = document.getElementById('pdfViewerBanner');
  const bannerTextEl = document.getElementById('pdfViewerBannerText');
  const relinkBtn = document.getElementById('btnPdfRelinkLocal');
  const relinkInput = document.getElementById('pdfRelinkFileInput');

  const viewportEl = document.getElementById('pdfViewerViewport');

  let openState = false;
  let splitLeftPct = DEFAULT_SPLIT_PCT;
  let closeTimerId = null;
  let resizeDebounceId = null;
  let scrollRafId = null;
  let loadToken = 0;

  let activeSession = {
    key: '',
    kind: 'none', // 'pdf' | 'image' | 'text' | 'none'
    record: null,
    blobPrefix: 'documents',
    fileName: '',
    mode: 'study',
    pageCount: 1,
    currentPage: 1,
    zoomMode: 'fit', // 'fit' | 'manual'
    zoomScale: 1,
    fitBaseScale: 1,
    pdfDoc: null,
    pageBaseSizes: new Map(),
    renderedPages: new Set(),
    renderingTasks: new Map(),
    intersectionObserver: null,
    imageObjectUrl: '',
    imageNaturalWidth: 0,
    textBlocks: []
  };

  let activeCitationButton = null;
  let viewportResizeObserver = null;

  /* ========================================================================
     ACTIVE CITATION HIGHLIGHTING
     ======================================================================== */
  function clearActiveCitationHighlight() {
    if (activeCitationButton) {
      activeCitationButton.classList.remove('is-active-citation');
      activeCitationButton = null;
    }
    document.querySelectorAll('.citation-badge.is-active-citation').forEach((el) => {
      el.classList.remove('is-active-citation');
    });
  }

  function highlightActiveCitation(triggerEl = null) {
    clearActiveCitationHighlight();
    if (triggerEl && triggerEl.classList?.contains('citation-badge')) {
      triggerEl.classList.add('is-active-citation');
      activeCitationButton = triggerEl;
    }
  }

  /* ========================================================================
     MEMORY CLEANUP (CANVAS, PDF.JS WORKER, OBSERVERS, OBJECT URLS)
     ======================================================================== */
  function cancelAllRenderTasks() {
    activeSession.renderingTasks.forEach((task) => {
      try {
        task?.cancel?.();
      } catch {
        // Abaikan error pembatalan task PDF.js
      }
    });
    activeSession.renderingTasks.clear();
  }

  function clearViewportCanvases() {
    if (!viewportEl) return;
    viewportEl.querySelectorAll('canvas').forEach((canvas) => {
      canvas.width = 0;
      canvas.height = 0;
    });
    viewportEl.innerHTML = '';
  }

  function releaseCurrentMedia() {
    cancelAllRenderTasks();

    if (activeSession.intersectionObserver) {
      activeSession.intersectionObserver.disconnect();
      activeSession.intersectionObserver = null;
    }

    if (activeSession.imageObjectUrl) {
      URL.revokeObjectURL(activeSession.imageObjectUrl);
      activeSession.imageObjectUrl = '';
    }

    if (activeSession.pdfDoc) {
      try {
        activeSession.pdfDoc.destroy();
      } catch {
        // Abaikan jika sudah tertutup
      }
      activeSession.pdfDoc = null;
    }

    activeSession.pageBaseSizes.clear();
    activeSession.renderedPages.clear();
    activeSession.textBlocks = [];
    clearViewportCanvases();
  }

  function resetSessionState() {
    releaseCurrentMedia();
    activeSession.key = '';
    activeSession.kind = 'none';
    activeSession.record = null;
    activeSession.fileName = '';
    activeSession.pageCount = 1;
    activeSession.currentPage = 1;
    activeSession.zoomMode = 'fit';
    activeSession.zoomScale = 1;
    activeSession.fitBaseScale = 1;
    activeSession.imageNaturalWidth = 0;
  }

  /* ========================================================================
     TOOLBAR & BANNER UI HELPERS
     ======================================================================== */
  function updateToolbarHeader({ title, icon = 'picture_as_pdf', pillText = '' }) {
    const cleanTitle = decodeEntities(title || 'Pratinjau Dokumen');
    if (titleEl) {
      titleEl.textContent = cleanTitle;
      titleEl.title = cleanTitle;
    }
    if (toolbarIconEl) {
      toolbarIconEl.textContent = icon;
    }
    if (pagePillEl && pillText) {
      pagePillEl.textContent = pillText;
    }
  }

  function updatePageIndicators(pageNum, totalPages) {
    const safeTotal = Math.max(1, Number(totalPages) || 1);
    const safePage = clamp(Number(pageNum) || 1, 1, safeTotal);
    activeSession.currentPage = safePage;
    activeSession.pageCount = safeTotal;

    if (pagePillEl) {
      if (activeSession.kind === 'image') {
        pagePillEl.textContent = 'Gambar';
      } else {
        pagePillEl.textContent = `Hal. ${safePage} / ${safeTotal}`;
      }
    }

    if (pageJumpInput) {
      pageJumpInput.max = String(safeTotal);
      if (document.activeElement !== pageJumpInput) {
        pageJumpInput.value = String(safePage);
      }
    }

    if (pageTotalLabel) {
      pageTotalLabel.textContent = `/ ${safeTotal}`;
    }

    if (prevBtn) prevBtn.disabled = safePage <= 1;
    if (nextBtn) nextBtn.disabled = safePage >= safeTotal;
  }

  function updateZoomLabel() {
    if (!zoomFitBtn) return;
    if (activeSession.zoomMode === 'fit') {
      zoomFitBtn.textContent = 'Fit';
    } else {
      zoomFitBtn.textContent = `${Math.round(activeSession.zoomScale * 100)}%`;
    }
    if (zoomOutBtn) zoomOutBtn.disabled = activeSession.zoomScale <= MIN_ZOOM + 0.01;
    if (zoomInBtn) zoomInBtn.disabled = activeSession.zoomScale >= MAX_ZOOM - 0.01;
  }

  function setToolbarVisibility({ showNav = true, showZoom = true }) {
    if (navGroupEl) navGroupEl.hidden = !showNav;
    if (zoomGroupEl) zoomGroupEl.hidden = !showZoom;
    if (controlsBarEl) controlsBarEl.hidden = !showNav && !showZoom;
  }

  function setBanner({ visible = false, text = '', showRelink = false, accept = '.pdf' }) {
    if (!bannerEl) return;
    bannerEl.hidden = !visible;
    if (bannerTextEl && text) {
      bannerTextEl.textContent = text;
    }
    if (relinkBtn) {
      relinkBtn.hidden = !showRelink;
    }
    if (relinkInput && accept) {
      relinkInput.accept = accept;
    }
  }

  /* ========================================================================
     SMART FILE MATCHER (MODE BELAJAR & MODE PERSIAPAN UJIAN)
     ======================================================================== */
  function scoreCandidateName(targetRaw, candidateRaw) {
    const targetClean = decodeEntities(targetRaw || '').trim().toLowerCase();
    const candClean = decodeEntities(candidateRaw || '').trim().toLowerCase();
    if (!targetClean || !candClean) return 0;

    if (targetClean === candClean) return 1000;

    const targetNorm = normalizeFileKey(targetRaw);
    const candNorm = normalizeFileKey(candidateRaw);
    if (!targetNorm || !candNorm) return 0;

    if (targetNorm === candNorm) return 900;

    let score = 0;
    if (candNorm.includes(targetNorm)) {
      score = Math.max(score, 620 + Math.min(200, targetNorm.length * 4));
    } else if (targetNorm.includes(candNorm)) {
      score = Math.max(score, 560 + Math.min(200, candNorm.length * 4));
    }

    const targetTokens = targetNorm.split(' ').filter((w) => w.length > 1);
    const candTokens = new Set(candNorm.split(' ').filter((w) => w.length > 1));
    if (targetTokens.length > 0 && candTokens.size > 0) {
      let matched = 0;
      targetTokens.forEach((tok) => {
        if (candTokens.has(tok)) matched += 1;
      });
      if (matched > 0) {
        const ratio = matched / Math.max(targetTokens.length, candTokens.size);
        score = Math.max(score, Math.round(ratio * 480 + matched * 20));
      }
    }

    return score;
  }

  function findBestCandidate(candidates, sourceId, fileName) {
    if (!candidates.length) return null;

    if (sourceId) {
      const exactId = candidates.find((c) => c.record?.id === sourceId);
      if (exactId) return exactId;
    }

    if (fileName && String(fileName).trim()) {
      let best = null;
      let bestScore = 0;
      candidates.forEach((cand) => {
        const scoreA = scoreCandidateName(fileName, cand.record?.fileName || '');
        const scoreB = scoreCandidateName(fileName, cand.record?.title || '');
        const score = Math.max(scoreA, scoreB);
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      });
      if (best && bestScore >= 120) {
        return best;
      }
    }

    return null;
  }

  function resolveTargetDocument({ sourceId = '', fileName = '', mode = '' }) {
    const activeMode = mode || deps.getAppMode?.() || 'study';
    const cleanFileName = decodeEntities(fileName || '').trim();

    if (activeMode === 'exam-prep') {
      const pack = deps.getActiveExamPack?.();
      const examCandidates = [];

      if (pack) {
        const sources = deps.getExamSourcesForPack?.(pack.id) || [];
        sources.forEach((src) => {
          examCandidates.push({
            record: src,
            blobPrefix: 'examSources',
            blobKey: `examSources:${src.id}`
          });
        });

        if (pack.kisiFile) {
          examCandidates.push({
            record: {
              ...pack.kisiFile,
              id: pack.id,
              title: pack.kisiFile.title || pack.kisiFile.fileName || `Kisi-Kisi ${pack.title}`
            },
            blobPrefix: 'kisi',
            blobKey: `kisi:${pack.id}`,
            parentPack: pack
          });
        }
      }

      const matchedExam = findBestCandidate(examCandidates, sourceId, cleanFileName);
      if (matchedExam) return matchedExam;

      // Fallback cek seluruh dokumen belajar jika siswa merujuk dokumen umum dari chat
      const studyDocs = (deps.getDocuments?.() || []).map((doc) => ({
        record: doc,
        blobPrefix: 'documents',
        blobKey: `documents:${doc.id}`
      }));
      const matchedStudy = findBestCandidate(studyDocs, sourceId, cleanFileName);
      if (matchedStudy) return matchedStudy;

      return examCandidates[0] || null;
    }

    // Mode Belajar
    const activeDoc = deps.getActiveDoc?.();
    const allDocs = (deps.getDocuments?.() || []).map((doc) => ({
      record: doc,
      blobPrefix: 'documents',
      blobKey: `documents:${doc.id}`
    }));

    if (sourceId || cleanFileName) {
      const matched = findBestCandidate(allDocs, sourceId, cleanFileName);
      if (matched) return matched;
    }

    if (activeDoc) {
      return {
        record: activeDoc,
        blobPrefix: 'documents',
        blobKey: `documents:${activeDoc.id}`
      };
    }

    return allDocs[0] || null;
  }

  async function resolveLocalBlobForCandidate(candidate) {
    if (!candidate || !candidate.record) return null;
    if (candidate.record.fileBlob instanceof Blob) {
      return candidate.record.fileBlob;
    }

    const keysToTry = [candidate.blobKey];
    if (candidate.record.id) {
      keysToTry.push(`${candidate.blobPrefix}:${candidate.record.id}`);
    }

    for (const key of [...new Set(keysToTry.filter(Boolean))]) {
      try {
        const blob = await getLocalBlob(key);
        if (blob instanceof Blob) {
          candidate.record.fileBlob = blob;
          return blob;
        }
      } catch {
        // Lanjut coba key berikutnya
      }
    }

    return null;
  }

  /* ========================================================================
     SPLIT-VIEW OPEN / CLOSE TRANSITIONS & DRAGGABLE RESIZER
     ======================================================================== */
  function applySplitRatio(pct) {
    splitLeftPct = clamp(Math.round(pct * 10) / 10, MIN_SPLIT_PCT, MAX_SPLIT_PCT);
    if (splitShell) {
      splitShell.style.setProperty('--split-left', `${splitLeftPct}%`);
    }
    if (resizerEl) {
      resizerEl.setAttribute('aria-valuenow', String(Math.round(splitLeftPct)));
    }
  }

  function openSplitContainer() {
    window.clearTimeout(closeTimerId);
    closeTimerId = null;

    if (!openState) {
      openState = true;
      applySplitRatio(splitLeftPct);
      splitShell?.classList.add('is-split-open');
      panePreview?.setAttribute('aria-hidden', 'false');

      if (isMobileViewport() && previewBackdrop) {
        previewBackdrop.hidden = false;
      }

      deps.onSplitStateChange?.(true);
    }
  }

  function closeSplitPreview() {
    if (!openState) return;
    openState = false;

    splitShell?.classList.remove('is-split-open');
    splitShell?.classList.remove('is-resizing');
    panePreview?.setAttribute('aria-hidden', 'true');
    if (previewBackdrop) previewBackdrop.hidden = true;

    clearActiveCitationHighlight();
    deps.onSplitStateChange?.(false);

    // Tunggu transisi tutup 380ms selesai agar canvas tidak berkedip kosong saat meluncur keluar
    window.clearTimeout(closeTimerId);
    closeTimerId = window.setTimeout(() => {
      if (!openState) {
        loadToken += 1;
        resetSessionState();
      }
    }, CLOSE_CLEANUP_DELAY_MS);
  }

  function initResizerDrag() {
    if (!resizerEl || !splitShell) return;

    let dragging = false;

    const updateFromClientX = (clientX) => {
      const rect = splitShell.getBoundingClientRect();
      if (!rect.width) return;
      const rawPct = ((clientX - rect.left) / rect.width) * 100;
      applySplitRatio(rawPct);
    };

    const onPointerMove = (event) => {
      if (!dragging) return;
      event.preventDefault();
      updateFromClientX(event.clientX);
    };

    const stopDragging = (event) => {
      if (!dragging) return;
      dragging = false;
      splitShell.classList.remove('is-resizing');
      try {
        resizerEl.releasePointerCapture(event.pointerId);
      } catch {
        // Abaikan jika pointer sudah lepas
      }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', stopDragging);
      window.removeEventListener('pointercancel', stopDragging);

      scheduleViewportRefit();
    };

    resizerEl.addEventListener('pointerdown', (event) => {
      if (!openState || isMobileViewport()) return;
      event.preventDefault();
      dragging = true;
      splitShell.classList.add('is-resizing');
      try {
        resizerEl.setPointerCapture(event.pointerId);
      } catch {
        // Abaikan jika tidak didukung
      }
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', stopDragging);
      window.addEventListener('pointercancel', stopDragging);
    });

    resizerEl.addEventListener('keydown', (event) => {
      if (!openState || isMobileViewport()) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        applySplitRatio(splitLeftPct - 3);
        scheduleViewportRefit();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        applySplitRatio(splitLeftPct + 3);
        scheduleViewportRefit();
      } else if (event.key === 'Home') {
        event.preventDefault();
        applySplitRatio(MIN_SPLIT_PCT);
        scheduleViewportRefit();
      } else if (event.key === 'End') {
        event.preventDefault();
        applySplitRatio(MAX_SPLIT_PCT);
        scheduleViewportRefit();
      }
    });
  }

  /* ========================================================================
     PDF.JS CONTINUOUS LAZY RENDERER (HIDPI + SMOOTH JUMP + PULSE)
     ======================================================================== */
  function computeAvailablePdfWidth() {
    if (!viewportEl) return 560;
    const width = viewportEl.clientWidth;
    // Jika dipanggil tepat saat grid baru mulai membuka, estimasi lebar target pane kanan
    if (width < 220 && splitShell && !isMobileViewport()) {
      const shellW = splitShell.getBoundingClientRect().width || window.innerWidth * 0.72;
      return Math.max(280, Math.round(shellW * ((100 - splitLeftPct) / 100) - 34));
    }
    return Math.max(240, Math.round(width - 32));
  }

  function getEffectivePdfScale(pageBaseWidth) {
    const safeWidth = Math.max(100, pageBaseWidth || 595);
    const availableW = computeAvailablePdfWidth();
    const fitScale = clamp(availableW / safeWidth, 0.35, 2.5);
    activeSession.fitBaseScale = fitScale;

    if (activeSession.zoomMode === 'fit') {
      activeSession.zoomScale = 1;
      return fitScale;
    }
    return fitScale * activeSession.zoomScale;
  }

  function applyFrameDimensions(frameEl, pageNum) {
    const base = activeSession.pageBaseSizes.get(pageNum) || activeSession.pageBaseSizes.get(1) || { width: 595, height: 842 };
    const scale = getEffectivePdfScale(base.width);
    const cssWidth = Math.max(160, Math.round(base.width * scale));
    const cssHeight = Math.max(160, Math.round(base.height * scale));
    frameEl.style.width = `${cssWidth}px`;
    frameEl.style.height = `${cssHeight}px`;
    return { scale, cssWidth, cssHeight };
  }

  function triggerTargetPulse(element) {
    if (!element) return;
    element.classList.remove('is-target-pulse');
    void element.offsetWidth;
    element.classList.add('is-target-pulse');
    window.setTimeout(() => {
      element.classList.remove('is-target-pulse');
    }, 1500);
  }

  async function renderSinglePdfPage(pageNum, token) {
    if (token !== loadToken || activeSession.kind !== 'pdf' || !activeSession.pdfDoc) return;
    if (activeSession.renderedPages.has(pageNum) || activeSession.renderingTasks.has(pageNum)) return;

    const frameEl = viewportEl?.querySelector(`.pdf-page-frame[data-pdf-page="${pageNum}"]`);
    if (!frameEl) return;

    try {
      const page = await activeSession.pdfDoc.getPage(pageNum);
      if (token !== loadToken || !activeSession.pdfDoc) return;

      const baseVp = page.getViewport({ scale: 1 });
      activeSession.pageBaseSizes.set(pageNum, { width: baseVp.width, height: baseVp.height });

      const { scale, cssWidth, cssHeight } = applyFrameDimensions(frameEl, pageNum);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-page-canvas';
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = `${cssWidth}px`;
      canvas.style.height = `${cssHeight}px`;

      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, viewport.width, viewport.height);

      const renderTask = page.render({ canvasContext: ctx, viewport });
      activeSession.renderingTasks.set(pageNum, renderTask);

      await renderTask.promise;
      activeSession.renderingTasks.delete(pageNum);

      if (token !== loadToken) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      const oldCanvas = frameEl.querySelector('canvas');
      if (oldCanvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        oldCanvas.remove();
      }
      frameEl.querySelector('.pdf-page-skeleton')?.remove();
      frameEl.appendChild(canvas);
      activeSession.renderedPages.add(pageNum);
    } catch (err) {
      activeSession.renderingTasks.delete(pageNum);
      if (err?.name === 'RenderingCancelledException') return;
    }
  }

  function renderPageNeighborhood(centerPage, token) {
    if (token !== loadToken || activeSession.kind !== 'pdf') return;
    const total = activeSession.pageCount;
    const start = Math.max(1, centerPage - LAZY_BUFFER_PAGES);
    const end = Math.min(total, centerPage + LAZY_BUFFER_PAGES);

    // Prioritaskan halaman target dulu, lalu ±2 tetangganya
    renderSinglePdfPage(centerPage, token);
    for (let offset = 1; offset <= LAZY_BUFFER_PAGES; offset += 1) {
      if (centerPage + offset <= end) renderSinglePdfPage(centerPage + offset, token);
      if (centerPage - offset >= start) renderSinglePdfPage(centerPage - offset, token);
    }
  }

  function jumpToPdfPage(targetPage, options = {}) {
    const { smooth = true, pulse = true } = options;
    const safePage = clamp(Number(targetPage) || 1, 1, activeSession.pageCount);
    updatePageIndicators(safePage, activeSession.pageCount);

    if (activeSession.kind === 'pdf') {
      const frameEl = viewportEl?.querySelector(`.pdf-page-frame[data-pdf-page="${safePage}"]`);
      if (frameEl && viewportEl) {
        const targetTop = Math.max(0, frameEl.offsetTop - 12);
        viewportEl.scrollTo({
          top: targetTop,
          behavior: smooth ? 'smooth' : 'auto'
        });
        renderPageNeighborhood(safePage, loadToken);
        if (pulse) {
          window.setTimeout(() => triggerTargetPulse(frameEl), smooth ? 180 : 30);
        }
      }
      return;
    }

    if (activeSession.kind === 'text') {
      const blocks = Array.from(viewportEl?.querySelectorAll('.pdf-text-block') || []);
      if (!blocks.length) return;

      let targetEl = blocks.find((b) => Number(b.getAttribute('data-block-page')) === safePage);
      if (!targetEl) {
        targetEl = blocks[clamp(safePage - 1, 0, blocks.length - 1)];
      }
      if (targetEl && viewportEl) {
        const targetTop = Math.max(0, targetEl.offsetTop - 12);
        viewportEl.scrollTo({
          top: targetTop,
          behavior: smooth ? 'smooth' : 'auto'
        });
        if (pulse) {
          window.setTimeout(() => triggerTargetPulse(targetEl), smooth ? 160 : 30);
        }
      }
    }
  }

  function syncCurrentPageFromScroll() {
    if (!viewportEl || !openState) return;
    if (activeSession.kind !== 'pdf' && activeSession.kind !== 'text') return;

    const selector = activeSession.kind === 'pdf' ? '.pdf-page-frame' : '.pdf-text-block';
    const items = Array.from(viewportEl.querySelectorAll(selector));
    if (!items.length) return;

    const viewportMid = viewportEl.scrollTop + viewportEl.clientHeight * 0.34;
    let bestPage = activeSession.currentPage;
    let bestDist = Infinity;

    items.forEach((el, idx) => {
      const top = el.offsetTop;
      const bottom = top + el.offsetHeight;
      const pNum = Number(
        el.getAttribute(activeSession.kind === 'pdf' ? 'data-pdf-page' : 'data-block-page') || idx + 1
      );

      if (viewportMid >= top && viewportMid <= bottom) {
        bestDist = -1;
        bestPage = pNum;
      } else if (bestDist >= 0) {
        const dist = Math.abs(top - viewportMid);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = pNum;
        }
      }
    });

    if (bestPage !== activeSession.currentPage) {
      updatePageIndicators(bestPage, activeSession.pageCount);
    }
  }

  async function mountPdfBlob(blob, targetPage, token) {
    if (!viewportEl) return;

    if (typeof window === 'undefined' || !window.pdfjsLib) {
      throw new Error('Pustaka PDF.js belum termuat. Segarkan halaman lalu coba lagi.');
    }

    viewportEl.innerHTML = `
      <div class="state-card state-card-compact" style="margin: 24px auto; max-width: 340px;">
        <div class="loading-spinner" role="status" aria-label="Memuat halaman PDF"></div>
        <p class="state-desc">Menyiapkan halaman PDF tajam...</p>
      </div>
    `;

    const buffer = await blob.arrayBuffer();
    if (token !== loadToken) return;

    const pdfDoc = await openPdfDocumentWithCMap(buffer);
    if (token !== loadToken) {
      try {
        pdfDoc.destroy();
      } catch {
        // Abaikan
      }
      return;
    }

    const totalPages = pdfDoc.numPages || 1;
    const safeTarget = clamp(Number(targetPage) || 1, 1, totalPages);

    const firstPage = await pdfDoc.getPage(1);
    if (token !== loadToken) {
      try {
        pdfDoc.destroy();
      } catch {
        // Abaikan
      }
      return;
    }
    const baseVp = firstPage.getViewport({ scale: 1 });

    activeSession.kind = 'pdf';
    activeSession.pdfDoc = pdfDoc;
    activeSession.pageCount = totalPages;
    activeSession.currentPage = safeTarget;
    activeSession.pageBaseSizes.clear();
    activeSession.pageBaseSizes.set(1, { width: baseVp.width, height: baseVp.height });
    activeSession.renderedPages.clear();

    setToolbarVisibility({ showNav: true, showZoom: true });
    setBanner({ visible: false });
    updatePageIndicators(safeTarget, totalPages);
    updateZoomLabel();

    const stack = document.createElement('div');
    stack.className = 'pdf-pages-stack';

    for (let p = 1; p <= totalPages; p += 1) {
      const frame = document.createElement('div');
      frame.className = 'pdf-page-frame';
      frame.setAttribute('data-pdf-page', String(p));
      applyFrameDimensions(frame, p);

      frame.innerHTML = `
        <span class="pdf-page-label">Hal. ${p}</span>
        <div class="pdf-page-skeleton">Memuat Hal. ${p}...</div>
      `;
      stack.appendChild(frame);
    }

    viewportEl.innerHTML = '';
    viewportEl.appendChild(stack);

    if ('IntersectionObserver' in window) {
      activeSession.intersectionObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            const pNum = Number(entry.target.getAttribute('data-pdf-page') || 1);
            renderPageNeighborhood(pNum, token);
          });
        },
        {
          root: viewportEl,
          rootMargin: '600px 0px',
          threshold: 0.01
        }
      );

      stack.querySelectorAll('.pdf-page-frame').forEach((frame) => {
        activeSession.intersectionObserver.observe(frame);
      });
    }

    // Lompat instan ke halaman tujuan saat awal buka, lalu nyalakan pulse border
    jumpToPdfPage(safeTarget, { smooth: false, pulse: true });

    // Setelah transisi split 440ms selesai, sesuaikan lebar bila mode Fit berubah signifikan
    window.setTimeout(() => {
      if (token === loadToken && openState && activeSession.kind === 'pdf' && activeSession.zoomMode === 'fit') {
        const currentPage = activeSession.currentPage;
        refitOpenPdfPages(currentPage);
      }
    }, 460);
  }

  function refitOpenPdfPages(anchorPage = activeSession.currentPage) {
    if (activeSession.kind !== 'pdf' || !activeSession.pdfDoc || !viewportEl) return;

    const frames = Array.from(viewportEl.querySelectorAll('.pdf-page-frame'));
    if (!frames.length) return;

    const sampleBase = activeSession.pageBaseSizes.get(1) || { width: 595, height: 842 };
    const prevWidth = parseFloat(frames[0].style.width) || 0;
    const nextWidth = Math.max(160, Math.round(sampleBase.width * getEffectivePdfScale(sampleBase.width)));

    // Hindari re-render ulang bila perbedaan lebar sangat kecil (< 6px)
    if (Math.abs(nextWidth - prevWidth) < 6 && activeSession.renderedPages.size > 0) {
      return;
    }

    cancelAllRenderTasks();
    activeSession.renderedPages.clear();

    frames.forEach((frame) => {
      const pNum = Number(frame.getAttribute('data-pdf-page') || 1);
      applyFrameDimensions(frame, pNum);
      const oldCanvas = frame.querySelector('canvas');
      if (oldCanvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        oldCanvas.remove();
      }
      if (!frame.querySelector('.pdf-page-skeleton')) {
        const skel = document.createElement('div');
        skel.className = 'pdf-page-skeleton';
        skel.textContent = `Memuat Hal. ${pNum}...`;
        frame.appendChild(skel);
      }
    });

    jumpToPdfPage(anchorPage, { smooth: false, pulse: false });
  }

  function scheduleViewportRefit() {
    window.clearTimeout(resizeDebounceId);
    resizeDebounceId = window.setTimeout(() => {
      if (!openState) return;
      if (activeSession.kind === 'pdf' && activeSession.zoomMode === 'fit') {
        refitOpenPdfPages(activeSession.currentPage);
      } else if (activeSession.kind === 'image' && activeSession.zoomMode === 'fit') {
        applyImageZoom();
      }
    }, 180);
  }

  /* ========================================================================
     IMAGE VIEWER (WITH ZOOM - / + / FIT)
     ======================================================================== */
  function applyImageZoom() {
    const imgEl = viewportEl?.querySelector('.pdf-image-stage img');
    if (!imgEl) return;

    const availW = computeAvailablePdfWidth();
    if (activeSession.zoomMode === 'fit') {
      imgEl.style.width = `${availW}px`;
      imgEl.style.maxWidth = '100%';
    } else {
      const baseW = Math.max(availW, Math.min(activeSession.imageNaturalWidth || availW, 1200));
      imgEl.style.maxWidth = 'none';
      imgEl.style.width = `${Math.round(baseW * activeSession.zoomScale)}px`;
    }
    updateZoomLabel();
  }

  function mountImageBlob(blob) {
    if (!viewportEl) return;
    const url = URL.createObjectURL(blob);
    activeSession.kind = 'image';
    activeSession.imageObjectUrl = url;
    activeSession.pageCount = 1;
    activeSession.currentPage = 1;
    activeSession.zoomMode = 'fit';
    activeSession.zoomScale = 1;

    setToolbarVisibility({ showNav: false, showZoom: true });
    setBanner({ visible: false });
    updatePageIndicators(1, 1);
    updateZoomLabel();

    viewportEl.innerHTML = `
      <div class="pdf-image-stage">
        <img src="${url}" alt="${escapeHtml(activeSession.fileName)}">
      </div>
    `;

    const imgEl = viewportEl.querySelector('img');
    if (imgEl) {
      imgEl.onload = () => {
        activeSession.imageNaturalWidth = imgEl.naturalWidth || 900;
        applyImageZoom();
      };
    }
  }

  /* ========================================================================
     STRUCTURED TEXT FALLBACK (DOCX / PPTX / TXT / CROSS-DEVICE PDF)
     ======================================================================== */
  function parseStructuredTextBlocks(rawText) {
    const clean = String(rawText || '').trim();
    if (!clean) return [];

    const markerRegex = /(?=\[(?:Hal\.|Halaman|Slide|Bagian|Gambar)[^\]]*\])/gi;
    const chunks = clean
      .split(markerRegex)
      .map((s) => s.trim())
      .filter(Boolean);

    const blocks = [];
    chunks.forEach((chunk, idx) => {
      const headerMatch = chunk.match(/^\[((?:Hal\.|Halaman|Slide|Bagian|Gambar)[^\]]*)\]\s*([\s\S]*)$/i);
      if (headerMatch) {
        const markerLabel = headerMatch[1].trim();
        const body = headerMatch[2].trim();
        const numMatch = markerLabel.match(/(\d+)/);
        blocks.push({
          page: numMatch ? Number(numMatch[1]) : idx + 1,
          marker: markerLabel,
          body: body || '(Halaman ini tidak memiliki teks digital)'
        });
      } else {
        blocks.push({
          page: idx + 1,
          marker: `Bagian ${idx + 1}`,
          body: chunk
        });
      }
    });

    return blocks;
  }

  function mountTextFallback(record, targetPage, missingLocalBinary = false) {
    if (!viewportEl) return;

    const blocks = parseStructuredTextBlocks(record?.extractedText || '');
    const totalBlocks = Math.max(1, blocks.length);
    const safeTarget = clamp(Number(targetPage) || 1, 1, totalBlocks);

    activeSession.kind = 'text';
    activeSession.textBlocks = blocks;
    activeSession.pageCount = totalBlocks;
    activeSession.currentPage = safeTarget;

    setToolbarVisibility({ showNav: blocks.length > 1, showZoom: false });
    updatePageIndicators(safeTarget, totalBlocks);

    const isPdfOrImage = record?.fileType === 'pdf' || record?.fileType === 'image';
    if (missingLocalBinary && isPdfOrImage) {
      setBanner({
        visible: true,
        text: 'File asli tersimpan lokal di perangkat tempat Anda mengunggah. Menampilkan catatan teks cloud untuk halaman yang dipilih.',
        showRelink: true,
        accept: record.fileType === 'pdf' ? '.pdf' : '.png,.jpg,.jpeg,.webp'
      });
    } else {
      setBanner({
        visible: true,
        text: `Menampilkan pratinjau teks terstruktur (${String(record?.fileType || 'dokumen').toUpperCase()}).`,
        showRelink: false
      });
    }

    if (!blocks.length) {
      viewportEl.innerHTML = `
        <div class="state-card state-card-compact" style="margin: 24px auto; max-width: 420px;">
          <span class="state-icon-wrap" aria-hidden="true">
            <span class="material-symbols-rounded">description</span>
          </span>
          <h3 class="state-title" style="font-size: 0.96rem;">Pratinjau Belum Tersedia di Perangkat Ini</h3>
          <p class="state-desc">Berkas asli belum tersimpan di perangkat ini dan teks ekstraksinya kosong. Klik "Muat File PDF Lokal" di atas untuk menautkan ulang berkas aslinya secara instan.</p>
        </div>
      `;
      return;
    }

    viewportEl.innerHTML = `
      <div class="pdf-text-fallback">
        ${blocks
          .map(
            (blk) => `
            <article class="pdf-text-block" data-block-page="${escapeHtml(String(blk.page))}">
              <span class="pdf-text-marker">${escapeHtml(blk.marker)}</span>
              <pre class="pdf-text-body">${escapeHtml(blk.body)}</pre>
            </article>
          `
          )
          .join('')}
      </div>
    `;

    jumpToPdfPage(safeTarget, { smooth: false, pulse: true });
  }

  /* ========================================================================
     PUBLIC OPEN ENTRYPOINT (MODE BELAJAR, KISI-KISI, TUTOR AI, & PRATINJAU)
     ======================================================================== */
  async function openSplitPreview(options = {}) {
    const {
      sourceId = '',
      fileName = '',
      page = null,
      mode = '',
      triggerEl = null
    } = options;

    const candidate = resolveTargetDocument({ sourceId, fileName, mode });
    if (!candidate || !candidate.record) {
      showToast('Dokumen sumber tidak ditemukan pada ruang kerja aktif.', 'error');
      return false;
    }

    const record = candidate.record;
    const displayName = record.fileName || record.title || fileName || 'Dokumen';
    const sessionKey = `${candidate.blobPrefix}:${record.id || displayName}`;
    const parsedPage = Number.parseInt(String(page || ''), 10);
    const hasExplicitPage = Number.isFinite(parsedPage) && parsedPage >= 1;

    highlightActiveCitation(triggerEl);

    // Jika dokumen yang sama persis sudah terbuka, cukup lompat mulus ke halaman tujuan tanpa reload
    if (openState && activeSession.key === sessionKey && activeSession.kind !== 'none') {
      if (hasExplicitPage) {
        jumpToPdfPage(parsedPage, { smooth: true, pulse: true });
      }
      return true;
    }

    const currentToken = ++loadToken;
    openSplitContainer();
    releaseCurrentMedia();

    activeSession.key = sessionKey;
    activeSession.record = record;
    activeSession.blobPrefix = candidate.blobPrefix;
    activeSession.fileName = displayName;
    activeSession.mode = mode || deps.getAppMode?.() || 'study';
    activeSession.zoomMode = 'fit';
    activeSession.zoomScale = 1;

    const targetPage = hasExplicitPage ? parsedPage : 1;
    const fileType = record.fileType || (displayName.toLowerCase().endsWith('.pdf') ? 'pdf' : 'text');

    updateToolbarHeader({
      title: displayName,
      icon: fileType === 'pdf' ? 'picture_as_pdf' : fileType === 'image' ? 'image' : 'description',
      pillText: fileType === 'image' ? 'Gambar' : `Hal. ${targetPage}`
    });

    const blob = await resolveLocalBlobForCandidate(candidate);
    if (currentToken !== loadToken) return false;

    if (fileType === 'pdf' && blob instanceof Blob) {
      try {
        await mountPdfBlob(blob, targetPage, currentToken);
        return true;
      } catch {
        if (currentToken !== loadToken) return false;
        mountTextFallback(record, targetPage, false);
        showToast('Gagal merender halaman PDF, dialihkan ke pratinjau teks.', 'error');
        return true;
      }
    }

    if (fileType === 'image' && blob instanceof Blob) {
      mountImageBlob(blob);
      return true;
    }

    mountTextFallback(record, targetPage, fileType === 'pdf' || fileType === 'image');
    return true;
  }

  /* ========================================================================
     RELINK LOCAL PDF / IMAGE FILE FOR CROSS-DEVICE SUPPORT
     ======================================================================== */
  async function handleLocalFileRelink(file) {
    if (!file || !activeSession.record) return;

    const record = activeSession.record;
    record.fileBlob = file;

    try {
      if (typeof deps.onLocalFileRelinked === 'function') {
        await deps.onLocalFileRelinked(record, file, activeSession.blobPrefix);
      } else if (activeSession.blobPrefix === 'documents' || activeSession.blobPrefix === 'examSources') {
        await putItem(activeSession.blobPrefix, record);
      }
    } catch {
      // Tetap tampilkan langsung dari memori meski penyimpanan lokal gagal
    }

    const currentToken = ++loadToken;
    const targetPage = activeSession.currentPage || 1;
    releaseCurrentMedia();

    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      await mountPdfBlob(file, targetPage, currentToken);
    } else {
      mountImageBlob(file);
    }
    showToast(`Berkas "${file.name}" berhasil ditautkan ke perangkat ini.`, 'success');
  }

  /* ========================================================================
     ZOOM & NAVIGATION EVENT HANDLERS
     ======================================================================== */
  function adjustZoom(delta) {
    if (activeSession.kind !== 'pdf' && activeSession.kind !== 'image') return;
    const base = activeSession.zoomMode === 'fit' ? 1 : activeSession.zoomScale;
    const next = clamp(Math.round((base + delta) * 100) / 100, MIN_ZOOM, MAX_ZOOM);
    activeSession.zoomMode = 'manual';
    activeSession.zoomScale = next;
    updateZoomLabel();

    if (activeSession.kind === 'pdf') {
      refitOpenPdfPages(activeSession.currentPage);
    } else if (activeSession.kind === 'image') {
      applyImageZoom();
    }
  }

  function resetZoomToFit() {
    if (activeSession.kind !== 'pdf' && activeSession.kind !== 'image') return;
    activeSession.zoomMode = 'fit';
    activeSession.zoomScale = 1;
    updateZoomLabel();

    if (activeSession.kind === 'pdf') {
      refitOpenPdfPages(activeSession.currentPage);
    } else if (activeSession.kind === 'image') {
      applyImageZoom();
    }
  }

  function bindEvents() {
    closeBtn?.addEventListener('click', closeSplitPreview);
    previewBackdrop?.addEventListener('click', closeSplitPreview);

    prevBtn?.addEventListener('click', () => {
      if (activeSession.currentPage > 1) {
        jumpToPdfPage(activeSession.currentPage - 1, { smooth: true, pulse: false });
      }
    });

    nextBtn?.addEventListener('click', () => {
      if (activeSession.currentPage < activeSession.pageCount) {
        jumpToPdfPage(activeSession.currentPage + 1, { smooth: true, pulse: false });
      }
    });

    const commitPageInput = () => {
      const val = Number.parseInt(pageJumpInput?.value || '', 10);
      if (Number.isFinite(val)) {
        jumpToPdfPage(val, { smooth: true, pulse: true });
      } else if (pageJumpInput) {
        pageJumpInput.value = String(activeSession.currentPage);
      }
    };

    pageJumpInput?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitPageInput();
        pageJumpInput.blur();
      }
    });
    pageJumpInput?.addEventListener('change', commitPageInput);

    zoomOutBtn?.addEventListener('click', () => adjustZoom(-ZOOM_STEP));
    zoomInBtn?.addEventListener('click', () => adjustZoom(ZOOM_STEP));
    zoomFitBtn?.addEventListener('click', resetZoomToFit);

    relinkBtn?.addEventListener('click', () => relinkInput?.click());
    relinkInput?.addEventListener('change', async () => {
      const file = relinkInput.files?.[0];
      relinkInput.value = '';
      if (file) await handleLocalFileRelink(file);
    });

    viewportEl?.addEventListener(
      'scroll',
      () => {
        if (scrollRafId) return;
        scrollRafId = window.requestAnimationFrame(() => {
          scrollRafId = null;
          syncCurrentPageFromScroll();
        });
      },
      { passive: true }
    );

    // Escape closes split preview (kecuali bila ada modal dialog yang sedang terbuka di atasnya)
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !openState) return;
      const hasOpenModal = Boolean(document.querySelector('.modal-overlay:not([hidden])'));
      if (hasOpenModal) return;
      event.preventDefault();
      closeSplitPreview();
    });

    if (viewportEl && 'ResizeObserver' in window) {
      viewportResizeObserver = new ResizeObserver(() => {
        if (openState) scheduleViewportRefit();
      });
      viewportResizeObserver.observe(viewportEl);
    }

    window.addEventListener('resize', () => {
      if (!openState) return;
      if (previewBackdrop) {
        previewBackdrop.hidden = !isMobileViewport();
      }
      scheduleViewportRefit();
    });

    initResizerDrag();
  }

  bindEvents();

  return {
    openSplitPreview,
    closeSplitPreview,
    isOpen: () => openState,
    getActiveState: () => ({
      open: openState,
      key: activeSession.key,
      fileName: activeSession.fileName,
      currentPage: activeSession.currentPage,
      pageCount: activeSession.pageCount
    }),
    highlightActiveCitation,
    clearActiveCitationHighlight,
    destroy: () => {
      window.clearTimeout(closeTimerId);
      window.clearTimeout(resizeDebounceId);
      if (scrollRafId) window.cancelAnimationFrame(scrollRafId);
      viewportResizeObserver?.disconnect();
      resetSessionState();
    }
  };
}