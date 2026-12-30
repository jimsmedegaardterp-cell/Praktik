// Merge-gate (se docs/merge-gate.md). Kører i pull_request_target fra main – aldrig PR'ens egen version af denne fil.
// Rene funktioner øverst (testes i gate.test.mjs), CLI nederst: node gate.mjs policy|prompt|verdict
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Filer, der kun må ændres med Jims udtrykkelige godkendelse (label `jim-approved` sat af Jim). */
export const PROTECTED = [/^\.github\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^docs\/merge-gate\.md$/, /^vindue\/supabase\//, /^vindue\/js\/config\.js$/];
export const protectedHits = (files) => files.filter((f) => PROTECTED.some((re) => re.test(f)));
export const BLOCKING = new Set(['P0', 'P1']);
const PRIOS = new Set(['P0', 'P1', 'P2', 'P3']);
const cut = (s, n = 140) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Jims godkendelse gælder kun, hvis label `jim-approved` er på PR'en nu, og den seneste gang den blev sat, var det af Jim.
 *  Labelen fjernes automatisk ved hver ny commit (se policy), så en godkendelse gælder kun den commit, den blev givet til. */
export function approvalValid(labels, events, jimLogin) {
  if (!labels.includes('jim-approved') || !jimLogin) return false;
  const last = events.filter((e) => e.event === 'labeled' && e.label?.name === 'jim-approved').pop();
  return !!last && String(last.actor?.login).toLowerCase() === String(jimLogin).toLowerCase();
}

export function policyState({ files, labels, approved }) {
  const hits = protectedHits(files); const needsJim = labels.includes('needs-jim');
  if (!hits.length && !needsJim) return { state: 'success', description: 'Ingen beskyttede filer' };
  if (approved) return { state: 'success', description: cut('Godkendt af Jim: ' + (hits.join(', ') || 'needs-jim')) };
  return { state: 'failure', description: cut(`Kræver Jim (jim-approved): ${needsJim ? 'needs-jim ' : ''}${hits.slice(0, 4).join(', ')}${hits.length > 4 ? ' …' : ''}`.trim()) };
}

/** Codex' svar → status. Alt andet end et gyldigt svar for præcis denne commit uden P0/P1 er rødt. */
export function parseReview(raw, headSha) {
  const fail = (description, review = null) => ({ state: 'failure', description: cut(description), review });
  if (!raw || !String(raw).trim()) return fail('Intet review-resultat');
  let r; try { r = JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return fail('Ugyldigt review-resultat (ikke JSON)'); }
  if (!r || typeof r !== 'object' || !['pass', 'block'].includes(r.verdict) || !Array.isArray(r.findings) || typeof r.reviewed_head_sha !== 'string' || typeof r.summary !== 'string') return fail('Ugyldigt review-resultat (forkert format)');
  if (r.findings.some((f) => !f || !PRIOS.has(f.priority) || typeof f.title !== 'string')) return fail('Ugyldigt review-resultat (fund uden gyldig prioritet)');
  if (!headSha || r.reviewed_head_sha !== headSha) return fail(`Review gælder ikke denne commit (${String(r.reviewed_head_sha).slice(0, 7)} ≠ ${String(headSha).slice(0, 7)})`, r);
  const n = (p) => r.findings.filter((f) => f.priority === p).length; const blocking = r.findings.filter((f) => BLOCKING.has(f.priority)).length;
  if (blocking) return fail(`${blocking} blokerende fund (P0 ${n('P0')}, P1 ${n('P1')})`, r);
  if (r.verdict !== 'pass') return fail('Codex blokerer (verdict: block)', r);
  return { state: 'success', description: `Ingen blokerende fund (P2 ${n('P2')}, P3 ${n('P3')})`, review: r };
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/@/g, '@\u200b');
export function formatComment(res, headSha, runUrl) {
  const r = res.review; const icon = res.state === 'success' ? '✅' : '⛔';
  const rows = (r?.findings || []).slice().sort((a, b) => a.priority.localeCompare(b.priority))
    .map((f) => `| ${f.priority} | \`${esc(f.file)}${f.line ? ':' + f.line : ''}\` | **${esc(f.title)}** – ${esc(f.detail)} | ${esc(f.recommendation)} |`);
  return [`<!-- codex-gate sha=${headSha} state=${res.state} -->`, `## ${icon} Codex-review for \`${String(headSha).slice(0, 7)}\``, '', `**${esc(res.description)}**`, '',
    r ? esc(r.summary) : '', '', rows.length ? ['| Prio | Sted | Fund | Anbefaling |', '|---|---|---|---|', ...rows].join('\n') : '_Ingen fund._', '',
    `P0/P1 blokerer merge; P2/P3 er forslag. [Kørsel](${runUrl})`].join('\n');
}

export function buildPrompt(tpl, { pr, headSha, baseSha, title, body, labels, files }) {
  const fence = '~~~~~~~~'; const clean = (s) => String(s ?? '').replaceAll(fence, '~~~');
  return tpl.replaceAll('{{PR}}', String(pr)).replaceAll('{{HEAD_SHA}}', headSha).replaceAll('{{BASE_SHA}}', baseSha)
    .replaceAll('{{LABELS}}', labels.join(', ') || '(ingen)').replaceAll('{{FILES}}', files.join('\n') || '(ingen)')
    .replaceAll('{{PROTECTED}}', protectedHits(files).join(', ') || '(ingen)')
    .replace('{{TITLE_AND_BODY}}', `${fence}\n${clean(title)}\n\n${clean(body)}\n${fence}`);
}

// ---------------- CLI ----------------
export const CTX = { test: 'gate/test', policy: 'gate/policy', review: 'gate/codex-review' };
async function gh(path, { method = 'GET', body, ok404 = false, token = process.env.GITHUB_TOKEN } = {}) {
  const res = await fetch(`https://api.github.com${path}`, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (ok404 && res.status === 404) return null;
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}
async function all(path) { const out = []; for (let p = 1; p < 50; p++) { const x = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${p}`); out.push(...x); if (x.length < 100) break; } return out; }
// Statusser sættes KUN med gate-appens token (rulesettet kræver netop den app som kilde).
const setStatus = (repo, sha, context, s, url) => { if (!process.env.STATUS_TOKEN) throw new Error('STATUS_TOKEN mangler (gate-appen er ikke sat op)');
  return gh(`/repos/${repo}/statuses/${sha}`, { method: 'POST', token: process.env.STATUS_TOKEN, body: { state: s.state, context, description: cut(s.description), target_url: url } }); };
/** Resultatet af tests-jobbet → status. Kun "success" er grøn. */
export const testsState = (result) => (result === 'success' ? { state: 'success', description: 'Alle tests grønne' } : { state: 'failure', description: `Tests: ${result || 'intet resultat'}` });

async function main(mode) {
  const E = process.env; const repo = E.REPO, pr = E.PR, sha = E.HEAD_SHA;
  if (mode === 'policy') {
    if (E.EVENT_ACTION === 'synchronize') await gh(`/repos/${repo}/issues/${pr}/labels/jim-approved`, { method: 'DELETE', ok404: true }); // ny commit → godkendelsen udløber
    const files = (await all(`/repos/${repo}/pulls/${pr}/files`)).flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
    const labels = (await gh(`/repos/${repo}/issues/${pr}/labels`)).map((l) => l.name);
    const events = labels.includes('jim-approved') ? await all(`/repos/${repo}/issues/${pr}/events`) : [];
    const s = policyState({ files, labels, approved: approvalValid(labels, events, E.JIM_LOGIN) });
    await setStatus(repo, sha, CTX.policy, s, E.RUN_URL); console.log(CTX.policy, s.state, s.description);
    if (s.state !== 'success') process.exitCode = 1;
  } else if (mode === 'prompt') {
    const files = readFileSync('pr-files.txt', 'utf8').split('\n').filter(Boolean);
    process.stdout.write(buildPrompt(readFileSync('.github/codex/review-prompt.md', 'utf8'), { pr, headSha: sha, baseSha: E.BASE_SHA, title: E.PR_TITLE, body: E.PR_BODY, labels: JSON.parse(E.PR_LABELS || '[]'), files }));
  } else if (mode === 'verdict') {
    let bad = false;
    if (E.TESTS_RESULT && E.TESTS_RESULT !== 'skipped') { const t = testsState(E.TESTS_RESULT); await setStatus(repo, sha, CTX.test, t, E.RUN_URL); console.log(CTX.test, t.state, t.description); bad = t.state !== 'success'; }
    if (E.REVIEW_RESULT === 'skipped') { // draft (eller label-hændelse): reviewet er ikke kørt for denne commit
      if (E.DRAFT === 'true') await setStatus(repo, sha, CTX.review, { state: 'pending', description: 'Draft – review starter ved "klar til review"' }, E.RUN_URL);
      if (bad) process.exitCode = 1; return; }
    const res = E.REVIEW_RESULT !== 'success' ? { state: 'failure', description: `Codex-kørslen endte som "${E.REVIEW_RESULT}" (fejl/timeout/afbrudt)`, review: null } : parseReview(E.CODEX_OUT, sha);
    if (res.review || E.REVIEW_RESULT !== 'success') await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: { body: formatComment(res, sha, E.RUN_URL) } });
    await setStatus(repo, sha, CTX.review, res, E.RUN_URL); console.log(CTX.review, res.state, res.description);
    if (E.GITHUB_STEP_SUMMARY) appendFileSync(E.GITHUB_STEP_SUMMARY, formatComment(res, sha, E.RUN_URL));
    if (res.state !== 'success' || bad) process.exitCode = 1;
  } else throw new Error('ukendt tilstand: ' + mode);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv[2]).catch((e) => { console.error(e.message); process.exit(1); });
