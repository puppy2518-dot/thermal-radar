import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeCatalog, syncCatalog, fetchCatalog, SOURCE_URL } from '../scripts/sync-catalog.mjs';

function fixture() {
  return {
    papers: [{ id: 'legacy-id', doi: '10.1234/Example', title: 'Furnace control', titleZh: '炉温控制', journal: 'Journal', publishedDate: '2026-11', dateType: '卷期月份', authors: [{ name: 'Author', orcid: '0000-0001-2345-678X', privateEmail: 'not-public@example.org' }], topics: ['工业炉'], method: 'MPC', evidence: 'abstract', summary: '基于摘要的导读。', findings: ['经核验发现。'], relevance: '可用于课题对照。', limitations: '仅摘要。', access: '摘要可读', sourceUrl: 'https://doi.org/10.1234/example', verifiedAt: '2026-12-02', privateNote: 'DO-NOT-PUBLISH' }],
    briefings: [{ id: 'briefing-2026-12-02', date: '2026-12-02', title: '研究晨报', overview: '公开导读。', takeaways: ['阅读线索'], paperIds: ['10.1234/example'], sourcesChecked: ['出版商'], sourcesFailed: [], internalLog: 'DO-NOT-PUBLISH' }],
    settings: { topics: ['工业炉'], keywords: ['温度均匀性'], preferredJournals: ['Journal'], ownerEmail: 'DO-NOT-PUBLISH' },
    schedule: { status: 'active', time: '08:00', timezone: 'Asia/Shanghai', automationId: 'DO-NOT-PUBLISH' },
    lastRun: { id: 'DO-NOT-PUBLISH', startedAt: '2026-12-02T00:00:00Z', completedAt: '2026-12-02T00:05:00Z', status: 'partial', message: 'DO-NOT-PUBLISH private run message', sourcesFailed: ['DO-NOT-PUBLISH'] },
    library: { note: 'DO-NOT-PUBLISH' }, token: 'DO-NOT-PUBLISH', lastUpdated: '2026-12-02T00:05:00Z',
  };
}
async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'thermal-radar-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, output: join(directory, 'data', 'catalog.json'), source: join(directory, 'source.json') };
}

test('public fields are explicit allowlists, including nested authors and run metadata', () => {
  const result = sanitizeCatalog(fixture()), serialized = JSON.stringify(result);
  assert.equal(serialized.includes('DO-NOT-PUBLISH'), false);
  assert.equal(serialized.includes('not-public@example.org'), false);
  assert.deepEqual(Object.keys(result), ['papers', 'briefings', 'settings', 'schedule', 'lastRun', 'lastUpdated']);
  assert.deepEqual(Object.keys(result.schedule), ['status', 'time', 'timezone']);
  assert.deepEqual(Object.keys(result.lastRun), ['startedAt', 'completedAt', 'status', 'message']);
  assert.equal(result.papers[0].id, '10.1234/example');
});

test('DOI duplicates, invalid dates, unsafe URLs and unsupported evidence are rejected', () => {
  for (const mutate of [
    data => data.papers.push({ ...data.papers[0], doi: 'https://doi.org/10.1234/EXAMPLE' }),
    data => { data.papers[0].publishedDate = '2026-02-30'; },
    data => { data.papers[0].sourceUrl = 'https://secret:token@example.org/article'; },
    data => { data.papers[0].sourceUrl = 'javascript:alert(1)'; },
    data => { data.papers[0].evidence = 'metadata'; },
    data => { data.briefings[0].paperIds = ['not-present']; },
  ]) { const data = fixture(); mutate(data); assert.throws(() => sanitizeCatalog(data)); }
  const metadata = fixture(); metadata.papers[0].evidence = 'metadata'; metadata.papers[0].summary = ''; metadata.papers[0].findings = [];
  assert.equal(sanitizeCatalog(metadata).papers[0].evidence, 'metadata');
});

test('only the fixed source origin receives the service token; redirects are refused', async () => {
  let count = 0;
  const value = await fetchCatalog('test-token', async (input, options) => {
    count++; assert.equal(input, SOURCE_URL); assert.equal(options.redirect, 'error');
    assert.equal(options.headers['OAI-Sites-Authorization'], 'Bearer test-token');
    return Response.json(fixture());
  });
  assert.equal(count, 1); assert.equal(value.papers.length, 1);
  await assert.rejects(fetchCatalog('', () => { throw Error('Must not fetch'); }), /Missing THERMAL_RADAR_SOURCE_TOKEN/);
  await assert.rejects(fetchCatalog('test-token', async () => { throw Error('Private token and transport detail'); }), error => !error.message.includes('Private token'));
});

test('fixture sync needs no token, writes atomically, and skips unchanged snapshots', async t => {
  const { source, output } = await temp(t); await writeFile(source, JSON.stringify(fixture()));
  const first = await syncCatalog({ fixture: source, output, token: '' });
  assert.equal(first.changed, true);
  const before = await readFile(output, 'utf8');
  const second = await syncCatalog({ fixture: source, output, token: '' });
  assert.equal(second.changed, false); assert.equal(await readFile(output, 'utf8'), before);
});

test('failed or shrinking sources never clear or replace the previous successful file', async t => {
  const { source, output } = await temp(t); const initial = fixture();
  const other = { ...initial.papers[0], id: '10.1234/second', doi: '10.1234/second' };
  initial.papers.push(other);
  await writeFile(source, JSON.stringify(initial)); await syncCatalog({ fixture: source, output, token: '' });
  const before = await readFile(output, 'utf8');
  await writeFile(source, JSON.stringify(fixture()));
  await assert.rejects(syncCatalog({ fixture: source, output, token: '' }), /removed historical papers/);
  assert.equal(await readFile(output, 'utf8'), before);
  await writeFile(source, '{broken JSON');
  await assert.rejects(syncCatalog({ fixture: source, output, token: '' }));
  assert.equal(await readFile(output, 'utf8'), before);
  await assert.rejects(syncCatalog({ output, token: 'token', fetchImpl: async () => new Response('private failure details', { status: 503 }) }), /HTTP 503/);
  assert.equal(await readFile(output, 'utf8'), before);
});

test('a credential accidentally embedded in a public content field is never written or printed', async t => {
  const { source, output } = await temp(t); const data = fixture();
  await writeFile(source, JSON.stringify(data)); await syncCatalog({ fixture: source, output, token: '' });
  const before = await readFile(output, 'utf8');
  const token = 'UNIQUE-TEST-CREDENTIAL'; data.papers[0].summary = token;
  await writeFile(source, JSON.stringify(data));
  await assert.rejects(syncCatalog({ fixture: source, output, token }), error => !error.message.includes(token) && /credential/.test(error.message));
  assert.equal(await readFile(output, 'utf8'), before);
});
