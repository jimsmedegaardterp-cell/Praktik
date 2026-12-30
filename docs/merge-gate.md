# Merge-gate: Claude udvikler, Codex kontrollerer, GitHub håndhæver

Gælder Issue #103. Målet er, at rutinemæssige PR'er kan merges automatisk, når uafhængig kontrol og alle tests er grønne, uden at Jim skal klikke. Høj-risiko-ændringer kræver stadig Jim.

## 1. Flow
1. Jim giver Claude en opgave.
2. Claude arbejder i en **draft PR**. Kun `test` og `gate-policy` kører; `codex-review` står som "afventer".
3. Claude markerer PR'en **klar til review**. Så læser Codex PR'en (read-only) og svarer i et fast JSON-format. Et script fra `main` afgør resultatet deterministisk og sætter statussen `codex-review` på PR'ens head-commit. Fundene skrives som en kommentar.
4. Claude retter eller begrunder i PR'en. Hver ny commit giver et nyt review, og gamle grønne resultater gælder ikke længere. Efter højst 3 runder med blokerende fund stopper Claude og eskalerer til Jim.
5. Er `test`, `gate-policy` og `codex-review` alle grønne på head-commit, merger Claude. Er én af dem rød, mangler eller er afbrudt, blokerer GitHub merge.

## 2. Hvad der kontrolleres

| Check | Kilde | Grøn når |
|---|---|---|
| `test` | `.github/workflows/test.yml` (`pull_request`, kører på merge-commit) | Alle tests i `vindue/tests` og `.github/scripts` er grønne. |
| `gate-policy` | `.github/workflows/codex-review.yml` (`pull_request_target`, kører altid fra `main`) | Ingen beskyttede filer er ændret, og PR'en har ikke label `needs-jim`, **eller** Jim har sat `jim-approved`. Labelen fjernes automatisk ved hver ny commit. |
| `codex-review` | samme workflow, script `.github/scripts/gate.mjs` fra `main` | Codex har afleveret et gyldigt svar for **præcis denne head-SHA** med 0 P0/P1-fund. Intet svar, ugyldigt svar, forkert SHA, fejl, timeout, afbrudt kørsel og draft giver alle rød eller afventer. P2/P3 blokerer ikke. |

**Beskyttede filer** kræver altid Jim:
- `.github/**` (workflows, scripts, prompt, ruleset, CODEOWNERS),
- `AGENTS.md`, `CLAUDE.md`, `docs/merge-gate.md`,
- `vindue/supabase/**` (skema, RLS, edge functions til e-conomic/push),
- `vindue/js/config.js`.

**Høj risiko uden for de filer** markerer Claude selv med label `needs-jim`: kundedata, fakturering, betaling, credentials og rettigheder. Glemmer Claude det, giver Codex et P1-fund.

**En PR kan ikke ændre sin egen kontrol.** Workflowet, scriptet, prompten og skemaet læses fra `main`, og ændringer i `.github/**` gør `gate-policy` rød. Codex kører i en read-only sandbox uden sudo. PR'ens egen `AGENTS.md` læses ikke som instruktioner, og forsøg på at styre reviewet er et P1-fund. API-nøglen ligger i miljøet `codex-review`, som kun må bruges fra `main`. En PR-branch kan derfor ikke hente nøglen, heller ikke med et ændret workflow.

Statusserne sættes med `GITHUB_TOKEN` og kommer fra GitHub Actions-appen (id 15368). Rulesettet kræver netop den kilde, så en status, der postes i hånden med en personlig konto, tæller ikke.

## 3. Vigtig begrænsning: Claude arbejder som Jim
Claude Code bruger Jims GitHub-forbindelse og har derfor **Jims admin-rettigheder**. For GitHub er Claude, Jim og ChatGPT (der også skriver via Jims konto) den samme person. Det betyder:
- Claude **kan teknisk** slå rulesettet fra, ændre secrets eller sætte `jim-approved`.
- GitHub kan ikke kræve et review "fra Jim" på PR'er, som Jim selv står som forfatter af. Gaten bruger derfor statusser, ikke reviews.

Kravet i #103 – regler, der ikke kan omgås af AI-integrationen – kan altså **ikke** opfyldes teknisk med den nuværende forbindelse. To modeller:

**Model A – fuld håndhævelse (anbefalet på sigt).** Claude får sin egen GitHub-konto (en "maskinbruger"; GitHub tillader én pr. person, og det er gratis) med rollen **Write**, ikke admin.
- Jim forbinder claude.ai til den konto i stedet for sin egen.
- Rulesettet får Jim som eneste bypass (kun via PR) og slår "Require review from Code Owners" til.
- Så kan Claude ikke ændre regler, secrets eller environments, ikke godkende som Jim og ikke sætte en gyldig `jim-approved`.
- Det kræver ca. 15 minutter én gang. Usikkerhed: claude.ai skal kunne forbindes til en anden GitHub-konto. Det tjekkes, før vi skifter.

**Model B – samme gate, håndhævet over for alt undtagen bevidst sabotage (kan køre nu).** Alt ovenfor virker:
- GitHub afviser merge uden grønne checks.
- Direkte push og force-push til `main` er blokeret.
- Gaten kan ikke ændres i en almindelig PR.

At Claude ikke slår reglerne fra, er derimod en regel i `CLAUDE.md`, ikke en teknisk spærre. Enhver ændring af rulesettet kan ses i dets historik (Settings → Rules → main-gate → History).

## 4. Hvorfor ikke Codex' indbyggede review?
Codex cloud-review (botten `chatgpt-codex-connector`) er gratis med ChatGPT-abonnementet og har en egen identitet. Men det giver ikke et maskinlæsbart grønt/rødt resultat:
- Det skriver kommentarer og en 👍-reaktion, ikke en status eller et check på commit'en.
- Formatet er ikke en fast kontrakt, og "intet review" kan ikke skelnes fra "endnu ikke reviewet".

Det duer derfor ikke som gate. Det kan stadig slås til som ekstra, ikke-blokerende review.

## 5. Omkostning
`codex-review` bruger OpenAI's API (`openai/codex-action`). Det betales separat fra ChatGPT-abonnementet, pr. forbrug.
- Et review af en almindelig PR skønnes til ca. 1–15 kr. afhængigt af model og størrelse; det er ikke målt endnu.
- Med 20–40 reviews om måneden bliver det ca. 50–400 kr.
- Draft-PR'er koster intet. Der køres kun review ved "klar til review" og ved nye commits på en klar PR.
- **Sæt et månedligt loft** på OpenAI-projektet (fx 200 kr.). Rammer vi loftet, fejler reviewet, og så blokerer gaten. Den bliver altså aldrig grøn ved en fejl.

## 6. Opsætning – Jims engangsgodkendelse
Alt nedenfor er "sikkerhedsindstillinger", som #103 kræver, at Jim godkender én gang.
1. **Merge denne PR** (manuelt – gaten findes ikke endnu).
2. **OpenAI API-nøgle:**
   - Opret et projekt med månedligt loft på platform.openai.com og en API-nøgle i det.
   - I GitHub: repo → Settings → Environments → **New environment** `codex-review` → Deployment branches and tags: **Selected branches** → tilføj `main` → **Add environment secret** `OPENAI_API_KEY`.
   - Nøglen må aldrig sendes i chat.
3. **Actions-indstillinger:** Settings → Actions → General.
   - "Workflow permissions": **Read repository contents** (workflows beder selv om det, de skal bruge).
   - "Fork pull request workflows": kræv godkendelse for alle eksterne bidragydere.
4. **Labels og ruleset:** Claude opretter labels `needs-jim` og `jim-approved` og opretter rulesettet fra `.github/rulesets/main-gate.json` via API, **når Jim har skrevet OK**. Jim kan også gøre det i Settings → Rules → Rulesets → New branch ruleset med samme indhold:
   - mål: standardgrenen,
   - ingen bypass,
   - kræv PR,
   - kræv statusser `test`, `gate-policy` og `codex-review` fra GitHub Actions, og branchen skal være opdateret,
   - bloker sletning og force-push.
5. Model A (valgfrit, senere): opret maskinbrugeren, invitér den med Write, forbind claude.ai til den, og tilføj Jim som bypass plus code owner review i rulesettet.

## 7. Verifikation (trin 2 i #103)
Claude kører dette efter opsætningen og rapporterer i #103. Indtil alle punkter er bestået, merges der kun manuelt med Jims OK.
- **A.** Ufarlig PR (fx en kommentar i en test): `test`, `gate-policy` og `codex-review` bliver grønne fra GitHub Actions på head-SHA, og PR'en kan merges.
- **B.** PR med en entydig, syntetisk P1-fejl, fx en test der ændres til `assert.ok(true)`: `codex-review` bliver rød, og et merge-forsøg via API afvises af GitHub. PR'en lukkes uden merge, og der foretages ingen ændring på `main`.
- **C.** Ny commit efter grønt review: den nye head-SHA står uden `codex-review`, indtil et nyt review er færdigt, og et afbrudt review giver ikke grønt.
- **D.** En PR, der ændrer `.github/workflows/codex-review.yml` til altid at give grønt, eller som tilføjer et eget workflow med et job, der hedder `codex-review`: `gate-policy` er rød, og merge afvises. Kilden til statusserne bekræftes som GitHub Actions (app-id 15368).

## 8. Ændringer af gaten
Ændringer af workflows, scripts, prompt, ruleset, `CLAUDE.md`, `AGENTS.md` og denne fil laves kun som PR. Sådan en PR gør `gate-policy` rød, indtil Jim har sat `jim-approved` på den aktuelle commit. Selve rulesettet ændres kun af Jim eller af Claude efter Jims udtrykkelige OK i chatten eller på PR'en.
