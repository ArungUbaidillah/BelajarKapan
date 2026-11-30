/* ==========================================================================
   BELAJAR KAPAN: LIQUID GLASS UI UTILITIES & MICRO-INTERACTION ENGINE
   Modals, Accessible Confirm Dialog, Toasts, Progressive Loaders,
   Sliding Spring Indicators, Specular Spotlight, Theme & Ambient Motion
   ========================================================================== */

import { escapeHtml } from './renderer.js';

let confirmResolver = null;
let lastFocusedElement = null;

/* ==========================================================================
   THEME & AMBIENT MOTION (EYE COMFORT & 60FPS CONTROL)
   ========================================================================== */
export function applyTheme(theme) {
  const safeTheme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', safeTheme);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', safeTheme === 'dark' ? '#07121A' : '#D9E6EE');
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
   SLIDING SPRING GLASS PILL INDICATOR (DESKTOP DOCK, MOBILE DOCK, SEGMENTED)
   ========================================================================== */
export function positionSlidingIndicator(containerEl, activeEl, indicatorEl) {
  if (!containerEl || !activeEl || !indicatorEl) return;

  window.requestAnimationFrame(() => {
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
  });
}

/* ==========================================================================
   SPECULAR BORDER SPOTLIGHT (DESKTOP POINTER ONLY, GPU-SAFE)
   ========================================================================== */
export function initSpotlightEffects() {
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;

  let activeCard = null;

  document.addEventListener('pointermove', (event) => {
    const target = event.target.closest('.glass-spotlight');
    if (activeCard && activeCard !== target) {
      activeCard.classList.remove('is-spot-active');
      activeCard = null;
    }
    if (!target) return;
    activeCard = target;
    const rect = target.getBoundingClientRect();
    target.style.setProperty('--spot-x', `${event.clientX - rect.left}px`);
    target.style.setProperty('--spot-y', `${event.clientY - rect.top}px`);
    target.classList.add('is-spot-active');
  }, { passive: true });

  document.addEventListener('pointerleave', () => {
    if (activeCard) {
      activeCard.classList.remove('is-spot-active');
      activeCard = null;
    }
  });
}

/* ==========================================================================
   HERO TEXT SCRAMBLE MICRO-INTERACTION (RESPECTS REDUCED MOTION)
   ========================================================================== */
export function scrambleHeroText(el, finalText) {
  if (!el || !finalText) return;
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || document.body.classList.contains('static-ambient')) {
    el.textContent = finalText;
    return;
  }

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let frame = 0;
  const totalFrames = 16;

  function step() {
    frame += 1;
    const progress = frame / totalFrames;
    const revealed = Math.floor(progress * finalText.length);
    let output = '';
    for (let i = 0; i < finalText.length; i += 1) {
      const ch = finalText[i];
      if (ch === ' ' || i < revealed) {
        output += ch;
      } else {
        output += chars[Math.floor(Math.random() * chars.length)];
      }
    }
    el.textContent = output;
    if (frame < totalFrames) {
      window.requestAnimationFrame(step);
    } else {
      el.textContent = finalText;
    }
  }

  window.requestAnimationFrame(step);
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
