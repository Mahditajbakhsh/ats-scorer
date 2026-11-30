// ATS parsing simulator: reads a CV file the way a simple applicant tracking system parser would, and
// reports where information may be lost or scrambled. Pure logic, no DOM; runs in the browser
// (window.ATSParse) and in Node (globalThis.ATSParse) for tests.
//
// What is simulated (stated in the report too): a plain text extractor that
//   - PDF: reads each page row by row from top to bottom across the full page width, keeps header and
//     footer lines, does not follow link targets and cannot read text inside pictures;
//   - DOCX: reads the main document (paragraphs and tables in order), skips headers, footers and text boxes.
// Real ATS products differ from each other and their parsers are not public, so this is an approximation.
(function (root) {
  "use strict";

  // ---------- shared patterns ----------
  const BULLET_CHARS = "•\\-*▪●◦·▸▹►‣⁃■□➢➤○";
  const BULLET_START = new RegExp("^\\s*[" + BULLET_CHARS + "]");
  const SAME_ROW_RX = /^(?:(?:[A-Za-z]{3,9}\.?\s+)?\d{4}|\d{1,2}[\/.]\d{4})(?:\s*(?:-|\u2013|\u2014|to)\s*(?:(?:[A-Za-z]{3,9}\.?\s+)?\d{4}|\d{1,2}[\/.]\d{4}|present|current|now|ongoing))?$/i;
  // Words that are often shown instead of the real link address in a CV header.
  const LINK_WORDS = [["linkedin", /linkedin\.com/i], ["github", /github\.com/i], ["google scholar", /scholar\.google/i], ["researchgate", /researchgate\.net/i], ["website", /./], ["portfolio", /./], ["homepage", /./]];
  const tidyUrl = (u) => String(u).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "");
  // A line that begins a new item and must never be glued to the line above it.
  const NEW_ITEM_RX = new RegExp("^\\s*(?:[" + BULLET_CHARS + "]\\s|(?:Dr|Prof|Professor|Mr|Ms|Mrs)\\.?\\s|\\d{1,2}[.)]\\s|[A-Z][A-Za-z &\\/()]{1,38}:\\s|(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?\\s+)?(?:19|20)\\d{2}\\b|(?:Under review|In preparation|In press|Submitted|Accepted|Forthcoming|Preprint)\\b)");
  const LONE_BULLET = new RegExp("^\\s*[" + BULLET_CHARS + "]\\s*$");
  const PUA_RX = /[\uE000-\uF8FF\uFFFC-\uFFFE]/g, PUA_ONE = /[\uE000-\uF8FF\uFFFC-\uFFFE]/;
  const BAD_CHAR_ONE = /\uFFFD|\(cid:\d+\)/;
  const LIGATURE_ONE = /[\uFB00-\uFB06]/;
  const EMAIL_RX = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
  const PHONE_RX = /(?:\+|\b00)\d[\d\s().\-\/]{6,18}\d|\b0\d{1,3}[\s\-\/]\d[\d\s\-\/]{5,12}\d\b/;
  const PROFILE_RX = /\b(?:linkedin\.com\/\S+|github\.com\/\S+|orcid\.org\/\S+|\d{4}-\d{4}-\d{4}-\d{3}[\dX]|scholar\.google\.\S+)/i;

  // ---------- PDF: collect text, links and drawn shapes with pdf.js ----------
  // Works with the browser build and the Node build of pdf.js 3.x. Returns plain data, so the analysis below
  // can be tested without pdf.js.
  async function collectPdf(pdfjsLib, data, opts) {
    const pdf = await pdfjsLib.getDocument(Object.assign({ data, isEvalSupported: false }, opts || {})).promise;
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent({ includeMarkedContent: true });
      const items = [];
      let artifact = 0;
      const tagStack = [];
      for (const it of tc.items) {
        if (it.type === "beginMarkedContent" || it.type === "beginMarkedContentProps") { const a = it.tag === "Artifact"; tagStack.push(a); if (a) artifact++; continue; }
        if (it.type === "endMarkedContent") { if (tagStack.pop()) artifact--; continue; }
        if (typeof it.str !== "string") continue;
        items.push({ s: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0, h: it.height || Math.abs(it.transform[3]) || 10, font: it.fontName || "", artifact: artifact > 0 });
      }
      let links = [];
      try { links = (await page.getAnnotations()).filter((a) => a.subtype === "Link" && a.url && a.rect).map((a) => ({ rect: a.rect.slice(), url: a.url })); } catch (e) { /* no annotations */ }
      const shapes = await pageShapes(page, pdfjsLib.OPS);
      pages.push({ n: p, width: vp.width, height: vp.height, items, links, marks: shapes.marks, rules: shapes.rules, images: shapes.images });
    }
    return { numPages: pdf.numPages, pages };
  }

  // Small filled squares or dots (bullets drawn as shapes), thin lines and rectangles (table borders) and images.
  async function pageShapes(page, O) {
    const marks = [], rules = [], images = [];
    try {
      const ops = await page.getOperatorList();
      let ctm = [1, 0, 0, 1, 0, 0];
      const stack = [];
      const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
      const pt = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
      let box = null, segs = [];
      for (let k = 0; k < ops.fnArray.length; k++) {
        const fn = ops.fnArray[k], a = ops.argsArray[k];
        if (fn === O.save) stack.push(ctm.slice());
        else if (fn === O.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
        else if (fn === O.transform) ctm = mul(ctm, a);
        else if (fn === O.constructPath) {
          const sub = a[0], co = a[1];
          let j = 0;
          const xs = [], ys = [];
          segs = [];
          let last = null;
          for (const op of sub) {
            const n = op === O.rectangle ? 4 : op === O.curveTo ? 6 : op === O.curveTo2 || op === O.curveTo3 ? 4 : op === O.closePath ? 0 : 2;
            const c = co.slice(j, j + n); j += n;
            const pts = op === O.rectangle ? [[c[0], c[1]], [c[0] + c[2], c[1] + c[3]]] : [];
            if (op !== O.rectangle) for (let q = 0; q + 1 < c.length; q += 2) pts.push([c[q], c[q + 1]]);
            const tp = pts.map(([x, y]) => pt(x, y));
            tp.forEach((p2) => { xs.push(p2[0]); ys.push(p2[1]); });
            if (op === O.rectangle) {
              const [p0, p1] = tp;
              segs.push([p0[0], p0[1], p1[0], p0[1]], [p1[0], p0[1], p1[0], p1[1]], [p1[0], p1[1], p0[0], p1[1]], [p0[0], p1[1], p0[0], p0[1]]);
            } else if (op === O.lineTo && last) segs.push([last[0], last[1], tp[0][0], tp[0][1]]);
            if (tp.length) last = tp[tp.length - 1];
          }
          box = xs.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] : null;
        } else if ((fn === O.fill || fn === O.eoFill || fn === O.fillStroke || fn === O.eoFillStroke) && box) {
          const w = box[2] - box[0], h = box[3] - box[1];
          if (w >= 1.2 && w <= 6.5 && h >= 1.2 && h <= 6.5 && Math.abs(w - h) <= 1.5) marks.push({ x0: box[0], x1: box[2], cy: (box[1] + box[3]) / 2 });
          else if ((h <= 1.6 && w >= 8) || (w <= 1.6 && h >= 8)) rules.push({ x0: box[0], y0: box[1], x1: box[2], y1: box[3] });
          box = null;
        } else if ((fn === O.stroke || fn === O.closeStroke) && box) {
          for (const s of segs) {
            const x0 = Math.min(s[0], s[2]), x1 = Math.max(s[0], s[2]), y0 = Math.min(s[1], s[3]), y1 = Math.max(s[1], s[3]);
            if ((y1 - y0 <= 1.6 && x1 - x0 >= 8) || (x1 - x0 <= 1.6 && y1 - y0 >= 8)) rules.push({ x0, y0, x1, y1 });
          }
          box = null;
        } else if (fn === O.endPath) box = null;
        else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject || fn === O.paintJpegXObject) {
          const c = [pt(0, 0), pt(1, 0), pt(0, 1), pt(1, 1)];
          const xs = c.map((q) => q[0]), ys = c.map((q) => q[1]);
          images.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
        }
      }
    } catch (e) { /* no operator list: no shapes */ }
    return { marks, rules, images };
  }

  // ---------- PDF: rows ----------
  // Groups the text items of a page into rows (same baseline, 3 pt buckets) from top to bottom, items left to right.
  function pageRows(page) {
    const rows = new Map();
    page.items.forEach((it, idx) => {
      if (!it.s || !it.s.trim()) return;
      const y = Math.round(it.y / 3) * 3;
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push(Object.assign({ idx }, it));
    });
    return [...rows.keys()].sort((a, b) => b - a).map((y) => ({ y, items: rows.get(y).sort((a, b) => a.x - b.x) }));
  }
  // Joins the items of a row: one space for a small gap, three for a wide one.
  function joinRow(items, width, map) {
    let line = "", prevEnd = null;
    for (const it of items) {
      const s = map ? map(it) : it.s;
      if (prevEnd != null) {
        const gap = it.x - prevEnd;
        if (gap > 1.5 && !line.endsWith(" ") && !s.startsWith(" ")) line += gap > width * 0.05 ? "   " : " ";
      }
      line += s;
      prevEnd = it.x + (map ? it.w * (s.length / Math.max(1, it.s.length)) : it.w);
    }
    return { text: line.replace(/\s+$/, ""), x1: prevEnd };
  }
  // Segments of a row: runs of items separated by a wide gap.
  function rowSegments(row, width) {
    const segs = [];
    let cur = null;
    for (const it of row.items) {
      if (cur && it.x - cur.x1 <= Math.max(8, width * 0.02)) { cur.items.push(it); cur.x1 = Math.max(cur.x1, it.x + it.w); }
      else { cur = { x0: it.x, x1: it.x + it.w, items: [it] }; segs.push(cur); }
    }
    segs.forEach((s) => { s.text = joinRow(s.items, width).text.trim(); });
    return segs;
  }

  // ---------- PDF: text for scoring (the app's cleaned reading, as before) ----------
  // Repairs what a careful reader would: link words replaced by their address, bullets drawn as shapes, running
  // headers and footers dropped, lines broken at the right edge joined again.
  function pdfToText(doc) {
    const pages = [];
    for (const page of doc.pages) {
      const out = [];
      for (const row of pageRows(page)) {
        const items = row.items.map((it) => {
          let str = it.s;
          for (const [word, host] of LINK_WORDS) {
            const k = str.toLowerCase().indexOf(word);
            if (k < 0 || !str.length) continue;
            if (/[\w.\/@-]/.test(str.charAt(k + word.length)) || /[\w.\/@-]/.test(str.charAt(k - 1))) continue;
            const cx = it.x + it.w * (k + word.length / 2) / str.length;
            const ln = page.links.find((a) => cx >= a.rect[0] - 2 && cx <= a.rect[2] + 2 && it.y + it.h / 2 >= a.rect[1] - 3 && it.y <= a.rect[3] + 3 && host.test(a.url) && !/^mailto:/i.test(a.url));
            if (ln) str = str.slice(0, k) + tidyUrl(ln.url) + str.slice(k + word.length);
          }
          return { x: it.x, w: it.w * (str.length / Math.max(1, it.s.length)), s: str, h: it.h };
        });
        const j = joinRow(items, page.width);
        const r = { y: row.y, x0: items[0].x, x1: j.x1, h: Math.max(...items.map((i) => i.h)), text: j.text };
        if (!BULLET_START.test(r.text) && !/@|\s[|·]\s/.test(r.text) && page.marks.some((m) => m.x1 <= r.x0 + 1 && r.x0 - m.x1 < 16 && m.cy >= r.y - 3 && m.cy <= r.y + r.h + 3)) r.text = "• " + r.text.trim();
        out.push(r);
      }
      pages.push({ rows: out, width: page.width });
    }
    // A bullet character set in another font can land on a row of its own; put it back in front of its text.
    pages.forEach((pg) => {
      const rs = pg.rows;
      for (let i = 0; i < rs.length; i++) {
        if (!LONE_BULLET.test(rs[i].text)) continue;
        const near = [i + 1, i - 1].filter((j) => j >= 0 && j < rs.length && !LONE_BULLET.test(rs[j].text) && rs[j].x0 > rs[i].x0 && Math.abs(rs[j].y - rs[i].y) <= Math.max(rs[i].h, rs[j].h) * 0.8)
          .sort((a, b) => Math.abs(rs[a].y - rs[i].y) - Math.abs(rs[b].y - rs[i].y))[0];
        if (near === undefined) continue;
        rs[near].text = rs[i].text.trim() + " " + rs[near].text.trim();
        rs[near].x0 = rs[i].x0;
        rs.splice(i, 1); i--;
      }
    });
    const key = (t) => t.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
    const edges = {};
    pages.forEach((pg) => { [pg.rows[0], pg.rows[pg.rows.length - 1]].forEach((r) => { if (r) edges[key(r.text)] = (edges[key(r.text)] || 0) + 1; }); });
    const isRunning = (r) => (pages.length > 1 && edges[key(r.text)] > 1 && r.text.length < 90) || /^\s*(?:page\s*)?\d{1,3}(?:\s*(?:\/|of)\s*\d{1,3})?\s*$/i.test(r.text) || /^[^|]{2,60}\|\s*(?:page\s*)?\d{1,3}\s*$/i.test(r.text);
    pages.forEach((pg) => {
      if (pg.rows.length && isRunning(pg.rows[pg.rows.length - 1])) pg.rows.pop();
      if (pg.rows.length && isRunning(pg.rows[0])) pg.rows.shift();
    });
    const isHeading = root.ATS && root.ATS.isHeadingLike ? root.ATS.isHeadingLike : () => false;
    const lines = [];
    pages.forEach((pg, pi) => {
      const rights = pg.rows.filter((r) => r.text.length > 30).map((r) => r.x1).sort((a, b) => a - b);
      const right = rights.length ? rights[Math.floor(rights.length * 0.9)] : pg.width;
      const steps = [];
      for (let i = 1; i < pg.rows.length; i++) steps.push(pg.rows[i - 1].y - pg.rows[i].y);
      steps.sort((a, b) => a - b);
      const step = steps.length ? steps[Math.floor(steps.length / 2)] : 14;
      let cur = null;
      for (const r of pg.rows) {
        const nt = r.text.trim();
        const firstWord = (r.text.trim().split(/\s+/)[0] || "");
        const firstW = (r.x1 - r.x0) * firstWord.length / Math.max(1, r.text.length);
        const full = cur && (cur.x1 >= right - pg.width * 0.07 || cur.x1 + firstW + 4 > right);
        const hanging = cur && r.x0 > cur.x0 + 5;
        const glue = cur && cur.y - r.y <= step * 1.6 && r.x0 >= cur.x0 - 2 && !NEW_ITEM_RX.test(r.text) && !isHeading(r.text) && Math.abs(cur.h - r.h) <= 1.2 &&
          !/(?:@\S+|https?:\S+|www\.\S+)$/.test(cur.text) && !/\s{2,}\S.{0,24}$/.test(cur.text) && !/(?:(?:19|20)\d{2}|[\-\u2013\u2014]\s*(?:present|current|ongoing|now))\s*$/i.test(cur.text) &&
          !(/\s\|\s/.test(cur.text) && /\s\|\s/.test(r.text)) && !/\b[\w-]+\.(?:com|org|net|io|fi|edu|ac\.[a-z]{2}|co\.[a-z]{2})(?:\/\S*)?$/i.test(cur.text) &&
          (/^[a-z(]/.test(nt) || (full && (!/[.!?]$/.test(cur.text) || hanging)));
        if (glue) {
          const a = cur.text, b = r.text.trim();
          cur.text = /[a-z]-$/.test(a) && /^[a-z]/.test(b) ? a.slice(0, -1) + b : a + " " + b;
          cur.x1 = r.x1; cur.y = r.y;
        } else {
          if (cur) lines.push(cur.text);
          cur = Object.assign({}, r);
        }
      }
      if (cur) lines.push(cur.text);
      if (pi < pages.length - 1) lines.push("");
    });
    const text = lines.join("\n");
    const cols = doc.pages.map((p) => detectColumns(p, pageRows(p), detectTables(p, pageRows(p)))).filter(Boolean);
    return {
      text,
      parse: {
        emptyText: text.replace(/\s/g, "").length < 150,
        multiColumn: cols.length > 0,
        iconGlyphs: (text.match(PUA_RX) || []).length,
        pages: doc.numPages,
      },
    };
  }

  // ---------- PDF: layout detectors ----------
  // Two or more text columns side by side: a vertical gap that many rows have text on both sides of, with the
  // right-hand text starting at the same x in each row (a right-aligned date column does not count).
  function detectColumns(page, rows, tables) {
    const W = page.width;
    const inTable = (y) => tables.some((t) => y >= t.y0 - 2 && y <= t.y1 + 2);
    const rs = rows.filter((r) => !inTable(r.y)).map((r) => ({ y: r.y, segs: rowSegments(r, W) }));
    const starts = [];
    rs.forEach((r, ri) => r.segs.forEach((s, si) => {
      if (si === 0 || s.text.length <= 2 || SAME_ROW_RX.test(s.text)) return;
      starts.push({ x: s.x0, ri });
    }));
    if (starts.length < 3) return null;
    starts.sort((a, b) => a.x - b.x);
    let best = null;
    for (let i = 0; i < starts.length; i++) {
      const group = starts.filter((s) => Math.abs(s.x - starts[i].x) <= 3);
      if (!best || group.length > best.length) best = group;
    }
    const gx = best.reduce((a, s) => a + s.x, 0) / best.length;
    if (gx < W * 0.2 || gx > W * 0.85 || best.length < 3) return null;
    // Rows that only have text in the right column, starting at the same x, belong to it too.
    const rightOnly = rs.filter((r) => r.segs.length && Math.abs(r.segs[0].x0 - gx) <= 3);
    const leftRows = rs.filter((r) => r.segs.length && r.segs[0].x0 < gx - 10);
    const members = new Set(best.map((s) => s.ri));
    rightOnly.forEach((r) => members.add(rs.indexOf(r)));
    if (members.size < 5 || leftRows.length < 3) return null;
    const ys = [...members].map((ri) => rs[ri].y);
    const top = Math.max(...ys), bottom = Math.min(...ys);
    const span = rs.filter((r) => r.y <= top + 2 && r.y >= bottom - 2);
    const crossing = span.filter((r) => r.segs.some((s) => s.x0 < gx - 4 && s.x1 > gx + 4));
    if (crossing.length > Math.max(1, span.length * 0.1)) return null;
    // The column must cover a real part of the page, not a few lines.
    if (top - bottom < page.height * 0.15) return null;
    const mixed = rs.filter((r) => r.y <= top + 2 && r.y >= bottom - 2 && r.segs.some((s) => s.x1 <= gx + 2) && r.segs.some((s) => s.x0 >= gx - 3) && r.segs[0].x0 < gx - 10);
    return { x: gx, y0: bottom, y1: top, rows: span.length, mixedRows: mixed.map((r) => r.y) };
  }

  // Tables: crossing horizontal and vertical rules with text between them, or rows with three or more
  // segments whose left edges line up for at least three rows (a table drawn without borders).
  function detectTables(page, rows) {
    const out = [];
    const hs = page.rules.filter((r) => r.y1 - r.y0 <= 1.6 && r.x1 - r.x0 >= 8);
    const vs = page.rules.filter((r) => r.x1 - r.x0 <= 1.6 && r.y1 - r.y0 >= 8);
    // Union-find over rules that touch each other.
    const all = hs.concat(vs);
    const parent = all.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const touch = (a, b) => a.x0 <= b.x1 + 2 && b.x0 <= a.x1 + 2 && a.y0 <= b.y1 + 2 && b.y0 <= a.y1 + 2;
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (touch(all[i], all[j])) parent[find(i)] = find(j);
    const groups = new Map();
    all.forEach((r, i) => { const k = find(i); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
    for (const g of groups.values()) {
      const gh = g.filter((r) => hs.includes(r)), gv = g.filter((r) => vs.includes(r));
      if (gh.length < 2 || gv.length < 2) continue;
      const box = { x0: Math.min(...g.map((r) => r.x0)), y0: Math.min(...g.map((r) => r.y0)), x1: Math.max(...g.map((r) => r.x1)), y1: Math.max(...g.map((r) => r.y1)) };
      const inside = rows.filter((r) => r.y >= box.y0 && r.y <= box.y1 && r.items.some((it) => it.x >= box.x0 - 2 && it.x <= box.x1));
      if (!inside.length) continue;
      const colsX = new Set(gv.map((r) => Math.round(r.x0)));
      out.push(Object.assign(box, { kind: "ruled", rows: inside.map((r) => r.y), cols: Math.max(1, colsX.size - 1) }));
    }
    // Borderless tables
    const segRows = rows.map((r) => ({ y: r.y, segs: rowSegments(r, page.width) }));
    let run = [];
    const flush = () => {
      if (run.length >= 3) {
        const y0 = Math.min(...run.map((r) => r.y)), y1 = Math.max(...run.map((r) => r.y));
        if (!out.some((t) => y0 <= t.y1 && y1 >= t.y0)) out.push({ kind: "aligned", x0: Math.min(...run.map((r) => r.segs[0].x0)), x1: Math.max(...run.map((r) => r.segs[r.segs.length - 1].x1)), y0, y1, rows: run.map((r) => r.y), cols: Math.min(...run.map((r) => r.segs.length)) });
      }
      run = [];
    };
    for (const r of segRows) {
      const ok = r.segs.length >= 3 && !r.segs.every((s, i) => i === 0 || SAME_ROW_RX.test(s.text));
      if (ok && run.length) {
        const prev = run[run.length - 1];
        const aligned = r.segs.length === prev.segs.length && r.segs.every((s, i) => Math.abs(s.x0 - prev.segs[i].x0) <= 3);
        if (aligned) { run.push(r); continue; }
        flush();
      }
      if (ok) run.push(r); else flush();
    }
    flush();
    return out;
  }

  // ---------- simulation ----------

  // A short line that looks like a heading: few words, no sentence punctuation, no digits or addresses.
  const headingShape = (t) => { t = String(t || "").trim(); return t.length >= 3 && t.length <= 40 && t.split(/\s+/).length <= 5 && !/[.,;:!?]$/.test(t) && !/[\d@\/|]/.test(t) && /[A-Za-z]/.test(t) && !BULLET_START.test(t); };
  const SEV = { high: 3, medium: 2, low: 1, info: 0 };
  function contactsIn(lines) {
    const find = (rx) => { for (const l of lines) { const m = l.text.match(rx); if (m) return { value: m[0].trim(), line: l.n, page: l.page }; } return null; };
    return { email: find(EMAIL_RX), phone: find(PHONE_RX), profile: find(PROFILE_RX) };
  }
  const short = (t, n) => { t = String(t || "").replace(/\s+/g, " ").trim(); n = n || 90; return t.length > n ? t.slice(0, n - 1) + "\u2026" : t; };

  // Checks that only need the text: odd characters, sections, contact details.
  function textChecks(lines, cleanText, add, ctx, heads) {
    const pua = lines.filter((l) => PUA_ONE.test(l.text));
    if (pua.length) add("icons", "medium", { lines: pua.map((l) => l.n), page: pua[0].page, excerpt: pua[0].text, params: { n: pua.reduce((a, l) => a + (l.text.match(PUA_RX) || []).length, 0) } });
    const bad = lines.filter((l) => BAD_CHAR_ONE.test(l.text));
    if (bad.length) add("badChars", "high", { lines: bad.map((l) => l.n), page: bad[0].page, excerpt: bad[0].text, params: { n: bad.length } });
    const lig = lines.filter((l) => LIGATURE_ONE.test(l.text));
    if (lig.length) {
      const word = (lig[0].text.match(/\S*[\uFB00-\uFB06]\S*/) || [""])[0];
      add("ligatures", "medium", { lines: lig.map((l) => l.n), page: lig[0].page, excerpt: lig[0].text, params: { word, plain: word.normalize("NFKC") } });
    }
    const A = root.ATS;
    if (A && A.cvBlocks && A.detectSections) {
      const sec = A.detectSections(cleanText);
      ["experience", "education", "skills"].forEach((s) => { if (!sec[s]) add("noSection", s === "skills" ? "medium" : "high", { params: { section: s } }); });
      // Headings the file shows as headings (larger type, a Word heading style) that no standard section name matches.
      (heads || []).forEach((h) => {
        if (Object.keys(A.detectSections(h.text)).length) return;
        add("oddHeading", "low", { lines: [h.n], page: h.page, excerpt: h.text, params: { heading: h.text.trim() } });
      });
      ctx.sections = Object.keys(sec);
    }
    const c = contactsIn(lines);
    ctx.contacts = c;
    if (!c.email) add("noEmail", "high", {});
    if (!c.phone) add("noPhone", "low", {});
    return c;
  }

  function finish(kind, lines, issues, ctx, extra) {
    issues.sort((a, b) => SEV[b.severity] - SEV[a.severity]);
    const counts = { high: 0, medium: 0, low: 0, info: 0 };
    issues.forEach((i) => counts[i.severity]++);
    const lost = issues.filter((i) => LOSSY.has(i.code)).map((i) => i.code);
    return Object.assign({ kind, lines, text: lines.map((l) => l.text).join("\n"), issues, counts, lost, contacts: ctx.contacts || {}, sections: ctx.sections || [] }, extra || {});
  }
  const LOSSY = new Set(["scanned", "noText", "images", "linkWord", "artifact", "runningHeader", "docxHeader", "docxFooter", "textbox", "icons", "badChars", "tinyText", "symbols"]);

  // PDF: the simulated reading and its problems.
  function simulatePdf(doc) {
    const lines = [], issues = [], ctx = {};
    const add = (code, severity, o) => issues.push(Object.assign({ code, severity, lines: [], page: null, excerpt: "", params: {} }, o));
    const pageInfo = [];
    let n = 0;
    for (const page of doc.pages) {
      const rows = pageRows(page);
      const tables = detectTables(page, rows);
      const cols = detectColumns(page, rows, tables);
      const rowLine = new Map();
      for (const r of rows) {
        const t = joinRow(r.items, page.width).text;
        n++;
        lines.push({ n, page: page.n, text: t, y: r.y, artifact: r.items.every((it) => it.artifact) });
        rowLine.set(r.y, n);
      }
      pageInfo.push({ page, rows, tables, cols, rowLine, chars: page.items.reduce((a, it) => a + it.s.replace(/\s/g, "").length, 0) });
    }
    const lineOf = (pi, y) => pi.rowLine.get(y);
    const textOf = (num) => (lines[num - 1] || {}).text || "";

    for (const pi of pageInfo) {
      const P = pi.page, area = P.width * P.height;
      const imgArea = P.images.reduce((a, im) => a + Math.max(0, im.x1 - im.x0) * Math.max(0, im.y1 - im.y0), 0);
      if (pi.chars < 30 && imgArea > area * 0.3) add("scanned", "high", { page: P.n, params: { page: P.n } });
      else if (pi.chars < 30) add("noText", "high", { page: P.n, params: { page: P.n } });
      const pics = P.images.filter((im) => (im.x1 - im.x0) * (im.y1 - im.y0) > 400);
      if (pics.length && pi.chars >= 30) add("images", "info", { page: P.n, params: { n: pics.length, page: P.n } });
      if (pi.cols) {
        const ls = pi.cols.mixedRows.map((y) => lineOf(pi, y)).filter(Boolean);
        add("columns", "high", { page: P.n, lines: ls, excerpt: ls.length ? textOf(ls[0]) : "", params: { page: P.n, mixed: ls.length } });
      }
      pi.tables.forEach((t) => {
        const ls = t.rows.map((y) => lineOf(pi, y)).filter(Boolean);
        add(t.kind === "ruled" ? "table" : "alignedTable", "medium", { page: P.n, lines: ls, excerpt: ls.length ? textOf(ls[0]) : "", params: { page: P.n, rows: ls.length, cols: t.cols } });
      });
      // Text order inside the file compared with the order on the page (outside column changes).
      const rank = new Map();
      pi.rows.forEach((r, k) => r.items.forEach((it) => rank.set(it.idx, k)));
      // Bullet characters and lone symbols are often drawn in a batch of their own; only real words count.
      const seq = P.items.map((it, idx) => ({ idx, k: rank.get(idx), it })).filter((x) => x.k !== undefined && /[A-Za-z0-9]{2}/.test(x.it.s));
      // A jump back up the page is reported only when the text before it is a real block, not a stray fragment
      // that the file stores out of place (a single short piece).
      const jumps = [];
      let blockStart = 0;
      for (let k = 1; k < seq.length; k++) {
        const a = seq[k - 1], b = seq[k];
        if (b.k > a.k + 2) { blockStart = k; continue; } // a jump down the page starts a new block
        if (b.k >= a.k - 2) continue;
        const block = seq.slice(blockStart, k);
        blockStart = k;
        if (block.length < 2 && block.reduce((n, x) => n + x.it.s.trim().length, 0) < 6) continue;
        if (pi.cols && Math.abs(b.it.x - pi.cols.x) <= 4) continue; // start of the next column: expected
        jumps.push({ to: b, from: a });
      }
      if (jumps.length) {
        const ls = [...new Set(jumps.map((j) => lineOf(pi, pi.rows[j.to.k].y)))].filter(Boolean);
        const after = lineOf(pi, pi.rows[jumps[0].from.k].y);
        add("streamOrder", "medium", { page: P.n, lines: ls, excerpt: textOf(ls[0]), params: { page: P.n, n: ls.length, line: ls[0], after } });
      }
      // Very small text: invisible to readers, sometimes used to hide keywords.
      const tiny = pi.rows.filter((r) => r.items.some((it) => it.h > 0 && it.h < 4 && it.s.trim().length > 1));
      if (tiny.length) { const ls = tiny.map((r) => lineOf(pi, r.y)); add("tinyText", "medium", { page: P.n, lines: ls, excerpt: textOf(ls[0]), params: { page: P.n } }); }
      // Link words whose address is only in the link
      for (const r of pi.rows) for (const it of r.items) {
        for (const [word, host] of LINK_WORDS) {
          const k = it.s.toLowerCase().indexOf(word);
          if (k < 0 || /[\w.\/@-]/.test(it.s.charAt(k + word.length)) || /[\w.\/@-]/.test(it.s.charAt(k - 1))) continue;
          const cx = it.x + it.w * (k + word.length / 2) / Math.max(1, it.s.length);
          const ln = P.links.find((a) => cx >= a.rect[0] - 2 && cx <= a.rect[2] + 2 && it.y + it.h / 2 >= a.rect[1] - 3 && it.y <= a.rect[3] + 3 && host.test(a.url) && !/^mailto:/i.test(a.url));
          const num = lineOf(pi, r.y);
          if (ln) add("linkWord", "medium", { page: P.n, lines: [num], excerpt: textOf(num), params: { word: it.s.substr(k, word.length), url: tidyUrl(ln.url) } });
        }
      }
      // Text marked as an artifact (page furniture) in a tagged PDF
      const art = pi.rows.filter((r) => r.items.every((it) => it.artifact));
      if (art.length) { const ls = art.map((r) => lineOf(pi, r.y)); add("artifact", ls.some((x) => EMAIL_RX.test(textOf(x)) || PHONE_RX.test(textOf(x))) ? "high" : "low", { page: P.n, lines: ls, excerpt: textOf(ls[0]), params: { page: P.n, n: ls.length } }); }
    }
    // Running headers and footers: first or last line repeated on several pages
    if (doc.pages.length > 1) {
      const key = (t) => t.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
      const edge = new Map();
      pageInfo.forEach((pi) => {
        const ls = [...pi.rowLine.values()];
        [ls[0], ls[ls.length - 1]].filter(Boolean).forEach((num) => { const k = key(textOf(num)); if (!edge.has(k)) edge.set(k, []); edge.get(k).push(num); });
      });
      for (const [, nums] of edge) {
        const uniq = [...new Set(nums)];
        if (uniq.length < 2) continue;
        const t = textOf(uniq[0]);
        add("runningHeader", EMAIL_RX.test(t) || PHONE_RX.test(t) ? "medium" : "low", { lines: uniq, page: lines[uniq[0] - 1].page, excerpt: t, params: { n: uniq.length } });
      }
    }
    const clean = pdfToText(doc).text;
    // Heading candidates: short rows set in larger type than the body text (the first row, the name, is skipped).
    const hs = [];
    pageInfo.forEach((pi) => pi.rows.forEach((r) => r.items.forEach((it) => { if (it.s.trim()) hs.push(it.h); })));
    hs.sort((a, b) => a - b);
    const body = hs.length ? hs[Math.floor(hs.length / 2)] : 10;
    const heads = [];
    // The name: the row in the largest type among the first rows of page 1.
    const first = pageInfo.length ? pageInfo[0].rows.slice(0, 4) : [];
    const nameRow = first.reduce((a, r) => (!a || Math.max(...r.items.map((i) => i.h)) > Math.max(...a.items.map((i) => i.h)) ? r : a), null);
    pageInfo.forEach((pi) => pi.rows.forEach((r) => {
      const num = lineOf(pi, r.y), t = textOf(num);
      if (r !== nameRow && Math.max(...r.items.map((it) => it.h)) >= body * 1.15 && headingShape(t)) heads.push({ n: num, page: pi.page.n, text: t });
    }));
    if (clean.replace(/\s/g, "").length >= 150) textChecks(lines, clean, add, ctx, heads);
    else ctx.contacts = contactsIn(lines);
    return finish("pdf", lines, issues, ctx, { pages: doc.numPages, columnsPages: pageInfo.filter((p) => p.cols).map((p) => p.page.n), tables: pageInfo.reduce((a, p) => a + p.tables.length, 0) });
  }

  // DOCX: the simulated reading (main document only) and its problems.
  function simulateDocx(d, cleanText) {
    const lines = [], issues = [], ctx = {};
    const add = (code, severity, o) => issues.push(Object.assign({ code, severity, lines: [], page: null, excerpt: "", params: {} }, o));
    const blockLine = [];
    d.blocks.forEach((b, i) => {
      const parts = (b.kind === "row" ? b.cells.join("\t") : b.text).split("\n");
      blockLine[i] = lines.length + 1;
      parts.forEach((t) => lines.push({ n: lines.length + 1, page: null, text: t.replace(/\t/g, "   ").replace(/\s+$/, ""), block: i }));
    });
    // Empty paragraphs are kept as empty lines so that line numbers match the order of the document.
    if (d.columns > 1) add("docxColumns", "high", { params: { n: d.columns } });
    d.tables.forEach((t) => {
      const first = blockLine[t.firstBlock];
      const ls = lines.filter((l) => d.blocks[l.block] && d.blocks[l.block].kind === "row" && d.blocks[l.block].table === t.index).map((l) => l.n);
      add("table", "medium", { lines: ls, excerpt: first ? lines[first - 1].text : "", params: { rows: t.rows, cols: t.cols } });
    });
    d.textboxes.forEach((tb) => {
      const contact = EMAIL_RX.test(tb.text) || PHONE_RX.test(tb.text);
      add("textbox", contact ? "high" : "medium", { lines: tb.after >= 0 && blockLine[tb.after] ? [blockLine[tb.after]] : [], excerpt: tb.text, params: { contact } });
    });
    // A header or footer holding only a page number loses nothing.
    const onlyPageNo = (t) => /^\s*(?:page\s*)?\d{1,3}(?:\s*(?:of|\/)\s*\d{1,3})?\s*$/i.test(t);
    d.headers.forEach((h) => { const contact = EMAIL_RX.test(h.text) || PHONE_RX.test(h.text); if (h.text && !onlyPageNo(h.text)) add("docxHeader", contact ? "high" : "medium", { excerpt: h.text, params: { part: h.part, contact } }); });
    d.footers.forEach((h) => { const contact = EMAIL_RX.test(h.text) || PHONE_RX.test(h.text); if (h.text && !onlyPageNo(h.text)) add("docxFooter", contact ? "high" : "low", { excerpt: h.text, params: { part: h.part, contact } }); });
    if (d.images) add("images", "info", { params: { n: d.images } });
    if (d.symbols) add("symbols", "medium", { params: { n: d.symbols } });
    d.links.forEach((l) => {
      const shown = l.text.trim(), url = String(l.url || "");
      if (!/^https?:/i.test(url)) return;
      // Shown text that is itself the address (or part of it) loses nothing.
      if (/[.\/@]/.test(shown) && tidyUrl(url).toLowerCase().includes(tidyUrl(shown).toLowerCase())) return;
      const num = blockLine[l.block];
      add("linkWord", "medium", { lines: num ? [num] : [], excerpt: num ? lines[num - 1].text : shown, params: { word: shown, url: tidyUrl(url) } });
    });
    const textLines = lines.filter((l) => l.text.trim());
    if (textLines.reduce((a, l) => a + l.text.replace(/\s/g, "").length, 0) < 150) add("noText", "high", { params: { page: 1 } });
    const heads = lines.filter((l) => { const b = d.blocks[l.block]; return b && b.kind === "p" && headingShape(l.text) && (/heading/i.test(b.style || "") || (l.text === l.text.toUpperCase() && l.text.trim().split(/\s+/).length <= 4 && /[A-Z]{3}/.test(l.text))); });
    const ct = cleanText != null ? cleanText : lines.map((l) => l.text).join("\n");
    if (ct.replace(/\s/g, "").length >= 150) textChecks(lines, ct, add, ctx, heads);
    else ctx.contacts = contactsIn(lines);
    return finish("docx", lines, issues, ctx, { tables: d.tables.length, textboxes: d.textboxes.length, headers: d.headers.length, footers: d.footers.length, columns: d.columns });
  }

  // Pasted text: only the checks that need no file.
  function simulateText(text) {
    const lines = String(text || "").replace(/\r/g, "").split("\n").map((t, i) => ({ n: i + 1, page: null, text: t }));
    const issues = [], ctx = {};
    const add = (code, severity, o) => issues.push(Object.assign({ code, severity, lines: [], page: null, excerpt: "", params: {} }, o));
    textChecks(lines, text, add, ctx, []);
    return finish("text", lines, issues, ctx);
  }

  // Flags for the existing format score, from a simulation result.
  function parseFlags(sim) {
    const has = (c) => sim.issues.some((i) => i.code === c);
    return {
      multiColumn: has("columns") || has("docxColumns"),
      tables: sim.issues.filter((i) => i.code === "table" || i.code === "alignedTable").length,
      textBoxesSuspect: has("textbox") || sim.issues.some((i) => (i.code === "docxHeader" || i.code === "docxFooter") && i.params.contact),
    };
  }

  root.ATSParse = { collectPdf, pdfToText, simulatePdf, simulateDocx, simulateText, parseFlags, detectColumns, detectTables, pageRows, rowSegments, contactsIn, short, SEV };
})(typeof window !== "undefined" ? window : globalThis);
