// Exercise real admin credentials rather than only cluster-internal JWT auth.
arango.reconnect(internal.env.ARANGO_ENDPOINT, "_system",
  readCredential("/run/secrets/arangodb-admin/username"),
  readCredential("/run/secrets/arangodb-admin/password"));
clusterHealth(Number(internal.env.ARANGO_EXPECTED_COORDINATORS || "2"));
var result = api("POST", "/_api/cursor", {query: "RETURN 1"}, [201]);
if (!result.result || result.result[0] !== 1) { fail("AQL health query failed"); }
print("Authenticated topology and AQL checks passed.");
