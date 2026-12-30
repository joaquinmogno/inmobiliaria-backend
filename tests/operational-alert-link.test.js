const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the dashboard advance alert links to liquidation history filtered by advances', () => {
  const alertDefinitions = fs.readFileSync(path.resolve(__dirname, '../src/services/operational-alerts.service.ts'), 'utf8');
  assert.match(alertDefinitions, /enlace:\s*'\/liquidaciones\?view=HISTORIAL&adelantos=true'/);
});
