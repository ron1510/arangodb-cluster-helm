api("DELETE", "/_admin/shutdown?soft=true");
var deadline = internal.time() + Number(internal.env.ARANGO_DRAIN_TIMEOUT);
while (internal.time() < deadline) {
  try {
    var progress = api("GET", "/_admin/shutdown");
    if (progress.allClear) { break; }
  } catch (error) {
    // A successful soft shutdown closes the connection. Kubernetes sends TERM
    // after this hook exits; the finite grace period also bounds failures.
    break;
  }
  internal.sleep(1);
}
print("Coordinator soft-shutdown wait ended.");
