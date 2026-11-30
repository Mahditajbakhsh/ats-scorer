// Job ad fetching from a link, with a fake fetch (no network). Run with: npm test
import test from "node:test";
import assert from "node:assert";
import { fetchJobAd, htmlToText, checkUrl } from "../src/jobad.js";
import worker from "../src/worker.js";

const res = (body, type = "text/html", status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
function fakeFetch(routes) {
  const calls = [];
  const f = async (url) => { calls.push(String(url)); for (const [re, r] of routes) if (re.test(String(url))) return typeof r === "function" ? r(url) : r.clone(); return res("not found", "text/plain", 404); };
  f.calls = calls;
  return f;
}
// Shape and wording taken from the real Oracle Recruiting reply for Orion's ad 1999 (shortened).
const ORACLE = { items: [{ Id: "1999", Title: "Research Scientist, Target Discovery, Cancer Genomics", PrimaryLocation: "Turku, Finland", WorkplaceType: "On-site", JobSchedule: "Full time",
  ExternalDescriptionStr: "<p><strong>Your role&nbsp;</strong></p><p>Orion Pharma is making strategic investments in challenging R&amp;D areas.&nbsp;</p><p><strong>Key Qualifications&nbsp;</strong><br>•&nbsp;&nbsp;&nbsp;&nbsp;Fresh Ph.D. (0–2 years of experience) in Molecular Biology, Cancer Genomics, Genetics, or related field <strong>OR</strong> Master’s degree with 5–6 years of hands-on laboratory experience in oncology research or functional genomics.&nbsp;<br>•&nbsp;&nbsp;&nbsp;&nbsp;Experience with CRISPR-based gene editing and functional screening.&nbsp;<br>•&nbsp;&nbsp;&nbsp;&nbsp;Experience with RNAi, overexpression systems, and knockout cellular models.&nbsp;</p><p>Please send your application by December 13, 2026.</p>",
  CorporateDescriptionStr: "<p class=\"MsoNormal\">Orion Pharma is a globally operating Nordic pharmaceutical company.</p>", ExternalQualificationsStr: "", ExternalResponsibilitiesStr: "" }], count: 1 };

test("Oracle Recruiting link: reads the site number from the page and the ad from the public endpoint", async () => {
  const f = fakeFetch([[/hcmRestApi\/resources/, res(ORACLE, "application/json")], [/hcmUI\/CandidateExperience/, res('<link href="/hcmRestApi/CandidateExperience/siteFavicon/favicon-16x16.png?siteNumber=CX_7&size=16x16">')]]);
  const d = await fetchJobAd("https://fa-esaq-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/OrionCareers/job/1999?utm_medium=jobshare", f);
  assert.equal(d.title, "Research Scientist, Target Discovery, Cancer Genomics");
  assert.equal(d.method, "Oracle Recruiting");
  assert.ok(f.calls[1].includes('finder=ById;Id=%221999%22,siteNumber=CX_7'), f.calls[1]);
  assert.match(d.text, /^Research Scientist, Target Discovery, Cancer Genomics\n\nTurku, Finland \| On-site \| Full time/);
  assert.match(d.text, /• Experience with CRISPR-based gene editing and functional screening\./);
  assert.match(d.text, /R&D areas\./);
  assert.match(d.text, /About us\nOrion Pharma is a globally operating/);
  assert.ok(!/&nbsp;|&amp;|<p>|<strong>/.test(d.text));
});

test("generic page: uses schema.org JobPosting data when the page has it", async () => {
  const desc = "&lt;p&gt;We are hiring a bioinformatician.&lt;/p&gt;&lt;ul&gt;" + Array.from({ length: 12 }, (_, i) => `&lt;li&gt;Requirement number ${i + 1} with single-cell RNA-seq and spatial data&lt;/li&gt;`).join("") + "&lt;/ul&gt;";
  const html = `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Bioinformatician","description":"${desc}","hiringOrganization":{"name":"Example Lab"},"jobLocation":{"address":{"addressLocality":"Oulu","addressCountry":"FI"}}}</script></head><body><div id="app"></div></body></html>`;
  const d = await fetchJobAd("https://jobs.example.fi/ad/123", fakeFetch([[/example\.fi/, res(html)]]));
  assert.equal(d.title, "Bioinformatician");
  assert.equal(d.method, "JobPosting data");
  assert.match(d.text, /Example Lab \| Oulu, FI/);
  assert.match(d.text, /• Requirement number 12 with single-cell RNA-seq and spatial data/);
});

test("generic page: main text when there is no JobPosting data; JavaScript-only pages get a clear message", async () => {
  const body = "<main><h1>Lab Engineer</h1>" + Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i} about HPLC, GC-MS and method validation in the lab.</p>`).join("") + "</main><footer>Cookie settings</footer>";
  const d = await fetchJobAd("https://careers.example.com/x", fakeFetch([[/careers/, res(`<html><body><nav>Menu</nav>${body}</body></html>`)]]));
  assert.equal(d.method, "page text");
  assert.equal(d.title, "Lab Engineer");
  assert.ok(!/Menu|Cookie settings/.test(d.text));
  await assert.rejects(fetchJobAd("https://spa.example.com/job/1", fakeFetch([[/spa/, res('<html><body><div id="root"></div><script>app()</script></body></html>')]])), (e) => e.code === "no_text");
});

test("links to local or private addresses are refused", () => {
  for (const bad of ["http://localhost/x", "http://127.0.0.1/x", "http://10.0.0.1/", "file:///etc/passwd", "ftp://example.com/a", "http://[::1]/", "notaurl"]) assert.throws(() => checkUrl(bad), (e) => e.code === "bad_url", bad);
  assert.ok(checkUrl("https://jobs.example.com/a"));
});

test("htmlToText keeps bullets and paragraphs and decodes entities", () => {
  assert.equal(htmlToText("<p>A&amp;B&nbsp;&#8211; x</p><ul><li>One</li><li>Two</li></ul>"), "A&B – x\n• One\n• Two");
});

test("worker /api/jd: errors are reported with a reason, no API key needed", async () => {
  const r = await worker.fetch(new Request("https://x.test/api/jd", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "http://localhost/a" }) }), {});
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /local or private/);
});
