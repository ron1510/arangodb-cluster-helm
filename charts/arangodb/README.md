# ArangoDB for restricted OpenShift

This Helm 3 chart runs ArangoDB 3.11 Community directly: three persistent Agents,
three persistent DB-Servers and two manually scalable Coordinators. It creates
only namespace resources and needs no operator, CRD, privileged/root container,
SCC change, host mount, Kubernetes API token or cluster-scoped role.

The runtime defaults target restricted-v2: arbitrary assigned UID, no hardcoded
UID/GID/fsGroup, read-only root filesystem, dropped capabilities and RuntimeDefault
seccomp. OpenShift and the storage driver must supply usable volume permissions.
The chart never tries a privileged permission-fixing init container.

## Configure and install

Start with `examples/values-openshift.yaml`, filling its required storage class
and existing Secret names. Set `image.repository`, an explicit approved `image.tag` in the 3.11 series and
`image.digest` (`sha256:` plus 64 hexadecimal characters). Check the source patch
version before selecting the target patch. Required values intentionally prevent
a default install: image digest, `persistence.storageClass`,
`auth.jwt.existingSecret`, and `auth.admin.existingSecret`.

Inspect the source's stored ICU language/collation configuration before first
boot and set `database.icuLanguage` to match it; the default is `en_US`. This
affects string comparisons, sorting, and indexes, so matching document contents
alone does not establish equivalent query results. A locale can include ICU
keyword settings such as `de_DE@collation=phonebook`. The chart rejects empty,
whitespace-only, newline-containing, or comment-containing locale values.
Do not change the locale of an initialized cluster as an ordinary Helm setting:
existing data retains its initialization locale, and a change may prevent startup
or require a separately planned rebuild/migration. Verify the recorded source
setting instead of inferring it from the container's current `LANG` variable.

Prepare namespace Secrets outside Helm; keep their contents out of values files:

| Secret reference | Expected keys | Contents |
| --- | --- | --- |
| `auth.jwt.existingSecret` | `jwtSecret` by default | One shared high-entropy secret, at most 64 bytes, without whitespace |
| `auth.admin.existingSecret` | `username`, `password` | Username must be exactly `root`; nonempty password |
| `auth.applicationUsers.existingSecret` (optional) | `users.json` | Array described below |

```json
[{"username":"app-reader","password":"replace-outside-git","databases":{"application":"ro"}}]
```

Application users must have explicit `ro`/`rw` grants to named application
databases. Wildcards, `_system`, duplicate users and `root` entries are rejected.
Bootstrap creates/updates users and sets permissions without creating application
databases, so a migration can restore into an empty target. It does not delete
users or revoke older explicit database grants absent from a later specification;
perform removals deliberately through account administration.

Install only after reviewing rendered manifests and a namespace server dry run:

```sh
helm lint charts/arangodb -f environment.yaml
helm template arango charts/arangodb -n database -f environment.yaml > rendered.yaml
kubectl apply --dry-run=server -n database -f rendered.yaml
helm upgrade --install arango charts/arangodb -n database -f environment.yaml --wait --wait-for-jobs --timeout 30m
helm test arango -n database --logs --timeout 6m
```

`tests/values.yaml` contains a fabricated digest for **rendering tests only**.
It is not a deployment configuration. The default resource budgets are requests
equal to limits: Agents 500m CPU/1Gi RAM with 2Gi PVCs; DB-Servers 2 CPU/8Gi RAM
with 32Gi PVCs; Coordinators 2 CPU/4Gi RAM. Three eligible workers are needed for
required storage-role anti-affinity. Coordinator spreading is preferred, allowing
more query Pods than workers. CPU/memory detection overrides are derived from
container limits because 3.11 may otherwise detect host capacity; Kubernetes
rounds a fractional CPU limit up when reporting whole cores through Downward API.

## Bootstrap, migration, and client access

The bootstrap Job is a normal Helm resource, not an install/upgrade hook. Its
configuration-derived name changes when chart values, the chart version, or its
bootstrap scripts change. Increment `bootstrap.runId` after Secret-content
changes to request another idempotent run. It retries cluster readiness until the
configured deadline, sets root first, and then applies optional application users.
No secret content is printed or supplied literally in process arguments.

Client Service `<release>-arangodb` is absent until `clientAccess.enabled=true`.
The private headless endpoint `<release>-arangodb-coordinators:8529` is available
for bootstrap and migration. Turning off client Service creation is not network
isolation: existing connections, Pod IPs and private DNS still exist. Keep writers
quiesced and applications disconnected during migration. The chart uses HTTP plus
authentication; it does not install TLS or a Route. Optional NetworkPolicy is off
by default. If enabled it permits release Pods and namespace-local maintenance
Pods labelled `arangodb-maintenance=true`; labelled application clients are only
permitted after client access is enabled. Namespace-wide existing egress rules
must also allow cluster traffic and DNS.

RF2 and writeConcern1 are explicit defaults for newly created collections.
Collections default to one shard in 3.11; the migration tool must explicitly apply
that compatibility policy. This is not Enterprise OneShard and does not promise
collection co-location or distributed transaction equivalence. Existing collection
properties are not rewritten by a Helm upgrade.

## Manual query scaling and lifecycle

Change `coordinators.replicas` through the same reviewed values file and Helm
upgrade (for example 2 to 4). Agent and DB-Server counts remain fixed at three;
the values schema rejects resizing those roles. More Coordinators provide
additional query admission/execution capacity but do not remove DB-Server or
graph-locality bottlenecks. Benchmark throughput and p95 latency with fixed data.

Readiness performs an authenticated local status check. Agent followers can be
Ready without being leaders; no local probe requires global cluster health.
Startup/liveness use local TCP responsiveness, never remote quorum health or
the overload-sensitive availability endpoint. A process can still listen while
unhealthy; the separate authenticated Helm test verifies topology and a real AQL
query, not replication completeness. Verify shard synchronization before cutover.

Coordinators mark themselves draining, wait for Service endpoint propagation,
and request authenticated soft shutdown. The 600-second default grace period
includes a 540-second drain budget; long-lived cursors/transactions can still be
terminated after that budget. Other Coordinators forward cursor requests to their
owner while it drains; abrupt deletion/crashes can lose transient state. Clients
must handle those failures and retry safe reads. The marker lives in `/tmp` and
identifies PID 1's start time, so a restarted container ignores a stale marker
even when Kubernetes retains its Pod's emptyDir storage.

Agents/DB-Servers use OnDelete updates so a normal values change does not restart
all storage roles. PVCs and their server identity files survive uninstall. Delete
only one durable Pod at a time after confirming quorum and synchronized replicas.
Connected Helm installs/upgrades read the existing namespace Agent/DB-Server
StatefulSets and Coordinator Deployment and reject image digest changes, or an
existing image without a SHA-256 digest. This prevents the Coordinator Deployment
from rolling to a different binary while the durable roles remain on their old
binary. Registry/repository/tag changes with identical content digests are allowed.
The Helm identity needs namespace `get` permission for these workload resources;
the Pods still need no Kubernetes API access. There is no v1 bypass flag: binary
upgrades need a separately reviewed and implemented maintenance workflow.

`helm template` and client-only dry runs cannot read existing cluster resources,
so their output does not enforce this comparison. Use a connected preview such as
`helm upgrade arango charts/arangodb -n database -f environment.yaml --dry-run=server`
before a real upgrade. Applying offline rendered manifests directly bypasses this
Helm guard. It checks current workload templates, not every running Pod's actual
binary; it cannot detect an independently edited template or repair a partial
upgrade. Preserve the recorded approved digest and verify live versions as part of
any maintenance operation.

Deleting a database PVC, replacing a missing identity with an empty directory,
changing the Agency size, upgrading the binary, and recovering lost quorum all
require a separate reviewed recovery procedure. Never enable `database.auto-upgrade`
as a permanent runtime option. Helm rollback restores manifests, not database files.

## Validation still required in your namespace

Run strict Kubernetes schema validation for the actual OpenShift Kubernetes
version and a restricted-policy scan, then server dry-run. Verify matching
labels/ports, SCC-assigned UID, real PVC write access, root-filesystem restrictions,
fresh bootstrap, full restart with retained IDs, individual Agent/DB-Server failure,
and Coordinator 2-to-4-to-2 scaling while consuming cursors. Confirm root Basic
authentication works and anonymous/incorrect-password data access is rejected.
Do not claim OpenShift compatibility from local Docker tests alone.

The base image must contain `/usr/share/arangodb3/js`; every arangosh command
specifies that startup directory explicitly when bypassing image configuration.
No automatic permission workaround is attempted if the chosen image/PVC fails.
Prepare a derived image with group-writable required paths at build time if
needed, then rerun the same arbitrary-UID tests without runtime root.

Sources: [manual 3.11 cluster startup](https://docs.arango.ai/arangodb/3.11/deploy/cluster/deployment/manual-start/),
[3.11 options](https://docs.arango.ai/arangodb/3.11/components/arangodb-server/options/),
[3.11 Docker/resource behavior](https://docs.arango.ai/arangodb/3.11/operations/installation/docker/),
[OpenShift arbitrary UID requirements](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/images/creating-images).
