/* ==========================================================================
   BELAJAR KAPAN: GROQ-OPTIMIZED MULTIMODAL DOCUMENT & IMAGE PARSER
   - PDF (.pdf): PDF.js page-by-page text extraction with [Hal. X] markers
     + Auto-Vision Fallback when average text/page < 80 chars (scan/formula PDF)
     rendering compressed JPEG pages (maxWidth 1400px, quality 0.8)
   - Images (.png/.jpg/.jpeg/.webp): Auto canvas resize & JPEG compression
     (< 3 MB base64 safe for Groq Vision API)
   - DOCX (.docx): Mammoth clean text extraction with [Bagian X] markers
   - PPTX (.pptx): JSZip ordered slide XML extraction with [Slide X] markers
   - TXT / MD / CSV: Direct UTF-8 reading
   ========================================================================== */

const PDF_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
const MAX_PDF_TEXT_PAGES = 120;
const MAX_PDF_VISION_PAGES = 16;   // Batas wajar halaman PDF scan untuk ekstraksi Vision bertahap (4 gambar/request)
const SCAN_CHARS_PER_PAGE_THRESHOLD = 80;
const MAX_IMAGE_BASE64_BYTES = 2.8 * 1024 * 1024; // Margin aman di bawah 3 MB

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
    reader.onerror = () => reject(new Error('Gagal membaca berkas biner.'));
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

function ensurePdfJsWorker() {
  if (typeof window !== 'undefined' && window.pdfjsLib && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
  }
}

/* ==========================================================================
   IMAGE COMPRESSOR VIA CANVAS (GUARANTEED < 3 MB BASE64 FOR GROQ VISION)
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
      reject(new Error('Gagal memuat gambar untuk kompresi.'));
    };
    img.src = url;
  });
}

export async function compressImageBlobToJpeg(blob, maxWidth = 1400, quality = 0.82) {
  const img = await loadImageFromBlob(blob);
  let targetWidth = img.naturalWidth || img.width || 1200;
  let targetHeight = img.naturalHeight || img.height || 900;

  if (targetWidth > maxWidth) {
    const ratio = maxWidth / targetWidth;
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
    targetWidth = Math.round(targetWidth * 0.8);
    targetHeight = Math.round(targetHeight * 0.8);
    currentQuality = Math.max(0.55, currentQuality - 0.1);
  }

  return {
    mimeType: 'image/jpeg',
    base64,
    width: targetWidth,
    height: targetHeight
  };
}

/* ==========================================================================
   PDF.JS HYBRID EXTRACTOR (TEXT + AUTO-VISION CANVAS JPEG FOR SCANS)
   ========================================================================== */
export async function renderPdfPagesToJpeg(blob, options = {}) {
  const {
    maxPages = MAX_PDF_VISION_PAGES,
    maxWidth = 1400,
    quality = 0.8
  } = options;

  if (typeof window === 'undefined' || !window.pdfjsLib) {
    return [];
  }
  ensurePdfJsWorker();

  const arrayBuffer = await blob.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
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
  if (typeof window === 'undefined' || !window.pdfjsLib) {
    throw new Error('Pustaka PDF.js belum siap dimuat. Segarkan halaman lalu coba unggah kembali.');
  }
  ensurePdfJsWorker();

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const totalPages = pdf.numPages;
  const pagesToRead = Math.min(totalPages, MAX_PDF_TEXT_PAGES);

  const pageBlocks = [];
  let totalRawChars = 0;

  for (let pageNum = 1; pageNum <= pagesToRead; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const lines = [];
    let currentLine = '';
    let lastY = null;

    textContent.items.forEach((item) => {
      const str = String(item.str || '');
      if (!str) return;
      const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 5) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = str;
      } else {
        currentLine += (currentLine && !currentLine.endsWith(' ') && !str.startsWith(' ') ? ' ' : '') + str;
      }
      lastY = y;
    });
    if (currentLine.trim()) lines.push(currentLine.trim());

    const pageText = lines.join('\n').replace(/[ \t]+/g, ' ').trim();
    totalRawChars += pageText.length;

    if (pageText) {
      pageBlocks.push(`[Hal. ${pageNum}]\n${pageText}`);
    }
  }

  const avgCharsPerPage = totalRawChars / Math.max(1, pagesToRead);
  const extractedText = pageBlocks.join('\n\n').trim();
  const needsVisionExtraction = avgCharsPerPage < SCAN_CHARS_PER_PAGE_THRESHOLD;

  let visionPages = [];
  if (needsVisionExtraction) {
    visionPages = await renderPdfPagesToJpeg(file, {
      maxPages: MAX_PDF_VISION_PAGES,
      maxWidth: 1400,
      quality: 0.8
    });
  }

  return {
    extractedText,
    pageCount: totalPages,
    avgCharsPerPage: Math.round(avgCharsPerPage),
    needsVisionExtraction,
    mediaImages: visionPages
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
    return { extractedText: '', mediaImages: [] };
  }

  // Bagi paragraf panjang ke penanda [Bagian X] agar sitasi tetap presisi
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
    mediaImages: []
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
    pageCount: slideFiles.length,
    mediaImages: []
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
  let mediaImages = [];
  let needsVisionExtraction = false;
  let pageCount = 1;

  if (fileType === 'pdf') {
    const res = await parsePdfFile(file);
    extractedText = res.extractedText;
    mediaImages = res.mediaImages;
    needsVisionExtraction = res.needsVisionExtraction;
    pageCount = res.pageCount || 1;
  } else if (fileType === 'docx') {
    const res = await parseDocxFile(file);
    extractedText = res.extractedText;
    mediaImages = res.mediaImages;
  } else if (fileType === 'pptx') {
    const res = await parsePptxFile(file);
    extractedText = res.extractedText;
    mediaImages = res.mediaImages;
    pageCount = res.pageCount || 1;
  } else if (fileType === 'image') {
    const compressed = await compressImageBlobToJpeg(file, 1400, 0.82);
    mediaImages = [
      {
        pageNumber: 1,
        label: 'Gambar',
        mimeType: compressed.mimeType,
        base64: compressed.base64
      }
    ];
    needsVisionExtraction = true;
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
    needsVisionExtraction,
    mediaImages
  };
}
