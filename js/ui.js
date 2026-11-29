/* ==========================================================================
   BELAJAR KAPAN UI UTILITIES (60FPS MOTION & OPTICAL POLISH)
   Theme, Ambient Motion Toggle, Exam Dimming, Tab Visibility Auto-Pause,
   Academic Text Scramble (700ms rAF), Single-Listener Specular Spotlight,
   Modals, Toasts, Sliding Glass Lens Indicators & Highlight-to-Ask Popover
   ========================================================================== */

import { escapeHtml } from './renderer.js';

const modalStack = [];
const modalTriggers = new Map();
let confirmResolver = null;
let indicatorObserver = null;

const SCRAMBLE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz∑πΔλ∞αβθ';
const scrambleStateMap = new WeakMap();

let spotlightInitialized = false;
let tabPauseInitialized = false;

/* ==========================================================================
   1. THEME, AMBIENT MOTION & EXAM MODE ATMOSPHERE DIMMING
   ========================================================================== */

export function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', normalized);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', normalized === 'dark' ? '#070E14' : '#D9E6EE');
  }

  const iconName = normalized === 'dark' ? 'light_mode' : 'dark_mode';
  const sidebarIcon = document.getElementById('themeIconSidebar');
  const toggleBtn = document.getElementById('btnToggleTheme');

  if (sidebarIcon) sidebarIcon.textContent = iconName;
  if (toggleBtn) {
    toggleBtn.setAttribute(
      'aria-label',
      normalized === 'dark' ? 'Beralih ke Mode Terang (Siang)' : 'Beralih ke Mode Gelap (Malam)'
    );
  }
}

export function applyAmbientMotion(isEnabled) {
  const enabled = isEnabled !== false;
  document.documentElement.setAttribute('data-ambient-motion', enabled ? 'active' : 'paused');
  document.body.classList.toggle('static-ambient', !enabled);

  const switchBtn = document.getElementById('btnToggleAmbientMotion');
  const descEl = document.getElementById('ambientMotionDesc');
  if (switchBtn) {
    switchBtn.setAttribute('aria-checked', String(enabled));
  }
  if (descEl) {
    descEl.textContent = enabled
      ? 'Aktif: gradasi aurora mengalir halus. Otomatis berhenti saat Simulasi Ujian.'
      : 'Diam: latar belakang tetap tenang tanpa pergerakan untuk fokus maksimal.';
  }
}

export function setExamMotionPaused(isExamActive) {
  const active = Boolean(isExamActive);
  document.documentElement.setAttribute('data-exam-active', active ? 'true' : 'false');
  document.body.classList.toggle('exam-mode-active', active);
}

/* ==========================================================================
   2. AUTO-PAUSE AMBIENT AURORA WHEN BROWSER TAB IS HIDDEN (BATTERY SAVER)
   ========================================================================== */

export function initTabVisibilityPause() {
  if (tabPauseInitialized) return;
  tabPauseInitialized = true;

  const syncVisibility = () => {
    document.body.classList.toggle('tab-hidden', Boolean(document.hidden));
  };

  syncVisibility();
  document.addEventListener('visibilitychange', syncVisibility);
}

/* ==========================================================================
   3. ACADEMIC TEXT SCRAMBLE (700ms rAF, ANTI-LAYOUT SHIFT, COOLDOWN SAFE)
   ========================================================================== */

export function runTextScramble(element, { durationMs = 700, cooldownMs = 1800, force = false } = {}) {
  if (!element) return;

  const targetText = element.dataset.scrambleText || element.getAttribute('aria-label') || element.textContent.trim();
  if (!targetText) return;

  element.dataset.scrambleText = targetText;
  element.setAttribute('aria-label', targetText);

  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) {
    element.textContent = targetText;
    return;
  }

  const now = performance.now();
  const prevState = scrambleStateMap.get(element);
  if (prevState) {
    if (!force && prevState.running) return;
    if (!force && now - prevState.lastFinished < cooldownMs) return;
    if (prevState.rafId) window.cancelAnimationFrame(prevState.rafId);
  }

  const chars = Array.from(targetText);
  const totalChars = chars.length;
  const startTime = performance.now();

  const stateObj = {
    running: true,
    rafId: 0,
    lastFinished: 0
  };
  scrambleStateMap.set(element, stateObj);

  function frame(currentTime) {
    const elapsed = currentTime - startTime;
    const progress = Math.min(1, elapsed / durationMs);
    const resolvedCount = Math.floor(progress * totalChars);

    if (progress >= 1) {
      element.textContent = targetText;
      stateObj.running = false;
      stateObj.lastFinished = performance.now();
      return;
    }

    let html = '';
    for (let i = 0; i < totalChars; i += 1) {
      const ch = chars[i];
      if (ch === ' ') {
        html += ' ';
      } else if (i < resolvedCount) {
        html += escapeHtml(ch);
      } else {
        const randIdx = Math.floor(Math.random() * SCRAMBLE_CHARSET.length);
        html += `<span class="scramble-glyph" aria-hidden="true">${escapeHtml(SCRAMBLE_CHARSET[randIdx])}</span>`;
      }
    }

    element.innerHTML = html;
    stateObj.rafId = window.requestAnimationFrame(frame);
  }

  stateObj.rafId = window.requestAnimationFrame(frame);
}

/* ==========================================================================
   4. SPECULAR BORDER SPOTLIGHT (SINGLE rAF POINTER LISTENER, DESKTOP ONLY)
   ========================================================================== */

export function initGlassSpotlight() {
  if (spotlightInitialized) return;

  const supportsHover = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!supportsHover || prefersReduced) return;

  spotlightInitialized = true;

  let activeTarget = null;
  let pendingX = 0;
  let pendingY = 0;
  let pendingTarget = null;
  let rafScheduled = false;

  function flushSpotlight() {
    rafScheduled = false;

    if (activeTarget && activeTarget !== pendingTarget) {
      activeTarget.style.setProperty('--spot-opacity', '0');
    }

    activeTarget = pendingTarget;

    if (activeTarget && document.contains(activeTarget)) {
      const rect = activeTarget.getBoundingClientRect();
      const relX = pendingX - rect.left;
      const relY = pendingY - rect.top;
      activeTarget.style.setProperty('--spot-x', `${relX.toFixed(1)}px`);
      activeTarget.style.setProperty('--spot-y', `${relY.toFixed(1)}px`);
      activeTarget.style.setProperty('--spot-opacity', '1');
    }
  }

  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      pendingX = event.clientX;
      pendingY = event.clientY;
      pendingTarget = event.target instanceof Element ? event.target.closest('.glass-spotlight') : null;

      if (!rafScheduled) {
        rafScheduled = true;
        window.requestAnimationFrame(flushSpotlight);
      }
    },
    { passive: true }
  );

  document.documentElement.addEventListener('pointerleave', () => {
    if (activeTarget) {
      activeTarget.style.setProperty('--spot-opacity', '0');
      activeTarget = null;
      pendingTarget = null;
    }
  });
}

// Backward-compatible alias agar impor lama tetap berfungsi tanpa regresi
export function initLiquidGlassGlint() {
  initGlassSpotlight();
}

/* ==========================================================================
   5. TOAST NOTIFICATIONS
   ========================================================================== */

export function showToast(message, variant = 'default', durationMs = 3400) {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${variant === 'error' ? 'is-error' : variant === 'success' ? 'is-success' : ''}`;

  const iconName = variant === 'error' ? 'error' : variant === 'success' ? 'check_circle' : 'info';
  toast.innerHTML = `
    <span class="material-symbols-rounded" aria-hidden="true">${iconName}</span>
    <span>${escapeHtml(message)}</span>
  `;

  container.appendChild(toast);

  window.setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
    window.setTimeout(() => toast.remove(), 200);
  }, durationMs);
}

/* ==========================================================================
   6. ACCESSIBLE MODALS & CONFIRMATION DIALOG (ESCAPE CLOSE + FOCUS RETURN)
   ========================================================================== */

export function openModal(modalId) {
  const overlay = document.getElementById(modalId);
  if (!overlay) return;

  if (!modalTriggers.has(modalId) && document.activeElement instanceof HTMLElement) {
    modalTriggers.set(modalId, document.activeElement);
  }

  overlay.hidden = false;
  if (!modalStack.includes(modalId)) {
    modalStack.push(modalId);
  }

  window.requestAnimationFrame(() => {
    const focusable = overlay.querySelector(
      'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])'
    );
    if (focusable instanceof HTMLElement) {
      focusable.focus();
    }
  });
}

export function closeModal(modalId) {
  const overlay = document.getElementById(modalId);
  if (!overlay || overlay.hidden) return;

  overlay.hidden = true;
  const idx = modalStack.lastIndexOf(modalId);
  if (idx !== -1) modalStack.splice(idx, 1);

  if (modalId === 'confirmModal' && confirmResolver) {
    const resolver = confirmResolver;
    confirmResolver = null;
    resolver(false);
  }

  const prevTrigger = modalTriggers.get(modalId);
  modalTriggers.delete(modalId);
  if (prevTrigger && document.contains(prevTrigger)) {
    prevTrigger.focus();
  }
}

export function closeTopModal() {
  if (modalStack.length === 0) return false;
  const topId = modalStack[modalStack.length - 1];
  closeModal(topId);
  return true;
}

export function isAnyModalOpen() {
  return modalStack.length > 0;
}

export function initModalDismissListeners() {
  document.addEventListener('click', (event) => {
    const closeBtn = event.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.getAttribute('data-close-modal'));
      return;
    }

    if (event.target.classList.contains('modal-overlay') && event.target.id) {
      closeModal(event.target.id);
    }
  });

  const btnCancel = document.getElementById('btnConfirmCancel');
  const btnOk = document.getElementById('btnConfirmOk');

  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
      if (confirmResolver) {
        const res = confirmResolver;
        confirmResolver = null;
        res(false);
      }
      closeModal('confirmModal');
    });
  }

  if (btnOk) {
    btnOk.addEventListener('click', () => {
      if (confirmResolver) {
        const res = confirmResolver;
        confirmResolver = null;
        res(true);
      }
      closeModal('confirmModal');
    });
  }
}

export function confirmAction({ title = 'Konfirmasi Tindakan', message, confirmLabel = 'Lanjutkan', danger = true }) {
  const titleEl = document.getElementById('confirmTitle');
  const msgEl = document.getElementById('confirmMessage');
  const okBtn = document.getElementById('btnConfirmOk');

  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;
  if (okBtn) {
    okBtn.textContent = confirmLabel;
    okBtn.className = `btn btn-pill ${danger ? 'btn-danger' : 'btn-primary'}`;
  }

  return new Promise((resolve) => {
    confirmResolver = resolve;
    openModal('confirmModal');
  });
}

/* ==========================================================================
   7. SLIDING GLASS LENS INDICATORS (OFFSETLEFT / OFFSETWIDTH + RESIZEOBSERVER)
   ========================================================================== */

export function updateSlidingIndicator(containerEl, activeBtnEl, indicatorEl) {
  if (!containerEl || !activeBtnEl || !indicatorEl) return;
  if (containerEl.offsetParent === null) return;

  const width = activeBtnEl.offsetWidth;
  const left = activeBtnEl.offsetLeft;
  if (width === 0) return;

  indicatorEl.style.width = `${width}px`;
  indicatorEl.style.transform = `translateX(${left}px)`;
}

export function observeSlidingIndicators(syncCallback) {
  if (typeof syncCallback !== 'function') return;

  if (indicatorObserver) {
    indicatorObserver.disconnect();
  }

  if (typeof ResizeObserver === 'function') {
    indicatorObserver = new ResizeObserver(() => {
      window.requestAnimationFrame(syncCallback);
    });

    const targets = [
      document.getElementById('desktopNavDock'),
      document.getElementById('mobileNavDock'),
      document.getElementById('quizSubmodeToggle'),
      document.getElementById('chatModeToggle')
    ].filter(Boolean);

    targets.forEach((el) => indicatorObserver.observe(el));
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      window.requestAnimationFrame(syncCallback);
    });
  }
}

/* ==========================================================================
   8. SPATIAL DRAWER & SLIDE-UP SHEET CONTROLLERS (BREAKPOINT 900px)
   ========================================================================== */

export function openSidebarDrawer() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebarBackdrop');
  if (!sidebar || !backdrop) return;
  backdrop.hidden = false;
  window.requestAnimationFrame(() => {
    sidebar.classList.add('is-open');
    backdrop.classList.add('is-open');
  });
}

export function closeSidebarDrawer() {
  const sidebar = document.getElementById('sidebar');
  const backdrop = document.getElementById('sidebarBackdrop');
  if (!sidebar || !backdrop) return;
  sidebar.classList.remove('is-open');
  backdrop.classList.remove('is-open');
  window.setTimeout(() => {
    if (!sidebar.classList.contains('is-open')) {
      backdrop.hidden = true;
    }
  }, 300);
}

export function openChatSheet() {
  const chatPanel = document.getElementById('chatPanel');
  const backdrop = document.getElementById('chatBackdrop');
  if (!chatPanel || !backdrop) return;

  if (window.innerWidth >= 900) {
    const shell = document.getElementById('appShell');
    const toggleBtn = document.getElementById('btnToggleChatDesktop');
    if (shell) shell.classList.remove('chat-collapsed');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'true');
      toggleBtn.classList.add('is-active');
    }
    return;
  }

  backdrop.hidden = false;
  window.requestAnimationFrame(() => {
    chatPanel.classList.add('is-open');
    backdrop.classList.add('is-open');
  });
}

export function closeChatSheet() {
  const chatPanel = document.getElementById('chatPanel');
  const backdrop = document.getElementById('chatBackdrop');
  if (!chatPanel || !backdrop) return;

  if (window.innerWidth >= 900) {
    const shell = document.getElementById('appShell');
    const toggleBtn = document.getElementById('btnToggleChatDesktop');
    if (shell) shell.classList.add('chat-collapsed');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.classList.remove('is-active');
    }
    return;
  }

  chatPanel.classList.remove('is-open');
  backdrop.classList.remove('is-open');
  window.setTimeout(() => {
    if (!chatPanel.classList.contains('is-open')) {
      backdrop.hidden = true;
    }
  }, 320);
}

/* ==========================================================================
   9. REUSABLE EMPTY / LOADING / ERROR STATE BUILDERS (R-27)
   ========================================================================== */

export function renderStateCard({ icon, title, desc, variant = 'empty', actionsHtml = '', compact = false }) {
  const isError = variant === 'error';
  return `
    <div class="state-card ${compact ? 'state-card-compact' : ''}" role="${isError ? 'alert' : 'status'}">
      <div class="state-icon-wrap ${isError ? 'is-error' : ''}">
        <span class="material-symbols-rounded" aria-hidden="true">${escapeHtml(icon)}</span>
      </div>
      <h3 class="state-title">${escapeHtml(title)}</h3>
      <p class="state-desc">${escapeHtml(desc)}</p>
      ${actionsHtml ? `<div class="state-actions">${actionsHtml}</div>` : ''}
    </div>
  `;
}

export function renderProgressiveLoading({ title, desc = '', steps = [], activeIndex = 0 }) {
  const stepsHtml = steps
    .map((label, idx) => {
      const cls = idx < activeIndex ? 'is-done' : idx === activeIndex ? 'is-active' : '';
      const icon = idx < activeIndex ? 'check_circle' : idx === activeIndex ? 'sync' : 'radio_button_unchecked';
      return `
        <div class="loading-step ${cls}">
          <span class="material-symbols-rounded" aria-hidden="true">${icon}</span>
          <span>${escapeHtml(label)}</span>
        </div>
      `;
    })
    .join('');

  return `
    <div class="state-card" role="status" aria-live="polite">
      <div class="loading-spinner" aria-hidden="true"></div>
      <h3 class="state-title">${escapeHtml(title)}</h3>
      ${desc ? `<p class="state-desc">${escapeHtml(desc)}</p>` : ''}
      ${stepsHtml ? `<div class="loading-steps">${stepsHtml}</div>` : ''}
    </div>
  `;
}

/* ==========================================================================
   10. LIQUID GLASS HIGHLIGHT-TO-ASK POPOVER (DESKTOP + MOBILE)
   ========================================================================== */

export function initHighlightToAsk({ rootEl, onAsk, onExplain }) {
  const popover = document.getElementById('highlightPopover');
  const btnAsk = document.getElementById('btnHighlightAsk');
  const btnExplain = document.getElementById('btnHighlightExplain');
  const mainScrollEl = document.getElementById('mainContent');

  if (!rootEl || !popover || !btnAsk || !btnExplain) {
    return { hide: () => {} };
  }

  let selectedSnippet = '';
  let selectionTimer = null;

  function hidePopover() {
    popover.hidden = true;
    selectedSnippet = '';
  }

  function positionPopover() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      hidePopover();
      return;
    }

    const text = selection.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 3) {
      hidePopover();
      return;
    }

    const range = selection.getRangeAt(0);
    const anchorEl = range.commonAncestorContainer.nodeType === Node.TEXT_NODE
      ? range.commonAncestorContainer.parentElement
      : range.commonAncestorContainer;

    if (!anchorEl || !rootEl.contains(anchorEl)) {
      hidePopover();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hidePopover();
      return;
    }

    selectedSnippet = text.slice(0, 600);
    popover.hidden = false;

    const popRect = popover.getBoundingClientRect();
    const margin = 12;

    let left = rect.left + rect.width / 2 - popRect.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - popRect.width - margin));

    let top = rect.top - popRect.height - 10;
    if (top < 76) {
      top = rect.bottom + 10;
    }
    const maxTop = window.innerHeight - popRect.height - 86;
    top = Math.max(margin, Math.min(top, maxTop));

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function scheduleUpdate() {
    window.clearTimeout(selectionTimer);
    selectionTimer = window.setTimeout(positionPopover, 120);
  }

  rootEl.addEventListener('mouseup', scheduleUpdate);
  rootEl.addEventListener('keyup', scheduleUpdate);
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (!popover.hidden) hidePopover();
      return;
    }
    scheduleUpdate();
  });

  const handleScrollHide = () => {
    if (!popover.hidden) hidePopover();
  };
  window.addEventListener('scroll', handleScrollHide, { passive: true });
  mainScrollEl?.addEventListener('scroll', handleScrollHide, { passive: true });

  document.addEventListener('mousedown', (event) => {
    if (!popover.hidden && !popover.contains(event.target) && !rootEl.contains(event.target)) {
      hidePopover();
    }
  });

  btnAsk.addEventListener('click', () => {
    const snippet = selectedSnippet;
    hidePopover();
    window.getSelection()?.removeAllRanges();
    if (snippet) onAsk(snippet);
  });

  btnExplain.addEventListener('click', () => {
    const snippet = selectedSnippet;
    hidePopover();
    window.getSelection()?.removeAllRanges();
    if (snippet) onExplain(snippet);
  });

  return { hide: hidePopover };
}