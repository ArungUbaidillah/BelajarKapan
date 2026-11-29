/* ==========================================================================
   MULTI-FORMAT DOCUMENT INGESTION & PREVIEW ENGINE
   PDF (Multimodal + PDF.js preview), DOCX (Mammoth + JSZip media),
   PPTX (Ordered slide XML + JSZip media), Images, TXT/MD/CSV
   ========================================================================== */

const MAX_EXTRACTED_MEDIA_IMAGES = 8;
const MAX_MEDIA_DIMENSION = 1280;
const SUPPORTED_EXT = ['pdf', 'docx', 'pptx', 'png', 'jpg', 'jpeg', 'webp', 'txt', 'md', 'csv'];

const activeObjectUrls = new Set();
let pdfWorkerConfigured = false;
let currentPdfDoc = null;
let currentPdfPage = 1;

function configurePdfWorker() {
  if (pdfWorkerConfigured) return;
  if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    pdfWorkerConfigured = true;
  }
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function getFileExtension(fileName) {
  const parts = String(fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

export function detectFileCategory(file) {
  const ext = getFileExtension(file.name);
  const mime = (file.type || '').toLowerCase();

  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mime.includes('wordprocessingml')) return 'docx';
  if (ext === 'pptx' || mime.includes('presentationml')) return 'pptx';
  if (['png', 'jpg', 'jpeg', 'webp'].includes(ext) || mime.startsWith('image/')) return 'image';
  if (['txt', 'md', 'csv'].includes(ext) || mime.startsWith('text/')) return 'text';
  return 'unsupported';
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIndex = result.indexOf(',');
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.onerror = () => reject(new Error('Gagal mengonversi berkas ke base64.'));
    reader.readAsDataURL(blob);
  });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Gagal membaca gambar.'));
    reader.readAsDataURL(blob);
  });
}

async function compressImageBlob(blob, maxDim = MAX_MEDIA_DIMENSION, quality = 0.86) {
  const dataUrl = await blobToDataUrl(blob);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const { naturalWidth: w, naturalHeight: h } = img;
      if (w <= maxDim && h <= maxDim && blob.size <= 1.8 * 1024 * 1024) {
        const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
        resolve({
          mimeType: mime,
          base64: dataUrl.split(',')[1],
          dataUrl
        });
        return;
      }

      const scale = Math.min(1, maxDim / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const outDataUrl = canvas.toDataURL('image/jpeg', quality);
      resolve({
        mimeType: 'image/jpeg',
        base64: outDataUrl.split(',')[1],
        dataUrl: outDataUrl
      });
    };
    img.onerror = () => {
      resolve({
        mimeType: blob.type || 'image/png',
        base64: dataUrl.split(',')[1],
        dataUrl
      });
    };
    img.src = dataUrl;
  });
}

async function extractZipMediaImages(zip, folderPrefix) {
  const mediaEntries = [];
  zip.forEach((relativePath, zipEntry) => {
    if (zipEntry.dir) return;
    if (!relativePath.startsWith(folderPrefix)) return;
    const ext = getFileExtension(relativePath);
    if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      mediaEntries.push({ path: relativePath, entry: zipEntry, ext });
    }
  });

  mediaEntries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

  const images = [];
  for (const item of mediaEntries.slice(0, MAX_EXTRACTED_MEDIA_IMAGES)) {
    try {
      const mime = item.ext === 'png' ? 'image/png' : item.ext === 'webp' ? 'image/webp' : 'image/jpeg';
      const rawBytes = await item.entry.async('uint8array');
      if (rawBytes.byteLength < 1500) continue; // Lewati ikon kecil/ornamen < 1.5 KB
      const blob = new Blob([rawBytes], { type: mime });
      const compressed = await compressImageBlob(blob);
      images.push({
        name: item.path.split('/').pop(),
        mimeType: compressed.mimeType,
        base64: compressed.base64
      });
    } catch {
      // Abaikan satu gambar rusak agar ekstraksi dokumen tetap berlanjut
    }
  }
  return images;
}

async function parseDocx(file) {
  if (!window.mammoth || !window.JSZip) {
    throw new Error('Pustaka pembaca DOCX (Mammoth/JSZip) belum selesai dimuat. Muat ulang halaman.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const textResult = await window.mammoth.extractRawText({ arrayBuffer });
  const rawText = (textResult.value || '').trim();

  const paragraphs = rawText
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const structuredText = paragraphs
    .map((p, idx) => `[Bagian ${idx + 1}]\n${p}`)
    .join('\n\n');

  const zip = await window.JSZip.loadAsync(arrayBuffer);
  const mediaImages = await extractZipMediaImages(zip, 'word/media/');

  return {
    extractedText: structuredText || 'Dokumen Word ini terutama berisi gambar atau diagram.',
    mediaImages
  };
}

async function parsePptx(file) {
  if (!window.JSZip) {
    throw new Error('Pustaka pembaca PPTX (JSZip) belum selesai dimuat. Muat ulang halaman.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const zip = await window.JSZip.loadAsync(arrayBuffer);

  const slideFiles = [];
  zip.forEach((relativePath, entry) => {
    const match = relativePath.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
    if (match && !entry.dir) {
      slideFiles.push({ slideNum: Number(match[1]), entry });
    }
  });

  slideFiles.sort((a, b) => a.slideNum - b.slideNum);

  const parser = new DOMParser();
  const slideBlocks = [];

  for (const slide of slideFiles) {
    const xmlStr = await slide.entry.async('string');
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
    const paragraphs = Array.from(xmlDoc.getElementsByTagName('a:p'));
    const lines = [];

    for (const pNode of paragraphs) {
      const textNodes = Array.from(pNode.getElementsByTagName('a:t'));
      const line = textNodes.map((n) => n.textContent || '').join('').trim();
      if (line) lines.push(line);
    }

    const slideBody = lines.length ? lines.join('\n') : '(Slide berisi visual atau diagram)';
    slideBlocks.push(`[Slide ${slide.slideNum}]\n${slideBody}`);
  }

  const mediaImages = await extractZipMediaImages(zip, 'ppt/media/');

  return {
    extractedText: slideBlocks.join('\n\n') || 'Presentasi tidak memiliki teks yang dapat dibaca langsung.',
    mediaImages
  };
}

async function extractPdfLightText(file) {
  // Ekstraksi ringan opsional untuk pencarian lokal & cadangan saat backup JSON tanpa biner besar
  if (!window.pdfjsLib) return '';
  try {
    configurePdfWorker();
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const maxPages = Math.min(pdf.numPages, 35);
    const pages = [];

    for (let i = 1; i <= maxPages; i += 1) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map((item) => item.str || '').join(' ').replace(/\s+/g, ' ').trim();
      if (text) {
        pages.push(`[Hal. ${i}] ${text}`);
      }
    }
    return pages.join('\n\n');
  } catch {
    return '';
  }
}

export async function parseUploadedFile(file, customTitle = '') {
  if (!file) {
    throw new Error('Pilih berkas materi terlebih dahulu.');
  }

  const category = detectFileCategory(file);
  if (category === 'unsupported') {
    throw new Error(`Format berkas tidak didukung. Gunakan: ${SUPPORTED_EXT.join(', ').toUpperCase()}.`);
  }

  const cleanDefaultTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  const title = (customTitle || '').trim() || cleanDefaultTitle || file.name;

  const baseDoc = {
    title,
    fileName: file.name,
    mimeType: file.type || inferMimeFromExt(getFileExtension(file.name)),
    fileType: category,
    fileSize: file.size,
    fileBlob: file,
    extractedText: '',
    mediaImages: [],
    geminiFileUri: null,
    geminiFileExpiry: 0
  };

  if (category === 'pdf') {
    baseDoc.mimeType = 'application/pdf';
    baseDoc.extractedText = await extractPdfLightText(file);
    return baseDoc;
  }

  if (category === 'image') {
    const compressed = await compressImageBlob(file, 2048, 0.9);
    baseDoc.mimeType = compressed.mimeType;
    baseDoc.mediaImages = [
      {
        name: file.name,
        mimeType: compressed.mimeType,
        base64: compressed.base64
      }
    ];
    return baseDoc;
  }

  if (category === 'docx') {
    const parsed = await parseDocx(file);
    baseDoc.extractedText = parsed.extractedText;
    baseDoc.mediaImages = parsed.mediaImages;
    return baseDoc;
  }

  if (category === 'pptx') {
    const parsed = await parsePptx(file);
    baseDoc.extractedText = parsed.extractedText;
    baseDoc.mediaImages = parsed.mediaImages;
    return baseDoc;
  }

  // TXT / MD / CSV
  const textContent = await file.text();
  if (!textContent.trim()) {
    throw new Error('Berkas teks kosong dan tidak memiliki materi untuk diproses.');
  }
  baseDoc.extractedText = textContent.trim();
  return baseDoc;
}

function inferMimeFromExt(ext) {
  const map = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv'
  };
  return map[ext] || 'application/octet-stream';
}

export async function prepareImageForChat(file) {
  if (!file || !file.type.startsWith('image/')) {
    throw new Error('Lampiran chat hanya menerima berkas gambar (PNG, JPG, WebP).');
  }
  const compressed = await compressImageBlob(file, 1600, 0.88);
  return {
    fileName: file.name,
    mimeType: compressed.mimeType,
    base64: compressed.base64,
    dataUrl: compressed.dataUrl
  };
}

/* ==========================================================================
   DOCUMENT PREVIEW RENDERER (WITH RESOURCE CLEANUP)
   ========================================================================== */

export function revokePreviewUrls() {
  for (const url of activeObjectUrls) {
    URL.revokeObjectURL(url);
  }
  activeObjectUrls.clear();
  currentPdfDoc = null;
  currentPdfPage = 1;
}

async function renderCurrentPdfPage(canvas, indicatorEl) {
  if (!currentPdfDoc) return;
  const page = await currentPdfDoc.getPage(currentPdfPage);
  const viewport = page.getViewport({ scale: 1.35 });
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;
  if (indicatorEl) {
    indicatorEl.textContent = `${currentPdfPage} / ${currentPdfDoc.numPages}`;
  }
}

export async function renderDocumentPreview(doc, containerEl, pdfControlsEl, indicatorEl) {
  revokePreviewUrls();
  containerEl.innerHTML = '';
  pdfControlsEl.hidden = true;

  if (!doc) return;

  if (doc.fileType === 'image') {
    let imgSrc = '';
    if (doc.fileBlob instanceof Blob) {
      imgSrc = URL.createObjectURL(doc.fileBlob);
      activeObjectUrls.add(imgSrc);
    } else if (doc.mediaImages && doc.mediaImages[0]) {
      imgSrc = `data:${doc.mediaImages[0].mimeType};base64,${doc.mediaImages[0].base64}`;
    }

    if (imgSrc) {
      const img = document.createElement('img');
      img.src = imgSrc;
      img.alt = `Pratinjau gambar ${doc.title}`;
      img.className = 'preview-media-img';
      containerEl.appendChild(img);
      return;
    }
  }

  if (doc.fileType === 'pdf' && doc.fileBlob instanceof Blob && window.pdfjsLib) {
    try {
      configurePdfWorker();
      const buffer = await doc.fileBlob.arrayBuffer();
      currentPdfDoc = await window.pdfjsLib.getDocument({ data: buffer }).promise;
      currentPdfPage = 1;

      const canvas = document.createElement('canvas');
      canvas.className = 'preview-pdf-canvas';
      canvas.id = 'activePdfPreviewCanvas';
      containerEl.appendChild(canvas);

      pdfControlsEl.hidden = false;
      await renderCurrentPdfPage(canvas, indicatorEl);
      return;
    } catch {
      // Jatuh ke pratinjau teks bila PDF tidak bisa dirender PDF.js
    }
  }

  const box = document.createElement('div');
  box.className = 'preview-text-box';
  if (doc.extractedText) {
    box.textContent = doc.extractedText.slice(0, 12000) + (doc.extractedText.length > 12000 ? '\n\n... (dipotong untuk pratinjau cepat)' : '');
  } else {
    box.textContent = 'Pratinjau visual berkas asli tidak tersedia pada sesi ini (misalnya dari impor cadangan JSON berkas besar), namun seluruh rangkuman dan konteks AI tetap tersimpan lengkap.';
  }
  containerEl.appendChild(box);
}

export async function stepPdfPreview(delta, indicatorEl) {
  if (!currentPdfDoc) return;
  const nextPage = currentPdfPage + delta;
  if (nextPage < 1 || nextPage > currentPdfDoc.numPages) return;
  currentPdfPage = nextPage;
  const canvas = document.getElementById('activePdfPreviewCanvas');
  if (canvas) {
    await renderCurrentPdfPage(canvas, indicatorEl);
  }
}