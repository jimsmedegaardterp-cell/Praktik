# Merge-gate: Claude udvikler, Codex kontrollerer, GitHub håndhæver

Gælder Issue #103. Målet er, at rutinemæssige PR'er kan merges automatisk, når uafhængig kontrol og alle tests er grønne, uden at Jim skal klikke. Høj-risiko-ændringer kræver stadig Jim.

**Princip:** brug GitHubs egne mekanismer, hvor de giver reel håndhævelse (rulesets, code owners, reviews bundet til en commit). Egen kode kun til det, GitHub ikke kan: tests, Codex-review og `needs-jim`.

## 1. Flow
1. Jim giver Claude en opgave.
2. Claude arbejder i en **draft PR**. Tests og policy kører; `gate/codex-review` står som "afventer".
3. Claude markerer PR'en **klar til review**. Codex reviewer, og et script fra `main` afgør resultatet deterministisk. **Gate-appen** sætter statussen på PR'ens head-commit, og fundene skrives som en kommentar.
4. Claude retter eller begrunder i PR'en og afstemmer med ChatGPT i PR-tråden. Hver ny commit giver et nyt review. Efter højst 3 runder med blokerende fund stopper Claude og eskalerer (`[JIM]`).
5. Er `gate/test`, `gate/policy` og `gate/codex-review` grønne på head-commit, og har Jim godkendt, hvor det kræves, merger Claude. Ellers afviser GitHub merge.

## 2. Hvad der kontrolleres
Workflows, scripts, prompt og skema hentes altid fra **`main`** (`pull_request_target`/`workflow_run`), aldrig fra PR'en. Statusserne sættes kun af gate-appen.

| Krav | Håndhæves af | Opfyldt når |
|---|---|---|
| `gate/test` | `merge-gate.yml` | Alle tests i `vindue/tests` og `.github/scripts` er grønne på head-SHA, og RLS-testen (`vindue/supabase/test/run.sh`, isoleret PostgreSQL på runneren) består. Trinnet er obligatorisk: mangler scriptet, eller fejler det, er `gate/test` rød. PR'ens kode køres i et job **uden secrets og uden token-rettigheder**. |
| `gate/codex-review` | `merge-gate.yml` | Codex har afleveret et gyldigt svar for **præcis denne head-SHA** med 0 P0/P1-fund. Intet svar, ugyldigt svar, forkert SHA, fejl, timeout, afbrudt kørsel og draft giver rød eller afventer. P2/P3 blokerer ikke. Et blokerende fund er **klæbende** for sin commit. |
| `gate/policy` | `merge-gate-policy.yml` | Head-SHA'en er ikke head i nogen anden PR mod `main`, **og** enten er hverken beskyttede filer ændret eller `needs-jim` nogensinde sat, eller Jim har godkendt **præcis den head-SHA** (se nedenfor). |
| Code owner review | GitHub (ruleset + `CODEOWNERS`) | Ændres en beskyttet fil, kræver GitHub selv Jims godkendelse. Reviews afvises automatisk ved en ny commit ("dismiss stale"). |

`test.yml` kører desuden ved push til `main` og som hurtig feedback. Den er ikke påkrævet.

**Beskyttede filer** (`CODEOWNERS` og `PROTECTED` i `gate.mjs`; en test sikrer, at de stemmer overens):
- `.github/**`,
- `AGENTS.md`, `CLAUDE.md`, `docs/merge-gate.md`,
- `vindue/supabase/**` (skema, RLS, edge functions til e-conomic/push),
- `vindue/js/config.js`, `adapters.js` (e-conomic), `cloud.js` (login/Supabase), `sync.js`, `gdpr.js`.

**Høj risiko uden for de filer** (kundedata, fakturering, betaling, credentials, rettigheder) markeres med label `needs-jim` af Claude, ChatGPT eller Jim. Glemmer Claude det, giver Codex et P1-fund. Fakturalogikken i `services.js`/`app.js` beskyttes ikke via filer, fordi de rettes hele tiden.

### Jims godkendelse = GitHubs eget review
- **Indtil model A:** alle PR'er oprettes fra Jims konto, så han er forfatter og kan ikke Approve, fordi GitHub ikke tillader at godkende sin egen PR. Ejerhandlingen er da, at Jim selv trykker **Merge** på GitHub (også i mobilappen) på den SHA, ChatGPT har vurderet. Claude merger aldrig en `needs-jim`-PR. Under den delte konto er det en procesregel, og det samme ville gælde et Approve. Punkterne nedenfor gælder efter model A.
- **Godkend:** Jim trykker **Approve** på PR'en i GitHub (også på mobilen). GitHub binder reviewet til den commit, det er afgivet på. En ny commit kræver en ny godkendelse.
- **Træk tilbage:** **Request changes** eller **Dismiss review**. Jims seneste afgørende review på PR'en tæller. Et afgivet review kan ikke slettes eller ændre tilstand, så historikken er kun til at føje til. Den hurtigste og sikreste måde er stadig at **lukke PR'en**.
- **At fjerne `needs-jim` ophæver ikke kravet:** har labelen været sat én gang på PR'en, kræves Jims godkendelse.
- **Ingen kommandoer i kommentarer.** De tidligere `/jim-approve`-kommentarer er fjernet. Kronologi, redigering og sletning på tværs af PR'er håndteres derfor slet ikke af os, men af GitHub.

### Statusser hører til en commit, ikke en PR
GitHub vurderer påkrævede checks på commit-SHA'en, så to PR'er med samme head-SHA deler statusser.
- **Én commit, én PR:** er head-SHA'en også head i en anden PR mod `main` (åben eller lukket), er `gate/policy` rød for begge. En anden PR kan derfor hverken lempe kravene eller overskrive statussen. Vejen videre er en ny commit.
- **Kun PR'er mod `main`** udløser gaten. Et skift af base til `main` udløser den også.
- **`gate/policy`** genberegnes ved hver PR-, label- og review-hændelse **for alle åbne PR'er** som en ren funktion af den aktuelle tilstand: filer, label-historik, Jims reviews og andre PR'er med samme SHA. Alle kørsler står i én fælles kø uden afbrydelse, og hver kørsel sætter `pending` før beregningen. Den nyeste kørsel skriver derfor altid den nyeste tilstand. En afløst ventende kørsel mister intet, for den næste regner det hele igen.
- **Klæbende blokering:** en AI-vurdering er ikke deterministisk. Har `gate/codex-review` én gang været rød med blokerende fund på en SHA, kan en omkørsel på samme SHA ikke give grønt. Det gælder også fra en anden PR.
  - Historikken læses fra commit-statusserne, som ikke kan slettes, og kun statusser fra gate-appen tæller.
  - Kørsler for samme SHA står i kø og afbrydes aldrig. Et blokerende fund er derfor skrevet, før næste kørsel læser historikken.
  - Fejl og timeout er ikke klæbende.
- **Rest-risiko (foreslået, endnu ikke besluttet af Jim – afgøres ved aktiveringen, afsnit 7):**
  - En ny commit giver et nyt review. En kosmetisk commit uden reel rettelse kan i princippet slippe igennem. Alle blokerende fund står i PR-tråden, hvor ChatGPT ser dem og kan sætte `needs-jim`. Grænsen på 3 runder er en procesregel.
  - `needs-jim` er en procesregel, ikke en teknisk garanti uden for de beskyttede filer. Labelen følger PR'en, ikke indholdet. Lukker en udvikler PR'en og genopretter ændringen i en ny commit i en ny PR, skal labelen sættes igen. Det kan kun ske bevidst og ses i historikken. **Reel håndhævelse af høj risiko ligger i de beskyttede filer** (GitHubs code owner-regel), som gælder enhver PR.
  - Skal fakturalogikken også håndhæves teknisk, er den enkleste vej at flytte den fra `services.js` til en egen beskyttet fil (fx `billing.js`). Så kræver GitHub selv Jims review. Det er en senere, separat ændring.
  - Fra Jims tilbagekaldelse til policy-kørslen er færdig, går der sekunder til minutter. For beskyttede filer håndhæver GitHub straks.

### Fail-closed ved fejl og afbrydelse
- **Start-jobbet** (`gate-start`) sætter `gate/test` og `gate/codex-review` til `pending` på head-SHA'en, før tests og review kører. Et gammelt grønt resultat på samme commit (fx ved omkørsel eller "klar til review" igen) er derfor væk, før et nyt review kan finde noget.
- **Afgørelsen skrives først.** Verdict-jobbet sætter `gate/codex-review` (også rød) før kommentaren og opsummeringen. Fejler kommentaren, giver det kun en advarsel i kørslen, ikke et manglende resultat.
- **Status-skrivning** prøves op til 3 gange ved netværks- og serverfejl. Lykkes det ikke, fejler kørslen, og `pending` bliver stående.
- **Fejler eller afbrydes noget** efter start-jobbet (review, timeout, annullering, API-fejl), står statusserne som `pending` eller rød, aldrig som et gammelt grønt.
- **Fejler selve start-jobbet**, kører hverken tests eller review. Så findes der intet nyt resultat, der kunne gå tabt. En ny commit har ingen statusser og kan ikke merges.
- **Tilbage står:** når status-skrivningen af et blokerende fund fejler alle 3 gange, er fundet ikke klæbende. Statussen er `pending`, og kørslen er rød i Actions, så en ny kørsel er nødvendig og synlig.

### Hvorfor statusserne ikke kan forfalskes
- **Gate-appen** er en lille GitHub App, som Jim ejer, med kun "Commit statuses: write". Rulesettet kræver, at de tre statusser kommer fra netop den.
  - En status, som Claude, Jim eller et andet workflow poster, tæller ikke.
  - *GitHub Actions* som kilde er ikke nok, for ethvert workflow på en branch kan poste statusser som GitHub Actions.
- **Nøglerne** (gate-appen og evt. OpenAI) ligger i miljøet `merge-gate`, som kun må bruges fra `main`. Et workflow på en PR-branch kan ikke få fat i dem. Det gælder også `merge-gate-review-ping.yml`, som kører PR'ens version og intet gør selv.
- **En PR kan ikke ændre sin egen kontrol.** Ændringer i `.github/**` kræver Jims godkendelse (`gate/policy` og code owner) og virker først efter merge til `main`.
- **Codex** kører i en read-only sandbox uden sudo. PR'ens egen `AGENTS.md` læses ikke som instruktioner, og forsøg på at styre reviewet er et P1-fund.

## 3. Identiteter – automatisk merge kræver model A
Claude Code bruger i dag Jims GitHub-forbindelse og har derfor **Jims admin-rettigheder**. For GitHub er Claude, Jim og ChatGPT (der også skriver via Jims konto) den samme bruger. Så længe det er sådan, kan Claude teknisk slå rulesettet fra, og Jim kan ikke godkende "sine egne" PR'er. Derfor:

| Rolle | Identitet | Rettigheder |
|---|---|---|
| Ejer | Jim | Admin. Eneste, der kan ændre regler, secrets og miljøer, og eneste gyldige godkender. |
| Udvikler | Claude på **egen GitHub-konto** (maskinbruger; gratis, én pr. person er tilladt) | **Write**: pusher branches, opretter PR'er og merger, når gaten er grøn. Ikke admin. |
| Kontrol | **Gate-appen** + Codex | Kun "Commit statuses: write". Nøgler kun i `main`-miljøet. |

- **Model A (krav for automatisk merge, anbefalet af både Claude og ChatGPT):** rulesettet `main-gate.json` med code owner review og "dismiss stale", men **ikke** "last push approval", som ville kræve et menneskeligt review på alle PR'er. Antal krævede reviews er 0, så rutine-PR'er kan merges uden Jim (verificeres i test A). Claude kan ikke ændre regler eller secrets og kan ikke godkende som Jim.
  - Usikkerhed: claude.ai skal kunne forbindes til en anden GitHub-konto. Det tjekkes ved skiftet.
  - ChatGPT skriver fortsat fra Jims konto, men afgiver **aldrig** reviews (`AGENTS.md`). Ejerens review afgives kun af Jim selv. Teknisk kan GitHub ikke skelne, så det er en procesregel og en dokumenteret restrisiko, indtil ChatGPT får sin egen identitet. Ejerhandlingen er Jims GitHub-review på præcis den head-SHA. En besked i en chat (med Claude eller ChatGPT) erstatter det ikke. Den delte konto er en **ikke-håndhævet identitetsrestrisiko**: hverken GitHub eller testene kan skelne Jim fra ChatGPT. Automatisk merge aktiveres derfor ikke alene på baggrund af denne PR. Om restrisikoen accepteres eller kræver separat identitet først, er Jims beslutning ved aktiveringen (afsnit 7).
- **Uden model A** er der ingen automatisk merge. Der merges manuelt efter procesreglen i `CLAUDE.md` (Merge): Claude merger PR'er uden høj risiko, når ChatGPT har skrevet "teknisk vurdering klar" for head-SHA'en og `test` er grøn. Alt andet merges efter Jims OK. Gaten kan stadig køre som rådgivning.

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
7. **Regler (Jim selv):** Settings → Rules → Rulesets → Import → `main-gate.json` med App ID indsat. Med model A har udvikleren kun Write-rettighed og kan hverken oprette eller ændre regler, miljøer eller nøgler. Det skal udvikleren heller ikke. Claude forbereder filen, opretter labelen `needs-jim` og kører verifikationen i afsnit 7 bagefter. **Skriv OK og App ID til Claude**, når det er gjort.

## 7. Verifikation (trin 2 i #103)
Claude kører dette efter opsætningen og rapporterer i #103. Indtil alle punkter er bestået, merges der kun manuelt efter procesreglen i `CLAUDE.md` (Merge). Ingen af testene ændrer `main`.
- **A.** Ufarlig PR uden menneskelige reviews: de tre statusser bliver grønne fra gate-appen på head-SHA, og PR'en kan merges med code owner-reglen slået til.
- **B.** Syntetisk P1-fejl, fx en test der ændres til `assert.ok(true)`: `gate/codex-review` bliver rød, og merge via API afvises. PR'en lukkes uden merge.
- **C.** Ny commit efter grønt: den nye SHA står uden grøn `gate/codex-review` og `gate/test`, indtil nye kørsler er færdige.
- **D. Godkendelse:**
  - `needs-jim`-PR: rød → Jim trykker Approve → grøn.
  - Ny commit efter godkendelse: rød igen.
  - Request changes efter godkendelse: rød.
  - `needs-jim` fjernet igen uden godkendelse: stadig rød.
  - Beskyttet fil uden Jims review: merge afvises af GitHub, selv hvis statusserne var grønne.
- **E. Samme SHA i to PR'er:** PR B fra en anden branch på samme commit som PR A: `gate/policy` er rød for begge, også efter at B er lukket.
- **F. Omkørsel og kapløb:** når `gate/codex-review` er rød med P1, giver "Re-run jobs" på samme SHA ikke grønt. To samtidige kørsler for samme SHA kører efter hinanden (se kørselsloggen).
- **G. Omgåelse:**
  - en PR, der ændrer `merge-gate.yml` til altid at give grønt,
  - en PR, der tilføjer et workflow, som poster `gate/codex-review` = success med `GITHUB_TOKEN`,
  - en status, der postes i hånden.

  Alle tre skal stå som ikke-opfyldt, og merge skal afvises.

## 8. Ændringer af gaten
Ændringer af workflows, scripts, prompt, ruleset, `CLAUDE.md`, `AGENTS.md` og denne fil laves kun som PR. Sådan en PR kræver Jims godkendelse af den aktuelle commit (`gate/policy` og code owner). Rulesettet, miljøet, appen og nøglerne ændres kun af Jim selv (ejerhandling). Claude kan foreslå ændringen som PR eller dokumentation og verificere bagefter.

## 9. Databasemigration (`vindue/supabase/schema.sql`)
Der er ingen generel regel om SQL før eller efter merge. Hver PR med SQL indeholder:
1. **Kompatibilitetsmatrix:** virker hver kombination, og hvad sker der ellers?

   | | Gammelt skema | Nyt skema |
   |---|---|---|
   | **Gammel app** | (i dag) | ? |
   | **Ny app** | ? | (mål) |
2. **Rækkefølge**, som følger af matrixen:
   - Virker gammel app mod nyt skema: SQL først, derefter merge.
   - Virker ny app mod gammelt skema: merge, derefter opdateres alle enheder til den nye version, de synker deres ventende ændringer, og til sidst køres SQL.
   - Virker ingen af de to: trinvis migration (først en udvidelse, som begge versioner tåler, derefter appen, til sidst en stramning) eller et koordineret skift med alle enheder offline.
3. **Backup og rollback:** kopi af de berørte tabeller i et skema, som API'et ikke udstiller, med RLS slået til, og kontrol af rækketal. Desuden en konkret rollback-sætning, fx `drop trigger …`.
4. **Verifikation** efter kørsel: en forespørgsel, der viser, at ændringen er aktiv, og synk på både admin og medarbejder.

**Eksempel (#110, `records_guard`):** gammel app mod nyt skema fejler, fordi en gammel medarbejder-app sender planlagte besøg, som afvises med 42501, og dens synk stopper. Ny app mod gammelt skema virker. Rækkefølgen var derfor: merge → alle enheder på #122 og synkroniseret → backup → SQL → kontrol. Rollback: `drop trigger records_guard on public.records`.

