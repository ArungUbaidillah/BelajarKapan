/* ==========================================================================
   BELAJAR KAPAN: FIREBASE WEB SDK v11 CONFIGURATION & INITIALIZATION
   Spark Plan (100% Gratis) | Auth (Username+Password Virtual Email) + Firestore
   ========================================================================== */

import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

export const FIREBASE_SDK_VERSION = '11.6.0';

/**
 * GANTI seluruh nilai placeholder di bawah ini dengan firebaseConfig
 * dari Firebase Console > Project Settings > Your apps > Web app.
 */
export const firebaseConfig = {
  apiKey: 'GANTI_DENGAN_FIREBASE_API_KEY',
  authDomain: 'GANTI_DENGAN_PROJECT_ID.firebaseapp.com',
  projectId: 'GANTI_DENGAN_PROJECT_ID',
  storageBucket: 'GANTI_DENGAN_PROJECT_ID.firebasestorage.app',
  messagingSenderId: 'GANTI_DENGAN_MESSAGING_SENDER_ID',
  appId: 'GANTI_DENGAN_APP_ID'
};

export function isFirebaseConfigured() {
  const required = ['apiKey', 'authDomain', 'projectId', 'appId'];
  return required.every((field) => {
    const val = String(firebaseConfig[field] || '').trim();
    return val.length > 0 && !val.startsWith('GANTI_DENGAN_');
  });
}

let appInstance = null;
let authInstance = null;
let dbInstance = null;
let initErrorMessage = '';

if (isFirebaseConfigured()) {
  try {
    appInstance = getApps().length ? getApp() : initializeApp(firebaseConfig);
    authInstance = getAuth(appInstance);

    try {
      dbInstance = initializeFirestore(appInstance, {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager()
        })
      });
    } catch {
      // Fallback aman untuk mode Incognito atau browser yang membatasi IndexedDB multi-tab
      dbInstance = getFirestore(appInstance);
    }
  } catch (err) {
    initErrorMessage = err?.message || 'Gagal menginisialisasi Firebase SDK.';
  }
} else {
  initErrorMessage = 'Konfigurasi Firebase belum diisi di file js/firebase-config.js.';
}

export const app = appInstance;
export const auth = authInstance;
export const db = dbInstance;
export const firebaseInitError = initErrorMessage;

export function getFirebaseServices() {
  if (!isFirebaseConfigured() || !authInstance || !dbInstance) {
    throw new Error(
      initErrorMessage ||
        'Konfigurasi Firebase belum dipasang. Isi firebaseConfig di file js/firebase-config.js terlebih dahulu.'
    );
  }
  return {
    app: appInstance,
    auth: authInstance,
    db: dbInstance
  };
}