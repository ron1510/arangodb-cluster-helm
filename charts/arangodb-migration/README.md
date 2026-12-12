# ArangoDB 3.11 logical migration Jobs

This separate Helm chart runs one explicitly selected phase: `preflight`, `dump`,
`restore`, or `verify`. It has no Helm hooks and the cluster chart never invokes it.
Installing this chart **starts the selected Job**. Choose a different Helm release
for each phase so completed phase Jobs and their configuration remain reviewable.

The supported route is a Community 3.11.x single server to a fresh Community cluster
on the **same exact patch**, with a maintenance window. It preserves database and
collection names, document keys, edge endpoints, indexes, ordinary named graphs,
Analyzers, Views and AQL UDF metadata. Each application collection gets one ordinary
shard with `_key`, replication factor 2, and write concern 1. This preserves unique
secondary constraints and key-generator compatibility; it is not Enterprise
OneShard or an assurance of traversal throughput scaling.

## Inputs and execution

Use the same reviewed values file for all four phases, changing only `phase` and
`writesPaused`. Supply:

- `image.repository`, exact `image.tag`, and verified `image.digest`;
  `expectedVersion` must match the image and both live endpoints.
- A unique `runId` of at most 12 lowercase DNS-label characters, an explicit
  `databases` allowlist, and an already provisioned `dump.existingClaim`.
- Private `source.endpoint` and `target.endpoint` with explicit ports, and existing
  credential Secrets using `username` and `password` keys. Both accounts need
  database administration access to the selected databases and `_system` for
  shared Analyzer inspection/creation. Target credentials may reference the
  cluster chart's admin Secret; the internal Coordinator headless Service is
  `<cluster-release>-arangodb-coordinators:8529` even while client access is off.
- `verification.queries`: read-only AQL fixtures with `database`, `name`, `query`,
  optional `bindVars`, and an `expected` result array. Include `SORT` when result
  order matters. Define fixtures **before preflight**; they become part of the
  immutable run configuration. Verification refuses to complete without a fixture.

`examples/values.yaml` illustrates these fields. Replace its source hostname,
Secret names, claim, dataset/query fixture, and image digest as needed.

```powershell
helm template migrate-preflight ./charts/arangodb-migration -f migration-values.yaml --set phase=preflight
helm install migrate-preflight ./charts/arangodb-migration -f migration-values.yaml --set phase=preflight
# Stop and drain every application/background writer. Keep the source frozen through cutover.
helm install migrate-dump ./charts/arangodb-migration -f migration-values.yaml --set phase=dump --set writesPaused=true
helm install migrate-restore ./charts/arangodb-migration -f migration-values.yaml --set phase=restore --set writesPaused=true
helm install migrate-verify ./charts/arangodb-migration -f migration-values.yaml --set phase=verify --set writesPaused=true
```

Wait for each Job to complete and inspect its logs and retained report before
starting the next phase. The Helm installation command itself does not imply Job
success. `writesPaused` records the operator's assertion; the tool does not stop
source applications or enforce their write freeze. A single-server dump has a
consistent snapshot, but later source writes would be lost at cutover.

Review rendered manifests, run `helm lint`, schema/policy checks and server-side
dry run against the target OpenShift namespace before installing Jobs. No runtime
root, fixed UID, Kubernetes API token, CRD, operator or cluster RBAC is used. The
dump PVC must be writable by the namespace-assigned UID/group. Pod labels include
`arangodb-maintenance: "true"` and `arangodb-client: "true"` for the cluster's
optional NetworkPolicy. Permit source egress and DNS in namespace policy too.

## Safety and retained artifacts

The dump PVC is supplied by the operator and is never created or deleted by this
chart. Artifacts live at `/dump/<runId>/` (`dump.mountPath` is configurable):

- `reports/preflight.json`: exact versions, inventory, compatibility notes, and
  query fixture results. Source dangling edges, unsupported nonempty system
  metadata (including Foxx/queues), custom source shard keys, Enterprise graph
  metadata, or an occupied target block the run.
- `dump/<database>/`: native uncompressed 3.11 logical dump files. Only application
  collections and `_graphs`, `_analyzers`, `_aqlfunctions` are selected. `_users`
  are never dumped or restored; target bootstrap/application accounts remain.
- `reports/dump.complete.json`: final frozen-source inventory and SHA-256 hashes
  for every native dump file. Restore and verification recheck all hashes.
- `reports/restore.started.json` and `restore.complete.json`: explicit operation
  markers. Native restore is not one atomic transaction across the database.
- `reports/verify.complete.json`: count/index/property/graph/Analyzer/UDF/View and
  edge-integrity comparisons, expected query results, and healthy shard sync.
  Failures create timestamped machine-readable failure reports once a run exists.

Destination databases may already exist only if they contain no application
collections, Views, or application metadata; even empty application collections
are refused. `_system` is handled selectively if allowlisted. Its user accounts
and operational collections are not replaced. Referenced `_system` Analyzers are
copied through their API before dependent collection/index/View restore; conflicts
fail instead of replacing definitions. Native dump files remain unchanged:
the restore adapter writes temporary structure descriptions and symlinks data
files, setting application collection `writeConcern` without using the unsupported
3.12 `--write-concern` flag.

If a dump fails, use a **new run ID** and repeat preflight/dump. If restore fails,
the sentinel blocks automatic retries. Inspect reports, reset only the dedicated
destination database/cluster, verify it is empty, and remove the retained
`restore.started.json` marker explicitly before a reviewed retry from the unchanged
dump. Never point the tool at an established destination to merge or resume data.
Backoff is zero and Job Pods never restart automatically.

After verification, switch applications explicitly. Keep source writers stopped
until the cutover decision. Returning to the source after target writes have
started requires reconciliation. Retain the dump and source for the agreed
rollback period; uninstalling phase releases leaves the supplied PVC intact.

## Boundaries and validation

V1 accepts private `tcp://` and `http://` endpoints only; TLS/CA handling, account
migration, Foxx/queue migration, CDC, automated cutover, repartitioning, and version
upgrades are not implemented. Source operational statistics and saved frontend
state are inventoried but excluded. Anonymous traversals may require `WITH` in the
cluster; transactions have different cross-collection guarantees. Test the actual
application rather than rewriting AQL or graph topology automatically.

Run `node --test tests/migration/engine.test.cjs` from the repository root. The tests
load the same engine through Node's VM and exercise phase ordering, freeze/version
gates, dump tampering, occupied destinations, failure sentinels, metadata and
graph integrity failures. `tests/migration/fixtures/source.js` seeds a disposable
single-server graph with a unique index, shared Analyzer, View and UDF for native
3.11 dump/restore rehearsal. Never run that fixture against application data.

Primary references: [3.11 dump](https://docs.arango.ai/arangodb/3.11/components/tools/arangodump/examples/),
[single server versus cluster](https://docs.arango.ai/arangodb/3.11/deploy/single-instance-vs-cluster/),
[Analyzer scope](https://docs.arango.ai/arangodb/3.11/indexes-and-search/analyzers/).
