/* ==========================================================================
   BELAJAR KAPAN: INDEXEDDB v2 & LOCAL SETTINGS STORAGE
   Zero-Loss Additive Migration: Preserves all v1 stores & adds examPacks + examSources
   ========================================================================== */

export const DB_NAME = 'BelajarKapanDB';
export const DB_VERSION = 2;

const SETTINGS_KEY = 'belajar_kapan_settings_v1';
const LEGACY_SETTINGS_KEYS = ['belajarKapanSettings', 'aksara_study_settings_v1', 'aksaraStudySettings'];

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-2.5-flash',
  customModel: '',
  theme: 'light',
  readingFont: 'serif',
  ambientMotion: true
};

let dbInstance = null;

export function generateId(prefix = 'id') {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

/* ==========================================================================
   INDEXEDDB INITIALIZATION & SAFE MIGRATION (v1 -> v2)
   ========================================================================== */
export function initDB() {
  if (dbInstance) return Promise.resolve(dbInstance);

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      const tx = event.target.transaction;

      // V1 Stores (Created only if absent; existing user records are never touched)
      if (!db.objectStoreNames.contains('subjects')) {
        db.createObjectStore('subjects', { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains('documents')) {
        const docStore = db.createObjectStore('documents', { keyPath: 'id' });
        docStore.createIndex('subjectId', 'subjectId', { unique: false });
      } else {
        const docStore = tx.objectStore('documents');
        if (!docStore.indexNames.contains('subjectId')) {
          docStore.createIndex('subjectId', 'subjectId', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains('quizzes')) {
        const quizStore = db.createObjectStore('quizzes', { keyPath: 'id' });
        quizStore.createIndex('subjectId', 'subjectId', { unique: false });
        quizStore.createIndex('documentId', 'documentId', { unique: false });
      }

      if (!db.objectStoreNames.contains('mistakes')) {
        const mStore = db.createObjectStore('mistakes', { keyPath: 'id' });
        mStore.createIndex('subjectId', 'subjectId', { unique: false });
        mStore.createIndex('documentId', 'documentId', { unique: false });
        mStore.createIndex('examPackId', 'examPackId', { unique: false });
      } else {
        const mStore = tx.objectStore('mistakes');
        if (!mStore.indexNames.contains('examPackId')) {
          mStore.createIndex('examPackId', 'examPackId', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains('flashcards')) {
        const fcStore = db.createObjectStore('flashcards', { keyPath: 'id' });
        fcStore.createIndex('subjectId', 'subjectId', { unique: false });
        fcStore.createIndex('documentId', 'documentId', { unique: false });
      }

      if (!db.objectStoreNames.contains('chats')) {
        const chatStore = db.createObjectStore('chats', { keyPath: 'id' });
        chatStore.createIndex('documentId', 'documentId', { unique: false });
      }

      // V2 New Stores: Persiapan Ujian (Paket Kisi-Kisi + Multi-Dokumen Sumber)
      if (!db.objectStoreNames.contains('examPacks')) {
        const packStore = db.createObjectStore('examPacks', { keyPath: 'id' });
        packStore.createIndex('subjectId', 'subjectId', { unique: false });
      } else {
        const packStore = tx.objectStore('examPacks');
        if (!packStore.indexNames.contains('subjectId')) {
          packStore.createIndex('subjectId', 'subjectId', { unique: false });
        }
      }

      if (!db.objectStoreNames.contains('examSources')) {
        const srcStore = db.createObjectStore('examSources', { keyPath: 'id' });
        srcStore.createIndex('examPackId', 'examPackId', { unique: false });
        srcStore.createIndex('subjectId', 'subjectId', { unique: false });
      } else {
        const srcStore = tx.objectStore('examSources');
        if (!srcStore.indexNames.contains('examPackId')) {
          srcStore.createIndex('examPackId', 'examPackId', { unique: false });
        }
        if (!srcStore.indexNames.contains('subjectId')) {
          srcStore.createIndex('subjectId', 'subjectId', { unique: false });
        }
      }
    };

    request.onsuccess = (event) => {
      dbInstance = event.target.result;
      dbInstance.onversionchange = () => {
        dbInstance.close();
        dbInstance = null;
      };
      resolve(dbInstance);
    };

    request.onerror = () => {
      reject(new Error('Gagal membuka database lokal IndexedDB.'));
    };
  });
}

async function withStore(storeName, mode, callback) {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = callback(store, tx);
    } catch (err) {
      reject(err);
      return;
    }

    if (result && typeof result.onsuccess !== 'undefined') {
      result.onsuccess = () => resolve(result.result);
      result.onerror = () => reject(result.error || new Error(`Operasi IndexedDB gagal pada ${storeName}.`));
    } else {
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error(`Transaksi IndexedDB gagal pada ${storeName}.`));
    }
  });
}

export async function getAll(storeName) {
  return withStore(storeName, 'readonly', (store) => store.getAll());
}

export async function getItem(storeName, id) {
  return withStore(storeName, 'readonly', (store) => store.get(id));
}

export async function getByIndex(storeName, indexName, value) {
  return withStore(storeName, 'readonly', (store) => {
    const idx = store.index(indexName);
    return idx.getAll(value);
  });
}

export async function putItem(storeName, item) {
  return withStore(storeName, 'readwrite', (store) => store.put(item));
}

export async function deleteItem(storeName, id) {
  return withStore(storeName, 'readwrite', (store) => store.delete(id));
}

export async function clearChatByDocument(documentId) {
  const msgs = await getByIndex('chats', 'documentId', documentId);
  for (const msg of msgs) {
    await deleteItem('chats', msg.id);
  }
}

export async function deleteDocumentCascade(documentId) {
  await deleteItem('documents', documentId);

  const [chats, flashcards, mistakes] = await Promise.all([
    getByIndex('chats', 'documentId', documentId),
    getByIndex('flashcards', 'documentId', documentId),
    getByIndex('mistakes', 'documentId', documentId)
  ]);

  await Promise.all([
    ...chats.map((c) => deleteItem('chats', c.id)),
    ...flashcards.map((f) => deleteItem('flashcards', f.id)),
    ...mistakes.map((m) => deleteItem('mistakes', m.id))
  ]);
}

export async function deleteExamPackCascade(examPackId) {
  await deleteItem('examPacks', examPackId);

  const [sources, chats, allMistakes] = await Promise.all([
    getByIndex('examSources', 'examPackId', examPackId),
    getByIndex('chats', 'documentId', `exampack_${examPackId}`),
    getAll('mistakes')
  ]);

  const packMistakes = allMistakes.filter((m) => m.examPackId === examPackId);

  await Promise.all([
    ...sources.map((s) => deleteItem('examSources', s.id)),
    ...chats.map((c) => deleteItem('chats', c.id)),
    ...packMistakes.map((m) => deleteItem('mistakes', m.id))
  ]);
}

export async function deleteSubjectCascade(subjectId) {
  const [docs, packs] = await Promise.all([
    getByIndex('documents', 'subjectId', subjectId),
    getByIndex('examPacks', 'subjectId', subjectId)
  ]);

  for (const doc of docs) {
    await deleteDocumentCascade(doc.id);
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
   LOCAL SETTINGS STORAGE (WITH LEGACY KEY AUTO-MIGRATION)
   ========================================================================== */
export function getSettings() {
  try {
    let raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      for (const legacyKey of LEGACY_SETTINGS_KEYS) {
        const found = localStorage.getItem(legacyKey);
        if (found) {
          raw = found;
          localStorage.setItem(SETTINGS_KEY, found);
          break;
        }
      }
    }
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch) {
  const merged = { ...getSettings(), ...(patch || {}) };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  return merged;
}

export function getActiveModelName() {
  const s = getSettings();
  if (s.model === 'custom' && (s.customModel || '').trim()) {
    return s.customModel.trim();
  }
  return s.model || 'gemini-2.5-flash';
}

/* ==========================================================================
   PORTABLE BACKUP EXPORT / IMPORT (INCLUDES V1 + V2 STORES)
   ========================================================================== */
function stripBlobsForBackup(items) {
  return items.map((item) => {
    const clone = { ...item };
    if (clone.fileBlob instanceof Blob) {
      delete clone.fileBlob;
    }
    if (clone.kisiFile && clone.kisiFile.fileBlob instanceof Blob) {
      clone.kisiFile = { ...clone.kisiFile };
      delete clone.kisiFile.fileBlob;
    }
    return clone;
  });
}

export async function exportAllData() {
  const [subjects, documents, quizzes, mistakes, flashcards, chats, examPacks, examSources] = await Promise.all([
    getAll('subjects'),
    getAll('documents'),
    getAll('quizzes'),
    getAll('mistakes'),
    getAll('flashcards'),
    getAll('chats'),
    getAll('examPacks'),
    getAll('examSources')
  ]);

  const settings = getSettings();
  const safeSettings = { ...settings };
  delete safeSettings.apiKey;

  return {
    app: 'Belajar Kapan',
    schemaVersion: DB_VERSION,
    exportedAt: new Date().toISOString(),
    settings: safeSettings,
    stores: {
      subjects,
      documents: stripBlobsForBackup(documents),
      quizzes,
      mistakes,
      flashcards,
      chats,
      examPacks: stripBlobsForBackup(examPacks),
      examSources: stripBlobsForBackup(examSources)
    }
  };
}

export async function importAllData(backupObj) {
  if (!backupObj || typeof backupObj !== 'object' || !backupObj.stores) {
    throw new Error('Format berkas cadangan JSON tidak valid.');
  }

  const db = await initDB();
  const storeNames = ['subjects', 'documents', 'quizzes', 'mistakes', 'flashcards', 'chats', 'examPacks', 'examSources'];

  for (const name of storeNames) {
    if (!db.objectStoreNames.contains(name)) continue;
    const incoming = Array.isArray(backupObj.stores[name]) ? backupObj.stores[name] : [];

    await new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      store.clear();
      incoming.forEach((item) => {
        if (item && item.id) {
          store.put(item);
        }
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error(`Gagal memulihkan data pada ${name}.`));
    });
  }

  if (backupObj.settings && typeof backupObj.settings === 'object') {
    const currentKey = getSettings().apiKey;
    saveSettings({ ...backupObj.settings, apiKey: currentKey });
  }
}
