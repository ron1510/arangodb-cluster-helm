import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const DEFAULT_CONCURRENCY = [1, 4, 8, 16, 32, 64];

function boundedNumber(value, name, fallback, min, max, integer = false) {
  const actual = value ?? fallback;
  if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < min || actual > max || (integer && !Number.isInteger(actual))) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`);
  }
  return actual;
}

function cleanUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute HTTP(S) URL`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be HTTP(S) without credentials, query, or fragment`);
  }
  return url.href.replace(/\/$/, '');
}

export function normalizeConfig(raw, baseDirectory = '.') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be an object');
  if (typeof raw.database !== 'string' || !raw.database || raw.database === '_system') throw new Error('database must name an application database');
  if (typeof raw.expectedVersion !== 'string' || !/^3\.11\.\d+$/.test(raw.expectedVersion)) throw new Error('expectedVersion must be the exact approved 3.11.x patch');
  if (typeof raw.usernameFile !== 'string' || typeof raw.passwordFile !== 'string') throw new Error('usernameFile and passwordFile are required');
  if (!Array.isArray(raw.queries) || raw.queries.length === 0) throw new Error('queries must contain representative read-only AQL');
  const names = new Set();
  const queries = raw.queries.map((entry) => {
    if (!entry || typeof entry.name !== 'string' || !entry.name || names.has(entry.name) || typeof entry.query !== 'string' || !entry.query.trim()) {
      throw new Error('Each query needs a unique name and nonempty query');
    }
    names.add(entry.name);
    if (entry.bindVars != null && (typeof entry.bindVars !== 'object' || Array.isArray(entry.bindVars))) throw new Error('bindVars must be an object');
    return { name: entry.name, query: entry.query, bindVars: entry.bindVars ?? {} };
  });
  const concurrency = raw.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Array.isArray(concurrency) || !concurrency.length || concurrency.length > 16 || new Set(concurrency).size !== concurrency.length) throw new Error('concurrency must be a nonempty list of distinct integers');
  for (const value of concurrency) boundedNumber(value, 'concurrency', null, 1, 256, true);
  const metrics = (raw.metrics ?? []).map((entry) => {
    if (!entry || typeof entry.name !== 'string' || !entry.name || /[^a-zA-Z0-9_-]/.test(entry.name)) throw new Error('Metric names must contain only letters, digits, hyphens, or underscores');
    if (Boolean(entry.usernameFile) !== Boolean(entry.passwordFile)) throw new Error('Metric credentials require both files');
    return { name: entry.name, url: cleanUrl(entry.url, 'metrics.url'), usernameFile: entry.usernameFile && resolve(baseDirectory, entry.usernameFile), passwordFile: entry.passwordFile && resolve(baseDirectory, entry.passwordFile) };
  });
  if (new Set(metrics.map((entry) => entry.name)).size !== metrics.length) throw new Error('Metric names must be unique');
  return {
    endpoint: cleanUrl(raw.endpoint, 'endpoint'), database: raw.database, expectedVersion: raw.expectedVersion,
    usernameFile: resolve(baseDirectory, raw.usernameFile), passwordFile: resolve(baseDirectory, raw.passwordFile), queries,
    concurrency, metrics,
    warmupSeconds: boundedNumber(raw.warmupSeconds, 'warmupSeconds', 10, 0, 3600),
    durationSeconds: boundedNumber(raw.durationSeconds, 'durationSeconds', 30, 0.01, 3600),
    requestTimeoutMs: boundedNumber(raw.requestTimeoutMs, 'requestTimeoutMs', 15000, 10, 600000, true),
    queryTimeoutMs: boundedNumber(raw.queryTimeoutMs, 'queryTimeoutMs', 30000, 10, 600000, true),
    maxRunSeconds: boundedNumber(raw.maxRunSeconds, 'maxRunSeconds', 900, 0.1, 86400),
    batchSize: boundedNumber(raw.batchSize, 'batchSize', 1000, 1, 100000, true),
    memoryLimit: boundedNumber(raw.memoryLimit, 'memoryLimit', 134217728, 1, Number.MAX_SAFE_INTEGER, true),
    maxQueryRuntimeSeconds: boundedNumber(raw.maxQueryRuntimeSeconds, 'maxQueryRuntimeSeconds', 25, 0.001, 3600),
  };
}

export async function loadConfig(path) {
  return normalizeConfig(JSON.parse(await readFile(path, 'utf8')), dirname(resolve(path)));
}

async function credentials(usernameFile, passwordFile) {
  const [username, password] = await Promise.all([readFile(usernameFile, 'utf8'), readFile(passwordFile, 'utf8')]);
  const user = username.replace(/\r?\n$/, '');
  const pass = password.replace(/\r?\n$/, '');
  if (!user || user.includes(':') || !pass || /[\r\n]/.test(user) || /[\r\n]/.test(pass)) throw new Error('Credential files must contain a nonempty single line; username cannot contain a colon');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function timedSignal(parent, timeoutMs) {
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Operation timed out')), timeoutMs);
  return { signal: controller.signal, dispose() { clearTimeout(timer); parent?.removeEventListener('abort', abort); } };
}

async function request(url, { authorization, method = 'GET', body, signal, timeoutMs, text = false }) {
  const timer = timedSignal(signal, timeoutMs);
  try {
    const response = await fetch(url, { method, signal: timer.signal, headers: { authorization, ...(body == null ? {} : { 'content-type': 'application/json' }) }, body: body == null ? undefined : JSON.stringify(body), redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status} from ${new URL(url).pathname}`);
    }
    return text ? await response.text() : await response.json();
  } finally { timer.dispose(); }
}

export class LatencyHistogram {
  constructor() { this.counts = new Map(); this.count = 0; }
  record(milliseconds) {
    const bucket = Math.ceil(milliseconds);
    this.counts.set(bucket, (this.counts.get(bucket) ?? 0) + 1);
    this.count += 1;
  }
  percentile(percent) {
    if (!this.count) return null;
    const rank = Math.ceil(this.count * percent / 100);
    let cumulative = 0;
    for (const [bucket, count] of [...this.counts].sort((a, b) => a[0] - b[0])) {
      cumulative += count;
      if (cumulative >= rank) return bucket;
    }
    return null;
  }
}

function statistics() { return { succeeded: 0, failed: 0, documents: 0, latency: new LatencyHistogram(), errors: new Map() }; }
function summarize(stats, elapsedSeconds) {
  return { succeeded: stats.succeeded, failed: stats.failed, errorRate: (stats.succeeded + stats.failed) ? stats.failed / (stats.succeeded + stats.failed) : 0, documents: stats.documents, qps: stats.succeeded / elapsedSeconds, p50Ms: stats.latency.percentile(50), p95Ms: stats.latency.percentile(95), errors: Object.fromEntries(stats.errors) };
}
function queryUrl(config, suffix) { return `${config.endpoint}/_db/${encodeURIComponent(config.database)}${suffix}`; }

export async function executeQuery(config, authorization, query, globalSignal) {
  const timer = timedSignal(globalSignal, config.queryTimeoutMs);
  let cursorId;
  let exhausted = false;
  let documents = 0;
  try {
    let batch = await request(queryUrl(config, '/_api/cursor'), {
      authorization, method: 'POST', signal: timer.signal, timeoutMs: config.requestTimeoutMs,
      body: { query: query.query, bindVars: query.bindVars, batchSize: config.batchSize, memoryLimit: config.memoryLimit, options: { maxRuntime: config.maxQueryRuntimeSeconds, stream: true, cache: false } },
    });
    while (true) {
      if (typeof batch.id === 'string') cursorId = batch.id;
      if (batch.error || !Array.isArray(batch.result) || typeof batch.hasMore !== 'boolean') throw new Error('Invalid AQL cursor response');
      documents += batch.result.length;
      if (!batch.hasMore) { exhausted = true; break; }
      if (!cursorId) throw new Error('AQL cursor has more data but no cursor ID');
      batch = await request(queryUrl(config, `/_api/cursor/${encodeURIComponent(cursorId)}`), { authorization, method: 'PUT', signal: timer.signal, timeoutMs: config.requestTimeoutMs, body: {} });
    }
    return documents;
  } finally {
    timer.dispose();
    if (cursorId && !exhausted) {
      // A separate short timeout allows cleanup after a query or global deadline.
      try { await request(queryUrl(config, `/_api/cursor/${encodeURIComponent(cursorId)}`), { authorization, method: 'DELETE', timeoutMs: Math.min(config.requestTimeoutMs, 2000) }); } catch { /* Server TTL is the final cleanup fallback. */ }
    }
  }
}

async function phase(config, authorization, concurrency, seconds, signal) {
  const total = statistics();
  const byQuery = new Map(config.queries.map((query) => [query.name, statistics()]));
  let nextQuery = 0;
  const started = performance.now();
  const deadline = started + seconds * 1000;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (!signal.aborted && performance.now() < deadline) {
      const query = config.queries[nextQuery++ % config.queries.length];
      const stats = byQuery.get(query.name);
      const queryStarted = performance.now();
      try {
        const documents = await executeQuery(config, authorization, query, signal);
        const latency = performance.now() - queryStarted;
        for (const value of [total, stats]) { value.succeeded += 1; value.documents += documents; value.latency.record(latency); }
      } catch (error) {
        const message = signal.aborted ? 'Run deadline exceeded' : error?.name === 'AbortError' ? 'Operation timed out' : String(error.message ?? error);
        for (const value of [total, stats]) { value.failed += 1; value.errors.set(message, (value.errors.get(message) ?? 0) + 1); }
        // Failed calls must not create an unbounded tight retry loop.
        if (!signal.aborted) await new Promise((done) => setTimeout(done, 25));
      }
    }
  }));
  const elapsedSeconds = (performance.now() - started) / 1000;
  return { concurrency, scheduledSeconds: seconds, elapsedSeconds, ...summarize(total, elapsedSeconds), queries: Object.fromEntries([...byQuery].map(([name, stats]) => [name, summarize(stats, elapsedSeconds)])) };
}

async function metricsSnapshot(config, authorization, signal) {
  const entries = await Promise.all(config.metrics.map(async (entry) => {
    try {
      const auth = entry.usernameFile ? await credentials(entry.usernameFile, entry.passwordFile) : authorization;
      return [entry.name, { at: new Date().toISOString(), text: await request(entry.url, { authorization: auth, signal, timeoutMs: config.requestTimeoutMs, text: true }) }];
    } catch (error) { return [entry.name, { at: new Date().toISOString(), error: String(error.message ?? error) }]; }
  }));
  return Object.fromEntries(entries);
}

export async function runBenchmark(config, scenario, { onProgress = () => {} } = {}) {
  if (typeof scenario !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(scenario)) throw new Error('scenario must contain only letters, digits, hyphens, or underscores');
  const authorization = await credentials(config.usernameFile, config.passwordFile);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Run deadline exceeded')), config.maxRunSeconds * 1000);
  const startedAt = new Date().toISOString();
  const result = { scenario, endpoint: config.endpoint, database: config.database, expectedVersion: config.expectedVersion, startedAt, latencyPrecisionMs: 1, latencyPopulation: 'successful fully consumed queries', sweeps: [], metrics: {}, completed: false };
  try {
    const version = await request(`${config.endpoint}/_api/version`, { authorization, signal: controller.signal, timeoutMs: config.requestTimeoutMs });
    if (version.version !== config.expectedVersion) throw new Error(`Version mismatch: expected ${config.expectedVersion}; received ${String(version.version)}`);
    result.serverVersion = version.version;
    // Fail closed: no timed query starts unless the server explicitly identifies
    // every configured query as non-modifying. Use a database read-only account too.
    for (const query of config.queries) {
      const explanation = await request(queryUrl(config, '/_api/explain'), { authorization, method: 'POST', signal: controller.signal, timeoutMs: config.requestTimeoutMs, body: { query: query.query, bindVars: query.bindVars } });
      if (explanation.plan?.isModificationQuery !== false) throw new Error(`Query ${query.name} did not pass the read-only execution-plan check`);
    }
    result.queryNames = config.queries.map((query) => query.name);
    result.settings = Object.fromEntries(['concurrency', 'warmupSeconds', 'durationSeconds', 'requestTimeoutMs', 'queryTimeoutMs', 'maxRunSeconds', 'batchSize', 'memoryLimit', 'maxQueryRuntimeSeconds'].map((key) => [key, config[key]]));
    result.metrics.before = await metricsSnapshot(config, authorization, controller.signal);
    for (const concurrency of config.concurrency) {
      if (controller.signal.aborted) throw new Error('Run deadline exceeded');
      onProgress(`Concurrency ${concurrency}: warming up`);
      const warmup = await phase(config, authorization, concurrency, config.warmupSeconds, controller.signal);
      if (controller.signal.aborted) throw new Error('Run deadline exceeded');
      onProgress(`Concurrency ${concurrency}: measuring`);
      const sweep = await phase(config, authorization, concurrency, config.durationSeconds, controller.signal);
      sweep.warmup = { succeeded: warmup.succeeded, failed: warmup.failed };
      result.sweeps.push(sweep);
      if (controller.signal.aborted) throw new Error('Run deadline exceeded');
    }
    result.metrics.after = await metricsSnapshot(config, authorization, controller.signal);
    if (controller.signal.aborted) throw new Error('Run deadline exceeded');
    result.completed = true;
  } catch (error) { result.error = controller.signal.aborted ? 'Run deadline exceeded' : String(error.message ?? error); }
  finally { clearTimeout(timer); result.finishedAt = new Date().toISOString(); }
  return result;
}

function csvCell(value) { return `"${String(value ?? '').replaceAll('"', '""')}"`; }
export function resultsCsv(result) {
  const columns = ['scenario', 'concurrency', 'scheduledSeconds', 'elapsedSeconds', 'succeeded', 'failed', 'errorRate', 'qps', 'p50Ms', 'p95Ms', 'documents'];
  return [columns.join(','), ...result.sweeps.map((sweep) => columns.map((column) => csvCell(column === 'scenario' ? result.scenario : sweep[column])).join(','))].join('\n') + '\n';
}

export async function writeResults(directory, result) {
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, `${result.scenario}.json`), JSON.stringify(result, null, 2) + '\n');
  await writeFile(resolve(directory, `${result.scenario}.csv`), resultsCsv(result));
}
