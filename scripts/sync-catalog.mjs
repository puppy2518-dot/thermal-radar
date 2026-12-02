import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const SOURCE_URL = 'https://thermal-research-radar.fellow2518.chatgpt.site/api/data';
const MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_OUTPUT = resolve(fileURLToPath(new URL('../data/catalog.json', import.meta.url)));

export class CatalogError extends Error {}
function fail(message) { throw new CatalogError(message); }
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}
function text(value, label, max = 1000, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) fail(`${label} is invalid`);
  return value.trim();
}
function array(value, label, limit, convert) {
  if (!Array.isArray(value) || value.length > limit) fail(`${label} is invalid`);
  return value.map(convert);
}
function strings(value, label, maxItems = 100, maxLength = 1000) {
  return [...new Set(array(value, label, maxItems, item => text(item, label, maxLength)))];
}
function date(value, label, timestamp = false) {
  const result = text(value, label, 40);
  const format = timestamp
    ? /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/
    : /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
  if (!format.test(result)) fail(`${label} has an invalid date format`);
  const day = result.slice(0, 10);
  const normalized = day.length === 4 ? `${day}-01-01` : day.length === 7 ? `${day}-01` : day;
  const parsed = new Date(`${normalized}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized || (timestamp && !Number.isFinite(Date.parse(result)))) fail(`${label} has an invalid calendar date`);
  return result;
}
function url(value, label) {
  const raw = text(value, label, 2048);
  let parsed;
  try { parsed = new URL(raw); } catch { fail(`${label} is not a URL`); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) fail(`${label} must be HTTPS without credentials`);
  return parsed.href;
}
function doi(value) {
  const result = text(value, 'DOI', 300).replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').toLowerCase();
  if (!/^10\.\d{4,9}\/\S+$/.test(result) || /[<>"\\]/.test(result)) fail('DOI format is invalid');
  return result;
}
function paper(value) {
  const p = object(value, 'Paper');
  const canonicalDoi = p.doi ? doi(p.doi) : undefined;
  const evidence = text(p.evidence, 'Paper evidence', 20);
  if (!['metadata', 'abstract', 'fulltext'].includes(evidence)) fail('Paper evidence is invalid');
  const summary = text(p.summary, 'Paper summary', 5000, true);
  const findings = strings(p.findings, 'Paper findings', 12, 1500);
  if (evidence === 'metadata' && (summary || findings.length)) fail('Metadata-only papers must not contain summaries or findings');
  return {
    id: canonicalDoi || text(p.id, 'Paper id', 300),
    ...(canonicalDoi ? { doi: canonicalDoi } : {}),
    title: text(p.title, 'Paper title', 1200), titleZh: text(p.titleZh, 'Chinese title', 1200, true),
    journal: text(p.journal, 'Journal', 300), publishedDate: date(p.publishedDate, 'Publication date'),
    dateType: text(p.dateType, 'Date type', 200),
    authors: array(p.authors, 'Authors', 200, value => {
      const a = object(value, 'Author');
      const author = { name: text(a.name, 'Author name', 200) };
      if (a.orcid) {
        const id = text(a.orcid, 'ORCID', 100).replace(/^https:\/\/orcid\.org\//, '');
        if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) fail('ORCID format is invalid');
        author.orcid = `https://orcid.org/${id}`;
      }
      return author;
    }),
    topics: strings(p.topics, 'Topics', 20, 100), method: text(p.method, 'Method', 500, true),
    evidence, summary, findings,
    relevance: text(p.relevance, 'Research relevance', 2000, true),
    limitations: text(p.limitations, 'Limitations', 2000, true), access: text(p.access, 'Access', 300),
    sourceUrl: url(p.sourceUrl, 'Source URL'), verifiedAt: date(p.verifiedAt, 'Verification date', true),
  };
}
function briefing(value) {
  const b = object(value, 'Briefing');
  return {
    id: text(b.id, 'Briefing id', 150), date: date(b.date, 'Briefing date'),
    title: text(b.title, 'Briefing title', 300), overview: text(b.overview, 'Briefing overview', 5000),
    takeaways: strings(b.takeaways, 'Briefing takeaways', 20, 1500),
    paperIds: strings(b.paperIds, 'Briefing paper ids', 100, 300),
    sourcesChecked: strings(b.sourcesChecked, 'Checked sources', 100, 1000),
    sourcesFailed: strings(b.sourcesFailed, 'Unavailable sources', 100, 1000),
  };
}
function unique(items, label) {
  if (new Set(items.map(item => item.id)).size !== items.length) fail(`${label} contains duplicate ids or DOIs`);
}

/** Construct public data field-by-field. Never spread source objects into output. */
export function sanitizeCatalog(value) {
  const source = object(value, 'Catalog');
  const papers = array(source.papers, 'Papers', 50000, paper);
  const briefings = array(source.briefings, 'Briefings', 10000, briefing);
  if (!papers.length) fail('Source catalog is empty; existing data must be retained');
  unique(papers, 'Papers'); unique(briefings, 'Briefings');
  const ids = new Set(papers.map(p => p.id));
  for (const b of briefings) if (b.paperIds.some(id => !ids.has(id))) fail('A briefing references a missing paper');
  const s = object(source.settings, 'Settings');
  const schedule = object(source.schedule, 'Schedule');
  const status = text(schedule.status, 'Schedule status', 20);
  if (!['pending', 'active', 'paused', 'failed'].includes(status)) fail('Schedule status is invalid');
  const time = text(schedule.time, 'Schedule time', 5);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('Schedule time is invalid');
  const timezone = text(schedule.timezone, 'Schedule timezone', 100);
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { fail('Schedule timezone is invalid'); }
  let lastRun = null;
  if (source.lastRun != null) {
    const r = object(source.lastRun, 'Last run');
    const runStatus = text(r.status, 'Run status', 20);
    const messages = { success: '源站最近一次整理已完成。', partial: '源站最近一次整理有部分来源未完成，详情见晨报。', failed: '源站最近一次整理失败，继续保留已有文献。' };
    if (!Object.hasOwn(messages, runStatus)) fail('Run status is invalid');
    const startedAt = date(r.startedAt, 'Run start', true), completedAt = date(r.completedAt, 'Run completion', true);
    if (Date.parse(completedAt) < Date.parse(startedAt)) fail('Run completion predates its start');
    // Raw source run messages/logs can contain private details, so publish fixed explanations only.
    lastRun = { startedAt, completedAt, status: runStatus, message: messages[runStatus] };
  }
  const result = {
    papers: papers.sort((a, b) => b.publishedDate.localeCompare(a.publishedDate) || a.id.localeCompare(b.id)),
    briefings: briefings.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)),
    settings: { topics: strings(s.topics, 'Setting topics', 30, 150), keywords: strings(s.keywords, 'Keywords', 100, 300), preferredJournals: strings(s.preferredJournals, 'Preferred journals', 100, 300) },
    schedule: { status, time, timezone },
    lastRun,
    lastUpdated: source.lastUpdated == null ? null : date(source.lastUpdated, 'Last update', true),
  };
  return result;
}

export function ensureHistoryPreserved(previous, next) {
  for (const field of ['papers', 'briefings']) {
    const nextIds = new Set(next[field].map(item => item.id));
    if (previous[field].some(item => !nextIds.has(item.id))) fail(`Source unexpectedly removed historical ${field}; review before replacing the catalog`);
  }
}

async function boundedBody(response) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) fail('Source response exceeds the size limit');
  if (!response.body) fail('Source response has no body');
  const reader = response.body.getReader(), chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); fail('Source response exceeds the size limit'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { fail('Source response is not valid JSON'); }
}

export async function fetchCatalog(token, fetchImpl = fetch) {
  if (typeof token !== 'string' || !token.trim()) fail('Missing THERMAL_RADAR_SOURCE_TOKEN. Add it as an Actions secret before running daily sync.');
  let response;
  try {
    response = await fetchImpl(SOURCE_URL, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Accept: 'application/json', 'OAI-Sites-Authorization': `Bearer ${token}` },
    });
  } catch { fail('Source connection failed. Check source availability and the configured Actions secret.'); }
  // Do not log response bodies, redirect URLs, request headers, or network error causes.
  if (!response.ok) fail(`Source request failed with HTTP ${response.status}. Existing catalog was retained.`);
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) fail('Source did not return JSON');
  try { return await boundedBody(response); } catch (error) {
    if (error instanceof CatalogError) throw error;
    fail('Source response could not be read');
  }
}

async function localJson(path, label) {
  try { const raw = await readFile(path, 'utf8'); if (Buffer.byteLength(raw) > MAX_BYTES) fail(`${label} exceeds the size limit`); return JSON.parse(raw); }
  catch (error) { if (error?.code === 'ENOENT') throw error; if (error instanceof CatalogError) throw error; fail(`${label} is not readable JSON`); }
}

export async function syncCatalog({ output = DEFAULT_OUTPUT, fixture, token = process.env.THERMAL_RADAR_SOURCE_TOKEN, fetchImpl = fetch } = {}) {
  const raw = fixture ? await localJson(resolve(fixture), 'Fixture') : await fetchCatalog(token, fetchImpl);
  const next = sanitizeCatalog(raw);
  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (token && serialized.includes(token)) fail('Source content contains a credential; refusing to publish it');
  const destination = resolve(output);
  let previous;
  try { previous = sanitizeCatalog(await localJson(destination, 'Existing catalog')); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (previous) ensureHistoryPreserved(previous, next);
  if (previous && JSON.stringify(previous) === JSON.stringify(next)) return { changed: false, papers: next.papers.length, briefings: next.briefings.length };
  await mkdir(dirname(destination), { recursive: true });
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, serialized, { encoding: 'utf8', flag: 'wx' });
    await rename(temp, destination);
  } finally { await rm(temp, { force: true }).catch(() => {}); }
  return { changed: true, papers: next.papers.length, briefings: next.briefings.length };
}

async function main() {
  const options = {};
  for (let i = 2; i < process.argv.length; i++) {
    const name = process.argv[i];
    if (!['--fixture', '--output'].includes(name) || !process.argv[i + 1]) fail('Usage: node scripts/sync-catalog.mjs [--fixture file.json] [--output data/catalog.json]');
    options[name.slice(2)] = process.argv[++i];
  }
  const result = await syncCatalog(options);
  console.log(`Catalog ${result.changed ? 'updated' : 'unchanged'}: ${result.papers} papers, ${result.briefings} briefings.`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    // Unknown OS errors may include payload/path data. Never print stacks or arbitrary error messages.
    console.error(error instanceof CatalogError ? error.message : 'Catalog sync failed; existing data was retained.');
    process.exitCode = 1;
  });
}
