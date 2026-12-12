// Opt-in Docker integration test. Never reads kubeconfig or contacts a real DB.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseAllDocuments } from 'yaml';

const root = process.cwd();
const docker = process.platform === 'win32' ? 'docker.exe' : 'docker';
const helm = process.platform === 'win32' ? 'helm.exe' : 'helm';
const image = process.env.ARANGO_TEST_IMAGE || 'arangodb:3.11.14@sha256:e83f37055170f647ebca1a09dd65ec850a578d8d4c9b90904de3359b909c1f16';
const prefix = `arango-test-${randomBytes(4).toString('hex')}`;
const work = path.join(root, '.artifacts', prefix);
const secretRoot = path.join(work, 'secrets');
const containers = [];
const log = message => console.log(`[runtime] ${message}`);
const command = (args, options = {}) => execFileSync(docker, args, {
  encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'], ...options,
}).trim();
const mount = (source, target, readonly = false) => `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function materialize(chart, values, destination) {
  mkdirSync(destination, { recursive: true });
  const valuesFile = path.join(destination, 'values.json');
  writeFileSync(valuesFile, JSON.stringify(values));
  const rendered = execFileSync(helm, ['template', 'runtime', path.join(root, 'charts', chart),
    '--namespace', 'runtime', '-f', valuesFile], { encoding: 'utf8' });
  for (const doc of parseAllDocuments(rendered).map(doc => doc.toJSON()).filter(Boolean)) {
    if (doc.kind === 'ConfigMap') {
      for (const [filename, content] of Object.entries(doc.data)) writeFileSync(path.join(destination, filename), content);
    }
  }
}

function start(role, index = 0) {
  const name = `${prefix}-${role}${index}`;
  const data = path.join(work, `${role}${index}`);
  mkdirSync(data, { recursive: true });
  const common = ['run', '-d', '--name', name, '--network', prefix, '--label', `arango-local-test=${prefix}`,
    '--user', '1001230000:0', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--memory', role === 'agent' ? '512m' : '1g', '--cpus', '1',
    '-e', `ARANGODB_OVERRIDE_DETECTED_TOTAL_MEMORY=${role === 'agent' ? 536870912 : 1073741824}`,
    '-e', 'ARANGODB_OVERRIDE_DETECTED_NUMBER_OF_CORES=1',
    '--mount', mount(data, '/var/lib/arangodb3'),
    '--mount', mount(secretRoot, '/run/secrets', true),
    '--mount', mount(path.join(work, 'cluster-scripts'), '/opt/arangodb', true),
    '--mount', mount(work, '/checks', true),
    '--tmpfs', '/tmp:rw,uid=1001230000,gid=0,mode=1777,size=134217728',
    '--tmpfs', '/var/lib/arangodb3-apps:rw,uid=1001230000,gid=0,mode=0770,size=67108864',
    '--entrypoint', '/usr/sbin/arangod', image,
    '--configuration', '/opt/arangodb/arangod.conf'];
  if (role === 'agent') common.push('--agency.activate', 'true', '--agency.size', '3', '--agency.supervision', 'true',
    '--agency.my-address', `tcp://${name}:8529`, '--agency.endpoint', `tcp://${prefix}-agent0:8529`,
    '--agency.endpoint', `tcp://${prefix}-agent1:8529`, '--agency.endpoint', `tcp://${prefix}-agent2:8529`);
  else if (role !== 'source') {
    common.push('--cluster.my-role', role === 'db' ? 'PRIMARY' : 'COORDINATOR', '--cluster.my-address', `tcp://${name}:8529`,
      '--cluster.default-replication-factor', '2', '--cluster.system-replication-factor', '2', '--cluster.write-concern', '1');
    for (let agent = 0; agent < 3; agent++) common.push('--cluster.agency-endpoint', `tcp://${prefix}-agent${agent}:8529`);
  }
  command(common);
  containers.push(name);
  return name;
}

function shell(container, script, jwt = true) {
  return command(['exec', container, '/usr/bin/arangosh', '--configuration', 'none', '--log.output', '+',
    '--javascript.startup-directory', '/usr/share/arangodb3/js', '--server.endpoint', 'tcp://127.0.0.1:8529',
    ...(jwt ? ['--server.jwt-secret-keyfile', '/run/secrets/arangodb-jwt/jwtSecret'] : []),
    '--server.connection-timeout', '3', '--server.request-timeout', '30', '--javascript.execute', script]);
}

function writeScript(filename, content) {
  writeFileSync(path.join(work, filename), content);
  return `/checks/${filename}`;
}

function migrationPhase(phase, coordinator, source) {
  const dump = path.join(work, 'dump');
  mkdirSync(dump, { recursive: true });
  const scripts = path.join(work, `migration-${phase}`);
  materialize('arangodb-migration', {
    image: { repository: 'arangodb', tag: '3.11.14', digest: image.split('@')[1] },
    phase, runId: 'runtime', expectedVersion: '3.11.14', databases: ['graph_test', 'migration_fixture'],
    dump: { existingClaim: 'test-dump' }, writesPaused: true,
    source: { endpoint: `tcp://${source}:8529`, auth: { existingSecret: 'test' } },
    target: { endpoint: `tcp://${coordinator}:8529`, auth: { existingSecret: 'test' } },
    verification: { syncTimeoutSeconds: 90, minimumDBServers: 3, queries: [
      { database: 'graph_test', name: 'nine-hop-traversal',
        query: 'FOR v IN 1..9 OUTBOUND @start GRAPH "chain_graph" SORT v._key RETURN v._key',
        bindVars: { start: 'vertices/0' }, expected: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] },
      { database: 'migration_fixture', name: 'named-graph',
        query: 'FOR v IN 1..1 OUTBOUND "vertices/a" GRAPH "fixture_graph" RETURN v._key', expected: ['b'] },
      { database: 'migration_fixture', name: 'udf', query: 'RETURN TEST::DOUBLE(21)', expected: [42] },
    ] },
  }, scripts);
  return command(['run', '--rm', '--name', `${prefix}-migration-${phase}`, '--network', prefix,
    '--user', '1001230000:0', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--memory', '1g', '--cpus', '1', '--mount', mount(scripts, '/scripts', true), '--mount', mount(dump, '/dump'),
    '--mount', mount(path.join(secretRoot, 'source-admin'), '/auth/source', true),
    '--mount', mount(path.join(secretRoot, 'arangodb-admin'), '/auth/target', true),
    '--tmpfs', '/tmp:rw,uid=1001230000,gid=0,mode=1777,size=536870912',
    '--entrypoint', '/bin/sh', image, '/scripts/run.sh'], { timeout: 300000 });
}

function basicHealth(coordinator, expected = 2) {
  command(['exec', '-e', `ARANGO_ENDPOINT=tcp://${coordinator}:8529`, '-e', `ARANGO_EXPECTED_COORDINATORS=${expected}`,
    '-e', 'ARANGO_TEST_TIMEOUT=30', coordinator, '/bin/sh', '/opt/arangodb/run-health.sh']);
}

function readiness(container, role) {
  command(['exec', '-e', `ARANGO_ROLE=${role}`, container, '/usr/bin/arangosh', '--configuration', 'none',
    '--log.output', '+', '--javascript.startup-directory', '/usr/share/arangodb3/js',
    '--server.endpoint', 'tcp://127.0.0.1:8529', '--server.jwt-secret-keyfile', '/run/secrets/arangodb-jwt/jwtSecret',
    '--javascript.execute', '/opt/arangodb/readiness.js']);
}

async function scaleAndDrain(coordinator) {
  const third = start('coord', 2);
  const fourth = start('coord', 3);
  await eventually('four healthy Coordinators', () => basicHealth(coordinator, 4));
  const create = writeScript('create-cursor.js', `var r=arango.POST('/_api/cursor',{query:'FOR i IN 1..32 RETURN i',batchSize:1,ttl:120}); if(!r.hasMore||r.error)throw new Error('cursor creation failed'); print(JSON.stringify(r));`);
  const cursor = JSON.parse(shell(fourth, create).split('\n').at(-1));
  command(['exec', '-d', '-e', 'ARANGO_ENDPOINT_PROPAGATION_SECONDS=1', '-e', 'ARANGO_DRAIN_TIMEOUT=60', fourth,
    '/bin/sh', '-c', 'sh /opt/arangodb/prestop.sh > /tmp/prestop.log 2>&1; echo $? > /tmp/prestop.exit']);
  await wait(2000);
  let rejected = false;
  try { readiness(fourth, 'COORDINATOR'); } catch { rejected = true; }
  if (!rejected) throw new Error('Draining Coordinator remained ready');
  const consume = writeScript('consume-cursor.js', `var id=${JSON.stringify(cursor.id)}, rows=${JSON.stringify(cursor.result)}, c;
do{c=arango.PUT('/_api/cursor/'+encodeURIComponent(id),'{}');if(c.error)throw new Error('cursor forwarding failed');rows=rows.concat(c.result);}while(c.hasMore);
if(rows.length!==32||rows[31]!==32)throw new Error('cursor result mismatch'); print('forwarded cursor complete');`);
  shell(coordinator, consume);
  await eventually('soft shutdown after forwarded cursor completion', () => {
    const running = command(['inspect', '--format', '{{.State.Running}}', fourth]);
    if (running === 'false') return;
    if (command(['exec', fourth, 'cat', '/tmp/prestop.exit']) !== '0') throw new Error('preStop failed');
  }, 70);
  command(['stop', '-t', '30', fourth]);
  try {
    command(['exec', '-e', 'ARANGO_ENDPOINT_PROPAGATION_SECONDS=1', '-e', 'ARANGO_DRAIN_TIMEOUT=60', third,
      '/bin/sh', '/opt/arangodb/prestop.sh']);
  } catch {
    if (command(['inspect', '--format', '{{.State.Running}}', third]) !== 'false') throw new Error('Coordinator drain failed');
  }
  command(['stop', '-t', '30', third]);
  await eventually('two healthy Coordinators after scale-in', () => basicHealth(coordinator, 2));
}

async function eventually(label, check, seconds = 180) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    try { const value = check(); log(`${label}: passed`); return value; } catch (error) { last = error; }
    await wait(1500);
  }
  throw new Error(`${label} timed out: ${last?.stderr || last?.message}`);
}

async function main() {
  mkdirSync(secretRoot, { recursive: true });
  for (const dir of ['arangodb-jwt', 'arangodb-admin', 'arangodb-users', 'source-admin']) mkdirSync(path.join(secretRoot, dir));
  writeFileSync(path.join(secretRoot, 'arangodb-jwt', 'jwtSecret'), randomBytes(32).toString('hex'));
  writeFileSync(path.join(secretRoot, 'arangodb-admin', 'username'), 'root');
  writeFileSync(path.join(secretRoot, 'arangodb-admin', 'password'), 'local-runtime-admin-password');
  writeFileSync(path.join(secretRoot, 'source-admin', 'username'), 'root');
  writeFileSync(path.join(secretRoot, 'source-admin', 'password'), 'local-runtime-source-password');
  writeFileSync(path.join(secretRoot, 'arangodb-users', 'users.json'), JSON.stringify([
    { username: 'application', password: 'local-runtime-application-password', databases: { graph_test: 'rw' } },
  ]));
  materialize('arangodb', {
    image: { repository: 'arangodb', tag: '3.11.14', digest: image.split('@')[1] },
    persistence: { storageClass: 'test' },
    auth: { jwt: { existingSecret: 'test' }, admin: { existingSecret: 'test' }, applicationUsers: { existingSecret: 'test' } },
  }, path.join(work, 'cluster-scripts'));
  command(['network', 'create', '--label', `arango-local-test=${prefix}`, prefix]);
  writeFileSync(path.join(work, 'wait.js'), `var r=arango.GET('/_api/version'); if(r.version!=='3.11.14') throw new Error('version'); print('ready');`);
  for (let i = 0; i < 3; i++) start('agent', i);
  for (let i = 0; i < 3; i++) start('db', i);
  const coordinator = start('coord', 0);
  start('coord', 1);
  const source = start('source');
  await eventually('source startup under arbitrary UID', () => shell(source, '/checks/wait.js'));
  await eventually('cluster bootstrap and future-database user grants', () => shell(coordinator, '/opt/arangodb/bootstrap.js'));
  shell(coordinator, '/opt/arangodb/bootstrap.js');
  log('bootstrap rerun: passed');
  readiness(`${prefix}-agent0`, 'AGENT');
  readiness(`${prefix}-db0`, 'DBSERVER');
  readiness(coordinator, 'COORDINATOR');
  basicHealth(coordinator);
  log('role-specific readiness and Basic authentication: passed');
  writeFileSync(path.join(work, 'seed.js'), `
var fs=require('fs');
function check(r){if(!r||r.error||r.code>=400)throw new Error('Fixture API failed');return r;}
check(arango.PATCH('/_api/user/root',{passwd:fs.read('/run/secrets/source-admin/password'),active:true}));
check(arango.POST('/_api/database',{name:'graph_test'}));
arango.reconnect('tcp://127.0.0.1:8529','graph_test','root',fs.read('/run/secrets/source-admin/password'));
check(arango.POST('/_api/gharial',{name:'chain_graph',edgeDefinitions:[{collection:'edges',from:['vertices'],to:['vertices']}]}));
for(var i=0;i<10;i++) check(arango.POST('/_api/document/vertices',{_key:String(i),name:'vertex-'+i}));
for(var j=0;j<9;j++) check(arango.POST('/_api/document/edges',{_key:String(j),_from:'vertices/'+j,_to:'vertices/'+(j+1)}));
check(arango.POST('/_api/index?collection=vertices',{type:'persistent',fields:['name'],unique:true}));
print('seeded');
`);
  shell(source, '/checks/seed.js');
  log('standalone graph fixture with unique secondary index: seeded');
  writeScript('source-fixture.js', readFileSync(path.join(root, 'tests/migration/fixtures/source.js'), 'utf8'));
  shell(source, '/checks/source-fixture.js');
  for (const phase of ['preflight', 'dump', 'restore', 'verify']) {
    migrationPhase(phase, coordinator, source);
    log(`migration ${phase}: passed`);
  }
  let refusedRetry = false;
  try { migrationPhase('restore', coordinator, source); } catch { refusedRetry = true; }
  if (!refusedRetry) throw new Error('A second restore was allowed against a populated destination');
  log('populated-target restore retry blocked: passed');
  await scaleAndDrain(coordinator);
  const idScript = writeScript('server-id.js', `print(arango.GET('/_admin/server/id').id);`);
  const before = shell(`${prefix}-db0`, idScript);
  command(['restart', '-t', '30', `${prefix}-db0`]);
  await eventually('DB-Server identity preserved after restart', () => {
    if (shell(`${prefix}-db0`, idScript) !== before) throw new Error('Server identity changed');
    basicHealth(coordinator);
  });
  command(['restart', '-t', '30', `${prefix}-agent0`]);
  await eventually('Agent restart and Agency recovery', () => basicHealth(coordinator));
  const active = containers.filter(name => !name.endsWith('-coord2') && !name.endsWith('-coord3') && !name.endsWith('-source0'));
  command(['stop', '-t', '30', ...active]);
  command(['start', ...active]);
  await eventually('full cluster restart with retained data', () => basicHealth(coordinator));
  const traversal = writeScript('target-traversal.js', `var fs=require('fs');arango.reconnect('tcp://127.0.0.1:8529','graph_test','root',fs.read('/run/secrets/arangodb-admin/password'));
var r=arango.POST('/_api/cursor',{query:'FOR v IN 1..9 OUTBOUND "vertices/0" GRAPH "chain_graph" RETURN v._key'});if(r.error||r.result.length!==9)throw new Error('Restored graph unavailable after restart');print('graph persisted');`);
  shell(coordinator, traversal);
  log('restored nine-hop graph after full restart: passed');
  writeFileSync(path.join(work, 'report.json'), JSON.stringify({ image, uid: 1001230000,
    clusterBootstrap: true, bootstrapRerun: true, basicAuthentication: true, migrationPhases: true,
    metadata: ['named-graph', 'unique-index', 'system-analyzer', 'local-analyzer', 'View', 'UDF'],
    coordinatorScale: '2->4->2', forwardedCursorDrain: true, databaseIdentityRestart: true,
    agentRestart: true, fullClusterRestart: true }, null, 2));
  log(`Runtime artifacts: ${work}`);
  if (process.env.ARANGO_TEST_HOLD === '1') {
    writeFileSync(path.join(root, '.artifacts', 'runtime-current.json'), JSON.stringify({ prefix, work, image, containers, coordinator, source }, null, 2));
    log('Holding isolated containers for further migration checks; cleanup with the listed container names.');
    return;
  }
}

try {
  await main();
} catch (error) {
  for (const container of containers) {
    try { writeFileSync(path.join(work, `${container}.log`), command(['logs', container])); } catch { /* best effort */ }
  }
  console.error(error.stderr?.toString() || error.stack);
  process.exitCode = 1;
} finally {
  if (process.env.ARANGO_TEST_HOLD !== '1' || process.exitCode) {
    for (const container of containers.reverse()) {
      try { command(['rm', '-f', container]); } catch { /* best effort */ }
    }
    try { command(['network', 'rm', prefix]); } catch { /* best effort */ }
  }
}
