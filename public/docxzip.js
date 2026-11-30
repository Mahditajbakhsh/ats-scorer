// Reads the parts of a Word (.docx) file that matter for ATS parsing, without any library.
// A .docx file is a ZIP archive of XML files. The archive is read here and its deflated entries are
// decompressed with the DecompressionStream that browsers and Node 18+ provide.
// Runs in the browser (window.DocxZip) and in Node (globalThis.DocxZip). No network access.
(function (root) {
  "use strict";

  const MAX_ENTRIES = 3000;                 // a normal .docx has a few dozen entries
  const MAX_ENTRY_BYTES = 40 * 1024 * 1024; // per decompressed XML part
  const MAX_TOTAL_BYTES = 80 * 1024 * 1024; // all parts read together

  class DocxError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  // ---------- ZIP ----------
  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

  // Lists the entries of a ZIP archive from its central directory.
  function listZip(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (b.length < 22 || u32(b, 0) !== 0x04034b50) throw new DocxError("not_zip", "This is not a .docx (ZIP) file.");
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (u32(b, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new DocxError("bad_zip", "The .docx file is damaged (no ZIP directory).");
    const count = u16(b, eocd + 10), cdOffset = u32(b, eocd + 16);
    if (count > MAX_ENTRIES) throw new DocxError("too_many", "The .docx file has too many parts.");
    const out = new Map();
    let p = cdOffset;
    const dec = new TextDecoder("utf-8");
    for (let k = 0; k < count; k++) {
      if (p + 46 > b.length || u32(b, p) !== 0x02014b50) throw new DocxError("bad_zip", "The .docx file is damaged (bad ZIP entry).");
      const method = u16(b, p + 10), csize = u32(b, p + 20), usize = u32(b, p + 24);
      const nlen = u16(b, p + 28), xlen = u16(b, p + 30), clen = u16(b, p + 32), lho = u32(b, p + 42);
      const name = dec.decode(b.subarray(p + 46, p + 46 + nlen));
      out.set(name, { name, method, csize, usize, lho });
      p += 46 + nlen + xlen + clen;
    }
    return { bytes: b, entries: out };
  }

  async function inflateRaw(data) {
    if (typeof DecompressionStream === "undefined") throw new DocxError("no_inflate", "This browser cannot decompress .docx files.");
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([data]).stream().pipeThrough(ds);
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_ENTRY_BYTES) { try { await reader.cancel(); } catch (e) {} throw new DocxError("too_big", "A part of the .docx file is too large."); }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  // Reads the named entries (exact names or a RegExp) and returns them as text.
  async function readEntries(zip, wanted) {
    const b = zip.bytes, dec = new TextDecoder("utf-8");
    const res = new Map();
    let total = 0;
    for (const e of zip.entries.values()) {
      if (!wanted.some((w) => (w instanceof RegExp ? w.test(e.name) : w === e.name))) continue;
      const p = e.lho;
      if (p + 30 > b.length || u32(b, p) !== 0x04034b50) throw new DocxError("bad_zip", "The .docx file is damaged (bad local header).");
      const start = p + 30 + u16(b, p + 26) + u16(b, p + 28);
      const raw = b.subarray(start, start + e.csize);
      if (e.usize > MAX_ENTRY_BYTES) throw new DocxError("too_big", "A part of the .docx file is too large.");
      let data;
      if (e.method === 0) data = raw;
      else if (e.method === 8) data = await inflateRaw(raw);
      else throw new DocxError("method", "The .docx file uses an unsupported compression method.");
      total += data.length;
      if (total > MAX_TOTAL_BYTES) throw new DocxError("too_big", "The .docx file is too large.");
      res.set(e.name, dec.decode(data));
    }
    return res;
  }

  // ---------- XML ----------
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
      if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch (x) { return ""; } }
      return ENT[e.toLowerCase()] || m;
    });
  }
  function attr(attrs, name) {
    const m = attrs.match(new RegExp("(?:^|\\s)" + name.replace(/[.:]/g, "\\$&") + '\\s*=\\s*"([^"]*)"'));
    return m ? decodeEntities(m[1]) : null;
  }

  // Walks a WordprocessingML part and returns its paragraphs, tables, text boxes, images, symbols, links and columns.
  // Headers, footers and the main document use the same structure, so one walker serves all of them.
  function walkWordXml(xml, rels) {
    const blocks = [];        // body order: { kind: "p", text, style } or { kind: "row", cells: [text], table, row }
    const textboxes = [];     // { text, after: index of the body block it is anchored in }
    const tables = [];        // { index, rows, cols, firstBlock }
    const links = [];         // { text, url, block }
    let images = 0, symbols = 0, columns = 1;
    const tblStack = [];      // { index, rows, cols, row: [cells], cell: [paragraph texts] }
    let para = null;          // current paragraph text
    let paraStyle = null;
    let inText = false, skip = 0, txbx = 0, fallback = 0;
    let link = null;
    const txbxParas = [];
    const re = /<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    const flushPara = () => {
      if (para == null) return;
      const text = para.replace(/[ \u00A0]+$/g, "");
      if (txbx > 0) txbxParas.push(text);
      else if (tblStack.length) { const t = tblStack[tblStack.length - 1]; if (t.cell) t.cell.push(text); }
      else blocks.push({ kind: "p", text, style: paraStyle });
      para = null; paraStyle = null;
    };
    while ((m = re.exec(xml))) {
      if (m[5] !== undefined) {
        if (inText && !skip && !fallback && para != null) { para += decodeEntities(m[5]); if (link) link.text += decodeEntities(m[5]); }
        continue;
      }
      const close = m[1] === "/", name = m[2], attrs = m[3] || "", selfClose = m[4] === "/";
      if (name === "mc:Fallback") { if (close) fallback = Math.max(0, fallback - 1); else if (!selfClose) fallback++; continue; }
      if (fallback) continue;
      // Deleted text in tracked changes and field instructions are not visible text.
      if (name === "w:del" || name === "w:instrText" || name === "w:delText") { if (close) skip = Math.max(0, skip - 1); else if (!selfClose) skip++; continue; }
      if (skip) continue;
      switch (name) {
        case "w:t": inText = !close && !selfClose; break;
        case "w:tab": if (!close && para != null) para += "\t"; break;
        case "w:br": case "w:cr": if (!close && para != null) para += "\n"; break;
        case "w:p":
          if (close) flushPara();
          else if (selfClose) { para = ""; flushPara(); }
          else { flushPara(); para = ""; }
          break;
        case "w:pStyle": if (!close) paraStyle = attr(attrs, "w:val"); break;
        case "w:sym": if (!close) { symbols++; if (para != null) para += "\uFFFC"; } break;
        case "w:txbxContent": if (close) { txbx = Math.max(0, txbx - 1); if (!txbx) { textboxes.push({ text: txbxParas.join("\n").trim(), after: blocks.length - 1 }); txbxParas.length = 0; } } else if (!selfClose) txbx++; break;
        case "a:blip": case "v:imagedata": if (!close) images++; break;
        case "w:hyperlink":
          if (close) { if (link) { link.text = link.text.trim(); if (link.text) links.push(link); } link = null; }
          else if (!selfClose) { const id = attr(attrs, "r:id"); link = { text: "", url: (id && rels && rels.get(id)) || attr(attrs, "w:anchor") || "", block: blocks.length }; }
          break;
        case "w:cols": if (!close) { const n = Number(attr(attrs, "w:num") || 1); if (n > columns) columns = n; } break;
        case "w:tbl":
          if (!close && !selfClose) { flushPara(); tblStack.push({ index: tables.length, rows: 0, cols: 0, row: null, cell: null, firstBlock: blocks.length }); tables.push(null); }
          else if (close) { const t = tblStack.pop(); if (t) tables[t.index] = { index: t.index, rows: t.rows, cols: t.cols, firstBlock: t.firstBlock }; }
          break;
        case "w:tr": {
          const t = tblStack[tblStack.length - 1];
          if (!t) break;
          if (!close && !selfClose) t.row = [];
          else if (close && t.row) {
            t.rows++; t.cols = Math.max(t.cols, t.row.length);
            // A nested table's row is written into the cell of the outer table that contains it.
            const cells = t.row.map((c) => c.replace(/\s+/g, " ").trim());
            if (tblStack.length > 1) { const outer = tblStack[tblStack.length - 2]; if (outer.cell) outer.cell.push(cells.join(" ")); }
            else if (txbx > 0) txbxParas.push(cells.join("\t"));
            else blocks.push({ kind: "row", cells, table: t.index, row: t.rows });
            t.row = null;
          }
          break;
        }
        case "w:tc": {
          const t = tblStack[tblStack.length - 1];
          if (!t) break;
          if (!close && !selfClose) { flushPara(); t.cell = []; }
          else if (close) { flushPara(); if (t.row && t.cell) t.row.push(t.cell.join(" ")); t.cell = null; }
          break;
        }
        default: break;
      }
    }
    flushPara();
    return { blocks, textboxes, tables: tables.filter(Boolean), links, images, symbols, columns };
  }

  function parseRels(xml) {
    const map = new Map();
    if (!xml) return map;
    const re = /<Relationship\b([^>]*)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const id = attr(m[1], "Id"), target = attr(m[1], "Target"), mode = attr(m[1], "TargetMode");
      if (id && target && (mode === "External" || /^https?:|^mailto:/i.test(target))) map.set(id, target);
    }
    return map;
  }

  // Reads a .docx file (ArrayBuffer or Uint8Array) into the structure used by the ATS parsing simulator.
  async function readDocx(buf) {
    const zip = listZip(buf);
    if (!zip.entries.has("word/document.xml")) throw new DocxError("no_document", "The file has no Word document part (word/document.xml).");
    const parts = await readEntries(zip, ["word/document.xml", "word/_rels/document.xml.rels", /^word\/(header|footer)\d*\.xml$/, /^word\/_rels\/(header|footer)\d*\.xml\.rels$/]);
    const main = walkWordXml(parts.get("word/document.xml"), parseRels(parts.get("word/_rels/document.xml.rels")));
    const side = (kind) => [...parts.keys()].filter((n) => new RegExp("^word/" + kind + "\\d*\\.xml$").test(n)).sort().map((n) => {
      const w = walkWordXml(parts.get(n), parseRels(parts.get(n.replace(/^word\//, "word/_rels/") + ".rels")));
      const text = w.blocks.map((b) => (b.kind === "row" ? b.cells.join("\t") : b.text)).concat(w.textboxes.map((t) => t.text)).join("\n").trim();
      return { part: n.replace(/^word\//, ""), text, images: w.images };
    }).filter((x) => x.text || x.images);
    return {
      blocks: main.blocks, textboxes: main.textboxes.filter((t) => t.text), tables: main.tables, links: main.links,
      images: main.images, symbols: main.symbols, columns: main.columns,
      headers: side("header"), footers: side("footer"),
    };
  }

  root.DocxZip = { readDocx, listZip, readEntries, walkWordXml, parseRels, decodeEntities, DocxError };
})(typeof window !== "undefined" ? window : globalThis);
