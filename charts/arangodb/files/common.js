/* Executed by arangosh, never by an arangod server JavaScript handler. */
"use strict";
var fs = require("fs");
var internal = require("internal");
function fail(message) { throw new Error(message); }
function readCredential(path) {
  var value = fs.read(path);
  if (typeof value !== "string" || value.length === 0) {
    fail("Missing or empty credential file: " + path);
  }
  return value;
}
function api(method, path, body, allowed) {
  var response = body === undefined
    ? arango[method + "_RAW"](path)
    : arango[method + "_RAW"](path, JSON.stringify(body));
  if ((allowed || [200]).indexOf(response.code) === -1) {
    // Never print response bodies, credentials, or request payloads.
    fail(method + " " + path + " returned HTTP " + response.code);
  }
  if (response.parsedBody) { return response.parsedBody; }
  return response.body ? JSON.parse(response.body) : {};
}
function clusterHealth(expectedCoordinators) {
  var health = api("GET", "/_admin/cluster/health").Health;
  if (!health) { fail("Cluster health response has no Health object"); }
  var counts = {AGENT: 0, DBSERVER: 0, COORDINATOR: 0};
  Object.keys(health).forEach(function (id) {
    var node = health[id];
    // Supervision retains removed/dead Coordinator records temporarily.
    var role = String(node.Role || "").toUpperCase();
    if (node.Status === "GOOD" && counts.hasOwnProperty(role)) {
      counts[role] += 1;
    }
  });
  if (counts.AGENT !== 3 || counts.DBSERVER !== 3 ||
      counts.COORDINATOR < expectedCoordinators) {
    fail("Cluster has not reached the expected healthy topology");
  }
}
