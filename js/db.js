/* ==========================================================================
   INDEXEDDB STORAGE ENGINE, LOCAL SETTINGS (BYOK) & PORTABLE JSON BACKUP
   ========================================================================== */

const DB_NAME = 'aksara_study_db';
const DB_VERSION = 1;
const SETTINGS_KEY = 'aksara_study_settings_v1';

const STORES = [
  'subjects',
  'documents',
  'quizzes',
  'mistakes',
  'flashcards',
  'chats'
];

let dbPromise = null;

export function generateId(prefix = 'id') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`;
}

export function initDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('subjects')) {
        const subjectStore = db.createObjectStore('subjects', { keyPath: 'id' });
        subjectStore.createIndex('createdAt', 'createdAt', { unique: false });
      }

      if (!db.objectStoreNames.contains('documents')) {
        const docStore = db.createObjectStore('documents', { keyPath: 'id' });
        docStore.createIndex('subjectId', 'subjectId', { unique: false });
        docStore.createIndex('createdAt', 'createdAt', { unique: false });
      }

      if (!db.objectStoreNames.contains('quizzes')) {
        const quizStore = db.createObjectStore('quizzes', { keyPath: 'id' });
        quizStore.createIndex('documentId', 'documentId', { unique: false });
        quizStore.createIndex('subjectId', 'subjectId', { unique: false });
      }

      if (!db.objectStoreNames.contains('mistakes')) {
        const mistakeStore = db.createObjectStore('mistakes', { keyPath: 'id' });
        mistakeStore.createIndex('subjectId', 'subjectId', { unique: false });
        mistakeStore.createIndex('documentId', 'documentId', { unique: false });
        mistakeStore.createIndex('mastered', 'mastered', { unique: false });
      }

      if (!db.objectStoreNames.contains('flashcards')) {
        const fcStore = db.createObjectStore('flashcards', { keyPath: 'id' });
        fcStore.createIndex('documentId', 'documentId', { unique: false });
        fcStore.createIndex('subjectId', 'subjectId', { unique: false });
        fcStore.createIndex('dueAt', 'dueAt', { unique: false });
      }

      if (!db.objectStoreNames.contains('chats')) {
        const chatStore = db.createObjectStore('chats', { keyPath: 'id' });
        chatStore.createIndex('documentId', 'documentId', { unique: false });
        chatStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Gagal membuka IndexedDB.'));
  });

  return dbPromise;
}

async function runTx(storeName, mode, operation) {
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;

    try {
      const req = operation(store);
      if (req && typeof req === 'object' && 'onsuccess' in req) {
        req.onsuccess = () => {
          result = req.result;
        };
        req.onerror = () => reject(req.error);
      } else {
        result = req;
      }
    } catch (err) {
      reject(err);
      return;
    }

    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error(`Transaksi IndexedDB gagal pada ${storeName}.`));
    tx.onabort = () => reject(tx.error || new Error(`Transaksi IndexedDB dibatalkan pada ${storeName}.`));
  });
}

export function getAll(storeName) {
  return runTx(storeName, 'readonly', (store) => store.getAll());
}

export function getById(storeName, id) {
  return runTx(storeName, 'readonly', (store) => store.get(id));
}

export function getByIndex(storeName, indexName, value) {
  return runTx(storeName, 'readonly', (store) => store.index(indexName).getAll(value));
}

export function putItem(storeName, item) {
  return runTx(storeName, 'readwrite', (store) => store.put(item));
}

export function deleteItem(storeName, id) {
  return runTx(storeName, 'readwrite', (store) => store.delete(id));
}

export function clearStore(storeName) {
  return runTx(storeName, 'readwrite', (store) => store.clear());
}

export async function clearChatByDocument(documentId) {
  const messages = await getByIndex('chats', 'documentId', documentId);
  if (!messages.length) return;
  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chats', 'readwrite');
    const store = tx.objectStore('chats');
    for (const msg of messages) {
      store.delete(msg.id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteDocumentCascade(documentId) {
  const [chats, flashcards, quizzes, mistakes] = await Promise.all([
    getByIndex('chats', 'documentId', documentId),
    getByIndex('flashcards', 'documentId', documentId),
    getByIndex('quizzes', 'documentId', documentId),
    getByIndex('mistakes', 'documentId', documentId)
  ]);

  const db = await initDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['documents', 'chats', 'flashcards', 'quizzes', 'mistakes'], 'readwrite');
    tx.objectStore('documents').delete(documentId);

    const chatStore = tx.objectStore('chats');
    chats.forEach((item) => chatStore.delete(item.id));

    const fcStore = tx.objectStore('flashcards');
    flashcards.forEach((item) => fcStore.delete(item.id));

    const quizStore = tx.objectStore('quizzes');
    quizzes.forEach((item) => quizStore.delete(item.id));

    const mistakeStore = tx.objectStore('mistakes');
    mistakes.forEach((item) => mistakeStore.delete(item.id));

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteSubjectCascade(subjectId) {
  const docs = await getByIndex('documents', 'subjectId', subjectId);
  for (const doc of docs) {
    await deleteDocumentCascade(doc.id);
  }
  await deleteItem('subjects', subjectId);
}

/* ==========================================================================
   LOCAL SETTINGS (BYOK API KEY, MODEL, THEME, READING FONT)
   ========================================================================== */

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-2.5-flash',
  customModel: '',
  theme: 'light',
  readingFont: 'serif',
  ambientMotion: true
};

export function getSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(partial) {
  const current = getSettings();
  const next = { ...current, ...partial };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function getActiveModelName() {
  const settings = getSettings();
  if (settings.model === 'custom' && settings.customModel.trim()) {
    return settings.customModel.trim();
  }
  return settings.model || 'gemini-2.5-flash';
}

/* ==========================================================================
   PORTABLE BACKUP: EXPORT & IMPORT (.json)
   ========================================================================== */

const MAX_INLINE_BACKUP_BLOB_BYTES = 2 * 1024 * 1024; // 2 MB per berkas agar ekspor JSON tetap ringan di HP

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Gagal membaca berkas biner saat ekspor.'));
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl) {
  const [header, base64] = dataUrl.split(',');
  const mimeMatch = header.match(/data:([^;]+);base64/);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export async function exportAllData() {
  const payload = {
    app: 'Belajar Kapan',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    data: {}
  };

  for (const storeName of STORES) {
    const items = await getAll(storeName);
    if (storeName === 'documents') {
      const serializedDocs = [];
      for (const doc of items) {
        const copy = { ...doc };
        delete copy.fileBlob;
        if (doc.fileBlob instanceof Blob && doc.fileBlob.size <= MAX_INLINE_BACKUP_BLOB_BYTES) {
          try {
            copy._serializedBlob = await blobToDataUrl(doc.fileBlob);
          } catch {
            copy._serializedBlob = null;
          }
        }
        serializedDocs.push(copy);
      }
      payload.data[storeName] = serializedDocs;
    } else {
      payload.data[storeName] = items;
    }
  }

  return payload;
}

export async function importAllData(backupJson) {
  if (!backupJson || typeof backupJson !== 'object' || !backupJson.data) {
    throw new Error('Format berkas cadangan tidak valid. Pastikan berkas berasal dari ekspor Belajar Kapan.');
  }

  for (const storeName of STORES) {
    if (!Array.isArray(backupJson.data[storeName])) continue;

    await clearStore(storeName);
    const items = backupJson.data[storeName];

    for (const rawItem of items) {
      if (!rawItem || !rawItem.id) continue;
      if (storeName === 'documents') {
        const doc = { ...rawItem };
        if (typeof doc._serializedBlob === 'string' && doc._serializedBlob.startsWith('data:')) {
          try {
            doc.fileBlob = dataUrlToBlob(doc._serializedBlob);
          } catch {
            doc.fileBlob = null;
          }
        }
        delete doc._serializedBlob;
        await putItem(storeName, doc);
      } else {
        await putItem(storeName, rawItem);
      }
    }
  }
}