# ArangoDB on restricted OpenShift

An operator-free ArangoDB **3.11 Community** cluster, a separately invoked single-server migration Job, and a read-query benchmark runner.

The cluster uses three persistent Agents, three persistent DB-Servers, and two independently scalable Coordinators. Applications keep HTTP Basic authentication. No TLS, CRDs, operators, cluster-admin privileges, fixed container UID, or runtime root are required.

## Start here

1. [Install the cluster](docs/installation.md): identify the exact source patch, pin its approved image digest, provide existing Secrets and a StorageClass, then validate and bootstrap with client access disabled.
2. [Rehearse the migration](docs/migration.md): inventory, freeze writers, dump, restore, verify, and switch application endpoint and credentials.
3. [Measure query capacity](docs/performance.md): compare the single server and clusters with two and four Coordinators using your real deep traversal queries.
4. [Validate and operate](docs/operations.md): admission checks, arbitrary-UID/PVC tests, failure recovery, and controlled upgrade procedures.

See the [validation record](docs/validation.md) for completed local checks and target-environment checks still required.

## Components

| Path | Purpose |
| --- | --- |
| [charts/arangodb](charts/arangodb) | Namespace-scoped Helm cluster chart |
| [charts/arangodb-migration](charts/arangodb-migration) | Explicit preflight/dump/restore/verify Jobs |
| [tools/benchmark](tools/benchmark) | Node.js 20+ benchmark runner with JSON/CSV results |

One shard per collection preserves more single-server compatibility, including unique indexes. It does not guarantee collection co-location or eliminate cross-server traffic. Coordinator scaling is a measured throughput option, not a promise of linear speedup. ArangoDB 3.11 Community does not support Enterprise follower reads or traversal parallelism.

## Local validation

Install [Helm 3](https://helm.sh/docs/intro/install/) and Node.js 20+, then run:

```sh
npm ci
npm test
```

The optional `npm run test:runtime` starts a disposable local Docker cluster and exercises bootstrap, migration, Coordinator draining, and persistent restarts. It never uses your Kubernetes context or application database.

Tests use explicitly fake image digests and Secret names for rendering. Supply real image digests and existing Secrets before installation. Schema and OpenShift admission checks, runtime tests on your StorageClass, and workload benchmarks are documented in the runbooks. Local validation does not establish OpenShift compatibility or production capacity.

ArangoDB 3.11 is retained for migration compatibility and is [end of life](https://arango.ai/downloads/). Version upgrades are a separate operation; Helm rollback does not reverse data-format changes or reconcile writes after migration cutover.
