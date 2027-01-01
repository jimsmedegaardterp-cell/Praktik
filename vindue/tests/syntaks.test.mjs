import test from 'node:test'; import assert from 'node:assert/strict'; import { readdirSync, readFileSync } from 'node:fs'; import { spawnSync } from 'node:child_process';
// app.js kan ikke importeres uden en browser, så en syntaksfejl (fx et navn, der er brugt to gange) ville ellers først ses, når appen ikke starter.
test('alle appens filer kan læses som moduler', () => {
  const dir = new URL('../js/', import.meta.url); for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) { const r = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(new URL(f, dir)) }); assert.equal(r.status, 0, f + ': ' + String(r.stderr).slice(0, 400)); }
});
