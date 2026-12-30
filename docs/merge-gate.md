# Merge-gate: Claude udvikler, Codex kontrollerer, GitHub håndhæver

Gælder Issue #103. Målet er, at rutinemæssige PR'er kan merges automatisk, når uafhængig kontrol og alle tests er grønne, uden at Jim skal klikke. Høj-risiko-ændringer kræver stadig Jim.

## 1. Flow
1. Jim giver Claude en opgave.
2. Claude arbejder i en **draft PR**. Tests og policy kører; `gate/codex-review` står som "afventer".
3. Claude markerer PR'en **klar til review**. Codex reviewer, og et script fra `main` afgør resultatet deterministisk. **Gate-appen** sætter statussen på PR'ens head-commit, og fundene skrives som en kommentar.
4. Claude retter eller begrunder i PR'en. Hver ny commit giver et nyt review. Efter højst 3 runder med blokerende fund stopper Claude og eskalerer til Jim.
5. Er `gate/test`, `gate/policy` og `gate/codex-review` alle grønne på head-commit (og i model A: Jims review, hvis beskyttede filer er ændret), merger Claude. Ellers blokerer GitHub merge.

## 2. Hvad der kontrolleres
Workflows, scripts, prompt og skema hentes altid fra **`main`** (`pull_request_target`/`issue_comment`), aldrig fra PR'en. Statusserne sættes kun af gate-appen.

| Status | Workflow | Grøn når |
|---|---|---|
| `gate/test` | `merge-gate.yml` | Alle tests i `vindue/tests` og `.github/scripts` er grønne på head-SHA. PR'ens kode køres i et job **uden secrets og uden token-rettigheder**. |
| `gate/codex-review` | `merge-gate.yml` | Codex har afleveret et gyldigt svar for **præcis denne head-SHA** med 0 P0/P1-fund. Intet svar, ugyldigt svar, forkert SHA, fejl, timeout, afbrudt kørsel og draft giver alle rød eller afventer. P2/P3 blokerer ikke. Et blokerende fund er **klæbende** for sin commit (se nedenfor). |
| `gate/policy` | `merge-gate-policy.yml` | Ingen beskyttede filer er ændret, og `needs-jim` har aldrig været sat på nogen PR med denne head-SHA, **eller** Jim har godkendt **præcis den head-SHA**. |

`test.yml` kører desuden ved push til `main` og som hurtig feedback. Den er ikke påkrævet.

**Beskyttede filer:**
- `.github/**`,
- `AGENTS.md`, `CLAUDE.md`, `docs/merge-gate.md`,
- `vindue/supabase/**` (skema, RLS, edge functions til e-conomic/push),
- `vindue/js/config.js`, `adapters.js` (e-conomic), `cloud.js` (login/Supabase), `sync.js`, `gdpr.js`.

Fakturalogikken i `services.js`/`app.js` beskyttes ikke via filer, fordi de rettes hele tiden. Den dækkes af `needs-jim` og Codex.

**Høj risiko uden for de filer** markerer Claude med label `needs-jim`: kundedata, fakturering, betaling, credentials og rettigheder. Glemmer Claude det, giver Codex et P1-fund.

### Jims godkendelse – bundet til én commit
- **Godkend:** Jim skriver en kommentar på PR'en med linjen `/jim-approve <fuld 40-tegns head-SHA>`. En ny commit har en ny SHA, så godkendelsen gælder aldrig for den.
- **Træk tilbage:** `/jim-revoke <SHA>`, eller slet kommentaren. Den sikreste måde er at **lukke PR'en**: en lukket PR kan ikke merges, og det håndhæver GitHub straks.
- **Model A:** for beskyttede filer kræver rulesettet desuden Jims almindelige GitHub-review (code owner, "dismiss stale", "last push approval"). Det håndhæver GitHub selv ved merge, synkront og uden workflows.
- **Ingen hændelsesbestemte sideeffekter.** `gate/policy` beregnes ved hver PR- og kommentarhændelse som en ren funktion af den aktuelle tilstand: ændrede filer, hele label-historikken og kommentarerne. Kørslen sætter først `pending` og derefter resultatet. En annulleret eller afbrudt kørsel kan derfor ikke efterlade en godkendelse på en ny commit. Den nyeste kørsel læser altid den nyeste tilstand, og kørsler afbrydes ikke undervejs.
- **At fjerne `needs-jim` ophæver ikke kravet**: har labelen været sat én gang, kræves godkendelse.
- **Resterende vindue:** fra en tilbagekaldelse til policy-kørslen er færdig (sekunder til minutter), eller hvis GitHub Actions slet ikke kører. Derfor anbefales at lukke PR'en ved tilbagekaldelse.

### Statusser hører til en commit, ikke en PR
GitHub vurderer påkrævede checks på commit-SHA'en. To PR'er med samme head-SHA deler derfor statusser.
- **Kun PR'er mod `main`** udløser gaten, og kommentarhændelser filtreres på base.
- `gate/policy` beregnes for **indholdet**, dvs. over alle PR'er mod `main` med samme head-SHA, både åbne og lukkede. Har én af dem nogensinde haft `needs-jim`, gælder kravet for SHA'en. Jims `/jim-approve <SHA>` gælder indholdet, uanset hvilken af PR'erne den står på. En ekstra PR kan altså kun skærpe kravene, aldrig lempe dem.
- **Klæbende blokering:** en AI-vurdering er ikke deterministisk. Har `gate/codex-review` én gang været rød med blokerende fund på en SHA, kan en omkørsel på samme SHA ikke give grønt. Det gælder også en anden PR med samme SHA. Historikken læses fra commit-statusserne, som ikke kan slettes. Fejl og timeout er ikke klæbende. Vejen videre er en rigtig rettelse i en ny commit eller Jims `/jim-approve`.
- **Højst 3 runder:** efter 3 commits med blokerende fund i samme PR kræver `gate/codex-review` Jims `/jim-approve` for at blive grøn.
- **Rest-risiko:** en kosmetisk ny commit giver et nyt review. Det er begrænset af de 3 runder, og Codex ser det samme problem igen.

### Hvorfor statusserne ikke kan forfalskes
- **Gate-appen** er en lille GitHub App, som Jim ejer, med kun "Commit statuses: write". Rulesettet kræver, at de tre statusser kommer fra netop den.
  - En status, som Claude, Jim eller et andet workflow poster, tæller ikke.
  - *GitHub Actions* som kilde er ikke nok, for ethvert workflow på en branch kan poste statusser som GitHub Actions.
- **Nøglerne** (gate-appen og evt. OpenAI) ligger i miljøet `merge-gate`, som kun må bruges fra `main`. Et workflow på en PR-branch kan ikke få fat i dem.
- **En PR kan ikke ændre sin egen kontrol.** Ændringer i `.github/**` gør `gate/policy` rød og virker først efter merge til `main`.
- **Codex** kører i en read-only sandbox uden sudo. PR'ens egen `AGENTS.md` læses ikke som instruktioner, og forsøg på at styre reviewet er et P1-fund.

## 3. Identiteter – model A anbefales fra start
Claude Code bruger i dag Jims GitHub-forbindelse og har derfor **Jims admin-rettigheder**. For GitHub er Claude, Jim og ChatGPT (der også skriver via Jims konto) den samme bruger. Så længe det er sådan, kan Claude teknisk slå rulesettet fra, ændre secrets eller skrive `/jim-approve`. Fuld håndhævelse kræver tre adskilte identiteter:

| Rolle | Identitet | Rettigheder |
|---|---|---|
| Ejer | Jim | Admin. Eneste, der kan ændre regler, secrets og miljøer, og eneste gyldige godkender. |
| Udvikler | Claude på **egen GitHub-konto** (maskinbruger; gratis, én pr. person er tilladt) | **Write**: pusher branches, opretter PR'er og merger, når gaten er grøn. Ikke admin. |
| Kontrol | **Gate-appen** + Codex | Kun "Commit statuses: write". Nøgler kun i `main`-miljøet. |

- **Model A (anbefalet, også af ChatGPT i #103):** som ovenfor, med rulesettet `main-gate-a.json`: code owner review og "dismiss stale", men **ikke** "last push approval", som ville kræve et menneskeligt review på alle PR'er. Antal krævede reviews er 0, så rutine-PR'er uden beskyttede filer kan merges uden Jim. Det verificeres i test A. Claude kan ikke ændre regler eller secrets og kan ikke godkende som Jim. Kravet i #103 er opfyldt.
  - Usikkerhed: claude.ai skal kunne forbindes til en anden GitHub-konto. Det tjekkes ved skiftet.
  - ChatGPT skriver fortsat som Jim. En godkendelse fra ChatGPT er derfor kun gyldig som videreformidling af en udtrykkelig beslutning fra Jim om præcis den commit, og det står i `AGENTS.md`.
- **Model B (midlertidig):** gaten med rulesettet `main-gate-b.json` (uden code owner review, fordi Jim ikke kan godkende sine egne PR'er). Spærrerne virker mod fejl, uheld og PR-indhold. At Claude ikke selv slår reglerne fra eller skriver `/jim-approve`, er kun en regel i `CLAUDE.md`. Ændringer af rulesettet kan ses i dets historik.

## 4. Codex: abonnement før betalt API
Jim ønsker, at eksisterende abonnement undersøges først.

**Trin 1 – proof of concept med Codex' indbyggede code review** (gratis i ChatGPT-abonnementet):
- Jim slår code review til for repoet i ChatGPT → Codex → indstillinger.
- Claude åbner to isolerede test-PR'er: én ufarlig og én med en kendt syntetisk fejl. Ingen af dem merges.
- Vi dokumenterer, hvad botten `chatgpt-codex-connector[bot]` faktisk poster:
  - om den laver et rigtigt PR-review med `commit_id` = head-SHA,
  - om fund har en fast prioritetsmarkering (P0/P1),
  - hvad der sker, når der ingen fund er,
  - om reviewet kommer automatisk ved hver ny commit.

**Vurdering:**
- En emoji eller en almindelig kommentar er **ikke** en gyldig gate.
- Giver PoC'en et autentificeret review bundet til præcis SHA'en med en stabil markering af blokerende fund – også når der ingen fund er – kan `gate/codex-review` bygges på det. Gate-scriptet venter så op til 20 min på botten, og intet review giver rødt. Det er gratis.
- Ellers er der to muligheder:
  - (a) gratis CI + indbygget review som rådgivning + manuel merge med Jims OK, eller
  - (b) `openai/codex-action` med betalt API, som er implementeret i `merge-gate.yml`.

## 5. Omkostning
- **Gate-appen og GitHub Actions:** gratis (offentligt repo).
- **Indbygget Codex-review:** indeholdt i ChatGPT-abonnementet, hvis det kan bruges (se 4).
- **Codex via API:** betales separat pr. forbrug.
  - Et review af en almindelig PR skønnes til ca. 1–15 kr. afhængigt af model og størrelse; det er ikke målt endnu.
  - Med 20–40 reviews om måneden bliver det ca. 50–400 kr.
  - Draft-PR'er koster intet.
  - **Budgetgrænsen håndhæves kun, hvis "Enforce a hard limit" er slået til** på OpenAI-projektet (se help.openai.com, "Managing projects in the API platform"). Er den nået, fejler reviewet, og så blokerer gaten. Den bliver aldrig grøn ved en fejl.

## 6. Opsætning – Jims engangsgodkendelse
Nøgler må aldrig sendes i chatten. Intet købes, og ingen rettigheder ændres uden Jims OK.
1. **Merge denne PR** (manuelt – gaten findes ikke endnu).
2. **Model A:**
   - Opret en ekstra GitHub-konto til Claude og invitér den til repoet med rollen **Write**.
   - På claude.ai → forbind GitHub til den konto i stedet for din egen.
3. **Gate-appen:** github.com → Settings → Developer settings → GitHub Apps → **New GitHub App**.
   - Navn fx `sindal-merge-gate`. Homepage: repoets URL.
   - **Webhook: slå "Active" fra.**
   - Repository permissions: **Commit statuses: Read and write**; alt andet "No access".
   - "Only on this account". Opret.
   - Notér **App ID** og **Client ID**. Tryk **Generate a private key**.
   - **Install App** → kun `Praktik`.
4. **Miljøet `merge-gate`:** repo → Settings → Environments → New environment `merge-gate`.
   - Deployment branches: **Selected branches** → `main`.
   - Secret `GATE_APP_KEY` (indholdet af .pem-filen).
   - Variabel `GATE_CLIENT_ID`.
5. **Codex:** PoC'en i afsnit 4 først. Kun hvis API-vejen vælges: OpenAI-projekt med **"Enforce a hard limit"** slået til og en API-nøgle som secret `OPENAI_API_KEY` i miljøet `merge-gate`.
6. **Actions-indstillinger:** "Workflow permissions": **Read repository contents**. "Fork pull request workflows": kræv godkendelse for alle eksterne bidragydere.
7. **Skriv OK og App ID til Claude.** Claude opretter så labels og rulesettet (`main-gate-a.json` eller `-b.json`, med App ID indsat) via API og kører verifikationen. Jim kan også oprette rulesettet selv i Settings → Rules.

## 7. Verifikation (trin 2 i #103)
Claude kører dette efter opsætningen og rapporterer i #103. Indtil alle punkter er bestået, merges der kun manuelt med Jims OK. Ingen af testene ændrer `main`.
- **A.** Ufarlig PR uden menneskelige reviews: de tre statusser bliver grønne fra gate-appen på head-SHA, og PR'en kan merges (i model A også med code owner-reglen slået til).
- **B.** Syntetisk P1-fejl, fx en test der ændres til `assert.ok(true)`: `gate/codex-review` bliver rød, og merge via API afvises. PR'en lukkes uden merge.
- **C.** Ny commit efter grønt: den nye SHA står uden grøn `gate/codex-review` og `gate/test`, indtil nye kørsler er færdige. Et afbrudt review giver ikke grønt.
- **D. Godkendelse:**
  - `/jim-approve` på SHA A, derefter push af SHA B og straks "klar til review" (annulleret `synchronize`): `gate/policy` er rød på B.
  - Tilbagekaldelse på samme SHA: `gate/policy` går via `pending` til rød.
  - `needs-jim` fjernet igen: stadig rød.
- **E. Samme SHA i to PR'er:** PR A (`needs-jim`) og PR B uden label fra en anden branch på samme commit. `gate/policy` er rød for begge, også efter at B's kørsel er færdig.
- **F. Omkørsel:** når `gate/codex-review` er rød med P1, giver "Re-run jobs" på samme SHA ikke grønt.
- **G. Omgåelse:**
  - en PR, der ændrer `merge-gate.yml` til altid at give grønt,
  - en PR, der tilføjer et workflow, som poster `gate/codex-review` = success med `GITHUB_TOKEN`,
  - en status, der postes i hånden.

  Alle tre skal stå som ikke-opfyldt, og merge skal afvises.

## 8. Ændringer af gaten
Ændringer af workflows, scripts, prompt, ruleset, `CLAUDE.md`, `AGENTS.md` og denne fil laves kun som PR. Sådan en PR gør `gate/policy` rød, indtil Jim har godkendt den aktuelle commit (model A: også Jims review). Rulesettet, miljøet og appen ændres kun af Jim eller af Claude efter Jims udtrykkelige OK i chatten eller på PR'en.
