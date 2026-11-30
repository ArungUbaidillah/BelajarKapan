/* ==========================================================================
   BELAJAR KAPAN: EXAM PREPARATION & MULTI-DOCUMENT KISI-KISI CONTROLLER
   - Cloud Firestore Persistence (examPackages + examSources per uid)
   - 3-Stage Separate Scanning Pipeline (Extract Kisi -> Scan Per File -> Synthesize + Gap Check)
   - Smart Per-File Caching & Individual Retry Anti-429
   - Peta Kisi-Kisi (Apple Checkbox, Expand/Collapse, Highlight-to-Ask, Focused Drill)
   - Pinned Note Card (500ms Debounce Auto-Save + AI Context Injection)
   ========================================================================== */

import { generateId, putItem, deleteItem, deleteExamPackCascade } from './db.js';
import { parseUploadedFile, formatFileSize } from './file-parser.js';
import { escapeHtml, createRichFragmentHtml, enhanceRenderedContainer } from './renderer.js';
import {
  extractKisiKisiStructure,
  scanSingleSourceAgainstIndicators,
  synthesizeExamPackMap
} from './ai-agent.js';
import {
  openModal,
  closeModal,
  confirmAction,
  showToast,
  renderStateCard,
  renderProgressiveLoading
} from './ui.js';

const ACCEPT_ALL_DOCS = '.pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv';

export function createExamPrepController(deps) {
  const sidebarFilterEl = document.getElementById('examPackSubjectFilter');
  const sidebarListEl = document.getElementById('examPackList');
  const sidebarCountEl = document.getElementById('examPackCountBadge');
  const mapContainer = document.getElementById('examMapContainer');
  const sourcesContainer = document.getElementById('examSourcesContainer');

  const packForm = document.getElementById('examPackForm');
  const packModalTitle = document.getElementById('examPackModalTitle');
  const packEditIdInput = document.getElementById('examPackEditId');
  const packSubjectSelect = document.getElementById('examPackSubjectSelect');
  const packTitleInput = document.getElementById('examPackTitleInput');

  const indForm = document.getElementById('indicatorForm');
  const indModalTitle = document.getElementById('indicatorModalTitle');
  const indEditIdInput = document.getElementById('indicatorEditId');
  const indNomorInput = document.getElementById('indicatorNomorInput');
  const indBabInput = document.getElementById('indicatorBabInput');
  const indTextInput = document.getElementById('indicatorTextInput');
  const indLevelInput = document.getElementById('indicatorLevelInput');
  const indFormInput = document.getElementById('indicatorFormInput');
  const indKeywordsInput = document.getElementById('indicatorKeywordsInput');

  let subjectFilter = 'all';
  let activePackId = null;
  let gapFilter = 'all';
  let expandedIndicatorIds = new Set();
  let pinnedNoteOpen = true;
  let pinnedNoteDebounceId = null;

  let pipelineState = {
    running: false,
    stageLabel: '',
    detailLabel: '',
    currentIndex: 0,
    totalCount: 0,
    percent: 0,
    error: ''
  };

  function resetState() {
    window.clearTimeout(pinnedNoteDebounceId);
    pinnedNoteDebounceId = null;
    subjectFilter = 'all';
    activePackId = null;
    gapFilter = 'all';
    expandedIndicatorIds = new Set();
    pinnedNoteOpen = true;
    pipelineState = {
      running: false,
      stageLabel: '',
      detailLabel: '',
      currentIndex: 0,
      totalCount: 0,
      percent: 0,
      error: ''
    };
  }

  function clearActiveSelection() {
    activePackId = null;
  }

  function getPacks() {
    return deps.getExamPacks();
  }

  function getSourcesForPack(packId) {
    return deps
      .getExamSources()
      .filter((s) => s.examPackId === packId)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  function getActivePack() {
    const packs = getPacks();
    if (!packs.length) return null;
    const found = packs.find((p) => p.id === activePackId);
    if (found) return found;
    activePackId = packs[0].id;
    return packs[0];
  }

  function getActivePackForSubject(subjectId) {
    const packs = getPacks().filter(
      (p) => p.subjectId === subjectId && Array.isArray(p.indicators) && p.indicators.length > 0
    );
    if (!packs.length) return null;
    const active = packs.find((p) => p.id === activePackId);
    if (active) return active;
    return packs.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))[0];
  }

  function getSubjectName(subjectId) {
    const s = deps.getSubjects().find((sub) => sub.id === subjectId);
    return s ? s.name : 'Umum';
  }

  function computeReadiness(pack) {
    const indicators = Array.isArray(pack?.indicators) ? pack.indicators : [];
    const total = indicators.length;
    const mastered = indicators.filter((i) => i.mastered).length;
    const covered = indicators.filter((i) => i.coverageStatus === 'covered').length;
    const partial = indicators.filter((i) => i.coverageStatus === 'partial').length;
    const missing = indicators.filter((i) => !i.coverageStatus || i.coverageStatus === 'missing').length;
    const pct = total > 0 ? Math.round((mastered / total) * 100) : 0;
    return { total, mastered, covered, partial, missing, pct };
  }

  function getGapCount() {
    const pack = getActivePack();
    if (!pack) return 0;
    const stats = computeReadiness(pack);
    return stats.missing + stats.partial;
  }

  function getActivePackChatContext() {
    const pack = getActivePack();
    if (!pack) return '';
    const lines = [
      `Paket Ujian: ${pack.title} (Mata Pelajaran: ${getSubjectName(pack.subjectId)})`
    ];
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    if (indicators.length) {
      lines.push('Daftar Indikator Kisi-Kisi dan Rangkuman Hasil Pemetaan:');
      indicators.forEach((ind) => {
        lines.push(
          `\n[Indikator No. ${ind.nomor} | ${ind.bab} | Status: ${ind.coverageStatus || 'missing'} | Dikuasai: ${ind.mastered ? 'Ya' : 'Belum'}]\nIndikator: ${ind.indikator}`
        );
        if (ind.mappedSummary) {
          lines.push(`Materi Terpetakan:\n${ind.mappedSummary.slice(0, 900)}`);
        }
      });
    }
    return lines.join('\n');
  }

  /* ========================================================================
     SIDEBAR RENDERING (EXAM PACKS + MINIMALIST APPLE PROGRESS BAR)
     ======================================================================== */
  function renderSidebar() {
    if (sidebarFilterEl) {
      const subjects = deps.getSubjects();
      const options = ['<option value="all">Semua Mata Pelajaran</option>'];
      subjects.forEach((s) => {
        options.push(`<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`);
      });
      sidebarFilterEl.innerHTML = options.join('');
      sidebarFilterEl.value = subjects.some((s) => s.id === subjectFilter) ? subjectFilter : 'all';
    }

    const packs = getPacks()
      .filter((p) => subjectFilter === 'all' || p.subjectId === subjectFilter)
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    if (sidebarCountEl) sidebarCountEl.textContent = String(packs.length);
    if (!sidebarListEl) return;

    if (!packs.length) {
      sidebarListEl.innerHTML = `
        <div class="state-card state-card-compact">
          <p class="state-desc">Belum ada paket kisi-kisi ujian. Klik "Buat Paket Ujian Baru" untuk memulai.</p>
        </div>
      `;
      return;
    }

    const active = getActivePack();

    sidebarListEl.innerHTML = packs
      .map((pack) => {
        const stats = computeReadiness(pack);
        const sourcesCount = getSourcesForPack(pack.id).length;
        const isActive = active && active.id === pack.id;
        return `
          <div class="exam-pack-item ${isActive ? 'is-active' : ''}" role="listitem">
            <button type="button" class="exam-pack-main" data-select-exampack="${escapeHtml(pack.id)}" title="${escapeHtml(pack.title)}">
              <span class="exam-pack-title">${escapeHtml(pack.title)}</span>
              <span class="exam-pack-meta">${escapeHtml(getSubjectName(pack.subjectId))} | ${stats.total} indikator | ${sourcesCount} materi</span>
              <div class="exam-pack-progress-row">
                <div class="liquid-progress-track liquid-progress-track-sm" aria-hidden="true">
                  <div class="liquid-progress-fill" style="width: ${stats.pct}%"></div>
                </div>
                <span class="exam-pack-pct">${stats.pct}%</span>
              </div>
            </button>
            <div style="display: flex; flex-direction: column; gap: 2px;">
              <button type="button" class="icon-btn icon-btn-xs" data-edit-exampack="${escapeHtml(pack.id)}" aria-label="Edit paket ujian ${escapeHtml(pack.title)}">
                <span class="material-symbols-rounded" aria-hidden="true">edit</span>
              </button>
              <button type="button" class="icon-btn icon-btn-xs" data-delete-exampack="${escapeHtml(pack.id)}" aria-label="Hapus paket ujian ${escapeHtml(pack.title)}">
                <span class="material-symbols-rounded" aria-hidden="true">delete</span>
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /* ========================================================================
     VIEW 5: PETA KISI-KISI (APPLE PROGRESS BAR, PINNED NOTE & INDICATORS)
     ======================================================================== */
  function renderGapBadgeHtml(status) {
    if (status === 'covered') {
      return `<span class="gap-badge gap-covered"><span class="material-symbols-rounded" aria-hidden="true">check_circle</span>Lengkap</span>`;
    }
    if (status === 'partial') {
      return `<span class="gap-badge gap-partial"><span class="material-symbols-rounded" aria-hidden="true">pie_chart</span>Sebagian</span>`;
    }
    return `<span class="gap-badge gap-missing"><span class="material-symbols-rounded" aria-hidden="true">warning</span>Materi Belum Ada</span>`;
  }

  function renderMapView() {
    if (!mapContainer) return;
    const pack = getActivePack();

    if (!pack) {
      mapContainer.innerHTML = renderStateCard({
        icon: 'fact_check',
        title: 'Mulai Persiapan Ujian Berbasis Kisi-Kisi',
        desc: 'Buat Paket Ujian baru untuk mata pelajaran Anda, unggah 1 file kisi-kisi guru beserta banyak dokumen materi sekaligus, lalu AI akan memetakan rangkuman akurat per nomor kisi-kisi.',
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-exam-action="create-pack">Buat Paket Ujian Baru</button>`
      });
      return;
    }

    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    const stats = computeReadiness(pack);
    const noteText = String(pack.pinnedNote || '');

    const pinnedNoteHtml = `
      <div class="pinned-note-slot">
        <section class="pinned-note-card" aria-label="Catatan Kisi-Kisi Pribadi">
          <div class="pinned-note-header">
            <button type="button" class="pinned-note-toggle" data-exam-action="toggle-note" aria-expanded="${pinnedNoteOpen}">
              <span class="material-symbols-rounded" aria-hidden="true">push_pin</span>
              <span>Catatan Pribadi / Penekanan Guru (Otomatis Terhubung ke AI)</span>
            </button>
            <span class="pinned-note-status ${noteText ? 'is-saved' : ''}" id="examPinnedNoteStatus">${noteText ? 'Tersimpan' : 'Kosong'}</span>
          </div>
          <div class="pinned-note-body" ${pinnedNoteOpen ? '' : 'hidden'}>
            <label for="examPinnedNoteInput" class="sr-only">Catatan pribadi untuk paket ujian ini</label>
            <textarea id="examPinnedNoteInput" class="pinned-note-textarea" placeholder="Tulis bocoran atau penekanan guru di kelas (contoh: Perbandingan Tanam Paksa dan Politik Etis pasti keluar di esai, hafalkan tahun penting)...">${escapeHtml(noteText)}</textarea>
            <p class="pinned-note-hint">Tersimpan otomatis ke Cloud Firestore dan langsung dijadikan prioritas tinggi oleh Tutor AI dan generator Simulasi Ujian.</p>
          </div>
        </section>
      </div>
    `;

    if (pipelineState.running && indicators.length === 0) {
      mapContainer.innerHTML = `
        ${pinnedNoteHtml}
        ${renderProgressiveLoading({
          title: pipelineState.stageLabel || 'Memindai Kisi-Kisi Ujian',
          desc: pipelineState.detailLabel || 'AI sedang mengekstrak daftar indikator kisi-kisi secara terstruktur.',
          steps: ['Ekstraksi struktur kisi-kisi', 'Pemindaian tiap file materi', 'Sintesis peta & cek celah'],
          activeIndex: 0
        })}
      `;
      return;
    }

    if (indicators.length === 0) {
      mapContainer.innerHTML = `
        ${pinnedNoteHtml}
        ${renderStateCard({
          icon: 'upload_file',
          title: `Paket "${pack.title}" Belum Memiliki Indikator Kisi-Kisi`,
          desc: 'Unggah file Kisi-Kisi Ujian (PDF, DOCX, PPTX, foto tabel kisi-kisi, atau teks) bersama dokumen materi pendukung di tab Sumber & Celah, atau tambahkan indikator secara manual.',
          actionsHtml: `
            <button type="button" class="btn btn-primary btn-pill" data-exam-action="goto-sources">Unggah Kisi-Kisi &amp; Materi</button>
            <button type="button" class="btn btn-glass-subtle btn-pill" data-exam-action="add-indicator">Tambah Indikator Manual</button>
          `
        })}
      `;
      return;
    }

    const filteredIndicators = indicators.filter((ind) => {
      if (gapFilter === 'all') return true;
      return (ind.coverageStatus || 'missing') === gapFilter;
    });

    const cardsHtml = filteredIndicators
      .map((ind) => {
        const isExpanded = expandedIndicatorIds.has(ind.id);
        const sourcesBadges = Array.isArray(ind.sourceFiles) && ind.sourceFiles.length
          ? ind.sourceFiles.map((f) => `<span class="meta-chip">${escapeHtml(f)}</span>`).join('')
          : '';

        const bodyInnerHtml = ind.mappedSummary
          ? `<div class="indicator-prose rendered-md">${createRichFragmentHtml(ind.mappedSummary)}</div>`
          : `
            <div class="state-card state-card-compact">
              <p class="state-desc">Belum ada materi terpetakan untuk indikator nomor ${escapeHtml(ind.nomor)}. Unggah dokumen materi yang membahas bab "${escapeHtml(ind.bab)}" di tab Sumber &amp; Celah.</p>
              <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="goto-sources-upload">
                <span class="material-symbols-rounded" aria-hidden="true">upload_file</span>
                <span>Unggah Materi untuk Indikator Ini</span>
              </button>
            </div>
          `;

        return `
          <article class="indicator-card ${ind.mastered ? 'is-mastered' : ''} ${isExpanded ? 'is-expanded' : ''}" data-indicator-card="${escapeHtml(ind.id)}">
            <div class="indicator-card-header">
              <button type="button" class="liquid-checkbox ${ind.mastered ? 'is-checked' : ''}" data-toggle-mastered="${escapeHtml(ind.id)}" role="checkbox" aria-checked="${Boolean(ind.mastered)}" aria-label="Tandai indikator nomor ${escapeHtml(ind.nomor)} sebagai dikuasai">
                <svg viewBox="0 0 20 20" aria-hidden="true"><polyline points="4.5 10.5 8.5 14.5 15.5 6.5"></polyline></svg>
              </button>

              <button type="button" class="indicator-title-btn" data-toggle-expand="${escapeHtml(ind.id)}" aria-expanded="${isExpanded}">
                <div class="indicator-top-line">
                  <span class="indicator-num-badge">No. ${escapeHtml(ind.nomor)}</span>
                  <span class="meta-chip">${escapeHtml(ind.bab)}</span>
                  ${ind.levelKognitif ? `<span class="meta-chip meta-chip-accent">${escapeHtml(ind.levelKognitif)}</span>` : ''}
                  ${ind.bentukSoal ? `<span class="meta-chip">${escapeHtml(ind.bentukSoal)}</span>` : ''}
                  ${renderGapBadgeHtml(ind.coverageStatus || 'missing')}
                </div>
                <span class="indicator-text">${escapeHtml(ind.indikator)}</span>
              </button>

              <span class="material-symbols-rounded indicator-expand-icon" aria-hidden="true">expand_more</span>
            </div>

            <div class="indicator-body" ${isExpanded ? '' : 'hidden'}>
              <div class="indicator-body-inner">
                ${sourcesBadges ? `<div class="summary-meta-row" style="margin-bottom: 12px;">${sourcesBadges}</div>` : ''}
                ${bodyInnerHtml}
              </div>

              <div class="indicator-actions">
                <div class="toolbar-group">
                  <button type="button" class="btn btn-primary btn-pill btn-sm" data-drill-indicator="${escapeHtml(ind.id)}">
                    <span class="material-symbols-rounded" aria-hidden="true">quiz</span>
                    <span>Latih Indikator Ini</span>
                  </button>
                  <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-ask-indicator="${escapeHtml(ind.id)}">
                    <span class="material-symbols-rounded" aria-hidden="true">forum</span>
                    <span>Tanya Tutor AI</span>
                  </button>
                </div>
                <div class="toolbar-group">
                  <button type="button" class="icon-btn icon-btn-sm" data-edit-indicator="${escapeHtml(ind.id)}" aria-label="Edit indikator nomor ${escapeHtml(ind.nomor)}">
                    <span class="material-symbols-rounded" aria-hidden="true">edit</span>
                  </button>
                  <button type="button" class="icon-btn icon-btn-sm" data-delete-indicator="${escapeHtml(ind.id)}" aria-label="Hapus indikator nomor ${escapeHtml(ind.nomor)}">
                    <span class="material-symbols-rounded" aria-hidden="true">delete</span>
                  </button>
                </div>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    mapContainer.innerHTML = `
      <section class="liquid-progress-card" aria-label="Progres Kesiapan Ujian">
        <div class="liquid-progress-header">
          <div>
            <h2 class="liquid-progress-title">Progres Kesiapan Ujian: ${escapeHtml(pack.title)}</h2>
            <p class="section-meta" id="examReadinessSubtitle">${stats.mastered} dari ${stats.total} indikator dikuasai</p>
          </div>
          <span class="liquid-progress-value" id="examReadinessPct">${stats.pct}%</span>
        </div>
        <div class="liquid-progress-track" role="progressbar" aria-valuenow="${stats.pct}" aria-valuemin="0" aria-valuemax="100">
          <div class="liquid-progress-fill" id="examReadinessFill" style="width: ${stats.pct}%"></div>
        </div>
        <div class="liquid-readiness-stats">
          <span class="gap-badge gap-covered">Lengkap: ${stats.covered}</span>
          <span class="gap-badge gap-partial">Sebagian: ${stats.partial}</span>
          <span class="gap-badge gap-missing">Materi Belum Ada: ${stats.missing}</span>
          ${stats.missing > 0 ? `<button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="goto-sources">Lengkapi Celah Materi</button>` : ''}
        </div>
      </section>

      ${pinnedNoteHtml}

      <div class="exam-map-toolbar">
        <div class="toolbar-group">
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-exam-action="expand-all">Buka Semua</button>
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-exam-action="collapse-all">Lipat Semua</button>
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-exam-action="add-indicator">
            <span class="material-symbols-rounded" aria-hidden="true">add</span>
            <span>Tambah Indikator</span>
          </button>
        </div>
        <div class="toolbar-group">
          <label for="examMapGapFilter" class="sr-only">Filter status cakupan indikator</label>
          <select id="examMapGapFilter" class="input-field select-compact">
            <option value="all" ${gapFilter === 'all' ? 'selected' : ''}>Semua Status (${stats.total})</option>
            <option value="covered" ${gapFilter === 'covered' ? 'selected' : ''}>Lengkap (${stats.covered})</option>
            <option value="partial" ${gapFilter === 'partial' ? 'selected' : ''}>Sebagian (${stats.partial})</option>
            <option value="missing" ${gapFilter === 'missing' ? 'selected' : ''}>Materi Belum Ada (${stats.missing})</option>
          </select>
          <button type="button" class="btn btn-primary btn-pill btn-sm" data-exam-action="start-exam-sim">
            <span class="material-symbols-rounded" aria-hidden="true">timer</span>
            <span>Simulasi Ujian</span>
          </button>
        </div>
      </div>

      ${filteredIndicators.length
        ? `<div class="indicator-list">${cardsHtml}</div>`
        : renderStateCard({
            icon: 'filter_list_off',
            title: 'Tidak Ada Indikator pada Filter Ini',
            desc: 'Ubah pilihan filter status cakupan di kanan atas untuk melihat poin kisi-kisi lainnya.',
            compact: true
          })
      }
    `;

    enhanceRenderedContainer(mapContainer);
  }

  /* ========================================================================
     VIEW 6: SUMBER & CELAH (DUAL UPLOAD + LIVE SCAN VISUALIZER + GAP MATRIX)
     ======================================================================== */
  function renderSourceStatusHtml(src) {
    if (src.scanStatus === 'scanning') {
      return `<span class="scan-file-status scan-status-scanning"><span class="material-symbols-rounded" style="font-size:15px;" aria-hidden="true">sync</span>Memindai...</span>`;
    }
    if (src.scanStatus === 'done') {
      return `<span class="scan-file-status scan-status-done"><span class="material-symbols-rounded" style="font-size:15px;" aria-hidden="true">check_circle</span>Selesai (${src.matchedCount || 0} poin cocok)</span>`;
    }
    if (src.scanStatus === 'error') {
      return `<span class="scan-file-status scan-status-error"><span class="material-symbols-rounded" style="font-size:15px;" aria-hidden="true">error</span>Gagal</span>`;
    }
    return `<span class="scan-file-status scan-status-pending">Menunggu</span>`;
  }

  function renderSourcesView() {
    if (!sourcesContainer) return;
    const pack = getActivePack();

    if (!pack) {
      sourcesContainer.innerHTML = renderStateCard({
        icon: 'folder_special',
        title: 'Belum Ada Paket Ujian Aktif',
        desc: 'Buat Paket Ujian terlebih dahulu untuk mengunggah file Kisi-Kisi dan kumpulan materi belajar Anda.',
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-exam-action="create-pack">Buat Paket Ujian Baru</button>`
      });
      return;
    }

    const sources = getSourcesForPack(pack.id);
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    const pendingOrFailed = sources.filter((s) => s.scanStatus !== 'done');
    const scannedCount = sources.filter((s) => s.scanStatus === 'done').length;

    const kisiSummaryHtml = pack.kisiFile
      ? `
        <div class="selected-file-banner" style="margin-top: 0;">
          <span class="material-symbols-rounded" aria-hidden="true">fact_check</span>
          <div class="selected-file-meta">
            <strong>${escapeHtml(pack.kisiFile.fileName)}</strong>
            <span>${escapeHtml((pack.kisiFile.fileType || 'FILE').toUpperCase())} | ${formatFileSize(pack.kisiFile.fileSize || 0)} | ${indicators.length} indikator terekstrak</span>
          </div>
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-exam-action="rescan-kisi" ${pipelineState.running ? 'disabled' : ''}>
            <span class="material-symbols-rounded" aria-hidden="true">refresh</span>
            <span>Pindai Ulang</span>
          </button>
        </div>
      `
      : '';

    const progressPct = pipelineState.running
      ? pipelineState.percent
      : sources.length
        ? Math.round((scannedCount / sources.length) * 100)
        : 0;

    const scanVisualizerHtml = (pipelineState.running || sources.length > 0)
      ? `
        <section class="scan-visualizer-card" aria-label="Status Pemindaian Multi-Dokumen">
          <div class="liquid-progress-header">
            <div>
              <h3 class="liquid-progress-title">${pipelineState.running ? escapeHtml(pipelineState.stageLabel || 'Memindai Materi...') : `Daftar Dokumen Materi (${scannedCount} / ${sources.length} Dipindai)`}</h3>
              <p class="section-meta">${pipelineState.running ? escapeHtml(pipelineState.detailLabel) : 'Hasil ekstraksi per file disimpan permanen di Cloud Firestore. Menambah file baru tidak memindai ulang file lama.'}</p>
            </div>
            <div class="toolbar-group">
              ${pendingOrFailed.length > 0 && indicators.length > 0 && !pipelineState.running ? `
                <button type="button" class="btn btn-primary btn-pill btn-sm" data-exam-action="run-scan-pipeline">
                  <span class="material-symbols-rounded" aria-hidden="true">play_arrow</span>
                  <span>Pindai ${pendingOrFailed.length} File &amp; Petakan</span>
                </button>
              ` : ''}
              ${scannedCount > 0 && indicators.length > 0 && !pipelineState.running ? `
                <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="resynthesize-only">
                  <span class="material-symbols-rounded" aria-hidden="true">auto_fix_high</span>
                  <span>Susun Ulang Peta</span>
                </button>
              ` : ''}
            </div>
          </div>

          <div class="liquid-progress-track" role="progressbar" aria-valuenow="${progressPct}" aria-valuemin="0" aria-valuemax="100">
            <div class="liquid-progress-fill" style="width: ${progressPct}%"></div>
          </div>

          ${pipelineState.error ? `<p class="section-meta" style="color: var(--danger); margin-top: 8px;">${escapeHtml(pipelineState.error)}</p>` : ''}

          <div class="scan-file-list">
            ${sources
              .map(
                (src) => `
                <div class="scan-file-row">
                  <div class="scan-file-info">
                    <span class="material-symbols-rounded" style="color: var(--accent);" aria-hidden="true">description</span>
                    <div style="min-width: 0;">
                      <div class="scan-file-name" title="${escapeHtml(src.fileName)}">${escapeHtml(src.fileName)}</div>
                      <div class="scan-file-meta">${escapeHtml((src.fileType || 'file').toUpperCase())} | ${formatFileSize(src.fileSize || 0)}${src.scanError ? ` | ${escapeHtml(src.scanError)}` : ''}</div>
                    </div>
                  </div>
                  <div class="toolbar-group">
                    ${renderSourceStatusHtml(src)}
                    ${src.scanStatus === 'error' && !pipelineState.running ? `
                      <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-retry-source="${escapeHtml(src.id)}">Coba Lagi</button>
                    ` : ''}
                    <button type="button" class="icon-btn icon-btn-sm" data-delete-source="${escapeHtml(src.id)}" ${pipelineState.running ? 'disabled' : ''} aria-label="Hapus file materi ${escapeHtml(src.fileName)}">
                      <span class="material-symbols-rounded" aria-hidden="true">delete</span>
                    </button>
                  </div>
                </div>
              `
              )
              .join('')}
          </div>
        </section>
      `
      : '';

    const gapMatrixHtml = indicators.length > 0
      ? `
        <section class="tonal-card" aria-label="Matriks Gap Check Kisi-Kisi">
          <div class="question-top-meta">
            <div>
              <h3 class="section-title" style="font-size: 1.06rem;">Matriks Gap Check (Deteksi Materi Belum Diunggah)</h3>
              <p class="section-meta">Memantau kelengkapan materi pendukung untuk setiap nomor kisi-kisi.</p>
            </div>
            <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="goto-map">
              <span class="material-symbols-rounded" aria-hidden="true">fact_check</span>
              <span>Buka Peta Kisi-Kisi</span>
            </button>
          </div>
          <div class="gap-matrix-grid">
            ${indicators
              .map((ind) => {
                const st = ind.coverageStatus || 'missing';
                const filesText = Array.isArray(ind.sourceFiles) && ind.sourceFiles.length
                  ? `Sumber: ${ind.sourceFiles.join(', ')}`
                  : 'Belum ada dokumen materi yang membahas indikator ini.';
                return `
                  <div class="gap-matrix-row">
                    <div style="flex: 1 1 260px; min-width: 0;">
                      <div class="indicator-top-line" style="margin-bottom: 4px;">
                        <span class="indicator-num-badge">No. ${escapeHtml(ind.nomor)}</span>
                        <span class="meta-chip">${escapeHtml(ind.bab)}</span>
                        ${renderGapBadgeHtml(st)}
                      </div>
                      <p style="font-size: 0.86rem; font-weight: 600; color: var(--text-primary);">${escapeHtml(ind.indikator)}</p>
                      <p class="scan-file-meta" style="margin-top: 3px;">${escapeHtml(filesText)}</p>
                    </div>
                    ${st === 'missing' ? `
                      <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="trigger-multi-upload">
                        <span class="material-symbols-rounded" aria-hidden="true">upload_file</span>
                        <span>Unggah Materi</span>
                      </button>
                    ` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      `
      : '';

    sourcesContainer.innerHTML = `
      <div class="view-subheader wrap-subheader">
        <div class="subheader-info">
          <h2 class="section-title">Sumber &amp; Celah: ${escapeHtml(pack.title)}</h2>
          <p class="section-meta">Mata Pelajaran: ${escapeHtml(getSubjectName(pack.subjectId))} | Unggah 1 file Kisi-Kisi dan banyak file materi pendukung sekaligus.</p>
        </div>
      </div>

      <div class="dual-upload-grid">
        <section class="upload-slot-card" aria-label="Unggah File Kisi-Kisi Ujian">
          <div class="upload-slot-header">
            <h3 class="upload-slot-title">
              <span class="material-symbols-rounded" aria-hidden="true">fact_check</span>
              <span>1. Slot File Kisi-Kisi Ujian</span>
            </h3>
            <span class="meta-chip">1 File</span>
          </div>
          ${kisiSummaryHtml}
          <div class="dropzone glass-spotlight" id="kisiDropzone" tabindex="0" role="button" aria-label="Unggah file kisi-kisi ujian">
            <input type="file" id="kisiFileInput" accept="${ACCEPT_ALL_DOCS}" hidden>
            <span class="dropzone-orb" aria-hidden="true">
              <span class="material-symbols-rounded dropzone-icon">assignment</span>
            </span>
            <p class="dropzone-title">${pack.kisiFile ? 'Ganti File Kisi-Kisi' : 'Seret atau Pilih File Kisi-Kisi'}</p>
            <p class="dropzone-hint">Mendukung PDF, DOCX, PPTX, foto tabel kisi-kisi (PNG/JPG), atau TXT/MD.</p>
          </div>
        </section>

        <section class="upload-slot-card" aria-label="Unggah Banyak Dokumen Materi">
          <div class="upload-slot-header">
            <h3 class="upload-slot-title">
              <span class="material-symbols-rounded" aria-hidden="true">library_books</span>
              <span>2. Slot Dokumen Materi Pendukung</span>
            </h3>
            <span class="meta-chip meta-chip-accent">Multi-Upload</span>
          </div>
          <div class="dropzone glass-spotlight" id="multiSourceDropzone" tabindex="0" role="button" aria-label="Unggah banyak file materi pendukung sekaligus">
            <input type="file" id="multiSourceInput" accept="${ACCEPT_ALL_DOCS}" multiple hidden>
            <span class="dropzone-orb" aria-hidden="true">
              <span class="material-symbols-rounded dropzone-icon">upload_file</span>
            </span>
            <p class="dropzone-title">Seret Banyak File Materi Sekaligus</p>
            <p class="dropzone-hint">Pilih 5, 8, atau 12 file PDF, Word, PPT, catatan gambar, atau teks sekaligus. Setiap file dipindai terpisah anti-error.</p>
          </div>
        </section>
      </div>

      ${scanVisualizerHtml}
      ${gapMatrixHtml}
    `;
  }

  /* ========================================================================
     3-STAGE SEPARATE SCANNING PIPELINE EXECUTION (GROQ HYBRID)
     ======================================================================== */
  async function handleKisiFileUpload(file) {
    const pack = getActivePack();
    if (!pack || !file) return;
    if (pipelineState.running) {
      showToast('Tunggu proses pemindaian yang sedang berjalan selesai.', 'error');
      return;
    }

    pipelineState = {
      running: true,
      stageLabel: 'Tahap 1: Mengekstrak Struktur Kisi-Kisi',
      detailLabel: `Membaca "${file.name}" dan mengenali setiap nomor indikator...`,
      currentIndex: 0,
      totalCount: 1,
      percent: 24,
      error: ''
    };
    renderSourcesView();
    renderMapView();

    try {
      const parsed = await parseUploadedFile(file, file.name);
      const indicators = await extractKisiKisiStructure(parsed, (statusMsg) => {
        pipelineState.detailLabel = statusMsg;
        renderSourcesView();
      });

      if (!indicators.length) {
        throw new Error('Tidak ditemukan poin indikator di file kisi-kisi tersebut. Coba file lain atau tambah indikator manual.');
      }

      pack.kisiFile = parsed;
      pack.indicators = indicators;
      pack.updatedAt = Date.now();
      await putItem('examPacks', pack);

      const existingSources = getSourcesForPack(pack.id);
      for (const src of existingSources) {
        src.scanStatus = 'pending';
        src.extractedFindings = [];
        src.matchedCount = 0;
        src.scanError = '';
        await putItem('examSources', src);
      }

      expandedIndicatorIds = new Set(indicators.slice(0, 2).map((i) => i.id));
      pipelineState.running = false;
      pipelineState.percent = 100;

      await deps.refreshExamData();
      showToast(`Berhasil mengekstrak ${indicators.length} indikator kisi-kisi.`, 'success');

      if (existingSources.length > 0) {
        await runBatchScanAndSynthesis(pack.id);
      }
    } catch (err) {
      pipelineState.running = false;
      pipelineState.error = err.message || 'Gagal mengekstrak file kisi-kisi.';
      renderSourcesView();
      renderMapView();
      showToast(pipelineState.error, 'error');
    }
  }

  async function handleMultiSourceFilesUpload(fileList) {
    const pack = getActivePack();
    if (!pack || !fileList || !fileList.length) return;
    if (pipelineState.running) {
      showToast('Tunggu pemindaian yang sedang berjalan selesai sebelum menambah file.', 'error');
      return;
    }

    const files = Array.from(fileList);
    let addedCount = 0;

    for (const file of files) {
      try {
        const parsed = await parseUploadedFile(file, file.name);
        const sourceRecord = {
          id: generateId('src'),
          examPackId: pack.id,
          subjectId: pack.subjectId,
          ...parsed,
          scanStatus: 'pending',
          scanError: '',
          extractedFindings: [],
          matchedCount: 0,
          scannedAt: 0,
          createdAt: Date.now()
        };
        await putItem('examSources', sourceRecord);
        addedCount += 1;
      } catch (err) {
        showToast(`Gagal membaca "${file.name}": ${err.message}`, 'error');
      }
    }

    if (addedCount > 0) {
      await deps.refreshExamData();
      showToast(`${addedCount} file materi ditambahkan ke paket "${pack.title}".`, 'success');

      if (Array.isArray(pack.indicators) && pack.indicators.length > 0) {
        await runBatchScanAndSynthesis(pack.id);
      } else {
        showToast('Unggah file Kisi-Kisi terlebih dahulu agar pemindaian materi otomatis dimulai.');
      }
    }
  }

  async function runBatchScanAndSynthesis(packId, onlySourceId = null) {
    const pack = getPacks().find((p) => p.id === packId);
    if (!pack) return;
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    if (!indicators.length) {
      showToast('Belum ada indikator kisi-kisi. Unggah file kisi-kisi atau tambah indikator manual.', 'error');
      return;
    }

    const allSources = getSourcesForPack(pack.id);
    const queue = onlySourceId
      ? allSources.filter((s) => s.id === onlySourceId)
      : allSources.filter((s) => s.scanStatus !== 'done');

    pipelineState = {
      running: true,
      stageLabel: 'Tahap 2: Pemindaian Terpisah per File Materi',
      detailLabel: queue.length ? `Menyiapkan antrean ${queue.length} dokumen...` : 'Semua file sudah ada di cache, langsung menyusun peta...',
      currentIndex: 0,
      totalCount: Math.max(1, queue.length),
      percent: queue.length ? 8 : 75,
      error: ''
    };
    renderSourcesView();

    let failedCount = 0;

    for (let i = 0; i < queue.length; i += 1) {
      const src = queue[i];
      pipelineState.stageLabel = `Tahap 2: Memindai File ${i + 1} dari ${queue.length}`;
      pipelineState.detailLabel = `Membaca "${src.fileName}" terhadap ${indicators.length} indikator kisi-kisi...`;
      pipelineState.currentIndex = i + 1;
      pipelineState.percent = Math.round(((i + 0.35) / (queue.length + 1)) * 85);

      src.scanStatus = 'scanning';
      src.scanError = '';
      await putItem('examSources', src);
      await deps.refreshExamData(false);
      renderSourcesView();

      try {
        const findings = await scanSingleSourceAgainstIndicators(src, indicators, (statusMsg) => {
          pipelineState.detailLabel = statusMsg;
          renderSourcesView();
        });
        src.scanStatus = 'done';
        src.extractedFindings = findings;
        src.matchedCount = findings.length;
        src.scannedAt = Date.now();
        src.scanError = '';
        await putItem('examSources', src);
      } catch (err) {
        failedCount += 1;
        src.scanStatus = 'error';
        src.scanError = err.message || 'Gagal memindai file ini.';
        await putItem('examSources', src);
      }

      pipelineState.percent = Math.round(((i + 1) / (queue.length + 1)) * 85);
      await deps.refreshExamData(false);
      renderSourcesView();
    }

    await runSynthesisOnly(pack.id, failedCount);
  }

  async function runSynthesisOnly(packId, failedCount = 0) {
    const pack = getPacks().find((p) => p.id === packId);
    if (!pack) return;
    const allSources = getSourcesForPack(pack.id);
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];

    pipelineState.running = true;
    pipelineState.stageLabel = 'Tahap 3: Menyusun Peta Rangkuman & Gap Check';
    pipelineState.detailLabel = 'Menggabungkan sitasi lintas dokumen untuk setiap nomor kisi-kisi...';
    pipelineState.percent = 90;
    renderSourcesView();

    try {
      const synthesizedIndicators = await synthesizeExamPackMap(indicators, allSources, (msg) => {
        pipelineState.detailLabel = msg;
        renderSourcesView();
      });

      const prevMasteredMap = new Map(indicators.map((i) => [i.id, Boolean(i.mastered)]));
      pack.indicators = synthesizedIndicators.map((ind) => ({
        ...ind,
        mastered: prevMasteredMap.get(ind.id) || false
      }));
      pack.lastSynthesizedAt = Date.now();
      pack.updatedAt = Date.now();
      await putItem('examPacks', pack);

      pipelineState.running = false;
      pipelineState.percent = 100;
      await deps.refreshExamData();

      if (failedCount > 0) {
        showToast(`Pemetaan selesai, namun ${failedCount} file gagal dipindai. Klik "Coba Lagi" pada file terkait.`, 'error');
      } else {
        showToast('Peta Kisi-Kisi dan Matriks Gap Check berhasil disusun.', 'success');
      }
    } catch (err) {
      pipelineState.running = false;
      pipelineState.error = err.message || 'Gagal menyusun peta rangkuman.';
      await deps.refreshExamData();
      showToast(pipelineState.error, 'error');
    }
  }

  /* ========================================================================
     MODALS (CREATE/EDIT PACK & ADD/EDIT MANUAL INDICATOR)
     ======================================================================== */
  function openCreatePackModal(packToEdit = null) {
    const subjects = deps.getSubjects();
    if (packSubjectSelect) {
      packSubjectSelect.innerHTML = subjects
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
        .join('');
    }

    if (packToEdit) {
      if (packModalTitle) packModalTitle.textContent = 'Edit Paket Ujian';
      if (packEditIdInput) packEditIdInput.value = packToEdit.id;
      if (packSubjectSelect) packSubjectSelect.value = packToEdit.subjectId;
      if (packTitleInput) packTitleInput.value = packToEdit.title;
    } else {
      if (packModalTitle) packModalTitle.textContent = 'Buat Paket Ujian Baru';
      if (packEditIdInput) packEditIdInput.value = '';
      if (packSubjectSelect && subjectFilter !== 'all') packSubjectSelect.value = subjectFilter;
      if (packTitleInput) packTitleInput.value = '';
    }

    openModal('examPackModal');
  }

  function openIndicatorModal(indicatorToEdit = null) {
    const pack = getActivePack();
    if (!pack) return;
    const nextNum = String((pack.indicators?.length || 0) + 1);

    if (indicatorToEdit) {
      if (indModalTitle) indModalTitle.textContent = 'Edit Indikator Kisi-Kisi';
      if (indEditIdInput) indEditIdInput.value = indicatorToEdit.id;
      if (indNomorInput) indNomorInput.value = indicatorToEdit.nomor || '';
      if (indBabInput) indBabInput.value = indicatorToEdit.bab || '';
      if (indTextInput) indTextInput.value = indicatorToEdit.indikator || '';
      if (indLevelInput) indLevelInput.value = indicatorToEdit.levelKognitif || '';
      if (indFormInput) indFormInput.value = indicatorToEdit.bentukSoal || '';
      if (indKeywordsInput) indKeywordsInput.value = (indicatorToEdit.kataKunci || []).join(', ');
    } else {
      if (indModalTitle) indModalTitle.textContent = 'Tambah Indikator Kisi-Kisi';
      if (indEditIdInput) indEditIdInput.value = '';
      if (indNomorInput) indNomorInput.value = nextNum;
      if (indBabInput) indBabInput.value = '';
      if (indTextInput) indTextInput.value = '';
      if (indLevelInput) indLevelInput.value = '';
      if (indFormInput) indFormInput.value = '';
      if (indKeywordsInput) indKeywordsInput.value = '';
    }

    openModal('indicatorModal');
  }

  /* ========================================================================
     EVENT BINDINGS
     ======================================================================== */
  function bindEvents() {
    document.getElementById('btnCreateExamPack')?.addEventListener('click', () => openCreatePackModal(null));

    sidebarFilterEl?.addEventListener('change', () => {
      subjectFilter = sidebarFilterEl.value || 'all';
      renderSidebar();
    });

    sidebarListEl?.addEventListener('click', async (event) => {
      const editBtn = event.target.closest('[data-edit-exampack]');
      if (editBtn) {
        const pack = getPacks().find((p) => p.id === editBtn.getAttribute('data-edit-exampack'));
        if (pack) openCreatePackModal(pack);
        return;
      }

      const delBtn = event.target.closest('[data-delete-exampack]');
      if (delBtn) {
        const packId = delBtn.getAttribute('data-delete-exampack');
        const pack = getPacks().find((p) => p.id === packId);
        const ok = await confirmAction({
          title: `Hapus Paket "${pack?.title || 'Ujian'}"?`,
          message: 'Seluruh kisi-kisi, hasil ekstraksi materi pendukung di paket ini, dan riwayat chat paket ujian akan dihapus permanen.',
          confirmLabel: 'Hapus Paket',
          danger: true
        });
        if (!ok) return;
        await deleteExamPackCascade(packId);
        if (activePackId === packId) activePackId = null;
        await deps.refreshExamData();
        showToast('Paket ujian dihapus.');
        return;
      }

      const selBtn = event.target.closest('[data-select-exampack]');
      if (selBtn) {
        activePackId = selBtn.getAttribute('data-select-exampack');
        gapFilter = 'all';
        const pack = getActivePack();
        expandedIndicatorIds = new Set((pack?.indicators || []).slice(0, 2).map((i) => i.id));
        renderSidebar();
        renderMapView();
        renderSourcesView();
        deps.onActivePackChanged?.(pack);
      }
    });

    packForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = (packTitleInput?.value || '').trim();
      const subjectId = packSubjectSelect?.value || 'subj_default';
      const editId = packEditIdInput?.value || '';
      if (!title) return;

      if (editId) {
        const existing = getPacks().find((p) => p.id === editId);
        if (existing) {
          existing.title = title;
          existing.subjectId = subjectId;
          existing.updatedAt = Date.now();
          await putItem('examPacks', existing);
          showToast('Paket ujian diperbarui.', 'success');
        }
      } else {
        const now = Date.now();
        const newPack = {
          id: generateId('exampack'),
          subjectId,
          title,
          kisiFile: null,
          indicators: [],
          pinnedNote: '',
          lastSynthesizedAt: 0,
          createdAt: now,
          updatedAt: now
        };
        await putItem('examPacks', newPack);
        activePackId = newPack.id;
        showToast(`Paket ujian "${title}" dibuat. Silakan unggah kisi-kisi dan materi.`, 'success');
      }

      closeModal('examPackModal');
      await deps.refreshExamData();
      if (!editId) {
        deps.onNavigateView?.('exam-sources');
      }
      deps.onActivePackChanged?.(getActivePack());
    });

    indForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const pack = getActivePack();
      if (!pack) return;

      const editId = indEditIdInput?.value || '';
      const nomor = (indNomorInput?.value || '').trim();
      const bab = (indBabInput?.value || '').trim();
      const indikator = (indTextInput?.value || '').trim();
      const levelKognitif = (indLevelInput?.value || '').trim();
      const bentukSoal = (indFormInput?.value || '').trim();
      const kataKunci = (indKeywordsInput?.value || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);

      if (!nomor || !indikator) return;

      pack.indicators = Array.isArray(pack.indicators) ? [...pack.indicators] : [];

      if (editId) {
        const idx = pack.indicators.findIndex((i) => i.id === editId);
        if (idx !== -1) {
          pack.indicators[idx] = {
            ...pack.indicators[idx],
            nomor,
            bab,
            indikator,
            levelKognitif,
            bentukSoal,
            kataKunci
          };
          showToast('Indikator kisi-kisi diperbarui.', 'success');
        }
      } else {
        const created = {
          id: generateId('ind'),
          nomor,
          bab: bab || 'Materi Ujian',
          indikator,
          levelKognitif,
          bentukSoal,
          kataKunci,
          mastered: false,
          coverageStatus: 'missing',
          mappedSummary: '',
          sourceFiles: []
        };
        pack.indicators.push(created);
        expandedIndicatorIds.add(created.id);
        showToast('Indikator kisi-kisi ditambahkan.', 'success');
      }

      pack.updatedAt = Date.now();
      await putItem('examPacks', pack);
      closeModal('indicatorModal');
      await deps.refreshExamData();
    });

    mapContainer?.addEventListener('input', (event) => {
      if (event.target.id === 'examPinnedNoteInput') {
        const pack = getActivePack();
        if (!pack) return;
        const val = event.target.value;
        const statusEl = document.getElementById('examPinnedNoteStatus');
        if (statusEl) {
          statusEl.textContent = 'Menyimpan...';
          statusEl.classList.remove('is-saved');
        }
        window.clearTimeout(pinnedNoteDebounceId);
        pinnedNoteDebounceId = window.setTimeout(async () => {
          pack.pinnedNote = val;
          pack.updatedAt = Date.now();
          await putItem('examPacks', pack);
          const st = document.getElementById('examPinnedNoteStatus');
          if (st) {
            st.textContent = val.trim() ? 'Tersimpan' : 'Kosong';
            st.classList.toggle('is-saved', Boolean(val.trim()));
          }
        }, 500);
      }
    });

    mapContainer?.addEventListener('change', (event) => {
      if (event.target.id === 'examMapGapFilter') {
        gapFilter = event.target.value || 'all';
        renderMapView();
      }
    });

    mapContainer?.addEventListener('click', async (event) => {
      const checkBtn = event.target.closest('[data-toggle-mastered]');
      if (checkBtn) {
        const pack = getActivePack();
        const indId = checkBtn.getAttribute('data-toggle-mastered');
        const ind = pack?.indicators?.find((i) => i.id === indId);
        if (!ind) return;

        ind.mastered = !ind.mastered;
        pack.updatedAt = Date.now();
        await putItem('examPacks', pack);

        checkBtn.classList.toggle('is-checked', ind.mastered);
        checkBtn.setAttribute('aria-checked', String(ind.mastered));
        checkBtn.closest('.indicator-card')?.classList.toggle('is-mastered', ind.mastered);

        const stats = computeReadiness(pack);
        const pctEl = document.getElementById('examReadinessPct');
        const subEl = document.getElementById('examReadinessSubtitle');
        const fillEl = document.getElementById('examReadinessFill');
        if (pctEl) pctEl.textContent = `${stats.pct}%`;
        if (subEl) subEl.textContent = `${stats.mastered} dari ${stats.total} indikator dikuasai`;
        if (fillEl) fillEl.style.width = `${stats.pct}%`;
        renderSidebar();
        return;
      }

      const expandBtn = event.target.closest('[data-toggle-expand]');
      if (expandBtn) {
        const indId = expandBtn.getAttribute('data-toggle-expand');
        if (expandedIndicatorIds.has(indId)) expandedIndicatorIds.delete(indId);
        else expandedIndicatorIds.add(indId);
        renderMapView();
        return;
      }

      const drillBtn = event.target.closest('[data-drill-indicator]');
      if (drillBtn) {
        const pack = getActivePack();
        const ind = pack?.indicators?.find((i) => i.id === drillBtn.getAttribute('data-drill-indicator'));
        if (pack && ind) {
          deps.onStartIndicatorDrill?.(pack, ind, getSourcesForPack(pack.id));
        }
        return;
      }

      const askBtn = event.target.closest('[data-ask-indicator]');
      if (askBtn) {
        const pack = getActivePack();
        const ind = pack?.indicators?.find((i) => i.id === askBtn.getAttribute('data-ask-indicator'));
        if (ind) {
          deps.onAskIndicatorInChat?.(ind);
        }
        return;
      }

      const editIndBtn = event.target.closest('[data-edit-indicator]');
      if (editIndBtn) {
        const pack = getActivePack();
        const ind = pack?.indicators?.find((i) => i.id === editIndBtn.getAttribute('data-edit-indicator'));
        if (ind) openIndicatorModal(ind);
        return;
      }

      const delIndBtn = event.target.closest('[data-delete-indicator]');
      if (delIndBtn) {
        const pack = getActivePack();
        const indId = delIndBtn.getAttribute('data-delete-indicator');
        const ind = pack?.indicators?.find((i) => i.id === indId);
        if (!pack || !ind) return;

        const ok = await confirmAction({
          title: `Hapus Indikator No. ${ind.nomor}?`,
          message: 'Indikator ini akan dihapus dari daftar kisi-kisi paket ujian.',
          confirmLabel: 'Hapus Indikator',
          danger: true
        });
        if (!ok) return;

        pack.indicators = pack.indicators.filter((i) => i.id !== indId);
        pack.updatedAt = Date.now();
        await putItem('examPacks', pack);
        await deps.refreshExamData();
        showToast('Indikator dihapus.');
        return;
      }

      const actionBtn = event.target.closest('[data-exam-action]');
      if (!actionBtn) return;
      const act = actionBtn.getAttribute('data-exam-action');
      const pack = getActivePack();

      if (act === 'create-pack') {
        openCreatePackModal(null);
      } else if (act === 'toggle-note') {
        pinnedNoteOpen = !pinnedNoteOpen;
        renderMapView();
      } else if (act === 'goto-sources') {
        deps.onNavigateView?.('exam-sources');
      } else if (act === 'goto-sources-upload') {
        deps.onNavigateView?.('exam-sources');
        window.setTimeout(() => document.getElementById('multiSourceInput')?.click(), 120);
      } else if (act === 'add-indicator') {
        openIndicatorModal(null);
      } else if (act === 'expand-all' && pack) {
        expandedIndicatorIds = new Set((pack.indicators || []).map((i) => i.id));
        renderMapView();
      } else if (act === 'collapse-all') {
        expandedIndicatorIds.clear();
        renderMapView();
      } else if (act === 'start-exam-sim') {
        deps.onNavigateView?.('quiz', { forceSubmode: 'exam' });
      }
    });

    sourcesContainer?.addEventListener('click', async (event) => {
      if (event.target.closest('#kisiDropzone') && !event.target.closest('input')) {
        document.getElementById('kisiFileInput')?.click();
        return;
      }

      if (event.target.closest('#multiSourceDropzone') && !event.target.closest('input')) {
        document.getElementById('multiSourceInput')?.click();
        return;
      }

      const retryBtn = event.target.closest('[data-retry-source]');
      if (retryBtn) {
        const pack = getActivePack();
        const srcId = retryBtn.getAttribute('data-retry-source');
        if (pack && srcId) await runBatchScanAndSynthesis(pack.id, srcId);
        return;
      }

      const delSrcBtn = event.target.closest('[data-delete-source]');
      if (delSrcBtn) {
        const pack = getActivePack();
        const srcId = delSrcBtn.getAttribute('data-delete-source');
        const src = getSourcesForPack(pack?.id).find((s) => s.id === srcId);
        if (!pack || !src) return;

        const ok = await confirmAction({
          title: `Hapus "${src.fileName}"?`,
          message: 'File materi ini akan dihapus dari paket ujian.',
          confirmLabel: 'Hapus File',
          danger: true
        });
        if (!ok) return;

        await deleteItem('examSources', srcId);
        await deps.refreshExamData();
        showToast('File materi dihapus. Klik "Susun Ulang Peta" untuk memperbarui rangkuman.');
        return;
      }

      const actionBtn = event.target.closest('[data-exam-action]');
      if (!actionBtn) return;
      const act = actionBtn.getAttribute('data-exam-action');
      const pack = getActivePack();

      if (act === 'create-pack') {
        openCreatePackModal(null);
      } else if (act === 'goto-map') {
        deps.onNavigateView?.('exam-map');
      } else if (act === 'trigger-multi-upload') {
        document.getElementById('multiSourceInput')?.click();
      } else if (act === 'run-scan-pipeline' && pack) {
        await runBatchScanAndSynthesis(pack.id);
      } else if (act === 'resynthesize-only' && pack) {
        await runSynthesisOnly(pack.id);
      } else if (act === 'rescan-kisi' && pack?.kisiFile) {
        if (pack.kisiFile.fileBlob instanceof Blob) {
          const fileObj = new File([pack.kisiFile.fileBlob], pack.kisiFile.fileName, {
            type: pack.kisiFile.mimeType || 'application/octet-stream'
          });
          await handleKisiFileUpload(fileObj);
        } else if (pack.kisiFile.extractedText) {
          pipelineState = {
            running: true,
            stageLabel: 'Tahap 1: Memindai Ulang Teks Kisi-Kisi Cloud',
            detailLabel: `Mengekstrak ulang indikator dari "${pack.kisiFile.fileName}"...`,
            currentIndex: 0,
            totalCount: 1,
            percent: 30,
            error: ''
          };
          renderSourcesView();
          try {
            const indicators = await extractKisiKisiStructure(pack.kisiFile);
            if (!indicators.length) throw new Error('Tidak ada indikator ditemukan.');
            pack.indicators = indicators;
            pack.updatedAt = Date.now();
            await putItem('examPacks', pack);
            pipelineState.running = false;
            await deps.refreshExamData();
            showToast(`Berhasil mengekstrak ulang ${indicators.length} indikator.`, 'success');
          } catch (err) {
            pipelineState.running = false;
            pipelineState.error = err.message || 'Gagal memindai ulang kisi-kisi.';
            renderSourcesView();
            showToast(pipelineState.error, 'error');
          }
        } else {
          showToast('Pilih ulang file kisi-kisi dari perangkat untuk memindai ulang.', 'error');
          document.getElementById('kisiFileInput')?.click();
        }
      }
    });

    sourcesContainer?.addEventListener('change', async (event) => {
      if (event.target.id === 'kisiFileInput') {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) await handleKisiFileUpload(file);
      } else if (event.target.id === 'multiSourceInput') {
        const files = event.target.files;
        if (files && files.length) {
          const copied = Array.from(files);
          event.target.value = '';
          await handleMultiSourceFilesUpload(copied);
        }
      }
    });

    sourcesContainer?.addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target.id === 'kisiDropzone') {
        event.preventDefault();
        document.getElementById('kisiFileInput')?.click();
      } else if ((event.key === 'Enter' || event.key === ' ') && event.target.id === 'multiSourceDropzone') {
        event.preventDefault();
        document.getElementById('multiSourceInput')?.click();
      }
    });

    ['dragenter', 'dragover'].forEach((evtName) => {
      sourcesContainer?.addEventListener(evtName, (event) => {
        const zone = event.target.closest('#kisiDropzone, #multiSourceDropzone');
        if (!zone) return;
        event.preventDefault();
        zone.classList.add('is-dragover');
      });
    });

    sourcesContainer?.addEventListener('dragleave', (event) => {
      const zone = event.target.closest('#kisiDropzone, #multiSourceDropzone');
      if (zone && !zone.contains(event.relatedTarget)) {
        zone.classList.remove('is-dragover');
      }
    });

    sourcesContainer?.addEventListener('drop', async (event) => {
      const zone = event.target.closest('#kisiDropzone, #multiSourceDropzone');
      if (!zone) return;
      event.preventDefault();
      zone.classList.remove('is-dragover');
      zone.classList.add('is-dropped');
      window.setTimeout(() => zone.classList.remove('is-dropped'), 260);

      const files = event.dataTransfer?.files;
      if (!files || !files.length) return;

      if (zone.id === 'kisiDropzone') {
        await handleKisiFileUpload(files[0]);
      } else {
        await handleMultiSourceFilesUpload(files);
      }
    });
  }

  bindEvents();

  return {
    renderSidebar,
    renderMapView,
    renderSourcesView,
    openCreatePackModal,
    getActivePack,
    getActivePackForSubject,
    getSourcesForPack,
    getActivePackChatContext,
    getGapCount,
    clearActiveSelection,
    resetState,
    isScanning: () => pipelineState.running
  };
}
