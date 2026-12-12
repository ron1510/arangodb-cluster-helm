var adminName = readCredential("/run/secrets/arangodb-admin/username");
var adminPassword = readCredential("/run/secrets/arangodb-admin/password");
if (adminName !== "root") { fail("Bootstrap admin username must be root"); }
var applicationUsers = fs.exists("/run/secrets/arangodb-users/users.json")
  ? JSON.parse(fs.read("/run/secrets/arangodb-users/users.json")) : [];
if (!Array.isArray(applicationUsers)) { fail("Application users must be a JSON array"); }
var names = Object.create(null);
// Validate the whole input before changing any account.
applicationUsers.forEach(function (user) {
  if (!user || typeof user.username !== "string" || !user.username ||
      user.username === "root" || typeof user.password !== "string" ||
      !user.password || !user.databases || Array.isArray(user.databases) ||
      typeof user.databases !== "object" || names[user.username]) {
    fail("Invalid or duplicate application user specification");
  }
  names[user.username] = true;
  Object.keys(user.databases).forEach(function (database) {
    if (!database || database === "*" || database === "_system" ||
        ["ro", "rw"].indexOf(user.databases[database]) === -1) {
      fail("Application users need explicit application database ro/rw grants");
    }
  });
});
clusterHealth(2);
api("PATCH", "/_api/user/root", {passwd: adminPassword, active: true});
applicationUsers.forEach(function (user) {
  var path = "/_api/user/" + encodeURIComponent(user.username);
  var existing = api("GET", path, undefined, [200, 404]);
  if (existing.error || existing.code === 404) {
    api("POST", "/_api/user", {user: user.username, passwd: user.password, active: true}, [201]);
  } else {
    api("PATCH", path, {passwd: user.password, active: true});
  }
  api("PUT", path + "/database/*", {grant: "none"});
  api("PUT", path + "/database/_system", {grant: "none"});
  Object.keys(user.databases).forEach(function (database) {
    api("PUT", path + "/database/" + encodeURIComponent(database),
        {grant: user.databases[database]});
  });
});
print("Bootstrap complete; application databases were not created.");
