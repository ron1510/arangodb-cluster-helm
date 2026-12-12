# Validate, recover and upgrade

## Acceptance checks

Perform local chart checks and a namespace server dry run against the actual OpenShift version. Server dry run does not exercise a running container, SCC-selected identity, writable PVC, cross-Pod networking or consensus formation. Complete those checks on the real namespace with the approved pinned image before production cutover.

1. Verify three Agents and three DB-Servers, the expected two or four Coordinators, six Bound durable PVCs, completed bootstrap, and successful chart smoke tests. Check the actual assigned non-root identity, restricted SCC, dropped capabilities, no privilege escalation and read-only root filesystem. Confirm the binary can write only mounted data/scratch paths.
2. Check authenticated cluster health and confirm all expected role members are healthy. Require quorum and every restored shard's RF2 follower to be in sync; a Ready Pod or HTTP 200 alone does not establish redundancy. Observe logs without printing Secret contents.
3. Reject unauthenticated database requests. Confirm application accounts have only their intended database access and the benchmark account is read-only. Confirm only Coordinators serve client traffic. With NetworkPolicy enabled, prove allowed-client access and denied unlabeled-client access using namespace test Pods, and check DNS still works.
4. Restart one Agent at a time, waiting for quorum/health restoration between restarts. Restart one DB-Server, confirm read availability/failover behavior and replica catch-up, and ensure it retains the same persistent identity. Never delete multiple Agents together or delete their PVCs for a restart.
5. Exercise Coordinator scale 2→4→2 under controlled read load. Verify endpoint removal, drain behavior, in-flight cursor behavior and observed errors. Stateful Agent/DB-Server replicas remain fixed at three.
6. Execute a disposable migration rehearsal with representative data and an interrupted restore. Require metadata/count/query verification and confirm that partial restore is blocked from an automatic retry. Restore from a dump on a separate test destination at least once.

Keep record of the exact image digest, source patch, OpenShift/Kubernetes versions, namespace values, storage class, durable Pod/PVC-to-server-ID mapping, benchmark reports and verified backup location. Do not store credentials with these records.

## Health and drain behavior

Local TCP startup/liveness probes avoid restarting every Pod simply because the Agency or another role is temporarily unavailable. Authenticated readiness checks establish role availability. The discovery services publish unready addresses to avoid bootstrap deadlocks; clients should use the ready-endpoint ClusterIP enabled at cutover.

Coordinators use a Deployment and have no durable PVC. Their pre-stop path removes readiness, permits endpoint propagation, and requests soft shutdown. The default termination grace is 600 seconds with a 540-second drain timeout. Queries lasting beyond this window, forced deletion, node failure or grace expiry may still fail. Application retry logic must distinguish safe read retries from writes and transactions.

Agents and DB-Servers use `OnDelete` StatefulSets with stable names and data directories. Their server IDs are stored with their data; attaching an empty volume is not equivalent to restarting a member. Quorum and replication recovery belong to ArangoDB, while Pod replacement belongs to Kubernetes.

## Recover from failures

- **Pod failure with intact storage:** diagnose image, scheduling, resource, network and PVC Events first. Let Kubernetes replace the failed Pod or restart that one member; preserve its PVC and identity. Wait for health and replication before touching another durable member.
- **Coordinator failure:** replace the Pod. Existing requests/cursors can fail during an abrupt loss even though the role is stateless. Confirm remaining Coordinator endpoints and client retry behavior.
- **One Agent unavailable:** preserve the remaining quorum and restore that member with its original data. Do not initialize an independent new Agency over the existing cluster.
- **Agency quorum or durable data lost:** stop destructive experimentation. Preserve all remaining volumes and server identities, inspect the failure, and follow an explicit reviewed ArangoDB recovery procedure. PVC retention is not an Agency backup.
- **Failed migration before cutover:** keep target client access disabled; inspect phase reports and Job logs. The source remains authoritative. Follow the migration runbook for partial-target cleanup and sentinel handling; do not automatically replay a partially completed restore.
- **Failure after target writes begin:** switching back to the frozen source would discard target changes. Decide and execute data reconciliation or restore using a recovery procedure before changing the application endpoint.

PVCs are retained when a Helm release is removed or a stateful role is scaled down. Retention protects against some accidental deletion; it does not protect against volume corruption, cluster loss or an incorrect administrator action. Plan logical backups to durable storage independent of the running Pods and test restore. The migration dump is a cutover artifact, not a recurring backup policy.

RF2/WC1 is the selected availability tradeoff: during a degraded period writes can succeed without an in-sync follower. It is not a promise of zero data loss under every failure. Require fully synchronized replicas before cutover and after recovery. Review any stricter write durability requirement separately.

## Configuration changes and upgrades

Persist overrides in a private values file. Render, lint, validate schemas against the actual Kubernetes version, server-dry-run and review the diff before applying changes. Network policies, quota, Secret names and Service endpoints can change connectivity even when workloads remain Ready.

Changing a Secret's content does not automatically rerun the normal bootstrap Job. Increment `bootstrap.runId` when its inputs change and verify the new Job. JWT changes require coordinated database authentication handling; do not overwrite the shared JWT as a routine password change.

Connected Helm installs/upgrades inspect the existing Agent/DB-Server StatefulSets and Coordinator Deployment and reject a changed image digest. This prevents a Coordinator rolling update from starting a new binary while durable roles retain the old one. A mirror with the same digest is allowed; v1 has no binary-change override. Helm needs namespace read access to these workloads. Offline `helm template` and client-side dry runs cannot inspect current workload images: use `helm upgrade --dry-run=server` with the same namespace and values for a connected preview.

For a durable-role configuration change, Helm updates templates but `OnDelete` deliberately leaves running Pods alone. Rehearse the exact change, preserve PVCs, restart only one durable member at a time, and wait for healthy quorum and in-sync shards between replacements. Review ArangoDB's role-specific procedure before performing a binary upgrade; this chart does not automate database upgrades.

Helm rollback can restore Kubernetes templates; **it cannot undo database contents, indexes, migration writes or an on-disk format upgrade**. An older template/image may be unsafe against upgraded data. Back up and rehearse restoration before an upgrade rather than treating `helm rollback` as a database downgrade.

The initial migration deliberately remains on the source's exact 3.11 CE patch. Official docs state that general 3.11 support ended May 30, 2025, with separate Enterprise OEM LTS arrangements. A move to another patch, edition or 3.12 is a separate compatibility and licensing decision. For a later upgrade, review the source deployment's creation history and indexed-number issue guidance; affected paths require checks/fixes and a compatible target of 3.12.4 or later. Do not silently change versions during the topology migration.

References: [Cluster administration](https://docs.arango.ai/arangodb/3.11/deploy/cluster/administration/), [3.11 support](https://docs.arango.ai/arangodb/3.11/features/), [Upgrade compatibility](https://docs.arango.ai/arangodb/stable/release-notes/version-3.11/incompatible-changes-in-3-11/), [3.12 edition differences](https://docs.arango.ai/arangodb/stable/features/).
