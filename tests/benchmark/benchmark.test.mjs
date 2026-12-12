import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LatencyHistogram, normalizeConfig, executeQuery, runBenchmark, resultsCsv } from '../../tools/benchmark/lib.mjs';

async function fixture(t, handler) {
  const directory = await mkdtemp(join(tmpdir(), 'arango-benchmark-'));
  await writeFile(join(directory, 'username'), 'reader\n');
  await writeFile(join(directory, 'password'), 'a password\n');
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.equal(req.headers.authorization, `Basic ${Buffer.from('reader:a password').toString('base64')}`);
    await handler(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise((done) => server.close(done)); await rm(directory, { recursive: true, force: true }); });
  return normalizeConfig({ endpoint: `http://127.0.0.1:${server.address().port}`, database: 'app', expectedVersion: '3.11.14', usernameFile: 'username', passwordFile: 'password', queries: [{ name: 'q', query: 'RETURN 1' }], concurrency: [1], warmupSeconds: 0, durationSeconds: 0.03, requestTimeoutMs: 500, queryTimeoutMs: 1000, maxRunSeconds: 5 }, directory);
}
function reply(res, body, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
const auth = `Basic ${Buffer.from('reader:a password').toString('base64')}`;

test('nearest-rank latency percentiles use bounded one millisecond buckets', () => {
  const histogram = new LatencyHistogram();
  assert.equal(histogram.percentile(50), null);
  for (const sample of [1.1, 2, 3, 4, 50]) histogram.record(sample);
  assert.equal(histogram.percentile(50), 3);
  assert.equal(histogram.percentile(95), 50);
});

test('fully consumes every cursor batch without retaining result documents', async (t) => {
  const requests = [];
  const config = await fixture(t, (req, res, body) => {
    requests.push([req.method, req.url]);
    if (req.method === 'POST') {
      assert.equal(body.options.cache, false);
      assert.equal(body.options.stream, true);
      assert.equal(body.memoryLimit, 134217728);
      reply(res, { result: [1, 2], hasMore: true, id: 'cursor1' });
    } else reply(res, { result: [3], hasMore: false });
  });
  assert.equal(await executeQuery(config, auth, config.queries[0], new AbortController().signal), 3);
  assert.deepEqual(requests, [['POST', '/_db/app/_api/cursor'], ['PUT', '/_db/app/_api/cursor/cursor1']]);
});

test('cleans up a partially consumed cursor after a batch error', async (t) => {
  const requests = [];
  const config = await fixture(t, (req, res) => {
    requests.push(req.method);
    if (req.method === 'POST') reply(res, { result: [1], hasMore: true, id: 'cursor2' });
    else if (req.method === 'PUT') reply(res, { error: true }, 500);
    else reply(res, { error: false });
  });
  await assert.rejects(executeQuery(config, auth, config.queries[0], new AbortController().signal), /HTTP 500/);
  assert.deepEqual(requests, ['POST', 'PUT', 'DELETE']);
});

test('fails closed on modifying or unknown plans before any timed execution', async (t) => {
  let cursorCalls = 0;
  const config = await fixture(t, (req, res) => {
    if (req.url === '/_api/version') reply(res, { version: '3.11.14' });
    else if (req.url.endsWith('/_api/explain')) reply(res, { plan: { isModificationQuery: true } });
    else { cursorCalls += 1; reply(res, { result: [], hasMore: false }); }
  });
  const result = await runBenchmark(config, 'source');
  assert.equal(result.completed, false);
  assert.match(result.error, /read-only/);
  assert.equal(cursorCalls, 0);
});

test('records failures separately from successful latency and reports CSV', async (t) => {
  let calls = 0;
  const config = await fixture(t, (req, res) => {
    if (req.url === '/_api/version') reply(res, { version: '3.11.14' });
    else if (req.url.endsWith('/_api/explain')) reply(res, { plan: { isModificationQuery: false } });
    else if (++calls % 2 === 0) reply(res, { error: true }, 503);
    else reply(res, { result: [1], hasMore: false });
  });
  const result = await runBenchmark(config, 'cluster2');
  assert.equal(result.completed, true);
  assert.ok(result.sweeps[0].succeeded > 0);
  assert.ok(result.sweeps[0].failed > 0);
  assert.ok(result.sweeps[0].qps > 0);
  assert.ok(result.sweeps[0].p95Ms >= result.sweeps[0].p50Ms);
  assert.match(resultsCsv(result), /"cluster2","1"/);
});

test('version mismatch prevents queries and URL credentials are rejected', async (t) => {
  const config = await fixture(t, (_req, res) => reply(res, { version: '3.11.13' }));
  const result = await runBenchmark(config, 'source');
  assert.match(result.error, /Version mismatch/);
  assert.throws(() => normalizeConfig({ ...config, endpoint: 'http://user:secret@localhost' }), /without credentials/);
});

test('global deadline terminates in-flight requests and stops scheduling', async (t) => {
  let calls = 0;
  const config = await fixture(t, (req, res) => {
    if (req.url === '/_api/version') reply(res, { version: '3.11.14' });
    else if (req.url.endsWith('/_api/explain')) reply(res, { plan: { isModificationQuery: false } });
    else { calls += 1; /* Deliberately leave the request pending. */ }
  });
  config.maxRunSeconds = 0.15;
  config.durationSeconds = 1;
  const started = Date.now();
  const result = await runBenchmark(config, 'cluster4');
  assert.equal(result.completed, false);
  assert.equal(result.error, 'Run deadline exceeded');
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 2000);
});
