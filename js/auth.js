/* ==========================================================================
   BELAJAR KAPAN: FIREBASE AUTHENTICATION (USERNAME + PASSWORD WITHOUT EMAIL)
   Transparent Virtual Email: `${cleanUsername}@belajarkapan.local`
   Strict Username Regex: ^[a-z0-9._]{3,24}$ | Password >= 6 chars
   ========================================================================== */

import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  doc,
  setDoc
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

import {
  auth,
  db,
  isFirebaseConfigured,
  firebaseInitError,
  getFirebaseServices
} from './firebase-config.js';
import { positionSlidingIndicator } from './ui.js';

export const VIRTUAL_EMAIL_DOMAIN = 'belajarkapan.local';
const USERNAME_REGEX = /^[a-z0-9._]{3,24}$/;

let activeFirebaseUser = null;

export function normalizeUsername(rawUsername) {
  return String(rawUsername || '').trim().toLowerCase();
}

export function validateUsername(rawUsername) {
  const username = normalizeUsername(rawUsername);
  if (!username) {
    return { ok: false, username, error: 'Username wajib diisi.' };
  }
  if (username.length < 3 || username.length > 24) {
    return { ok: false, username, error: 'Username harus terdiri dari 3 sampai 24 karakter.' };
  }
  if (!USERNAME_REGEX.test(username)) {
    return {
      ok: false,
      username,
      error: 'Username hanya boleh berisi huruf kecil, angka, titik (.), dan garis bawah (_) tanpa spasi.'
    };
  }
  if (username.startsWith('.') || username.endsWith('.') || username.includes('..')) {
    return {
      ok: false,
      username,
      error: 'Username tidak boleh diawali, diakhiri, atau mengandung dua titik berurutan.'
    };
  }
  return { ok: true, username, error: '' };
}

export function usernameToVirtualEmail(rawUsername) {
  const clean = normalizeUsername(rawUsername);
  return `${clean}@${VIRTUAL_EMAIL_DOMAIN}`;
}

export function virtualEmailToUsername(emailOrUser) {
  if (!emailOrUser) return '';
  if (typeof emailOrUser === 'object') {
    if (emailOrUser.displayName && String(emailOrUser.displayName).trim()) {
      return normalizeUsername(emailOrUser.displayName);
    }
    return virtualEmailToUsername(emailOrUser.email || '');
  }
  const raw = String(emailOrUser).trim().toLowerCase();
  const suffix = `@${VIRTUAL_EMAIL_DOMAIN}`;
  if (raw.endsWith(suffix)) {
    return raw.slice(0, -suffix.length);
  }
  const atIdx = raw.indexOf('@');
  return atIdx > 0 ? raw.slice(0, atIdx) : raw;
}

export function mapFirebaseAuthError(err) {
  const code = String(err?.code || '').trim();
  switch (code) {
    case 'auth/email-already-in-use':
      return 'Username ini sudah dipakai. Silakan pilih username lain.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials':
      return 'Username atau kata sandi salah. Periksa kembali lalu coba lagi.';
    case 'auth/weak-password':
      return 'Kata sandi minimal 6 karakter.';
    case 'auth/too-many-requests':
      return 'Terlalu banyak percobaan gagal. Tunggu beberapa saat lalu coba lagi.';
    case 'auth/network-request-failed':
      return 'Koneksi internet bermasalah. Periksa jaringan Anda.';
    case 'auth/invalid-email':
      return 'Format username tidak valid. Gunakan 3 sampai 24 karakter huruf kecil, angka, titik, atau underscore.';
    case 'auth/operation-not-allowed':
      return 'Metode masuk belum diaktifkan di Firebase Console. Aktifkan Email/Password pada menu Authentication.';
    case 'auth/user-disabled':
      return 'Akun ini sedang dinonaktifkan. Hubungi admin kelas.';
    default:
      return err?.message && !String(err.message).includes('Firebase:')
        ? String(err.message)
        : 'Terjadi kendala saat memproses akun. Periksa koneksi internet lalu coba lagi.';
  }
}

export function getCurrentUser() {
  return activeFirebaseUser || auth?.currentUser || null;
}

export function getCurrentUsername() {
  const u = getCurrentUser();
  return u ? virtualEmailToUsername(u) : '';
}

async function upsertUserProfile(user, username, isNewUser = false) {
  if (!db || !user?.uid) return;
  const now = Date.now();
  const profileRef = doc(db, 'users', user.uid);
  const payload = {
    username,
    updatedAt: now
  };
  if (isNewUser) {
    payload.createdAt = now;
    payload.preferences = {};
  }
  try {
    await setDoc(profileRef, payload, { merge: true });
  } catch {
    // Jika offline saat login awal, Firestore persistent cache akan menyinkronkan otomatis nanti
  }
}

export async function signUpWithUsername(rawUsername, password, confirmPassword) {
  const { auth: firebaseAuth } = getFirebaseServices();
  const validation = validateUsername(rawUsername);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const pwd = String(password || '');
  const confirmPwd = String(confirmPassword || '');

  if (pwd.length < 6) {
    throw new Error('Kata sandi minimal 6 karakter.');
  }
  if (pwd !== confirmPwd) {
    throw new Error('Konfirmasi kata sandi tidak sama. Periksa kembali.');
  }

  const virtualEmail = usernameToVirtualEmail(validation.username);
  try {
    const credential = await createUserWithEmailAndPassword(firebaseAuth, virtualEmail, pwd);
    const user = credential.user;
    try {
      await updateProfile(user, { displayName: validation.username });
    } catch {
      // Abaikan jika gagal update displayName, username tetap bisa dibaca dari virtual email
    }
    await upsertUserProfile(user, validation.username, true);
    activeFirebaseUser = user;
    return {
      user,
      uid: user.uid,
      username: validation.username
    };
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err));
  }
}

export async function signInWithUsername(rawUsername, password) {
  const { auth: firebaseAuth } = getFirebaseServices();
  const validation = validateUsername(rawUsername);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  const pwd = String(password || '');
  if (pwd.length < 6) {
    throw new Error('Kata sandi minimal 6 karakter.');
  }

  const virtualEmail = usernameToVirtualEmail(validation.username);
  try {
    const credential = await signInWithEmailAndPassword(firebaseAuth, virtualEmail, pwd);
    const user = credential.user;
    const resolvedUsername = virtualEmailToUsername(user) || validation.username;
    await upsertUserProfile(user, resolvedUsername, false);
    activeFirebaseUser = user;
    return {
      user,
      uid: user.uid,
      username: resolvedUsername
    };
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err));
  }
}

export async function signOutUser() {
  if (!auth) {
    activeFirebaseUser = null;
    return;
  }
  await signOut(auth);
  activeFirebaseUser = null;
}

export function subscribeAuthState(callback) {
  if (!isFirebaseConfigured() || !auth) {
    window.setTimeout(() => {
      callback({
        user: null,
        uid: null,
        username: '',
        configError: firebaseInitError || 'Konfigurasi Firebase belum dipasang di js/firebase-config.js.'
      });
    }, 0);
    return () => {};
  }

  return onAuthStateChanged(auth, (user) => {
    activeFirebaseUser = user || null;
    callback({
      user: activeFirebaseUser,
      uid: user ? user.uid : null,
      username: user ? virtualEmailToUsername(user) : '',
      configError: ''
    });
  });
}

/* ==========================================================================
   AUTH GLASS GATE UI CONTROLLER (CONNECTS index.html #authGate)
   ========================================================================== */
export function createAuthGateController({ onAuthResolved, onToggleTheme }) {
  const authGate = document.getElementById('authGate');
  const authBootCard = document.getElementById('authBootCard');
  const authCard = document.getElementById('authCard');
  const authModeToggle = document.getElementById('authModeToggle');
  const authModeIndicator = document.getElementById('authModeIndicator');
  const authForm = document.getElementById('authForm');
  const authFeedback = document.getElementById('authFeedback');
  const authUsernameInput = document.getElementById('authUsername');
  const authPasswordInput = document.getElementById('authPassword');
  const authConfirmGroup = document.getElementById('authConfirmGroup');
  const authConfirmPasswordInput = document.getElementById('authConfirmPassword');
  const btnAuthSubmit = document.getElementById('btnAuthSubmit');
  const authSubmitSpinner = document.getElementById('authSubmitSpinner');
  const authSubmitLabel = document.getElementById('authSubmitLabel');
  const btnToggleAuthPassword = document.getElementById('btnToggleAuthPassword');
  const btnToggleAuthConfirmPassword = document.getElementById('btnToggleAuthConfirmPassword');
  const btnToggleThemeAuth = document.getElementById('btnToggleThemeAuth');

  let authMode = 'login'; // 'login' | 'signup'
  let isBusy = false;

  function showFeedback(message, variant = 'error') {
    if (!authFeedback) return;
    if (!message) {
      authFeedback.hidden = true;
      authFeedback.textContent = '';
      authFeedback.className = 'auth-feedback';
      return;
    }
    authFeedback.hidden = false;
    authFeedback.textContent = message;
    authFeedback.className = `auth-feedback ${variant === 'info' ? 'is-info' : variant === 'success' ? 'is-success' : ''}`;
  }

  function setBusy(busy) {
    isBusy = busy;
    if (btnAuthSubmit) btnAuthSubmit.disabled = busy;
    if (authSubmitSpinner) authSubmitSpinner.hidden = !busy;
    if (authSubmitLabel) {
      if (busy) {
        authSubmitLabel.textContent = authMode === 'signup' ? 'Membuat akun...' : 'Memeriksa akun...';
      } else {
        authSubmitLabel.textContent = authMode === 'signup' ? 'Buat Akun Baru' : 'Masuk ke Ruang Belajar';
      }
    }
  }

  function syncAuthModeUI() {
    const isSignup = authMode === 'signup';
    if (authConfirmGroup) authConfirmGroup.hidden = !isSignup;
    if (authConfirmPasswordInput) authConfirmPasswordInput.required = isSignup;
    if (authPasswordInput) {
      authPasswordInput.setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
    }
    if (authSubmitLabel && !isBusy) {
      authSubmitLabel.textContent = isSignup ? 'Buat Akun Baru' : 'Masuk ke Ruang Belajar';
    }

    let activeBtn = null;
    authModeToggle?.querySelectorAll('[data-auth-mode]').forEach((btn) => {
      const isAct = btn.getAttribute('data-auth-mode') === authMode;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
      if (isAct) activeBtn = btn;
    });
    if (activeBtn && authModeIndicator) {
      positionSlidingIndicator(authModeToggle, activeBtn, authModeIndicator);
    }
  }

  function togglePasswordVisibility(inputEl, btnEl) {
    if (!inputEl || !btnEl) return;
    const nextType = inputEl.type === 'password' ? 'text' : 'password';
    inputEl.type = nextType;
    const icon = btnEl.querySelector('.material-symbols-rounded');
    if (icon) {
      icon.textContent = nextType === 'text' ? 'visibility_off' : 'visibility';
    }
  }

  function showGate(configError = '') {
    if (authGate) authGate.hidden = false;
    if (authBootCard) authBootCard.hidden = true;
    if (authCard) authCard.hidden = false;
    setBusy(false);
    syncAuthModeUI();

    if (configError) {
      showFeedback(configError, 'info');
      if (btnAuthSubmit) btnAuthSubmit.disabled = true;
    } else {
      showFeedback('');
      if (btnAuthSubmit) btnAuthSubmit.disabled = false;
    }

    window.setTimeout(() => {
      syncAuthModeUI();
      if (!configError) authUsernameInput?.focus();
    }, 40);
  }

  function hideGate() {
    if (authGate) authGate.hidden = true;
    if (authBootCard) authBootCard.hidden = true;
    if (authCard) authCard.hidden = true;
    if (authPasswordInput) authPasswordInput.value = '';
    if (authConfirmPasswordInput) authConfirmPasswordInput.value = '';
    showFeedback('');
    setBusy(false);
  }

  function bindEvents() {
    authModeToggle?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-auth-mode]');
      if (!btn || isBusy) return;
      const next = btn.getAttribute('data-auth-mode');
      if (next === authMode) return;
      authMode = next === 'signup' ? 'signup' : 'login';
      showFeedback('');
      syncAuthModeUI();
    });

    btnToggleAuthPassword?.addEventListener('click', () => {
      togglePasswordVisibility(authPasswordInput, btnToggleAuthPassword);
    });

    btnToggleAuthConfirmPassword?.addEventListener('click', () => {
      togglePasswordVisibility(authConfirmPasswordInput, btnToggleAuthConfirmPassword);
    });

    btnToggleThemeAuth?.addEventListener('click', () => {
      onToggleTheme?.();
    });

    authUsernameInput?.addEventListener('input', () => {
      const cleaned = authUsernameInput.value.toLowerCase().replace(/\s+/g, '');
      if (cleaned !== authUsernameInput.value) {
        authUsernameInput.value = cleaned;
      }
    });

    window.addEventListener('resize', () => {
      if (authGate && !authGate.hidden && authCard && !authCard.hidden) {
        syncAuthModeUI();
      }
    });

    authForm?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (isBusy) return;

      if (!isFirebaseConfigured()) {
        showFeedback(firebaseInitError || 'Konfigurasi Firebase belum diisi di js/firebase-config.js.', 'info');
        return;
      }

      showFeedback('');
      const username = authUsernameInput?.value || '';
      const password = authPasswordInput?.value || '';
      const confirmPassword = authConfirmPasswordInput?.value || '';

      setBusy(true);
      try {
        if (authMode === 'signup') {
          await signUpWithUsername(username, password, confirmPassword);
        } else {
          await signInWithUsername(username, password);
        }
        // Transisi ke ruang kerja ditangani otomatis oleh onAuthStateChanged
      } catch (err) {
        setBusy(false);
        showFeedback(err.message || 'Gagal masuk. Periksa kembali username dan kata sandi Anda.');
      }
    });
  }

  bindEvents();

  const unsubscribe = subscribeAuthState((authPayload) => {
    if (authPayload.user) {
      hideGate();
    } else {
      showGate(authPayload.configError || '');
    }
    onAuthResolved?.(authPayload);
  });

  return {
    showGate,
    hideGate,
    syncAuthModeUI,
    unsubscribe
  };
}