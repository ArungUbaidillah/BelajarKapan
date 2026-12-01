/* ==========================================================================
   BELAJAR KAPAN: UI UTILITIES, LIQUID GLASS MOTION & FLUID SCRAMBLE HERO
   - Theme & Ambient 5-Orb Aurora Control
   - Smooth Fluid Hero Text Scramble (tanpa referensi subjudul lama, aman di
     Desktop & Mobile, menghormati prefers-reduced-motion)
   - Sliding Pill Indicator, 60fps Specular Spotlight, Modals, Confirm Dialog,
     State Cards, Progressive Loading, & Toast Notifications
   - Nol karakter em dash di seluruh teks antarmuka
   ========================================================================== */

const SCRAMBLE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

let heroScrambleTimerId = null;
let heroScrambleRafId = null;
let heroScrambleActive = false;

let confirmResolver = null;
let lastFocusedBeforeModal = null;

function escapeUiHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function prefersReducedMotion() {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* ==========================================================================
   1. THEME & AMBIENT AURORA MOTION
   ========================================================================== */
export function applyTheme(theme) {
  const safeTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', safeTheme);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', safeTheme === 'dark' ? '#060D13' : '#EEF4F7');
  }

  const iconName = safeTheme === 'dark' ? 'light_mode' : 'dark_mode';
  const sidebarIcon = document.getElementById('themeIconSidebar');
  const authIcon = document.getElementById('themeIconAuth');
  if (sidebarIcon) sidebarIcon.textContent = iconName;
  if (authIcon) authIcon.textContent = iconName;
}

export function applyAmbientMotion(enabled) {
  const isActive = enabled !== false;
  document.documentElement.setAttribute('data-ambient-motion', isActive ? 'active' : 'paused');

  const switchBtn = document.getElementById('btnToggleAmbientMotion');
  if (switchBtn) {
    switchBtn.setAttribute('aria-checked', String(isActive));
  }

  const descEl = document.getElementById('ambientMotionDesc');
  if (descEl) {
    descEl.textContent = isActive
      ? 'Aktif: gradasi aurora coral dan ocean teal mengalir halus. Otomatis berhenti saat Simulasi Ujian.'
      : 'Dijeda: latar aurora tetap statis untuk menghemat baterai dan kenyamanan fokus.';
  }
}

/* ==========================================================================
   2. SLIDING INDICATOR & 60FPS SPECULAR SPOTLIGHT
   ========================================================================== */
export function positionSlidingIndicator(containerEl, activeBtn, indicatorEl) {
  if (!containerEl || !activeBtn || !indicatorEl) return;

  window.requestAnimationFrame(() => {
    if (!activeBtn || activeBtn.hidden) return;
    const width = activeBtn.offsetWidth;
    const left = activeBtn.offsetLeft;
    if (width <= 0) return;

    const padLeft = parseFloat(window.getComputedStyle(containerEl).paddingLeft) || 4;
    const offsetX = Math.max(0, left - padLeft);

    indicatorEl.style.width = `${width}px`;
    indicatorEl.style.transform = `translate3d(${offsetX}px, 0, 0)`;
    indicatorEl.style.opacity = '1';
  });
}

export function initSpotlightEffects() {
  if (typeof window === 'undefined') return;
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;

  let rafPending = false;
  let lastEvent = null;

  document.addEventListener(
    'pointermove',
    (event) => {
      lastEvent = event;
      if (rafPending) return;
      rafPending = true;

      window.requestAnimationFrame(() => {
        rafPending = false;
        const ev = lastEvent;
        if (!ev) return;

        const target = ev.target?.closest?.('.glass-spotlight');
        if (!target) return;

        const rect = target.getBoundingClientRect();
        if (!rect.width || !rect.height) return;

        const x = Math.round(ev.clientX - rect.left);
        const y = Math.round(ev.clientY - rect.top);
        target.style.setProperty('--spot-x', `${x}px`);
        target.style.setProperty('--spot-y', `${y}px`);
      });
    },
    { passive: true }
  );
}

/* ==========================================================================
   3. CLEAN FLUID HERO TEXT SCRAMBLE (DESKTOP & MOBILE ANTI-SHIFT)
   ========================================================================== */
export function stopHeroScramble() {
  heroScrambleActive = false;
  if (heroScrambleTimerId) {
    window.clearTimeout(heroScrambleTimerId);
    heroScrambleTimerId = null;
  }
  if (heroScrambleRafId) {
    window.cancelAnimationFrame(heroScrambleRafId);
    heroScrambleRafId = null;
  }
}

export function scrambleHeroText(element, phrases = [], intervalMs = 6500) {
  stopHeroScramble();
  if (!element) return;

  const list = Array.isArray(phrases) && phrases.length
    ? phrases.map((p) => String(p || '').trim()).filter(Boolean)
    : ['Mau belajar kapan woi'];

  let currentIdx = 0;
  element.textContent = list[0];

  if (list.length <= 1) return;

  heroScrambleActive = true;

  const animateTransition = (fromText, toText) => {
    if (!heroScrambleActive || !document.body.contains(element)) {
      stopHeroScramble();
      return;
    }

    if (prefersReducedMotion()) {
      element.textContent = toText;
      scheduleNext();
      return;
    }

    const maxLen = Math.max(fromText.length, toText.length);
    const totalFrames = 28;
    let frame = 0;

    const queue = [];
    for (let i = 0; i < maxLen; i += 1) {
      const targetChar = toText[i] || '';
      const startFrame = Math.floor((i / Math.max(1, maxLen)) * 10);
      const endFrame = startFrame + 10 + Math.floor(Math.random() * 8);
      queue.push({
        from: fromText[i] || '',
        to: targetChar,
        start: startFrame,
        end: Math.min(totalFrames, endFrame),
        char: ''
      });
    }

    const step = () => {
      if (!heroScrambleActive || !document.body.contains(element)) {
        stopHeroScramble();
        return;
      }

      let output = '';
      let completeCount = 0;

      for (let i = 0; i < queue.length; i += 1) {
        const item = queue[i];
        if (frame >= item.end) {
          completeCount += 1;
          output += item.to;
        } else if (frame >= item.start) {
          // Pertahankan spasi agar pemecahan baris di layar HP/Desktop tetap stabil tanpa loncatan
          if (item.to === ' ' || item.from === ' ') {
            output += ' ';
          } else {
            if (!item.char || frame % 2 === 0) {
              const randIdx = Math.floor(Math.random() * SCRAMBLE_CHARSET.length);
              item.char = SCRAMBLE_CHARSET[randIdx];
            }
            output += item.char;
          }
        } else {
          output += item.from;
        }
      }

      element.textContent = output;
      frame += 1;

      if (completeCount < queue.length && frame <= totalFrames + 4) {
        heroScrambleRafId = window.requestAnimationFrame(step);
      } else {
        element.textContent = toText;
        heroScrambleRafId = null;
        scheduleNext();
      }
    };

    heroScrambleRafId = window.requestAnimationFrame(step);
  };

  const scheduleNext = () => {
    if (!heroScrambleActive) return;
    heroScrambleTimerId = window.setTimeout(() => {
      if (!heroScrambleActive || !document.body.contains(element)) {
        stopHeroScramble();
        return;
      }
      const prevText = list[currentIdx];
      currentIdx = (currentIdx + 1) % list.length;
      const nextText = list[currentIdx];
      animateTransition(prevText, nextText);
    }, Math.max(2500, Number(intervalMs) || 6500));
  };

  scheduleNext();
}

/* ==========================================================================
   4. ACCESSIBLE MODALS & CONFIRMATION DIALOG
   ========================================================================== */
export function openModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;

  lastFocusedBeforeModal = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modal.hidden = false;

  window.requestAnimationFrame(() => {
    const focusTarget = modal.querySelector(
      'input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not([data-close-modal]):not(:disabled)'
    );
    focusTarget?.focus?.();
  });
}

export function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;

  modal.hidden = true;

  if (modalId === 'confirmModal' && typeof confirmResolver === 'function') {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(false);
  }

  if (lastFocusedBeforeModal && document.body.contains(lastFocusedBeforeModal)) {
    lastFocusedBeforeModal.focus?.();
    lastFocusedBeforeModal = null;
  }
}

export function initModalHandlers() {
  document.addEventListener('click', (event) => {
    const closeTrigger = event.target.closest?.('[data-close-modal]');
    if (closeTrigger) {
      const id = closeTrigger.getAttribute('data-close-modal');
      if (id) closeModal(id);
      return;
    }

    // Tutup modal saat klik pada area gelap di luar kartu modal
    if (event.target.classList?.contains('modal-overlay') && event.target.id) {
      closeModal(event.target.id);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openModals = Array.from(document.querySelectorAll('.modal-overlay:not([hidden])'));
    if (!openModals.length) return;

    event.preventDefault();
    const topModal = openModals[openModals.length - 1];
    if (topModal?.id) closeModal(topModal.id);
  });

  document.getElementById('btnConfirmCancel')?.addEventListener('click', () => {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.hidden = true;
    if (typeof confirmResolver === 'function') {
      const resolve = confirmResolver;
      confirmResolver = null;
      resolve(false);
    }
  });

  document.getElementById('btnConfirmOk')?.addEventListener('click', () => {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.hidden = true;
    if (typeof confirmResolver === 'function') {
      const resolve = confirmResolver;
      confirmResolver = null;
      resolve(true);
    }
  });
}

export function confirmAction({
  title = 'Konfirmasi Tindakan',
  message = 'Apakah Anda yakin ingin melanjutkan?',
  confirmLabel = 'Lanjutkan',
  cancelLabel = 'Batal',
  danger = false
} = {}) {
  const modal = document.getElementById('confirmModal');
  if (!modal) {
    return Promise.resolve(window.confirm(message));
  }

  if (typeof confirmResolver === 'function') {
    const prevResolve = confirmResolver;
    confirmResolver = null;
    prevResolve(false);
  }

  const titleEl = document.getElementById('confirmTitle');
  const msgEl = document.getElementById('confirmMessage');
  const okBtn = document.getElementById('btnConfirmOk');
  const cancelBtn = document.getElementById('btnConfirmCancel');

  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (okBtn) {
    okBtn.textContent = confirmLabel;
    okBtn.classList.toggle('btn-danger', Boolean(danger));
    okBtn.classList.toggle('btn-primary', !danger);
  }
  if (cancelBtn) cancelBtn.textContent = cancelLabel;

  openModal('confirmModal');

  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

/* ==========================================================================
   5. TOAST NOTIFICATIONS
   ========================================================================== */
export function showToast(message, type = 'info', durationMs = 3600) {
  const container = document.getElementById('toastContainer');
  if (!container || !message) return;

  // Batasi maksimal 3 toast sekaligus agar layar tetap lega
  while (container.children.length >= 3) {
    container.firstElementChild?.remove();
  }

  const toast = document.createElement('div');
  toast.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`.trim();
  toast.setAttribute('role', 'status');
  toast.textContent = String(message);
  container.appendChild(toast);

  const safeDuration = type === 'error' ? Math.max(durationMs, 4800) : durationMs;
  window.setTimeout(() => {
    toast.style.transition = 'opacity 220ms ease, transform 220ms ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translate3d(0, -6px, 0)';
    window.setTimeout(() => toast.remove(), 240);
  }, safeDuration);
}

/* ==========================================================================
   6. STATE CARDS, PROGRESSIVE LOADING & TIME FORMATTER
   ========================================================================== */
export function renderStateCard({
  icon = 'info',
  title = '',
  desc = '',
  actionsHtml = '',
  isError = false,
  compact = false
} = {}) {
  return `
    <div class="state-card ${isError ? 'is-error' : ''} ${compact ? 'state-card-compact' : ''}">
      ${icon ? `
        <span class="state-icon-wrap" aria-hidden="true">
          <span class="material-symbols-rounded">${escapeUiHtml(icon)}</span>
        </span>
      ` : ''}
      ${title ? `<h3 class="state-title">${escapeUiHtml(title)}</h3>` : ''}
      ${desc ? `<p class="state-desc">${escapeUiHtml(desc)}</p>` : ''}
      ${actionsHtml ? `<div class="state-actions">${actionsHtml}</div>` : ''}
    </div>
  `;
}

export function renderProgressiveLoading({
  title = 'Memproses...',
  desc = '',
  steps = [],
  activeIndex = 0
} = {}) {
  const stepsHtml = Array.isArray(steps) && steps.length
    ? `
      <div class="progress-steps" aria-label="Tahapan proses">
        ${steps
          .map((label, idx) => {
            const cls = idx < activeIndex ? 'is-done' : idx === activeIndex ? 'is-active' : '';
            return `<span class="progress-step ${cls}">${escapeUiHtml(label)}</span>`;
          })
          .join('')}
      </div>
    `
    : '';

  return `
    <div class="state-card">
      <div class="loading-spinner" role="status" aria-label="${escapeUiHtml(title)}"></div>
      <h3 class="state-title">${escapeUiHtml(title)}</h3>
      ${desc ? `<p class="state-desc">${escapeUiHtml(desc)}</p>` : ''}
      ${stepsHtml}
    </div>
  `;
}

export function formatRelativeTime(timestamp) {
  const ts = Number(timestamp || 0);
  if (!ts) return '';

  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return 'Baru saja';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} mnt lalu`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} jam lalu`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} hari lalu`;

  try {
    return new Date(ts).toLocaleDateString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
  } catch {
    return '';
  }
}
