// Fetch the text of a job advertisement from its link, without any AI model.
// Known job platforms are read through their public JSON endpoints (the same data their own pages load);
// other sites through the schema.org JobPosting data most job pages embed, or the page's main text.

const MAX_BYTES = 3_000_000;
const TIMEOUT_MS = 15_000;
const UA = "Mozilla/5.0 (compatible; ATS-Scorer/1.0; +https://github.com/Mahditajbakhsh/ats-scorer)";

export class JobAdError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Only public http(s) addresses; no local or private hosts.
export function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw new JobAdError("bad_url", "This is not a valid link."); }
  if (!/^https?:$/.test(u.protocol)) throw new JobAdError("bad_url", "Only http and https links are supported.");
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":") || /^\[/.test(h)) {
    throw new JobAdError("bad_url", "This link points to a local or private address.");
  }
  return u;
}

async function get(url, fetchImpl, accept) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetchImpl(url, { headers: { "user-agent": UA, accept: accept || "text/html,application/json;q=0.9,*/*;q=0.8", "accept-language": "en,fi;q=0.8" }, redirect: "follow", signal: ctrl.signal });
  } catch (e) {
    throw new JobAdError("fetch_failed", e && e.name === "AbortError" ? "The site did not answer in time." : "The site could not be reached.");
  } finally { clearTimeout(timer); }
  if (!r.ok) throw new JobAdError("http_" + r.status, `The site answered with HTTP ${r.status}.`);
  const len = Number(r.headers.get("content-length") || 0);
  if (len > MAX_BYTES) throw new JobAdError("too_large", "The page is too large.");
  const text = await r.text();
  return text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text;
}
const getJson = async (url, fetchImpl) => {
  const t = await get(url, fetchImpl, "application/json");
  try { return JSON.parse(t); } catch { throw new JobAdError("bad_json", "The job platform returned data that could not be read."); }
};

// ---------- HTML to plain text ----------
const ENT = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", euro: "€", copy: "©", reg: "®", trade: "™", auml: "ä", ouml: "ö", aring: "å", Auml: "Ä", Ouml: "Ö", Aring: "Å", eacute: "é", uuml: "ü", szlig: "ß" };
export function decodeEntities(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return ENT[e] !== undefined ? ENT[e] : m;
  });
}
export function htmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<\/(p|div|section|article|li|ul|ol|h[1-6]|tr|table|header|footer|blockquote)>/gi, "\n")
    .replace(/<(p|div|section|article|h[1-6]|tr|table|ul|ol|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  s = decodeEntities(s).replace(/ /g, " ");
  return s.split("\n").map((l) => l.replace(/[ \t\f\v]+/g, " ").trim()).filter((l, i, a) => l || (a[i - 1] && a[i - 1].trim()))
    .join("\n").replace(/^•\s*$/gm, "").replace(/\n{3,}/g, "\n\n").replace(/(•\s*)\n+/g, "$1").replace(/\n\s*\n(?=• )/g, "\n").replace(/^\n+/, "").trim();
}
const words = (t) => String(t || "").trim().split(/\s+/).filter(Boolean).length;

// ---------- Platform handlers ----------
// Oracle Recruiting Cloud: .../hcmUI/CandidateExperience/<lang>/sites/<site>/job/<id>
async function oracle(u, fetchImpl) {
  const m = u.pathname.match(/\/hcmUI\/CandidateExperience\/[^/]+\/sites\/([^/]+)\/(?:[^/]+\/)*job\/(\d+)/i);
  if (!m) return null;
  const id = m[2];
  let site = "CX_1";
  try { const page = await get(u.href, fetchImpl); const sm = page.match(/siteNumber=(CX_\d+)/); if (sm) site = sm[1]; } catch { /* keep the default site number */ }
  const api = `${u.origin}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22${id}%22,siteNumber=${site}`;
  const d = await getJson(api, fetchImpl);
  const it = d && d.items && d.items[0];
  if (!it) throw new JobAdError("not_found", "The job platform did not return this ad; it may have been closed.");
  const parts = [it.ExternalDescriptionStr, it.ExternalResponsibilitiesStr, it.ExternalQualificationsStr].filter(Boolean).map(htmlToText);
  if (it.CorporateDescriptionStr) parts.push("About us\n" + htmlToText(it.CorporateDescriptionStr));
  const loc = [it.PrimaryLocation, it.WorkplaceType, it.JobSchedule].filter(Boolean).join(" | ");
  return { title: it.Title || "", text: [it.Title, loc, ...parts].filter(Boolean).join("\n\n"), method: "Oracle Recruiting" };
}
// Workday: <tenant>.wd<N>.myworkdayjobs.com/<lang?>/<site>/job/<location>/<slug>
async function workday(u, fetchImpl) {
  if (!/\.myworkdayjobs\.com$/i.test(u.hostname)) return null;
  const seg = u.pathname.split("/").filter(Boolean);
  const j = seg.indexOf("job");
  if (j < 1) return null;
  const site = seg[j - 1], tenant = u.hostname.split(".")[0];
  const d = await getJson(`${u.origin}/wday/cxs/${tenant}/${site}/${seg.slice(j).join("/")}`, fetchImpl);
  const p = d && d.jobPostingInfo;
  if (!p) throw new JobAdError("not_found", "The job platform did not return this ad; it may have been closed.");
  const loc = [p.location, p.timeType].filter(Boolean).join(" | ");
  return { title: p.title || "", text: [p.title, loc, htmlToText(p.jobDescription)].filter(Boolean).join("\n\n"), method: "Workday" };
}
// Greenhouse: boards.greenhouse.io/<board>/jobs/<id> or job-boards.greenhouse.io/<board>/jobs/<id>
async function greenhouse(u, fetchImpl) {
  if (!/(^|\.)greenhouse\.io$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:embed\/job_app\?for=)?([^/]+)\/jobs\/(\d+)/) || null;
  const board = m ? m[1] : u.searchParams.get("for"), id = m ? m[2] : u.searchParams.get("token");
  if (!board || !id) return null;
  const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${encodeURIComponent(id)}`, fetchImpl);
  const loc = d.location && d.location.name;
  return { title: d.title || "", text: [d.title, loc, htmlToText(decodeEntities(d.content || ""))].filter(Boolean).join("\n\n"), method: "Greenhouse" };
}
// Lever: jobs.lever.co/<company>/<id>
async function lever(u, fetchImpl) {
  if (!/^jobs\.(eu\.)?lever\.co$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{20,})/i);
  if (!m) return null;
  const host = /\.eu\./i.test(u.hostname) ? "api.eu.lever.co" : "api.lever.co";
  const d = await getJson(`https://${host}/v0/postings/${m[1]}/${m[2]}`, fetchImpl);
  const lists = (d.lists || []).map((l) => (l.text ? l.text + "\n" : "") + htmlToText(l.content || "")).join("\n\n");
  const cat = d.categories ? [d.categories.location, d.categories.commitment].filter(Boolean).join(" | ") : "";
  return { title: d.text || "", text: [d.text, cat, d.descriptionPlain || htmlToText(d.description), lists, d.additionalPlain || htmlToText(d.additional)].filter(Boolean).join("\n\n"), method: "Lever" };
}
// SmartRecruiters: jobs.smartrecruiters.com/<company>/<id>-<slug>
async function smartrecruiters(u, fetchImpl) {
  if (!/smartrecruiters\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/([^/]+)\/(\d{6,})/);
  if (!m) return null;
  const d = await getJson(`https://api.smartrecruiters.com/v1/companies/${m[1]}/postings/${m[2]}`, fetchImpl);
  const sec = (d.jobAd && d.jobAd.sections) || {};
  const parts = ["companyDescription", "jobDescription", "qualifications", "additionalInformation"].map((k) => sec[k] && ((sec[k].title ? sec[k].title + "\n" : "") + htmlToText(sec[k].text))).filter(Boolean);
  const loc = d.location ? [d.location.city, d.location.country].filter(Boolean).join(", ") : "";
  return { title: d.name || "", text: [d.name, loc, ...parts].filter(Boolean).join("\n\n"), method: "SmartRecruiters" };
}

// ---------- Generic pages ----------
function jsonLdJob(html) {
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const b of blocks) {
    let data;
    try { data = JSON.parse(b.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "").trim()); } catch { continue; }
    const stack = [data];
    while (stack.length) {
      const x = stack.pop();
      if (!x || typeof x !== "object") continue;
      if (Array.isArray(x)) { stack.push(...x); continue; }
      const type = [].concat(x["@type"] || []);
      if (type.includes("JobPosting") && x.description) {
        const org = x.hiringOrganization && (x.hiringOrganization.name || "");
        const loc = [].concat(x.jobLocation || []).map((l) => l && l.address && [l.address.addressLocality, l.address.addressCountry && (l.address.addressCountry.name || l.address.addressCountry)].filter(Boolean).join(", ")).filter(Boolean).join("; ");
        const title = decodeEntities(x.title || "");
        return { title, text: [title, [org, loc].filter(Boolean).join(" | "), htmlToText(decodeEntities(x.description))].filter(Boolean).join("\n\n") };
      }
      if (x["@graph"]) stack.push(x["@graph"]);
    }
  }
  return null;
}
function mainText(html) {
  let h = html.replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ");
  const pick = (re) => { const m = h.match(re); return m ? m[0] : null; };
  const part = pick(/<main\b[\s\S]*?<\/main>/i) || pick(/<article\b[\s\S]*?<\/article>/i) || pick(/<body\b[\s\S]*<\/body>/i) || h;
  const cleaned = part.replace(/<(nav|header|footer|form|aside|button|select)\b[\s\S]*?<\/\1>/gi, " ");
  const title = decodeEntities((pick(/<h1\b[\s\S]*?<\/h1>/i) || pick(/<title\b[\s\S]*?<\/title>/i) || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return { title, text: htmlToText(cleaned) };
}

const HANDLERS = [oracle, workday, greenhouse, lever, smartrecruiters];

export async function fetchJobAd(rawUrl, fetchImpl = fetch, maxChars = 12000) {
  const u = checkUrl(rawUrl);
  let res = null;
  for (const h of HANDLERS) { res = await h(u, fetchImpl); if (res) break; }
  if (!res) {
    const html = await get(u.href, fetchImpl);
    const ld = jsonLdJob(html);
    if (ld && words(ld.text) >= 60) res = { ...ld, method: "JobPosting data" };
    else {
      const mt = mainText(html);
      if (words(mt.text) >= 80) res = { ...mt, method: "page text" };
      else if (ld) res = { ...ld, method: "JobPosting data" };
    }
  }
  if (!res || words(res.text) < 40) {
    throw new JobAdError("no_text", "No job ad text was found on this page. The site probably builds the page with JavaScript; please copy the ad text and paste it instead.");
  }
  let text = res.text.trim();
  if (text.length > maxChars) text = text.slice(0, maxChars).replace(/\s+\S*$/, "") + " …";
  return { title: res.title.trim(), text, method: res.method, host: u.hostname, words: words(text) };
}
