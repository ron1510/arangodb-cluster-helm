'use strict';

const fs = require('fs');
const internal = require('internal');
const arango = require('@arangodb').arango;
const engine = require('/scripts/engine.js');
const config = JSON.parse(fs.read('/scripts/config.json'));
const env = internal.env;

function ensure(condition, message) { if (!condition) { throw new Error(message); } }
function dbPath(database, suffix) { return '/_db/' + encodeURIComponent(database) + suffix; }
function connection(side, database) {
  const prefix = side === 'source' ? 'MIG_SOURCE_' : 'MIG_TARGET_';
  arango.reconnect(config[side], database || '_system', env[prefix + 'USERNAME'], env[prefix + 'PASSWORD']);
}
function result(value) {
  ensure(value && !value.error && !(typeof value.code === 'number' && value.code >= 400),
    'Database API request failed: ' + (value && value.errorMessage));
  return value;
}
function get(database, suffix) { return result(arango.GET(dbPath(database, suffix))); }
function post(database, suffix, data) { return result(arango.POST(dbPath(database, suffix), JSON.stringify(data))); }
function query(database, aql, bindVars) {
  let cursor = post(database, '/_api/cursor', {query: aql, bindVars: bindVars || {}, batchSize: 1000});
  let finished = false;
  try {
    const rows = cursor.result.slice();
    while (cursor.hasMore) {
      cursor = result(arango.PUT(dbPath(database, '/_api/cursor/' + encodeURIComponent(cursor.id)), '{}'));
      rows.push.apply(rows, cursor.result);
    }
    finished = true;
    return rows;
  } finally {
    if (!finished && cursor.id) {
      try { arango.DELETE(dbPath(database, '/_api/cursor/' + encodeURIComponent(cursor.id))); }
      catch (_) { /* Preserve the original request failure. */ }
    }
  }
}
function mutablePlan(node) {
  if (!node || typeof node !== 'object') { return false; }
  if (typeof node.type === 'string' && /^(Insert|Update|Replace|Upsert|Remove)Node$/.test(node.type)) { return true; }
  if (node.accessType === 'write') { return true; }
  return Object.keys(node).some(k => mutablePlan(node[k]));
}
function fixture(side, entry) {
  connection(side, entry.database);
  const explained = post(entry.database, '/_api/explain', {query: entry.query, bindVars: entry.bindVars || {}});
  ensure(explained.plan && explained.plan.isModificationQuery === false && !mutablePlan(explained),
    'Query fixtures must have a validated read-only plan: ' + entry.name);
  return query(entry.database, entry.query, entry.bindVars);
}
function tool(command, args) {
  const status = internal.executeExternalAndWait(command, args);
  ensure(status && status.status === 'TERMINATED' && status.exit === 0,
    command + ' failed (exit ' + (status && status.exit) + '); destination may be partially restored');
}
function toolVersion(binary) {
  const output = '/tmp/' + binary + '-version.json';
  tool('/bin/sh', ['-c', '"$1" --version-json > "$2"', 'version', binary, output]);
  return JSON.parse(fs.read(output)).version;
}
function nativeArgs(side, database) {
  const prefix = side === 'source' ? 'MIG_SOURCE_' : 'MIG_TARGET_';
  return ['--configuration', 'none', '--server.endpoint', config[side], '--server.database', database,
    '--server.username', '@' + prefix + 'USERNAME@', '--server.password', '@' + prefix + 'PASSWORD@',
    '--threads', String(config.threads)];
}
function publicView(view, database) {
  const properties = get(database, '/_api/view/' + encodeURIComponent(view.name) + '/properties');
  ['id', 'globallyUniqueId', 'code', 'error', 'name', 'type'].forEach(k => { delete properties[k]; });
  return {name: view.name, type: view.type, properties: properties};
}
function analyzers(database) {
  return get(database, '/_api/analyzer').result.filter(a => a.name.startsWith(database + '::'))
    .map(a => ({name: a.name, type: a.type, properties: a.properties, features: a.features}));
}
function referencedSystemAnalyzers(value, found) {
  if (typeof value === 'string' && /^_system::[A-Za-z][A-Za-z0-9_-]*$/.test(value)) { found[value] = true; }
  else if (value && typeof value === 'object') {
    Object.keys(value).forEach(k => referencedSystemAnalyzers(value[k], found));
  }
}
function inventory(side, databases) {
  connection(side, '_system');
  const available = get('_system', '/_api/database').result;
  const sharedAnalyzers = analyzers('_system');
  const needs = {};
  const all = databases.map(database => {
    if (!available.includes(database)) {
      return {name: database, exists: false, collections: [], graphs: [], views: [], analyzers: [], udfs: [], edges: []};
    }
    connection(side, database);
    const collections = get(database, '/_api/collection?excludeSystem=false').result.map(c => {
      const collectionPath = '/_api/collection/' + encodeURIComponent(c.name);
      const properties = get(database, collectionPath + '/properties');
      properties.type = c.type;
      return {name: c.name, type: c.type, count: get(database, collectionPath + '/count').count,
        properties: properties, indexes: get(database, '/_api/index?collection=' + encodeURIComponent(c.name)).indexes};
    });
    const names = collections.map(c => c.name);
    const metadata = name => names.includes(name) ? query(database, 'FOR d IN @@collection RETURN d', {'@collection': name}) : [];
    const views = get(database, '/_api/view').result.map(v => publicView(v, database));
    const withCollections = collections.filter(c => c.type === 2 && !c.name.startsWith('_')).map(c =>
      '`' + c.name.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`');
    const edges = collections.filter(c => c.type === 3 && !c.name.startsWith('_')).map(c => ({name: c.name,
      dangling: query(database, (withCollections.length ? 'WITH ' + withCollections.join(', ') + ' ' : '') +
        'FOR e IN @@edge FILTER DOCUMENT(e._from) == null OR DOCUMENT(e._to) == null COLLECT WITH COUNT INTO n RETURN n',
      {'@edge': c.name})[0]}));
    const data = {name: database, exists: true, collections: collections, views: views,
      graphs: metadata('_graphs'), analyzers: analyzers(database), udfs: metadata('_aqlfunctions'), edges: edges};
    referencedSystemAnalyzers([collections.map(c => c.indexes), views, data.analyzers], needs);
    return data;
  });
  // Pipeline Analyzer dependencies can themselves refer to _system Analyzers.
  let before;
  do {
    before = Object.keys(needs).length;
    sharedAnalyzers.filter(a => needs[a.name]).forEach(a => referencedSystemAnalyzers(a, needs));
  } while (before !== Object.keys(needs).length);
  const required = Object.keys(needs).map(name => {
    const analyzer = sharedAnalyzers.find(a => a.name === name);
    ensure(analyzer, 'Missing source _system Analyzer dependency: ' + name);
    return analyzer;
  });
  return {databases: all, systemAnalyzers: required};
}
function systemAnalyzers(items, create) {
  connection('target', '_system');
  const current = analyzers('_system');
  items.forEach(analyzer => {
    const existing = current.find(a => a.name === analyzer.name);
    if (existing) { ensure(engine.equal(analyzer, existing), 'Conflicting target Analyzer: ' + analyzer.name); }
    else {
      ensure(create, 'Missing target Analyzer: ' + analyzer.name);
      post('_system', '/_api/analyzer', {name: analyzer.name.slice('_system::'.length), type: analyzer.type,
        properties: analyzer.properties, features: analyzer.features});
    }
  });
}
function shardState(database) {
  const distribution = get(database, '/_admin/cluster/shardDistribution').results;
  ensure(distribution && typeof distribution === 'object', 'No shard distribution returned for ' + database);
  return Object.keys(distribution).every(name => {
    const collection = distribution[name];
    if (!collection.Plan || !collection.Current) { return false; }
    return Object.keys(collection.Plan).every(shard => {
      const plan = collection.Plan[shard];
      const current = collection.Current[shard];
      return current && current.leader === plan.leader &&
        engine.equal((current.followers || []).slice().sort(), (plan.followers || []).slice().sort());
    });
  });
}
function validateHealth(health, minimumDBServers) {
  ensure(health && Object.keys(health).length, 'Cluster health has no servers');
  const servers = Object.keys(health).map(id => health[id]);
  const role = server => String(server.Role || '').toLowerCase().replace(/[-_]/g, '');
  const good = server => String(server.Status || '').toUpperCase() === 'GOOD';
  const agents = servers.filter(s => role(s) === 'agent');
  const dbServers = servers.filter(s => role(s) === 'dbserver');
  const coordinators = servers.filter(s => role(s) === 'coordinator');
  ensure(agents.filter(good).length >= 3, 'Agency quorum topology is incomplete');
  ensure(dbServers.filter(good).length >= minimumDBServers, 'Not enough healthy DB-Servers');
  ensure(agents.concat(dbServers).every(good), 'Cluster includes unhealthy registered durable servers');
  // Agency health records can outlive a Coordinator removed during scaling.
  // Durable role failures still block verification; retired stateless records do not.
  ensure(coordinators.filter(good).length >= 2, 'At least two healthy Coordinators are required');
}
function healthy(databases) {
  const deadline = Date.now() + config.verification.syncTimeoutSeconds * 1000;
  let last = 'not checked';
  while (Date.now() < deadline) {
    try {
      connection('target', '_system');
      const health = get('_system', '/_admin/cluster/health').Health;
      validateHealth(health, config.verification.minimumDBServers);
      ensure(databases.every(database => shardState(database)), 'Shards are not synchronized');
      return;
    } catch (error) { last = String(error.message || error); }
    internal.sleep(2);
  }
  throw new Error('Cluster/shard synchronization timed out: ' + last);
}

const io = {
  exists: path => fs.exists(path),
  mkdir: path => fs.makeDirectoryRecursive(path),
  readJson: path => JSON.parse(fs.read(path)),
  writeJson: (path, value) => fs.write(path, JSON.stringify(value, null, 2) + '\n'),
  now: () => new Date().toISOString(),
  files: root => fs.listTree(root).map(name => root + '/' + name).filter(path => fs.isFile(path)),
  sha256: path => {
    const output = '/tmp/migration-checksum';
    tool('/bin/sh', ['-c', 'sha256sum "$1" > "$2"', 'checksum', path, output]);
    const digest = fs.read(output).slice(0, 64);
    ensure(/^[0-9a-f]{64}$/.test(digest), 'Could not checksum dump file');
    return digest;
  },
  versions: () => {
    const tools = ['arangosh', 'arangodump', 'arangorestore'].map(toolVersion);
    ensure(tools.every(version => version === config.expectedVersion), 'Every native client tool must match expectedVersion exactly');
    connection('source', '_system');
    const source = get('_system', '/_api/version?details=true');
    ensure(source.license === 'community', 'This migration profile supports Community source only');
    const sourceRole = get('_system', '/_admin/server/role').role;
    const sourceId = get('_system', '/_api/replication/server-id').serverId;
    connection('target', '_system');
    const target = get('_system', '/_api/version?details=true');
    ensure(target.license === 'community', 'This migration profile supports Community target only');
    return {source: source.version, target: target.version, tools: tools[0], sourceRole: sourceRole,
      targetRole: get('_system', '/_admin/server/role').role, sourceId: sourceId,
      targetId: get('_system', '/_admin/server/id').id};
  },
  inventory: inventory,
  query: fixture,
  dump: (database, directory) => {
    const args = nativeArgs('source', database.name).concat(['--output-directory', directory,
      '--include-system-collections', 'true', '--compress-output', 'false', '--dump-views', 'true']);
    database.collections.filter(engine.selected).forEach(c => args.push('--collection', c.name));
    ensure(database.collections.some(engine.selected), 'Database has no migratable collections: ' + database.name);
    tool('arangodump', args);
  },
  restoreSystemAnalyzers: items => systemAnalyzers(items, true),
  verifySystemAnalyzers: items => systemAnalyzers(items, false),
  restore: (database, directory) => {
    connection('target', '_system');
    if (!get('_system', '/_api/database').result.includes(database.name)) {
      post('_system', '/_api/database', {name: database.name, options: {replicationFactor: 2, writeConcern: 1}});
    }
    const input = '/tmp/restore-' + database.name;
    ensure(!fs.exists(input), 'Temporary restore directory already exists');
    fs.makeDirectory(input);
    fs.list(directory).forEach(file => {
      const source = directory + '/' + file;
      const destination = input + '/' + file;
      ensure(fs.isFile(source), 'Unexpected nested dump content: ' + file);
      if (file.endsWith('.structure.json')) {
        const structure = JSON.parse(fs.read(source));
        ensure(engine.selected({name: structure.parameters.name}), 'Unexpected system collection in dump');
        if (!structure.parameters.name.startsWith('_')) {
          Object.assign(structure.parameters, {numberOfShards: 1, shardKeys: ['_key'], replicationFactor: 2, writeConcern: 1});
        }
        fs.write(destination, JSON.stringify(structure));
      } else {
        // Link immutable data instead of copying it into the small temporary volume.
        tool('/bin/sh', ['-c', 'ln -s "$1" "$2"', 'dump-link', source, destination]);
      }
    });
    const args = nativeArgs('target', database.name).concat(['--input-directory', input,
      '--include-system-collections', 'true', '--overwrite', 'false', '--create-database', 'false',
      '--number-of-shards', '1', '--replication-factor', '2']);
    database.collections.filter(engine.selected).forEach(c => args.push('--collection', c.name));
    database.views.forEach(v => args.push('--view', v.name));
    tool('arangorestore', args);
  },
  waitHealthy: healthy
};

try {
  engine.createEngine(io, config).run();
  print(JSON.stringify({phase: config.phase, runId: config.runId, status: 'complete'}));
} catch (error) {
  print(JSON.stringify({phase: config.phase, runId: config.runId, status: 'failed', message: String(error.message || error)}));
  internal.exit(1);
}
