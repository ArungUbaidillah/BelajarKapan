/* ==========================================================================
   BELAJAR KAPAN: NATIVE MULTIMODAL GEMINI FILE PARSER
   - PDF <= 14 MB: Siap dikirim langsung sebagai inlineData application/pdf
     ke Gemini API (100% akurat untuk PDF teks, ekspor Canva, scan, tabel,
     grafik, dan rumus Matematika/Fisika/Kimia) tanpa pernah diblokir jika
     teks PDF.js kosong.
   - Non-blocking PDF.js 3.11.174 (cMapUrl + standardFontDataUrl + Y/X sort)
     sebagai cadangan teks cepat & fallback aman untuk PDF > 14 MB.
   - Gambar (PNG/JPG/WEBP): Resize & kompres JPEG via canvas (maks 1600px,
     kualitas 0.85) siap inlineData image/jpeg.
   - DOCX via Mammoth.js & PPTX via JSZip ([Slide X]) + TXT/MD/CSV.
   - Base64 tidak pernah disimpan ke Cloud Firestore (hanya dibaca on-demand
     dari Blob lokal di IndexedDB belajar_kapan_local_blobs).
   ========================================================================== */

export const PDFJS_VERSION = '3.11.174';
export const PDF_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.js`;
export const PDF_CMAP_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/cmaps/`;
export const PDF_STANDARD_FONTS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/standard_fonts/`;

export const MAX_NATIVE_PDF_BYTES = 14 * 1024 * 1024; // 14 MB batas aman payload inlineData (< 20 MB limit)
const MAX_PDF_TEXT_PAGES = 160;
const VISUAL_PDF_CHARS_THRESHOLD = 80;
const MAX_IMAGE_BASE64_BYTES = 3.6 * 1024 * 1024;

export function formatFileSize(bytes) {
  const num = Number(bytes || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      const commaIdx = res.indexOf(',');
      resolve(commaIdx !== -1 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Gagal membaca berkas biner ke base64.'));
    reader.readAsDataURL(blob);
  });
}

function getFileExtension(fileName) {
  const parts = String(fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

function stripExtension(fileName) {
  return String(fileName || 'Dokumen').replace(/\.[^.]+$/, '').trim() || 'Dokumen';
}

export function ensurePdfJsWorker() {
  if (typeof window !== 'undefined' && window.pdfjsLib && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
  }
}

export function openPdfDocumentWithCMap(arrayBuffer) {
  ensurePdfJsWorker();
  return window.pdfjsLib.getDocument({
    data: arrayBuffer,
    cMapUrl: PDF_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDF_STANDARD_FONTS_URL
  }).promise;
}

/* ==========================================================================
   IMAGE RESIZE & JPEG COMPRESSOR (MAX 1600PX, QUALITY 0.85 FOR GEMINI)
   ========================================================================== */
function loadImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Gagal memuat gambar untuk diproses.'));
    };
    img.src = url;
  });
}

export async function compressImageBlobToJpeg(blob, maxDimension = 1600, quality = 0.85) {
  const img = await loadImageFromBlob(blob);
  let targetWidth = img.naturalWidth || img.width || 1200;
  let targetHeight = img.naturalHeight || img.height || 900;

  const longestSide = Math.max(targetWidth, targetHeight);
  if (longestSide > maxDimension) {
    const ratio = maxDimension / longestSide;
    targetWidth = Math.round(targetWidth * ratio);
    targetHeight = Math.round(targetHeight * ratio);
  }

  let currentQuality = quality;
  let base64 = '';

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, targetWidth);
    canvas.height = Math.max(1, targetHeight);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const dataUrl = canvas.toDataURL('image/jpeg', currentQuality);
    base64 = dataUrl.split(',')[1] || '';

    if (base64.length <= MAX_IMAGE_BASE64_BYTES) {
      break;
    }
    targetWidth = Math.round(targetWidth * 0.82);
    targetHeight = Math.round(targetHeight * 0.82);
    currentQuality = Math.max(0.6, currentQuality - 0.08);
  }

  return {
    mimeType: 'image/jpeg',
    base64,
    width: targetWidth,
    height: targetHeight
  };
}

/* ==========================================================================
   ON-DEMAND NATIVE MULTIMODAL PART BUILDER (NEVER STORED IN FIRESTORE)
   ========================================================================== */
export async function prepareNativeMultimodalPart(docOrFile) {
  if (!docOrFile) return null;

  const blob = docOrFile instanceof Blob
    ? docOrFile
    : docOrFile.fileBlob instanceof Blob
      ? docOrFile.fileBlob
      : null;

  if (!blob) return null;

  const fileType = docOrFile instanceof Blob
    ? blob.type === 'application/pdf'
      ? 'pdf'
      : blob.type.startsWith('image/')
        ? 'image'
        : 'other'
    : docOrFile.fileType;

  if (fileType === 'pdf') {
    if (blob.size > MAX_NATIVE_PDF_BYTES) {
      return null; // > 14 MB: gunakan fallback teks terstruktur PDF.js
    }
    const base64 = await blobToBase64(blob);
    if (!base64) return null;
    return {
      inlineData: {
        mimeType: 'application/pdf',
        data: base64
      }
    };
  }

  if (fileType === 'image') {
    const compressed = await compressImageBlobToJpeg(blob, 1600, 0.85);
    if (!compressed.base64) return null;
    return {
      inlineData: {
        mimeType: 'image/jpeg',
        data: compressed.base64
      }
    };
  }

  return null;
}

/* ==========================================================================
   NON-BLOCKING PDF.JS LAYOUT-AWARE TEXT EXTRACTOR (Y/X SORT + CMAP)
   ========================================================================== */
function extractSortedLinesFromTextContent(textContent) {
  const items = (textContent?.items || [])
    .filter((item) => typeof item?.str === 'string' && item.str.trim().length > 0)
    .map((item) => {
      const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
      return {
        str: item.str,
        x: Number(tr[4] || 0),
        y: Number(tr[5] || 0)
      };
    });

  if (!items.length) return '';

  // Kelompokkan item ke baris berdasarkan toleransi vertikal <= 4.5px (atas ke bawah)
  items.sort((a, b) => {
    if (Math.abs(b.y - a.y) > 4.5) return b.y - a.y;
    return a.x - b.x;
  });

  const rows = [];
  items.forEach((item) => {
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(lastRow.y - item.y) <= 4.5) {
      lastRow.items.push(item);
    } else {
      rows.push({ y: item.y, items: [item] });
    }
  });

  return rows
    .map((row) => {
      row.items.sort((a, b) => a.x - b.x);
      return row.items
        .map((it) => it.str.trim())
        .filter(Boolean)
        .join(' ')
        .replace(/[ \t]+/g, ' ')
        .trim();
    })
    .filter(Boolean)
    .join('\n');
}

export async function extractPdfTextWithLayout(blobOrFile) {
  if (typeof window === 'undefined' || !window.pdfjsLib) {
    return { extractedText: '', pageCount: 1, avgCharsPerPage: 0 };
  }

  const arrayBuffer = await blobOrFile.arrayBuffer();
  const pdf = await openPdfDocumentWithCMap(arrayBuffer);
  const totalPages = pdf.numPages || 1;
  const pagesToRead = Math.min(totalPages, MAX_PDF_TEXT_PAGES);

  const pageBlocks = [];
  let totalChars = 0;

  for (let pageNum = 1; pageNum <= pagesToRead; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageText = extractSortedLinesFromTextContent(textContent);
    totalChars += pageText.length;

    if (pageText) {
      pageBlocks.push(`[Hal. ${pageNum}]\n${pageText}`);
    }
  }

  return {
    extractedText: pageBlocks.join('\n\n').trim(),
    pageCount: totalPages,
    avgCharsPerPage: Math.round(totalChars / Math.max(1, pagesToRead))
  };
}

export async function renderPdfPagesToJpeg(blob, options = {}) {
  const { maxPages = 12, maxWidth = 1400, quality = 0.82 } = options;
  if (typeof window === 'undefined' || !window.pdfjsLib) return [];

  const arrayBuffer = await blob.arrayBuffer();
  const pdf = await openPdfDocumentWithCMap(arrayBuffer);
  const pageLimit = Math.min(pdf.numPages, maxPages);
  const rendered = [];

  for (let pageNum = 1; pageNum <= pageLimit; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(2.0, maxWidth / Math.max(1, baseViewport.width));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.split(',')[1] || '';

    if (base64) {
      rendered.push({
        pageNumber: pageNum,
        label: `Hal. ${pageNum}`,
        mimeType: 'image/jpeg',
        base64
      });
    }
  }

  return rendered;
}

async function parsePdfFile(file) {
  const isOversizedPdf = file.size > MAX_NATIVE_PDF_BYTES;
  let extractedText = '';
  let pageCount = 1;
  let avgCharsPerPage = 0;

  // Non-blocking: kegagalan atau teks kosong pada PDF.js TIDAK PERNAH memblokir PDF <= 14 MB
  try {
    const res = await extractPdfTextWithLayout(file);
    extractedText = res.extractedText;
    pageCount = res.pageCount;
    avgCharsPerPage = res.avgCharsPerPage;
  } catch {
    extractedText = '';
    pageCount = 1;
    avgCharsPerPage = 0;
  }

  const isVisualPdf = !isOversizedPdf && (extractedText.length < 40 || avgCharsPerPage < VISUAL_PDF_CHARS_THRESHOLD);

  if (isOversizedPdf && !extractedText) {
    throw new Error(
      `Ukuran PDF (${formatFileSize(file.size)}) melebihi batas 14 MB untuk pembacaan visual langsung dan tidak memiliki teks yang dapat dipilih. Kompres PDF di bawah 14 MB lalu unggah kembali.`
    );
  }

  return {
    extractedText,
    pageCount,
    avgCharsPerPage,
    isVisualPdf,
    isOversizedPdf,
    supportsNativeMultimodal: !isOversizedPdf
  };
}

/* ==========================================================================
   DOCX (MAMMOTH) & PPTX (JSZIP) EXTRACTORS
   ========================================================================== */
async function parseDocxFile(file) {
  if (typeof window === 'undefined' || !window.mammoth) {
    throw new Error('Pustaka pembaca Word (Mammoth.js) belum siap. Segarkan halaman lalu coba lagi.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const result = await window.mammoth.extractRawText({ arrayBuffer });
  const rawText = String(result?.value || '').replace(/\r\n/g, '\n').trim();

  if (!rawText) {
    return { extractedText: '', pageCount: 1 };
  }

  const paragraphs = rawText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const sections = [];
  let currentChunk = [];
  let currentLen = 0;
  let sectionNo = 1;

  paragraphs.forEach((p) => {
    if (currentLen + p.length > 2600 && currentChunk.length > 0) {
      sections.push(`[Bagian ${sectionNo}]\n${currentChunk.join('\n\n')}`);
      sectionNo += 1;
      currentChunk = [p];
      currentLen = p.length;
    } else {
      currentChunk.push(p);
      currentLen += p.length;
    }
  });
  if (currentChunk.length > 0) {
    sections.push(`[Bagian ${sectionNo}]\n${currentChunk.join('\n\n')}`);
  }

  return {
    extractedText: sections.join('\n\n'),
    pageCount: sections.length
  };
}

async function parsePptxFile(file) {
  if (typeof window === 'undefined' || !window.JSZip) {
    throw new Error('Pustaka pembaca PowerPoint (JSZip) belum siap. Segarkan halaman lalu coba lagi.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const zip = await window.JSZip.loadAsync(arrayBuffer);

  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const numA = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const numB = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return numA - numB;
    });

  const parser = new DOMParser();
  const slideBlocks = [];

  for (let i = 0; i < slideFiles.length; i += 1) {
    const xmlStr = await zip.files[slideFiles[i]].async('string');
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
    const paragraphs = Array.from(xmlDoc.getElementsByTagName('a:p'));
    const lines = [];

    paragraphs.forEach((pNode) => {
      const textNodes = Array.from(pNode.getElementsByTagName('a:t'));
      const line = textNodes.map((n) => n.textContent || '').join('').trim();
      if (line) lines.push(line);
    });

    if (lines.length) {
      slideBlocks.push(`[Slide ${i + 1}]\n${lines.join('\n')}`);
    }
  }

  return {
    extractedText: slideBlocks.join('\n\n').trim(),
    pageCount: slideFiles.length || 1
  };
}

/* ==========================================================================
   MAIN UNIFIED FILE PARSER ENTRYPOINT
   ========================================================================== */
export async function parseUploadedFile(file, customTitle = '') {
  if (!file) {
    throw new Error('Berkas tidak ditemukan.');
  }

  const ext = getFileExtension(file.name);
  const title = String(customTitle || '').trim() || stripExtension(file.name);
  const mime = file.type || '';

  let fileType = 'text';
  if (ext === 'pdf' || mime === 'application/pdf') fileType = 'pdf';
  else if (ext === 'docx' || mime.includes('wordprocessingml')) fileType = 'docx';
  else if (ext === 'pptx' || mime.includes('presentationml')) fileType = 'pptx';
  else if (['png', 'jpg', 'jpeg', 'webp'].includes(ext) || mime.startsWith('image/')) fileType = 'image';
  else if (['txt', 'md', 'csv'].includes(ext) || mime.startsWith('text/')) fileType = 'text';
  else {
    throw new Error(`Format ".${ext || 'tidak dikenal'}" belum didukung. Gunakan PDF, DOCX, PPTX, PNG/JPG, atau TXT/MD.`);
  }

  let extractedText = '';
  let pageCount = 1;
  let isVisualPdf = false;
  let isOversizedPdf = false;
  let supportsNativeMultimodal = false;

  if (fileType === 'pdf') {
    const res = await parsePdfFile(file);
    extractedText = res.extractedText;
    pageCount = res.pageCount;
    isVisualPdf = res.isVisualPdf;
    isOversizedPdf = res.isOversizedPdf;
    supportsNativeMultimodal = res.supportsNativeMultimodal;
  } else if (fileType === 'docx') {
    const res = await parseDocxFile(file);
    extractedText = res.extractedText;
    pageCount = res.pageCount;
  } else if (fileType === 'pptx') {
    const res = await parsePptxFile(file);
    extractedText = res.extractedText;
    pageCount = res.pageCount;
  } else if (fileType === 'image') {
    // Pastikan gambar valid saat unggah; konversi base64 dilakukan on-demand saat kirim ke Gemini
    await compressImageBlobToJpeg(file, 1600, 0.85);
    extractedText = '';
    isVisualPdf = true;
    supportsNativeMultimodal = true;
  } else {
    extractedText = (await file.text()).trim();
  }

  return {
    title,
    fileName: file.name,
    fileType,
    mimeType: mime || (fileType === 'pdf' ? 'application/pdf' : fileType === 'image' ? 'image/jpeg' : 'text/plain'),
    fileSize: file.size || 0,
    pageCount,
    fileBlob: file,
    extractedText,
    isVisualPdf,
    isOversizedPdf,
    supportsNativeMultimodal
  };
}
