// Merge-gate (se docs/merge-gate.md). Kører i pull_request_target fra main – aldrig PR'ens egen version af denne fil.
// Rene funktioner øverst (testes i gate.test.mjs), CLI nederst: node gate.mjs policy|prompt|verdict
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Filer, der kun må ændres med Jims godkendelse af den aktuelle commit. Samme liste står i .github/CODEOWNERS,
 *  så GitHub selv kræver Jims review ved merge (model A); gate/policy kontrollerer det samme som ekstra sikring. */
export const PROTECTED = [/^\.github\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^docs\/merge-gate\.md$/, /^vindue\/supabase\//, /^vindue\/js\/(config|adapters|cloud|sync|gdpr)\.js$/];
export const protectedHits = (files) => files.filter((f) => PROTECTED.some((re) => re.test(f)));
export const CTX = { test: 'gate/test', policy: 'gate/policy', review: 'gate/codex-review' };
export const BLOCKING = new Set(['P0', 'P1']);
const PRIOS = new Set(['P0', 'P1', 'P2', 'P3']);
const cut = (s, n = 140) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Jims godkendelse = hans eget GitHub-review ("Approve") på PR'en, afgivet på PRÆCIS head-SHA'en (review.commit_id).
 *  GitHub binder reviewet til commit'en, og et afgivet review kan ikke slettes eller få ændret sin tilstand.
 *  Jims seneste afgørende review på PR'en tæller: "Request changes" eller en afvisning (dismiss) trækker tilbage,
 *  almindelige kommentar-reviews ændrer intet. Reviews hentes fra GitHub i kronologisk rækkefølge. */
export function jimApproved(reviews, jimLogin, headSha) {
  if (!jimLogin || !/^[0-9a-f]{40}$/.test(String(headSha))) return false;
  const mine = reviews.filter((r) => String(r.user?.login).toLowerCase() === String(jimLogin).toLowerCase() && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state));
  const last = mine[mine.length - 1];
  return !!last && last.state === 'APPROVED' && last.commit_id === headSha;
}
/** needs-jim gælder, hvis labelen er på PR'en nu ELLER nogensinde har været det – at fjerne labelen ophæver ikke kravet. */
export const needsJimEver = (labels, events) => labels.includes('needs-jim') || events.some((e) => e.event === 'labeled' && e.label?.name === 'needs-jim');

/** gate/policy for én åben PR. Statusser hører til en commit, ikke en PR – derfor må en head-SHA kun bruges af én PR
 *  mod main (åben eller lukket): så kan en anden PR med samme commit hverken lempe kravene eller ændre statussen. */
export function policyState({ files, needsJim, approved, dupes = [] }) {
  if (dupes.length) return { state: 'failure', description: cut(`Samme commit er også head i PR #${dupes.join(', #')} – lav en ny commit`) };
  const hits = protectedHits(files);
  if (!hits.length && !needsJim) return { state: 'success', description: 'Ingen beskyttede filer eller needs-jim' };
  if (approved) return { state: 'success', description: cut('Jim har godkendt denne commit: ' + (hits.join(', ') || 'needs-jim')) };
  return { state: 'failure', description: cut(`Kræver Jims godkendelse (Approve) af denne commit: ${needsJim ? 'needs-jim ' : ''}${hits.slice(0, 4).join(', ')}${hits.length > 4 ? ' …' : ''}`.trim()) };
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

/** Et blokerende Codex-fund er "klæbende" for sin commit: at køre reviewet om (samme SHA, også fra en anden PR) kan
 *  ikke gøre den grøn, for en AI-vurdering er ikke deterministisk. Historikken læses fra commit-statusserne, som ikke
 *  kan slettes, og kun statusser fra gate-appen tæller. Kørsler for samme SHA serialiseres i merge-gate.yml, så
 *  historik-læsning og status-skrivning ikke kan overhale hinanden. Fejl og timeout er ikke klæbende. */
export const STICKY = /^(\d+ blokerende fund|Codex blokerer)/;
export const stickyBlocked = (statuses, appLogin) => statuses.some((x) => x.context === CTX.review && x.state === 'failure' && STICKY.test(x.description || '') && (!appLogin || x.creator?.login === appLogin));
export function reviewGate(res, { blockedThisSha = false }) {
  if (res.state !== 'success') return res;
  if (blockedThisSha) return { ...res, state: 'failure', description: 'Tidligere blokerende fund på denne commit – ret med en ny commit' };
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
async function gh(path, { method = 'GET', body, ok404 = false, token = process.env.GITHUB_TOKEN } = {}) {
  const res = await fetch(`https://api.github.com${path}`, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (ok404 && res.status === 404) return null;
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}
async function all(path) { const out = []; for (let p = 1; p < 50; p++) { const x = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${p}`); out.push(...x); if (x.length < 100) break; } return out; }
// Statusser sættes KUN med gate-appens token (rulesettet kræver netop den app som kilde).
/** Status sættes med op til 3 forsøg ved netværks-/serverfejl. Lykkes det ikke, fejler kørslen – og den "pending",
 *  start-jobbet satte, bliver stående (fail-closed). */
async function setStatus(repo, sha, context, s, url) {
  if (!process.env.STATUS_TOKEN) throw new Error('STATUS_TOKEN mangler (gate-appen er ikke sat op)');
  for (let i = 1; ; i++) {
    try { return await gh(`/repos/${repo}/statuses/${sha}`, { method: 'POST', token: process.env.STATUS_TOKEN, body: { state: s.state, context, description: cut(s.description), target_url: url } }); }
    catch (e) { if (i >= 3 || / 4\d\d /.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 1000 * 2 ** i)); }
  }
}
/** Resultatet af tests-jobbet → status. Kun "success" er grøn. */
export const testsState = (result) => (result === 'success' ? { state: 'success', description: 'Alle tests grønne' } : { state: 'failure', description: `Tests: ${result || 'intet resultat'}` });

export async function main(mode) {
  const E = process.env; const repo = E.REPO, pr = E.PR, sha = E.HEAD_SHA;
  if (mode === 'policy') {
    // Genberegner gate/policy for ALLE åbne PR'er mod main ved hver hændelse (én fælles kø, ingen afbrydelse undervejs):
    // resultatet er en ren funktion af den aktuelle tilstand, så den nyeste kørsel altid skriver det rigtige,
    // og en afløst ventende kørsel mister intet.
    const main = (await gh(`/repos/${repo}`)).default_branch;
    const prs = await all(`/repos/${repo}/pulls?state=all&base=${encodeURIComponent(main)}`);
    for (const p of prs.filter((x) => x.state === 'open' && x.head.repo?.full_name === repo)) {
      const head = p.head.sha; const n = p.number;
      await setStatus(repo, head, CTX.policy, { state: 'pending', description: 'Kontrollerer …' }, E.RUN_URL); // fail-closed: gammelt grønt ophæves først
      const files = (await all(`/repos/${repo}/pulls/${n}/files`)).flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
      const labels = (await gh(`/repos/${repo}/issues/${n}/labels`)).map((l) => l.name);
      const s = policyState({ files, needsJim: needsJimEver(labels, await all(`/repos/${repo}/issues/${n}/events`)),
        approved: jimApproved(await all(`/repos/${repo}/pulls/${n}/reviews`), E.JIM_LOGIN, head),
        dupes: prs.filter((x) => x.number !== n && x.head.sha === head).map((x) => x.number) });
      await setStatus(repo, head, CTX.policy, s, E.RUN_URL); console.log(`#${n}`, CTX.policy, head.slice(0, 7), s.state, s.description);
    }
  } else if (mode === 'start') {
    // Første job for en commit: et gammelt resultat på samme SHA ophæves, før tests og review kører. Fejler eller afbrydes
    // noget senere, står statusserne som "pending" – aldrig som et gammelt grønt.
    await setStatus(repo, sha, CTX.test, { state: 'pending', description: 'Tests kører …' }, E.RUN_URL);
    await setStatus(repo, sha, CTX.review, { state: 'pending', description: E.DRAFT === 'true' ? 'Draft – review starter ved "klar til review"' : 'Codex reviewer …' }, E.RUN_URL);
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
    const res = reviewGate(raw, { blockedThisSha: stickyBlocked(await all(`/repos/${repo}/commits/${sha}/statuses`), E.APP_LOGIN) });
    // Afgørelsen skrives FØRST – kommentar og opsummering er pæne at have, men må aldrig kunne forhindre en rød status.
    await setStatus(repo, sha, CTX.review, res, E.RUN_URL); console.log(CTX.review, res.state, res.description);
    try { if (res.review || E.REVIEW_RESULT !== 'success') await gh(`/repos/${repo}/issues/${pr}/comments`, { method: 'POST', body: { body: formatComment(res, sha, E.RUN_URL) } }); }
    catch (e) { console.log(`::warning::Kommentaren kunne ikke skrives (statussen er sat): ${e.message.slice(0, 200)}`); }
    try { if (E.GITHUB_STEP_SUMMARY) appendFileSync(E.GITHUB_STEP_SUMMARY, formatComment(res, sha, E.RUN_URL)); } catch { /* kun opsummering */ }
    if (res.state !== 'success' || bad) process.exitCode = 1;
  } else throw new Error('ukendt tilstand: ' + mode);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv[2]).catch((e) => { console.error(e.message); process.exit(1); });
