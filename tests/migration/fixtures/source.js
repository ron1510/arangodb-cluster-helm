'use strict';
// Disposable single-server fixture only. An existing database is never dropped.
const db = require('@arangodb').db;
const analyzers = require('@arangodb/analyzers');
db._useDatabase('_system');
if (db._databases().includes('migration_fixture')) { throw new Error('migration_fixture already exists'); }
analyzers.save('migration_global', 'norm', {locale: 'en', case: 'lower', accent: false}, []);
db._createDatabase('migration_fixture');
db._useDatabase('migration_fixture');
const graphs = require('@arangodb/general-graph');
graphs._create('fixture_graph', [graphs._relation('edges', ['vertices'], ['vertices'])]);
db.vertices.insert([{_key: 'a', email: 'a@example.test'}, {_key: 'b', email: 'b@example.test'}]);
db.vertices.ensureIndex({type: 'persistent', fields: ['email'], name: 'unique_email', unique: true});
db.edges.insert({_key: 'ab', _from: 'vertices/a', _to: 'vertices/b'});
analyzers.save('migration_local', 'norm', {locale: 'en', case: 'lower', accent: false}, []);
db._createView('vertex_search', 'arangosearch', {links: {
  vertices: {includeAllFields: true, analyzers: ['identity', '_system::migration_global', 'migration_local']}
}});
require('@arangodb/aql/functions').register('TEST::DOUBLE', function (value) { return value * 2; }, true);
print('Created migration_fixture; graph result should be ["b"], TEST::DOUBLE(21) should be [42].');
