/* ==========================================================================
   QUIZ GENERATOR, TIMED EXAM SIMULATION, SUB-TOPIC ACCURACY BREAKDOWN,
   MISTAKE VAULT (BANK KESALAHAN) & DRILL MODE CONTROLLER
   ========================================================================== */

import { generateId, putItem, deleteItem } from './db.js';
import { generateQuizQuestions, evaluateEssayAnswer } from './ai-agent.js';
import { escapeHtml, createRichFragmentHtml, enhanceRenderedContainer } from './renderer.js';
import { showToast, confirmAction, renderStateCard, renderProgressiveLoading } from './ui.js';

export function createQuizExamController(deps) {
  const quizContainer = document.getElementById('quizContainer');
  const mistakesContainer = document.getElementById('mistakesContainer');
  const mistakeSubjectFilter = document.getElementById('mistakeSubjectFilter');
  const mistakeStatusFilter = document.getElementById('mistakeStatusFilter');
  const mistakesStat = document.getElementById('mistakesStat');
  const btnStartMistakeDrill = document.getElementById('btnStartMistakeDrill');

  let submode = 'practice'; // 'practice' | 'exam'
  let session = null;
  let timerIntervalId = null;

  let drillState = null;

  function clearExamTimer() {
    if (timerIntervalId !== null) {
      window.clearInterval(timerIntervalId);
      timerIntervalId = null;
    }
  }

  function formatDuration(totalSeconds) {
    const safe = Math.max(0, Math.floor(totalSeconds));
    const hrs = Math.floor(safe / 3600);
    const mins = Math.floor((safe % 3600) / 60);
    const secs = safe % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function setSubmode(nextSubmode) {
    if (session && session.mode === 'exam' && session.status === 'active') {
      showToast('Selesaikan atau batalkan Simulasi Ujian terlebih dahulu sebelum berpindah mode.', 'error');
      return false;
    }
    submode = nextSubmode === 'exam' ? 'exam' : 'practice';
    if (!session || session.status !== 'active') {
      session = null;
    }
    renderQuizView();
    return true;
  }

  function getSubmode() {
    return submode;
  }

  function isExamActive() {
    return Boolean(session && session.mode === 'exam' && session.status === 'active');
  }

  function getSelectedDoc() {
    return deps.getActiveDoc();
  }

  function getSubjectName(subjectId) {
    const subj = deps.getSubjects().find((s) => s.id === subjectId);
    return subj ? subj.name : 'Umum';
  }

  /* ========================================================================
     LOG MISTAKE TO INDEXEDDB (AUTOMATIC ON WRONG PRACTICE/EXAM ANSWER)
     ======================================================================== */
  async function recordMistake({ questionObj, userAnswer, analysis, subjectId, documentId, documentTitle }) {
    const existing = deps.getMistakes().find(
      (m) => m.documentId === documentId && m.question === questionObj.question && !m.mastered
    );

    const entry = {
      id: existing ? existing.id : generateId('mistake'),
      subjectId: subjectId || 'general',
      subjectName: getSubjectName(subjectId),
      documentId: documentId || '',
      documentTitle: documentTitle || questionObj.sourceDocTitle || 'Dokumen',
      topic: questionObj.topic || 'Konsep Umum',
      type: questionObj.type || 'mcq',
      question: questionObj.question,
      options: Array.isArray(questionObj.options) ? questionObj.options : [],
      userAnswer: userAnswer || '(Tidak dijawab)',
      correctAnswer: questionObj.correctAnswer,
      analysis: analysis || questionObj.explanation || 'Tinjau kembali konsep dan langkah pengerjaan pada materi.',
      citation: questionObj.citation || '[Dokumen]',
      mastered: false,
      createdAt: Date.now()
    };

    await putItem('mistakes', entry);
    await deps.refreshMistakes();
  }

  /* ========================================================================
     RENDER QUIZ & EXAM SETUP / LOADING / ERROR / ACTIVE / RESULTS
     ======================================================================== */
  function renderQuizView() {
    if (!quizContainer) return;

    const docs = deps.getDocuments();
    const activeDoc = getSelectedDoc();

    if (session) {
      if (session.status === 'loading') {
        quizContainer.innerHTML = renderProgressiveLoading({
          title: session.mode === 'exam' ? 'Menyusun Paket Simulasi Ujian' : 'Membuat Latihan Soal Otomatis',
          desc: 'AI sedang membaca materi, rumus, dan menyusun soal lengkap dengan kunci serta sitasi.',
          steps: ['Menyiapkan dokumen sumber', 'Menyusun soal sesuai tingkat kesulitan', 'Memvalidasi rumus dan kunci jawaban'],
          activeIndex: 1
        });
        return;
      }

      if (session.status === 'error') {
        quizContainer.innerHTML = renderStateCard({
          icon: 'warning',
          title: 'Gagal Membuat Paket Soal',
          desc: session.errorMessage || 'Terjadi kendala saat menghubungi Gemini API.',
          variant: 'error',
          actionsHtml: `
            <button type="button" class="btn btn-primary btn-pill" data-quiz-action="retry-generate">Coba Lagi</button>
            <button type="button" class="btn btn-glass-subtle btn-pill" data-quiz-action="reset-setup">Kembali ke Pengaturan</button>
          `
        });
        return;
      }

      if (session.status === 'evaluating') {
        quizContainer.innerHTML = renderProgressiveLoading({
          title: 'Menilai Jawaban dan Menyusun Laporan',
          desc: 'Menghitung skor, menganalisis akurasi per sub-bab, dan mencatat soal keliru ke Bank Kesalahan.',
          steps: ['Memeriksa jawaban pilihan ganda', 'Mengevaluasi jawaban esai', 'Menyusun laporan akurasi per sub-bab'],
          activeIndex: 1
        });
        return;
      }

      if (session.status === 'active') {
        renderActiveQuestion();
        return;
      }

      if (session.status === 'results') {
        renderResultsReport();
        return;
      }
    }

    if (docs.length === 0) {
      quizContainer.innerHTML = renderStateCard({
        icon: 'quiz',
        title: 'Belum Ada Dokumen untuk Latihan atau Ujian',
        desc: 'Unggah minimal satu dokumen belajar terlebih dahulu agar AI dapat menyusun soal sesuai materi Anda.',
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-global-action="open-upload">Unggah Dokumen</button>`
      });
      return;
    }

    if (submode === 'practice') {
      if (!activeDoc) {
        quizContainer.innerHTML = renderStateCard({
          icon: 'description',
          title: 'Pilih Dokumen Materi Terlebih Dahulu',
          desc: 'Pilih salah satu dokumen dari daftar materi di panel kiri untuk memulai Latihan Mandiri.'
        });
        return;
      }

      quizContainer.innerHTML = `
        <div class="tonal-card">
          <h2 class="section-title">Buat Paket Latihan Mandiri</h2>
          <p class="section-meta">Materi aktif: <strong>${escapeHtml(activeDoc.title)}</strong> (${escapeHtml(getSubjectName(activeDoc.subjectId))})</p>

          <form id="practiceConfigForm">
            <div class="config-grid">
              <div class="form-field">
                <label for="practiceCount" class="field-label">Jumlah Soal</label>
                <select id="practiceCount" class="input-field">
                  <option value="5">5 Soal</option>
                  <option value="10" selected>10 Soal</option>
                  <option value="15">15 Soal</option>
                </select>
              </div>
              <div class="form-field">
                <label for="practiceType" class="field-label">Tipe Soal</label>
                <select id="practiceType" class="input-field">
                  <option value="mcq">Pilihan Ganda</option>
                  <option value="essay">Esai Singkat</option>
                  <option value="mixed" selected>Campuran (PG &amp; Esai)</option>
                </select>
              </div>
              <div class="form-field">
                <label for="practiceDifficulty" class="field-label">Tingkat Kesulitan</label>
                <select id="practiceDifficulty" class="input-field">
                  <option value="Dasar">Dasar (Pemahaman Konsep)</option>
                  <option value="Standar UAS" selected>Standar UAS / UTBK</option>
                  <option value="HOTS">HOTS (Analisis &amp; Penalaran Tinggi)</option>
                </select>
              </div>
            </div>

            <div class="toolbar-group">
              <button type="submit" class="btn btn-primary btn-pill">
                <span class="material-symbols-rounded" aria-hidden="true">play_arrow</span>
                <span>Buat Latihan Soal</span>
              </button>
            </div>
          </form>
        </div>
      `;
    } else {
      const subjects = deps.getSubjects();
      const defaultSubjectId = activeDoc?.subjectId || subjects[0]?.id || 'all';
      const subjectDocs = docs.filter((d) => defaultSubjectId === 'all' || d.subjectId === defaultSubjectId);

      const subjectOptionsHtml = subjects
        .map((s) => `<option value="${escapeHtml(s.id)}" ${s.id === defaultSubjectId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`)
        .join('');

      quizContainer.innerHTML = `
        <div class="tonal-card">
          <h2 class="section-title">Konfigurasi Simulasi Ujian</h2>
          <p class="section-meta">Chatbox Tutor AI dikunci penuh dan latar belakang meredup otomatis selama timer ujian berjalan.</p>

          <form id="examConfigForm">
            <div class="config-grid">
              <div class="form-field">
                <label for="examSubjectSelect" class="field-label">Mata Pelajaran</label>
                <select id="examSubjectSelect" class="input-field">
                  ${subjectOptionsHtml}
                </select>
              </div>
              <div class="form-field">
                <label for="examCount" class="field-label">Jumlah Soal</label>
                <select id="examCount" class="input-field">
                  <option value="10" selected>10 Soal</option>
                  <option value="20">20 Soal</option>
                  <option value="30">30 Soal</option>
                </select>
              </div>
              <div class="form-field">
                <label for="examDifficulty" class="field-label">Tingkat Kesulitan</label>
                <select id="examDifficulty" class="input-field">
                  <option value="Dasar">Dasar</option>
                  <option value="Standar UAS" selected>Standar UAS</option>
                  <option value="HOTS">HOTS</option>
                </select>
              </div>
              <div class="form-field">
                <label for="examDuration" class="field-label">Durasi Ujian</label>
                <select id="examDuration" class="input-field">
                  <option value="15">15 Menit</option>
                  <option value="30" selected>30 Menit</option>
                  <option value="45">45 Menit</option>
                  <option value="60">60 Menit</option>
                  <option value="90">90 Menit</option>
                </select>
              </div>
            </div>

            <div class="form-field" style="margin-bottom: 18px;">
              <span class="field-label">Pilih Sumber Dokumen (Bisa Lebih dari Satu)</span>
              <div class="doc-checkbox-list" id="examDocChecklist">
                ${renderExamDocChecklistHtml(subjectDocs, activeDoc?.id)}
              </div>
            </div>

            <div class="toolbar-group">
              <button type="submit" class="btn btn-primary btn-pill">
                <span class="material-symbols-rounded" aria-hidden="true">timer</span>
                <span>Mulai Simulasi Ujian</span>
              </button>
            </div>
          </form>
        </div>
      `;
    }
  }

  function renderExamDocChecklistHtml(docList, preselectedDocId) {
    if (!docList.length) {
      return `<p class="section-meta">Belum ada dokumen di mata pelajaran ini. Unggah dokumen atau pilih mata pelajaran lain.</p>`;
    }
    return docList
      .map((doc, idx) => {
        const checked = preselectedDocId ? doc.id === preselectedDocId : idx === 0;
        return `
          <label class="doc-checkbox-item">
            <input type="checkbox" name="examDocIds" value="${escapeHtml(doc.id)}" ${checked ? 'checked' : ''}>
            <span>${escapeHtml(doc.title)}</span>
          </label>
        `;
      })
      .join('');
  }

  async function startGeneration(mode, docs, config) {
    clearExamTimer();
    session = {
      id: generateId('quiz'),
      mode,
      status: 'loading',
      docs,
      config,
      questions: [],
      currentIndex: 0,
      answers: {},
      flagged: new Set(),
      checkedMap: {},
      essayEvaluations: {},
      startedAt: 0,
      totalSeconds: (config.durationMinutes || 0) * 60,
      remainingSeconds: (config.durationMinutes || 0) * 60,
      errorMessage: '',
      justGenerated: false,
      justFinished: false
    };
    renderQuizView();

    try {
      const questions = await generateQuizQuestions(docs, config);
      if (!questions.length) {
        throw new Error('AI tidak menghasilkan soal dari dokumen ini. Coba ulangi.');
      }

      session.questions = questions;
      session.status = 'active';
      session.startedAt = Date.now();
      session.justGenerated = true;

      if (mode === 'exam') {
        deps.onExamLockChange(true);
        startExamTimer();
      }

      renderQuizView();
    } catch (err) {
      session.status = 'error';
      session.errorMessage = err.message || 'Gagal membuat soal.';
      renderQuizView();
    }
  }

  function startExamTimer() {
    clearExamTimer();
    timerIntervalId = window.setInterval(() => {
      if (!session || session.status !== 'active' || session.mode !== 'exam') {
        clearExamTimer();
        return;
      }
      session.remainingSeconds -= 1;
      updateTimerBadgeDom();

      if (session.remainingSeconds <= 0) {
        clearExamTimer();
        showToast('Waktu ujian habis. Jawaban Anda dikumpulkan otomatis.', 'error');
        finishSession();
      }
    }, 1000);
  }

  function updateTimerBadgeDom() {
    const timerEl = document.getElementById('examTimerDisplay');
    if (!timerEl || !session) return;
    const textSpan = timerEl.querySelector('[data-timer-text]');
    if (textSpan) {
      textSpan.textContent = formatDuration(session.remainingSeconds);
    }

    timerEl.classList.remove('is-warning', 'is-critical');
    const ratio = session.totalSeconds > 0 ? session.remainingSeconds / session.totalSeconds : 1;
    if (session.remainingSeconds <= 300) {
      timerEl.classList.add('is-critical');
    } else if (ratio <= 0.2) {
      timerEl.classList.add('is-warning');
    }
  }

  function renderActiveQuestion() {
    const q = session.questions[session.currentIndex];
    const isExam = session.mode === 'exam';
    const userAnswer = session.answers[q.id] || '';
    const isFlagged = session.flagged.has(q.id);
    const isChecked = !isExam && Boolean(session.checkedMap[q.id]);
    const essayEval = session.essayEvaluations[q.id];

    const revealClass = session.justGenerated ? 'ai-reveal' : '';
    session.justGenerated = false;

    const letters = ['A', 'B', 'C', 'D', 'E'];

    const navHtml = session.questions
      .map((item, idx) => {
        const classes = ['q-nav-btn'];
        if (idx === session.currentIndex) classes.push('is-current');
        if (session.flagged.has(item.id)) classes.push('is-flagged');
        else if (session.answers[item.id] && String(session.answers[item.id]).trim()) classes.push('is-answered');
        return `<button type="button" class="${classes.join(' ')}" data-quiz-jump="${idx}" aria-label="Buka soal nomor ${idx + 1}">${idx + 1}</button>`;
      })
      .join('');

    let answerUiHtml = '';
    if (q.type === 'mcq') {
      answerUiHtml = `
        <div class="quiz-options">
          ${q.options
            .map((opt, idx) => {
              const cls = ['quiz-option'];
              if (userAnswer === opt) cls.push('is-selected');
              if (isChecked) {
                if (opt === q.correctAnswer) cls.push('is-correct');
                else if (userAnswer === opt && opt !== q.correctAnswer) cls.push('is-wrong');
              }
              return `
                <button type="button" class="${cls.join(' ')}" data-quiz-option="${idx}" ${isChecked ? 'disabled' : ''}>
                  <span class="option-letter">${letters[idx] || idx + 1}</span>
                  <span class="rendered-md">${createRichFragmentHtml(opt)}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      `;
    } else {
      answerUiHtml = `
        <div class="form-field">
          <label for="quizEssayInput" class="field-label">Tulis Jawaban Esai Anda</label>
          <textarea id="quizEssayInput" class="input-field textarea-field" rows="4" placeholder="Tuliskan langkah atau jawaban singkat Anda di sini..." ${isChecked ? 'disabled' : ''}>${escapeHtml(userAnswer)}</textarea>
        </div>
      `;
    }

    let feedbackHtml = '';
    if (isChecked) {
      let correct = false;
      let feedbackBody = q.explanation;
      let scoreLine = '';

      if (q.type === 'mcq') {
        correct = userAnswer === q.correctAnswer;
      } else if (essayEval) {
        correct = Boolean(essayEval.isCorrect);
        scoreLine = `<p><strong>Skor Esai: ${essayEval.score}%</strong></p>`;
        feedbackBody = `${essayEval.feedback}\n\n**Kunci Referensi:** ${q.correctAnswer}\n\n**Pembahasan:** ${q.explanation}`;
      }

      feedbackHtml = `
        <div class="quiz-feedback-box ai-reveal ${correct ? 'is-correct' : 'is-wrong'}">
          <p><strong>${correct ? 'Jawaban Benar' : 'Perlu Diluruskan (Dicatat ke Bank Kesalahan)'}</strong></p>
          ${scoreLine}
          <div class="rendered-md" style="margin-top: 8px;">${createRichFragmentHtml(`${feedbackBody} ${q.citation}`)}</div>
        </div>
      `;
    }

    const examHeaderHtml = isExam
      ? `
        <div class="exam-header-bar">
          <div>
            <strong>Simulasi Ujian Aktif</strong>
            <span class="section-meta" style="margin-left: 8px;">Chatbox AI Terkunci</span>
          </div>
          <div class="toolbar-group">
            <div class="exam-timer" id="examTimerDisplay" aria-live="off">
              <span class="material-symbols-rounded" aria-hidden="true">timer</span>
              <span data-timer-text>${formatDuration(session.remainingSeconds)}</span>
            </div>
            <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-quiz-action="cancel-exam">Batalkan</button>
            <button type="button" class="btn btn-primary btn-pill btn-sm" data-quiz-action="submit-session">Kumpulkan Ujian</button>
          </div>
        </div>
      `
      : `
        <div class="exam-header-bar">
          <div>
            <strong>Latihan Mandiri</strong>
            <span class="section-meta" style="margin-left: 8px;">${escapeHtml(session.docs[0]?.title || '')}</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-quiz-action="reset-setup">Ganti Paket</button>
            <button type="button" class="btn btn-primary btn-pill btn-sm" data-quiz-action="submit-session">Selesai &amp; Lihat Laporan</button>
          </div>
        </div>
      `;

    quizContainer.innerHTML = `
      ${examHeaderHtml}

      <div class="question-nav-grid" role="navigation" aria-label="Navigasi nomor soal">
        ${navHtml}
      </div>

      <article class="question-card ${revealClass}">
        <div class="question-top-meta">
          <div class="toolbar-group">
            <span class="meta-chip meta-chip-accent">Soal ${session.currentIndex + 1} / ${session.questions.length}</span>
            <span class="meta-chip">${escapeHtml(q.topic)}</span>
            <span class="meta-chip">${q.type === 'mcq' ? 'Pilihan Ganda' : 'Esai'}</span>
          </div>
          <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-quiz-action="toggle-flag" aria-pressed="${isFlagged}">
            <span class="material-symbols-rounded" aria-hidden="true">${isFlagged ? 'flag' : 'outlined_flag'}</span>
            <span>${isFlagged ? 'Ditandai Ragu' : 'Tandai Ragu-ragu'}</span>
          </button>
        </div>

        <div class="question-stem rendered-md">${createRichFragmentHtml(q.question)}</div>
        ${answerUiHtml}
        ${feedbackHtml}

        <div class="question-footer-actions">
          <button type="button" class="btn btn-glass-subtle btn-pill" data-quiz-action="prev" ${session.currentIndex === 0 ? 'disabled' : ''}>
            <span class="material-symbols-rounded" aria-hidden="true">chevron_left</span>
            <span>Sebelumnya</span>
          </button>

          <div class="toolbar-group">
            ${!isExam && !isChecked ? `
              <button type="button" class="btn btn-glass-accent btn-pill" data-quiz-action="check-practice">
                <span class="material-symbols-rounded" aria-hidden="true">task_alt</span>
                <span>Periksa Jawaban</span>
              </button>
            ` : ''}
            ${session.currentIndex < session.questions.length - 1 ? `
              <button type="button" class="btn btn-primary btn-pill" data-quiz-action="next">
                <span>Soal Berikutnya</span>
                <span class="material-symbols-rounded" aria-hidden="true">chevron_right</span>
              </button>
            ` : `
              <button type="button" class="btn btn-primary btn-pill" data-quiz-action="submit-session">
                <span>${isExam ? 'Kumpulkan Ujian' : 'Lihat Laporan'}</span>
              </button>
            `}
          </div>
        </div>
      </article>
    `;

    enhanceRenderedContainer(quizContainer);
    if (isExam) updateTimerBadgeDom();
  }

  async function checkCurrentPracticeAnswer() {
    const q = session.questions[session.currentIndex];
    const userAnswer = String(session.answers[q.id] || '').trim();
    if (!userAnswer) {
      showToast('Pilih atau tuliskan jawaban Anda terlebih dahulu.', 'error');
      return;
    }

    const sourceDoc = session.docs.find((d) => d.title === q.sourceDocTitle) || session.docs[0];

    if (q.type === 'mcq') {
      session.checkedMap[q.id] = true;
      const isRight = userAnswer === q.correctAnswer;
      if (!isRight) {
        await recordMistake({
          questionObj: q,
          userAnswer,
          analysis: `Jawaban Anda (${userAnswer}) belum sesuai. ${q.explanation}`,
          subjectId: sourceDoc?.subjectId,
          documentId: sourceDoc?.id,
          documentTitle: sourceDoc?.title
        });
      }
      renderQuizView();
      return;
    }

    const btn = quizContainer.querySelector('[data-quiz-action="check-practice"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Menilai esai...';
    }

    try {
      const evaluation = await evaluateEssayAnswer(q, userAnswer);
      session.essayEvaluations[q.id] = evaluation;
      session.checkedMap[q.id] = true;

      if (!evaluation.isCorrect || evaluation.score < 70) {
        await recordMistake({
          questionObj: q,
          userAnswer,
          analysis: evaluation.mistakeAnalysis || evaluation.feedback,
          subjectId: sourceDoc?.subjectId,
          documentId: sourceDoc?.id,
          documentTitle: sourceDoc?.title
        });
      }
      renderQuizView();
    } catch (err) {
      showToast(err.message || 'Gagal menilai esai.', 'error');
      renderQuizView();
    }
  }

  async function finishSession() {
    clearExamTimer();
    if (session.mode === 'exam') {
      deps.onExamLockChange(false);
    }

    session.status = 'evaluating';
    const elapsedSeconds = Math.max(1, Math.round((Date.now() - session.startedAt) / 1000));
    renderQuizView();

    const results = [];
    const topicMap = new Map();
    let correctCount = 0;

    for (const q of session.questions) {
      const userAnswer = String(session.answers[q.id] || '').trim();
      const sourceDoc = session.docs.find((d) => d.title === q.sourceDocTitle) || session.docs[0];
      let isCorrect = false;
      let score = 0;
      let analysis = q.explanation;

      if (q.type === 'mcq') {
        isCorrect = userAnswer === q.correctAnswer;
        score = isCorrect ? 100 : 0;
        if (!isCorrect) {
          analysis = userAnswer
            ? `Anda memilih "${userAnswer}", padahal kunci benar adalah "${q.correctAnswer}". ${q.explanation}`
            : `Soal belum dijawab. ${q.explanation}`;
        }
      } else {
        if (!userAnswer) {
          isCorrect = false;
          score = 0;
          analysis = `Soal esai tidak dijawab. ${q.explanation}`;
        } else if (session.essayEvaluations[q.id]) {
          const ev = session.essayEvaluations[q.id];
          isCorrect = Boolean(ev.isCorrect);
          score = ev.score;
          analysis = ev.mistakeAnalysis || ev.feedback;
        } else {
          try {
            const ev = await evaluateEssayAnswer(q, userAnswer);
            session.essayEvaluations[q.id] = ev;
            isCorrect = Boolean(ev.isCorrect);
            score = ev.score;
            analysis = ev.mistakeAnalysis || ev.feedback;
          } catch {
            isCorrect = false;
            score = 0;
            analysis = `Penilaian otomatis esai gagal saat itu. Bandingkan dengan kunci: ${q.correctAnswer}`;
          }
        }
      }

      if (isCorrect) correctCount += 1;

      if (!isCorrect && !session.checkedMap[q.id]) {
        await recordMistake({
          questionObj: q,
          userAnswer: userAnswer || '(Tidak dijawab)',
          analysis,
          subjectId: sourceDoc?.subjectId,
          documentId: sourceDoc?.id,
          documentTitle: sourceDoc?.title
        });
      }

      const topicName = q.topic || 'Konsep Umum';
      if (!topicMap.has(topicName)) {
        topicMap.set(topicName, { topic: topicName, total: 0, correct: 0 });
      }
      const stat = topicMap.get(topicName);
      stat.total += 1;
      if (isCorrect) stat.correct += 1;

      results.push({ questionObj: q, userAnswer, isCorrect, score, analysis });
    }

    const totalQ = session.questions.length;
    const finalScore = totalQ > 0 ? Math.round((correctCount / totalQ) * 100) : 0;

    const subtopicBreakdown = Array.from(topicMap.values())
      .map((item) => ({
        ...item,
        accuracy: Math.round((item.correct / item.total) * 100)
      }))
      .sort((a, b) => a.accuracy - b.accuracy);

    session.report = {
      finalScore,
      correctCount,
      wrongCount: totalQ - correctCount,
      totalQ,
      elapsedSeconds,
      subtopicBreakdown,
      results
    };
    session.status = 'results';
    session.justFinished = true;

    await putItem('quizzes', {
      id: session.id,
      mode: session.mode,
      subjectId: session.docs[0]?.subjectId || 'general',
      documentId: session.docs[0]?.id || '',
      score: finalScore,
      totalQuestions: totalQ,
      subtopicBreakdown,
      completedAt: Date.now()
    });

    renderQuizView();
  }

  function renderResultsReport() {
    const r = session.report;
    const revealClass = session.justFinished ? 'ai-reveal' : '';
    session.justFinished = false;

    const breakdownHtml = r.subtopicBreakdown
      .map((item) => {
        const barCls = item.accuracy < 60 ? 'is-weak' : item.accuracy < 80 ? 'is-medium' : '';
        return `
          <div class="subtopic-row">
            <div class="subtopic-row-top">
              <span>${escapeHtml(item.topic)}</span>
              <span class="mono-counter">${item.accuracy}% (${item.correct}/${item.total})</span>
            </div>
            <div class="accuracy-track" role="progressbar" aria-valuenow="${item.accuracy}" aria-valuemin="0" aria-valuemax="100">
              <div class="accuracy-fill ${barCls}" style="width: ${item.accuracy}%"></div>
            </div>
          </div>
        `;
      })
      .join('');

    const reviewCardsHtml = r.results
      .map((item, idx) => `
        <div class="mistake-card ${item.isCorrect ? 'is-mastered' : ''}">
          <div class="question-top-meta">
            <div class="toolbar-group">
              <span class="meta-chip">${idx + 1}. ${escapeHtml(item.questionObj.topic)}</span>
              <span class="meta-chip ${item.isCorrect ? 'meta-chip-accent' : ''}">${item.isCorrect ? 'Benar' : 'Salah'}</span>
            </div>
            <span class="citation-badge">${escapeHtml(item.questionObj.citation.replace(/^\[|\]$/g, ''))}</span>
          </div>
          <div class="rendered-md">${createRichFragmentHtml(item.questionObj.question)}</div>
          <div class="mistake-compare-grid">
            <div class="mistake-box ${item.isCorrect ? 'mistake-box-right' : 'mistake-box-wrong'}">
              <strong>Jawaban Anda:</strong>
              <div class="rendered-md">${createRichFragmentHtml(item.userAnswer || '(Tidak dijawab)')}</div>
            </div>
            <div class="mistake-box mistake-box-right">
              <strong>Kunci Jawaban:</strong>
              <div class="rendered-md">${createRichFragmentHtml(item.questionObj.correctAnswer)}</div>
            </div>
          </div>
          <div class="mistake-analysis rendered-md">${createRichFragmentHtml(item.analysis)}</div>
        </div>
      `)
      .join('');

    quizContainer.innerHTML = `
      <div class="tonal-card ${revealClass}">
        <h2 class="section-title">${session.mode === 'exam' ? 'Laporan Evaluasi Simulasi Ujian' : 'Laporan Latihan Mandiri'}</h2>
        <p class="section-meta">${r.wrongCount > 0 ? `${r.wrongCount} soal salah telah otomatis disimpan ke Bank Kesalahan.` : 'Semua soal dijawab tepat pada sesi ini.'}</p>

        <div class="score-summary-grid">
          <div class="score-stat-card">
            <div class="score-stat-label">Skor Akhir</div>
            <div class="score-stat-value">${r.finalScore}%</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Benar</div>
            <div class="score-stat-value">${r.correctCount}</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Salah</div>
            <div class="score-stat-value">${r.wrongCount}</div>
          </div>
          <div class="score-stat-card">
            <div class="score-stat-label">Waktu Terpakai</div>
            <div class="score-stat-value">${formatDuration(r.elapsedSeconds)}</div>
          </div>
        </div>

        <h3 style="font-size: 1rem; margin-bottom: 10px;">Akurasi per Sub-bab (Terlemah ke Terkuat)</h3>
        <div class="subtopic-breakdown">${breakdownHtml}</div>

        <div class="toolbar-group" style="margin-top: 20px;">
          <button type="button" class="btn btn-primary btn-pill" data-quiz-action="reset-setup">Buat Sesi Baru</button>
          ${r.wrongCount > 0 ? `<button type="button" class="btn btn-glass-accent btn-pill" data-global-action="goto-mistakes">Buka Bank Kesalahan</button>` : ''}
        </div>
      </div>

      <div class="mistake-list" style="margin-top: 20px;">
        ${reviewCardsHtml}
      </div>
    `;

    enhanceRenderedContainer(quizContainer);
  }

  /* ========================================================================
     MISTAKE VAULT (BANK KESALAHAN) & DRILL MODE
     ======================================================================== */

  function populateMistakeSubjectFilter() {
    if (!mistakeSubjectFilter) return;
    const prevValue = mistakeSubjectFilter.value || 'all';
    const subjects = deps.getSubjects();
    const options = [`<option value="all">Semua Mata Pelajaran</option>`];
    subjects.forEach((s) => {
      options.push(`<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`);
    });
    mistakeSubjectFilter.innerHTML = options.join('');
    mistakeSubjectFilter.value = subjects.some((s) => s.id === prevValue) ? prevValue : 'all';
  }

  function getFilteredMistakes() {
    const all = deps.getMistakes();
    const subjFilter = mistakeSubjectFilter ? mistakeSubjectFilter.value : 'all';
    const statusFilter = mistakeStatusFilter ? mistakeStatusFilter.value : 'unmastered';

    return all
      .filter((m) => {
        if (subjFilter !== 'all' && m.subjectId !== subjFilter) return false;
        if (statusFilter === 'unmastered' && m.mastered) return false;
        if (statusFilter === 'mastered' && !m.mastered) return false;
        return true;
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  function renderMistakesView() {
    if (!mistakesContainer) return;
    populateMistakeSubjectFilter();

    const all = deps.getMistakes();
    const unmasteredCount = all.filter((m) => !m.mastered).length;

    if (mistakesStat) {
      mistakesStat.textContent = `${unmasteredCount} belum tuntas, ${all.length} total tersimpan`;
    }
    if (btnStartMistakeDrill) {
      btnStartMistakeDrill.disabled = unmasteredCount === 0;
    }

    if (drillState) {
      renderMistakeDrill();
      return;
    }

    const filtered = getFilteredMistakes();

    if (all.length === 0) {
      mistakesContainer.innerHTML = renderStateCard({
        icon: 'verified',
        title: 'Bank Kesalahan Masih Kosong',
        desc: 'Setiap soal yang dijawab keliru pada Latihan Mandiri atau Simulasi Ujian akan tercatat otomatis di sini beserta analisis kesalahannya.',
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-global-action="goto-quiz">Mulai Latihan Soal</button>`
      });
      return;
    }

    if (filtered.length === 0) {
      mistakesContainer.innerHTML = renderStateCard({
        icon: 'filter_list_off',
        title: 'Tidak Ada Soal pada Filter Ini',
        desc: 'Semua soal untuk mata pelajaran atau status yang dipilih sudah tuntas. Ubah filter untuk melihat riwayat lainnya.'
      });
      return;
    }

    const cardsHtml = filtered
      .map((m) => `
        <article class="mistake-card ${m.mastered ? 'is-mastered' : ''}">
          <div class="question-top-meta">
            <div class="toolbar-group">
              <span class="meta-chip meta-chip-accent">${escapeHtml(m.subjectName || 'Umum')}</span>
              <span class="meta-chip">${escapeHtml(m.documentTitle || 'Dokumen')}</span>
              <span class="meta-chip">${escapeHtml(m.topic || 'Topik')}</span>
            </div>
            <span class="citation-badge">${escapeHtml(String(m.citation || 'Dokumen').replace(/^\[|\]$/g, ''))}</span>
          </div>

          <div class="rendered-md">${createRichFragmentHtml(m.question)}</div>

          <div class="mistake-compare-grid">
            <div class="mistake-box mistake-box-wrong">
              <strong>Jawaban Salah Sebelumnya:</strong>
              <div class="rendered-md">${createRichFragmentHtml(m.userAnswer)}</div>
            </div>
            <div class="mistake-box mistake-box-right">
              <strong>Jawaban Benar:</strong>
              <div class="rendered-md">${createRichFragmentHtml(m.correctAnswer)}</div>
            </div>
          </div>

          <div class="mistake-analysis">
            <strong>Analisis Kesalahan:</strong>
            <div class="rendered-md" style="margin-top: 4px;">${createRichFragmentHtml(m.analysis)}</div>
          </div>

          <div class="mistake-card-actions">
            <span class="section-meta">${m.mastered ? 'Status: Sudah Dikuasai' : 'Status: Belum Tuntas'}</span>
            <div class="toolbar-group">
              <button type="button" class="btn btn-glass-accent btn-pill btn-sm" data-mistake-toggle="${escapeHtml(m.id)}">
                <span class="material-symbols-rounded" aria-hidden="true">${m.mastered ? 'replay' : 'check_circle'}</span>
                <span>${m.mastered ? 'Tandai Belum Tuntas' : 'Tandai Tuntas'}</span>
              </button>
              <button type="button" class="icon-btn icon-btn-sm" data-mistake-delete="${escapeHtml(m.id)}" aria-label="Hapus entri dari Bank Kesalahan">
                <span class="material-symbols-rounded" aria-hidden="true">delete</span>
              </button>
            </div>
          </div>
        </article>
      `)
      .join('');

    mistakesContainer.innerHTML = `<div class="mistake-list">${cardsHtml}</div>`;
    enhanceRenderedContainer(mistakesContainer);
  }

  function startMistakeDrill() {
    const subjFilter = mistakeSubjectFilter ? mistakeSubjectFilter.value : 'all';
    const items = deps
      .getMistakes()
      .filter((m) => !m.mastered && (subjFilter === 'all' || m.subjectId === subjFilter));

    if (!items.length) {
      showToast('Tidak ada soal belum tuntas untuk mode Drill pada filter ini.', 'error');
      return;
    }

    drillState = {
      items,
      index: 0,
      selectedOption: '',
      essayText: '',
      checked: false,
      isCorrect: false,
      masteredInSession: 0
    };
    renderMistakesView();
  }

  function renderMistakeDrill() {
    const item = drillState.items[drillState.index];
    if (!item) {
      const doneCount = drillState.masteredInSession;
      drillState = null;
      mistakesContainer.innerHTML = renderStateCard({
        icon: 'workspace_premium',
        title: 'Sesi Drill Kesalahan Selesai',
        desc: `Anda berhasil menuntaskan ${doneCount} soal dari sesi Drill ini.`,
        actionsHtml: `<button type="button" class="btn btn-primary btn-pill" data-drill-action="exit">Kembali ke Bank Kesalahan</button>`
      });
      return;
    }

    const letters = ['A', 'B', 'C', 'D', 'E'];
    const isMcq = item.type === 'mcq' && Array.isArray(item.options) && item.options.length > 0;

    const inputHtml = isMcq
      ? `
        <div class="quiz-options">
          ${item.options
            .map((opt, idx) => {
              const cls = ['quiz-option'];
              if (drillState.selectedOption === opt) cls.push('is-selected');
              if (drillState.checked) {
                if (opt === item.correctAnswer) cls.push('is-correct');
                else if (drillState.selectedOption === opt && opt !== item.correctAnswer) cls.push('is-wrong');
              }
              return `
                <button type="button" class="${cls.join(' ')}" data-drill-option="${idx}" ${drillState.checked ? 'disabled' : ''}>
                  <span class="option-letter">${letters[idx] || idx + 1}</span>
                  <span class="rendered-md">${createRichFragmentHtml(opt)}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      `
      : `
        <div class="form-field">
          <label for="drillEssayInput" class="field-label">Kerjakan Ulang Jawaban Esai</label>
          <textarea id="drillEssayInput" class="input-field textarea-field" rows="4" placeholder="Tuliskan jawaban perbaikan Anda..." ${drillState.checked ? 'disabled' : ''}>${escapeHtml(drillState.essayText)}</textarea>
        </div>
      `;

    const feedbackHtml = drillState.checked
      ? `
        <div class="quiz-feedback-box ai-reveal ${drillState.isCorrect ? 'is-correct' : 'is-wrong'}">
          <p><strong>${drillState.isCorrect ? 'Tepat! Soal otomatis ditandai Tuntas.' : 'Masih belum tepat. Pelajari analisis berikut:'}</strong></p>
          <div class="rendered-md" style="margin-top: 8px;">${createRichFragmentHtml(`**Kunci:** ${item.correctAnswer}\n\n${item.analysis}`)}</div>
        </div>
      `
      : '';

    mistakesContainer.innerHTML = `
      <div class="exam-header-bar">
        <div>
          <strong>Mode Drill Bank Kesalahan</strong>
          <span class="section-meta" style="margin-left: 8px;">Soal ${drillState.index + 1} dari ${drillState.items.length}</span>
        </div>
        <button type="button" class="btn btn-glass-subtle btn-pill btn-sm" data-drill-action="exit">Keluar dari Drill</button>
      </div>

      <article class="question-card">
        <div class="question-top-meta">
          <div class="toolbar-group">
            <span class="meta-chip meta-chip-accent">${escapeHtml(item.subjectName)}</span>
            <span class="meta-chip">${escapeHtml(item.topic)}</span>
          </div>
          <span class="citation-badge">${escapeHtml(String(item.citation || 'Dokumen').replace(/^\[|\]$/g, ''))}</span>
        </div>

        <div class="question-stem rendered-md">${createRichFragmentHtml(item.question)}</div>
        ${inputHtml}
        ${feedbackHtml}

        <div class="question-footer-actions">
          <span></span>
          <div class="toolbar-group">
            ${!drillState.checked ? `
              <button type="button" class="btn btn-primary btn-pill" data-drill-action="check">Periksa Jawaban Drill</button>
            ` : `
              ${!drillState.isCorrect ? `<button type="button" class="btn btn-glass-accent btn-pill" data-drill-action="mark-mastered">Tandai Tuntas Manual</button>` : ''}
              <button type="button" class="btn btn-primary btn-pill" data-drill-action="next">
                <span>${drillState.index + 1 < drillState.items.length ? 'Soal Drill Berikutnya' : 'Selesai Drill'}</span>
              </button>
            `}
          </div>
        </div>
      </article>
    `;

    enhanceRenderedContainer(mistakesContainer);
  }

  /* ========================================================================
     EVENT DELEGATION FOR QUIZ, EXAM & MISTAKES
     ======================================================================== */
  function bindEvents() {
    if (quizContainer) {
      quizContainer.addEventListener('submit', (event) => {
        if (event.target.id === 'practiceConfigForm') {
          event.preventDefault();
          const activeDoc = getSelectedDoc();
          if (!activeDoc) return;
          const config = {
            count: Number(document.getElementById('practiceCount').value) || 10,
            questionType: document.getElementById('practiceType').value || 'mixed',
            difficulty: document.getElementById('practiceDifficulty').value || 'Standar UAS'
          };
          startGeneration('practice', [activeDoc], config);
        } else if (event.target.id === 'examConfigForm') {
          event.preventDefault();
          const checkedBoxes = Array.from(quizContainer.querySelectorAll('input[name="examDocIds"]:checked'));
          if (checkedBoxes.length === 0) {
            showToast('Pilih minimal satu dokumen sumber untuk Simulasi Ujian.', 'error');
            return;
          }
          const ids = new Set(checkedBoxes.map((cb) => cb.value));
          const selectedDocs = deps.getDocuments().filter((d) => ids.has(d.id));
          const config = {
            count: Number(document.getElementById('examCount').value) || 10,
            questionType: 'mcq',
            difficulty: document.getElementById('examDifficulty').value || 'Standar UAS',
            durationMinutes: Number(document.getElementById('examDuration').value) || 30
          };
          startGeneration('exam', selectedDocs, config);
        }
      });

      quizContainer.addEventListener('change', (event) => {
        if (event.target.id === 'examSubjectSelect') {
          const subjectId = event.target.value;
          const checklist = document.getElementById('examDocChecklist');
          if (checklist) {
            const matching = deps.getDocuments().filter((d) => d.subjectId === subjectId);
            checklist.innerHTML = renderExamDocChecklistHtml(matching, null);
          }
        }
      });

      quizContainer.addEventListener('input', (event) => {
        if (event.target.id === 'quizEssayInput' && session && session.status === 'active') {
          const q = session.questions[session.currentIndex];
          if (q) session.answers[q.id] = event.target.value;
        }
      });

      quizContainer.addEventListener('click', async (event) => {
        const jumpBtn = event.target.closest('[data-quiz-jump]');
        if (jumpBtn && session && session.status === 'active') {
          session.currentIndex = Number(jumpBtn.getAttribute('data-quiz-jump'));
          renderQuizView();
          return;
        }

        const optBtn = event.target.closest('[data-quiz-option]');
        if (optBtn && session && session.status === 'active') {
          const q = session.questions[session.currentIndex];
          if (!q || session.checkedMap[q.id]) return;
          const optIdx = Number(optBtn.getAttribute('data-quiz-option'));
          session.answers[q.id] = q.options[optIdx];
          renderQuizView();
          return;
        }

        const actionBtn = event.target.closest('[data-quiz-action]');
        if (!actionBtn) return;
        const action = actionBtn.getAttribute('data-quiz-action');

        if (action === 'retry-generate' && session) {
          startGeneration(session.mode, session.docs, session.config);
        } else if (action === 'reset-setup') {
          clearExamTimer();
          deps.onExamLockChange(false);
          session = null;
          renderQuizView();
        } else if (action === 'prev' && session && session.currentIndex > 0) {
          session.currentIndex -= 1;
          renderQuizView();
        } else if (action === 'next' && session && session.currentIndex < session.questions.length - 1) {
          session.currentIndex += 1;
          renderQuizView();
        } else if (action === 'toggle-flag' && session) {
          const q = session.questions[session.currentIndex];
          if (session.flagged.has(q.id)) session.flagged.delete(q.id);
          else session.flagged.add(q.id);
          renderQuizView();
        } else if (action === 'check-practice' && session) {
          await checkCurrentPracticeAnswer();
        } else if (action === 'submit-session' && session) {
          const unanswered = session.questions.filter((q) => !String(session.answers[q.id] || '').trim()).length;
          if (unanswered > 0) {
            const ok = await confirmAction({
              title: session.mode === 'exam' ? 'Kumpulkan Simulasi Ujian?' : 'Selesaikan Sesi Latihan?',
              message: `Masih ada ${unanswered} soal yang belum dijawab. Tetap kumpulkan dan lihat hasil evaluasi sekarang?`,
              confirmLabel: 'Kumpulkan Sekarang',
              danger: false
            });
            if (!ok) return;
          }
          await finishSession();
        } else if (action === 'cancel-exam' && session) {
          const ok = await confirmAction({
            title: 'Batalkan Simulasi Ujian?',
            message: 'Progres ujian ini akan dihapus dan kunci Chatbox AI akan dibuka kembali.',
            confirmLabel: 'Batalkan Ujian',
            danger: true
          });
          if (!ok) return;
          clearExamTimer();
          deps.onExamLockChange(false);
          session = null;
          renderQuizView();
          showToast('Simulasi ujian dibatalkan. Chatbox AI dibuka kembali.');
        }
      });
    }

    if (mistakeSubjectFilter) {
      mistakeSubjectFilter.addEventListener('change', () => {
        drillState = null;
        renderMistakesView();
      });
    }

    if (mistakeStatusFilter) {
      mistakeStatusFilter.addEventListener('change', () => {
        drillState = null;
        renderMistakesView();
      });
    }

    if (btnStartMistakeDrill) {
      btnStartMistakeDrill.addEventListener('click', startMistakeDrill);
    }

    if (mistakesContainer) {
      mistakesContainer.addEventListener('input', (event) => {
        if (event.target.id === 'drillEssayInput' && drillState) {
          drillState.essayText = event.target.value;
        }
      });

      mistakesContainer.addEventListener('click', async (event) => {
        const toggleBtn = event.target.closest('[data-mistake-toggle]');
        if (toggleBtn) {
          const id = toggleBtn.getAttribute('data-mistake-toggle');
          const entry = deps.getMistakes().find((m) => m.id === id);
          if (!entry) return;
          entry.mastered = !entry.mastered;
          await putItem('mistakes', entry);
          await deps.refreshMistakes();
          showToast(entry.mastered ? 'Soal ditandai Tuntas.' : 'Soal dikembalikan ke daftar Belum Tuntas.', 'success');
          return;
        }

        const delBtn = event.target.closest('[data-mistake-delete]');
        if (delBtn) {
          const id = delBtn.getAttribute('data-mistake-delete');
          const ok = await confirmAction({
            title: 'Hapus dari Bank Kesalahan?',
            message: 'Entri soal ini akan dihapus permanen dari Bank Kesalahan.',
            confirmLabel: 'Hapus',
            danger: true
          });
          if (!ok) return;
          await deleteItem('mistakes', id);
          await deps.refreshMistakes();
          showToast('Entri dihapus dari Bank Kesalahan.');
          return;
        }

        const drillOpt = event.target.closest('[data-drill-option]');
        if (drillOpt && drillState && !drillState.checked) {
          const item = drillState.items[drillState.index];
          drillState.selectedOption = item.options[Number(drillOpt.getAttribute('data-drill-option'))];
          renderMistakesView();
          return;
        }

        const drillActionBtn = event.target.closest('[data-drill-action]');
        if (drillActionBtn && drillState) {
          const act = drillActionBtn.getAttribute('data-drill-action');
          const item = drillState.items[drillState.index];

          if (act === 'exit') {
            drillState = null;
            renderMistakesView();
          } else if (act === 'check' && item) {
            const isMcq = item.type === 'mcq' && Array.isArray(item.options) && item.options.length > 0;
            if (isMcq) {
              if (!drillState.selectedOption) {
                showToast('Pilih salah satu opsi jawaban terlebih dahulu.', 'error');
                return;
              }
              drillState.checked = true;
              drillState.isCorrect = drillState.selectedOption === item.correctAnswer;
              if (drillState.isCorrect) {
                item.mastered = true;
                drillState.masteredInSession += 1;
                await putItem('mistakes', item);
                await deps.refreshMistakes(false);
              }
              renderMistakesView();
            } else {
              if (!drillState.essayText.trim()) {
                showToast('Tuliskan jawaban perbaikan Anda terlebih dahulu.', 'error');
                return;
              }
              drillActionBtn.disabled = true;
              drillActionBtn.textContent = 'Menilai...';
              try {
                const ev = await evaluateEssayAnswer(
                  { question: item.question, correctAnswer: item.correctAnswer, explanation: item.analysis },
                  drillState.essayText
                );
                drillState.checked = true;
                drillState.isCorrect = Boolean(ev.isCorrect);
                if (drillState.isCorrect) {
                  item.mastered = true;
                  drillState.masteredInSession += 1;
                  await putItem('mistakes', item);
                  await deps.refreshMistakes(false);
                }
              } catch (err) {
                showToast(err.message || 'Gagal menilai esai.', 'error');
              }
              renderMistakesView();
            }
          } else if (act === 'mark-mastered' && item) {
            item.mastered = true;
            drillState.masteredInSession += 1;
            await putItem('mistakes', item);
            await deps.refreshMistakes(false);
            drillState.index += 1;
            drillState.selectedOption = '';
            drillState.essayText = '';
            drillState.checked = false;
            drillState.isCorrect = false;
            renderMistakesView();
          } else if (act === 'next') {
            drillState.index += 1;
            drillState.selectedOption = '';
            drillState.essayText = '';
            drillState.checked = false;
            drillState.isCorrect = false;
            renderMistakesView();
          }
        }
      });
    }
  }

  bindEvents();

  return {
    setSubmode,
    getSubmode,
    isExamActive,
    renderQuizView,
    renderMistakesView,
    clearExamTimer
  };
}