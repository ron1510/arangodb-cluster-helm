# Measure graph-query throughput

The initial workload is an approximately 8GB graph with traversals deeper than six hops and relatively few writes. The goal is **more concurrent useful queries**. There is no performance result yet; the supplied traversal is a placeholder, and the resource budgets are an initial configuration.

## What scales in 3.11 Community

Two Coordinator replicas can be increased manually to four without changing the three Agents or three DB-Servers. Coordinators execute query planning and some query work, but fixed shard leaders still supply data. More Coordinators help only while their work is the bottleneck and DB-Servers retain headroom. Kubernetes does not provide a separate stateless DB-Server execution tier.

One shard per collection preserves standalone unique-index compatibility and limits migration complexity. It is **not the Enterprise OneShard feature**: different collections can have leaders on different DB-Servers, and graph traversals can still exchange data across the network. A collection's one leader also bounds its read capacity. RF2 supplies failure recovery; CE cannot spread AQL reads over its followers. Do not enable Enterprise-only `allowDirtyReads`, SmartGraphs, SatelliteGraphs or traversal `parallelism` in this 3.11 CE deployment.

Parallel gather is available in CE for eligible distributed query plans. Ordinary traversal-dependent gathers are an important exception. Inspect actual `EXPLAIN`/profiling output instead of inferring parallel execution from Pod count. There is no v1 HPA; scale only after measurements show a benefit.

Sources: [Cluster architecture](https://docs.arango.ai/arangodb/3.11/deploy/cluster/), [Unique constraints](https://docs.arango.ai/arangodb/3.11/deploy/single-instance-vs-cluster/#unique-constraints), [3.11 parallel gather](https://docs.arango.ai/arangodb/3.11/release-notes/version-3.11/whats-new-in-3-11/), [Follower reads](https://docs.arango.ai/arangodb/3.11/develop/http-api/documents/#read-from-followers), [Traversal options](https://docs.arango.ai/arangodb/3.11/aql/graph-queries/traversals/#parallelism).

## Prepare representative queries

Copy `tools/benchmark/example.config.json` to a private local config. Replace the database, exact approved source patch, credential-file paths, graph name, starting keys, and AQL with queries the application actually runs. A traversal such as `1..7` alone is not representative: direction, fan-out, pruning, filters, uniqueness, projections, returned paths and result size materially change the cost. Keep these semantics identical across scenarios.

Include common, expensive and high-degree starting vertices using separately named query entries. Each worker selects entries round-robin. Use the same query mixture, bind values, result consumption, budgets and client location for each scenario. Match the source's production indexes and verify graph results before comparing performance. Read-only load should run with a database `ro` account, not root. The runner additionally asks the server to `EXPLAIN` every query and requires an explicit non-modifying plan before running load.

The example's patch placeholder intentionally fails validation until replaced. Credential files contain one line; one trailing LF/CRLF is removed, and other password whitespace is preserved. CLI arguments contain only config/output paths and a scenario label. The runner uses standard Node.js 20+ APIs and no third-party packages.

The default sweep is concurrency `1, 4, 8, 16, 32, 64`, with 10 seconds of warmup and 30 seconds of measurement for each level. Start with lower concurrency while finding sensible per-query memory, runtime and timeout budgets; then run the full sweep. `memoryLimit` and `maxQueryRuntimeSeconds` constrain server execution, `requestTimeoutMs` bounds each HTTP request, `queryTimeoutMs` bounds complete cursor consumption, and `maxRunSeconds` bounds the whole invocation. Choose coherent budgets for your real queries. The example limits may intentionally reject very expensive traversals rather than let them consume the whole cluster.

Every timed query consumes all cursor batches; counting only the first batch would produce misleading results. Incomplete cursors receive a bounded best-effort DELETE; server-side cursor TTL is the fallback if the server cannot be reached. No query is scheduled after a measurement deadline. In-flight queries finish within their deadlines; QPS uses elapsed wall time including that drain. Latency percentiles are nearest-rank values in 1ms buckets for successful fully consumed queries. Errors and timeouts have a separate count/rate, so a fast p95 cannot conceal failures. JSON also contains per-query results; CSV contains one row per concurrency level.

## Run three separate scenarios

Run the client from a location that can reach both endpoints, ideally a dedicated authorized Pod with stable resources. If running locally over port forwarding, use it consistently and record that it may become the throughput bottleneck. Each invocation is independent; the tool never changes Kubernetes replicas or application data.

```sh
node tools/benchmark/cli.mjs --config source-benchmark.json --scenario source --output-dir results
node tools/benchmark/cli.mjs --config cluster-benchmark.json --scenario cluster2 --output-dir results
```

Keep the restored dataset unchanged. Persist `coordinators.replicas: 4` in the existing deployment values and apply the chart, then wait for the Coordinator Deployment and its Ready endpoints:

```sh
helm upgrade arango charts/arangodb --namespace NAMESPACE -f cluster-values.yaml --wait --timeout 30m
kubectl rollout status deployment/arango-arangodb-coordinators -n NAMESPACE --timeout=10m
node tools/benchmark/cli.mjs --config cluster-benchmark.json --scenario cluster4 --output-dir results
```

Each scenario writes `<scenario>.json` and `<scenario>.csv`. Use a fresh output directory for each repeated trial to avoid overwriting evidence. The command exits nonzero on preflight, warmup, query or requested metric failures, while preserving the report for diagnosis. Run repeated trials after warmup, including a second two-Coordinator trial if cache warming or background activity could explain a difference. Do not change source or cluster CPU budgets between the two cluster trials.

## Collect resource evidence

Optionally add a `metrics` array to the benchmark config:

```json
{
  "metrics": [
    {"name":"dbserver0","url":"http://REACHABLE_DBSERVER:8529/_admin/metrics/v2","usernameFile":"./secrets/metrics-username","passwordFile":"./secrets/metrics-password"}
  ]
}
```

Use actual reachable Pod endpoints for each DB-Server and Coordinator, with separately authorized metric credentials when required. If credentials are omitted, the runner uses its benchmark account; hardened metrics may deny that account. Raw before/after metrics are saved in the JSON report. Snapshots are optional and provide no fine-grained peak time series; use an existing monitoring system if available, without installing CRDs.

During each trial collect actual usage from the platform, if namespace access to the metrics API is available:

```sh
kubectl top pods -n NAMESPACE -l app.kubernetes.io/instance=arango --containers
kubectl get pods -n NAMESPACE -l app.kubernetes.io/instance=arango -o wide
```

Sample throughout the run rather than only at its end. Capture Coordinator and DB-Server CPU/memory, CPU throttling, RocksDB/edge-cache behavior, network traffic, query runtime/memory, and replication health using available metrics. The initial CPU limits can throttle busy Pods; requests and limits describe reservations/ceilings, not actual consumption. Without metrics, clearly mark the resulting bottleneck conclusion as unverified.

Accept four Coordinators only if repeated runs improve completed-query throughput at the required concurrency, error rate remains zero, and p95 meets the application's measured target with DB-Server headroom. Record absolute values and the agreed target; this repository invents neither a QPS requirement nor a percentage improvement. If DB-Servers saturate or added Coordinators worsen p95, return to two and investigate query/index/data-locality costs before adding more Coordinators. Returning to two uses the chart's drain path and may take up to the configured grace period.
