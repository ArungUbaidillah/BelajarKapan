/* ==========================================================================
   BELAJAR KAPAN: EXAM PREP CONTROLLER (MODE PERSIAPAN UJIAN)
   - Manajemen Paket Ujian Multi-Dokumen (Kisi-Kisi + Banyak File Materi)
   - Simpan Blob Lokal ke IndexedDB untuk Kisi-Kisi (kisi:<packId>) dan
     setiap Sumber Materi (examSources:<sourceId>) agar Split-View PDF instan
   - Pemindaian 3-Tahap Terpisah: Ekstraksi Kisi-Kisi -> Pindai Per File ->
     Sintesis Rangkuman Terpadu per Indikator dengan Sitasi Klik-Langsung
   - Checklist Penguasaan Indikator, Catatan Pribadi Paket, Matriks Celah,
     dan Tombol Pratinjau Split-View PDF untuk setiap berkas
   ========================================================================== */

import * as db from './db.js';
import { parseUploadedFile, formatFileSize } from './file-parser.js';
import {
  escapeHtml,
  decodeHtmlEntities,
  createRichFragmentHtml,
  renderCitationBadgesHtml,
  enhanceRenderedContainer
} from './renderer.js';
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

export function createExamPrepController(deps = {}) {
  const subjectFilterEl = document.getElementById('examPackSubjectFilter');
  const packCountBadge = document.getElementById('examPackCountBadge');
  const packListEl = document.getElementById('examPackList');
  const mapContainer = document.getElementById('examMapContainer');
  const sourcesContainer = document.getElementById('examSourcesContainer');

  const state = {
    activePackId: null,
    subjectFilter: 'all',
    indicatorFilter: 'all', // 'all' | 'unmastered' | 'gaps' | 'covered'
    expandedIds: new Set(),
    pinnedNoteOpen: false,
    pinnedNoteTimer: null,
    isScanningKisi: false,
    kisiStatusMsg: '',
    isScanningSources: false,
    scanProgressMsg: ''
  };

  /* ========================================================================
     LOCAL BLOB PERSISTENCE & DB HELPERS
     ======================================================================== */
  async function persistLocalBlobSafe(key, blob) {
    if (!key || !(blob instanceof Blob)) return;
    if (typeof db.saveLocalBlob === 'function') {
      try {
        await db.saveLocalBlob(key, blob);
      } catch {
        // Fallback ditangani oleh putItem di db.js
      }
    }
  }

  async function removeLocalBlobSafe(key) {
    if (!key) return;
    if (typeof db.deleteLocalBlob === 'function') {
      try {
        await db.deleteLocalBlob(key);
      } catch {
        // Abaikan jika blob tidak ditemukan
      }
    }
  }

  async function deleteSourceRecord(sourceId) {
    await removeLocalBlobSafe(`examSources:${sourceId}`);
    if (typeof db.deleteItem === 'function') {
      await db.deleteItem('examSources', sourceId);
    } else if (typeof db.deleteExamSource === 'function') {
      await db.deleteExamSource(sourceId);
    }
  }

  async function deletePackRecord(packId) {
    const sources = getSourcesForPack(packId);
    await removeLocalBlobSafe(`kisi:${packId}`);
    for (const src of sources) {
      await removeLocalBlobSafe(`examSources:${src.id}`);
    }

    if (typeof db.deleteExamPackCascade === 'function') {
      await db.deleteExamPackCascade(packId);
    } else {
      for (const src of sources) {
        if (typeof db.deleteItem === 'function') {
          await db.deleteItem('examSources', src.id);
        }
      }
      if (typeof db.deleteItem === 'function') {
        await db.deleteItem('examPacks', packId);
      }
      if (typeof db.clearChatByDocument === 'function') {
        await db.clearChatByDocument(`exampack_${packId}`);
      }
    }
  }

  /* ========================================================================
     STATE ACCESSORS
     ======================================================================== */
  function getExamPacks() {
    return Array.isArray(deps.getExamPacks?.()) ? deps.getExamPacks() : [];
  }

  function getExamSources() {
    return Array.isArray(deps.getExamSources?.()) ? deps.getExamSources() : [];
  }

  function getSubjects() {
    return Array.isArray(deps.getSubjects?.()) ? deps.getSubjects() : [];
  }

  function getSubjectName(subjectId) {
    return getSubjects().find((s) => s.id === subjectId)?.name || 'Umum';
  }

  function getActivePack() {
    const packs = getExamPacks();
    if (!packs.length) {
      state.activePackId = null;
      return null;
    }
    if (state.activePackId) {
      const found = packs.find((p) => p.id === state.activePackId);
      if (found) return found;
    }
    const sorted = [...packs].sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    state.activePackId = sorted[0]?.id || null;
    return sorted[0] || null;
  }

  function getActivePackForSubject(subjectId) {
    const packs = getExamPacks();
    if (!subjectId || subjectId === 'all') return getActivePack();
    const active = getActivePack();
    if (active && active.subjectId === subjectId) return active;
    return packs.find((p) => p.subjectId === subjectId) || null;
  }

  function getSourcesForPack(packId) {
    if (!packId) return [];
    return getExamSources()
      .filter((s) => s.examPackId === packId)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  function computePackStats(pack) {
    const indicators = Array.isArray(pack?.indicators) ? pack.indicators : [];
    const total = indicators.length;
    const mastered = indicators.filter((i) => i.mastered).length;
    const covered = indicators.filter((i) => i.coverageStatus === 'covered').length;
    const partial = indicators.filter((i) => i.coverageStatus === 'partial').length;
    const missing = indicators.filter((i) => !i.coverageStatus || i.coverageStatus === 'missing').length;
    const readinessPct = total > 0 ? Math.round((mastered / total) * 100) : 0;
    return { total, mastered, covered, partial, missing, readinessPct };
  }

  function getGapCount() {
    const pack = getActivePack();
    if (!pack) return 0;
    const stats = computePackStats(pack);
    return stats.missing + stats.partial;
  }

  function getActivePackChatContext() {
    const pack = getActivePack();
    if (!pack) return '';
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    const lines = [
      `Paket Ujian: ${pack.title} (${getSubjectName(pack.subjectId)})`,
      `Jumlah Indikator: ${indicators.length}`
    ];

    indicators.slice(0, 40).forEach((ind) => {
      lines.push(`\nIndikator No. ${ind.nomor} [${ind.bab}] (${ind.coverageStatus || 'missing'}): ${ind.indikator}`);
      if (ind.mappedSummary) {
        lines.push(`Ringkasan Terpadu: ${ind.mappedSummary.slice(0, 800)}`);
      }
    });

    return lines.join('\n');
  }

  function resetState() {
    window.clearTimeout(state.pinnedNoteTimer);
    state.activePackId = null;
    state.subjectFilter = 'all';
    state.indicatorFilter = 'all';
    state.expandedIds.clear();
    state.pinnedNoteOpen = false;
    state.isScanningKisi = false;
    state.kisiStatusMsg = '';
    state.isScanningSources = false;
    state.scanProgressMsg = '';
  }

  /* ========================================================================
     SIDEBAR RENDERING (MODE PERSIAPAN UJIAN)
     ======================================================================== */
  function renderSidebar() {
    const subjects = getSubjects();
    if (subjectFilterEl) {
      const prev = state.subjectFilter;
      subjectFilterEl.innerHTML = [
        '<option value="all">Semua Mata Pelajaran</option>',
        ...subjects.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      ].join('');
      subjectFilterEl.value = subjects.some((s) => s.id === prev) ? prev : 'all';
      state.subjectFilter = subjectFilterEl.value;
    }

    const packs = getExamPacks()
      .filter((p) => state.subjectFilter === 'all' || p.subjectId === state.subjectFilter)
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    if (packCountBadge) packCountBadge.textContent = String(packs.length);
    if (!packListEl) return;

    if (!packs.length) {
      packListEl.innerHTML = `
        <div class="state-card state-card-compact">
          <p class="state-desc">Belum ada Paket Kisi-Kisi Ujian. Klik "Buat Paket Ujian Baru" di atas.</p>
        </div>
      `;
      return;
    }

    const active = getActivePack();
    packListEl.innerHTML = packs
      .map((pack) => {
        const isAct = active && active.id === pack.id;
        const stats = computePackStats(pack);
        const srcCount = getSourcesForPack(pack.id).length;

        return `
          <div class="exam-pack-item ${isAct ? 'is-active' : ''}" role="listitem">
            <button type="button" class="exam-pack-main" data-select-exampack="${escapeHtml(pack.id)}" title="${escapeHtml(pack.title)}">
              <span class="exam-pack-title">${escapeHtml(pack.title)}</span>
              <span class="exam-pack-meta">${escapeHtml(getSubjectName(pack.subjectId))} | ${stats.total} indikator | ${srcCount} materi</span>
              <div class="exam-pack-progress-row">
                <div class="liquid-progress-track liquid-progress-track-sm">
                  <div class="liquid-progress-fill" style="width: ${stats.readinessPct}%;"></div>
                </div>
                <span class="exam-pack-pct">${stats.readinessPct}%</span>
              </div>
            </button>
            <button type="button" class="icon-btn icon-btn-xs" data-edit-exampack="${escapeHtml(pack.id)}" aria-label="Edit paket ujian ${escapeHtml(pack.title)}">
              <span class="material-symbols-rounded" aria-hidden="true">edit</span>
            </button>
            <button type="button" class="icon-btn icon-btn-xs" data-delete-exampack="${escapeHtml(pack.id)}" aria-label="Hapus paket ujian ${escapeHtml(pack.title)}">
              <span class="material-symbols-rounded" aria-hidden="true">delete</span>
            </button>
          </div>
        `;
      })
      .join('');
  }

  /* ========================================================================
     VIEW A: PETA KISI-KISI (#examMapContainer)
     ======================================================================== */
  function renderMapView() {
    if (!mapContainer) return;
    const pack = getActivePack();

    if (!pack) {
      mapContainer.innerHTML = renderStateCard({
        icon: 'fact_check',
        title: 'Mulai Persiapan Ujian Berbasis Kisi-Kisi',
        desc: 'Buat Paket Ujian per mata pelajaran, unggah file Kisi-Kisi dan seluruh PDF/PPT/catatan materi, lalu AI akan memetakan rangkuman terpadu lengkap dengan sitasi halaman yang bisa diklik.',
        actionsHtml: `
          <button type="button" class="btn btn-primary btn-pill" data-exam-action="create-pack">
            <span class="material-symbols-rounded" aria-hidden="true">add_task</span>
            <span>Buat Paket Ujian Baru</span>
          </button>
        `
      });
      return;
    }

    if (state.isScanningKisi) {
      mapContainer.innerHTML = renderProgressiveLoading({
        title: `Memindai Kisi-Kisi "${pack.title}"`,
        desc: state.kisiStatusMsg || 'Membaca struktur nomor indikator, bab, dan level kognitif dengan Gemini Native Multimodal...',
        steps: ['Membaca berkas kisi-kisi', 'Ekstraksi daftar indikator', 'Menyimpan ke Cloud Firestore'],
        activeIndex: 1
      });
      return;
    }

    const stats = computePackStats(pack);
    const sources = getSourcesForPack(pack.id);
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    const noteText = String(pack.pinnedNote || '');
    const isNoteOpen = state.pinnedNoteOpen || noteText.length > 0;

    const filteredIndicators = indicators.filter((ind) => {
      if (state.indicatorFilter === 'unmastered') return !ind.mastered;
      if (state.indicatorFilter === 'gaps') return !ind.coverageStatus || ind.coverageStatus === 'missing' || ind.coverageStatus === 'partial';
      if (state.indicatorFilter === 'covered') return ind.coverageStatus === 'covered';
      return true;
    });

    const readinessHtml = `
      <section class="liquid-progress-card ai-reveal">
        <div class="liquid-progress-header">
          <div>
            <h2 class="liquid-progress-title">${escapeHtml(pack.title)}</h2>
            <p class="section-meta">${escapeHtml(getSubjectName(pack.subjectId))} | ${stats.mastered} dari ${stats.total} indikator dikuasai | ${sources.length} file materi</p>
          </div>
          <span class="liquid-progress-value">${stats.readinessPct}%</span>
        </div>

        <div class="liquid-progress-track" role="progressbar" aria-valuenow="${stats.readinessPct}" aria-valuemin="0" aria-valuemax="100">
          <div class="liquid-progress-fill" style="width: ${stats.readinessPct}%;"></div>
        </div>

        <div class="liquid-readiness-stats">
          <div class="summary-meta-row">
            <span class="gap-badge gap-covered">
              <span class="material-symbols-rounded" aria-hidden="true">check_circle</span>
              <span>Tercakup: ${stats.covered}</span>
            </span>
            <span class="gap-badge gap-partial">
              <span class="material-symbols-rounded" aria-hidden="true">timelapse</span>
              <span>Sebagian: ${stats.partial}</span>
            </span>
            <span class="gap-badge gap-missing">
              <span class="material-symbols-rounded" aria-hidden="true">warning</span>
              <span>Celah: ${stats.missing}</span>
            </span>
          </div>

          <div class="toolbar-group">
            ${pack.kisiFile ? `
              <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="preview-kisi">
                <span class="material-symbols-rounded" aria-hidden="true">visibility</span>
                <span>Pratinjau Kisi-Kisi</span>
              </button>
            ` : ''}
            <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="goto-sources">
              <span class="material-symbols-rounded" aria-hidden="true">folder_special</span>
              <span>Sumber &amp; Celah</span>
            </button>
            <button type="button" class="btn btn-glass-accent btn-sm" data-exam-action="add-indicator">
              <span class="material-symbols-rounded" aria-hidden="true">add</span>
              <span>Indikator</span>
            </button>
            <button type="button" class="btn btn-primary btn-sm" data-exam-action="start-exam-sim">
              <span class="material-symbols-rounded" aria-hidden="true">timer</span>
              <span>Simulasi Ujian</span>
            </button>
          </div>
        </div>
      </section>
    `;

    const pinnedNoteHtml = `
      <section class="pinned-note-card" aria-label="Catatan Khusus Paket Ujian">
        <div class="pinned-note-header">
          <button type="button" class="pinned-note-toggle" id="btnToggleExamPinnedNote" aria-expanded="${isNoteOpen}">
            <span class="material-symbols-rounded" aria-hidden="true">push_pin</span>
            <span>Catatan Guru / Fokus Ujian (Terhubung ke Simulasi &amp; Tutor AI)</span>
          </button>
          <span class="pinned-note-status ${noteText ? 'is-saved' : ''}" id="examPinnedNoteStatus">${noteText ? 'Tersimpan' : 'Opsional'}</span>
        </div>
        <div class="pinned-note-body" id="examPinnedNoteBody" ${isNoteOpen ? '' : 'hidden'}>
          <label for="examPinnedNoteInput" class="sr-only">Catatan pribadi paket ujian</label>
          <textarea id="examPinnedNoteInput" class="pinned-note-textarea" placeholder="Contoh: Nomor 14 dan 18 wajib hafal penurunan rumus energi mekanik dan konversi satuan SI...">${escapeHtml(noteText)}</textarea>
          <p class="pinned-note-hint">Tersimpan otomatis ke Cloud Firestore dan dijadikan prioritas AI saat menyusun soal ujian maupun menjawab di Tutor AI.</p>
        </div>
      </section>
    `;

    if (!indicators.length) {
      mapContainer.innerHTML = `
        ${readinessHtml}
        ${pinnedNoteHtml}
        ${renderStateCard({
          icon: 'upload_file',
          title: 'Belum Ada Daftar Indikator Kisi-Kisi',
          desc: 'Unggah file Kisi-Kisi (PDF, DOCX, PPTX, foto tabel, atau teks) di tab Sumber & Celah untuk dipindai otomatis, atau tambahkan indikator secara manual.',
          actionsHtml: `
            <button type="button" class="btn btn-primary btn-pill" data-exam-action="goto-sources">
              <span class="material-symbols-rounded" aria-hidden="true">upload_file</span>
              <span>Unggah Kisi-Kisi &amp; Materi</span>
            </button>
            <button type="button" class="btn btn-glass-subtle btn-pill" data-exam-action="add-indicator">
              <span class="material-symbols-rounded" aria-hidden="true">add</span>
              <span>Tambah Indikator Manual</span>
            </button>
          `
        })}
      `;
      return;
    }

    const toolbarHtml = `
      <div class="exam-map-toolbar">
        <div class="toolbar-group">
          <button type="button" class="btn btn-sm ${state.indicatorFilter === 'all' ? 'btn-glass-accent' : 'btn-glass-subtle'}" data-ind-filter="all">Semua (${stats.total})</button>
          <button type="button" class="btn btn-sm ${state.indicatorFilter === 'unmastered' ? 'btn-glass-accent' : 'btn-glass-subtle'}" data-ind-filter="unmastered">Belum Dikuasai (${stats.total - stats.mastered})</button>
          <button type="button" class="btn btn-sm ${state.indicatorFilter === 'gaps' ? 'btn-glass-accent' : 'btn-glass-subtle'}" data-ind-filter="gaps">Celah &amp; Sebagian (${stats.missing + stats.partial})</button>
          <button type="button" class="btn btn-sm ${state.indicatorFilter === 'covered' ? 'btn-glass-accent' : 'btn-glass-subtle'}" data-ind-filter="covered">Tercakup (${stats.covered})</button>
        </div>
        <div class="toolbar-group">
          <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="expand-all">Buka Semua</button>
          <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="collapse-all">Tutup Semua</button>
        </div>
      </div>
    `;

    const indicatorCardsHtml = filteredIndicators.length
      ? `
        <div class="indicator-list">
          ${filteredIndicators
            .map((ind) => {
              const isExpanded = state.expandedIds.has(ind.id);
              const cov = ind.coverageStatus || 'missing';
              const covBadge = cov === 'covered'
                ? '<span class="gap-badge gap-covered"><span class="material-symbols-rounded" aria-hidden="true">check_circle</span><span>Tercakup</span></span>'
                : cov === 'partial'
                  ? '<span class="gap-badge gap-partial"><span class="material-symbols-rounded" aria-hidden="true">timelapse</span><span>Sebagian</span></span>'
                  : '<span class="gap-badge gap-missing"><span class="material-symbols-rounded" aria-hidden="true">warning</span><span>Belum Ada Materi</span></span>';

              const sourceBadgesHtml = Array.isArray(ind.sourceFiles) && ind.sourceFiles.length
                ? `
                  <div class="summary-meta-row" style="margin-top: 10px;">
                    <span class="section-meta" style="font-size: 0.74rem;">Sumber terhubung:</span>
                    ${ind.sourceFiles.map((f) => renderCitationBadgesHtml(decodeHtmlEntities(f))).join('')}
                  </div>
                `
                : '';

              const summaryBodyHtml = ind.mappedSummary
                ? `<div class="indicator-prose rendered-md">${createRichFragmentHtml(ind.mappedSummary)}</div>${sourceBadgesHtml}`
                : `
                  <div class="state-card state-card-compact">
                    <p class="state-desc">Materi untuk indikator ini belum ditemukan di file sumber yang sudah dipindai. Unggah bab pendukungnya di tab Sumber &amp; Celah lalu pindai ulang.</p>
                    <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-exam-action="goto-sources">Tambahkan File Materi</button>
                  </div>
                `;

              return `
                <article class="indicator-card ${ind.mastered ? 'is-mastered' : ''} ${isExpanded ? 'is-expanded' : ''}" data-indicator-id="${escapeHtml(ind.id)}">
                  <div class="indicator-card-header">
                    <button
                      type="button"
                      class="liquid-checkbox ${ind.mastered ? 'is-checked' : ''}"
                      data-toggle-mastered="${escapeHtml(ind.id)}"
                      role="checkbox"
                      aria-checked="${Boolean(ind.mastered)}"
                      aria-label="Tandai indikator nomor ${escapeHtml(ind.nomor)} sebagai dikuasai"
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><polyline points="3.2 8.4 6.6 11.8 13 4.8"></polyline></svg>
                    </button>

                    <button
                      type="button"
                      class="indicator-title-btn"
                      data-toggle-expand="${escapeHtml(ind.id)}"
                      aria-expanded="${isExpanded}"
                    >
                      <span class="indicator-top-line">
                        <span class="indicator-num-badge">No. ${escapeHtml(ind.nomor)}</span>
                        <span class="meta-chip">${escapeHtml(ind.bab)}</span>
                        ${ind.levelKognitif ? `<span class="meta-chip meta-chip-accent">${escapeHtml(ind.levelKognitif)}</span>` : ''}
                        ${ind.bentukSoal ? `<span class="meta-chip">${escapeHtml(ind.bentukSoal)}</span>` : ''}
                        ${covBadge}
                      </span>
                      <span class="indicator-text">${escapeHtml(ind.indikator)}</span>
                    </button>

                    <button
                      type="button"
                      class="icon-btn icon-btn-sm indicator-expand-icon"
                      data-toggle-expand="${escapeHtml(ind.id)}"
                      aria-label="${isExpanded ? 'Tutup rincian indikator' : 'Buka rincian indikator'}"
                    >
                      <span class="material-symbols-rounded" aria-hidden="true">expand_more</span>
                    </button>
                  </div>

                  <div class="indicator-body" ${isExpanded ? '' : 'hidden'}>
                    <div class="indicator-body-inner">
                      ${summaryBodyHtml}
                      <div class="indicator-actions">
                        <div class="toolbar-group">
                          <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-drill-indicator="${escapeHtml(ind.id)}">
                            <span class="material-symbols-rounded" aria-hidden="true">quiz</span>
                            <span>Latih Indikator Ini</span>
                          </button>
                          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-ask-indicator="${escapeHtml(ind.id)}">
                            <span class="material-symbols-rounded" aria-hidden="true">forum</span>
                            <span>Tanya Tutor AI</span>
                          </button>
                        </div>
                        <div class="toolbar-group">
                          <button type="button" class="icon-btn icon-btn-sm" data-edit-indicator="${escapeHtml(ind.id)}" aria-label="Edit indikator">
                            <span class="material-symbols-rounded" aria-hidden="true">edit</span>
                          </button>
                          <button type="button" class="icon-btn icon-btn-sm" data-delete-indicator="${escapeHtml(ind.id)}" aria-label="Hapus indikator">
                            <span class="material-symbols-rounded" aria-hidden="true">delete</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      `
      : renderStateCard({
          icon: 'filter_alt_off',
          title: 'Tidak Ada Indikator Pada Filter Ini',
          desc: 'Ubah filter di atas ke "Semua" untuk melihat seluruh daftar indikator kisi-kisi.',
          compact: true
        });

    mapContainer.innerHTML = `
      ${readinessHtml}
      ${pinnedNoteHtml}
      ${toolbarHtml}
      ${indicatorCardsHtml}
    `;

    enhanceRenderedContainer(mapContainer);
  }

  /* ========================================================================
     VIEW B: SUMBER MATERI & MATRIKS CELAH (#examSourcesContainer)
     ======================================================================== */
  function renderSourcesView() {
    if (!sourcesContainer) return;
    const pack = getActivePack();

    if (!pack) {
      sourcesContainer.innerHTML = renderStateCard({
        icon: 'folder_special',
        title: 'Pilih atau Buat Paket Ujian Terlebih Dahulu',
        desc: 'Setiap Paket Ujian menyimpan 1 file Kisi-Kisi dan banyak file materi pendukung yang dipindai satu per satu oleh Gemini.',
        actionsHtml: `
          <button type="button" class="btn btn-primary btn-pill" data-exam-action="create-pack">Buat Paket Ujian Baru</button>
        `
      });
      return;
    }

    const sources = getSourcesForPack(pack.id);
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    const kisiFile = pack.kisiFile || null;
    const pendingCount = sources.filter((s) => s.scanStatus !== 'done').length;
    const gapIndicators = indicators.filter((i) => !i.coverageStatus || i.coverageStatus === 'missing' || i.coverageStatus === 'partial');

    const kisiSlotHtml = `
      <section class="upload-slot-card">
        <div class="upload-slot-header">
          <h3 class="upload-slot-title">
            <span class="material-symbols-rounded" aria-hidden="true">fact_check</span>
            <span>1. File Kisi-Kisi Ujian</span>
          </h3>
          <span class="meta-chip meta-chip-accent">${indicators.length} Indikator</span>
        </div>

        <input type="file" id="examKisiFileInput" accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv" hidden>

        ${kisiFile ? `
          <div class="selected-file-banner" style="margin-top: 0;">
            <span class="material-symbols-rounded" aria-hidden="true">description</span>
            <div class="selected-file-meta">
              <strong>${escapeHtml(decodeHtmlEntities(kisiFile.fileName || kisiFile.title || 'Kisi-Kisi'))}</strong>
              <span>${escapeHtml(String(kisiFile.fileType || 'FILE').toUpperCase())} | ${formatFileSize(kisiFile.fileSize || 0)}</span>
            </div>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="preview-kisi">
              <span class="material-symbols-rounded" aria-hidden="true">visibility</span>
              <span>Pratinjau</span>
            </button>
            <button type="button" class="btn btn-glass-accent btn-sm" data-exam-action="rescan-kisi" ${state.isScanningKisi ? 'disabled' : ''}>
              <span class="material-symbols-rounded" aria-hidden="true">refresh</span>
              <span>Pindai Ulang</span>
            </button>
            <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="pick-kisi" ${state.isScanningKisi ? 'disabled' : ''}>
              <span class="material-symbols-rounded" aria-hidden="true">upload_file</span>
              <span>Ganti File</span>
            </button>
          </div>
        ` : `
          <div class="dropzone glass-spotlight" id="examKisiDropzone" tabindex="0" role="button" aria-label="Unggah file kisi-kisi ujian">
            <span class="dropzone-orb" aria-hidden="true">
              <span class="material-symbols-rounded dropzone-icon">fact_check</span>
            </span>
            <p class="dropzone-title">Unggah Kisi-Kisi Ujian</p>
            <p class="dropzone-hint">PDF, DOCX, PPTX, foto tabel kisi-kisi (PNG/JPG), atau teks. AI langsung mengekstrak seluruh nomor indikator.</p>
          </div>
        `}
      </section>
    `;

    const sourcesSlotHtml = `
      <section class="upload-slot-card">
        <div class="upload-slot-header">
          <h3 class="upload-slot-title">
            <span class="material-symbols-rounded" aria-hidden="true">library_books</span>
            <span>2. Materi Pendukung (Multi-File)</span>
          </h3>
          <span class="meta-chip">${sources.length} Berkas</span>
        </div>

        <input type="file" id="examSourcesFileInput" accept=".pdf,.docx,.pptx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv" multiple hidden>

        <div class="dropzone glass-spotlight" id="examSourcesDropzone" tabindex="0" role="button" aria-label="Unggah banyak file materi pendukung">
          <span class="dropzone-orb" aria-hidden="true">
            <span class="material-symbols-rounded dropzone-icon">upload_file</span>
          </span>
          <p class="dropzone-title">Tambahkan 1 atau Banyak File Materi</p>
          <p class="dropzone-hint">Unggah seluruh bab PDF, slide PPTX, modul Word, atau foto catatan. File PDF disimpan lokal untuk pratinjau Split-View instan.</p>
        </div>
      </section>
    `;

    const scanStatusBanner = state.isScanningSources || state.isScanningKisi
      ? `
        <div class="groq-status-banner">
          <span class="btn-inline-spinner" aria-hidden="true"></span>
          <span>${escapeHtml(state.scanProgressMsg || state.kisiStatusMsg || 'Sedang memindai berkas dengan Gemini Native Multimodal...')}</span>
        </div>
      `
      : '';

    const sourceListHtml = sources.length
      ? `
        <div class="scan-file-list">
          ${sources
            .map((src) => {
              const status = src.scanStatus || 'pending';
              const findingsCount = Array.isArray(src.extractedFindings) ? src.extractedFindings.length : 0;
              const statusBadge = status === 'done'
                ? `<span class="scan-file-status scan-status-done">Selesai (${findingsCount} cocok)</span>`
                : status === 'scanning'
                  ? '<span class="scan-file-status scan-status-scanning">Memindai...</span>'
                  : status === 'error'
                    ? '<span class="scan-file-status scan-status-error">Gagal</span>'
                    : '<span class="scan-file-status scan-status-pending">Menunggu</span>';

              const cleanName = decodeHtmlEntities(src.fileName || src.title || 'Dokumen');

              return `
                <div class="scan-file-row">
                  <div class="scan-file-info">
                    <span class="doc-type-icon" aria-hidden="true">
                      <span class="material-symbols-rounded">${src.fileType === 'pdf' ? 'picture_as_pdf' : src.fileType === 'image' ? 'image' : 'description'}</span>
                    </span>
                    <div style="min-width: 0; flex: 1 1 auto;">
                      <div class="scan-file-name" title="${escapeHtml(cleanName)}">${escapeHtml(cleanName)}</div>
                      <div class="scan-file-meta">
                        ${escapeHtml(String(src.fileType || 'FILE').toUpperCase())} | ${formatFileSize(src.fileSize || 0)}
                        ${src.scanError ? ` | ${escapeHtml(src.scanError)}` : ''}
                      </div>
                    </div>
                  </div>

                  <div class="toolbar-group">
                    ${statusBadge}
                    <button
                      type="button"
                      class="btn btn-glass-subtle btn-sm"
                      data-preview-source="${escapeHtml(src.id)}"
                      title="Buka pratinjau ${escapeHtml(cleanName)} di Split-View"
                    >
                      <span class="material-symbols-rounded" aria-hidden="true">visibility</span>
                      <span>Pratinjau</span>
                    </button>
                    <button
                      type="button"
                      class="btn btn-glass-accent btn-sm"
                      data-scan-single-source="${escapeHtml(src.id)}"
                      ${state.isScanningSources || !indicators.length ? 'disabled' : ''}
                    >
                      <span class="material-symbols-rounded" aria-hidden="true">document_scanner</span>
                      <span>Pindai</span>
                    </button>
                    <button
                      type="button"
                      class="icon-btn icon-btn-sm"
                      data-delete-source="${escapeHtml(src.id)}"
                      aria-label="Hapus berkas ${escapeHtml(cleanName)}"
                      ${state.isScanningSources ? 'disabled' : ''}
                    >
                      <span class="material-symbols-rounded" aria-hidden="true">delete</span>
                    </button>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      `
      : `
        <div class="state-card state-card-compact">
          <p class="state-desc">Belum ada berkas materi pendukung di paket ini. Tambahkan PDF/PPT/catatan di kotak sebelah kanan atas.</p>
        </div>
      `;

    const scanPipelineCardHtml = `
      <section class="scan-visualizer-card">
        <div class="upload-slot-header" style="flex-wrap: wrap;">
          <div>
            <h3 class="upload-slot-title">
              <span class="material-symbols-rounded" aria-hidden="true">radar</span>
              <span>Antrean Pemindaian &amp; Pemetaan Materi</span>
            </h3>
            <p class="section-meta">Setiap file dipindai terpisah agar anti-halusinasi, lalu disintesis menjadi rangkuman terpadu per nomor kisi-kisi.</p>
          </div>
          <div class="toolbar-group">
            <button
              type="button"
              class="btn btn-primary btn-pill btn-sm"
              data-exam-action="scan-pending"
              ${state.isScanningSources || !sources.length || !indicators.length ? 'disabled' : ''}
            >
              <span class="material-symbols-rounded" aria-hidden="true">play_arrow</span>
              <span>${pendingCount > 0 ? `Pindai ${pendingCount} File & Petakan` : 'Sintesis Ulang Peta'}</span>
            </button>
            <button
              type="button"
              class="btn btn-glass-subtle btn-pill btn-sm"
              data-exam-action="rescan-all"
              ${state.isScanningSources || !sources.length || !indicators.length ? 'disabled' : ''}
            >
              <span class="material-symbols-rounded" aria-hidden="true">refresh</span>
              <span>Pindai Ulang Semua</span>
            </button>
          </div>
        </div>
        ${scanStatusBanner}
        ${sourceListHtml}
      </section>
    `;

    const gapMatrixHtml = `
      <section class="tonal-card">
        <div class="upload-slot-header">
          <div>
            <h3 class="upload-slot-title">
              <span class="material-symbols-rounded" aria-hidden="true">troubleshoot</span>
              <span>Matriks Celah Kisi-Kisi (${gapIndicators.length} Perlu Perhatian)</span>
            </h3>
            <p class="section-meta">Indikator yang belum tercakup penuh oleh file materi Anda akan tampil di sini.</p>
          </div>
          <button type="button" class="btn btn-glass-subtle btn-sm" data-exam-action="goto-map">Lihat Peta Kisi-Kisi</button>
        </div>

        ${gapIndicators.length ? `
          <div class="gap-matrix-grid">
            ${gapIndicators
              .map((ind) => {
                const isPartial = ind.coverageStatus === 'partial';
                return `
                  <div class="gap-matrix-row">
                    <div style="flex: 1 1 260px; min-width: 0;">
                      <div class="indicator-top-line" style="margin-bottom: 4px;">
                        <span class="indicator-num-badge">No. ${escapeHtml(ind.nomor)}</span>
                        <span class="meta-chip">${escapeHtml(ind.bab)}</span>
                        <span class="gap-badge ${isPartial ? 'gap-partial' : 'gap-missing'}">
                          <span>${isPartial ? 'Sebagian Tercakup' : 'Materi Belum Ditemukan'}</span>
                        </span>
                      </div>
                      <p class="section-meta" style="color: var(--text-primary);">${escapeHtml(ind.indikator)}</p>
                    </div>
                    <button type="button" class="btn btn-glass-accent btn-sm" data-jump-indicator="${escapeHtml(ind.id)}">Buka di Peta</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        ` : `
          <div class="state-card state-card-compact">
            <p class="state-desc">${indicators.length ? 'Seluruh indikator kisi-kisi sudah tercakup oleh materi pendukung Anda.' : 'Unggah kisi-kisi terlebih dahulu untuk mendeteksi celah materi.'}</p>
          </div>
        `}
      </section>
    `;

    sourcesContainer.innerHTML = `
      <div class="dual-upload-grid">
        ${kisiSlotHtml}
        ${sourcesSlotHtml}
      </div>
      ${scanPipelineCardHtml}
      ${gapMatrixHtml}
    `;
  }

  /* ========================================================================
     UPLOAD & 3-STAGE SEPARATE SCANNING PIPELINE
     ======================================================================== */
  async function handleKisiFileSelected(file) {
    const pack = getActivePack();
    if (!pack || !file) return;

    state.isScanningKisi = true;
    state.kisiStatusMsg = `Membaca file "${file.name}"...`;
    renderSourcesView();
    renderMapView();

    try {
      const parsed = await parseUploadedFile(file, file.name);
      const kisiRecord = {
        ...parsed,
        fileName: parsed.fileName || file.name,
        title: parsed.title || file.name
      };

      // Simpan blob lokal segera ke IndexedDB agar Split-View PDF & rescan bekerja instan
      if (parsed.fileBlob instanceof Blob) {
        await persistLocalBlobSafe(`kisi:${pack.id}`, parsed.fileBlob);
      }

      pack.kisiFile = kisiRecord;
      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);

      state.kisiStatusMsg = 'Mengekstrak seluruh nomor indikator kisi-kisi dengan Gemini Native Multimodal...';
      renderSourcesView();
      renderMapView();

      const extractedIndicators = await extractKisiKisiStructure(
        kisiRecord,
        (msg) => {
          state.kisiStatusMsg = msg;
          renderSourcesView();
          renderMapView();
        },
        pack.id
      );

      if (!extractedIndicators.length) {
        throw new Error('AI tidak menemukan poin indikator yang jelas pada berkas tersebut. Pastikan file kisi-kisi terbaca jelas.');
      }

      pack.indicators = extractedIndicators;
      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);

      // Reset status pemindaian file sumber agar bisa dipetakan ke daftar indikator terbaru
      const sources = getSourcesForPack(pack.id);
      for (const src of sources) {
        src.scanStatus = 'pending';
        src.extractedFindings = [];
        src.scanError = '';
        await db.putItem('examSources', src);
      }

      state.expandedIds.clear();
      if (extractedIndicators[0]) state.expandedIds.add(extractedIndicators[0].id);

      await deps.refreshExamData?.(true);
      showToast(`Berhasil mengekstrak ${extractedIndicators.length} indikator kisi-kisi.`, 'success');
    } catch (err) {
      showToast(err.message || 'Gagal memindai file kisi-kisi.', 'error');
    } finally {
      state.isScanningKisi = false;
      state.kisiStatusMsg = '';
      renderSourcesView();
      renderMapView();
    }
  }

  async function handleRescanKisi() {
    const pack = getActivePack();
    if (!pack || !pack.kisiFile) {
      showToast('Unggah file kisi-kisi terlebih dahulu.', 'error');
      return;
    }

    state.isScanningKisi = true;
    state.kisiStatusMsg = 'Memuat ulang berkas kisi-kisi...';
    renderSourcesView();
    renderMapView();

    try {
      if (!(pack.kisiFile.fileBlob instanceof Blob) && typeof db.getLocalBlob === 'function') {
        const localBlob = await db.getLocalBlob(`kisi:${pack.id}`);
        if (localBlob instanceof Blob) pack.kisiFile.fileBlob = localBlob;
      }

      const extractedIndicators = await extractKisiKisiStructure(
        pack.kisiFile,
        (msg) => {
          state.kisiStatusMsg = msg;
          renderSourcesView();
          renderMapView();
        },
        pack.id
      );

      pack.indicators = extractedIndicators;
      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);

      await deps.refreshExamData?.(true);
      showToast(`Kisi-kisi dipindai ulang: ${extractedIndicators.length} indikator ditemukan.`, 'success');
    } catch (err) {
      showToast(err.message || 'Gagal memindai ulang kisi-kisi.', 'error');
    } finally {
      state.isScanningKisi = false;
      state.kisiStatusMsg = '';
      renderSourcesView();
      renderMapView();
    }
  }

  async function handleAddMaterialSources(fileList) {
    const pack = getActivePack();
    const files = Array.from(fileList || []);
    if (!pack || !files.length) return;

    let addedCount = 0;
    for (const file of files) {
      try {
        const parsed = await parseUploadedFile(file, file.name);
        const sourceId = db.generateId('exsrc');
        const sourceRecord = {
          id: sourceId,
          examPackId: pack.id,
          subjectId: pack.subjectId,
          ...parsed,
          fileName: parsed.fileName || file.name,
          title: parsed.title || file.name,
          scanStatus: 'pending',
          scanError: '',
          extractedFindings: [],
          createdAt: Date.now()
        };

        // Pastikan blob lokal tersimpan permanen di IndexedDB untuk Split-View PDF
        if (parsed.fileBlob instanceof Blob) {
          await persistLocalBlobSafe(`examSources:${sourceId}`, parsed.fileBlob);
        }

        await db.putItem('examSources', sourceRecord);
        addedCount += 1;
      } catch (err) {
        showToast(`Gagal memuat "${file.name}": ${err.message || 'format tidak didukung'}`, 'error');
      }
    }

    if (addedCount > 0) {
      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);
      await deps.refreshExamData?.(true);
      showToast(`${addedCount} file materi berhasil ditambahkan dan siap dipindai.`, 'success');
    }
  }

  async function runSourcesScanAndSynthesize({ onlyPending = true, singleSourceId = '' } = {}) {
    const pack = getActivePack();
    if (!pack) return;
    const indicators = Array.isArray(pack.indicators) ? pack.indicators : [];
    if (!indicators.length) {
      showToast('Unggah atau tambahkan daftar indikator kisi-kisi terlebih dahulu.', 'error');
      return;
    }

    const allSources = getSourcesForPack(pack.id);
    if (!allSources.length) {
      showToast('Tambahkan minimal 1 file materi pendukung terlebih dahulu.', 'error');
      return;
    }

    const targets = singleSourceId
      ? allSources.filter((s) => s.id === singleSourceId)
      : onlyPending
        ? allSources.filter((s) => s.scanStatus !== 'done')
        : allSources;

    state.isScanningSources = true;
    state.scanProgressMsg = 'Memulai pemindaian terpisah per berkas...';
    renderSourcesView();

    try {
      for (let i = 0; i < targets.length; i += 1) {
        const src = targets[i];
        const cleanName = decodeHtmlEntities(src.fileName || src.title || 'Dokumen');
        src.scanStatus = 'scanning';
        src.scanError = '';
        state.scanProgressMsg = `Memindai berkas ${i + 1}/${targets.length}: ${cleanName}...`;
        renderSourcesView();

        try {
          if (!(src.fileBlob instanceof Blob) && typeof db.getLocalBlob === 'function') {
            const localBlob = await db.getLocalBlob(`examSources:${src.id}`);
            if (localBlob instanceof Blob) src.fileBlob = localBlob;
          }

          const findings = await scanSingleSourceAgainstIndicators(src, indicators, (msg) => {
            state.scanProgressMsg = `[${cleanName}] ${msg}`;
            renderSourcesView();
          });

          src.extractedFindings = findings;
          src.scanStatus = 'done';
          src.scanError = '';
          await db.putItem('examSources', src);
        } catch (err) {
          src.scanStatus = 'error';
          src.scanError = err.message || 'Gagal memindai berkas.';
          await db.putItem('examSources', src);
          showToast(`Gagal memindai "${cleanName}": ${src.scanError}`, 'error');
        }
      }

      state.scanProgressMsg = 'Menyusun rangkuman terpadu lintas dokumen per nomor kisi-kisi...';
      renderSourcesView();

      const updatedIndicators = await synthesizeExamPackMap(indicators, allSources, (msg) => {
        state.scanProgressMsg = msg;
        renderSourcesView();
      });

      pack.indicators = updatedIndicators;
      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);

      await deps.refreshExamData?.(true);
      showToast('Pemindaian dan pemetaan kisi-kisi selesai! Klik sitasi halaman untuk membuka Split-View PDF.', 'success');
    } catch (err) {
      showToast(err.message || 'Terjadi kendala saat menyintesis peta kisi-kisi.', 'error');
    } finally {
      state.isScanningSources = false;
      state.scanProgressMsg = '';
      renderSourcesView();
      renderMapView();
    }
  }

  /* ========================================================================
     MODALS: PACK CRUD & INDICATOR CRUD
     ======================================================================== */
  function openExamPackModal(editPack = null) {
    const titleEl = document.getElementById('examPackModalTitle');
    const editIdEl = document.getElementById('examPackEditId');
    const subjSel = document.getElementById('examPackSubjectSelect');
    const nameInput = document.getElementById('examPackTitleInput');

    if (subjSel) {
      subjSel.innerHTML = getSubjects()
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
        .join('');
      if (editPack?.subjectId) subjSel.value = editPack.subjectId;
      else if (state.subjectFilter !== 'all') subjSel.value = state.subjectFilter;
    }

    if (titleEl) titleEl.textContent = editPack ? 'Edit Paket Ujian' : 'Buat Paket Ujian Baru';
    if (editIdEl) editIdEl.value = editPack?.id || '';
    if (nameInput) nameInput.value = editPack?.title || '';

    openModal('examPackModal');
  }

  function openIndicatorModal(editInd = null) {
    const pack = getActivePack();
    if (!pack) {
      showToast('Buat atau pilih Paket Ujian terlebih dahulu.', 'error');
      return;
    }

    const titleEl = document.getElementById('indicatorModalTitle');
    const editIdEl = document.getElementById('indicatorEditId');
    const nomorEl = document.getElementById('indicatorNomorInput');
    const babEl = document.getElementById('indicatorBabInput');
    const textEl = document.getElementById('indicatorTextInput');
    const levelEl = document.getElementById('indicatorLevelInput');
    const formEl = document.getElementById('indicatorFormInput');
    const keywordsEl = document.getElementById('indicatorKeywordsInput');

    const nextNum = String((pack.indicators?.length || 0) + 1);
    if (titleEl) titleEl.textContent = editInd ? 'Edit Indikator Kisi-Kisi' : 'Tambah Indikator Kisi-Kisi';
    if (editIdEl) editIdEl.value = editInd?.id || '';
    if (nomorEl) nomorEl.value = editInd?.nomor || nextNum;
    if (babEl) babEl.value = editInd?.bab || '';
    if (textEl) textEl.value = editInd?.indikator || '';
    if (levelEl) levelEl.value = editInd?.levelKognitif || '';
    if (formEl) formEl.value = editInd?.bentukSoal || '';
    if (keywordsEl) keywordsEl.value = Array.isArray(editInd?.kataKunci) ? editInd.kataKunci.join(', ') : '';

    openModal('indicatorModal');
  }

  /* ========================================================================
     EVENT BINDINGS
     ======================================================================== */
  function bindEvents() {
    document.getElementById('btnCreateExamPack')?.addEventListener('click', () => openExamPackModal(null));

    subjectFilterEl?.addEventListener('change', () => {
      state.subjectFilter = subjectFilterEl.value || 'all';
      renderSidebar();
    });

    packListEl?.addEventListener('click', async (event) => {
      const delBtn = event.target.closest('[data-delete-exampack]');
      if (delBtn) {
        const packId = delBtn.getAttribute('data-delete-exampack');
        const pack = getExamPacks().find((p) => p.id === packId);
        const ok = await confirmAction({
          title: `Hapus Paket "${pack?.title || 'Ujian'}"?`,
          message: 'Kisi-kisi, daftar materi sumber, rangkuman terpadu, dan riwayat chat paket ini akan dihapus permanen.',
          confirmLabel: 'Hapus Paket',
          danger: true
        });
        if (!ok) return;
        await deletePackRecord(packId);
        if (state.activePackId === packId) state.activePackId = null;
        await deps.refreshExamData?.(true);
        await deps.onActivePackChanged?.();
        showToast('Paket ujian dihapus.');
        return;
      }

      const editBtn = event.target.closest('[data-edit-exampack]');
      if (editBtn) {
        const packId = editBtn.getAttribute('data-edit-exampack');
        const pack = getExamPacks().find((p) => p.id === packId);
        if (pack) openExamPackModal(pack);
        return;
      }

      const selBtn = event.target.closest('[data-select-exampack]');
      if (selBtn) {
        state.activePackId = selBtn.getAttribute('data-select-exampack');
        state.expandedIds.clear();
        state.pinnedNoteOpen = false;
        renderSidebar();
        renderMapView();
        renderSourcesView();
        await deps.onActivePackChanged?.();
      }
    });

    document.getElementById('examPackForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const editId = (document.getElementById('examPackEditId')?.value || '').trim();
      const subjectId = document.getElementById('examPackSubjectSelect')?.value || 'subj_default';
      const title = (document.getElementById('examPackTitleInput')?.value || '').trim();
      if (!title) return;

      if (editId) {
        const existing = getExamPacks().find((p) => p.id === editId);
        if (existing) {
          existing.subjectId = subjectId;
          existing.title = title;
          existing.updatedAt = Date.now();
          await db.putItem('examPacks', existing);
        }
      } else {
        const newPack = {
          id: db.generateId('expack'),
          subjectId,
          title,
          kisiFile: null,
          indicators: [],
          pinnedNote: '',
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        await db.putItem('examPacks', newPack);
        state.activePackId = newPack.id;
      }

      closeModal('examPackModal');
      await deps.refreshExamData?.(true);
      await deps.onActivePackChanged?.();
      if (!editId) {
        deps.onNavigateView?.('exam-sources');
      }
      showToast(editId ? 'Paket ujian diperbarui.' : `Paket "${title}" dibuat. Unggah kisi-kisi dan file materi sekarang.`, 'success');
    });

    document.getElementById('indicatorForm')?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const pack = getActivePack();
      if (!pack) return;

      const editId = (document.getElementById('indicatorEditId')?.value || '').trim();
      const nomor = (document.getElementById('indicatorNomorInput')?.value || '').trim();
      const bab = (document.getElementById('indicatorBabInput')?.value || '').trim();
      const indikator = (document.getElementById('indicatorTextInput')?.value || '').trim();
      const levelKognitif = (document.getElementById('indicatorLevelInput')?.value || '').trim();
      const bentukSoal = (document.getElementById('indicatorFormInput')?.value || '').trim();
      const kataKunci = (document.getElementById('indicatorKeywordsInput')?.value || '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);

      if (!nomor || !bab || !indikator) return;
      if (!Array.isArray(pack.indicators)) pack.indicators = [];

      if (editId) {
        const target = pack.indicators.find((i) => i.id === editId);
        if (target) {
          target.nomor = nomor;
          target.bab = bab;
          target.indikator = indikator;
          target.levelKognitif = levelKognitif;
          target.bentukSoal = bentukSoal;
          target.kataKunci = kataKunci;
        }
      } else {
        const newInd = {
          id: db.generateId('ind'),
          nomor,
          bab,
          indikator,
          levelKognitif,
          bentukSoal,
          kataKunci,
          mastered: false,
          coverageStatus: 'missing',
          mappedSummary: '',
          sourceFiles: []
        };
        pack.indicators.push(newInd);
        state.expandedIds.add(newInd.id);
      }

      pack.updatedAt = Date.now();
      await db.putItem('examPacks', pack);
      closeModal('indicatorModal');
      await deps.refreshExamData?.(true);
      showToast(editId ? 'Indikator diperbarui.' : 'Indikator baru ditambahkan.', 'success');
    });

    // Map View Interactions
    mapContainer?.addEventListener('click', async (event) => {
      const pack = getActivePack();

      const noteToggle = event.target.closest('#btnToggleExamPinnedNote');
      if (noteToggle) {
        const body = document.getElementById('examPinnedNoteBody');
        if (body) {
          const nextOpen = body.hidden;
          body.hidden = !nextOpen;
          state.pinnedNoteOpen = nextOpen;
          noteToggle.setAttribute('aria-expanded', String(nextOpen));
        }
        return;
      }

      const filterBtn = event.target.closest('[data-ind-filter]');
      if (filterBtn) {
        state.indicatorFilter = filterBtn.getAttribute('data-ind-filter') || 'all';
        renderMapView();
        return;
      }

      const actionBtn = event.target.closest('[data-exam-action]');
      if (actionBtn) {
        const act = actionBtn.getAttribute('data-exam-action');
        if (act === 'create-pack') {
          openExamPackModal(null);
        } else if (act === 'goto-sources') {
          deps.onNavigateView?.('exam-sources');
        } else if (act === 'add-indicator') {
          openIndicatorModal(null);
        } else if (act === 'start-exam-sim') {
          deps.onNavigateView?.('quiz', { forceSubmode: 'exam' });
        } else if (act === 'preview-kisi' && pack?.kisiFile) {
          deps.onOpenPreview?.({
            sourceId: pack.id,
            fileName: pack.kisiFile.fileName || pack.kisiFile.title || '',
            page: 1,
            mode: 'exam-prep',
            triggerEl: actionBtn
          });
        } else if (act === 'expand-all' && pack?.indicators) {
          pack.indicators.forEach((i) => state.expandedIds.add(i.id));
          renderMapView();
        } else if (act === 'collapse-all') {
          state.expandedIds.clear();
          renderMapView();
        }
        return;
      }

      const checkBtn = event.target.closest('[data-toggle-mastered]');
      if (checkBtn && pack) {
        const indId = checkBtn.getAttribute('data-toggle-mastered');
        const target = pack.indicators?.find((i) => i.id === indId);
        if (target) {
          target.mastered = !target.mastered;
          pack.updatedAt = Date.now();
          await db.putItem('examPacks', pack);
          await deps.refreshExamData?.(true);
        }
        return;
      }

      const expandBtn = event.target.closest('[data-toggle-expand]');
      if (expandBtn) {
        const indId = expandBtn.getAttribute('data-toggle-expand');
        if (state.expandedIds.has(indId)) state.expandedIds.delete(indId);
        else state.expandedIds.add(indId);
        renderMapView();
        return;
      }

      const drillBtn = event.target.closest('[data-drill-indicator]');
      if (drillBtn && pack) {
        const indId = drillBtn.getAttribute('data-drill-indicator');
        const ind = pack.indicators?.find((i) => i.id === indId);
        if (ind) {
          await deps.onStartIndicatorDrill?.(pack, ind, getSourcesForPack(pack.id));
        }
        return;
      }

      const askBtn = event.target.closest('[data-ask-indicator]');
      if (askBtn && pack) {
        const indId = askBtn.getAttribute('data-ask-indicator');
        const ind = pack.indicators?.find((i) => i.id === indId);
        if (ind) deps.onAskIndicatorInChat?.(ind);
        return;
      }

      const editIndBtn = event.target.closest('[data-edit-indicator]');
      if (editIndBtn && pack) {
        const indId = editIndBtn.getAttribute('data-edit-indicator');
        const ind = pack.indicators?.find((i) => i.id === indId);
        if (ind) openIndicatorModal(ind);
        return;
      }

      const delIndBtn = event.target.closest('[data-delete-indicator]');
      if (delIndBtn && pack) {
        const indId = delIndBtn.getAttribute('data-delete-indicator');
        const ind = pack.indicators?.find((i) => i.id === indId);
        const ok = await confirmAction({
          title: `Hapus Indikator No. ${ind?.nomor || ''}?`,
          message: 'Indikator ini akan dihapus dari daftar kisi-kisi paket ujian aktif.',
          confirmLabel: 'Hapus Indikator',
          danger: true
        });
        if (!ok) return;
        pack.indicators = (pack.indicators || []).filter((i) => i.id !== indId);
        pack.updatedAt = Date.now();
        await db.putItem('examPacks', pack);
        await deps.refreshExamData?.(true);
        showToast('Indikator dihapus.');
      }
    });

    mapContainer?.addEventListener('input', (event) => {
      if (event.target.id !== 'examPinnedNoteInput') return;
      const pack = getActivePack();
      if (!pack) return;
      const val = event.target.value;
      const statusEl = document.getElementById('examPinnedNoteStatus');
      if (statusEl) {
        statusEl.textContent = 'Menyimpan...';
        statusEl.classList.remove('is-saved');
      }

      window.clearTimeout(state.pinnedNoteTimer);
      state.pinnedNoteTimer = window.setTimeout(async () => {
        pack.pinnedNote = val;
        pack.updatedAt = Date.now();
        await db.putItem('examPacks', pack);
        const st = document.getElementById('examPinnedNoteStatus');
        if (st) {
          st.textContent = val.trim() ? 'Tersimpan' : 'Opsional';
          st.classList.toggle('is-saved', Boolean(val.trim()));
        }
      }, 500);
    });

    // Sources View Interactions
    sourcesContainer?.addEventListener('click', async (event) => {
      const pack = getActivePack();

      if (event.target.closest('#examKisiDropzone')) {
        document.getElementById('examKisiFileInput')?.click();
        return;
      }

      if (event.target.closest('#examSourcesDropzone')) {
        document.getElementById('examSourcesFileInput')?.click();
        return;
      }

      const actionBtn = event.target.closest('[data-exam-action]');
      if (actionBtn) {
        const act = actionBtn.getAttribute('data-exam-action');
        if (act === 'create-pack') openExamPackModal(null);
        else if (act === 'pick-kisi') document.getElementById('examKisiFileInput')?.click();
        else if (act === 'rescan-kisi') await handleRescanKisi();
        else if (act === 'preview-kisi' && pack?.kisiFile) {
          deps.onOpenPreview?.({
            sourceId: pack.id,
            fileName: pack.kisiFile.fileName || pack.kisiFile.title || '',
            page: 1,
            mode: 'exam-prep',
            triggerEl: actionBtn
          });
        } else if (act === 'scan-pending') {
          await runSourcesScanAndSynthesize({ onlyPending: true });
        } else if (act === 'rescan-all') {
          await runSourcesScanAndSynthesize({ onlyPending: false });
        } else if (act === 'goto-map') {
          deps.onNavigateView?.('exam-map');
        }
        return;
      }

      const previewSrcBtn = event.target.closest('[data-preview-source]');
      if (previewSrcBtn && pack) {
        const srcId = previewSrcBtn.getAttribute('data-preview-source');
        const src = getSourcesForPack(pack.id).find((s) => s.id === srcId);
        if (src) {
          deps.onOpenPreview?.({
            sourceId: src.id,
            fileName: src.fileName || src.title || '',
            page: 1,
            mode: 'exam-prep',
            triggerEl: previewSrcBtn
          });
        }
        return;
      }

      const scanSingleBtn = event.target.closest('[data-scan-single-source]');
      if (scanSingleBtn) {
        const srcId = scanSingleBtn.getAttribute('data-scan-single-source');
        await runSourcesScanAndSynthesize({ onlyPending: false, singleSourceId: srcId });
        return;
      }

      const delSrcBtn = event.target.closest('[data-delete-source]');
      if (delSrcBtn && pack) {
        const srcId = delSrcBtn.getAttribute('data-delete-source');
        const src = getSourcesForPack(pack.id).find((s) => s.id === srcId);
        const cleanName = decodeHtmlEntities(src?.fileName || src?.title || 'berkas');
        const ok = await confirmAction({
          title: `Hapus "${cleanName}"?`,
          message: 'Berkas materi ini akan dihapus dari paket ujian. Anda dapat menyintesis ulang peta kisi-kisi setelahnya.',
          confirmLabel: 'Hapus Berkas',
          danger: true
        });
        if (!ok) return;
        await deleteSourceRecord(srcId);
        await deps.refreshExamData?.(true);
        showToast('Berkas materi dihapus.');
        return;
      }

      const jumpIndBtn = event.target.closest('[data-jump-indicator]');
      if (jumpIndBtn) {
        const indId = jumpIndBtn.getAttribute('data-jump-indicator');
        state.indicatorFilter = 'all';
        state.expandedIds.add(indId);
        deps.onNavigateView?.('exam-map');
        window.requestAnimationFrame(() => {
          const card = mapContainer?.querySelector(`[data-indicator-id="${indId}"]`);
          card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }
    });

    sourcesContainer?.addEventListener('change', async (event) => {
      if (event.target.id === 'examKisiFileInput') {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) await handleKisiFileSelected(file);
        return;
      }
      if (event.target.id === 'examSourcesFileInput') {
        const files = event.target.files;
        if (files && files.length) {
          const copy = Array.from(files);
          event.target.value = '';
          await handleAddMaterialSources(copy);
        }
      }
    });

    sourcesContainer?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target.id === 'examKisiDropzone') {
        event.preventDefault();
        document.getElementById('examKisiFileInput')?.click();
      } else if (event.target.id === 'examSourcesDropzone') {
        event.preventDefault();
        document.getElementById('examSourcesFileInput')?.click();
      }
    });

    ['dragenter', 'dragover'].forEach((evtName) => {
      sourcesContainer?.addEventListener(evtName, (event) => {
        const zone = event.target.closest('#examKisiDropzone, #examSourcesDropzone');
        if (!zone) return;
        event.preventDefault();
        zone.classList.add('is-dragover');
      });
    });

    sourcesContainer?.addEventListener('dragleave', (event) => {
      const zone = event.target.closest('#examKisiDropzone, #examSourcesDropzone');
      if (zone && !zone.contains(event.relatedTarget)) {
        zone.classList.remove('is-dragover');
      }
    });

    sourcesContainer?.addEventListener('drop', async (event) => {
      const kisiZone = event.target.closest('#examKisiDropzone');
      const srcZone = event.target.closest('#examSourcesDropzone');
      if (!kisiZone && !srcZone) return;
      event.preventDefault();
      (kisiZone || srcZone).classList.remove('is-dragover');

      const files = event.dataTransfer?.files;
      if (!files || !files.length) return;
      if (kisiZone) {
        await handleKisiFileSelected(files[0]);
      } else if (srcZone) {
        await handleAddMaterialSources(files);
      }
    });
  }

  bindEvents();

  return {
    renderSidebar,
    renderMapView,
    renderSourcesView,
    getActivePack,
    getActivePackForSubject,
    getSourcesForPack,
    getActivePackChatContext,
    getGapCount,
    resetState
  };
}
