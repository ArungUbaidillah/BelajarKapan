/* ==========================================================================
   BELAJAR KAPAN: RICH ACADEMIC RENDERER
   Markdown (Marked + DOMPurify), KaTeX + mhchem, Highlight.js,
   Cross-Document Citation Badges & Deterministic Topic Anchor Helpers
   ========================================================================== */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeForMatch(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyTopicId(text, prefix = 'concept') {
  const norm = normalizeForMatch(text).replace(/\s+/g, '-').slice(0, 48);
  return `${prefix}-${norm || 'item'}`;
}

export function safeJSONParse(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Respons JSON kosong.');

  // Strip optional markdown code fences
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : text;

  try {
    return JSON.parse(candidate);
  } catch {
    const startObj = candidate.indexOf('{');
    const endObj = candidate.lastIndexOf('}');
    if (startObj !== -1 && endObj > startObj) {
      const sliced = candidate.slice(startObj, endObj + 1);
      try {
        return JSON.parse(sliced);
      } catch {
        // Fix single LaTeX backslashes inside JSON strings
        const escaped = sliced.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
        return JSON.parse(escaped);
      }
    }
    throw new Error('Gagal mengurai struktur JSON dari AI.');
  }
}

/**
 * Mengubah penanda sitasi dokumen dan lintas dokumen seperti:
 * [Hal. 4], [Slide 2], [Bagian 3], [Gambar], [Bab 2 VOC.pdf • Hal. 4], [Catatan Kelas.jpg]
 * menjadi elemen badge HTML tanpa merusak ekspresi LaTeX ($...$).
 */
export function renderCitationBadgesHtml(htmlString) {
  const source = String(htmlString || '');
  // Lindungi tag HTML & blok kode agar hanya memproses teks biasa
  return source.replace(
    /\[((?:Hal\.|Halaman|Slide|Bagian|Gambar|Dokumen|Bab|Tabel|Lampiran|Catatan)[^\]]{0,90}|[^\]]{2,80}\.(?:pdf|docx|pptx|jpg|jpeg|png|webp|txt|md)(?:\s*[•|,-]\s*[^\]]{1,40})?)\]/gi,
    (fullMatch, inner) => {
      const clean = inner.trim();
      if (!clean || clean.includes('<') || clean.includes('>') || clean.includes('$')) {
        return fullMatch;
      }
      return `<span class="citation-badge">${escapeHtml(clean)}</span>`;
    }
  );
}

/**
 * Melindungi blok LaTeX ($...$ dan $$...$$) sebelum di-parse Marked.js
 * agar karakter underscore (_) atau asterisk (*) di dalam rumus tidak dirusak menjadi italic Markdown.
 */
function protectMathBlocks(markdownText) {
  const mathTokens = [];
  let text = String(markdownText || '');

  // Normalize \[...\] and \(...\) to $$...$$ and $...$
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_, expr) => `$$${expr}$$`);
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_, expr) => `$${expr}$`);

  // Protect display math $$...$$
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (match) => {
    const idx = mathTokens.length;
    mathTokens.push(match);
    return `@@MATHBLOCK${idx}@@`;
  });

  // Protect inline math $...$
  text = text.replace(/\$([^\n$]+?)\$/g, (match) => {
    const idx = mathTokens.length;
    mathTokens.push(match);
    return `@@MATHINLINE${idx}@@`;
  });

  return { text, mathTokens };
}

function restoreMathBlocks(htmlString, mathTokens) {
  return String(htmlString || '').replace(/@@MATH(?:BLOCK|INLINE)(\d+)@@/g, (_, idxStr) => {
    const token = mathTokens[Number(idxStr)];
    return token !== undefined ? escapeHtml(token) : '';
  });
}

export function createRichFragmentHtml(rawMarkdown) {
  const input = String(rawMarkdown ?? '').trim();
  if (!input) return '';

  const { text: protectedMd, mathTokens } = protectMathBlocks(input);

  let html = '';
  if (typeof window !== 'undefined' && window.marked && typeof window.marked.parse === 'function') {
    html = window.marked.parse(protectedMd, {
      breaks: true,
      gfm: true
    });
  } else {
    html = escapeHtml(protectedMd).replace(/\n/g, '<br>');
  }

  html = renderCitationBadgesHtml(html);

  if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
    html = window.DOMPurify.sanitize(html, {
      ADD_ATTR: ['class', 'target', 'rel']
    });
  }

  return restoreMathBlocks(html, mathTokens);
}

export function enhanceRenderedContainer(containerEl) {
  if (!containerEl) return;

  // Render KaTeX + mhchem formulas
  if (typeof window !== 'undefined' && typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(containerEl, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false }
        ],
        throwOnError: false,
        strict: 'ignore'
      });
    } catch {
      // Abaikan jika ada ekspresi parsial agar UI tetap berjalan mulus
    }
  }

  // Highlight code blocks via Highlight.js
  if (typeof window !== 'undefined' && window.hljs && typeof window.hljs.highlightElement === 'function') {
    containerEl.querySelectorAll('pre code').forEach((block) => {
      if (!block.dataset.highlighted) {
        try {
          window.hljs.highlightElement(block);
        } catch {
          // Abaikan error bahasa kode tak dikenal
        }
      }
    });
  }
}
