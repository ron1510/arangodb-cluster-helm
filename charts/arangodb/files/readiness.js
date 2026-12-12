if (fs.exists("/tmp/arangodb-draining")) {
  var processStart = fs.read("/proc/1/stat").split(") ")[1].split(" ")[19];
  if (fs.read("/tmp/arangodb-draining").trim() === processStart) {
    fail("Coordinator is draining");
  }
}
var status = api("GET", "/_admin/status");
if (!status.serverInfo || status.serverInfo.maintenance ||
    (status.serverInfo.state && status.serverInfo.state !== "SERVING")) {
  fail("Local server has not completed startup");
}
// Agents can be followers. Never require leadership or global cluster health.
if (internal.env.ARANGO_ROLE !== "AGENT") {
  api("GET", "/_admin/server/availability");
}
