/* ==========================================================================
   BELAJAR KAPAN: RICH RENDERER & INTERACTIVE CITATION PARSER
   - Fix double-escaping HTML entities (&amp;, &lt;, &gt;, &quot;, &#39;)
   - Memecah multi-sitasi gabungan dalam 1 kurung menjadi tombol individual
     <button type="button" class="citation-badge is-clickable"> dengan
     data-cite-file, data-cite-page, data-cite-label, dan title presisi
   - Proteksi penuh rumus LaTeX ($...$, $$...$$, mhchem \ce{...}) & blok kode
     saat parsing Markdown + sanitasi DOMPurify
   - Auto-upgrade badge sitasi statis di enhanceRenderedContainer
   - Safe JSON Parser tahan backslash LaTeX & blok reasoning
   ========================================================================== */

const ENTITY_DECODE_MAP = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&bull;': '•',
  '&middot;': '·',
  '&ndash;': '-',
  '&mdash;': '-'
};

const FILE_EXTENSION_REGEX = /\.(?:pdf|docx?|pptx?|png|jpe?g|webp|txt|md|csv)$/i;
const PAGE_UNIT_REGEX = /\b(?:hal(?:aman)?\.?|slide|bagian|bab|halaman|p\.?|pp\.?)\s*(\d+)(?:\s*[-–—]\s*(\d+))?/i;
const PURE_PAGE_REGEX = /^(?:hal(?:aman)?\.?|slide|bagian|p\.?|pp\.?)\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/i;
const BARE_RANGE_REGEX = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/;

/* ==========================================================================
   1. ENTITY DECODER, HTML ESCAPER & NORMALIZERS
   ========================================================================== */
export function decodeHtmlEntities(input) {
  let str = String(input ?? '');
  if (!str || !str.includes('&')) return str;

  // Decode berulang maksimal 3x untuk membereskan double/triple-escaped entities (&amp;amp;)
  for (let pass = 0; pass < 3; pass += 1) {
    const prev = str;
    if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.innerHTML = str;
      str = textarea.value;
    } else {
      str = str
        .replace(/&(amp|lt|gt|quot|apos|nbsp|bull|middot|ndash|mdash|#39|#x27);/gi, (m) => {
          return ENTITY_DECODE_MAP[m.toLowerCase()] ?? m;
        })
        .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    if (str === prev || !str.includes('&')) break;
  }

  return str;
}

export function escapeHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMathForHtml(mathExpr) {
  return String(mathExpr ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function normalizeForMatch(input) {
  return decodeHtmlEntities(String(input ?? ''))
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyTopicId(text, prefix = 'section') {
  const base = normalizeForMatch(text).replace(/\s+/g, '-').slice(0, 48) || 'item';
  return `${prefix}-${base}`;
}

/* ==========================================================================
   2. SAFE JSON PARSER (TAHAN BACKSLASH LATEX & MARKDOWN FENCE)
   ========================================================================== */
export function safeJSONParse(rawText) {
  const cleaned = String(rawText ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) {
    throw new Error('Respons JSON kosong.');
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // Lanjut ke ekstraksi blok JSON dan perbaikan backslash LaTeX
  }

  const firstBrace = cleaned.indexOf('{');
  const firstBracket = cleaned.indexOf('[');
  let start = -1;
  let end = -1;

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    start = firstBrace;
    end = cleaned.lastIndexOf('}');
  } else if (firstBracket !== -1) {
    start = firstBracket;
    end = cleaned.lastIndexOf(']');
  }

  const slice = start !== -1 && end > start ? cleaned.slice(start, end + 1) : cleaned;

  try {
    return JSON.parse(slice);
  } catch {
    // Escape ulang backslash LaTeX tunggal yang tidak valid di JSON (\c, \f, \a, dll.)
    const repaired = slice
      .replace(/\\(?!["\\/bfnrtu])/g, '\\\\')
      .replace(/,\s*([}\]])/g, '$1');

    return JSON.parse(repaired);
  }
}

/* ==========================================================================
   3. CITATION PARSER & MULTI-CITATION SPLITTER
   ========================================================================== */
function normalizePageUnitLabel(rawUnit) {
  const lower = String(rawUnit || '').trim().toLowerCase();
  if (lower.startsWith('slide')) return 'Slide';
  if (lower.startsWith('bagian')) return 'Bagian';
  return 'Hal.';
}

function formatRangeText(unitLabel, startNum, endNum) {
  if (endNum && Number(endNum) > Number(startNum)) {
    return `${unitLabel} ${startNum}-${endNum}`;
  }
  return `${unitLabel} ${startNum}`;
}

function isLikelyCitationBlock(innerText) {
  const clean = decodeHtmlEntities(innerText).trim();
  if (!clean || clean.length > 260) return false;
  if (/^https?:\/\//i.test(clean)) return false;

  if (PAGE_UNIT_REGEX.test(clean)) return true;
  if (FILE_EXTENSION_REGEX.test(clean)) return true;
  if (/\.(?:pdf|docx?|pptx?|png|jpe?g|webp|txt|md)\b/i.test(clean)) return true;
  if (/^(?:gambar|dokumen|sumber|catatan|kisi-kisi)(?:\s+\d+)?$/i.test(clean)) return true;
  if (clean.includes('•') && /\d+/.test(clean)) return true;
  return false;
}

function splitFileAndPageSegment(segment) {
  const clean = segment.trim();
  // Format umum: "Nama File.pdf • Hal. 7", "Nama File.pdf | Hal. 2-3", "Nama File.pdf - Slide 5"
  const sepMatch = clean.match(/^(.+?)\s*(?:•|·|\||(?:\s[-–—]\s))\s*(.+)$/);
  if (sepMatch) {
    const left = sepMatch[1].trim();
    const right = sepMatch[2].trim();
    const pageMatch = right.match(/^(hal(?:aman)?\.?|slide|bagian|p\.?|pp\.?)\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/i);
    if (pageMatch) {
      const unit = normalizePageUnitLabel(pageMatch[1]);
      const startPage = Number.parseInt(pageMatch[2], 10);
      const endPage = pageMatch[3] ? Number.parseInt(pageMatch[3], 10) : null;
      const pageLabel = formatRangeText(unit, startPage, endPage);
      return {
        file: left,
        page: startPage,
        unit,
        label: `${left} • ${pageLabel}`
      };
    }
    if (/^(?:gambar|dokumen)$/i.test(right)) {
      return {
        file: left,
        page: 1,
        unit: 'Hal.',
        label: `${left} • ${right}`
      };
    }
  }

  // Format tanpa pemisah bullet, misal "Bab 2.pdf Hal. 4"
  const inlineMatch = clean.match(/^(.+?\.(?:pdf|docx?|pptx?|png|jpe?g|webp|txt|md))\s+(hal(?:aman)?\.?|slide|bagian|p\.?|pp\.?)\s*(\d+)(?:\s*[-–—]\s*(\d+))?$/i);
  if (inlineMatch) {
    const file = inlineMatch[1].trim();
    const unit = normalizePageUnitLabel(inlineMatch[2]);
    const startPage = Number.parseInt(inlineMatch[3], 10);
    const endPage = inlineMatch[4] ? Number.parseInt(inlineMatch[4], 10) : null;
    const pageLabel = formatRangeText(unit, startPage, endPage);
    return {
      file,
      page: startPage,
      unit,
      label: `${file} • ${pageLabel}`
    };
  }

  return null;
}

export function parseCitationEntries(rawCitation) {
  const decoded = decodeHtmlEntities(String(rawCitation ?? ''))
    .trim()
    .replace(/^\[+|\]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!decoded) return [];

  const rawSegments = decoded
    .split(/\s*[;,]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const entries = [];
  let lastFile = '';
  let lastUnit = 'Hal.';
  let pendingFileOnlyIndex = -1;

  rawSegments.forEach((seg) => {
    const combined = splitFileAndPageSegment(seg);
    if (combined) {
      entries.push({
        file: combined.file,
        page: combined.page,
        label: combined.label
      });
      lastFile = combined.file;
      lastUnit = combined.unit;
      pendingFileOnlyIndex = -1;
      return;
    }

    const purePage = seg.match(PURE_PAGE_REGEX);
    if (purePage) {
      const unitMatch = seg.match(/^(hal(?:aman)?\.?|slide|bagian|p\.?|pp\.?)/i);
      const unit = normalizePageUnitLabel(unitMatch ? unitMatch[1] : 'Hal.');
      const startPage = Number.parseInt(purePage[1], 10);
      const endPage = purePage[2] ? Number.parseInt(purePage[2], 10) : null;
      const pageLabel = formatRangeText(unit, startPage, endPage);
      lastUnit = unit;

      // Jika segmen sebelumnya hanya nama file (misal "[Modul.pdf, Hal. 4]"), gabungkan
      if (pendingFileOnlyIndex !== -1 && entries[pendingFileOnlyIndex]) {
        const target = entries[pendingFileOnlyIndex];
        target.page = startPage;
        target.label = `${target.file} • ${pageLabel}`;
        pendingFileOnlyIndex = -1;
        return;
      }

      entries.push({
        file: lastFile,
        page: startPage,
        label: lastFile ? `${lastFile} • ${pageLabel}` : pageLabel
      });
      return;
    }

    const bareRange = seg.match(BARE_RANGE_REGEX);
    if (bareRange && entries.length > 0) {
      const startPage = Number.parseInt(bareRange[1], 10);
      const endPage = bareRange[2] ? Number.parseInt(bareRange[2], 10) : null;
      const pageLabel = formatRangeText(lastUnit, startPage, endPage);
      entries.push({
        file: lastFile,
        page: startPage,
        label: lastFile ? `${lastFile} • ${pageLabel}` : pageLabel
      });
      pendingFileOnlyIndex = -1;
      return;
    }

    if (FILE_EXTENSION_REGEX.test(seg)) {
      entries.push({
        file: seg,
        page: 1,
        label: seg
      });
      lastFile = seg;
      pendingFileOnlyIndex = entries.length - 1;
      return;
    }

    if (/^(?:gambar|dokumen|sumber|catatan|kisi-kisi)(?:\s+\d+)?$/i.test(seg)) {
      const numMatch = seg.match(/(\d+)/);
      entries.push({
        file: '',
        page: numMatch ? Number.parseInt(numMatch[1], 10) : 1,
        label: seg
      });
      pendingFileOnlyIndex = -1;
      return;
    }

    // Fallback aman bila ada angka halaman di dalam potongan teks bebas
    const loosePage = seg.match(PAGE_UNIT_REGEX);
    const extractedPage = loosePage ? Number.parseInt(loosePage[1], 10) : 1;
    entries.push({
      file: lastFile,
      page: extractedPage,
      label: seg
    });
    pendingFileOnlyIndex = -1;
  });

  // Deduplikasi entri identik sambil mempertahankan urutan
  const seen = new Set();
  return entries.filter((entry) => {
    const key = `${entry.file.toLowerCase()}|${entry.page}|${entry.label.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildCitationButtonHtml(entry) {
  const cleanFile = decodeHtmlEntities(entry.file || '').trim();
  const cleanLabel = decodeHtmlEntities(entry.label || '').trim();
  const pageNum = Number.isFinite(entry.page) && entry.page >= 1 ? String(entry.page) : '1';
  const titleText = cleanFile
    ? `Buka pratinjau ${cleanFile} halaman ${pageNum}`
    : `Buka pratinjau halaman ${pageNum}`;

  return `<button type="button" class="citation-badge is-clickable" data-cite-file="${escapeHtml(cleanFile)}" data-cite-page="${escapeHtml(pageNum)}" data-cite-label="${escapeHtml(cleanLabel)}" title="${escapeHtml(titleText)}">${escapeHtml(cleanLabel)}</button>`;
}

export function renderCitationBadgesHtml(rawCitation) {
  const entries = parseCitationEntries(rawCitation);
  if (!entries.length) return '';
  if (entries.length === 1) {
    return buildCitationButtonHtml(entries[0]);
  }
  return `<span class="citation-group">${entries.map(buildCitationButtonHtml).join('')}</span>`;
}

/* ==========================================================================
   4. MARKDOWN + LATEX + INTERACTIVE CITATION FRAGMENT BUILDER
   ========================================================================== */
export function createRichFragmentHtml(markdownText) {
  const raw = String(markdownText ?? '');
  if (!raw.trim()) return '';

  const codePlaceholders = [];
  const mathPlaceholders = [];
  const citationPlaceholders = [];

  const stashCode = (match) => {
    const token = `@@BKCODE${codePlaceholders.length}@@`;
    codePlaceholders.push(match);
    return token;
  };

  const stashMath = (match) => {
    const token = `@@BKMATH${mathPlaceholders.length}@@`;
    mathPlaceholders.push(match);
    return token;
  };

  const stashCitation = (htmlStr) => {
    const token = `@@BKCITE${citationPlaceholders.length}@@`;
    citationPlaceholders.push(htmlStr);
    return token;
  };

  // 1) Lindungi fenced code block & inline code agar sitasi/math di dalam kode tidak tersentuh
  let working = raw
    .replace(/```[\s\S]*?```/g, stashCode)
    .replace(/`[^`\n]+`/g, stashCode);

  // 2) Lindungi ekspresi LaTeX blok dan inline (termasuk mhchem \ce{...}) sebelum marked.parse
  working = working
    .replace(/\$\$[\s\S]*?\$\$/g, stashMath)
    .replace(/\\\[[\s\S]*?\\\]/g, stashMath)
    .replace(/\\\([\s\S]*?\\\)/g, stashMath)
    .replace(/(^|[^\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (full, prefix, body) => {
      return `${prefix}${stashMath(`$${body}$`)}`;
    });

  // 3) Konversi sitasi kurung siku [...] (bukan tautan markdown [...](...)) ke tombol interaktif
  working = working.replace(/\[([^\[\]\n]{2,260})\](?!\()/g, (fullMatch, inner) => {
    if (!isLikelyCitationBlock(inner)) return fullMatch;
    const html = renderCitationBadgesHtml(inner);
    return html ? stashCitation(html) : fullMatch;
  });

  // 4) Kembalikan blok kode sebelum parsing Markdown agar marked merender <pre><code> normal
  working = working.replace(/@@BKCODE(\d+)@@/g, (_, idx) => codePlaceholders[Number(idx)] ?? '');

  // 5) Render Markdown dengan marked.js (fallback aman jika CDN belum siap)
  let html = '';
  if (typeof window !== 'undefined' && window.marked && typeof window.marked.parse === 'function') {
    html = window.marked.parse(working, {
      gfm: true,
      breaks: true
    });
  } else {
    html = `<p>${escapeHtml(working).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;
  }

  // 6) Sanitasi HTML dengan DOMPurify
  if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
    html = window.DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      ADD_TAGS: ['button'],
      ADD_ATTR: ['type', 'title', 'aria-label', 'data-cite-file', 'data-cite-page', 'data-cite-label']
    });
  }

  // 7) Kembalikan ekspresi LaTeX dengan escape karakter < > & agar DOM tidak memotong simbol relasi/panah
  html = html.replace(/@@BKMATH(\d+)@@/g, (_, idx) => {
    const expr = mathPlaceholders[Number(idx)] ?? '';
    return escapeMathForHtml(expr);
  });

  // 8) Kembalikan tombol sitasi interaktif (sudah 100% ter-escape via escapeHtml)
  html = html.replace(/@@BKCITE(\d+)@@/g, (_, idx) => citationPlaceholders[Number(idx)] ?? '');

  return html;
}

/* ==========================================================================
   5. POST-RENDER ENHANCER (UPGRADE STATIC BADGES + KATEX + HIGHLIGHT.JS)
   ========================================================================== */
function upgradeStaticCitationBadges(container) {
  if (!container) return;
  const staticBadges = Array.from(container.querySelectorAll('.citation-badge:not(.is-clickable)'));
  staticBadges.forEach((el) => {
    const rawText = el.textContent || '';
    const html = renderCitationBadgesHtml(rawText);
    if (!html) return;
    const template = document.createElement('template');
    template.innerHTML = html;
    el.replaceWith(template.content);
  });
}

export function enhanceRenderedContainer(container) {
  if (!container) return;

  // 1) Pastikan seluruh badge sitasi (termasuk dari card rangkuman, kuis, & flashcard) interaktif & bebas &amp;
  upgradeStaticCitationBadges(container);

  // 2) Render KaTeX + mhchem untuk seluruh rumus Matematika, Fisika, & Kimia
  if (typeof window !== 'undefined' && typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(container, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false }
        ],
        throwOnError: false,
        strict: false,
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'button']
      });
    } catch {
      // Abaikan error rumus tunggal agar sisa halaman tetap tampil bersih
    }
  }

  // 3) Syntax highlighting pada blok kode pemrograman
  if (typeof window !== 'undefined' && window.hljs && typeof window.hljs.highlightElement === 'function') {
    container.querySelectorAll('pre code:not([data-highlighted="yes"])').forEach((block) => {
      try {
        window.hljs.highlightElement(block);
      } catch {
        // Abaikan bila bahasa kode tidak dikenali
      }
    });
  }

  // 4) Amankan tautan eksternal agar terbuka di tab baru
  container.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    }
  });
}
