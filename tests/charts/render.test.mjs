import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseAllDocuments, stringify } from 'yaml';

const root = process.cwd();
const helm = process.platform === 'win32' ? 'helm.exe' : 'helm';
const fixtureRoot = path.join(root, '.artifacts', 'chart-fixtures');
mkdirSync(fixtureRoot, { recursive: true });
// Deliberately fake; rendering never pulls an image or connects to a cluster.
const image = { repository: 'arangodb', tag: '3.11.14', digest: `sha256:${'0'.repeat(64)}` };
const clusterValues = {
  image,
  persistence: { storageClass: 'test-storage' },
  auth: { jwt: { existingSecret: 'test-jwt' }, admin: { existingSecret: 'test-admin' } },
};
const migrationValues = {
  image, phase: 'preflight', runId: 'test-run', expectedVersion: '3.11.14',
  databases: ['application'], dump: { existingClaim: 'test-dump' },
  source: { endpoint: 'http://source:8529', auth: { existingSecret: 'test-source' } },
  target: { endpoint: 'http://target:8529', auth: { existingSecret: 'test-target' } },
};

function render(chart, values, suffix = 'default') {
  const filename = path.join(fixtureRoot, `${chart}-${suffix}.yaml`);
  writeFileSync(filename, stringify(values));
  const result = execFileSync(helm, ['template', 'test', path.join(root, 'charts', chart),
    '--namespace', 'arango-test', '-f', filename], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return parseAllDocuments(result).map(doc => {
    assert.deepEqual(doc.errors, []);
    return doc.toJSON();
  }).filter(Boolean);
}

function pods(documents) {
  return documents.flatMap(doc => {
    if (doc.kind === 'Pod') return [{ name: doc.metadata.name, spec: doc.spec }];
    if (['StatefulSet', 'Deployment', 'Job'].includes(doc.kind)) {
      return [{ name: doc.metadata.name, spec: doc.spec.template.spec }];
    }
    return [];
  });
}

test('both charts lint with explicit deployment inputs', () => {
  for (const [chart, values] of [['arangodb', clusterValues], ['arangodb-migration', migrationValues]]) {
    const filename = path.join(fixtureRoot, `${chart}-lint.yaml`);
    writeFileSync(filename, stringify(values));
    execFileSync(helm, ['lint', path.join(root, 'charts', chart), '--strict', '-f', filename],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }
});

test('cluster resources are namespace scoped and retain fixed durable roles', () => {
  const docs = render('arangodb', clusterValues);
  const allowed = new Set(['ConfigMap', 'ServiceAccount', 'Service', 'StatefulSet', 'Deployment', 'Job', 'Pod', 'PodDisruptionBudget', 'NetworkPolicy']);
  for (const doc of docs) assert.ok(allowed.has(doc.kind), `unexpected resource ${doc.kind}`);
  const sets = docs.filter(doc => doc.kind === 'StatefulSet');
  assert.equal(sets.length, 2);
  for (const set of sets) {
    assert.equal(set.spec.replicas, 3);
    assert.equal(set.spec.updateStrategy.type, 'OnDelete');
    assert.ok(set.spec.volumeClaimTemplates.length > 0);
    const service = docs.find(doc => doc.kind === 'Service' && doc.metadata.name === set.spec.serviceName);
    assert.equal(service.spec.clusterIP, 'None');
    assert.equal(service.spec.publishNotReadyAddresses, true);
    for (const claim of set.spec.volumeClaimTemplates) assert.equal(claim.spec.storageClassName, 'test-storage');
  }
  const agents = sets.find(set => /agent/.test(set.metadata.name));
  assert.equal(agents.spec.podManagementPolicy, 'Parallel');
  assert.equal(docs.find(doc => doc.kind === 'Deployment').spec.replicas, 2);
  assert.match(docs.find(doc => doc.kind === 'ConfigMap').data['arangod.conf'], /icu-language = en_US/);
  assert.equal(docs.filter(doc => doc.kind === 'NetworkPolicy').length, 0);
  assert.ok(docs.filter(doc => doc.kind === 'Service').every(doc => doc.spec.clusterIP === 'None'), 'client access starts disabled');
});

test('all workloads render for restricted arbitrary-UID execution', () => {
  for (const docs of [render('arangodb', clusterValues), render('arangodb-migration', migrationValues)]) {
    for (const { name, spec } of pods(docs)) {
      assert.equal(spec.automountServiceAccountToken, false, name);
      assert.equal(spec.securityContext.runAsNonRoot, true, name);
      assert.equal(spec.securityContext.seccompProfile.type, 'RuntimeDefault', name);
      for (const key of ['runAsUser', 'runAsGroup', 'fsGroup']) assert.equal(spec.securityContext[key], undefined, `${name}: fixed ${key}`);
      assert.ok(!spec.hostNetwork && !spec.hostPID && !spec.hostIPC, name);
      assert.ok((spec.volumes ?? []).every(volume => !volume.hostPath), name);
      for (const container of [...(spec.initContainers ?? []), ...spec.containers]) {
        assert.equal(container.securityContext.allowPrivilegeEscalation, false, name);
        assert.equal(container.securityContext.readOnlyRootFilesystem, true, name);
        assert.ok(container.securityContext.capabilities.drop.includes('ALL'), name);
        assert.notEqual(container.securityContext.privileged, true, name);
        assert.equal(container.securityContext.runAsUser, undefined, name);
        assert.match(container.image, /@sha256:[a-f0-9]{64}$/);
        assert.ok(container.resources.requests.cpu && container.resources.limits.memory, name);
      }
    }
  }
});

test('Coordinator scale-out and gated client service preserve storage topology', () => {
  const docs = render('arangodb', { ...clusterValues, coordinators: { replicas: 4 }, clientAccess: { enabled: true }, database: { icuLanguage: 'de_DE' } }, 'scale');
  assert.equal(docs.find(doc => doc.kind === 'Deployment').spec.replicas, 4);
  assert.match(docs.find(doc => doc.kind === 'ConfigMap').data['arangod.conf'], /icu-language = de_DE/);
  assert.deepEqual(docs.filter(doc => doc.kind === 'StatefulSet').map(doc => doc.spec.replicas), [3, 3]);
  assert.equal(docs.filter(doc => doc.kind === 'Service' && doc.spec.clusterIP !== 'None').length, 1);
  const coordinator = docs.find(doc => doc.kind === 'Deployment').spec.template.spec.containers[0];
  assert.ok(coordinator.lifecycle.preStop.exec.command.length > 0);
  assert.ok(coordinator.readinessProbe);
  assert.ok(coordinator.startupProbe);
  assert.ok(coordinator.livenessProbe.tcpSocket, 'liveness must not depend on cluster health');
});

test('migration phases are explicit finite Jobs without install or upgrade hooks', () => {
  for (const phase of ['preflight', 'dump', 'restore', 'verify']) {
    const docs = render('arangodb-migration', { ...migrationValues, phase, writesPaused: phase !== 'preflight' }, phase);
    assert.equal(docs.filter(doc => doc.kind === 'Job').length, 1);
    const job = docs.find(doc => doc.kind === 'Job');
    assert.equal(job.metadata.annotations?.['helm.sh/hook'], undefined);
    assert.equal(job.spec.backoffLimit, 0);
    assert.ok(job.spec.activeDeadlineSeconds > 0);
    assert.equal(job.spec.template.spec.restartPolicy, 'Never');
    assert.ok(job.spec.template.spec.volumes.some(volume => volume.persistentVolumeClaim?.claimName === 'test-dump'));
    assert.equal(docs.some(doc => doc.kind === 'PersistentVolumeClaim'), false, 'dump PVC supplied and retained externally');
  }
});

test('invalid version, unpinned image, unsafe role count, and unfrozen restore fail rendering', () => {
  const cases = [
    ['arangodb', { ...clusterValues, image: { ...image, tag: '3.12.9' } }],
    ['arangodb', { ...clusterValues, image: { ...image, digest: '' } }],
    ['arangodb', { ...clusterValues, agents: { replicas: 1 } }],
    ['arangodb', { ...clusterValues, dbServers: { replicas: 2 } }],
    ['arangodb', { ...clusterValues, database: { icuLanguage: 'en_US\n[server]\nauthentication=false' } }],
    ['arangodb-migration', { ...migrationValues, phase: 'restore', writesPaused: false }],
    ['arangodb-migration', { ...migrationValues, runId: '../escape' }],
    ['arangodb-migration', { ...migrationValues, databases: [] }],
  ];
  for (const [index, [chart, values]] of cases.entries()) {
    const filename = path.join(fixtureRoot, `invalid-${index}.yaml`);
    writeFileSync(filename, stringify(values));
    const result = spawnSync(helm, ['template', 'test', path.join(root, 'charts', chart), '-f', filename], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${chart} accepted unsafe fixture ${index}`);
  }
});

test('existing binary digest guard allows mirrors and blocks binary replacement', () => {
  const fixture = path.join(fixtureRoot, 'digest-guard');
  mkdirSync(path.join(fixture, 'templates'), { recursive: true });
  writeFileSync(path.join(fixture, 'Chart.yaml'), 'apiVersion: v2\nname: guard-test\nversion: 0.1.0\n');
  writeFileSync(path.join(fixture, 'templates', '_helpers.tpl'), readFileSync(path.join(root, 'charts/arangodb/templates/_helpers.tpl')));
  writeFileSync(path.join(fixture, 'templates', 'guard.yaml'), '{{ include "arangodb.assertSameImageDigest" (dict "currentImage" .Values.currentImage "desiredImage" .Values.desiredImage "workload" "test-coordinators") }}');
  const original = `original/arangodb:3.11.14@${image.digest}`;
  const cases = [
    { currentImage: original, desiredImage: `mirror/arangodb:3.11.14@${image.digest}`, accepted: true },
    { currentImage: original, desiredImage: `mirror/arangodb:3.11.14@sha256:${'1'.repeat(64)}`, accepted: false },
    { currentImage: 'arangodb:3.11.14', desiredImage: original, accepted: false },
  ];
  for (const [index, entry] of cases.entries()) {
    const filename = path.join(fixture, `case-${index}.yaml`);
    writeFileSync(filename, stringify(entry));
    const result = spawnSync(helm, ['template', 'test', fixture, '-f', filename], { encoding: 'utf8' });
    assert.equal(result.status === 0, entry.accepted, result.stderr);
  }
});
