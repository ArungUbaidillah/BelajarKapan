/* ==========================================================================
   ANTI-BUG MARKDOWN + LATEX/MHCHEM + DOMPURIFY + HIGHLIGHT.JS + CITATIONS
   ========================================================================== */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Melindungi blok kode dan ekspresi LaTeX sebelum diparsing Marked.js
 * agar karakter _ (subscript) dan * (perkalian) di rumus tidak rusak oleh Markdown.
 */
function protectMathAndRenderMarkdown(markdownText) {
  const input = String(markdownText ?? '');
  if (!input.trim()) return '';

  const codeBlocks = [];
  const mathTokens = [];

  // 1. Amankan fenced code blocks dan inline code agar tanda $ dalam kode tidak dianggap LaTeX
  let text = input.replace(/```[\s\S]*?```/g, (match) => {
    const idx = codeBlocks.push(match) - 1;
    return `@@AKSARA_CODE_${idx}@@`;
  });

  text = text.replace(/`[^`\n]+`/g, (match) => {
    const idx = codeBlocks.push(match) - 1;
    return `@@AKSARA_CODE_${idx}@@`;
  });

  // 2. Amankan display math: $$...$$ dan \[...\]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (match) => {
    const idx = mathTokens.push(match) - 1;
    return `@@AKSARA_MATH_${idx}@@`;
  });

  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (match) => {
    const idx = mathTokens.push(match) - 1;
    return `@@AKSARA_MATH_${idx}@@`;
  });

  // 3. Amankan inline math: \(...\) dan $...$
  text = text.replace(/\\\(([\s\S]+?)\\\)/g, (match) => {
    const idx = mathTokens.push(match) - 1;
    return `@@AKSARA_MATH_${idx}@@`;
  });

  text = text.replace(/(^|[^\\])\$(?!\s)([^\n$]+?)(?<!\s)\$/g, (full, prefix, body) => {
    // Hindari angka mata uang sederhana seperti $50 atau $100
    if (/^\d[\d.,]*$/.test(body.trim())) {
      return full;
    }
    const idx = mathTokens.push(`$${body}$`) - 1;
    return `${prefix}@@AKSARA_MATH_${idx}@@`;
  });

  // 4. Kembalikan blok kode sebelum parsing Markdown
  text = text.replace(/@@AKSARA_CODE_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] ?? '');

  // 5. Parse Markdown ke HTML
  let rawHtml = '';
  if (window.marked && typeof window.marked.parse === 'function') {
    rawHtml = window.marked.parse(text, { gfm: true, breaks: true });
  } else {
    rawHtml = `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
  }

  // 6. Sanitasi HTML dengan DOMPurify
  const safeHtml = window.DOMPurify
    ? window.DOMPurify.sanitize(rawHtml, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed']
      })
    : rawHtml;

  // 7. Kembalikan token LaTeX dengan escapeHtml agar < dan > pada pertidaksamaan tetap aman
  const htmlWithMath = safeHtml.replace(/@@AKSARA_MATH_(\d+)@@/g, (_, idx) => {
    const rawMath = mathTokens[Number(idx)] ?? '';
    return escapeHtml(rawMath);
  });

  return htmlWithMath;
}

/**
 * Mengubah penanda sitasi [Hal. 4], [Slide 12], [Bagian 2], [Gambar 1] menjadi badge HTML kontras tinggi
 * hanya pada text node di luar <code>, <pre>, dan elemen KaTeX.
 */
function upgradeCitationsInDom(rootEl) {
  const citationRegex = /(\[(?:Hal\.?|Halaman|Slide|Bagian|Bab|Gambar|Tabel|Lampiran)[^\]]{0,42}\])/gi;
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];

  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (
      parent &&
      !parent.closest('code, pre, .katex, .citation-badge, script, style') &&
      citationRegex.test(node.nodeValue || '')
    ) {
      textNodes.push(node);
    }
    citationRegex.lastIndex = 0;
    node = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const text = textNode.nodeValue || '';
    const parts = text.split(citationRegex);
    if (parts.length <= 1) continue;

    const frag = document.createDocumentFragment();
    parts.forEach((part) => {
      if (!part) return;
      if (citationRegex.test(part)) {
        citationRegex.lastIndex = 0;
        const badge = document.createElement('span');
        badge.className = 'citation-badge';
        badge.textContent = part.replace(/^\[|\]$/g, '');
        frag.appendChild(badge);
      } else {
        frag.appendChild(document.createTextNode(part));
      }
    });
    textNode.parentNode.replaceChild(frag, textNode);
  }
}

export function enhanceRenderedContainer(containerEl) {
  if (!containerEl) return;

  // 1. Render rumus matematika, fisika, dan reaksi kimia (\ce{...}) dengan KaTeX
  if (typeof window.renderMathInElement === 'function') {
    try {
      window.renderMathInElement(containerEl, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\(', right: '\\)', display: false }
        ],
        throwOnError: false,
        strict: 'ignore',
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code']
      });
    } catch {
      // Fallback: teks mentah tetap terbaca bila ekspresi tidak standar
    }
  }

  // 2. Highlight blok kode dengan Highlight.js
  if (window.hljs && typeof window.hljs.highlightElement === 'function') {
    const codeBlocks = containerEl.querySelectorAll('pre code');
    codeBlocks.forEach((block) => {
      if (!block.dataset.highlighted) {
        window.hljs.highlightElement(block);
      }
    });
  }

  // 3. Ubah teks sitasi menjadi badge visual
  upgradeCitationsInDom(containerEl);
}

export function renderRichContent(containerEl, markdownText) {
  if (!containerEl) return;
  containerEl.classList.add('rendered-md');
  containerEl.innerHTML = protectMathAndRenderMarkdown(markdownText);
  enhanceRenderedContainer(containerEl);
}

export function createRichFragmentHtml(markdownText) {
  return protectMathAndRenderMarkdown(markdownText);
}

/**
 * Safe JSON parser khusus respons AI yang mengandung rumus LaTeX.
 * Menangani code fence markdown dan backslash tunggal LaTeX (\frac, \ce, \theta, \vec, dll.).
 */
export function safeJSONParse(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Respons AI bukan teks JSON yang valid.');
  }

  let cleaned = rawText.trim();

  // Hapus pembungkus ```json ... ``` bila ada
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // Ambil rentang objek {...} atau array [...] terluar
  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  let startIdx = -1;
  let endChar = '}';

  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    startIdx = firstObj;
    endChar = '}';
  } else if (firstArr !== -1) {
    startIdx = firstArr;
    endChar = ']';
  }

  if (startIdx !== -1) {
    const lastIdx = cleaned.lastIndexOf(endChar);
    if (lastIdx > startIdx) {
      cleaned = cleaned.slice(startIdx, lastIdx + 1);
    }
  }

  // Percobaan 1: Parse langsung
  try {
    return JSON.parse(cleaned);
  } catch {
    // Percobaan 2: Perbaiki backslash LaTeX yang tidak di-escape ganda di dalam string JSON
    const repaired = repairLatexBackslashesInJson(cleaned);
    try {
      return JSON.parse(repaired);
    } catch (err) {
      throw new Error(`Gagal memproses format data terstruktur dari AI (${err.message}).`);
    }
  }
}

function repairLatexBackslashesInJson(jsonStr) {
  // Gandakan backslash yang bukan escape JSON valid (\" \\ \/ \b \f \n \r \t \uXXXX)
  // Termasuk perintah LaTeX yang diawali huruf escape JSON seperti \frac, \theta, \times, \text, \beta, \rho, \right, \nu, \neq
  const latexCollisions = /(?<!\\)\\(frac|forall|flat|theta|times|text|textbf|textit|tan|tau|to|triangle|beta|bar|begin|binom|bot|bullet|rho|right|rightarrow|rangle|nu|neq|nabla|natural|not)(?![A-Za-z])/g;

  let fixed = jsonStr.replace(latexCollisions, '\\\\$1');
  fixed = fixed.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
  return fixed;
}