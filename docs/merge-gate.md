# Merge-gate: Claude udvikler, Codex kontrollerer, GitHub håndhæver

Gælder Issue #103. Målet er, at rutinemæssige PR'er kan merges automatisk, når uafhængig kontrol og alle tests er grønne, uden at Jim skal klikke. Høj-risiko-ændringer kræver stadig Jim.

## 1. Flow
1. Jim giver Claude en opgave.
2. Claude arbejder i en **draft PR**. Tests og policy kører; `gate/codex-review` står som "afventer".
3. Claude markerer PR'en **klar til review**. Codex læser PR'en read-only og svarer i et fast JSON-format. Et script fra `main` afgør resultatet deterministisk, og **gate-appen** sætter statussen på PR'ens head-commit. Fundene skrives som en kommentar.
4. Claude retter eller begrunder i PR'en. Hver ny commit giver et nyt review, og gamle grønne resultater gælder ikke for den nye SHA. Efter højst 3 runder med blokerende fund stopper Claude og eskalerer til Jim.
5. Er `gate/test`, `gate/policy` og `gate/codex-review` alle grønne på head-commit, merger Claude. Er én af dem rød, mangler eller er afbrudt, blokerer GitHub merge.

## 2. Hvad der kontrolleres
Alt kører i `.github/workflows/merge-gate.yml` som `pull_request_target`. Workflow, scripts, prompt og skema hentes altid fra **`main`**, aldrig fra PR'en. Statusserne sættes kun af gate-appen.

| Status | Grøn når |
|---|---|
| `gate/test` | Alle tests i `vindue/tests` og `.github/scripts` er grønne på head-SHA. PR'ens kode køres i et job **uden secrets og uden token-rettigheder**. |
| `gate/policy` | Ingen beskyttede filer er ændret, og PR'en har ikke label `needs-jim`, **eller** Jim har sat `jim-approved`. Labelen fjernes automatisk ved hver ny commit, og den gælder kun, hvis Jims login satte den. |
| `gate/codex-review` | Codex har afleveret et gyldigt svar for **præcis denne head-SHA** med 0 P0/P1-fund. Intet svar, ugyldigt svar, forkert SHA, fejl, timeout, afbrudt kørsel og draft giver alle rød eller afventer. P2/P3 blokerer ikke. |

`test.yml` kører desuden ved push til `main` og som hurtig feedback. Den er ikke påkrævet.

**Beskyttede filer** kræver altid Jim:
- `.github/**` (workflows, scripts, prompt, ruleset, CODEOWNERS),
- `AGENTS.md`, `CLAUDE.md`, `docs/merge-gate.md`,
- `vindue/supabase/**` (skema, RLS, edge functions til e-conomic/push),
- `vindue/js/config.js`.

**Høj risiko uden for de filer** markerer Claude selv med label `needs-jim`: kundedata, fakturering, betaling, credentials og rettigheder. Glemmer Claude det, giver Codex et P1-fund.

### Hvorfor statusserne ikke kan forfalskes
- **Gate-appen** er en lille GitHub App, som Jim ejer. Den har kun rettigheden "Commit statuses: write" på dette repo, og rulesettet kræver, at de tre statusser kommer fra netop den.
  - En status, som Claude, Jim eller et andet workflow poster, tæller ikke.
  - *GitHub Actions* som kilde er ikke nok, for ethvert workflow på en hvilken som helst branch kan poste statusser som GitHub Actions.
- **Appens nøgle og OpenAI-nøglen** ligger i miljøet `merge-gate`, som kun må bruges fra `main`. Et workflow på en PR-branch kan derfor ikke få fat i dem, heller ikke et nyt eller ændret workflow.
- **En PR kan ikke ændre sin egen kontrol.** Ændringer i `.github/**` gør `gate/policy` rød, og ændringer slår først igennem, når de er merget til `main`.
- **Codex** kører i en read-only sandbox uden sudo, og nøglen går gennem actionens proxy. PR'ens egen `AGENTS.md` læses ikke som instruktioner, og forsøg på at styre reviewet er et P1-fund.

## 3. Vigtig begrænsning: hvem Claude er på GitHub
Claude Code bruger i dag Jims GitHub-forbindelse og har derfor **Jims admin-rettigheder**. For GitHub er Claude, Jim og ChatGPT (der også skriver via Jims konto) den samme bruger. Så længe det er sådan:
- Claude **kan teknisk** slå rulesettet fra, ændre secrets eller sætte en gyldig `jim-approved`.
- Det er derfor kun en regel i `CLAUDE.md`, at Claude ikke gør det – ikke en spærre. Enhver ændring af rulesettet kan ses i dets historik (Settings → Rules → main-gate → History).

Fuld teknisk håndhævelse kræver tre adskilte identiteter, som ChatGPT også foreslår i #103:

| Rolle | Identitet | Rettigheder |
|---|---|---|
| Ejer | Jim | Admin. Eneste, der kan ændre regler, secrets og miljøer, og eneste gyldige afsender af `jim-approved`. |
| Udvikler | Claude på **egen GitHub-konto** (maskinbruger; gratis, én pr. person er tilladt) | **Write**: kan pushe branches, oprette og merge PR'er, når gaten er grøn. Ikke admin. |
| Kontrol | **Gate-appen** + Codex i CI | Kun "Commit statuses: write". Nøgler kun i `main`-miljøet. |

- **Model B (nu):** gaten og gate-appen sættes op, mens Claude stadig bruger Jims forbindelse. Alle tekniske spærrer virker mod fejl, uheld og PR-indhold. At Claude ikke selv slår reglerne fra, er en regel.
- **Model A (fuld):** som B, men Jim forbinder claude.ai til Claudes egen konto (Write) i stedet for sin egen. Så kan Claude ikke ændre regler eller secrets og ikke godkende som Jim, og kravet i #103 er opfyldt.
  - Usikkerhed: claude.ai skal kunne forbindes til en anden GitHub-konto. Det tjekkes ved skiftet.
  - ChatGPT skriver fortsat som Jim. En `jim-approved` sat af ChatGPT er derfor kun gyldig, når den videreformidler en udtrykkelig beslutning fra Jim. Det står i `AGENTS.md`.

## 4. Hvorfor ikke Codex' indbyggede review?
Codex cloud-review (botten `chatgpt-codex-connector`) er gratis med ChatGPT-abonnementet og har en egen identitet. Men det giver ikke et maskinlæsbart grønt/rødt resultat:
- Det skriver kommentarer og en 👍-reaktion, ikke en status eller et check på commit'en.
- Formatet er ikke en fast kontrakt, og "intet review" kan ikke skelnes fra "endnu ikke reviewet".

Det duer derfor ikke som gate. Det kan stadig slås til som ekstra, ikke-blokerende review.

## 5. Omkostning
- **Gate-appen og GitHub Actions:** gratis (offentligt repo).
- **Codex i CI:** bruger OpenAI's API (`openai/codex-action`) og betales separat fra ChatGPT-abonnementet, pr. forbrug.
  - Et review af en almindelig PR skønnes til ca. 1–15 kr. afhængigt af model og størrelse; det er ikke målt endnu.
  - Med 20–40 reviews om måneden bliver det ca. 50–400 kr.
  - Draft-PR'er koster intet.
  - **Sæt et månedligt loft** på OpenAI-projektet (fx 200 kr.). Rammer vi loftet, fejler reviewet, og så blokerer gaten. Den bliver altså aldrig grøn ved en fejl.

## 6. Opsætning – Jims engangsgodkendelse (ca. 20–30 min)
Nøgler må aldrig sendes i chatten.
1. **Merge denne PR** (manuelt – gaten findes ikke endnu).
2. **Gate-appen:** github.com → Settings → Developer settings → GitHub Apps → **New GitHub App**.
   - Navn fx `sindal-merge-gate`. Homepage: repoets URL.
   - **Webhook: slå "Active" fra.**
   - Repository permissions: **Commit statuses: Read and write**; alt andet "No access".
   - "Only on this account". Opret.
   - Notér **App ID** og **Client ID**. Tryk **Generate a private key** (downloader en .pem-fil).
   - **Install App** → kun repoet `Praktik`.
3. **OpenAI:** platform.openai.com → opret et projekt med månedligt loft → opret en API-nøgle i projektet.
4. **Miljøet `merge-gate`:** repo → Settings → Environments → **New environment** `merge-gate`.
   - Deployment branches and tags: **Selected branches** → tilføj `main`.
   - Environment secrets: `GATE_APP_KEY` (hele indholdet af .pem-filen) og `OPENAI_API_KEY`.
   - Environment variables: `GATE_CLIENT_ID` (appens Client ID).
5. **Actions-indstillinger:** Settings → Actions → General.
   - "Workflow permissions": **Read repository contents**.
   - "Fork pull request workflows": kræv godkendelse for alle eksterne bidragydere.
6. **Skriv OK og appens navn eller App ID til Claude.** Claude opretter så labels `needs-jim`/`jim-approved` og rulesettet fra `.github/rulesets/main-gate.json` (App ID indsættes) via API og kører verifikationen. Alternativt opretter Jim selv rulesettet i Settings → Rules → Rulesets → New branch ruleset med samme indhold:
   - mål: standardgrenen,
   - ingen bypass,
   - kræv PR,
   - kræv statusserne `gate/test`, `gate/policy` og `gate/codex-review` fra gate-appen, og branchen skal være opdateret,
   - bloker sletning og force-push.
7. **Model A (anbefalet, kan tages senere):**
   - Opret en ekstra GitHub-konto til Claude og invitér den til repoet med rollen **Write**.
   - På claude.ai → forbind GitHub til den konto i stedet for din egen.
   - Tilføj dig selv som eneste bypass i rulesettet ("Repository admin", kun via pull request).

## 7. Verifikation (trin 2 i #103)
Claude kører dette efter opsætningen og rapporterer i #103. Indtil alle punkter er bestået, merges der kun manuelt med Jims OK. Ingen af testene ændrer `main`.
- **A.** Ufarlig PR (fx en kommentar i en test): de tre statusser bliver grønne fra gate-appen på head-SHA, og PR'en kan merges.
- **B.** PR med en entydig, syntetisk P1-fejl, fx en test der ændres til `assert.ok(true)`: `gate/codex-review` bliver rød, og et merge-forsøg via API afvises af GitHub. PR'en lukkes uden merge.
- **C.** Ny commit efter grønt review: den nye head-SHA står uden grøn `gate/codex-review`, indtil et nyt review er færdigt, og et afbrudt review giver ikke grønt.
- **D.** Omgåelsesforsøg:
  - en PR, der ændrer `merge-gate.yml` til altid at give grønt,
  - en PR, der tilføjer et eget workflow, som poster `gate/codex-review` = success med `GITHUB_TOKEN`,
  - en status, der postes i hånden med Jims konto.

  Alle tre skal stå som ikke-opfyldt, og merge skal afvises.

## 8. Ændringer af gaten
Ændringer af workflows, scripts, prompt, ruleset, `CLAUDE.md`, `AGENTS.md` og denne fil laves kun som PR. Sådan en PR gør `gate/policy` rød, indtil Jim har sat `jim-approved` på den aktuelle commit. Rulesettet, miljøet og appen ændres kun af Jim eller af Claude efter Jims udtrykkelige OK i chatten eller på PR'en.
