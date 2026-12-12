# Migrate a frozen standalone database to the cluster

This is a maintenance-window, same-patch ArangoDB 3.11 Community migration. It preserves database/collection names and document `_key` values, hence collection/key document IDs and edge `_from`/`_to` references. It changes the deployment topology; it does not upgrade the binary, turn General Graphs into SmartGraphs, copy source users, or promise cluster-wide standalone transaction semantics. Review application transactions and anonymous traversals' required `WITH` declarations before cutover.

The separate `charts/arangodb-migration` chart runs explicit `preflight`, `dump`, `restore`, and `verify` Jobs. There are no migration Helm hooks. A failed Job has no automatic retry. Use a distinct Helm release per phase to keep the result reviewable. This operator-free workflow needs namespace Jobs, ConfigMaps, Secrets, ServiceAccounts, an existing writable dump PVC, private source/target connectivity, and matching image tools.

## Prepare a rehearsal and the maintenance window

First rehearse on disposable source/target databases with representative schema, graph data, indexes and queries. The exact source patch and corresponding image digest are required inputs; do not substitute the chart's suggested tag without checking the source. Both live servers, the image tag and the dump/restore tools must match that patch. Match the cluster chart's `database.icuLanguage` to the source's configured ICU locale before first boot; preflight does not automatically compare server collation settings.

Prepare a separate existing dump PVC with enough space for the selected databases, dump metadata, reports and headroom. Default DB-Server data PVCs are not dump storage. Verify arbitrary-UID writability. Keep it through cutover and your agreed retention period; the chart does not delete it or implement a scheduled backup policy.

Create separate source and target credential Secrets, each with `username` and `password`. Source credentials must be able to inspect and dump every allowlisted database; target credentials must create and restore those databases. The target Secret is the cluster's fresh admin credential. Source `_users` is never imported. Bootstrap fresh application/read-only benchmark accounts after restoration.

The initial target must be an empty cluster with no application databases, while `clientAccess.enabled` remains false. Account for all writers: applications, ETL, Foxx/background services, scheduled tasks, TTL cleanup and administrators. `writesPaused: true` is an operator assertion, not a mechanism that stops them. Establish and verify the freeze before dump; keep it in force through restore and validation. A dump across multiple collections is not a substitute for a global write freeze.

## Configure the phase Jobs

Create a private `migration-values.yaml` with real values:

```yaml
image:
  repository: REPLACE_WITH_APPROVED_REGISTRY_REPOSITORY
  tag: REPLACE_WITH_EXACT_SOURCE_3.11_PATCH
  digest: sha256:REPLACE_WITH_VERIFIED_IMAGE_DIGEST
expectedVersion: REPLACE_WITH_EXACT_SOURCE_3.11_PATCH
runId: cutover1
databases:
  - application
dump:
  existingClaim: arango-migration-dump
source:
  endpoint: tcp://REACHABLE_SOURCE:8529
  auth:
    existingSecret: arango-source-admin
target:
  endpoint: tcp://arango-arangodb-coordinators.NAMESPACE.svc:8529
  auth:
    existingSecret: arango-target-admin
writesPaused: false
threads: 2
verification:
  minimumDBServers: 3
  syncTimeoutSeconds: 600
  queries: []
```

`runId` is a DNS label of at most 12 characters and identifies the immutable dump/report directory, not merely a display label. `databases` is an explicit allowlist. Only plaintext internal `tcp://` endpoints are supported by this v1 tool; do not substitute TLS URLs or expose these endpoints outside the approved network. Keep credentials in mounted Secrets, never in endpoints or CLI passwords.

Populate `verification.queries` before the window with deterministic read-only regression cases:

```yaml
verification:
  minimumDBServers: 3
  syncTimeoutSeconds: 600
  queries:
    - database: application
      name: known-vertex
      query: RETURN DOCUMENT(@id)._key
      bindVars:
        id: REPLACE_COLLECTION/REPLACE_KNOWN_KEY
      expected:
        - REPLACE_KNOWN_KEY
```

Use real deep traversal cases too, with stable ordering and explicit limits/aggregates when comparing arrays. Example names and expected values above are placeholders. The verification cases must test the application's actual graph behavior and results, including more than six hops, rather than only connectivity. Query fixtures are part of the immutable run identity: finalize them before preflight and keep them unchanged across all phases.

Render each phase with `--set phase=<phase>`, lint and schema-validate it, perform a namespace server dry run, review the diff, and confirm the Job's image, allowlist, endpoints and PVC. If the cluster NetworkPolicy is enabled, its default maintenance selector matches the migration Pods' `arangodb-maintenance: "true"` label while client access remains disabled. Review custom selectors and source-side network policies for compatibility.

## Execute and inspect each phase

Run preflight while the source is still available:

```sh
helm upgrade --install arango-migrate-preflight charts/arangodb-migration --namespace NAMESPACE -f migration-values.yaml --set phase=preflight --wait --wait-for-jobs --timeout 30m
kubectl get jobs,pods -n NAMESPACE -l app.kubernetes.io/instance=arango-migrate-preflight
```

Inspect Job logs and the report under `/dump/cutover1/reports`. Resolve version mismatches, unsupported schema, missing graph collections, application-query incompatibility, credentials, connectivity, quota and storage issues before proceeding. Preflight is observational and does not establish a write freeze or reserve target emptiness indefinitely.

At the approved window, freeze all source writes and persist `writesPaused: true` in `migration-values.yaml`. Then run:

```sh
helm upgrade --install arango-migrate-dump charts/arangodb-migration --namespace NAMESPACE -f migration-values.yaml --set phase=dump --wait --wait-for-jobs --timeout 4h
helm upgrade --install arango-migrate-restore charts/arangodb-migration --namespace NAMESPACE -f migration-values.yaml --set phase=restore --wait --wait-for-jobs --timeout 4h
helm upgrade --install arango-migrate-verify charts/arangodb-migration --namespace NAMESPACE -f migration-values.yaml --set phase=verify --wait --wait-for-jobs --timeout 4h
```

Do **not** paste all three commands as an unattended sequence. After each completed Job, review logs and its phase report before starting the next. Reports are written under `/dump/<runId>/reports`; database dumps are stored under `/dump/<runId>/dump/<database>`. Respect an RWO dump PVC's scheduling/attachment constraints and run phases sequentially.

Dump includes graph definitions and supported dependency metadata as well as vertex/edge collections. Source `_users` and source administrative identities are excluded. Restore explicitly creates one shard per collection with `_key` sharding, RF2 and WC1, preserving compatible indexes and key-generation semantics. Single-shard unique constraints retain standalone compatibility; this does not enable Enterprise OneShard or automatically co-locate every collection. Do not add 3.12-only restore flags such as `--write-concern` to this 3.11 workflow.

Verification must succeed before client cutover: compare selected database/collection inventory, document counts, normalized index/graph definitions, edge references and the configured query results, and wait for all expected DB-Servers and shard replicas to synchronize. Review reports for any deliberately unsupported metadata rather than silently skipping it. A count comparison alone is not proof that every document's contents are identical; use the representative result checks and additional application-specific validation your data requires.

## Handle interruption and cut over

The dump is immutable within its run ID. The restore sentinel records partial or completed work and prevents blindly replaying a restore. If restore fails, keep clients disconnected and inspect the logs, reports and target first. Reconcile the partially created target databases through a separate explicit administrative cleanup, then remove the sentinel only after verifying that cleanup. Do not automate destructive target cleanup or simply delete a failed Job and rerun it. Use a new run ID for a new source snapshot.

When verification passes, provision fresh application users with the cluster bootstrap Job and verify their grants. Enable the client ClusterIP Service and point the application at the target with the new credentials. Run a small application smoke test before releasing normal traffic. The source remains frozen until the cutover decision is complete.

Before the target accepts writes, returning the application to the unchanged source is the rollback path. After target writes begin, the source is stale: switching back requires reconciliation or restoration and can lose target writes. Record that boundary and the approved recovery decision. Retain reports and the dump PVC through the agreed retention window. Helm rollback does not roll back imported data.

References: [Standalone versus cluster compatibility](https://docs.arango.ai/arangodb/3.11/deploy/single-instance-vs-cluster/), [Graph backup requirements](https://docs.arango.ai/arangodb/3.11/graphs/#back-up-and-restore-graph), [Dump examples](https://docs.arango.ai/arangodb/3.11/components/tools/arangodump/examples/).
