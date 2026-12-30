// Merge-gate (se docs/merge-gate.md). Kører i pull_request_target fra main – aldrig PR'ens egen version af denne fil.
// Rene funktioner øverst (testes i gate.test.mjs), CLI nederst: node gate.mjs policy|prompt|verdict
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Filer, der kun må ændres med Jims udtrykkelige godkendelse af den aktuelle commit (`/jim-approve <sha>`). */
export const PROTECTED = [/^\.github\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^docs\/merge-gate\.md$/, /^vindue\/supabase\//, /^vindue\/js\/(config|adapters|cloud|sync|gdpr)\.js$/];
export const protectedHits = (files) => files.filter((f) => PROTECTED.some((re) => re.test(f)));
export const BLOCKING = new Set(['P0', 'P1']);
const PRIOS = new Set(['P0', 'P1', 'P2', 'P3']);
const cut = (s, n = 140) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Jims godkendelse er bundet til én commit: en kommentar fra Jims login med `/jim-approve <fuld head-SHA>`.
 *  `/jim-revoke <SHA>` (eller at slette kommentaren) trækker den tilbage. Ren funktion af den aktuelle tilstand –
 *  ingen hændelsesbestemte sideeffekter, så den kørsel, der kører sidst, altid beregner det rigtige. */
export function approvalFor(comments, jimLogin, headSha) {
  if (!jimLogin || !/^[0-9a-f]{40}$/.test(String(headSha))) return false;
  let ok = false;
  for (const c of comments) { // i oprettelsesrækkefølge
    if (String(c.user?.login).toLowerCase() !== String(jimLogin).toLowerCase()) continue;
    for (const m of String(c.body || '').matchAll(/^\s*\/jim-(approve|revoke)\s+([0-9a-f]{40})\b/gm)) if (m[2] === headSha) ok = m[1] === 'approve';
  }
  return ok;
}
/** needs-jim gælder, hvis labelen er på PR'en nu ELLER nogensinde har været det – at fjerne labelen ophæver ikke kravet. */
export const needsJimEver = (labels, events) => labels.includes('needs-jim') || events.some((e) => e.event === 'labeled' && e.label?.name === 'needs-jim');

/** Statusser hører til en commit, ikke en PR. Derfor beregnes policy for INDHOLDET (head-SHA) over alle PR'er mod main
 *  med den head-SHA – åbne og lukkede: kravet er foreningsmængden (har én af dem nogensinde haft needs-jim, gælder det),
 *  og Jims godkendelse af SHA'en tæller fra enhver af dem (den gælder præcis det indhold). En ekstra PR kan altså kun
 *  skærpe kravene, aldrig lempe dem. */
export function policyForSha({ files, prs, jimLogin, sha }) {
  const needsJim = prs.some((p) => needsJimEver(p.labels, p.events));
  const approved = approvalFor(prs.flatMap((p) => p.comments), jimLogin, sha);
  return policyState({ files, needsJim, approved });
}

export function policyState({ files, needsJim, approved }) {
  const hits = protectedHits(files);
  if (!hits.length && !needsJim) return { state: 'success', description: 'Ingen beskyttede filer' };
  if (approved) return { state: 'success', description: cut('Godkendt af Jim for denne commit: ' + (hits.join(', ') || 'needs-jim')) };
  return { state: 'failure', description: cut(`Kræver Jim (/jim-approve <sha>): ${needsJim ? 'needs-jim ' : ''}${hits.slice(0, 4).join(', ')}${hits.length > 4 ? ' …' : ''}`.trim()) };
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

/** Et blokerende Codex-fund er "klæbende" for sin commit: at køre reviewet om (samme SHA) kan ikke gøre den grøn,
 *  for en AI-vurdering er ikke deterministisk. Historikken læses fra commit-statusserne, som ikke kan slettes.
 *  Efter 3 blokerede runder (commits) i samme PR kræves Jims /jim-approve for at gå videre. */
export const STICKY = /^(\d+ blokerende fund|Codex blokerer)/;
export const MAX_ROUNDS = 3;
export function reviewGate(res, { blockedThisSha = false, blockedRounds = 0, approved = false }) {
  if (res.state !== 'success') {
    if (STICKY.test(res.description) && blockedRounds + 1 >= MAX_ROUNDS) return { ...res, description: cut(`${res.description} · runde ${blockedRounds + 1}/${MAX_ROUNDS}: stop og eskalér til Jim`) };
    return res;
  }
  if (approved) return { ...res, description: cut('Godkendt af Jim for denne commit · ' + res.description) };
  if (blockedThisSha) return { ...res, state: 'failure', description: 'Tidligere blokerende fund på denne commit – ret med en ny commit (eller Jims /jim-approve)' };
  if (blockedRounds >= MAX_ROUNDS) return { ...res, state: 'failure', description: `${blockedRounds} blokerede runder i PR'en – kræver Jims /jim-approve <sha>` };
  return res;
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
/** Alle PR'er mod main med samme head-SHA (åbne via listen, lukkede via commit-opslaget) – med labels, events og kommentarer. */
async function samePrs(repo, main, p) {
  const same = new Map([[p.number, p]]); const head = p.head.sha;
  for (const x of await all(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(main)}`)) if (x.head.sha === head) same.set(x.number, x);
  for (const x of await all(`/repos/${repo}/commits/${head}/pulls`)) if (x.head?.sha === head && x.base?.ref === main) same.set(x.number, x);
  const out = []; for (const n of same.keys()) out.push({ number: n, labels: (await gh(`/repos/${repo}/issues/${n}/labels`)).map((l) => l.name), events: await all(`/repos/${repo}/issues/${n}/events`), comments: await all(`/repos/${repo}/issues/${n}/comments`) });
  return out;
}
const blockedOn = async (repo, sha) => (await all(`/repos/${repo}/commits/${sha}/statuses`)).some((x) => x.context === CTX.review && x.state === 'failure' && STICKY.test(x.description || ''));
const setStatus = (repo, sha, context, s, url) => { if (!process.env.STATUS_TOKEN) throw new Error('STATUS_TOKEN mangler (gate-appen er ikke sat op)');
  return gh(`/repos/${repo}/statuses/${sha}`, { method: 'POST', token: process.env.STATUS_TOKEN, body: { state: s.state, context, description: cut(s.description), target_url: url } }); };
/** Resultatet af tests-jobbet → status. Kun "success" er grøn. */
export const testsState = (result) => (result === 'success' ? { state: 'success', description: 'Alle tests grønne' } : { state: 'failure', description: `Tests: ${result || 'intet resultat'}` });

async function main(mode) {
  const E = process.env; const repo = E.REPO, pr = E.PR, sha = E.HEAD_SHA;
  if (mode === 'policy') {
    // Kører ved alle PR- og kommentarhændelser. Head-SHA hentes altid frisk (kommentarhændelser kender den ikke).
    const main = (await gh(`/repos/${repo}`)).default_branch;
    const p = await gh(`/repos/${repo}/pulls/${pr}`);
    if (p.state !== 'open' || p.head.repo?.full_name !== repo || p.base.ref !== main) { console.log('springes over (lukket, fork eller ikke mod ' + main + ')'); return; }
    const head = p.head.sha;
    await setStatus(repo, head, CTX.policy, { state: 'pending', description: 'Kontrollerer …' }, E.RUN_URL); // fail-closed: gammelt grønt ophæves først
    const files = (await all(`/repos/${repo}/pulls/${pr}/files`)).flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
    const prs = await samePrs(repo, main, p); if (prs.length > 1) console.log('samme head-SHA i PR', prs.map((x) => x.number).join(', '));
    const s = policyForSha({ files, prs, jimLogin: E.JIM_LOGIN, sha: head });
    await setStatus(repo, head, CTX.policy, s, E.RUN_URL); console.log(CTX.policy, head.slice(0, 7), s.state, s.description);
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
    const raw = E.REVIEW_RESULT !== 'success' ? { state: 'failure', description: `Codex-kørslen endte som "${E.REVIEW_RESULT}" (fejl/timeout/afbrudt)`, review: null } : parseReview(E.CODEX_OUT, sha);
    const main = (await gh(`/repos/${repo}`)).default_branch; const p = await gh(`/repos/${repo}/pulls/${pr}`);
    const shas = [...new Set((await all(`/repos/${repo}/pulls/${pr}/commits`)).map((c) => c.sha))].filter((x) => x !== sha);
    let blockedRounds = 0; for (const x of shas) if (await blockedOn(repo, x)) blockedRounds++;
    const res = reviewGate(raw, { blockedThisSha: await blockedOn(repo, sha), blockedRounds, approved: approvalFor((await samePrs(repo, main, p)).flatMap((x) => x.comments), E.JIM_LOGIN, sha) });
    if (res.review || E.REVIEW_RESULT !== 'success') await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: { body: formatComment(res, sha, E.RUN_URL) } });
    await setStatus(repo, sha, CTX.review, res, E.RUN_URL); console.log(CTX.review, res.state, res.description);
    if (E.GITHUB_STEP_SUMMARY) appendFileSync(E.GITHUB_STEP_SUMMARY, formatComment(res, sha, E.RUN_URL));
    if (res.state !== 'success' || bad) process.exitCode = 1;
  } else throw new Error('ukendt tilstand: ' + mode);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv[2]).catch((e) => { console.error(e.message); process.exit(1); });
