// Builds an ATS-friendly CV PDF (single column, real selectable text) from CV plain text.
// Template: Newsreader (name, section headings) and Geist (everything else), both SIL OFL 1.1 and bundled in /fonts.
// Colours, sizes and spacing follow the user's reference CV, measured in points:
//   name 27.9 #1d1c1a, headline 11.23 and headings 13.95 #7a3b2e, body 9.77 #2b2a27 (line height 1.5),
//   dates, contact details and secondary lines 8.78 #69655d, square bullets, margins 50.25 / 46.5.
(function (root) {
  "use strict";
  const JSPDF_URL = "https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js";
  const FONT_FILES = {
    Newsreader: { normal: "fonts/Newsreader-Medium.ttf" },
    Geist: { normal: "fonts/Geist-400Regular.ttf", italic: "fonts/Geist-400Regular_Italic.ttf", semibold: "fonts/Geist-600SemiBold.ttf", bold: "fonts/Geist-700Bold.ttf" },
  };
  const INK = [0x1d, 0x1c, 0x1a], TEXT = [0x2b, 0x2a, 0x27], MUTED = [0x69, 0x65, 0x5d], ACCENT = [0x7a, 0x3b, 0x2e];
  const PAGE_W = 594.96, PAGE_H = 841.92, ML = 50.25, MR = 49.71, TOP = 46.5, BOTTOM = 795.75;
  const W = PAGE_W - ML - MR;
  const S_NAME = 27.9, S_HEAD = 13.95, S_SUB = 11.2275, S_BODY = 9.765, S_SMALL = 8.7825;
  const LH = S_BODY * 1.5, LH_SMALL = 13.4;
  const BULLET_X = 49.5, TEXT_X = 61.0;
  // jsPDF does not apply the fonts' kerning. The kerning pairs (extracted with HarfBuzz into fonts/kern.json) are used
  // to measure every word as a browser would, and each word is drawn with a matching letter spacing, so lines wrap at
  // the same words as the reference while each word stays one ordinary string for ATS parsers.
  let KERN = null;
  // Baseline-to-baseline gaps measured on the reference
  const GAP = { nameSub: 25.5, subContact: 21.75, nameContact: 24, toHead: 35.7, afterHead: 23.6, entry: 29.0, titleSub: 15.8, titleInfo: 15.0, titleBullet: 17.3, subBullet: 17.2, bulletSkills: 16.5, pub: 24.7, ref: 22.0, row: 17.65, para: LH };

  let loading = null;
  function loadJsPdf() {
    if (root.jspdf && root.jspdf.jsPDF) return Promise.resolve();
    if (!loading) {
      loading = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = JSPDF_URL;
        s.onload = () => (root.jspdf && root.jspdf.jsPDF ? resolve() : reject(new Error("jsPDF did not load")));
        s.onerror = () => { loading = null; reject(new Error("jsPDF did not load")); };
        document.head.appendChild(s);
      });
    }
    return loading;
  }
  let fontCache = null;
  async function loadFonts() {
    if (fontCache) return fontCache;
    const out = {};
    for (const [fam, styles] of Object.entries(FONT_FILES)) {
      out[fam] = {};
      for (const [style, url] of Object.entries(styles)) {
        const r = await fetch(url);
        if (!r.ok) throw new Error("font " + url + " HTTP " + r.status);
        const u8 = new Uint8Array(await r.arrayBuffer());
        let s = "";
        for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        out[fam][style] = btoa(s);
      }
    }
    try { const k = await fetch("fonts/kern.json"); if (k.ok) KERN = await k.json(); } catch (e) { KERN = null; }
    fontCache = out;
    return out;
  }

  // ---------- character safety ----------
  const WIN_ANSI = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
  const MAP = { "≥": ">=", "≤": "<=", "→": "->", "←": "<-", "−": "-", "‐": "-", "‑": "-", "‒": "-", "―": "-", "✓": "", "✔": "", "▪": "•", "●": "•", "◦": "•", " ": " ", "​": "", " ": " ", " ": " ", "\t": " " };
  let EXT = false; // true when embedded fonts with Latin Extended-A are available
  function clean(str, dropped, serif) {
    serif = serif || EXT;
    let out = "";
    for (const ch of String(str)) {
      if (MAP[ch] !== undefined) { out += MAP[ch]; continue; }
      const c = ch.codePointAt(0);
      if ((c >= 32 && c <= 126) || (c >= 160 && c <= 255) || WIN_ANSI.has(ch)) { out += ch; continue; }
      if (serif && c >= 0x100 && c <= 0x17f) { out += ch; continue; }
      dropped.add(ch);
    }
    return out;
  }

  // ---------- structure detection ----------
  const BULLET = /^\s*[•\-*▪●◦·▸▹►‣⁃■□➢➤○]\s+/;
  const NUMBERED = /^\s*(\d{1,2})[.)]\s+/;
  const HEAD_WORDS = new Set(("summary profile objective about me research interests interest education experience work professional employment history " +
    "academic research projects project publications publication presentations presentation conference conferences talks posters teaching supervision " +
    "mentoring courses course training certifications certificates licenses skills skill technical computational laboratory languages language awards " +
    "honors honours grants funding scholarships fellowships references referees volunteering volunteer activities memberships membership patents " +
    "selected key other additional relevant core competencies expertise tools technologies service leadership and of & internships internship").split(/\s+/));
  function isHeadingText(t) {
    if (root.ATS && root.ATS.isHeadingLike) return root.ATS.isHeadingLike(t);
    const s = t.trim();
    if (!s || s.length > 45 || /\d/.test(s) || /[.:;,!?@]$/.test(s) || /@|https?:|www\./i.test(s)) return false;
    if (/[A-Z]/.test(s) && s === s.toUpperCase() && s.length > 2) return true;
    const words = s.toLowerCase().replace(/&/g, " & ").split(/\s+/).filter(Boolean);
    return words.length > 0 && words.length <= 5 && words.every((w) => HEAD_WORDS.has(w)) && words.some((w) => !["and", "of", "&", "selected", "key", "other", "additional", "relevant", "core"].includes(w));
  }
  const DATE_RX = () => /((?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+)?\d{4}|\d{1,2}[\/.]\d{4})\s*(?:-|–|—|to|until)\s*((?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+)?\d{4}|\d{1,2}[\/.]\d{4}|[Pp]resent|[Cc]urrent|[Nn]ow|[Oo]ngoing)/;
  function splitDate(line) {
    const m = line.match(DATE_RX());
    if (!m) return null;
    const start = m.index, end = m.index + m[0].length;
    const before = line.slice(0, start), after = line.slice(end);
    // Only treat as a title row if the date sits at the end (or start) of the line.
    if (after.replace(/[\s,;|.)(]+/g, "").length > 0 && before.trim().length > 0) return null;
    const title = (before + " " + after).replace(/[\s,;|—–\-(]+$/g, "").replace(/^[\s,;|—–\-)]+/, "").replace(/\s+/g, " ").trim();
    return { title, date: m[0].replace(/\s*(-|–|—)\s*/, " – ").trim() };
  }
  const MONW = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?";
  const LEAD_RX = new RegExp("^((?:" + MONW + "(?:\\s*[\\-\u2013\u2014]\\s*" + MONW + ")?\\s+)?(?:19|20)\\d{2}|Under review|In preparation|In press|Submitted|Accepted|Forthcoming|Preprint)\\s{2,}(\\S.*)$", "i");
  function splitLead(line) {
    const m = String(line).trim().match(LEAD_RX);
    return m ? { label: m[1].trim(), body: m[2].trim() } : null;
  }
  const SMALL = new Set(["and", "of", "in", "on", "for", "the", "to", "a", "an", "at", "by", "with", "&"]);
  const headCase = (t) => (t.length > 3 && t === t.toUpperCase() ? t.toLowerCase().split(/(\s+)/).map((w, k) => (k > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join("") : t);
  const LINK_TOKEN = /^(?:https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|doi:\s?10\.\S+|10\.\d{4,9}\/\S+|(?:[a-z0-9-]+\.)+(?:com|org|net|io|fi|edu|gov|ir|de|uk|eu|se|ac\.[a-z]{2}|co\.[a-z]{2})(?:\/\S*)?)$/i;
  function linkFor(text, kind) {
    const t = String(text || "").trim().replace(/[.,;:)\]]+$/, "");
    const orcid = t.match(/\b(\d{4}-\d{4}-\d{4}-\d{3}[\dX])\b/);
    if (orcid && (kind === "orcid" || /orcid/i.test(t))) return "https://orcid.org/" + orcid[1];
    if (kind === "phone") { const d = t.replace(/[^\d+]/g, ""); return d.length >= 7 ? "tel:" + d : null; }
    if (!LINK_TOKEN.test(t)) return null;
    if (/@/.test(t) && !/\//.test(t)) return "mailto:" + t;
    if (/^doi:/i.test(t)) return "https://doi.org/" + t.replace(/^doi:\s?/i, "");
    if (/^10\.\d{4,9}\//.test(t)) return "https://doi.org/" + t;
    return /^https?:\/\//i.test(t) ? t : "https://" + t;
  }
  function contactKind(item) {
    const s = item.toLowerCase();
    if (/@/.test(s)) return "mail";
    if (/linkedin/.test(s)) return "in";
    if (/orcid|\b\d{4}-\d{4}-\d{4}-\d{3}[\dx]\b/.test(s)) return "orcid";
    if (/scholar/.test(s)) return "scholar";
    if (/github/.test(s)) return "gh";
    if (/https?:|www\.|\.[a-z]{2,}\//.test(s)) return "web";
    if (/^\+?[\d\s()\-./]{7,}$/.test(item.trim())) return "phone";
    return "pin";
  }

  // Split on commas that are not inside brackets.
  function topSplit(s, sep) {
    const out = []; let depth = 0, cur = "";
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === "(" || ch === "[") depth++;
      else if ((ch === ")" || ch === "]") && depth > 0) depth--;
      if (depth === 0 && s.startsWith(sep, k)) { out.push(cur); cur = ""; k += sep.length - 1; continue; }
      cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
  }
  const DEPT_RX = /\b(?:Unit|Group|Department|Dept|Faculty|Division|Lab|Laboratory|Section|Programme|Program|Team|Institute of|School of)\b/i;
  const ORG_RX = /\b(?:Universit\w*|Institut\w*|College|School|Hospital|Clinic|Cent(?:re|er)|Oyj?|AB|Ltd|Inc|GmbH|Company|Corporation|Pharma\w*|Biotech\w*|Laborator\w*|Foundation|Academy|Udemy|Coursera|edX)\b/i;

  async function build(text, opts) {
    opts = opts || {};
    const justify = opts.justify !== false;
    await loadJsPdf();
    const { jsPDF } = root.jspdf;
    const doc = new jsPDF({ unit: "pt", format: [PAGE_W, PAGE_H], compress: true });
    let SERIF = "times", SANS = "helvetica";
    EXT = false;
    try {
      const f = await loadFonts();
      for (const [fam, styles] of Object.entries(f)) for (const [style, data] of Object.entries(styles)) { doc.addFileToVFS(fam + "-" + style + ".ttf", data); doc.addFont(fam + "-" + style + ".ttf", fam, style); }
      SERIF = "Newsreader"; SANS = "Geist"; EXT = true;
    } catch (e) { /* fall back to built-in Times and Helvetica */ }
    const sansStyle = (s) => (SANS === "helvetica" ? (s === "semibold" || s === "bold" ? "bold" : s === "italic" ? "italic" : "normal") : s);
    const dropped = new Set();
    const color = (c) => doc.setTextColor(c[0], c[1], c[2]);
    // Kerning of a string in 1/1000 em for the current font, and its width as a browser would set it.
    let curKey = "";
    const setKey = (fam, style) => { curKey = fam + "-" + style; };
    const kern = (t) => { const k = KERN && KERN[curKey]; if (!k) return 0; const a = [...t]; let sum = 0; for (let j = 1; j < a.length; j++) sum += k[a[j - 1] + a[j]] || 0; return sum; };
    // Browsers place each glyph on whole pixels: the reference's advances are round(width px) + round(kerning px)
    // for 99.8% of Geist glyphs, so words measured this way are exactly as wide as there (1 px = 0.75 pt).
    const advCache = new Map();
    const tw = (t) => {
      const size = doc.getFontSize();
      if (curKey.indexOf("Geist-") !== 0 || !KERN) return doc.getTextWidth(t) + kern(t) * size / 1000;
      const k = KERN[curKey] || {}, a = [...t];
      let px = 0;
      for (let j = 0; j < a.length; j++) {
        const ck = curKey + size + a[j];
        let w = advCache.get(ck);
        if (w === undefined) { w = Math.round(doc.getTextWidth(a[j]) / 0.75); advCache.set(ck, w); }
        px += w;
        if (j > 0) px += Math.round((k[a[j - 1] + a[j]] || 0) * size / 1000 / 0.75);
      }
      return px * 0.75;
    };
    // Draw one word so that its width matches the kerned width.
    const word = (t, x, yy) => { const n = [...t].length, k = tw(t) - doc.getTextWidth(t); if (n > 1 && Math.abs(k) > 0.001) doc.text(t, x, yy, { charSpace: k / (n - 1) }); else doc.text(t, x, yy); };
    const phraseW = (t) => { const sp = tw(" "); return String(t).split(/(\s+)/).reduce((a, w) => a + (!w ? 0 : /^\s+$/.test(w) ? sp * w.length : tw(w)), 0); };
    // Draw a phrase word by word; returns its width.
    const phrase = (t, x, yy) => { let cx = x; const sp = tw(" "); String(t).split(/(\s+)/).forEach((w) => { if (!w) return; if (/^\s+$/.test(w)) { cx += sp * w.length; return; } word(w, cx, yy); cx += tw(w); }); return cx - x; };
    const sans = (style, size) => { doc.setFont(SANS, sansStyle(style)); doc.setFontSize(size); setKey(SANS, sansStyle(style)); };
    const serif = (size) => { doc.setFont(SERIF, "normal"); doc.setFontSize(size); setKey(SERIF, "normal"); };

    // y is the baseline of the last line drawn. place() moves to the next baseline, starting a new page when needed.
    let y = TOP, prev = "start", lastFirstBaseline = 0, lastFirstPage = 1;
    const bullets = [];
    // On a new page the first baseline sits one ascent below the top margin (Geist 1.075 em, Newsreader 0.964 em, measured).
    const place = (gap, size, need, isSerif) => {
      if (y + gap + (need || 0) > BOTTOM) { doc.addPage([PAGE_W, PAGE_H]); y = TOP + size * (isSerif ? 0.964 : 1.075); return; }
      y += gap;
    };

    // Rich text: segments [{t, s: style, c: colour}], wrapped to width; first baseline placed with `gap`.
    function rich(segs, x, width, size, gap, lh, noJustify) {
      lh = lh || size * 1.5;
      const words = [];
      segs.forEach((sg) => String(sg.t).split(/(\s+)/).forEach((w) => {
        if (!w) return;
        const st = sg.s || "normal", c = sg.c || TEXT;
        const m = /^\s/.test(w) ? null : w.match(/^(.*?)([.,;:)\]]*)$/);
        const url = m && m[1] ? linkFor(m[1]) : null;
        if (url) { words.push({ t: m[1], s: st, c: /^doi:/i.test(m[1]) ? c : sg.lc || MUTED, link: url }); if (m[2]) words.push({ t: m[2], s: st, c }); }
        else words.push({ t: w, s: st, c });
      }));
      const lines = [[]];
      let lineW = 0;
      for (const w of words) {
        sans(w.s, size);
        const ww = /^\s+$/.test(w.t) ? tw(" ") * w.t.length : tw(w.t);
        const isSpace = /^\s+$/.test(w.t);
        if (!isSpace && lineW + ww > width && lines[lines.length - 1].length) { lines.push([]); lineW = 0; }
        if (isSpace && !lines[lines.length - 1].length) continue;
        lines[lines.length - 1].push({ ...w, w: ww });
        lineW += ww;
      }
      const drawWord = (wd, x0) => {
        sans(wd.s, size); color(wd.c);
        word(wd.t, x0, y);
        if (wd.link) doc.link(x0, y - size * 0.8, wd.w, size * 1.05, { url: wd.link });
      };
      lines.forEach((ln, li) => {
        while (ln.length && /^\s+$/.test(ln[ln.length - 1].t)) ln.pop();
        place(li === 0 ? gap : lh, size, 2);
        if (li === 0) { lastFirstBaseline = y; lastFirstPage = doc.getNumberOfPages(); }
        let cx = x;
        // Justify every wrapped line except the last one, unless the gaps would get too wide.
        const gaps = ln.filter((w) => /^\s+$/.test(w.t)).length;
        const natural = ln.reduce((a, w) => a + w.w, 0);
        sans("normal", size);
        const spaceW = tw(" ");
        const extra = width - natural;
        const per = justify && !noJustify && li < lines.length - 1 && gaps > 0 && extra > 0 && extra / gaps <= spaceW * 2.5 ? extra / gaps : 0;
        // Every word is drawn on its own (with its kerned width); spaces are the gaps between words.
        for (const r of ln) {
          if (/^\s+$/.test(r.t)) { cx += r.w + per; continue; }
          drawWord(r, cx);
          cx += r.w;
        }
      });
    }
    const C = (t) => clean(t, dropped);

    // ---------- parse ----------
    const raw0 = String(text || "").replace(/\r/g, "").split("\n");
    // A bullet character alone on its line belongs to the next line of text.
    for (let k = 0; k < raw0.length - 1; k++) {
      if (!/^\s*[•\-*▪●◦·▸▹►‣⁃■□➢➤○]\s*$/.test(raw0[k])) continue;
      let j = k + 1;
      while (j < raw0.length && !raw0[j].trim()) j++;
      if (j < raw0.length && !isHeadingText(raw0[j].trim())) { raw0[j] = raw0[k].trim() + " " + raw0[j].trim(); raw0.splice(k, j - k); k--; }
    }
    // Text read from a PDF often breaks one bullet into several lines; join such continuation lines back to their bullet.
    const raw = [];
    raw0.forEach((l) => {
      const prev = raw[raw.length - 1];
      const t = l.trim();
      const cont = prev != null && BULLET.test(prev) && t && !BULLET.test(l) && !NUMBERED.test(l) && !isHeadingText(t) && !splitDate(t) && !/^[^:]{2,38}:\s/.test(t) &&
        (/^[a-z(]/.test(t) || /(?:[,&\/\-]|\b(?:of|and|or|the|a|an|to|in|on|for|with|by|at|from|as|using|via|into))$/i.test(prev.trim()));
      if (cont) raw[raw.length - 1] = prev.replace(/\s+$/, "") + " " + t; else raw.push(l);
    });
    for (let k = raw.length - 1; k >= 0; k--) if (/^[^|]{2,60}\|\s*\d{1,3}\s*$/.test(raw[k].trim()) && !/@|\+?\d{6,}/.test(raw[k])) raw.splice(k, 1);
    // A date range alone on its own line belongs to the entry it sits under (title above) or, failing that, the line below it.
    const dateOnly = (t) => { const m = t.match(DATE_RX()); return m && t.replace(m[0], "").replace(/[\s,;|()\-–—]+/g, "") === ""; };
    const isPlain = (t) => t && t.trim() && !BULLET.test(t) && !NUMBERED.test(t) && !isHeadingText(t.trim()) && !splitDate(t.trim()) && !dateOnly(t.trim());
    for (let k = 1; k < raw.length; k++) {
      const t = raw[k].trim();
      if (!t || !dateOnly(t)) continue;
      let j = k;
      while (j - 1 >= 0 && k - (j - 1) <= 2 && isPlain(raw[j - 1])) j--;
      if (j < k && j > 0) { raw[j] = raw[j].replace(/\s+$/, "") + "   " + t; raw.splice(k, 1); k--; continue; }
      if (k + 1 < raw.length && isPlain(raw[k + 1])) { raw[k + 1] = raw[k + 1].replace(/\s+$/, "") + "   " + t; raw.splice(k, 1); k--; }
    }
    let i = raw.findIndex((l) => l.trim());
    if (i < 0) throw new Error("empty");
    const name = C(raw[i].trim());
    const surname = (name.split(/\s+/).pop() || "").replace(/[^A-Za-zÀ-ž'\-]/g, "");
    i++;
    const header = [];
    while (i < raw.length && !isHeadingText(raw[i])) {
      const t = raw[i].trim();
      // A link or word broken at a hyphen at the end of a line (e.g. "linkedin.com/in/mahdi-" + "tajbakhsh") is one item.
      if (t && header.length && /[A-Za-z0-9]-$/.test(header[header.length - 1]) && /^[a-z0-9]/.test(t)) header[header.length - 1] += t;
      else if (t) header.push(t);
      i++;
    }
    let subtitle = "";
    if (header.length && !/@|https?:|www\.|\||\d{5,}|linkedin|github/i.test(header[0]) && header[0].length <= 90) subtitle = header.shift();
    const contacts = [];
    header.forEach((l) => l.split(/\s+[|•·]\s+|\s{3,}/).map((x) => x.trim()).filter(Boolean).forEach((x) => contacts.push(x)));

    // ---------- header ----------
    place(21.0, S_NAME);
    serif(S_NAME); color(INK); phrase(name, ML, y);
    if (subtitle) { place(GAP.nameSub, S_SUB); sans("normal", S_SUB); color(ACCENT); phrase(C(subtitle), ML, y); }
    if (contacts.length) {
      sans("normal", S_SMALL);
      const sep = "  ·  ", sepW = phraseW(sep);
      let cx = ML;
      place(subtitle ? GAP.subContact : GAP.nameContact, S_SMALL);
      contacts.forEach((c, k) => {
        const t = C(c), w = phraseW(t);
        // Like a browser: the separator stays at the end of a line and the next item wraps when it does not fit.
        if (k > 0 && cx + w > ML + W) { cx = ML; place(LH_SMALL, S_SMALL); }
        color(MUTED); phrase(t, cx, y);
        if (k < contacts.length - 1) { phrase(sep, cx + w, y); }
        const url = linkFor(t, contactKind(c));
        if (url) doc.link(cx, y - S_SMALL * 0.8, w, S_SMALL * 1.05, { url });
        cx += w + (k < contacts.length - 1 ? sepW : 0);
      });
    }
    prev = "contact";

    // ---------- body ----------
    let section = "";
    const sectionIs = (rx) => rx.test(section);
    const dotList = (v) => topSplit(v, ", ").join(" · ");
    const gapFor = (kind) => {
      if (prev === "heading") return GAP.afterHead;
      if (kind === "title") return GAP.entry;
      if (kind === "sub") return prev === "title" ? GAP.titleSub : prev === "sub" ? LH_SMALL : LH;
      if (kind === "info") return prev === "title" ? GAP.titleInfo : LH;
      if (kind === "bullet") return prev === "title" ? GAP.titleBullet : prev === "sub" || prev === "info" ? GAP.subBullet : prev === "bullet" ? LH : GAP.titleBullet;
      if (kind === "skillsline") return prev === "title" ? GAP.titleSub : GAP.bulletSkills;
      if (kind === "pub") return prev === "pub" ? GAP.pub : LH;
      if (kind === "ref") return prev === "ref" ? GAP.ref : LH;
      if (kind === "row") return prev === "row" ? GAP.row : LH;
      if (kind === "para") return prev === "blank" ? LH + 7 : LH;
      return LH;
    };
    let blank = false;
    for (; i < raw.length; i++) {
      const line = raw[i];
      const t = line.trim();
      if (!t) { blank = true; continue; }
      if (blank && prev === "para") prev = "blank";
      blank = false;

      if (isHeadingText(t)) {
        section = t.toLowerCase();
        place(prev === "contact" ? 35.25 : GAP.toHead, S_HEAD, GAP.afterHead + LH * 2, true);
        serif(S_HEAD); color(ACCENT); phrase(C(headCase(t)), ML, y);
        prev = "heading";
        continue;
      }

      // Publications: no numbers; the candidate's name bold, the journal italic, links grey
      if (sectionIs(/publication|paper|article/)) {
        const lead = splitLead(t);
        let body = C((lead ? lead.body : t).replace(BULLET, "").replace(NUMBERED, ""));
        if (lead && !body.toLowerCase().includes(lead.label.toLowerCase())) body += " (" + C(lead.label) + ")";
        const marks = [];
        if (surname.length > 1) { const rx = new RegExp("\\b" + surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:\\s+[A-Z]{1,3}\\b)?", "g"); let m; while ((m = rx.exec(body))) marks.push([m.index, m.index + m[0].length, "bold"]); }
        // Journal or book title: the sentence that names a journal, or the one right after "In: editors."
        const segs0 = []; { const rx = /(?:^|\.\s+)([A-Z][^.]*?(?:\.(?=\S)[^.]*?)*)(?=\.\s|\.?$|\s\(|;|,\s*(?:19|20)\d{2})/g; let m; while ((m = rx.exec(body))) { const st = m.index + m[0].indexOf(m[1]); segs0.push([st, st + m[1].length, m[1]]); if (rx.lastIndex === m.index) rx.lastIndex++; } }
        let jSeg = segs0.find((g) => /\b(?:Journal|Letters|Reports|Proceedings|Transactions|Communications|Nature|Science|Cell|Bioinformatics|Genome|Nucleic|PLOS|BMC|Frontiers|Scientific|Cancer Research|Chemistry)\b/.test(g[2]) && g[2].split(/\s+/).length <= 10 && !/\b(?:Evaluation|Synthesis|Analysis|Characterization|Integrating|Overcoming|Effects?)\b/.test(g[2]));
        const inM = body.match(/\bIn:\s[^.]+(?:\.[^.]+?)?\.\s+([A-Z][^.;]{5,140})/);
        if (!jSeg && inM) { const st = body.indexOf(inM[1], inM.index); jSeg = [st, st + inM[1].length]; }
        if (jSeg) { let [a0, b0] = jSeg; const tail = body.slice(a0, b0).match(/\s*\((?:under review|in press|in preparation|submitted)\)\s*$/i); if (tail) b0 -= tail[0].length; marks.push([a0, b0, "italic"]); }
        marks.sort((a, b) => a[0] - b[0]);
        const segs = []; let p = 0;
        marks.forEach(([a, b, st]) => { if (a < p) return; if (a > p) segs.push({ t: body.slice(p, a) }); segs.push({ t: body.slice(a, b), s: st }); p = b; });
        if (p < body.length) segs.push({ t: body.slice(p) });
        rich(segs, ML, W, S_BODY, gapFor("pub"));
        prev = "pub";
        continue;
      }

      // References: the referee's name in semibold
      if (sectionIs(/reference|referee/)) {
        const body = C(t.replace(BULLET, "").replace(NUMBERED, ""));
        const c = body.indexOf(", ");
        const segs = c > 2 && c <= 50 ? [{ t: body.slice(0, c), s: "semibold", c: INK }, { t: body.slice(c) }] : [{ t: body }];
        rich(segs, ML, W, S_BODY, gapFor("ref"));
        prev = "ref";
        continue;
      }

      // Bullets: a 3 pt square at the margin (with an invisible bullet character for text readers), text indented
      if (BULLET.test(line) || NUMBERED.test(line)) {
        const body = C(t.replace(BULLET, "").replace(NUMBERED, ""));
        rich([{ t: body }], TEXT_X, ML + W - TEXT_X, S_BODY, gapFor("bullet"));
        prev = "bullet";
        bullets.push({ page: lastFirstPage, yFirst: lastFirstBaseline });
        continue;
      }

      // "Skills: ..." under a job: small label in the accent colour, list in grey
      const sk = t.match(/^skills\s*[:·]\s*(.+)$/i);
      if (sk && !sectionIs(/skill/)) {
        rich([{ t: "Skills · ", c: ACCENT }, { t: C(sk[1]), c: MUTED }], ML, W, S_SMALL, gapFor("skillsline"), LH_SMALL, true);
        prev = "skillsline";
        continue;
      }

      // Title row with the date on the right: role in semibold, organisation in regular, department on a grey italic line
      let sd = splitDate(t);
      if (!sd) { const ld = splitLead(t); if (ld) sd = { title: ld.body, date: ld.label }; }
      if (sd && sd.title) {
        const date = C(sd.date);
        let title = C(sd.title), info = "";
        const g = title.match(/^(.*?)\.\s+((?:GPA|Grade|CGPA)\b.*)$/i);
        if (g) { title = g[1]; info = g[2]; }
        const parts = topSplit(title, ", ");
        const role = parts.shift() || title;
        let org = parts.join(", "), dept = "";
        // Department, faculty, unit or group names before the organisation go to the grey italic line below.
        const oi = parts.map((x) => ORG_RX.test(x)).lastIndexOf(true);
        if (oi > 0) {
          const d = parts.slice(0, oi).filter((x) => DEPT_RX.test(x));
          if (d.length) { dept = d.join(", "); org = parts.filter((x) => !d.includes(x)).join(", "); }
        }
        sans("normal", S_SMALL);
        const dw = phraseW(date);
        rich([{ t: role, s: "semibold", c: INK }].concat(org ? [{ t: ", " + org }] : []), ML, W - dw - 14, S_BODY, gapFor("title"));
        const curPage = doc.getNumberOfPages();
        doc.setPage(lastFirstPage);
        sans("normal", S_SMALL); color(MUTED); phrase(date, ML + W - dw, lastFirstBaseline);
        doc.setPage(curPage);
        prev = "title";
        if (dept) { rich([{ t: dept, s: "italic", c: MUTED }], ML, W, S_SMALL, gapFor("sub"), LH_SMALL, true); prev = "sub"; }
        if (info) { rich([{ t: info, c: MUTED }], ML, W, S_BODY, gapFor("info"), null, true); prev = "info"; }
        continue;
      }

      // Skills rows "Label: a, b, c" and plain skill lists: label in semibold, items separated by middle dots
      const kv = t.match(/^([^:]{2,38}):\s+(.+)$/);
      if (sectionIs(/skill|tool|technolog|competenc|expertise/)) {
        const segs = kv ? [{ t: C(kv[1]) + ": ", s: "semibold" }, { t: C(dotList(kv[2])) }] : [{ t: C(dotList(t)) }];
        rich(segs, ML, W, S_BODY, gapFor("row"));
        prev = "row";
        continue;
      }
      if (sectionIs(/language/)) {
        rich([{ t: C(dotList(t)) }], ML, W, S_BODY, gapFor("para"));
        prev = "para";
        continue;
      }

      // A line right after a title row is its department or institution (grey italic); anything else is a paragraph
      // Grade lines under a degree: regular grey; any other line right after a title row: grey italic department line
      if ((prev === "title" || prev === "sub" || prev === "info") && /^(?:GPA|CGPA|Grade)\b/i.test(t)) {
        rich([{ t: C(t), c: MUTED }], ML, W, S_BODY, gapFor("info"), null, true);
        prev = "info";
        continue;
      }
      // A full sentence under a title row is a bullet that lost its marker (e.g. text pasted from a PDF), not a department line.
      if ((prev === "title" || prev === "sub" || prev === "bullet") && /[.!?]$/.test(t) && t.split(/\s+/).length >= 6) {
        rich([{ t: C(t) }], TEXT_X, ML + W - TEXT_X, S_BODY, gapFor("bullet"));
        prev = "bullet";
        bullets.push({ page: lastFirstPage, yFirst: lastFirstBaseline });
        continue;
      }
      if (prev === "title" || prev === "sub") {
        rich([{ t: C(t), s: "italic", c: MUTED }], ML, W, S_SMALL, gapFor("sub"), LH_SMALL, true);
        prev = "sub";
        continue;
      }
      rich([{ t: C(t) }], ML, W, S_BODY, gapFor("para"));
      prev = "para";
    }

    // Bullet squares (drawn after the text so page changes inside a bullet are handled)
    const pages = doc.getNumberOfPages();
    for (const b of bullets) {
      doc.setPage(b.page);
      doc.setFillColor(TEXT[0], TEXT[1], TEXT[2]);
      doc.rect(BULLET_X, b.yFirst - 4.5, 3, 3, "F");
      sans("normal", S_BODY); color(TEXT);
      doc.text("•", BULLET_X, b.yFirst, { renderingMode: "invisible" });
    }
    doc.setPage(pages);

    doc.setProperties({ title: (name || "CV") + " CV", subject: "Curriculum vitae", creator: "" });
    const file = (name || "CV").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "") + "_CV.pdf";
    return { doc, file, dropped: [...dropped], serif: SERIF !== "times", sans: SANS !== "helvetica" };
  }

  root.CVPDF = { build };
})(window);
