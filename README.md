# ATS Scorer

Scores how well a CV matches a job ad, simulating what applicant tracking systems (ATS) look at. Runs on Cloudflare Workers.

Live: https://ats-scorer.mahditajbakhsh71.workers.dev

## Features

* **Rule-based score**, computed entirely in the browser (`public/engine.js`). Seven parts: keywords, job title, degree, years of experience, languages, date consistency and file readability.
* **Knockout criteria** (required language, degree, years of experience, work permit, driving licence) are shown separately from the score as pass, fail or unknown. Missing information counts as unknown, not as a fail. (Idea from [sliday/resume-job-matcher](https://github.com/sliday/resume-job-matcher).)
* **Date consistency:** end before start, future dates, mixed date formats and gaps of more than 6 months. Study periods are not counted as gaps. (A similar criterion exists in [srbhr/Resume-Matcher](https://github.com/srbhr/Resume-Matcher).)
* **Job ad from a link:** paste the link of a job ad and its text is fetched by the Worker, without any AI model or API key. Oracle Recruiting (Oracle Cloud HCM), Workday, Greenhouse, Lever and SmartRecruiters ads are read through the public JSON endpoints their own pages use; other sites through the schema.org JobPosting data most job pages embed, or the main text of the page. Pages that build their content only with JavaScript and embed no job data are reported, and the text can then be pasted by hand. Only public http(s) addresses are fetched.
* **ATS parsing simulator** (`public/atsparse.js`, `public/docxzip.js`): shows the CV as a simple parser reads it, with numbered lines, and lists the problems with where they are (page and line), an example of the text, why it matters and what to change. Everything runs in the browser. PDF: two columns side by side (found from a vertical gap with the right-hand text starting at the same x on many rows, so a right-aligned date column does not count), tables (crossing border lines, or three or more blocks lined up on three or more rows), text stored in the file in a different order than shown, lines repeated at the top or bottom of every page, text marked as page decoration in tagged PDFs, pages that are only a picture, pictures, very small text, words such as "LinkedIn" whose address is only in the link, icon characters, unreadable characters and joined letters such as "ﬁ". DOCX (read straight from the file's XML, not through mammoth): text in the Word header or footer (higher risk when it holds the contact details), text boxes, tables with their rows and columns, Word's column layout, pictures, symbol-font characters and link words. For every file: missing standard headings, headings with unusual names and missing contact details. It is a model of a simple parser, not of any particular ATS; the page says so. The findings also feed the existing readability part of the score (columns, tables, text boxes).
* **File checks:** PDF and DOCX are parsed in the browser (pdf.js, mammoth). When a PDF is read, lines that only broke because they reached the right edge are joined again, running headers and footers (such as "Name | 1") are removed, and words like LinkedIn or GitHub that carry a link are replaced by the link address. Image-only PDFs, likely multi-column layouts, tables and icon glyphs are flagged, and the extracted text is shown as an ATS parser would see it.
* **Semantic analysis** through `/api/analyze`: an LLM checks every requirement of the ad against the CV and must quote the CV as evidence. The Anthropic API key stays on the server.
* **CV improvement** through `/api/improve`: missing keywords are turned into questions, and only items the user confirms are used. Every suggested line must cite its source, either a numbered CV line (`L#`) or a confirmed answer (`U#`). The browser re-checks each suggestion and rejects it if it contains a number, known skill or acronym that is not in its sources; unsupported seniority words such as "led" or "managed" get a warning. Scores before and after are compared. (Idea from [ebarti/JobCtrl](https://github.com/ebarti/JobCtrl); idea only, no code.)
* **Fix in your CV:** every problem the check finds (a missing keyword, a missing or weak section, a knockout criterion, date problems, the headline, missing contact details) gets its own box showing that part of the CV. What you write goes into that exact place: a keyword into Skills or as a bullet under the job you choose, a language into Languages, a section is edited in place or created with a standard heading. Editing is live: as you type, the CV and the whole report update, solved items are ticked, and changes can be undone. Typing in the CV box itself also updates the report once a score exists. Nothing is added unless you write it.
* **Edit any section:** the app finds every section of the CV, whatever its heading (Profile, Experience, Skills, Courses, Teaching, References, …) plus the top part with the name and contact details. Pick one from a list and edit it; changes go straight into that section of the CV and the score updates as you type. A new section can be added too (it is placed before References), and any section except the top part can be removed with one click, heading and all, so sections a given ad does not need are left out of the CV and the PDF. Every edit, including a removal, can be undone.
* **PDF export:** the current CV (after your fixes) or the improved CV can be downloaded as a single-column PDF with real, selectable text (jsPDF, built in the browser, no API call). The template uses Newsreader for the name and section headings and Geist for everything else, a burgundy accent (#7a3b2e), grey dates and secondary lines, square bullets, the role in semibold with the organisation after it and the department on a grey italic line, publications with the candidate's name in bold and the journal in italics, skills as label rows with items separated by middle dots, and references with the referee's name in semibold. Sizes and spacing follow a reference CV measured in points. Words are measured with the fonts' kerning and whole-pixel advances, as a browser sets them, so lines break where they would there. Text can be justified or left-aligned (a checkbox, remembered in the browser). E-mail addresses, web links (LinkedIn, GitHub, ORCID), DOIs and phone numbers are clickable. The structure is taken from the CV text itself; bullets broken over several lines, bullet characters such as ▸ alone on their own line, links broken at a hyphen and dates on a line of their own (common in text taken from a PDF) are put back together, and a full sentence under a job title is drawn as a bullet even when its bullet character was lost. The PDF is read back with the same parser and re-scored, and every line of the CV is checked to be in it.
* **Application email** through `/api/email`, written with Llama 3.3 70B on Cloudflare Workers AI (free daily allocation, no Anthropic cost). The model only receives a short list of facts taken verbatim from the CV (name, contact, roles with dates, degree, lines that prove the matched skills, languages). The body is limited to 150 words (one automatic shorter retry), and the browser rejects the email if it contains a number, skill or acronym that is not in those facts or the ad; self-praise filler and unsupported seniority words get a warning.
* **Dashboard:** a sidebar with the overall score, a ranked list of top fixes and the checks already passed; an overview with the latest and previous score on a 0 to 100 bar with the strong-match threshold.
* **English and Persian:** English by default; a language menu in the top right switches the whole interface, the report and the model output. The choice is kept in the browser.
* CVs and job ads are not stored anywhere.

## Project structure

```
public/            static files (Workers Static Assets)
  index.html
  i18n.js          interface strings in Persian and English
  styles.css
  engine.js        rule-based scoring engine (no dependencies, also runs in Node)
  atsparse.js      ATS parsing simulator and the PDF reader (no DOM, also runs in Node)
  docxzip.js       reads the XML parts of a .docx file without a library (also runs in Node)
  app.js           interface and API calls
  vendor/          pdf.js, mammoth and jsPDF served from this app, with their licences
  pdf.js           PDF export of the improved CV
  fonts/           Newsreader and Geist subsets and their kerning pairs for the PDF (SIL OFL 1.1)
src/worker.js      /api/status, /api/analyze, /api/improve and /api/email
test/              engine, Worker, job ad and simulator tests (node --test)
  fixtures/        synthetic test CVs (fictional people) and the HTML they are built from
wrangler.toml
```

## Requirements

* A Cloudflare account
* Node.js 18 or later
* An Anthropic API key (only for semantic analysis and CV improvement; API usage is billed separately)
* Workers AI (for the application email) is enabled through the `[ai]` binding in `wrangler.toml`; no key is needed

## Setup

```bash
npm install
npx wrangler login

# Anthropic API key (required for semantic analysis and CV improvement)
npx wrangler secret put ANTHROPIC_API_KEY

# Access password (strongly recommended; without it anyone with the URL can spend your API credit)
npx wrangler secret put ACCESS_TOKEN

npm run deploy
```

After deploying you get a URL like `https://ats-scorer.<your-subdomain>.workers.dev`. Enter the access password on the page the first time you run the semantic analysis; it is remembered in that browser.

Without an Anthropic key the page still works and shows the rule-based score only.

## Automatic deployment

This repository is connected to the `ats-scorer` Worker through Cloudflare Workers Builds. Every push to `main` is deployed with `npx wrangler deploy`. Secrets (`ANTHROPIC_API_KEY`, `ACCESS_TOKEN`) are set in the Cloudflare dashboard and are kept across deploys.

## Local development

```bash
cp .dev.vars.example .dev.vars   # put your key and password in it
npm run dev                      # http://localhost:8787
npm test                         # engine and Worker route tests
```

## Configuration (`wrangler.toml`, `[vars]`)

| Variable | Default | Description |
|---|---|---|
| `MODEL` | none | Anthropic model id. Set it as a variable in the Cloudflare dashboard (Workers › ats-scorer › Settings › Variables); `keep_vars = true` keeps it across deploys. Without it the AI routes answer 503 |
| `ANTHROPIC_VERSION` | `2026-10-21` | Anthropic API version header (current in November 2026) |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Optional, e.g. to route through Cloudflare AI Gateway |
| `MAX_CV_CHARS` / `MAX_JD_CHARS` | `18000` / `12000` | Maximum text length sent to the model |
| `EMAIL_MODEL` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Workers AI model for the application email |

## Security

* `ACCESS_TOKEN` stops other people from using your API key. It is compared in constant time in the Worker. The routes that cost money (`/api/analyze`, `/api/improve`, `/api/email`) stay closed (HTTP 503) when no `ACCESS_TOKEN` is set, so a copy deployed without a password cannot spend the key. Anyone who wants these features runs their own copy with their own key.
* CV files are read in the browser and never uploaded. The libraries that read them are served from this app (`public/vendor/`), not from a CDN. Files over 15 MB are refused; the .docx reader limits the number of parts and their decompressed size, and checks sizes before decompressing.
* To lock the whole app, not only the API, enable Cloudflare Access (Zero Trust) on the domain. This is the best option for a personal app.
* Model output is reduced to known fields before it reaches the page, and the page escapes all text.
* Job ad and CV text are passed to the model as data with an instruction to ignore any instructions inside them.

## Embedding in another app

1. **Separate Worker on a subdomain**, e.g. `ats.yourdomain.com` (Cloudflare dashboard: Workers › Settings › Domains & Routes). The simplest option.
2. **Inside an existing Worker:** copy `public/` (including `public/vendor/`) into a folder such as `public/ats/` and add the `/api/status`, `/api/analyze` and `/api/improve` routes from `src/worker.js` to your router. URLs in `app.js` are relative (`api/status`), so if the page lives under `/ats/`, serve the API under `/ats/api/...` or change the paths in `app.js`.

## Notes

* pdf.js (3.11.174, Apache-2.0), mammoth (1.6.0, BSD-2-Clause) and jsPDF (2.5.2, MIT) are copied unchanged into `public/vendor/` with their licences; jsPDF is loaded only when a PDF is downloaded. `pdfjs-dist` of the same version is a development dependency, used only by the tests to read the test PDFs.
* The test PDFs in `test/fixtures/` are built from the HTML files in `test/fixtures/src/` with `build.sh` (Chrome and Python with Pillow). All people and contact details in them are fictional. `*.expected.txt` holds the text the reader must produce for each of them, so a change to the reader that alters its output fails the tests.
* The PDF fonts are subsets of Newsreader (The Newsreader Project Authors; a static Medium (500) instance at optical size 18, the weight and optical size the reference CV uses) and Geist (The Geist Project Authors), both under the SIL Open Font License 1.1; `fonts/kern.json` holds their kerning pairs, extracted with HarfBuzz. The licence texts are in `public/fonts/`.
* The weights and thresholds are design choices of this tool, not official numbers of any ATS. The real algorithms of Workday, Taleo and others are not public. Details are in the "How the score is calculated" section of the page. Use the score to compare versions of your own CV for one ad, not to predict an outcome.
