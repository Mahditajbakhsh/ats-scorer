// ATS parsing simulator tests. Run with: npm test (Node 18+)
// PDF tests read the synthetic CVs in test/fixtures with pdf.js (devDependency pdfjs-dist, the version the
// app serves). DOCX files are built inside the tests. All names and contact details are fictional.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
require("../public/engine.js");
require("../public/docxzip.js");
require("../public/atsparse.js");
const { ATSParse, DocxZip } = globalThis;

const FIX = path.join(__dirname, "fixtures");
let pdfjs = null;
try {
  // pdf.js prints a warning about optional canvas rendering in Node; text extraction does not need it.
  const warn = console.warn, log = console.log;
  console.warn = console.log = () => {};
  pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
  console.warn = warn; console.log = log;
} catch (e) { pdfjs = null; }
const FONTS = path.join(__dirname, "..", "node_modules", "pdfjs-dist", "standard_fonts") + path.sep;
async function loadPdf(name) {
  const quiet = console.log; console.log = () => {};
  try {
    const doc = await ATSParse.collectPdf(pdfjs, new Uint8Array(fs.readFileSync(path.join(FIX, name))), { standardFontDataUrl: FONTS, verbosity: 0 });
    return doc;
  } finally { console.log = quiet; }
}
const pdfTest = (name, fn) => test(name, { skip: pdfjs ? false : "pdfjs-dist is not installed (npm install)" }, fn);
const codes = (sim) => sim.issues.map((i) => i.code);
const issue = (sim, code) => sim.issues.find((i) => i.code === code);

// ---------- PDF: integration with pdf.js ----------
pdfTest("PDF: the text for scoring is unchanged from the reader it replaced", async () => {
  for (const f of ["single", "twocol", "table", "headerfooter", "complex", "scanned"]) {
    const doc = await loadPdf(f + ".pdf");
    const want = fs.readFileSync(path.join(FIX, f + ".expected.txt"), "utf8").trim();
    assert.strictEqual(ATSParse.pdfToText(doc).text.trim(), want, f);
  }
});

pdfTest("PDF: a clean single-column CV gives no problems and finds the contact details", async () => {
  const sim = ATSParse.simulatePdf(await loadPdf("single.pdf"));
  assert.deepStrictEqual(sim.counts, { high: 0, medium: 0, low: 0, info: 0 }, JSON.stringify(sim.issues));
  assert.strictEqual(sim.contacts.email.value, "alex.example@example.com");
  assert.match(sim.contacts.phone.value, /\+358 40 000 0000/);
  assert.ok(["summary", "experience", "education", "skills", "languages"].every((s) => sim.sections.includes(s)));
  assert.match(sim.text, /^Alex Example\n/);
});

pdfTest("PDF: two columns are found and the mixed lines are named", async () => {
  const doc = await loadPdf("twocol.pdf");
  const sim = ATSParse.simulatePdf(doc);
  const c = issue(sim, "columns");
  assert.ok(c, codes(sim).join());
  assert.strictEqual(c.severity, "high");
  assert.strictEqual(c.page, 1);
  // The sidebar heading and the main heading end up on one line for a row-by-row reader.
  assert.ok(c.lines.some((n) => /Contact\s+Profile/.test(sim.lines[n - 1].text)));
  assert.strictEqual(ATSParse.parseFlags(sim).multiColumn, true);
  assert.strictEqual(ATSParse.pdfToText(doc).parse.multiColumn, true);
});

pdfTest("PDF: right-aligned dates are not mistaken for a second column", async () => {
  for (const f of ["single.pdf", "headerfooter.pdf"]) {
    const sim = ATSParse.simulatePdf(await loadPdf(f));
    assert.ok(!codes(sim).includes("columns"), f);
  }
});

pdfTest("PDF: a table with borders is found with its rows and columns", async () => {
  const sim = ATSParse.simulatePdf(await loadPdf("table.pdf"));
  const t = sim.issues.filter((i) => i.code === "table");
  assert.ok(t.length >= 1);
  assert.strictEqual(t[0].params.cols, 3);
  assert.strictEqual(t[0].params.rows, 4);
  assert.match(t[0].excerpt, /Period\s+Role\s+Organisation/);
  assert.ok(ATSParse.parseFlags(sim).tables >= 1);
});

pdfTest("PDF: repeated header and footer lines are found; the footer with contact details matters more", async () => {
  const doc = await loadPdf("headerfooter.pdf");
  const sim = ATSParse.simulatePdf(doc);
  const rh = sim.issues.filter((i) => i.code === "runningHeader");
  assert.strictEqual(rh.length, 2);
  const footer = rh.find((i) => /example\.com/.test(i.excerpt));
  assert.strictEqual(footer.severity, "medium");
  assert.strictEqual(footer.lines.length, 2);
  // The simulated reading keeps them; the cleaned text for scoring drops them.
  assert.strictEqual(sim.lines.filter((l) => /Curriculum Vitae/.test(l.text)).length, 2);
  assert.ok(!/Curriculum Vitae/.test(ATSParse.pdfToText(doc).text));
});

pdfTest("PDF: an image-only page is reported as scanned, with no other noise", async () => {
  const sim = ATSParse.simulatePdf(await loadPdf("scanned.pdf"));
  assert.deepStrictEqual(codes(sim), ["scanned"]);
  assert.strictEqual(sim.text.trim(), "");
});

pdfTest("PDF: tiny text, a link word, odd headings and a missing Experience heading", async () => {
  const sim = ATSParse.simulatePdf(await loadPdf("complex.pdf"));
  const lw = issue(sim, "linkWord");
  assert.strictEqual(lw.params.word, "LinkedIn");
  assert.strictEqual(lw.params.url, "linkedin.com/in/alex-example");
  assert.match(issue(sim, "tinyText").excerpt, /Kubernetes/);
  const odd = sim.issues.filter((i) => i.code === "oddHeading").map((i) => i.params.heading).sort();
  assert.deepStrictEqual(odd, ["My Journey", "Toolbox"]);
  assert.ok(sim.issues.some((i) => i.code === "noSection" && i.params.section === "experience"));
  // Every located issue points at real lines of the simulated reading.
  sim.issues.forEach((i) => i.lines.forEach((n) => assert.ok(n >= 1 && n <= sim.lines.length, i.code)));
});

// ---------- PDF: layout detectors on synthetic pages (no pdf.js) ----------
const item = (s, x, y, extra) => Object.assign({ s, x, y, w: s.length * 5, h: 10, artifact: false }, extra || {});
const page = (items, extra) => Object.assign({ n: 1, width: 600, height: 800, items, links: [], marks: [], rules: [], images: [] }, extra || {});

test("columns: a right column starting at the same x on many rows", () => {
  const items = [];
  for (let k = 0; k < 8; k++) { items.push(item("Left side " + k, 40, 700 - k * 24)); items.push(item("Right column text " + k, 300, 700 - k * 24)); }
  const p = page(items);
  const rows = ATSParse.pageRows(p);
  const c = ATSParse.detectColumns(p, rows, []);
  assert.ok(c && Math.abs(c.x - 300) < 1, JSON.stringify(c));
  assert.strictEqual(c.mixedRows.length, 8);
});

test("columns: right-aligned dates at different x do not count", () => {
  const items = [];
  for (let k = 0; k < 8; k++) { items.push(item("Job title and employer " + k, 40, 700 - k * 30)); items.push(item(k % 2 ? "2019 – 2021" : "Jan 2022 – Present", 480 + (k % 3) * 7, 700 - k * 30)); }
  const p = page(items);
  assert.strictEqual(ATSParse.detectColumns(p, ATSParse.pageRows(p), []), null);
});

test("tables: three or more aligned segments on three rows is a borderless table", () => {
  const items = [];
  for (let k = 0; k < 4; k++) { items.push(item("Cell A" + k, 40, 600 - k * 14)); items.push(item("Cell B" + k, 200, 600 - k * 14)); items.push(item("Cell C" + k, 380, 600 - k * 14)); }
  const p = page(items);
  const t = ATSParse.detectTables(p, ATSParse.pageRows(p));
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].kind, "aligned");
  assert.strictEqual(t[0].rows.length, 4);
});

test("order: a block stored later in the file than where it is shown is reported", () => {
  const items = [];
  for (let k = 1; k < 10; k++) items.push(item("Body line number " + k, 40, 700 - k * 14));
  items.push(item("Contact details shown at the very top", 40, 760)); // drawn last, shown first
  items.push(item("and more of the same top block", 240, 760));
  const sim = ATSParse.simulatePdf({ numPages: 1, pages: [page(items)] });
  const o = issue(sim, "streamOrder");
  assert.ok(o, codes(sim).join());
  assert.strictEqual(sim.lines[o.lines[0] - 1].text.startsWith("Contact details"), true);
});

test("tagged PDF: contact details marked as an artifact are a high risk", () => {
  const items = [item("alex.example@example.com | +358 40 000 0000", 40, 780, { artifact: true })];
  for (let k = 1; k < 30; k++) items.push(item("Experience body text line with words " + k, 40, 760 - k * 14));
  const sim = ATSParse.simulatePdf({ numPages: 1, pages: [page(items)] });
  assert.strictEqual(issue(sim, "artifact").severity, "high");
});

// ---------- DOCX ----------
// A minimal ZIP writer: entries stored, or deflated with zlib, to test both paths of the reader.
function zip(files, deflate) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  for (const [name, text] of Object.entries(files)) {
    const raw = enc.encode(text), data = deflate ? new Uint8Array(zlib.deflateRawSync(raw)) : raw, nm = enc.encode(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(deflate ? 8 : 0, 8); h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(nm.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(deflate ? 8 : 0, 10); c.writeUInt32LE(crc32(raw), 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, nm, data); central.push(c, nm);
    off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 8); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, e]));
}
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="r" xmlns:mc="mc" xmlns:wps="wps" xmlns:a="a"';
const p = (t, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
const body = (inner, sect) => `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${inner}<w:sectPr>${sect || ""}</w:sectPr></w:body></w:document>`;
const CV_BODY = [
  p("Alex Example", "Title"), p("Data Analyst"),
  p("Profile", "Heading1"), p("Data analyst with experience in Python, SQL and statistical modelling of laboratory data."),
  p("Experience", "Heading1"), p("Data Analyst, Example Labs Oy\t2022 – Present"),
  p("Built Python pipelines that clean and validate laboratory measurements for the quality team."),
  p("Education", "Heading1"), p("MSc in Statistics, University of Testville\t2017 – 2019"),
  p("Skills", "Heading1"), p("Python, R, SQL, Git, Docker, Statistics, Data visualisation, Reporting"),
].join("");

test("DOCX: the main text is read in order; header contact details, text boxes and columns are reported", async () => {
  const textbox = `<w:p><w:r><mc:AlternateContent><mc:Choice><w:drawing><wps:txbx><w:txbxContent>${p("Phone +358 40 000 0000")}</w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>${p("Phone +358 40 000 0000")}</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
  const files = {
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": body(CV_BODY + textbox + `<w:p><w:del><w:r><w:delText>deleted words</w:delText></w:r></w:del><w:r><w:t>Kept words</w:t></w:r></w:p>`, '<w:cols w:num="2"/>'),
    "word/header1.xml": `<w:hdr ${W}>${p("alex.example@example.com | Testville")}</w:hdr>`,
    "word/footer1.xml": `<w:ftr ${W}>${p("Page 1")}</w:ftr>`,
  };
  for (const deflate of [false, true]) {
    const d = await DocxZip.readDocx(zip(files, deflate));
    assert.strictEqual(d.textboxes.length, 1, "Fallback copy of the text box is not counted twice");
    assert.strictEqual(d.headers[0].text, "alex.example@example.com | Testville");
    const sim = ATSParse.simulateDocx(d);
    assert.ok(sim.text.includes("Kept words") && !sim.text.includes("deleted words"));
    assert.ok(!sim.text.includes("+358"), "the text box is not part of the simulated reading");
    assert.ok(!sim.text.includes("@"), "the header is not part of the simulated reading");
    assert.strictEqual(issue(sim, "docxHeader").severity, "high");
    assert.strictEqual(issue(sim, "textbox").severity, "high");
    assert.strictEqual(issue(sim, "docxColumns").params.n, 2);
    assert.strictEqual(issue(sim, "noEmail").severity, "high");
    assert.ok(!codes(sim).includes("docxFooter"), "a footer with only a page number is not worth a warning");
    const flags = ATSParse.parseFlags(sim);
    assert.strictEqual(flags.multiColumn, true);
    assert.strictEqual(flags.textBoxesSuspect, true);
  }
});

test("DOCX: tables become tab-separated rows with their location; link words and symbols are reported", async () => {
  const tbl = `<w:tbl><w:tr><w:tc>${p("2022 – Present")}</w:tc><w:tc>${p("Data Analyst")}</w:tc><w:tc>${p("Example Labs Oy")}</w:tc></w:tr><w:tr><w:tc>${p("2019 – 2021")}</w:tc><w:tc>${p("Research Assistant")}</w:tc><w:tc>${p("University of Testville")}</w:tc></w:tr></w:tbl>`;
  const link = `<w:p><w:r><w:t xml:space="preserve">alex.example@example.com · </w:t></w:r><w:hyperlink r:id="rId9"><w:r><w:t>LinkedIn</w:t></w:r></w:hyperlink><w:r><w:sym w:font="Wingdings" w:char="F028"/></w:r></w:p>`;
  const files = {
    "word/document.xml": body(p("Alex Example", "Title") + link + p("Experience", "Heading1") + tbl + CV_BODY.slice(CV_BODY.indexOf("<w:p><w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr><w:r><w:t xml:space=\"preserve\">Education"))),
    "word/_rels/document.xml.rels": '<Relationships><Relationship Id="rId9" Type="hyperlink" Target="https://www.linkedin.com/in/alex-example" TargetMode="External"/></Relationships>',
  };
  const d = await DocxZip.readDocx(zip(files, true));
  const sim = ATSParse.simulateDocx(d);
  const t = issue(sim, "table");
  assert.deepStrictEqual([t.params.rows, t.params.cols], [2, 3]);
  assert.strictEqual(t.lines.length, 2);
  assert.match(sim.lines[t.lines[0] - 1].text, /^2022 – Present {3}Data Analyst {3}Example Labs Oy$/);
  const lw = issue(sim, "linkWord");
  assert.deepStrictEqual([lw.params.word, lw.params.url], ["LinkedIn", "linkedin.com/in/alex-example"]);
  assert.strictEqual(issue(sim, "symbols").params.n, 1);
  assert.ok(!codes(sim).includes("noEmail"));
});

test("DOCX: a Word heading style that is not a standard section name is reported", async () => {
  const d = await DocxZip.readDocx(zip({ "word/document.xml": body(CV_BODY.replace(">Experience<", ">Where I Have Been<")) }));
  const sim = ATSParse.simulateDocx(d);
  assert.deepStrictEqual(sim.issues.filter((i) => i.code === "oddHeading").map((i) => i.params.heading), ["Where I Have Been"]);
  assert.ok(sim.issues.some((i) => i.code === "noSection" && i.params.section === "experience"));
});

test("DOCX: files that are not Word documents are refused with a clear error", async () => {
  await assert.rejects(DocxZip.readDocx(new TextEncoder().encode("plain text, not a zip file at all")), (e) => e.code === "not_zip");
  await assert.rejects(DocxZip.readDocx(zip({ "content.xml": "<x/>" })), (e) => e.code === "no_document");
});

test("DOCX: an entry claiming a huge size is refused before it is decompressed", async () => {
  const z = zip({ "word/document.xml": body(CV_BODY) }, true);
  // Patch the uncompressed size in the central directory to 1 GB.
  const b = Buffer.from(z);
  const cd = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  b.writeUInt32LE(1024 * 1024 * 1024, cd + 24);
  await assert.rejects(DocxZip.readDocx(new Uint8Array(b)), (e) => e.code === "too_big");
});

// ---------- pasted text ----------
test("text: ligatures, icon characters and a missing email are reported with their lines", () => {
  const cv = "Alex Example\n\uE001 Testville\nProfile\nWorked in the \uFB01eld of data quality.\nExperience\nAnalyst 2020 – 2022\nEducation\nMSc 2018 – 2020\nSkills\nPython";
  const sim = ATSParse.simulateText(cv);
  assert.deepStrictEqual(issue(sim, "ligatures").lines, [4]);
  assert.strictEqual(issue(sim, "ligatures").params.plain, "field");
  assert.deepStrictEqual(issue(sim, "icons").lines, [2]);
  assert.ok(issue(sim, "noEmail"));
  assert.ok(!codes(sim).includes("noSection"));
});

test("issues are sorted from most to least serious", () => {
  const sim = ATSParse.simulateText("Alex\n\uE001 x\nno sections here at all, just a long line of plain words to read through");
  const ranks = sim.issues.map((i) => ATSParse.SEV[i.severity]);
  assert.deepStrictEqual(ranks, [...ranks].sort((a, b) => b - a));
});
