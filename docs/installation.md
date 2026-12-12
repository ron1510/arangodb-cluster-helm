# Install on restricted OpenShift

This chart runs one `arangod` process per Pod: three persistent Agents, three persistent DB-Servers, and two stateless Coordinators. Kubernetes manages processes and placement; ArangoDB's Agency manages database membership and replication. There is no Starter, operator, CRD, cluster-scoped RBAC, root init container, fixed UID, host mount, or SCC modification.

## Confirm the namespace prerequisites

Record the actual OpenShift/Kubernetes versions, namespace, storage class, quota, and worker availability before installation. The chart uses `apps/v1`, `batch/v1`, `policy/v1`, and namespace-scoped core resources. Validate against the actual server; a successful local Helm render does not establish SCC or storage compatibility.

- You can create Secrets, ConfigMaps, Services, ServiceAccounts, StatefulSets, Deployments, Jobs, PVCs, PodDisruptionBudgets, and optionally NetworkPolicies in the namespace. Helm also needs its namespace release Secrets. You can inspect Pods, logs, Events and Jobs. Live diagnostics may additionally require `pods/exec` or `pods/portforward`.
- At least three eligible worker nodes are available. Required anti-affinity separates Agents from other Agents and DB-Servers from other DB-Servers. Relaxing this for development removes the corresponding node-failure guarantee.
- An existing dynamic storage class provisions writable RWO volumes under the namespace's assigned UID/group range. The chart does not set a fixed UID or `fsGroup`; verify the actual SCC and CSI behavior. No privileged `chown` repair is provided.
- The approved image is the **same exact 3.11 Community patch as the source**, mirrored to an allowed registry and pinned by a verified digest. The image must contain `arangod`, `arangosh`, `/bin/sh`, and the matching dump/restore tools, and support an arbitrary non-root UID. If the image fails these checks, use an approved compatible image; do not relax SCCs.
- Worker CPUs support the image's instruction requirements. Port 8529 and namespace DNS are reachable between the cluster roles. Cluster-internal HTTP is the chosen v1 transport.
- Record the source's configured ICU language/collation and set `database.icuLanguage` to the same value before first boot. The default is `en_US`; another source locale can change string sorting and index behavior. Do not change this setting casually on an initialized data directory.

Initial steady-state requests equal limits: Agents `500m/1Gi` each, DB-Servers `2 CPU/8Gi` each, and Coordinators `2 CPU/4Gi` each. This is **11.5 CPU and 35Gi memory**, plus bootstrap/test/migration Jobs and rollout headroom. Four Coordinators bring steady state to **15.5 CPU and 43Gi memory**. PVC defaults are three 2Gi Agent volumes and three 32Gi DB-Server volumes, totaling 102Gi of requested durable storage before dump storage; indexes, replication, temporary working space and growth must fit the selected sizes. These are starting budgets, not measured capacity claims for the 8GB source.

## Supply Secrets and values

Prepare secrets in the target namespace through your approved secret handling process. `auth.jwt.existingSecret` contains a shared high-entropy `jwtSecret`; `auth.admin.existingSecret` contains `username` set to `root` and a fresh `password`. Never reuse the source password. Do not place passwords or JWT contents in Helm values, shell command arguments, Git, or logs.

An optional application Secret contains `users.json`, a JSON array such as:

```json
[
  {"username":"app","password":"REPLACE_WITH_FRESH_SECRET","databases":{"application":"rw"}},
  {"username":"benchmark","password":"REPLACE_WITH_FRESH_SECRET","databases":{"application":"ro"}}
]
```

Bootstrap creates/updates accounts and explicit database grants; it does **not** create application databases. Start with root-only bootstrap for migration, then attach the application users Secret after the target database is restored. An existing Secret's content is not part of Helm's configuration hash: increment `bootstrap.runId` to rerun bootstrap after changing it. Keep all credential files local and outside Git.

Create your local `cluster-values.yaml` using real values:

```yaml
image:
  repository: REPLACE_WITH_APPROVED_REGISTRY_REPOSITORY
  tag: REPLACE_WITH_EXACT_SOURCE_3.11_PATCH
  digest: sha256:REPLACE_WITH_VERIFIED_IMAGE_DIGEST
persistence:
  storageClass: REPLACE_WITH_EXISTING_STORAGE_CLASS
database:
  icuLanguage: en_US # Match the source's configured ICU locale.
auth:
  jwt:
    existingSecret: arango-jwt
  admin:
    existingSecret: arango-target-admin
clientAccess:
  enabled: false
networkPolicy:
  enabled: false
coordinators:
  replicas: 2
```

NetworkPolicy is optional and disabled by default. If you enable it, authorized application Pods use the configured client selector, and maintenance Jobs use `arangodb-maintenance: "true"` while client access is disabled. Review the rendered rules against the actual CNI and existing namespace policies. A disabled client Service is a cutover convenience, not network isolation: headless services and Pod IPs still exist. No Route, LoadBalancer, ServiceMonitor or other optional platform CRD is required.

## Validate and install

Use the same values for every command and replace `NAMESPACE` with the existing namespace:

```sh
helm lint charts/arangodb -f cluster-values.yaml
helm template arango charts/arangodb --namespace NAMESPACE -f cluster-values.yaml > rendered-cluster.yaml
kubectl apply --dry-run=server -n NAMESPACE -f rendered-cluster.yaml
kubectl diff -n NAMESPACE -f rendered-cluster.yaml
```

Also run a schema validator such as `kubeconform` against the server's actual Kubernetes version and inspect rendered selectors, Pod security contexts, ports, NetworkPolicy selectors, requests/limits, and PVC retention. `kubectl diff` exits 1 when a difference exists. A server dry run covers the rendered workload API objects; actual Pod admission and volume writability must still be checked after scheduling.

Install after reviewing the rendered diff:

```sh
helm upgrade --install arango charts/arangodb --namespace NAMESPACE -f cluster-values.yaml --wait --timeout 30m
kubectl get pods,jobs,pvc,pdb -n NAMESPACE -l app.kubernetes.io/instance=arango
helm test arango --namespace NAMESPACE --logs --timeout 10m
```

The normal bootstrap Job is named `arango-arangodb-bootstrap-<configurationHash>` and reruns idempotently when chart values, version or bootstrap scripts change. Inspect its completion and logs. Helm waits for workload readiness, but do not infer full bootstrap completion merely from the Helm release succeeding. Agents and DB-Servers have `OnDelete` updates; changing a template does not automatically restart them. Agents start with `Parallel` Pod management so quorum formation cannot be blocked on one Pod's readiness. Headless discovery publishes unready addresses for bootstrap.

Confirm the platform assigned a non-root UID and a restricted SCC to the actual Pods, and that mounted data directories are writable. Use `kubectl describe pod` and namespace Events to distinguish SCC rejection, scheduling, image pull, storage and database startup failures. Do not change SCCs to make an incompatible image run.

Continue with [migration](migration.md) before enabling application traffic. For an empty development database, create it using authenticated administrative tooling, then provision the application accounts and run the acceptance checks before enabling access.

## Enable client access after validation

Persist `auth.applicationUsers.existingSecret` and a new `bootstrap.runId` in `cluster-values.yaml`, rerun Helm, and wait for the new bootstrap Job. Verify the application account's permissions and the benchmark account's read-only grant. Then persist `clientAccess.enabled: true` and upgrade again. Applications use `http://arango-arangodb.NAMESPACE.svc:8529` with the fresh application credentials.

Internal migration/administration jobs use the private Coordinator discovery service `arango-arangodb-coordinators.NAMESPACE.svc:8529`. For administrative HTTP calls, choose a Ready Coordinator Pod; the headless service intentionally also publishes unready addresses. Only Coordinators serve clients; Agents and DB-Servers remain internal.

See [operations and recovery](operations.md) for role-specific checks and [performance](performance.md) before increasing Coordinator replicas.

References: [OpenShift restricted SCCs](https://docs.redhat.com/en/documentation/openshift_container_platform/latest/html/authentication_and_authorization/managing-pod-security-policies), [ArangoDB cluster roles](https://docs.arango.ai/arangodb/3.11/deploy/cluster/), [3.11 support status](https://docs.arango.ai/arangodb/3.11/features/).
