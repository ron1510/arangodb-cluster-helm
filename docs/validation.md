# Validation record

Validated locally on December 11, 2026. No OpenShift deployment or application cutover was performed.

## Automated checks

`npm test` passes **31 tests**, covering both Helm charts, restricted workload defaults, fixed durable replica counts, Coordinator scaling and client gating, image-digest changes, migration phase/failure guards, graph metadata verification, shard synchronization, and benchmark cursor/error/deadline handling.

Both charts pass strict Helm lint with explicit fixture inputs. The scaled cluster with optional NetworkPolicies and the migration Job passed strict kubeconform validation against Kubernetes 1.25: **18 resources valid, zero errors or skipped resources**. This validates API structure; the actual OpenShift version and admission policies still need a server-side dry run.

## Native ArangoDB rehearsal

The opt-in Docker integration test uses the official Community 3.11.14 image:

```text
arangodb:3.11.14@sha256:e83f37055170f647ebca1a09dd65ec850a578d8d4c9b90904de3359b909c1f16
```

Every server and migration process ran with arbitrary UID `1001230000`, group `0`, a read-only root filesystem, dropped capabilities, and explicitly writable data/scratch mounts. The local test uses smaller resource budgets than the chart defaults and provides no capacity measurement for the production dataset.

Passed:

- Three-Agent Agency formation, three DB-Servers, and two Coordinators; role-specific readiness.
- Initial credential bootstrap, grants for a not-yet-created application database, idempotent bootstrap rerun, and Basic-auth health checks.
- All four migration phases with distinct source/target credentials and preserved graph keys/edge references.
- A nine-hop graph, unique secondary indexes, shared `_system` and local Analyzers, an ArangoSearch View, and an AQL UDF.
- Verification of expected traversal/UDF results and synchronized shard replicas; rejection of a second restore.
- Coordinator scaling from two to four and back, readiness removal, and continued cursor consumption through another Coordinator during soft shutdown.
- DB-Server restart with the same persistent ID, single-Agent recovery, and complete cluster restart with the restored graph intact.

The test removes only its own disposable containers/network and leaves reports under ignored `.artifacts/` directories. Run it with Docker available and sufficient capacity:

```sh
npm ci
npm run test:runtime
```

It creates a disposable standalone source and an eight-process cluster, temporarily adds two Coordinators, and uses host bind mounts as persistent storage. It does not read kubeconfig, contact application databases, or reproduce OpenShift SCC/CSI behavior. `ARANGO_TEST_IMAGE` can select a mirror of the same 3.11.14 image. Do not point it at a different patch without updating the fixture expectations.

## Checks still required in OpenShift

The configured local kind API was offline; no reachable OpenShift context was available. Consequently server-side admission, scheduler placement, actual PVC ownership/durability, NetworkPolicy enforcement, Kubernetes termination timing, and node-failure behavior remain unverified in the target environment.

Follow [installation](installation.md) and [operations](operations.md) for these checks. Connected Helm installs/upgrades also inspect existing workload digests; the offline tests cover the digest comparison helper, not a live Kubernetes lookup. Binary changes are deliberately blocked in v1 and require a separate upgrade workflow.

Run the [performance scenarios](performance.md) with the real 8 GB graph and representative deep traversals before claiming a throughput improvement. The synthetic rehearsal proves functional wiring, not production query capacity.
