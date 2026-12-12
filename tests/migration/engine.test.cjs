'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const arangoshModule = {exports: {}};
vm.runInThisContext('(function(module) {' + fs.readFileSync(path.join(__dirname,
  '../../charts/arangodb-migration/files/engine.js'), 'utf8') + '\n})', {filename: 'engine.js'})(arangoshModule);
const engine = arangoshModule.exports;

const clone = value => JSON.parse(JSON.stringify(value));
function collection(name, count, type = 2) {
  return {name, count, type, indexes: [{type: 'primary', name: 'primary', id: '0'},
    ...(name === 'vertices' ? [{type: 'persistent', name: 'unique_email', unique: true, sparse: false, fields: ['email']}] : [])],
  properties: {type, waitForSync: false, keyOptions: {type: 'traditional', allowUserKeys: true}}};
}
function inventory() {
  return {systemAnalyzers: [], databases: [{name: 'app', exists: true,
    collections: [collection('vertices', 2), collection('edges', 1, 3), collection('_graphs', 1),
      collection('_analyzers', 0), collection('_aqlfunctions', 0), collection('_apps', 0)],
    graphs: [{_key: 'graph', _rev: '123', edgeDefinitions: [{collection: 'edges', from: ['vertices'], to: ['vertices']}], orphanCollections: []}],
    views: [], analyzers: [], udfs: [], edges: [{name: 'edges', dangling: 0}]}]};
}
function harness() {
  const config = {phase: 'preflight', runId: 'run1', expectedVersion: '3.11.14', databases: ['app'],
    root: '/dump', source: 'tcp://old:8529', target: 'tcp://new:8529', writesPaused: true, threads: 2,
    verification: {queries: [{database: 'app', name: 'read', query: 'RETURN 1', expected: [1]}]}};
  const files = new Map();
  const directories = new Set(['/dump']);
  let source = inventory();
  let target = {systemAnalyzers: [], databases: [{name: 'app', exists: false, collections: [], graphs: [], views: [], analyzers: [], udfs: [], edges: []}]};
  let versions = {source: '3.11.14', target: '3.11.14', tools: '3.11.14', sourceRole: 'SINGLE', targetRole: 'COORDINATOR', sourceId: 'old', targetId: 'new'};
  const calls = [];
  const io = {
    exists: path => files.has(path) || directories.has(path),
    mkdir: path => { let part = ''; path.split('/').filter(Boolean).forEach(p => { part += '/' + p; directories.add(part); }); },
    readJson: path => JSON.parse(files.get(path)),
    writeJson: (path, value) => files.set(path, JSON.stringify(value)),
    now: () => '2026-12-11T00:00:00Z',
    versions: () => versions,
    inventory: side => clone(side === 'source' ? source : target),
    files: path => [...files.keys()].filter(f => f.startsWith(path + '/')),
    sha256: path => crypto.createHash('sha256').update(files.get(path)).digest('hex'),
    query: () => [1],
    dump: (db, dir) => { calls.push('dump'); files.set(dir + '/data.json', '{"_key":"a"}'); },
    restoreSystemAnalyzers: () => calls.push('analyzers'),
    restore: () => {
      calls.push('restore'); target = clone(source);
      target.databases[0].collections.filter(c => !c.name.startsWith('_')).forEach(c => {
        Object.assign(c.properties, {numberOfShards: 1, shardKeys: ['_key'], replicationFactor: 2, writeConcern: 1});
      });
    },
    waitHealthy: () => calls.push('health'),
    verifySystemAnalyzers: () => calls.push('verifyAnalyzers')
  };
  return {config, io, calls, files, source: () => source, target: () => target,
    setSource: value => { source = value; }, setTarget: value => { target = value; },
    setVersions: value => { versions = Object.assign(versions, value); },
    run: phase => { config.phase = phase; engine.createEngine(io, config).run(); }};
}

test('complete migration keeps unique secondary indexes using a single shard and verifies graph data', () => {
  const h = harness();
  ['preflight', 'dump', 'restore', 'verify'].forEach(h.run);
  assert.ok(h.files.has('/dump/run1/reports/verify.complete.json'));
  assert.equal(h.target().databases[0].collections.find(c => c.name === 'vertices').indexes[1].fields[0], 'email');
  assert.deepEqual(h.calls, ['dump', 'analyzers', 'restore', 'health', 'health', 'verifyAnalyzers']);
});

test('dump refuses to run without an explicit write freeze', () => {
  const h = harness(); h.run('preflight'); h.config.writesPaused = false;
  assert.throws(() => h.run('dump'), /writesPaused/);
  assert.deepEqual(h.calls, []);
});

test('all live/tool versions must match exactly before any migration action', () => {
  const h = harness(); h.setVersions({source: '3.11.13'});
  assert.throws(() => h.run('preflight'), /source version/);
  assert.deepEqual(h.calls, []);
});

test('restore rejects a tampered or incomplete dump before touching the destination', () => {
  const h = harness(); h.run('preflight'); h.run('dump');
  h.files.set('/dump/run1/dump/app/data.json', 'changed');
  assert.throws(() => h.run('restore'), /checksums/);
  assert.deepEqual(h.calls, ['dump']);
});

test('restore refuses an existing application collection, even if empty', () => {
  const h = harness(); h.run('preflight'); h.run('dump');
  const target = inventory(); target.databases[0].collections = [collection('vertices', 0)];
  h.setTarget(target);
  assert.throws(() => h.run('restore'), /Destination contains/);
  assert.deepEqual(h.calls, ['dump']);
});

test('a failed restore creates a sentinel and cannot retry automatically', () => {
  const h = harness(); h.run('preflight'); h.run('dump');
  h.io.restore = () => { throw new Error('connection interrupted'); };
  assert.throws(() => h.run('restore'), /connection interrupted/);
  assert.ok(h.files.has('/dump/run1/reports/restore.started.json'));
  assert.throws(() => h.run('restore'), /already attempted/);
});

test('run IDs and explicit database allowlists prevent path traversal', () => {
  const h = harness(); h.config.runId = '../other';
  assert.throws(() => h.run('preflight'), /Unsafe run ID/);
  h.config.runId = 'run1'; h.config.databases = ['../system'];
  assert.throws(() => h.run('preflight'), /Unsafe database/);
});

test('nonempty Foxx/queue metadata and dangling source edges are blocking findings', () => {
  const h = harness(); const source = h.source();
  source.databases[0].collections.find(c => c.name === '_apps').count = 1;
  assert.throws(() => h.run('preflight'), /Unsupported nonempty system collection/);
  source.databases[0].collections.find(c => c.name === '_apps').count = 0;
  source.databases[0].edges[0].dangling = 1;
  assert.throws(() => h.run('preflight'), /dangling edges/);
});

test('a named graph missing a referenced collection is blocked', () => {
  const source = inventory(); source.databases[0].graphs[0].edgeDefinitions[0].from.push('missing');
  assert.throws(() => engine.validateInventory(source), /missing collections/);
});

test('verification catches lost indexes, graph changes and dangling edges', () => {
  const source = inventory(); const target = clone(source);
  target.databases[0].collections[0].indexes.pop();
  assert.throws(() => engine.compare(source, target, false), /Index definitions mismatch/);
  target.databases[0].collections = clone(source.databases[0].collections);
  target.databases[0].graphs[0].orphanCollections.push('vertices');
  assert.throws(() => engine.compare(source, target, false), /Graph definitions mismatch/);
  target.databases[0].graphs = clone(source.databases[0].graphs);
  target.databases[0].edges[0].dangling = 1;
  assert.throws(() => engine.compare(source, target, false), /dangling edges/);
});

test('source user accounts are excluded from selected migration collections', () => {
  assert.equal(engine.selected({name: '_users'}), false);
  assert.equal(engine.selected({name: '_graphs'}), true);
  assert.equal(engine.selected({name: '_analyzers'}), true);
});

test('query fixtures must address an explicitly selected database and verify expected rows', () => {
  const h = harness(); h.config.verification.queries[0].database = '_system';
  assert.throws(() => h.run('preflight'), /not allowlisted/);
  h.config.verification.queries[0].database = 'app'; h.io.query = () => [2];
  assert.throws(() => h.run('preflight'), /query result mismatch/);
});

function adapter(arango) {
  const source = fs.readFileSync(path.join(__dirname,
    '../../charts/arangodb-migration/files/run.js'), 'utf8').split('const io = {')[0];
  const load = vm.runInThisContext('(function(require) {' + source +
    '\nreturn {result, fixture, query, mutablePlan, shardState, validateHealth}; })', {filename: 'migration-adapter.js'});
  return load(name => {
    if (name === 'fs') return {read: () => JSON.stringify({source: 'tcp://source:8529', target: 'tcp://target:8529'})};
    if (name === 'internal') return {env: {MIG_SOURCE_USERNAME: 'reader', MIG_SOURCE_PASSWORD: 'test-secret'}};
    if (name === '@arangodb') return {arango};
    if (name === '/scripts/engine.js') return engine;
    throw new Error('Unexpected module: ' + name);
  });
}

test('adapter rejects error status codes even when the API omits error:true', () => {
  const a = adapter({});
  assert.throws(() => a.result({code: 403, errorMessage: 'forbidden'}), /forbidden/);
});

test('fixture EXPLAIN must explicitly classify a non-modifying plan and reject nested writes', () => {
  let plan = {nodes: []};
  const arango = {reconnect() {}, POST: () => ({plan})};
  const a = adapter(arango);
  const fixture = {database: 'app', name: 'query', query: 'RETURN 1', expected: [1]};
  assert.throws(() => a.fixture('source', fixture), /validated read-only plan/);
  plan = {isModificationQuery: true, nodes: []};
  assert.throws(() => a.fixture('source', fixture), /validated read-only plan/);
  plan = {isModificationQuery: false, nodes: [{type: 'SubqueryNode', subquery: {nodes: [{type: 'RemoveNode'}]}}]};
  assert.throws(() => a.fixture('source', fixture), /validated read-only plan/);
});

test('adapter consumes all cursor pages and cleans up a cursor when a later page fails', () => {
  const deleted = [];
  const arango = {POST: () => ({result: [1], hasMore: true, id: 'cursor1'}),
    PUT: () => ({result: [2], hasMore: false}), DELETE: path => deleted.push(path)};
  const a = adapter(arango);
  assert.deepEqual(a.query('app', 'RETURN 1'), [1, 2]);
  assert.deepEqual(deleted, []);
  arango.PUT = () => { throw new Error('connection lost'); };
  assert.throws(() => a.query('app', 'RETURN 1'), /connection lost/);
  assert.deepEqual(deleted, ['/_db/app/_api/cursor/cursor1']);
});

test('shard readiness requires planned leaders and every planned follower in Current', () => {
  let current = {leader: 'a', followers: []};
  const a = adapter({GET: () => ({results: {vertices: {
    Plan: {s1: {leader: 'a', followers: ['b']}}, Current: {s1: current}
  }}})});
  assert.equal(a.shardState('app'), false);
  current = {leader: 'b', followers: ['a']};
  assert.equal(a.shardState('app'), false);
  current = {leader: 'a', followers: ['b']};
  assert.equal(a.shardState('app'), true);
});

test('retired Coordinator health records do not block a healthy scaled cluster', () => {
  const a = adapter({});
  const health = {};
  for (let i = 0; i < 3; i++) {
    health['agent' + i] = {Role: 'Agent', Status: 'GOOD'};
    health['db' + i] = {Role: 'DBServer', Status: 'GOOD'};
  }
  health.coordinator0 = {Role: 'Coordinator', Status: 'GOOD'};
  health.coordinator1 = {Role: 'COORDINATOR', Status: 'GOOD'};
  health.retiredCoordinator = {Role: 'Coordinator', Status: 'BAD'};
  assert.doesNotThrow(() => a.validateHealth(health, 3));
  health.retiredDBServer = {Role: 'DBServer', Status: 'BAD'};
  assert.throws(() => a.validateHealth(health, 3), /unhealthy registered durable/);
  delete health.retiredDBServer;
  health.coordinator1.Status = 'BAD';
  assert.throws(() => a.validateHealth(health, 3), /two healthy Coordinators/);
});
