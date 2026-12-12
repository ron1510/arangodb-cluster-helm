'use strict';

// The adapter owns arangosh APIs. This module also runs unchanged in Node tests.
const METADATA = ['_graphs', '_analyzers', '_aqlfunctions'];
const IGNORED = ['_users', '_frontend', '_pregel_queries'];
const INDEX_FIELDS = ['type', 'name', 'fields', 'unique', 'sparse', 'deduplicate',
  'storedValues', 'estimates', 'cacheEnabled', 'expireAfter', 'minLength',
  'geoJson', 'legacyPolygons', 'primarySort', 'analyzer', 'features',
  'includeAllFields', 'trackListPositions', 'searchField', 'version'];

function assert(condition, message) {
  if (!condition) { throw new Error(message); }
}

function canonical(value) {
  if (Array.isArray(value)) { return value.map(canonical); }
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).sort().forEach(k => { out[k] = canonical(value[k]); });
    return out;
  }
  return value;
}

function equal(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }
function ordered(items) { return items.slice().sort((a, b) => a.name.localeCompare(b.name)); }
function documents(items) {
  return items.map(item => {
    const out = Object.assign({}, item);
    delete out._id; delete out._rev;
    return out;
  }).sort((a, b) => JSON.stringify(canonical(a)).localeCompare(JSON.stringify(canonical(b))));
}
function indexes(items) {
  return ordered(items.filter(i => !['primary', 'edge'].includes(i.type)).map(index => {
    const out = {};
    INDEX_FIELDS.forEach(k => { if (index[k] !== undefined) { out[k] = index[k]; } });
    return out;
  }));
}
function selected(collection) { return !collection.name.startsWith('_') || METADATA.includes(collection.name); }
function normalProperties(properties) {
  const out = {};
  ['type', 'keyOptions', 'waitForSync', 'schema', 'computedValues', 'cacheEnabled'].forEach(k => {
    if (properties[k] !== undefined) { out[k] = properties[k]; }
  });
  if (out.keyOptions) {
    out.keyOptions = Object.assign({}, out.keyOptions);
    delete out.keyOptions.lastValue;
  }
  return out;
}

function validateInventory(inventory) {
  inventory.databases.forEach(database => {
    assert(database.exists, 'Source database does not exist: ' + database.name);
    database.collections.forEach(collection => {
      const p = collection.properties || {};
      assert(!p.isSmart && !p.isDisjoint && p.replicationFactor !== 'satellite',
        'Enterprise graph/collection metadata is unsupported: ' + database.name + '/' + collection.name);
      assert(!p.distributeShardsLike, 'Source distributeShardsLike requires an explicit reviewed migration: ' + collection.name);
      if (collection.name.startsWith('_') && !selected(collection) && collection.count > 0) {
        assert(IGNORED.includes(collection.name) || collection.name.startsWith('_statistics'),
          'Unsupported nonempty system collection (including Foxx/queues): ' + database.name + '/' + collection.name);
      }
      if (!collection.name.startsWith('_')) {
        assert(!p.shardKeys || equal(p.shardKeys, ['_key']), 'Custom source shard keys are unsupported: ' + collection.name);
        assert(['traditional', 'padded', 'uuid', 'autoincrement'].includes((p.keyOptions || {}).type || 'traditional'),
          'Unsupported key generator: ' + collection.name);
      }
    });
    assert(database.edges.every(e => e.dangling === 0), 'Source contains dangling edges in ' + database.name);
    const names = database.collections.map(c => c.name);
    database.graphs.forEach(graph => {
      const needed = (graph.orphanCollections || []).slice();
      (graph.edgeDefinitions || []).forEach(edge => {
        needed.push(edge.collection); needed.push.apply(needed, edge.from || []); needed.push.apply(needed, edge.to || []);
      });
      assert(needed.every(n => names.includes(n)), 'Named graph has missing collections: ' + graph._key);
    });
  });
}

function targetEmpty(inventory) {
  inventory.databases.forEach(database => {
    if (!database.exists) { return; }
    assert(database.collections.every(c => c.name.startsWith('_') && (!METADATA.includes(c.name) || c.count === 0)),
      'Destination contains application collections or metadata: ' + database.name);
    assert(database.views.length === 0, 'Destination contains Views: ' + database.name);
  });
}

function compare(source, target, checkTopology) {
  source.databases.forEach(src => {
    const dst = target.databases.find(d => d.name === src.name);
    assert(dst && dst.exists, 'Missing destination database: ' + src.name);
    const a = ordered(src.collections.filter(selected));
    const b = ordered(dst.collections.filter(selected));
    assert(equal(a.map(c => c.name), b.map(c => c.name)), 'Collection inventory mismatch in ' + src.name);
    a.forEach((collection, i) => {
      const restored = b[i];
      assert(collection.count === restored.count, 'Document count mismatch: ' + src.name + '/' + collection.name);
      assert(equal(indexes(collection.indexes), indexes(restored.indexes)), 'Index definitions mismatch: ' + collection.name);
      assert(equal(normalProperties(collection.properties), normalProperties(restored.properties)),
        'Collection properties mismatch: ' + collection.name);
      if (checkTopology && !collection.name.startsWith('_')) {
        const p = restored.properties;
        assert(p.numberOfShards === 1 && equal(p.shardKeys, ['_key']) && p.replicationFactor === 2 && p.writeConcern === 1,
          'Destination topology mismatch: ' + collection.name);
      }
    });
    assert(equal(documents(src.graphs), documents(dst.graphs)), 'Graph definitions mismatch: ' + src.name);
    assert(equal(ordered(src.analyzers), ordered(dst.analyzers)), 'Analyzer definitions mismatch: ' + src.name);
    assert(equal(documents(src.udfs), documents(dst.udfs)), 'UDF definitions mismatch: ' + src.name);
    assert(equal(ordered(src.views), ordered(dst.views)), 'View definitions mismatch: ' + src.name);
    assert(dst.edges.every(e => e.dangling === 0), 'Destination has dangling edges: ' + src.name);
  });
}

function validateQueries(queries, databases) {
  queries.forEach(q => {
    assert(databases.includes(q.database), 'Query fixture database is not allowlisted: ' + q.database);
    assert(typeof q.query === 'string' && Array.isArray(q.expected), 'Query fixture requires query and expected array');
  });
}

function createEngine(io, config) {
  const path = config.root + '/' + config.runId;
  const report = name => path + '/reports/' + name + '.json';
  const read = name => io.readJson(report(name));
  const put = (name, value) => {
    assert(!io.exists(report(name)), 'Phase artifact already exists: ' + name);
    io.writeJson(report(name), value);
  };
  const identity = {runId: config.runId, expectedVersion: config.expectedVersion,
    source: config.source, target: config.target, databases: config.databases,
    queries: config.verification.queries};
  function check() {
    assert(/^3\.11\.\d+$/.test(config.expectedVersion), 'Exact 3.11.x patch is required');
    assert(/^[a-z0-9](?:[a-z0-9-]{0,10}[a-z0-9])?$/.test(config.runId), 'Unsafe run ID');
    assert(config.databases.length > 0 && new Set(config.databases).size === config.databases.length, 'Database allowlist is required and must be unique');
    assert(config.databases.every(d => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(d)), 'Unsafe database name');
    assert(config.source !== config.target, 'Source and target endpoints must differ');
    validateQueries(config.verification.queries, config.databases);
    const versions = io.versions();
    ['source', 'target', 'tools'].forEach(key => assert(versions[key] === config.expectedVersion,
      key + ' version must equal ' + config.expectedVersion + ', got ' + versions[key]));
    assert(versions.sourceRole === 'SINGLE', 'Source must be a single server');
    assert(versions.targetRole === 'COORDINATOR', 'Target must be a cluster Coordinator');
    assert(versions.sourceId !== versions.targetId, 'Source and destination must be different deployments');
    return versions;
  }
  function prior() {
    assert(io.exists(report('preflight')), 'Run preflight first');
    const previous = read('preflight');
    assert(equal(identity, previous.identity), 'Run configuration differs from preflight');
    return previous;
  }
  function frozen() { assert(config.writesPaused === true, 'Explicit writesPaused=true is required; keep source writers stopped until cutover'); }
  function hashes() {
    return io.files(path + '/dump').sort().map(file => ({file: file.slice(path.length + 1), sha256: io.sha256(file)}));
  }
  function immutable() {
    assert(io.exists(report('dump.complete')), 'No completed dump exists');
    const manifest = read('dump.complete');
    assert(equal(manifest.identity, identity), 'Dump belongs to a different migration configuration');
    assert(equal(manifest.files, hashes()), 'Dump checksums differ from the completed manifest');
    return manifest;
  }
  function queries(side) {
    return config.verification.queries.map(q => {
      const result = io.query(side, q);
      assert(equal(result, q.expected), side + ' query result mismatch: ' + q.name);
      return {database: q.database, name: q.name, rows: result.length};
    });
  }
  const phases = {
    preflight: function () {
      assert(!io.exists(path), 'Run ID already exists; choose a new run ID');
      const versions = check();
      const inventory = io.inventory('source', config.databases);
      validateInventory(inventory);
      targetEmpty(io.inventory('target', config.databases));
      io.mkdir(path + '/reports');
      put('preflight', {identity: identity, versions: versions, inventory: inventory,
        queryResults: queries('source'), warnings: [
          'Anonymous traversals may require WITH declarations in a cluster.',
          'Cross-collection transaction semantics differ from a single server.',
          'Users, saved queries, statistics and operational state are not migrated.',
          'One ordinary shard per collection does not provide Enterprise OneShard or query scale-out.'
        ], completedAt: io.now()});
    },
    dump: function () {
      frozen(); check(); prior();
      assert(!io.exists(report('dump.started')), 'Dump already attempted; use a new run ID');
      const inventory = io.inventory('source', config.databases);
      validateInventory(inventory);
      const queryResults = queries('source');
      put('dump.started', {at: io.now()});
      io.mkdir(path + '/dump');
      inventory.databases.forEach(database => io.dump(database, path + '/dump/' + database.name));
      compare(inventory, io.inventory('source', config.databases), false);
      put('dump.complete', {identity: identity, inventory: inventory, queryResults: queryResults,
        files: hashes(), completedAt: io.now()});
    },
    restore: function () {
      frozen(); check(); prior();
      const manifest = immutable();
      assert(!io.exists(report('restore.started')), 'Restore was already attempted; inspect/reset the destination and remove restore.started manually before retry');
      targetEmpty(io.inventory('target', config.databases));
      put('restore.started', {at: io.now(), identity: identity});
      io.restoreSystemAnalyzers(manifest.inventory.systemAnalyzers);
      manifest.inventory.databases.forEach(database => io.restore(database, path + '/dump/' + database.name));
      io.waitHealthy(config.databases);
      put('restore.complete', {identity: identity, completedAt: io.now()});
    },
    verify: function () {
      frozen(); check(); prior();
      const manifest = immutable();
      assert(io.exists(report('restore.complete')), 'Restore has not completed');
      assert(config.verification.queries.length > 0, 'At least one representative read-only expected-result query fixture is required for verification');
      io.waitHealthy(config.databases);
      const target = io.inventory('target', config.databases);
      compare(manifest.inventory, target, true);
      io.verifySystemAnalyzers(manifest.inventory.systemAnalyzers);
      const results = queries('target');
      put('verify.complete', {identity: identity, inventory: target, queryResults: results,
        completedAt: io.now(), cutover: 'Validation passed. Switch applications explicitly; keep source frozen until the cutover decision.'});
    }
  };
  return {run: function () {
    assert(phases[config.phase], 'Unknown migration phase');
    try { phases[config.phase](); }
    catch (error) {
      if (io.exists(path + '/reports')) {
        io.writeJson(path + '/reports/' + config.phase + '.failure.' + String(Date.now()) + '.json',
          {phase: config.phase, failedAt: io.now(), message: String(error.message || error)});
      }
      throw error;
    }
  }};
}

module.exports = {createEngine, canonical, equal, documents, indexes, selected,
  validateInventory, targetEmpty, compare, validateQueries, METADATA};
