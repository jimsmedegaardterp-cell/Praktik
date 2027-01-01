import test from 'node:test'; import assert from 'node:assert/strict'; import { readdirSync, readFileSync } from 'node:fs'; import { spawnSync } from 'node:child_process';
// app.js kan ikke importeres uden en browser, så en syntaksfejl (fx et navn, der er brugt to gange) ville ellers først ses, når appen ikke starter.
test('alle appens filer kan læses som moduler', () => {
  const dir = new URL('../js/', import.meta.url); for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) { const r = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(new URL(f, dir)) }); assert.equal(r.status, 0, f + ': ' + String(r.stderr).slice(0, 400)); }
});

test('hver knap, der kalder e-conomic, er med i spærren for data fra en tidligere opsætning', () => {
  const src = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8'); const list = new Set([...src.match(/const ECO_ACTS = new Set\(\[(.*?)\]\)/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]));
  /* kun knapperne – automatikken har sin egen spærre */ const from = src.indexOf('switch (act) {'); const body = src.slice(from, src.indexOf('\n  } catch (err)', from)); const found = new Set(); for (const part of body.split(/\n      (?=case ')/).slice(1)) if (/ecoApi\(\)|ecoLinkDialog\(|ecoPushDialog\(/.test(part)) for (const m of part.match(/^(case '\w+':\s*)+/)[0].matchAll(/'(\w+)'/g)) found.add(m[1]);
  assert.ok(found.size >= 8, [...found].join()); for (const a of found) assert.ok(list.has(a), a);
});
