/* ==========================================================================
   BELAJAR KAPAN: HYBRID STORAGE LAYER (CLOUD FIRESTORE + LOCAL BLOB CACHE)
   - Cloud Firestore per-user: users/{uid}/{collection}/{docId}
   - Spark Plan 100% Gratis (NO raw PDF/image binary in Firestore)
   - Safety Byte Guard: trimToFirestoreSafeSize() protects 1 MiB limit
   - Local IndexedDB (belajar_kapan_local_blobs) tagged per uid for instant
     local preview of PDF & images on the uploading device
   - Real-time Sync Status Notifier (saved | syncing | offline)
   ========================================================================== */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  writeBatch
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

import { db, isFirebaseConfigured } from './firebase-config.js';

export const LOCAL_BLOB_DB_NAME = 'belajar_kapan_local_blobs';
export const LOCAL_BLOB_DB_VERSION = 1;
const BLOB_STORE_NAME = 'blobs';

const SETTINGS_KEY = 'belajar_kapan_settings_v2';
const LEGACY_SETTINGS_KEYS = ['belajar_kapan_settings_v1', 'belajarKapanSettings', 'aksara_study_settings_v1'];

const MAX_EXTRACTED_TEXT_BYTES = 450 * 1024; // 450 KB batas aman teks mentah
const MAX_CHAT_DOC_BYTES = 720 * 1024;       // 720 KB batas aman dokumen chat
const MAX_FIRESTORE_DOC_BYTES = 900 * 1024;  // Margin aman di bawah batas keras 1 MiB

const DEFAULT_SETTINGS = {
  apiKey: '', // Opsional: Groq API Key pribadi (kosong = pakai AI Kelas via Worker)
  model: 'llama-3.3-70b-versatile',
  visionModel: 'meta-llama/llama-4-scout-17b-16e-instruct',
  theme: 'dark',
  readingFont: 'serif',
  ambientMotion: true
};

// Pemetaan nama store internal ke nama koleksi Cloud Firestore
const FIRESTORE_COLLECTION_MAP = {
  subjects: 'subjects',
  documents: 'documents',
  quizzes: 'quizzes',
  mistakes: 'mistakes',
  flashcards: 'flashcards',
  chats: 'chats',
  examPacks: 'examPackages',
  examPackages: 'examPackages',
  examSources: 'examSources'
};

let activeUid = null;
let activeUsername = '';
let localBlobDb = null;
let pendingWriteCount = 0;
const syncListeners = new Set();
const textEncoder = new TextEncoder();

/* ==========================================================================
   SYNC STATUS & ACTIVE USER SESSION MANAGEMENT
   ========================================================================== */
export function onSyncStatusChange(listener) {
  if (typeof listener !== 'function') return () => {};
  syncListeners.add(listener);
  return () => syncListeners.delete(listener);
}

function emitSyncStatus(status) {
  syncListeners.forEach((fn) => {
    try {
      fn(status);
    } catch {
      // Abaikan error listener individual
    }
  });
}

function beginSyncWrite() {
  pendingWriteCount += 1;
  emitSyncStatus(navigator.onLine === false ? 'offline' : 'syncing');
}

function endSyncWrite(hadOfflineError = false) {
  pendingWriteCount = Math.max(0, pendingWriteCount - 1);
  if (hadOfflineError || navigator.onLine === false) {
    emitSyncStatus('offline');
    return;
  }
  emitSyncStatus(pendingWriteCount > 0 ? 'syncing' : 'saved');
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    emitSyncStatus(pendingWriteCount > 0 ? 'syncing' : 'saved');
  });
  window.addEventListener('offline', () => {
    emitSyncStatus('offline');
  });
}

export function setActiveUser(uid, username = '') {
  activeUid = uid ? String(uid).trim() : null;
  activeUsername = username ? String(username).trim() : '';
  pendingWriteCount = 0;
  emitSyncStatus(navigator.onLine === false ? 'offline' : 'saved');
}

export function getActiveUid() {
  return activeUid;
}

export function getActiveUsername() {
  return activeUsername;
}

function requireActiveUid() {
  if (!activeUid) {
    throw new Error('Sesi akun belum aktif. Silakan masuk terlebih dahulu.');
  }
  if (!isFirebaseConfigured() || !db) {
    throw new Error('Cloud Firestore belum dikonfigurasi di js/firebase-config.js.');
  }
  return activeUid;
}

export function generateId(prefix = 'id') {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

/* ==========================================================================
   LOCAL INDEXEDDB: BLOB STORAGE ONLY (PDF & IMAGE PREVIEW PER DEVICE & UID)
   ========================================================================== */
export function initDB() {
  if (localBlobDb) return Promise.resolve(localBlobDb);

  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }

    const request = indexedDB.open(LOCAL_BLOB_DB_NAME, LOCAL_BLOB_DB_VERSION);

    request.onupgradeneeded = (event) => {
      const idb = event.target.result;
      if (!idb.objectStoreNames.contains(BLOB_STORE_NAME)) {
        const store = idb.createObjectStore(BLOB_STORE_NAME, { keyPath: 'storageKey' });
        store.createIndex('uid', 'uid', { unique: false });
      }
    };

    request.onsuccess = (event) => {
      localBlobDb = event.target.result;
      localBlobDb.onversionchange = () => {
        localBlobDb.close();
        localBlobDb = null;
      };
      resolve(localBlobDb);
    };

    request.onerror = () => {
      // Tetap lanjut meski browser memblokir IndexedDB (misal strict incognito)
      resolve(null);
    };
  });
}

function makeBlobStorageKey(itemKey, uidOverride = null) {
  const uid = uidOverride || activeUid || 'anon';
  return `${uid}::${itemKey}`;
}

export async function saveLocalBlob(itemKey, blob, meta = {}) {
  if (!itemKey || !(blob instanceof Blob)) return false;
  const idb = await initDB();
  if (!idb) return false;

  const uid = activeUid || 'anon';
  const record = {
    storageKey: makeBlobStorageKey(itemKey, uid),
    uid,
    itemKey,
    blob,
    mimeType: blob.type || meta.mimeType || 'application/octet-stream',
    fileName: meta.fileName || '',
    updatedAt: Date.now()
  };

  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(BLOB_STORE_NAME, 'readwrite');
      tx.objectStore(BLOB_STORE_NAME).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function getLocalBlob(itemKey) {
  if (!itemKey) return null;
  const idb = await initDB();
  if (!idb) return null;

  const storageKey = makeBlobStorageKey(itemKey);
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(BLOB_STORE_NAME, 'readonly');
      const req = tx.objectStore(BLOB_STORE_NAME).get(storageKey);
      req.onsuccess = () => resolve(req.result?.blob instanceof Blob ? req.result.blob : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function deleteLocalBlob(itemKey) {
  if (!itemKey) return;
  const idb = await initDB();
  if (!idb) return;

  const storageKey = makeBlobStorageKey(itemKey);
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(BLOB_STORE_NAME, 'readwrite');
      tx.objectStore(BLOB_STORE_NAME).delete(storageKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ==========================================================================
   SAFETY BYTE GUARD (PROTECTS FIRESTORE 1 MiB HARD LIMIT)
   ========================================================================== */
export function getUtf8ByteLength(value) {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return textEncoder.encode(str).length;
}

function truncateStringToBytes(str, maxBytes, suffix = '') {
  const raw = String(str || '');
  if (getUtf8ByteLength(raw) <= maxBytes) return raw;

  const suffixBytes = getUtf8ByteLength(suffix);
  const targetBytes = Math.max(256, maxBytes - suffixBytes);

  let low = 0;
  let high = raw.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (getUtf8ByteLength(raw.slice(0, mid)) <= targetBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return raw.slice(0, low) + suffix;
}

function stripUndefinedAndBlobs(obj) {
  if (obj === null || obj === undefined) return null;
  if (obj instanceof Blob || obj instanceof File) return undefined;
  if (Array.isArray(obj)) {
    return obj
      .map((item) => stripUndefinedAndBlobs(item))
      .filter((item) => item !== undefined);
  }
  if (typeof obj === 'object') {
    const clean = {};
    Object.keys(obj).forEach((key) => {
      if (key === 'fileBlob' || key === 'mediaImages' || key === 'visionPages') return;
      const val = stripUndefinedAndBlobs(obj[key]);
      if (val !== undefined) {
        clean[key] = val;
      }
    });
    return clean;
  }
  return obj;
}

/**
 * Menjamin objek dokumen aman ditulis ke Cloud Firestore (< 1 MiB):
 * - Menghapus seluruh Blob & array gambar biner mentah
 * - Memotong extractedText bila > 450 KB secara rapi dengan penanda
 * - Menjaga ukuran total JSON di bawah 900 KB
 */
export function trimToFirestoreSafeSize(record, storeName = '') {
  const clean = stripUndefinedAndBlobs(record) || {};

  // Hapus blob di dalam kisiFile jika ada
  if (clean.kisiFile && typeof clean.kisiFile === 'object') {
    delete clean.kisiFile.fileBlob;
    delete clean.kisiFile.mediaImages;
    delete clean.kisiFile.visionPages;
    if (typeof clean.kisiFile.extractedText === 'string') {
      clean.kisiFile.extractedText = truncateStringToBytes(
        clean.kisiFile.extractedText,
        180 * 1024,
        '\n\n[Catatan: Teks cadangan kisi-kisi dipotong otomatis agar sesuai batas penyimpanan cloud.]'
      );
    }
  }

  // Potong extractedText utama bila melebihi 450 KB UTF-8
  if (typeof clean.extractedText === 'string' && getUtf8ByteLength(clean.extractedText) > MAX_EXTRACTED_TEXT_BYTES) {
    clean.extractedText = truncateStringToBytes(
      clean.extractedText,
      MAX_EXTRACTED_TEXT_BYTES,
      '\n\n[Catatan: Teks mentah cadangan dipotong otomatis pada batas 450 KB. Rangkuman dan hasil pemetaan tetap tersimpan utuh.]'
    );
    clean.extractedTextTruncated = true;
  }

  // Untuk pesan chat: jangan simpan data URL gambar mentah ke Firestore
  if (storeName === 'chats' && Array.isArray(clean.messages)) {
    clean.messages = clean.messages.map((m) => {
      const msgCopy = { ...m };
      if (typeof msgCopy.imageDataUrl === 'string' && getUtf8ByteLength(msgCopy.imageDataUrl) > 16 * 1024) {
        msgCopy.hadAttachedImage = true;
        delete msgCopy.imageDataUrl;
      }
      return msgCopy;
    });

    while (clean.messages.length > 4 && getUtf8ByteLength(clean) > MAX_CHAT_DOC_BYTES) {
      clean.messages.shift();
    }
  }

  // Proteksi terakhir: pastikan total dokumen < 900 KB
  if (getUtf8ByteLength(clean) > MAX_FIRESTORE_DOC_BYTES && typeof clean.extractedText === 'string') {
    const excess = getUtf8ByteLength(clean) - MAX_FIRESTORE_DOC_BYTES + 24 * 1024;
    const currentBytes = getUtf8ByteLength(clean.extractedText);
    const nextBudget = Math.max(8 * 1024, currentBytes - excess);
    clean.extractedText = truncateStringToBytes(
      clean.extractedText,
      nextBudget,
      '\n\n[Catatan: Teks cadangan dipersingkat agar aman tersimpan di Cloud Firestore.]'
    );
    clean.extractedTextTruncated = true;
  }

  return clean;
}

/* ==========================================================================
   DEFENSIVE READ NORMALIZERS (BACKWARD COMPATIBLE ACROSS WEB UPDATES)
   ========================================================================== */
function applyDefensiveDefaults(storeName, data) {
  if (!data || typeof data !== 'object') return data;

  if (storeName === 'documents') {
    return {
      pinnedNote: '',
      topics: [],
      extractedText: '',
      summary: null,
      summaryStatus: data.summary ? 'ready' : 'idle',
      summaryError: '',
      ...data
    };
  }

  if (storeName === 'examPacks' || storeName === 'examPackages') {
    return {
      pinnedNote: '',
      kisiFile: null,
      indicators: [],
      lastSynthesizedAt: 0,
      ...data
    };
  }

  if (storeName === 'examSources') {
    return {
      extractedText: '',
      extractedFindings: [],
      matchedCount: 0,
      scanStatus: 'pending',
      scanError: '',
      ...data
    };
  }

  if (storeName === 'mistakes') {
    return {
      examPackId: '',
      indicatorNumber: '',
      indicatorText: '',
      options: [],
      mastered: false,
      ...data
    };
  }

  if (storeName === 'flashcards') {
    return {
      interval: 0,
      easeFactor: 2.5,
      repetitions: 0,
      nextReview: 0,
      citation: '',
      ...data
    };
  }

  return data;
}

function getCollectionRef(storeName) {
  const uid = requireActiveUid();
  const colName = FIRESTORE_COLLECTION_MAP[storeName] || storeName;
  return collection(db, 'users', uid, colName);
}

function getDocRef(storeName, id) {
  const uid = requireActiveUid();
  const colName = FIRESTORE_COLLECTION_MAP[storeName] || storeName;
  return doc(db, 'users', uid, colName, String(id));
}

/* ==========================================================================
   UNIFIED CRUD API (DROP-IN COMPATIBLE WITH ALL EXISTING MODULES)
   ========================================================================== */
export async function getAll(storeName) {
  if (!activeUid || !isFirebaseConfigured() || !db) return [];

  if (storeName === 'chats') {
    const snap = await getDocs(getCollectionRef('chats'));
    const flattened = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (Array.isArray(data?.messages)) {
        data.messages.forEach((msg) => {
          flattened.push({ ...msg, documentId: msg.documentId || docSnap.id });
        });
      } else if (data && data.id) {
        flattened.push(data);
      }
    });
    return flattened;
  }

  const snap = await getDocs(getCollectionRef(storeName));
  const items = [];
  snap.forEach((docSnap) => {
    const normalized = applyDefensiveDefaults(storeName, {
      id: docSnap.id,
      ...docSnap.data()
    });
    items.push(normalized);
  });

  // Lampirkan blob pratinjau lokal secara ringan bila tersedia di perangkat ini
  if (storeName === 'documents' || storeName === 'examSources') {
    await Promise.all(
      items.map(async (item) => {
        const blob = await getLocalBlob(`${storeName}:${item.id}`);
        if (blob) item.fileBlob = blob;
      })
    );
  } else if (storeName === 'examPacks' || storeName === 'examPackages') {
    await Promise.all(
      items.map(async (pack) => {
        if (pack.kisiFile) {
          const blob = await getLocalBlob(`kisi:${pack.id}`);
          if (blob) pack.kisiFile.fileBlob = blob;
        }
      })
    );
  }

  return items;
}

export async function getItem(storeName, id) {
  if (!activeUid || !id || !isFirebaseConfigured() || !db) return null;

  const snap = await getDoc(getDocRef(storeName, id));
  if (!snap.exists()) return null;

  const normalized = applyDefensiveDefaults(storeName, {
    id: snap.id,
    ...snap.data()
  });

  if (storeName === 'documents' || storeName === 'examSources') {
    const blob = await getLocalBlob(`${storeName}:${normalized.id}`);
    if (blob) normalized.fileBlob = blob;
  } else if ((storeName === 'examPacks' || storeName === 'examPackages') && normalized.kisiFile) {
    const blob = await getLocalBlob(`kisi:${normalized.id}`);
    if (blob) normalized.kisiFile.fileBlob = blob;
  }

  return normalized;
}

export async function getByIndex(storeName, indexName, value) {
  if (!activeUid || !isFirebaseConfigured() || !db) return [];

  // Optimasi khusus chats: langsung baca 1 dokumen users/{uid}/chats/{contextId}
  if (storeName === 'chats' && indexName === 'documentId') {
    const contextId = String(value || 'general');
    const snap = await getDoc(getDocRef('chats', contextId));
    if (!snap.exists()) return [];
    const data = snap.data();
    if (Array.isArray(data?.messages)) {
      return data.messages.map((m) => ({ ...m, documentId: m.documentId || contextId }));
    }
    return [];
  }

  const allItems = await getAll(storeName);
  return allItems.filter((item) => item && item[indexName] === value);
}

export async function putItem(storeName, item) {
  requireActiveUid();
  if (!item || typeof item !== 'object') return item;

  beginSyncWrite();
  let hadOfflineErr = false;

  try {
    // Simpan riwayat chat terkelompok per dokumen/paket: users/{uid}/chats/{contextId}
    if (storeName === 'chats') {
      const contextId = String(item.documentId || 'general');
      const chatRef = getDocRef('chats', contextId);
      const snap = await getDoc(chatRef);
      const existingMessages = snap.exists() && Array.isArray(snap.data()?.messages)
        ? [...snap.data().messages]
        : [];

      const msgClean = stripUndefinedAndBlobs(item);
      if (typeof msgClean.imageDataUrl === 'string' && getUtf8ByteLength(msgClean.imageDataUrl) > 16 * 1024) {
        msgClean.hadAttachedImage = true;
        delete msgClean.imageDataUrl;
      }

      const existingIdx = existingMessages.findIndex((m) => m.id === msgClean.id);
      if (existingIdx !== -1) {
        existingMessages[existingIdx] = msgClean;
      } else {
        existingMessages.push(msgClean);
      }

      const payload = trimToFirestoreSafeSize(
        {
          id: contextId,
          documentId: contextId,
          messages: existingMessages,
          updatedAt: Date.now()
        },
        'chats'
      );

      await setDoc(chatRef, payload, { merge: true });
      return item;
    }

    // Simpan blob pratinjau ke IndexedDB lokal (bukan ke Firestore)
    if ((storeName === 'documents' || storeName === 'examSources') && item.fileBlob instanceof Blob && item.id) {
      await saveLocalBlob(`${storeName}:${item.id}`, item.fileBlob, {
        mimeType: item.mimeType,
        fileName: item.fileName
      });
    } else if (
      (storeName === 'examPacks' || storeName === 'examPackages') &&
      item.kisiFile?.fileBlob instanceof Blob &&
      item.id
    ) {
      await saveLocalBlob(`kisi:${item.id}`, item.kisiFile.fileBlob, {
        mimeType: item.kisiFile.mimeType,
        fileName: item.kisiFile.fileName
      });
    }

    const docId = String(item.id || generateId(storeName));
    const safePayload = trimToFirestoreSafeSize(
      {
        ...item,
        id: docId,
        updatedAt: Date.now()
      },
      storeName
    );

    await setDoc(getDocRef(storeName, docId), safePayload, { merge: false });
    return item;
  } catch (err) {
    if (err?.code === 'unavailable' || navigator.onLine === false) {
      hadOfflineErr = true;
    }
    throw err;
  } finally {
    endSyncWrite(hadOfflineErr);
  }
}

export async function deleteItem(storeName, id) {
  requireActiveUid();
  if (!id) return;

  beginSyncWrite();
  let hadOfflineErr = false;

  try {
    await deleteDoc(getDocRef(storeName, id));

    if (storeName === 'documents' || storeName === 'examSources') {
      await deleteLocalBlob(`${storeName}:${id}`);
    } else if (storeName === 'examPacks' || storeName === 'examPackages') {
      await deleteLocalBlob(`kisi:${id}`);
    }
  } catch (err) {
    if (err?.code === 'unavailable' || navigator.onLine === false) {
      hadOfflineErr = true;
    }
    throw err;
  } finally {
    endSyncWrite(hadOfflineErr);
  }
}

export async function clearChatByDocument(documentId) {
  requireActiveUid();
  const contextId = String(documentId || 'general');
  await deleteItem('chats', contextId);
}

export async function deleteDocumentCascade(documentId) {
  await deleteItem('documents', documentId);
  await deleteItem('chats', documentId);

  const [flashcards, mistakes] = await Promise.all([
    getByIndex('flashcards', 'documentId', documentId),
    getByIndex('mistakes', 'documentId', documentId)
  ]);

  await Promise.all([
    ...flashcards.map((f) => deleteItem('flashcards', f.id)),
    ...mistakes.map((m) => deleteItem('mistakes', m.id))
  ]);
}

export async function deleteExamPackCascade(examPackId) {
  await deleteItem('examPacks', examPackId);
  await deleteItem('chats', `exampack_${examPackId}`);

  const [sources, allMistakes] = await Promise.all([
    getByIndex('examSources', 'examPackId', examPackId),
    getAll('mistakes')
  ]);

  const packMistakes = allMistakes.filter((m) => m.examPackId === examPackId);

  await Promise.all([
    ...sources.map((s) => deleteItem('examSources', s.id)),
    ...packMistakes.map((m) => deleteItem('mistakes', m.id))
  ]);
}

export async function deleteSubjectCascade(subjectId) {
  const [docs, packs] = await Promise.all([
    getByIndex('documents', 'subjectId', subjectId),
    getByIndex('examPacks', 'subjectId', subjectId)
  ]);

  for (const docItem of docs) {
    await deleteDocumentCascade(docItem.id);
  }
  for (const pack of packs) {
    await deleteExamPackCascade(pack.id);
  }

  const [remMistakes, remFlashcards] = await Promise.all([
    getByIndex('mistakes', 'subjectId', subjectId),
    getByIndex('flashcards', 'subjectId', subjectId)
  ]);

  await Promise.all([
    ...remMistakes.map((m) => deleteItem('mistakes', m.id)),
    ...remFlashcards.map((f) => deleteItem('flashcards', f.id))
  ]);

  await deleteItem('subjects', subjectId);
}

/* ==========================================================================
   USER PREFERENCES & SETTINGS (LOCAL + OPTIONAL CLOUD PREFERENCE SYNC)
   ========================================================================== */
export function getSettings() {
  try {
    let raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_SETTINGS_KEYS) {
        const found = localStorage.getItem(legacyKey);
        if (found) {
          raw = found;
          break;
        }
      }
    }
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);

    // Migrasi aman model lama gemini-* ke default Groq
    const migratedModel = /^gemini-/i.test(String(parsed.model || ''))
      ? DEFAULT_SETTINGS.model
      : parsed.model || DEFAULT_SETTINGS.model;

    // Abaikan legacy Gemini key bila bukan Groq key (gsk_...)
    const rawKey = String(parsed.apiKey || '').trim();
    const migratedKey = rawKey.startsWith('gsk_') ? rawKey : '';

    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      model: migratedModel,
      visionModel: parsed.visionModel || DEFAULT_SETTINGS.visionModel,
      apiKey: migratedKey
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch) {
  const merged = { ...getSettings(), ...(patch || {}) };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));

  // Sinkronkan preferensi tampilan ke profil Cloud Firestore (tanpa menyinkronkan API key pribadi)
  if (activeUid && isFirebaseConfigured() && db) {
    const cloudPrefs = {
      theme: merged.theme,
      readingFont: merged.readingFont,
      ambientMotion: merged.ambientMotion,
      model: merged.model,
      visionModel: merged.visionModel
    };
    setDoc(
      doc(db, 'users', activeUid),
      { preferences: cloudPrefs, updatedAt: Date.now() },
      { merge: true }
    ).catch(() => {
      // Abaikan jika offline sementara
    });
  }

  return merged;
}

export async function loadCloudPreferences() {
  if (!activeUid || !isFirebaseConfigured() || !db) return getSettings();
  try {
    const snap = await getDoc(doc(db, 'users', activeUid));
    if (snap.exists() && snap.data()?.preferences) {
      const local = getSettings();
      const merged = {
        ...local,
        ...snap.data().preferences,
        apiKey: local.apiKey
      };
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
      return merged;
    }
  } catch {
    // Gunakan pengaturan lokal
  }
  return getSettings();
}

export function getActiveModelName() {
  const s = getSettings();
  return s.model || DEFAULT_SETTINGS.model;
}

export function getActiveVisionModelName() {
  const s = getSettings();
  return s.visionModel || DEFAULT_SETTINGS.visionModel;
}

/* ==========================================================================
   PORTABLE BACKUP EXPORT / IMPORT (CLOUD FIRESTORE PER-USER)
   ========================================================================== */
export async function exportAllData() {
  requireActiveUid();
  const [subjects, documents, quizzes, mistakes, flashcards, examPackages, examSources] = await Promise.all([
    getAll('subjects'),
    getAll('documents'),
    getAll('quizzes'),
    getAll('mistakes'),
    getAll('flashcards'),
    getAll('examPacks'),
    getAll('examSources')
  ]);

  // Ekspor chats per dokumen konteks secara utuh
  const chatsSnap = await getDocs(getCollectionRef('chats'));
  const chats = [];
  chatsSnap.forEach((docSnap) => {
    chats.push({ id: docSnap.id, ...docSnap.data() });
  });

  const safeSettings = { ...getSettings() };
  delete safeSettings.apiKey;

  return {
    app: 'Belajar Kapan',
    schemaVersion: 3,
    username: activeUsername,
    exportedAt: new Date().toISOString(),
    settings: safeSettings,
    stores: {
      subjects: subjects.map((i) => stripUndefinedAndBlobs(i)),
      documents: documents.map((i) => stripUndefinedAndBlobs(i)),
      quizzes: quizzes.map((i) => stripUndefinedAndBlobs(i)),
      mistakes: mistakes.map((i) => stripUndefinedAndBlobs(i)),
      flashcards: flashcards.map((i) => stripUndefinedAndBlobs(i)),
      chats,
      examPackages: examPackages.map((i) => stripUndefinedAndBlobs(i)),
      examSources: examSources.map((i) => stripUndefinedAndBlobs(i))
    }
  };
}

export async function importAllData(backupObj) {
  requireActiveUid();
  if (!backupObj || typeof backupObj !== 'object' || !backupObj.stores) {
    throw new Error('Format berkas cadangan JSON tidak valid.');
  }

  const stores = backupObj.stores;
  const normalizedStores = {
    subjects: Array.isArray(stores.subjects) ? stores.subjects : [],
    documents: Array.isArray(stores.documents) ? stores.documents : [],
    quizzes: Array.isArray(stores.quizzes) ? stores.quizzes : [],
    mistakes: Array.isArray(stores.mistakes) ? stores.mistakes : [],
    flashcards: Array.isArray(stores.flashcards) ? stores.flashcards : [],
    examPackages: Array.isArray(stores.examPackages)
      ? stores.examPackages
      : Array.isArray(stores.examPacks)
        ? stores.examPacks
        : [],
    examSources: Array.isArray(stores.examSources) ? stores.examSources : []
  };

  beginSyncWrite();
  try {
    // Tulis ulang setiap koleksi non-chat secara aman dalam batch kecil (maks 200 operasi per batch)
    for (const [storeName, records] of Object.entries(normalizedStores)) {
      const colRef = getCollectionRef(storeName);
      const existingSnap = await getDocs(colRef);
      const existingIds = existingSnap.docs.map((d) => d.id);

      // Hapus data lama
      for (let i = 0; i < existingIds.length; i += 200) {
        const batch = writeBatch(db);
        existingIds.slice(i, i + 200).forEach((id) => {
          batch.delete(getDocRef(storeName, id));
        });
        await batch.commit();
      }

      // Masukkan data cadangan baru
      for (let i = 0; i < records.length; i += 200) {
        const batch = writeBatch(db);
        records.slice(i, i + 200).forEach((rec) => {
          if (!rec || !rec.id) return;
          const safe = trimToFirestoreSafeSize(rec, storeName);
          batch.set(getDocRef(storeName, safe.id), safe);
        });
        await batch.commit();
      }
    }

    // Pulihkan koleksi chats (mendukung format grouped v3 maupun flat message array v1/v2)
    const chatColRef = getCollectionRef('chats');
    const existingChats = await getDocs(chatColRef);
    for (let i = 0; i < existingChats.docs.length; i += 200) {
      const batch = writeBatch(db);
      existingChats.docs.slice(i, i + 200).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }

    const incomingChats = Array.isArray(stores.chats) ? stores.chats : [];
    const groupedChats = new Map();
    incomingChats.forEach((entry) => {
      if (!entry) return;
      if (Array.isArray(entry.messages)) {
        const ctxId = String(entry.id || entry.documentId || 'general');
        groupedChats.set(ctxId, {
          id: ctxId,
          documentId: ctxId,
          messages: entry.messages,
          updatedAt: entry.updatedAt || Date.now()
        });
      } else if (entry.role && entry.content) {
        const ctxId = String(entry.documentId || 'general');
        if (!groupedChats.has(ctxId)) {
          groupedChats.set(ctxId, {
            id: ctxId,
            documentId: ctxId,
            messages: [],
            updatedAt: Date.now()
          });
        }
        groupedChats.get(ctxId).messages.push(entry);
      }
    });

    const chatEntries = Array.from(groupedChats.values());
    for (let i = 0; i < chatEntries.length; i += 100) {
      const batch = writeBatch(db);
      chatEntries.slice(i, i + 100).forEach((chatDoc) => {
        const safe = trimToFirestoreSafeSize(chatDoc, 'chats');
        batch.set(getDocRef('chats', safe.id), safe);
      });
      await batch.commit();
    }

    if (backupObj.settings && typeof backupObj.settings === 'object') {
      const currentKey = getSettings().apiKey;
      saveSettings({ ...backupObj.settings, apiKey: currentKey });
    }
  } finally {
    endSyncWrite(false);
  }
}
