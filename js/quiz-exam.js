/* ==========================================================================
   BELAJAR KAPAN: QUIZ, EXAM SIMULATOR & MISTAKE VAULT CONTROLLER
   - Practice Mode & Timed Exam Simulation (Chat Lock + Ambient Dim)
   - Automatic Active Kisi-Kisi Benchmark Toggle & Pinned Note Injection
   - Focused Topic Drill (Chip Topik) & Focused Indicator Drill (Peta Kisi-Kisi)
   - Subtopic / Indicator Breakdown Accuracy & Cloud Mistake Vault
   ========================================================================== */

import { generateId, putItem, deleteItem } from './db.js';
import { escapeHtml, createRichFragmentHtml, enhanceRenderedContainer } from './renderer.js';
import { generateQuizQuestions, evaluateEssayAnswer } from './ai-agent.js';
import {
  confirmAction,
  showToast,
  renderStateCard,
  renderProgressiveLoading,
  positionSlidingIndicator
} from './ui.js';

const LETTERS = ['A', 'B', 'C', 'D', 'E'];

export function createQuizExamController(deps) {
  const quizContainer = document.getElementById('quizContainer');
  const quizSubmodeToggle = document.getElementById('quizSubmodeToggle');
  const quizSubmodeIndicator = document.getElementById('quizSubmodeIndicator');

  const mistakesContainer = document.getElementById('mistakesContainer');
  const mistakesStat = document.getElementById('mistakesStat');
  const mistakeSubjectFilter = document.getElementById('mistakeSubjectFilter');
  const mistakeExamPackFilterWrap = document.getElementById('mistakeExamPackFilterWrap');
  const mistakeExamPackFilter = document.getElementById('mistakeExamPackFilter');
  const mistakeStatusFilter = document.getElementById('mistakeStatusFilter');
  const btnStartMistakeDrill = document.getElementById('btnStartMistakeDrill');

  let submode = 'practice';
  let useKisiBenchmark = true;
  let session = null;
  let timerIntervalId = null;

  let mSubjectFilter = 'all';
  let mExamPackFilter = 'all';
  let mStatusFilter = 'unmastered';

  function isExamRunning() {
    return Boolean(session && session.mode === 'exam' && session.status === 'active');
  }

  function syncExamLockState(locked) {
    document.documentElement.setAttribute('data-exam-active', locked ? 'true' : 'false');
    document.body.classList.toggle('exam-mode-active', locked);
    deps.onExamLockChange?.(locked);
  }

  function stopTimer() {
    if (timerIntervalId) {
      window.clearInterval(timerIntervalId);
      timerIntervalId = null;
    }
  }

  function resetSession() {
    stopTimer();
    syncExamLockState(false);
    session = null;
    mSubjectFilter = 'all';
    mExamPackFilter = 'all';
    mStatusFilter = 'unmastered';
  }

  function formatTimer(seconds) {
    const safe = Math.max(0, Math.floor(seconds));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function getActiveKisiContext() {
    const appMode = deps.getAppMode();
    if (appMode === 'exam-prep') {
      const pack = deps.getActiveExamPack?.();
      if (pack && Array.isArray(pack.indicators) && pack.indicators.length > 0) {
        return {
          pack,
          sources: deps.getExamSourcesForPack?.(pack.id) || [],
          pinnedNote: pack.pinnedNote || ''
        };
      }
      return { pack: null, sources: [], pinnedNote: '' };
    }

    const activeDoc = deps.getActiveDoc();
    if (!activeDoc) return { pack: null, sources: [], pinnedNote: '' };
    const pack = deps.getActiveExamPackForSubject?.(activeDoc.subjectId) || null;
    return {
      pack,
      sources: pack ? deps.getExamSourcesForPack?.(pack.id) || [] : [],
      pinnedNote: [activeDoc.pinnedNote, pack?.pinnedNote].filter(Boolean).join('\n')
    };
  }

  function buildMappedSummaryText(pack, focusIndicator = null) {
    if (!pack || !Array.isArray(pack.indicators)) return '';
    const list = focusIndicator ? [focusIndicator] : pack.indicators;
    return list
      .filter((ind) => ind.mappedSummary)
      .map((ind) => `[Indikator No. ${ind.nomor}: ${ind.bab}]\n${ind.indikator}\n${ind.mappedSummary}`)
      .join('\n\n');
  }

  function syncSubmodeUI() {
    if (!quizSubmodeToggle) return;
    const buttons = Array.from(quizSubmodeToggle.querySelectorAll('[data-quiz-submode]'));
    let activeBtn = null;
    buttons.forEach((btn) => {
      const isAct = btn.getAttribute('data-quiz-submode') === submode;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
      if (isAct) activeBtn = btn;
    });
    if (activeBtn && quizSubmodeIndicator) {
      positionSlidingIndicator(quizSubmodeToggle, activeBtn, quizSubmodeIndicator);
    }
  }

  function setSubmode(nextSubmode) {
    if (isExamRunning()) {
      showToast('Selesaikan atau batalkan Simulasi Ujian terlebih dahulu sebelum berpindah mode.', 'error');
      return;
    }
    submode = nextSubmode === 'exam' ? 'exam' : 'practice';
    syncSubmodeUI();
    if (!session || session.status === 'finished') {
      session = null;
      renderQuizView();
    }
  }

  /* ========================================================================
     RENDER QUIZ / EXAM CONFIGURATION SCREEN
     ======================================================================== */
  function renderConfigScreen() {
    if (!quizContainer) return;
    const appMode = deps.getAppMode();
    const activeDoc = deps.getActiveDoc();
    const allDocs = deps.getDocuments();
    const { pack, sources } = getActiveKisiContext();

    if (appMode === 'exam-prep') {
      if (!pack) {
        quizContainer.innerHTML = renderStateCard({
          icon: 'timer',
          title: 'Belum Ada Paket Ujian Siap Simulasi',
          desc: 'Buat Paket Ujian dan unggah file Kisi-Kisi serta dokumen materi pendukung terlebih dahulu di tab Sumber & Celah.',
          actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-quiz-action="goto-exam-sources">Buka Sumber &amp; Celah</button>`
        });
        return;
      }

      const defaultCount = submode === 'exam' ? 15 : 8;
      const defaultDuration = submode === 'exam' ? 30 : 0;

      quizContainer.innerHTML = `
        <section class="tonal-card">
          <div class="question-top-meta">
            <div>
              <h2 class="section-title">${submode === 'exam' ? 'Simulasi Ujian Berbasis Kisi-Kisi' : 'Latihan Mandiri Berbasis Kisi-Kisi'}</h2>
              <p class="section-meta">Paket aktif: <strong>${escapeHtml(pack.title)}</strong> (${pack.indicators.length} indikator kisi-kisi, ${sources.length} file materi).</p>
            </div>
            <span class="meta-chip meta-chip-accent">${pack.indicators.length} Indikator</span>
          </div>

          <div class="kisi-toggle-banner">
            <label class="kisi-toggle-label">
              <input type="checkbox" id="chkUseKisiBenchmark" ${useKisiBenchmark ? 'checked' : ''}>
              <span>
                <strong>Gunakan Patokan Kisi-Kisi Aktif (${escapeHtml(pack.title)})</strong><br>
                <span style="font-size: 0.78rem; color: var(--text-secondary);">Soal otomatis mengikuti nomor indikator, level kognitif, bentuk soal, dan catatan pribadi Anda.</span>
              </span>
            </label>
          </div>

          <form id="quizConfigForm">
            <div class="config-grid">
              <div class="form-field">
                <label for="quizCountSelect" class="field-label">Jumlah Soal</label>
                <select id="quizCountSelect" class="input-field">
                  <option value="5" ${defaultCount === 5 ? 'selected' : ''}>5 Soal (Cepat)</option>
                  <option value="8" ${defaultCount === 8 ? 'selected' : ''}>8 Soal</option>
                  <option value="10" ${defaultCount === 10 ? 'selected' : ''}>10 Soal</option>
                  <option value="15" ${defaultCount === 15 ? 'selected' : ''}>15 Soal (Simulasi)</option>
                  <option value="20" ${defaultCount === 20 ? 'selected' : ''}>20 Soal (Penuh)</option>
                </select>
              </div>
              <div class="form-field">
                <label for="quizTypeSelect" class="field-label">Tipe Soal</label>
                <select id="quizTypeSelect" class="input-field">
                  <option value="mixed">Campuran (PG &amp; Esai)</option>
                  <option value="mcq">Pilihan Ganda Saja</option>
                  <option value="essay">Esai / Uraian Saja</option>
                </select>
              </div>
              <div class="form-field">
                <label for="quizDifficultySelect" class="field-label">Tingkat Kesulitan</label>
                <select id="quizDifficultySelect" class="input-field">
                  <option value="Dasar & Pemahaman">Dasar &amp; Pemahaman</option>
                  <option value="Standar UAS" selected>Standar Ujian / UAS</option>
                  <option value="HOTS & Analisis Mendalam">HOTS &amp; Analisis</option>
                </select>
              </div>
              ${submode === 'exam' ? `
                <div class="form-field">
                  <label for="examDurationInput" class="field-label">Durasi Ujian (Menit)</label>
                  <input type="number" id="examDurationInput" class="input-field" min="5" max="180" value="${defaultDuration}">
                </div>
              ` : ''}
            </div>

            <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;">
              <p class="section-meta">${submode === 'exam' ? 'Saat ujian dimulai, panel Tutor AI otomatis terkunci dan latar meredup.' : 'Umpan balik dan pembahasan langsung muncul setelah menjawab tiap soal.'}</p>
              <button type="submit" class="btn btn-primary btn-pill">
                <span class="material-symbols-rounded" aria-hidden="true">${submode === 'exam' ? 'timer' : 'play_arrow'}</span>
                <span>${submode === 'exam' ? 'Mulai Simulasi Ujian' : 'Buat Latihan Soal'}</span>
              </button>
            </div>
          </form>
        </section>
      `;
      return;
    }

    if (!allDocs.length) {
      quizContainer.innerHTML = renderStateCard({
        icon: 'quiz',
        title: 'Belum Ada Dokumen Materi',
        desc: 'Unggah minimal satu dokumen belajar di sidebar kiri untuk membuat latihan soal atau simulasi ujian otomatis.',
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-quiz-action="open-upload">Unggah Dokumen</button>`
      });
      return;
    }

    const sameSubjectDocs = activeDoc
      ? allDocs.filter((d) => d.subjectId === activeDoc.subjectId)
      : allDocs;

    const kisiBannerHtml = pack
      ? `
        <div class="kisi-toggle-banner">
          <label class="kisi-toggle-label">
            <input type="checkbox" id="chkUseKisiBenchmark" ${useKisiBenchmark ? 'checked' : ''}>
            <span>
              <strong>Gunakan Patokan Kisi-Kisi Aktif (${escapeHtml(pack.title)})</strong><br>
              <span style="font-size: 0.78rem; color: var(--text-secondary);">Menyesuaikan gaya soal dan kedalaman analisis dengan ${pack.indicators.length} indikator kisi-kisi mata pelajaran ini.</span>
            </span>
          </label>
        </div>
      `
      : '';

    const docPickerHtml = submode === 'exam'
      ? `
        <div class="form-field" style="margin-bottom: 14px;">
          <span class="field-label">Pilih Sumber Dokumen Simulasi Ujian</span>
          <div class="doc-checkbox-list">
            ${sameSubjectDocs
              .map(
                (doc) => `
                <label class="doc-checkbox-item">
                  <input type="checkbox" name="examDocs" value="${escapeHtml(doc.id)}" ${!activeDoc || doc.id === activeDoc.id ? 'checked' : ''}>
                  <span>${escapeHtml(doc.title)}</span>
                </label>
              `
              )
              .join('')}
          </div>
        </div>
      `
      : `
        <p class="section-meta" style="margin-bottom: 14px;">
          Dokumen aktif: <strong>${escapeHtml(activeDoc ? activeDoc.title : allDocs[0].title)}</strong>
        </p>
      `;

    quizContainer.innerHTML = `
      <section class="tonal-card">
        <h2 class="section-title" style="margin-bottom: 6px;">${submode === 'exam' ? 'Konfigurasi Simulasi Ujian' : 'Buat Latihan Soal Mandiri'}</h2>
        ${docPickerHtml}
        ${kisiBannerHtml}
        <form id="quizConfigForm">
          <div class="config-grid">
            <div class="form-field">
              <label for="quizCountSelect" class="field-label">Jumlah Soal</label>
              <select id="quizCountSelect" class="input-field">
                <option value="5">5 Soal (Kilat)</option>
                <option value="8" ${submode === 'practice' ? 'selected' : ''}>8 Soal</option>
                <option value="10">10 Soal</option>
                <option value="15" ${submode === 'exam' ? 'selected' : ''}>15 Soal (Ujian)</option>
              </select>
            </div>
            <div class="form-field">
              <label for="quizTypeSelect" class="field-label">Tipe Soal</label>
              <select id="quizTypeSelect" class="input-field">
                <option value="mixed">Campuran (PG &amp; Esai)</option>
                <option value="mcq">Pilihan Ganda Saja</option>
                <option value="essay">Esai / Uraian Saja</option>
              </select>
            </div>
            <div class="form-field">
              <label for="quizDifficultySelect" class="field-label">Tingkat Kesulitan</label>
              <select id="quizDifficultySelect" class="input-field">
                <option value="Dasar & Pemahaman">Dasar &amp; Pemahaman</option>
                <option value="Standar UAS" selected>Standar Ujian / UAS</option>
                <option value="HOTS & Analisis Mendalam">HOTS &amp; Analisis</option>
              </select>
            </div>
            ${submode === 'exam' ? `
              <div class="form-field">
                <label for="examDurationInput" class="field-label">Durasi Ujian (Menit)</label>
                <input type="number" id="examDurationInput" class="input-field" min="5" max="180" value="25">
              </div>
            ` : ''}
          </div>
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;">
            <p class="section-meta">${submode === 'exam' ? 'Chatbox Tutor AI terkunci sampai ujian selesai.' : 'Jawaban salah otomatis tersimpan ke Bank Kesalahan.'}</p>
            <button type="submit" class="btn btn-primary btn-pill">
              <span class="material-symbols-rounded" aria-hidden="true">${submode === 'exam' ? 'timer' : 'play_arrow'}</span>
              <span>${submode === 'exam' ? 'Mulai Simulasi Ujian' : 'Buat Latihan Soal'}</span>
            </button>
          </div>
        </form>
      </section>
    `;
  }

  /* ========================================================================
     LAUNCH SESSIONS (STANDARD, TOPIC DRILL, INDICATOR DRILL, MISTAKE DRILL)
     ======================================================================== */
  async function launchAiQuizSession({
    mode,
    docs,
    count,
    questionType,
    difficulty,
    durationMin = 0,
    subjectId,
    documentId,
    examPack = null,
    focusTopic = '',
    focusIndicator = null,
    pinnedNote = '',
    title = 'Latihan Soal'
  }) {
    if (!quizContainer) return;
    submode = mode === 'exam' ? 'exam' : 'practice';
    syncSubmodeUI();

    quizContainer.innerHTML = renderProgressiveLoading({
      title: `Menyusun ${count} Soal: ${title}`,
      desc: focusIndicator
        ? `Membuat soal terfokus pada Indikator No. ${focusIndicator.nomor} (${focusIndicator.bab})...`
        : focusTopic
          ? `Membuat soal khusus untuk sub-bab "${focusTopic}"...`
          : 'Menyelaraskan soal, rumus LaTeX, sitasi, dan tingkat kesulitan...',
      steps: ['Membaca konteks materi', 'Menyusun soal & pembahasan', 'Memverifikasi kunci jawaban'],
      activeIndex: 1
    });

    try {
      const kisiIndicators = examPack && (useKisiBenchmark || focusIndicator)
        ? examPack.indicators || []
        : [];

      const examMappedContext = examPack ? buildMappedSummaryText(examPack, focusIndicator) : '';

      const questions = await generateQuizQuestions(docs, {
        count,
        questionType,
        difficulty,
        kisiIndicators,
        examPackTitle: examPack?.title || '',
        examMappedContext,
        focusTopic,
        focusIndicator,
        pinnedNote
      });

      if (!questions.length) {
        throw new Error('AI tidak menghasilkan soal. Coba ulangi beberapa saat lagi.');
      }

      session = {
        id: generateId('quiz'),
        mode,
        title,
        subjectId: subjectId || 'subj_default',
        documentId: documentId || '',
        examPackId: examPack?.id || '',
        isMistakeDrill: false,
        status: 'active',
        questions,
        currentIndex: 0,
        answers: {},
        flags: {},
        evaluations: {},
        startedAt: Date.now(),
        remainingSec: mode === 'exam' ? Math.max(60, durationMin * 60) : 0
      };

      if (mode === 'exam') {
        syncExamLockState(true);
        startExamTimer();
      }

      renderQuizView();
    } catch (err) {
      session = null;
      quizContainer.innerHTML = renderStateCard({
        icon: 'error_outline',
        title: 'Gagal Menyusun Soal',
        desc: err.message || 'Terjadi kendala saat menghubungi AI Groq.',
        isError: true,
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-quiz-action="reset-config">Kembali ke Konfigurasi</button>`
      });
    }
  }

  function startExamTimer() {
    stopTimer();
    timerIntervalId = window.setInterval(() => {
      if (!isExamRunning()) {
        stopTimer();
        return;
      }
      session.remainingSec -= 1;
      const timerEl = document.getElementById('examTimerDisplay');
      if (timerEl) {
        timerEl.textContent = formatTimer(session.remainingSec);
        timerEl.classList.toggle('is-warning', session.remainingSec <= 300 && session.remainingSec > 60);
        timerEl.classList.toggle('is-critical', session.remainingSec <= 60);
      }
      if (session.remainingSec <= 0) {
        stopTimer();
        showToast('Waktu Simulasi Ujian habis. Jawaban Anda sedang dinilai otomatis.');
        finalizeSession();
      }
    }, 1000);
  }

  async function startTopicDrill(doc, topicName) {
    if (!doc || !topicName) return;
    if (isExamRunning()) {
      showToast('Selesaikan Simulasi Ujian aktif terlebih dahulu.', 'error');
      return;
    }
    const pack = deps.getActiveExamPackForSubject?.(doc.subjectId) || null;
    await launchAiQuizSession({
      mode: 'practice',
      docs: [doc],
      count: 4,
      questionType: 'mixed',
      difficulty: 'Standar UAS',
      subjectId: doc.subjectId,
      documentId: doc.id,
      examPack: pack,
      focusTopic: topicName,
      pinnedNote: doc.pinnedNote || '',
      title: `Latihan Topik: ${topicName}`
    });
  }

  async function startIndicatorDrill(pack, indicator, sources = []) {
    if (!pack || !indicator) return;
    if (isExamRunning()) {
      showToast('Selesaikan Simulasi Ujian aktif terlebih dahulu.', 'error');
      return;
    }
    const matchingSources = sources.filter(
      (s) => Array.isArray(indicator.sourceFiles) && indicator.sourceFiles.includes(s.fileName)
    );
    const docsToSend = matchingSources.length ? matchingSources.slice(0, 3) : sources.slice(0, 2);

    await launchAiQuizSession({
      mode: 'practice',
      docs: docsToSend,
      count: 4,
      questionType: /esai|uraian/i.test(indicator.bentukSoal || '')
        ? 'essay'
        : /pilihan ganda|pg/i.test(indicator.bentukSoal || '')
          ? 'mcq'
          : 'mixed',
      difficulty: indicator.levelKognitif || 'Standar UAS',
      subjectId: pack.subjectId,
      documentId: `exampack_${pack.id}`,
      examPack: pack,
      focusIndicator: indicator,
      pinnedNote: pack.pinnedNote || '',
      title: `Indikator No. ${indicator.nomor}: ${indicator.bab}`
    });
  }

  function startMistakeDrill() {
    const filtered = getFilteredMistakes().filter((m) => !m.mastered);
    if (!filtered.length) {
      showToast('Tidak ada kesalahan yang belum tuntas pada filter saat ini.', 'success');
      return;
    }
    if (isExamRunning()) {
      showToast('Selesaikan Simulasi Ujian aktif terlebih dahulu.', 'error');
      return;
    }

    submode = 'practice';
    syncSubmodeUI();

    session = {
      id: generateId('drill'),
      mode: 'practice',
      title: 'Drill Bank Kesalahan',
      subjectId: filtered[0].subjectId || 'subj_default',
      documentId: filtered[0].documentId || '',
      examPackId: filtered[0].examPackId || '',
      isMistakeDrill: true,
      status: 'active',
      questions: filtered.map((m) => ({
        id: m.id,
        mistakeRecordId: m.id,
        type: m.type || (Array.isArray(m.options) && m.options.length ? 'mcq' : 'essay'),
        topic: m.topic || 'Bank Kesalahan',
        indicatorNumber: m.indicatorNumber || '',
        question: m.question,
        options: Array.isArray(m.options) ? m.options : [],
        correctAnswer: m.correctAnswer,
        explanation: m.explanation || m.mistakeAnalysis || '',
        citation: m.citation || '[Dokumen]',
        sourceDocTitle: m.sourceDocTitle || 'Bank Kesalahan'
      })),
      currentIndex: 0,
      answers: {},
      flags: {},
      evaluations: {},
      startedAt: Date.now(),
      remainingSec: 0
    };

    deps.onNavigateView?.('quiz');
    renderQuizView();
  }

  /* ========================================================================
     ACTIVE QUESTION RENDERER & GRADING
     ======================================================================== */
  function renderActiveSession() {
    if (!quizContainer || !session) return;
    const q = session.questions[session.currentIndex];
    const total = session.questions.length;
    const idx = session.currentIndex;
    const userAns = session.answers[q.id] || '';
    const evalObj = session.evaluations[q.id] || null;
    const isPractice = session.mode === 'practice';
    const isChecked = isPractice && Boolean(evalObj);

    const headerBarHtml = `
      <div class="exam-header-bar">
        <div>
          <strong style="font-size: 0.92rem;">${escapeHtml(session.title)}</strong>
          <div class="section-meta">Soal ${idx + 1} dari ${total}${q.indicatorNumber ? ` | Indikator No. ${escapeHtml(q.indicatorNumber)}` : ''}</div>
        </div>
        <div class="toolbar-group">
          ${session.mode === 'exam' ? `
            <span class="exam-timer ${session.remainingSec <= 60 ? 'is-critical' : session.remainingSec <= 300 ? 'is-warning' : ''}" id="examTimerDisplay">
              <span class="material-symbols-rounded" style="font-size: 17px;" aria-hidden="true">timer</span>
              ${formatTimer(session.remainingSec)}
            </span>
          ` : ''}
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-quiz-action="cancel-session">Keluar</button>
          ${session.mode === 'exam' ? `
            <button type="button" class="btn btn-primary btn-pill btn-sm" data-quiz-action="submit-exam">Kumpulkan Ujian</button>
          ` : ''}
        </div>
      </div>
    `;

    const navGridHtml = `
      <div class="question-nav-grid" role="navigation" aria-label="Navigasi nomor soal">
        ${session.questions
          .map((item, i) => {
            const answered = Boolean((session.answers[item.id] || '').trim());
            const flagged = Boolean(session.flags[item.id]);
            const cls = [
              'q-nav-btn',
              i === idx ? 'is-current' : '',
              answered ? 'is-answered' : '',
              flagged ? 'is-flagged' : ''
            ]
              .filter(Boolean)
              .join(' ');
            return `<button type="button" class="${cls}" data-jump-question="${i}" aria-label="Buka soal nomor ${i + 1}">${i + 1}</button>`;
          })
          .join('')}
      </div>
    `;

    let inputBlockHtml = '';
    if (q.type === 'mcq' && Array.isArray(q.options) && q.options.length > 0) {
      inputBlockHtml = `
        <div class="quiz-options">
          ${q.options
            .map((opt, optIdx) => {
              const selected = userAns === opt;
              let stateCls = selected ? 'is-selected' : '';
              if (isChecked) {
                if (opt === q.correctAnswer) stateCls = 'is-correct';
                else if (selected && opt !== q.correctAnswer) stateCls = 'is-wrong';
              }
              return `
                <button type="button" class="quiz-option ${stateCls}" data-select-option="${optIdx}" ${isChecked ? 'disabled' : ''}>
                  <span class="option-letter">${LETTERS[optIdx] || optIdx + 1}</span>
                  <div class="rendered-md" style="flex: 1 1 auto;">${createRichFragmentHtml(opt)}</div>
                </button>
              `;
            })
            .join('')}
        </div>
      `;
    } else {
      inputBlockHtml = `
        <div class="form-field">
          <label for="essayAnswerInput" class="field-label">Jawaban Uraian Anda</label>
          <textarea id="essayAnswerInput" class="input-field textarea-field" rows="4" placeholder="Tulis langkah dan jawaban Anda di sini..." ${isChecked ? 'readonly' : ''}>${escapeHtml(userAns)}</textarea>
        </div>
      `;
    }

    const feedbackHtml = isChecked
      ? `
        <div class="quiz-feedback-box ${evalObj.isCorrect ? 'is-correct' : 'is-wrong'} ai-reveal">
          <strong style="display: block; margin-bottom: 6px;">
            ${evalObj.isCorrect ? 'Jawaban Tepat' : 'Belum Tepat (Tersimpan ke Bank Kesalahan)'}${typeof evalObj.score === 'number' ? ` | Skor: ${evalObj.score}/100` : ''}
          </strong>
          ${evalObj.feedback ? `<div class="rendered-md" style="margin-bottom: 8px;">${createRichFragmentHtml(evalObj.feedback)}</div>` : ''}
          <div class="rendered-md"><strong>Pembahasan:</strong> ${createRichFragmentHtml(q.explanation || q.correctAnswer)}</div>
        </div>
      `
      : '';

    const canCheckNow = isPractice && !isChecked;
    const isLast = idx === total - 1;

    quizContainer.innerHTML = `
      ${headerBarHtml}
      ${navGridHtml}
      <article class="question-card">
        <div class="question-top-meta">
          <div class="toolbar-group">
            ${q.indicatorNumber ? `<span class="indicator-num-badge">Indikator No. ${escapeHtml(q.indicatorNumber)}</span>` : ''}
            <span class="meta-chip">${escapeHtml(q.topic)}</span>
            <span class="meta-chip">${q.type === 'essay' ? 'Esai' : 'Pilihan Ganda'}</span>
            ${q.citation ? `<span class="citation-badge">${escapeHtml(q.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
          </div>
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-quiz-action="toggle-flag">
            <span class="material-symbols-rounded" aria-hidden="true">${session.flags[q.id] ? 'flag' : 'outlined_flag'}</span>
            <span>${session.flags[q.id] ? 'Ditandai' : 'Tandai'}</span>
          </button>
        </div>

        <div class="question-stem rendered-md">${createRichFragmentHtml(q.question)}</div>
        ${inputBlockHtml}
        ${feedbackHtml}

        <div class="question-footer-actions">
          <button type="button" class="btn btn-glass-subtle btn-pill" data-quiz-action="prev-question" ${idx === 0 ? 'disabled' : ''}>
            <span class="material-symbols-rounded" aria-hidden="true">chevron_left</span>
            <span>Sebelumnya</span>
          </button>
          <div class="toolbar-group">
            ${canCheckNow ? `
              <button type="button" class="btn btn-primary btn-pill" data-quiz-action="check-practice">
                <span class="material-symbols-rounded" aria-hidden="true">check_circle</span>
                <span>Periksa Jawaban</span>
              </button>
            ` : ''}
            ${!isLast ? `
              <button type="button" class="btn ${canCheckNow ? 'btn-glass-accent' : 'btn-primary'} btn-pill" data-quiz-action="next-question">
                <span>Selanjutnya</span>
                <span class="material-symbols-rounded" aria-hidden="true">chevron_right</span>
              </button>
            ` : isPractice ? `
              <button type="button" class="btn btn-primary btn-pill" data-quiz-action="finish-practice">
                <span class="material-symbols-rounded" aria-hidden="true">fact_check</span>
                <span>Lihat Laporan Hasil</span>
              </button>
            ` : `
              <button type="button" class="btn btn-primary btn-pill" data-quiz-action="submit-exam">
                <span class="material-symbols-rounded" aria-hidden="true">done_all</span>
                <span>Kumpulkan Ujian</span>
              </button>
            `}
          </div>
        </div>
      </article>
    `;

    enhanceRenderedContainer(quizContainer);
  }

  async function evaluateSingleQuestion(q, answerText) {
    const cleanAns = String(answerText || '').trim();
    if (q.type === 'mcq' && Array.isArray(q.options) && q.options.length > 0) {
      const isCorrect = cleanAns === q.correctAnswer;
      return {
        isCorrect,
        score: isCorrect ? 100 : 0,
        feedback: isCorrect
          ? 'Pilihan Anda sesuai dengan konsep pada materi sumber.'
          : `Jawaban yang benar adalah: ${q.correctAnswer}`,
        mistakeAnalysis: isCorrect ? '' : q.explanation || `Kunci jawaban: ${q.correctAnswer}`
      };
    }

    if (!cleanAns) {
      return {
        isCorrect: false,
        score: 0,
        feedback: 'Jawaban belum diisi.',
        mistakeAnalysis: q.explanation || `Kunci jawaban referensi: ${q.correctAnswer}`
      };
    }

    try {
      return await evaluateEssayAnswer(q, cleanAns);
    } catch {
      const simpleMatch = cleanAns.toLowerCase().includes(String(q.correctAnswer || '').toLowerCase().slice(0, 24));
      return {
        isCorrect: simpleMatch,
        score: simpleMatch ? 75 : 40,
        feedback: 'Penilaian otomatis esai dialihkan ke pencocokan referensi lokal karena antrean AI sibuk.',
        mistakeAnalysis: q.explanation || q.correctAnswer
      };
    }
  }

  async function recordMistakeOrMastery(q, userAnswer, evalObj) {
    if (session.isMistakeDrill && q.mistakeRecordId) {
      const all = deps.getMistakes();
      const existing = all.find((m) => m.id === q.mistakeRecordId);
      if (existing && evalObj.isCorrect) {
        existing.mastered = true;
        existing.masteredAt = Date.now();
        await putItem('mistakes', existing);
        await deps.refreshMistakes();
      }
      return;
    }

    if (!evalObj.isCorrect) {
      const pack = session.examPackId
        ? deps.getExamPacks?.().find((p) => p.id === session.examPackId)
        : null;
      const matchedInd = pack?.indicators?.find(
        (i) => String(i.nomor).trim().toLowerCase() === String(q.indicatorNumber || '').trim().toLowerCase()
      );

      const mistakeRecord = {
        id: generateId('mistake'),
        subjectId: session.subjectId || 'subj_default',
        documentId: session.documentId || '',
        examPackId: session.examPackId || '',
        indicatorNumber: q.indicatorNumber || matchedInd?.nomor || '',
        indicatorText: matchedInd?.indikator || '',
        type: q.type,
        topic: q.topic || 'Konsep Umum',
        question: q.question,
        options: Array.isArray(q.options) ? q.options : [],
        userAnswer: userAnswer || '(Tidak dijawab)',
        correctAnswer: q.correctAnswer,
        explanation: q.explanation || '',
        mistakeAnalysis: evalObj.mistakeAnalysis || evalObj.feedback || '',
        citation: q.citation || '[Dokumen]',
        sourceDocTitle: q.sourceDocTitle || session.title,
        mastered: false,
        createdAt: Date.now()
      };
      await putItem('mistakes', mistakeRecord);
      await deps.refreshMistakes();
    }
  }

  async function checkCurrentPracticeQuestion() {
    if (!session) return;
    const q = session.questions[session.currentIndex];
    const ans = (session.answers[q.id] || '').trim();
    if (!ans) {
      showToast('Pilih atau ketik jawaban Anda terlebih dahulu.', 'error');
      return;
    }

    if (q.type === 'essay') {
      showToast('Menilai jawaban esai Anda...');
    }

    const evalObj = await evaluateSingleQuestion(q, ans);
    session.evaluations[q.id] = evalObj;
    await recordMistakeOrMastery(q, ans, evalObj);
    renderActiveSession();
  }

  async function finalizeSession() {
    if (!session) return;
    stopTimer();
    syncExamLockState(false);

    quizContainer.innerHTML = renderProgressiveLoading({
      title: 'Menyusun Laporan Evaluasi & Breakdown Akurasi',
      desc: 'Menilai seluruh jawaban dan mengelompokkan akurasi per sub-bab / nomor indikator kisi-kisi...',
      steps: ['Menilai jawaban', 'Menyimpan celah ke Bank Kesalahan', 'Menyusun grafik akurasi'],
      activeIndex: 1
    });

    for (const q of session.questions) {
      if (!session.evaluations[q.id]) {
        const ans = session.answers[q.id] || '';
        const evalObj = await evaluateSingleQuestion(q, ans);
        session.evaluations[q.id] = evalObj;
        await recordMistakeOrMastery(q, ans, evalObj);
      }
    }

    session.status = 'finished';
    session.finishedAt = Date.now();

    const total = session.questions.length;
    const correctCount = session.questions.filter((q) => session.evaluations[q.id]?.isCorrect).length;
    const totalScore = Math.round(
      session.questions.reduce((acc, q) => acc + (session.evaluations[q.id]?.score || 0), 0) / Math.max(1, total)
    );

    const groupMap = new Map();
    session.questions.forEach((q) => {
      const label = q.indicatorNumber
        ? `Indikator No. ${q.indicatorNumber} (${q.topic.replace(/^No\.\s*[^:]+:\s*/i, '')})`
        : q.topic || 'Umum';
      if (!groupMap.has(label)) {
        groupMap.set(label, { label, total: 0, correct: 0 });
      }
      const g = groupMap.get(label);
      g.total += 1;
      if (session.evaluations[q.id]?.isCorrect) g.correct += 1;
    });

    const breakdown = Array.from(groupMap.values())
      .map((g) => ({ ...g, pct: Math.round((g.correct / g.total) * 100) }))
      .sort((a, b) => a.pct - b.pct);

    session.summaryStats = { total, correctCount, wrongCount: total - correctCount, totalScore, breakdown };

    try {
      await putItem('quizzes', {
        id: session.id,
        subjectId: session.subjectId,
        documentId: session.documentId,
        examPackId: session.examPackId,
        mode: session.mode,
        title: session.title,
        score: totalScore,
        correctCount,
        total,
        createdAt: session.finishedAt
      });
    } catch {
      // Abaikan error penyimpanan riwayat skor non-kritis
    }

    renderSessionReport();
  }

  function renderSessionReport() {
    if (!quizContainer || !session || !session.summaryStats) return;
    const { total, correctCount, wrongCount, totalScore, breakdown } = session.summaryStats;

    const breakdownHtml = breakdown
      .map((b) => {
        const cls = b.pct < 60 ? 'is-weak' : b.pct < 80 ? 'is-medium' : '';
        return `
          <div>
            <div class="subtopic-row-top">
              <span>${escapeHtml(b.label)}</span>
              <span>${b.correct}/${b.total} (${b.pct}%)</span>
            </div>
            <div class="accuracy-track">
              <div class="accuracy-fill ${cls}" style="width: ${b.pct}%"></div>
            </div>
          </div>
        `;
      })
      .join('');

    const reviewListHtml = session.questions
      .map((q, i) => {
        const ev = session.evaluations[q.id] || {};
        const ans = session.answers[q.id] || '(Tidak dijawab)';
        return `
          <article class="mistake-card ${ev.isCorrect ? 'is-mastered' : ''}">
            <div class="question-top-meta">
              <div class="toolbar-group">
                <span class="indicator-num-badge">Soal ${i + 1}</span>
                ${q.indicatorNumber ? `<span class="meta-chip meta-chip-accent">Indikator No. ${escapeHtml(q.indicatorNumber)}</span>` : ''}
                <span class="meta-chip">${escapeHtml(q.topic)}</span>
                <span class="gap-badge ${ev.isCorrect ? 'gap-covered' : 'gap-missing'}">${ev.isCorrect ? 'Benar' : 'Perlu Ulang'}</span>
              </div>
              ${q.citation ? `<span class="citation-badge">${escapeHtml(q.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
            </div>
            <div class="rendered-md">${createRichFragmentHtml(q.question)}</div>
            <div class="mistake-compare-grid">
              <div class="mistake-box ${ev.isCorrect ? 'mistake-box-right' : 'mistake-box-wrong'}">
                <strong>Jawaban Anda:</strong>
                <div class="rendered-md">${createRichFragmentHtml(ans)}</div>
              </div>
              <div class="mistake-box mistake-box-right">
                <strong>Kunci Jawaban:</strong>
                <div class="rendered-md">${createRichFragmentHtml(q.correctAnswer)}</div>
              </div>
            </div>
            <div class="mistake-analysis rendered-md">
              <strong>Pembahasan:</strong> ${createRichFragmentHtml(q.explanation || ev.feedback || '')}
            </div>
          </article>
        `;
      })
      .join('');

    quizContainer.innerHTML = `
      <section class="tonal-card ai-reveal">
        <h2 class="section-title">Laporan Hasil: ${escapeHtml(session.title)}</h2>
        <p class="section-meta">${wrongCount > 0 ? `${wrongCount} soal yang meleset telah otomatis disimpan ke Bank Kesalahan.` : 'Semua soal terjawab tepat. Kesiapan sangat baik.'}</p>

        <div class="score-summary-grid">
          <div class="score-stat-card">
            <div class="score-stat-label">Skor Akhir</div>
            <div class="score-stat-value">${totalScore}</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Benar</div>
            <div class="score-stat-value" style="color: var(--success);">${correctCount}</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Salah</div>
            <div class="score-stat-value" style="color: var(--danger);">${wrongCount}</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Total Soal</div>
            <div class="score-stat-value">${total}</div>
          </div>
        </div>

        <h3 class="summary-section-heading" style="margin-top: 8px;">
          <span class="material-symbols-rounded" aria-hidden="true">analytics</span>
          <span>Breakdown Akurasi (Terlemah ke Terkuat)</span>
        </h3>
        <div class="subtopic-breakdown">${breakdownHtml}</div>

        <div class="toolbar-group" style="margin-top: 18px;">
          <button type="button" class="btn btn-primary btn-pill" data-quiz-action="reset-config">Buat Sesi Baru</button>
          ${wrongCount > 0 ? `<button type="button" class="btn btn-glass-accent btn-pill" data-quiz-action="goto-mistakes">Buka Bank Kesalahan</button>` : ''}
        </div>
      </section>

      <div class="mistake-list">${reviewListHtml}</div>
    `;

    enhanceRenderedContainer(quizContainer);
  }

  function renderQuizView() {
    syncSubmodeUI();
    if (!session) {
      renderConfigScreen();
    } else if (session.status === 'finished') {
      renderSessionReport();
    } else {
      renderActiveSession();
    }
  }

  /* ========================================================================
     MISTAKE VAULT (WITH SUBJECT + EXAM PACK + INDICATOR NUMBER BADGES)
     ======================================================================== */
  function getFilteredMistakes() {
    return deps
      .getMistakes()
      .filter((m) => {
        if (mSubjectFilter !== 'all' && m.subjectId !== mSubjectFilter) return false;
        if (mExamPackFilter !== 'all' && m.examPackId !== mExamPackFilter) return false;
        if (mStatusFilter === 'unmastered' && m.mastered) return false;
        if (mStatusFilter === 'mastered' && !m.mastered) return false;
        return true;
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  function renderMistakesView() {
    const subjects = deps.getSubjects();
    const packs = deps.getExamPacks?.() || [];
    const appMode = deps.getAppMode();

    if (mistakeSubjectFilter) {
      mistakeSubjectFilter.innerHTML = [
        '<option value="all">Semua Mata Pelajaran</option>',
        ...subjects.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      ].join('');
      mistakeSubjectFilter.value = subjects.some((s) => s.id === mSubjectFilter) ? mSubjectFilter : 'all';
    }

    if (mistakeExamPackFilterWrap && mistakeExamPackFilter) {
      const showPackFilter = appMode === 'exam-prep' || packs.length > 0;
      mistakeExamPackFilterWrap.hidden = !showPackFilter;
      if (showPackFilter) {
        mistakeExamPackFilter.innerHTML = [
          '<option value="all">Semua Paket Ujian</option>',
          ...packs.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title)}</option>`)
        ].join('');
        mistakeExamPackFilter.value = packs.some((p) => p.id === mExamPackFilter) ? mExamPackFilter : 'all';
      }
    }

    if (mistakeStatusFilter) {
      mistakeStatusFilter.value = mStatusFilter;
    }

    const allMistakes = deps.getMistakes();
    const unmasteredTotal = allMistakes.filter((m) => !m.mastered).length;
    if (mistakesStat) {
      mistakesStat.textContent = `${unmasteredTotal} belum tuntas dari ${allMistakes.length} total kesalahan tersimpan`;
    }

    const list = getFilteredMistakes();
    if (btnStartMistakeDrill) {
      btnStartMistakeDrill.disabled = !list.some((m) => !m.mastered);
    }

    if (!mistakesContainer) return;

    if (!list.length) {
      mistakesContainer.innerHTML = renderStateCard({
        icon: 'check_circle',
        title: mStatusFilter === 'unmastered' ? 'Tidak Ada Kesalahan Tertunda' : 'Belum Ada Catatan Kesalahan',
        desc: 'Setiap jawaban salah saat Latihan Mandiri atau Simulasi Ujian otomatis dicatat di sini beserta analisis dan nomor indikator kisi-kisinya.'
      });
      return;
    }

    mistakesContainer.innerHTML = `
      <div class="mistake-list">
        ${list
          .map((m) => {
            const subj = subjects.find((s) => s.id === m.subjectId)?.name || 'Umum';
            return `
              <article class="mistake-card ${m.mastered ? 'is-mastered' : ''}">
                <div class="question-top-meta">
                  <div class="toolbar-group">
                    <span class="meta-chip">${escapeHtml(subj)}</span>
                    ${m.indicatorNumber ? `<span class="indicator-num-badge">Indikator No. ${escapeHtml(m.indicatorNumber)}</span>` : ''}
                    <span class="meta-chip">${escapeHtml(m.topic || 'Umum')}</span>
                    <span class="gap-badge ${m.mastered ? 'gap-covered' : 'gap-missing'}">${m.mastered ? 'Sudah Dikuasai' : 'Belum Tuntas'}</span>
                  </div>
                  ${m.citation ? `<span class="citation-badge">${escapeHtml(m.citation.replace(/^\[|\]$/g, ''))}</span>` : ''}
                </div>

                <div class="rendered-md">${createRichFragmentHtml(m.question)}</div>

                <div class="mistake-compare-grid">
                  <div class="mistake-box mistake-box-wrong">
                    <strong>Jawaban Anda Sebelumnya:</strong>
                    <div class="rendered-md">${createRichFragmentHtml(m.userAnswer)}</div>
                  </div>
                  <div class="mistake-box mistake-box-right">
                    <strong>Kunci Jawaban Benar:</strong>
                    <div class="rendered-md">${createRichFragmentHtml(m.correctAnswer)}</div>
                  </div>
                </div>

                ${m.mistakeAnalysis || m.explanation ? `
                  <div class="mistake-analysis rendered-md">
                    <strong>Analisis &amp; Pembahasan:</strong> ${createRichFragmentHtml(m.mistakeAnalysis || m.explanation)}
                  </div>
                ` : ''}

                <div class="mistake-card-actions">
                  <span class="section-meta">Sumber: ${escapeHtml(m.sourceDocTitle || 'Dokumen')}</span>
                  <div class="toolbar-group">
                    <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-toggle-mistake-mastered="${escapeHtml(m.id)}">
                      <span class="material-symbols-rounded" aria-hidden="true">${m.mastered ? 'undo' : 'check'}</span>
                      <span>${m.mastered ? 'Tandai Belum Tuntas' : 'Tandai Dikuasai'}</span>
                    </button>
                    <button type="button" class="icon-btn icon-btn-sm" data-delete-mistake="${escapeHtml(m.id)}" aria-label="Hapus catatan kesalahan">
                      <span class="material-symbols-rounded" aria-hidden="true">delete</span>
                    </button>
                  </div>
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `;

    enhanceRenderedContainer(mistakesContainer);
  }

  /* ========================================================================
     EVENT BINDINGS
     ======================================================================== */
  function bindEvents() {
    quizSubmodeToggle?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-quiz-submode]');
      if (!btn) return;
      setSubmode(btn.getAttribute('data-quiz-submode'));
    });

    quizContainer?.addEventListener('change', (event) => {
      if (event.target.id === 'chkUseKisiBenchmark') {
        useKisiBenchmark = Boolean(event.target.checked);
      }
    });

    quizContainer?.addEventListener('input', (event) => {
      if (event.target.id === 'essayAnswerInput' && session && session.status === 'active') {
        const q = session.questions[session.currentIndex];
        session.answers[q.id] = event.target.value;
      }
    });

    quizContainer?.addEventListener('submit', async (event) => {
      if (event.target.id !== 'quizConfigForm') return;
      event.preventDefault();

      const count = Number(document.getElementById('quizCountSelect')?.value || 8);
      const questionType = document.getElementById('quizTypeSelect')?.value || 'mixed';
      const difficulty = document.getElementById('quizDifficultySelect')?.value || 'Standar UAS';
      const durationMin = Number(document.getElementById('examDurationInput')?.value || 25);

      const appMode = deps.getAppMode();
      const { pack, sources, pinnedNote } = getActiveKisiContext();

      if (appMode === 'exam-prep') {
        if (!pack) return;
        await launchAiQuizSession({
          mode: submode,
          docs: sources.slice(0, 4),
          count,
          questionType,
          difficulty,
          durationMin,
          subjectId: pack.subjectId,
          documentId: `exampack_${pack.id}`,
          examPack: pack,
          pinnedNote,
          title: `${submode === 'exam' ? 'Simulasi Ujian' : 'Latihan'}: ${pack.title}`
        });
        return;
      }

      const allDocs = deps.getDocuments();
      const activeDoc = deps.getActiveDoc() || allDocs[0];
      let selectedDocs = [activeDoc];
      if (submode === 'exam') {
        const checkedIds = Array.from(quizContainer.querySelectorAll('input[name="examDocs"]:checked')).map((el) => el.value);
        const picked = allDocs.filter((d) => checkedIds.includes(d.id));
        if (!picked.length) {
          showToast('Pilih minimal satu dokumen untuk Simulasi Ujian.', 'error');
          return;
        }
        selectedDocs = picked;
      }

      await launchAiQuizSession({
        mode: submode,
        docs: selectedDocs,
        count,
        questionType,
        difficulty,
        durationMin,
        subjectId: activeDoc.subjectId,
        documentId: activeDoc.id,
        examPack: pack,
        pinnedNote,
        title: submode === 'exam'
          ? `Simulasi Ujian (${selectedDocs.length} Dokumen)`
          : `Latihan: ${activeDoc.title}`
      });
    });

    quizContainer?.addEventListener('click', async (event) => {
      const optBtn = event.target.closest('[data-select-option]');
      if (optBtn && session && session.status === 'active') {
        const q = session.questions[session.currentIndex];
        const optIdx = Number(optBtn.getAttribute('data-select-option'));
        session.answers[q.id] = q.options[optIdx];
        renderActiveSession();
        return;
      }

      const jumpBtn = event.target.closest('[data-jump-question]');
      if (jumpBtn && session && session.status === 'active') {
        session.currentIndex = Number(jumpBtn.getAttribute('data-jump-question'));
        renderActiveSession();
        return;
      }

      const actionBtn = event.target.closest('[data-quiz-action]');
      if (!actionBtn) return;
      const act = actionBtn.getAttribute('data-quiz-action');

      if (act === 'open-upload') {
        deps.onOpenUpload?.();
      } else if (act === 'goto-exam-sources') {
        deps.onNavigateView?.('exam-sources');
      } else if (act === 'goto-mistakes') {
        deps.onNavigateView?.('mistakes');
      } else if (act === 'reset-config') {
        stopTimer();
        syncExamLockState(false);
        session = null;
        renderQuizView();
      } else if (act === 'toggle-flag' && session) {
        const q = session.questions[session.currentIndex];
        session.flags[q.id] = !session.flags[q.id];
        renderActiveSession();
      } else if (act === 'prev-question' && session && session.currentIndex > 0) {
        session.currentIndex -= 1;
        renderActiveSession();
      } else if (act === 'next-question' && session && session.currentIndex < session.questions.length - 1) {
        session.currentIndex += 1;
        renderActiveSession();
      } else if (act === 'check-practice') {
        await checkCurrentPracticeQuestion();
      } else if (act === 'finish-practice') {
        await finalizeSession();
      } else if (act === 'submit-exam') {
        const ok = await confirmAction({
          title: 'Kumpulkan Simulasi Ujian?',
          message: 'Jawaban Anda akan langsung dinilai dan akses Tutor AI akan dibuka kembali.',
          confirmLabel: 'Kumpulkan Sekarang',
          danger: false
        });
        if (ok) await finalizeSession();
      } else if (act === 'cancel-session') {
        const ok = await confirmAction({
          title: 'Keluar dari Sesi Ini?',
          message: 'Progres pengerjaan yang belum dikumpulkan akan dibatalkan.',
          confirmLabel: 'Keluar Sesi',
          danger: true
        });
        if (!ok) return;
        stopTimer();
        syncExamLockState(false);
        session = null;
        renderQuizView();
      }
    });

    mistakeSubjectFilter?.addEventListener('change', () => {
      mSubjectFilter = mistakeSubjectFilter.value || 'all';
      renderMistakesView();
    });

    mistakeExamPackFilter?.addEventListener('change', () => {
      mExamPackFilter = mistakeExamPackFilter.value || 'all';
      renderMistakesView();
    });

    mistakeStatusFilter?.addEventListener('change', () => {
      mStatusFilter = mistakeStatusFilter.value || 'unmastered';
      renderMistakesView();
    });

    btnStartMistakeDrill?.addEventListener('click', startMistakeDrill);

    mistakesContainer?.addEventListener('click', async (event) => {
      const toggleBtn = event.target.closest('[data-toggle-mistake-mastered]');
      if (toggleBtn) {
        const id = toggleBtn.getAttribute('data-toggle-mistake-mastered');
        const record = deps.getMistakes().find((m) => m.id === id);
        if (!record) return;
        record.mastered = !record.mastered;
        record.masteredAt = record.mastered ? Date.now() : 0;
        await putItem('mistakes', record);
        await deps.refreshMistakes();
        showToast(record.mastered ? 'Ditandai sudah dikuasai.' : 'Dikembalikan ke daftar belum tuntas.');
        return;
      }

      const delBtn = event.target.closest('[data-delete-mistake]');
      if (delBtn) {
        const id = delBtn.getAttribute('data-delete-mistake');
        const ok = await confirmAction({
          title: 'Hapus Catatan Kesalahan?',
          message: 'Soal ini akan dihapus permanen dari Bank Kesalahan.',
          confirmLabel: 'Hapus',
          danger: true
        });
        if (!ok) return;
        await deleteItem('mistakes', id);
        await deps.refreshMistakes();
        showToast('Catatan kesalahan dihapus.');
      }
    });
  }

  bindEvents();

  return {
    renderQuizView,
    renderMistakesView,
    setSubmode,
    startTopicDrill,
    startIndicatorDrill,
    isExamRunning,
    syncSubmodeUI,
    resetSession
  };
}
