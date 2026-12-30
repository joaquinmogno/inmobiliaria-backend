const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROLE_PERMISSION_CAPABILITIES } = require('../dist/services/permissions.service');

const readTree = (directory, extension) => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const target = path.join(directory, entry.name);
  if (entry.isDirectory()) return readTree(target, extension);
  return entry.name.endsWith(extension) ? [fs.readFileSync(target, 'utf8')] : [];
}).join('\n');

test('each assignable permission is enforced by a backend route', () => {
  const routes = readTree(path.join(__dirname, '../src/routes'), '.ts');
  for (const { key } of ROLE_PERMISSION_CAPABILITIES) {
    assert.ok(routes.includes(key), key + ' is not enforced by backend behavior');
  }
});

// Standalone builds have their own checks. With both repositories available
// also compare the actual API catalog to the current frontend sources.
const frontend = path.resolve(__dirname, '../../inmobiliaria-frontend');
if (fs.existsSync(frontend)) {
  test('the sibling frontend implements every permission and route in the API catalog', () => {
    const components = readTree(path.join(frontend, 'src'), '.tsx');
    const routes = fs.readFileSync(path.join(frontend, 'src/routes/AppRouter.tsx'), 'utf8');
    const sidebar = fs.readFileSync(path.join(frontend, 'src/layouts/Sidebar.tsx'), 'utf8');
    for (const { key, route } of ROLE_PERMISSION_CAPABILITIES) {
      assert.ok(routes.includes(route) || sidebar.includes(route), key + ' has no reachable route ' + route);
      assert.ok(components.includes(key), key + ' is not used by a frontend control');
    }
  });
}
