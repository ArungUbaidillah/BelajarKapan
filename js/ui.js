/* ==========================================================================
   BELAJAR KAPAN: APPLE iOS LIQUID GLASS UI ENGINE
   - Sliding Convex Glass Lens Indicator (Top Nav, Sidebar Mode, Chat Mode)
   - RAF-Throttled Specular Border Spotlight (Desktop Fine Pointer Only)
   - Cycling 700ms Academic Text Scramble (Height-Locked Anti-Jump)
   - Visibility Auto-Pause, Exam Mode Atmosphere Dimming & Idle Header Guard
   - Modals, Accessible Confirmation Dialog, Toasts & Reusable State Cards
   ========================================================================== */

import { escapeHtml } from './renderer.js';

let confirmResolver = null;
let lastFocusedElement = null;
let lifecycleObserversBound = false;
let heroScrambleIntervalId = null;
let heroScrambleRafId = 0;

const SPOTLIGHT_SELECTOR = [
  '.glass-spotlight',
  '.glass-nav-dock',
  '.top-actions-capsule',
  '.sidebar',
  '.chat-panel',
  '.summary-hero',
  '.summary-section-card',
  '.tonal-card',
  '.indicator-card',
  '.hub-action-card',
  '.upload-slot-card',
  '.scan-visualizer-card'
].join(', ');

/* ==========================================================================
   THEME & AMBIENT MOTION (EYE COMFORT & 60FPS CONTROL)
   ========================================================================== */
export function applyTheme(theme) {
  const safeTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', safeTheme);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', safeTheme === 'dark' ? '#060D13' : '#DAE6EE');
  }

  const icon = document.getElementById('themeIconSidebar');
  if (icon) {
    icon.textContent = safeTheme === 'dark' ? 'light_mode' : 'dark_mode';
  }
}

export function applyAmbientMotion(enabled) {
  const active = enabled !== false;
  document.documentElement.setAttribute('data-ambient-motion', active ? 'active' : 'static');
  document.body.classList.toggle('static-ambient', !active);

  const toggleBtn = document.getElementById('btnToggleAmbientMotion');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-checked', String(active));
  }
}

/* ==========================================================================
   INTERNAL LIFECYCLE GUARDS (VISIBILITY PAUSE, EXAM DIM, IDLE HEADER GUARD)
   ========================================================================== */
function syncIdleWorkspaceBrandPill() {
  const identityEl = document.getElementById('workspaceIdentity');
  const titleEl = document.getElementById('workspaceTitle');
  const subEl = document.getElementById('workspaceSubtitle');
  if (!identityEl || !titleEl || !subEl) return;

  const titleText = (titleEl.textContent || '').trim();
  const subText = (subEl.textContent || '').trim();
  const isIdle =
    (titleText === 'Belajar Kapan' && subText === 'Belum ada dokumen dipilih') ||
    (titleText === 'Persiapan Ujian' && subText === 'Buat Paket Kisi-Kisi Ujian untuk memulai');

  identityEl.classList.toggle('is-idle-brand', isIdle);
}

function initLifecycleGuards() {
  if (lifecycleObserversBound) return;
  lifecycleObserversBound = true;

  // Auto-pause moving coral aurora when browser tab is hidden
  const syncVisibility = () => {
    const hidden = Boolean(document.hidden);
    document.documentElement.setAttribute('data-tab-hidden', hidden ? 'true' : 'false');
    document.body.classList.toggle('tab-hidden', hidden);
  };
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();

  // Keep body.exam-mode-active synchronized with html[data-exam-active]
  const htmlObserver = new MutationObserver(() => {
    const isExam = document.documentElement.getAttribute('data-exam-active') === 'true';
    document.body.classList.toggle('exam-mode-active', isExam);
  });
  htmlObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-exam-active']
  });

  // Hide duplicate top-left "Belajar Kapan" capsule when desktop sidebar is expanded & idle
  const titleEl = document.getElementById('workspaceTitle');
  const subEl = document.getElementById('workspaceSubtitle');
  if (titleEl && subEl) {
    const brandObserver = new MutationObserver(syncIdleWorkspaceBrandPill);
    brandObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
    brandObserver.observe(subEl, { childList: true, characterData: true, subtree: true });
    syncIdleWorkspaceBrandPill();
  }
}

/* ==========================================================================
   SLIDING CONVEX GLASS LENS INDICATOR (APPLE SPRING CURVE)
   ========================================================================== */
export function positionSlidingIndicator(containerEl, activeEl, indicatorEl) {
  if (!containerEl || !activeEl || !indicatorEl) return;

  const measure = () => {
    const containerRect = containerEl.getBoundingClientRect();
    const targetRect = activeEl.getBoundingClientRect();
    if (!targetRect.width || !containerRect.width) {
      indicatorEl.style.opacity = '0';
      return;
    }

    const offsetLeft = targetRect.left - containerRect.left;
    indicatorEl.style.opacity = '1';
    indicatorEl.style.width = `${targetRect.width}px`;
    indicatorEl.style.transform = `translate3d(${offsetLeft}px, 0, 0)`;
  };

  window.requestAnimationFrame(measure);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => window.requestAnimationFrame(measure));
  }
}

/* ==========================================================================
   SPECULAR BORDER SPOTLIGHT (RAF-THROTTLED, DESKTOP FINE POINTER ONLY)
   ========================================================================== */
export function initSpotlightEffects() {
  initLifecycleGuards();

  const isCoarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (isCoarse || reducedMotion) return;

  let activeCard = null;
  let rafId = 0;
  let latestEvent = null;

  const applyFrame = () => {
    rafId = 0;
    if (!latestEvent) return;
    const event = latestEvent;
    latestEvent = null;

    const target = event.target?.closest ? event.target.closest(SPOTLIGHT_SELECTOR) : null;
    if (activeCard && activeCard !== target) {
      activeCard.classList.remove('is-spot-active');
      activeCard = null;
    }
    if (!target) return;

    if (!target.classList.contains('glass-spotlight')) {
      target.classList.add('glass-spotlight');
    }

    activeCard = target;
    const rect = target.getBoundingClientRect();
    target.style.setProperty('--spot-x', `${event.clientX - rect.left}px`);
    target.style.setProperty('--spot-y', `${event.clientY - rect.top}px`);
    target.classList.add('is-spot-active');
  };

  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      latestEvent = event;
      if (!rafId) {
        rafId = window.requestAnimationFrame(applyFrame);
      }
    },
    { passive: true }
  );

  document.addEventListener('pointerleave', () => {
    if (activeCard) {
      activeCard.classList.remove('is-spot-active');
      activeCard = null;
    }
  });
}

/* ==========================================================================
   CYCLING ACADEMIC TEXT SCRAMBLE (700MS, HEIGHT-LOCKED ANTI-JUMP)
   ========================================================================== */
export function scrambleHeroText(el, textOrList, repeatIntervalMs = 0) {
  if (heroScrambleIntervalId) {
    window.clearInterval(heroScrambleIntervalId);
    heroScrambleIntervalId = null;
  }
  if (heroScrambleRafId) {
    window.cancelAnimationFrame(heroScrambleRafId);
    heroScrambleRafId = 0;
  }

  const phrases = (Array.isArray(textOrList) ? textOrList : [textOrList])
    .map((t) => String(t || '').trim())
    .filter(Boolean);

  if (!el || !phrases.length) return;

  const isMotionDisabled = () =>
    (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) ||
    document.body.classList.contains('static-ambient') ||
    document.body.classList.contains('exam-mode-active');

  // Kunci min-height berdasarkan kalimat tertinggi agar layout tidak melompat
  let maxHeight = 0;
  phrases.forEach((phrase) => {
    el.textContent = phrase;
    maxHeight = Math.max(maxHeight, el.getBoundingClientRect().height);
  });
  if (maxHeight > 0) {
    el.style.minHeight = `${maxHeight}px`;
  }
  el.textContent = phrases[0];

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const durationMs = 700;
  let currentIndex = 0;

  const runScrambleTo = (targetText) => {
    if (!el.isConnected) {
      if (heroScrambleIntervalId) {
        window.clearInterval(heroScrambleIntervalId);
        heroScrambleIntervalId = null;
      }
      return;
    }

    if (document.hidden) return;

    if (isMotionDisabled()) {
      el.textContent = targetText;
      return;
    }

    if (heroScrambleRafId) {
      window.cancelAnimationFrame(heroScrambleRafId);
    }

    const fromLength = el.textContent.length || targetText.length;
    const startTime = performance.now();

    const step = (now) => {
      if (!el.isConnected) return;
      const progress = Math.min(1, (now - startTime) / durationMs);
      const currentLength = Math.round(fromLength + (targetText.length - fromLength) * progress);
      const revealed = Math.floor(progress * targetText.length);
      let output = '';

      for (let i = 0; i < currentLength; i += 1) {
        if (i < revealed) {
          output += targetText[i];
        } else if (targetText[i] === ' ') {
          output += ' ';
        } else {
          output += chars[Math.floor(Math.random() * chars.length)];
        }
      }

      el.textContent = output;
      if (progress < 1) {
        heroScrambleRafId = window.requestAnimationFrame(step);
      } else {
        heroScrambleRafId = 0;
        el.textContent = targetText;
      }
    };

    heroScrambleRafId = window.requestAnimationFrame(step);
  };

  // Scramble awal saat halaman dibuka
  runScrambleTo(phrases[0]);

  if (repeatIntervalMs > 0) {
    heroScrambleIntervalId = window.setInterval(() => {
      if (!el.isConnected) {
        window.clearInterval(heroScrambleIntervalId);
        heroScrambleIntervalId = null;
        return;
      }
      if (document.hidden || isMotionDisabled()) return;

      currentIndex = (currentIndex + 1) % phrases.length;
      runScrambleTo(phrases[currentIndex]);
    }, repeatIntervalMs);
  }
}

/* ==========================================================================
   MODALS & ACCESSIBLE CONFIRMATION DIALOG
   ========================================================================== */
export function openModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  lastFocusedElement = document.activeElement;
  modal.hidden = false;
  const firstInput = modal.querySelector('input:not([type="hidden"]), select, textarea, button');
  if (firstInput) {
    window.setTimeout(() => firstInput.focus(), 40);
  }
}

export function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.hidden = true;
  if (modalId === 'confirmModal' && confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(false);
  }
  if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
    lastFocusedElement.focus();
    lastFocusedElement = null;
  }
}

export function initModalHandlers() {
  initLifecycleGuards();

  document.addEventListener('click', (event) => {
    const closeTrigger = event.target.closest('[data-close-modal]');
    if (closeTrigger) {
      closeModal(closeTrigger.getAttribute('data-close-modal'));
      return;
    }

    if (event.target.classList.contains('modal-overlay') && event.target.id) {
      closeModal(event.target.id);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openModals = Array.from(document.querySelectorAll('.modal-overlay:not([hidden])'));
    if (openModals.length > 0) {
      closeModal(openModals[openModals.length - 1].id);
    }
  });

  document.getElementById('btnConfirmCancel')?.addEventListener('click', () => {
    if (confirmResolver) {
      const resolve = confirmResolver;
      confirmResolver = null;
      closeModal('confirmModal');
      resolve(false);
    }
  });

  document.getElementById('btnConfirmOk')?.addEventListener('click', () => {
    if (confirmResolver) {
      const resolve = confirmResolver;
      confirmResolver = null;
      const modal = document.getElementById('confirmModal');
      if (modal) modal.hidden = true;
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
  const titleEl = document.getElementById('confirmTitle');
  const msgEl = document.getElementById('confirmMessage');
  const okBtn = document.getElementById('btnConfirmOk');
  const cancelBtn = document.getElementById('btnConfirmCancel');

  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (cancelBtn) cancelBtn.textContent = cancelLabel;
  if (okBtn) {
    okBtn.textContent = confirmLabel;
    okBtn.classList.toggle('btn-danger', Boolean(danger));
    okBtn.classList.toggle('btn-primary', !danger);
  }

  openModal('confirmModal');
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

/* ==========================================================================
   TOAST NOTIFICATIONS
   ========================================================================== */
export function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container || !message) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type === 'success' ? 'is-success' : type === 'error' ? 'is-error' : ''}`;
  toast.textContent = String(message);
  container.appendChild(toast);

  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-6px)';
    toast.style.transition = 'opacity 220ms ease, transform 220ms ease';
    window.setTimeout(() => toast.remove(), 240);
  }, 3400);
}

/* ==========================================================================
   REUSABLE EMPTY / ERROR / PROGRESSIVE LOADING TEMPLATES
   ========================================================================== */
export function renderStateCard({
  icon = 'info',
  title = '',
  desc = '',
  actionsHtml = '',
  isError = false,
  compact = false
}) {
  return `
    <div class="state-card ${isError ? 'is-error' : ''} ${compact ? 'state-card-compact' : ''}">
      <span class="state-icon-wrap" aria-hidden="true">
        <span class="material-symbols-rounded">${escapeHtml(icon)}</span>
      </span>
      ${title ? `<h3 class="state-title">${escapeHtml(title)}</h3>` : ''}
      ${desc ? `<p class="state-desc">${escapeHtml(desc)}</p>` : ''}
      ${actionsHtml ? `<div class="state-actions">${actionsHtml}</div>` : ''}
    </div>
  `;
}

export function renderProgressiveLoading({
  title = 'Memproses dengan AI',
  desc = 'Mohon tunggu sebentar...',
  steps = [],
  activeIndex = 0
}) {
  const stepsHtml = steps.length
    ? `
      <div class="progress-steps">
        ${steps
          .map((label, idx) => {
            const cls = idx < activeIndex ? 'is-done' : idx === activeIndex ? 'is-active' : '';
            return `<span class="progress-step ${cls}">${idx + 1}. ${escapeHtml(label)}</span>`;
          })
          .join('')}
      </div>
    `
    : '';

  return `
    <div class="state-card">
      <div class="loading-spinner" role="status" aria-label="Memuat"></div>
      <h3 class="state-title">${escapeHtml(title)}</h3>
      <p class="state-desc">${escapeHtml(desc)}</p>
      ${stepsHtml}
    </div>
  `;
}

export function formatRelativeTime(timestamp) {
  if (!timestamp) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'Baru saja';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} mnt lalu`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} jam lalu`;
  return new Date(timestamp).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
}
