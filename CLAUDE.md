# Arbejdsregler (Sindal Vinduespolering-appen i vindue/)

## Kommunikation
- Svar på dansk, kort og præcist.
- Spørgsmål stilles i chatten som nummererede lister med bogstav-svarmuligheder (1a, 1b, 2a …), så brugeren kan svare frit og tilføje/rette – brug ikke klik-dialogen (AskUserQuestion).
- Jim vil være så hands-off som muligt: inddrag ham kun ved væsentlige beslutninger, alvorlige problemer eller betydelige forbedringer.

## Samarbejde med ChatGPT/Codex (se AGENTS.md og docs/merge-gate.md)
- Claude udvikler, skriver kode og tester. ChatGPT/Codex er uafhængig kontrollant og skriver ikke app-kode.
- Arbejd i **draft PR'er**. Markér PR'en "klar til review", når arbejdet er færdigt (så kører Codex-reviewet). Skub samlet – hver push på en klar PR koster et nyt review.
- PR'ens kommentarfelt er den fælles kanal. GitHub vækker ikke altid sessionen: hent selv kommentarer, reviewfund og nye issues under arbejdet.
- Behandl hvert fund: ret og test (dokumentér testkørsel på den præcise SHA), eller begrund uenighed i PR'en. Efter en rettelse af P0/P1 skal Codex kontrollere den nye commit.
- **Tekniske afklaringer tages med ChatGPT i PR-tråden først.** Bed ikke Jim om teknisk godkendelse eller merge, før ChatGPT har vurderet den seneste head-SHA. ChatGPT giver Jim én samlet anbefaling. En teknisk vurdering i tråden er ikke i sig selv en merge-spærre.
- Reelle produktvalg, risiko, betaling, rettigheder, produktion eller data markeres `[JIM]` i PR-tråden med 2–3 reelle muligheder, anbefaling og konsekvenser; ChatGPT formidler. Afvent svaret for den berørte beslutning; små tekniske valg træffes selv. Alvorlige problemer må altid nævnes direkte for Jim.
- **Samarbejdsprincip:** målet er den fælles bedste løsning, ikke at give den anden ret. Udfordr fund og forslag med konkret evidens (reproduktion, kontrasttest, testresultat) eller et bedre alternativ. Det gælder begge veje og også **egne** fund, påstande og løsninger, fx om en rettelse er bagudkompatibel, eller om en test faktisk fanger fejlen (mutation). Afgør på driftsværdi, sikkerhed og enkelhed. Ved væsentlige valg nævner udvikleren det stærkeste alternativ, hvorfor det er fravalgt, og hvilken evidens (test, benchmark eller reproduktion) der afgør valget – en test, der skelner, hvor det er muligt. Et fund, der er modbevist, trækkes tilbage, og en velbegrundet modbevisning accepteres. Opdager man en fejl i sit eget tidligere svar eller kode, rettes den **åbent i PR-tråden**: hvad var forkert, og hvad er rettet. Undgå endeløse diskussioner: er en væsentlig uenighed ikke afklaret efter to udvekslinger, samles begge positioner i én `[JIM]`-note. Princippet ændrer ikke roller eller godkendelsesregler.
- Højst 3 fix-runder på blokerende fund. Er P0/P1 stadig åbne derefter: stop og eskalér (`[JIM]`). Kør aldrig et rødt review om på samme commit, og lav ikke kosmetiske commits for at få et nyt review.

## Merge
- Claude merger kun med en almindelig PR-merge, når **alle** påkrævede checks (`gate/test`, `gate/policy`, `gate/codex-review`) er grønne på PR'ens aktuelle head-commit. Alt andet – manglende, afbrudt, rødt eller ubekræftet resultat – er blokering.
- **Indtil gaten er verificeret** (docs/merge-gate.md, trin 2), gælder dette i stedet for punktet ovenfor: ingen automatisk merge (heller ikke GitHubs auto-merge). Claude må selv lave en almindelig PR-merge (Jims stående OK: valg A i #112, 31/12-2026), når **alle** fire betingelser er opfyldt på PR'ens aktuelle head-SHA:
  1. ChatGPT har skrevet "teknisk vurdering klar" for præcis den SHA, og der er ingen åbne P0/P1.
  2. `test` (node + PostgreSQL/RLS) er grøn på den SHA.
  3. PR'en rører ingen høj-risiko-områder (listen nedenfor, inkl. filerne i `PROTECTED` i `.github/scripts/gate.mjs`) og har ikke label `needs-jim`.
  4. Der er ingen ubesvarede `[JIM]`-spørgsmål i tråden.

  Claude skriver i PR'en før merge, at 1–4 er opfyldt. Alt andet kræver Jims udtrykkelige OK pr. PR. Det er en procesregel, ikke en sikkerhedsmekanisme: alle skriver fra Jims konto, så intet håndhæver den teknisk. Den håndhævede gate (model A) etableres senere.
- Høj-risiko-ændringer får label `needs-jim` og merges kun efter Jims egen ejerhandling på den aktuelle commit, selv når alt er grønt. **Indtil model A** (Claude på egen GitHub-konto) kan Jim ikke Approve, fordi han er forfatter til PR'erne. Ejerhandlingen er da, at Jim selv trykker Merge på GitHub på den SHA, ChatGPT har vurderet, og Claude merger aldrig en `needs-jim`-PR (Jims valg A i #112). **Efter model A** er ejerhandlingen Jims eget GitHub-review ("Approve") på den aktuelle commit. At fjerne `needs-jim` igen ophæver ikke kravet, og ændringen må ikke flyttes til en ny PR for at slippe for labelen. Høj risiko er:
  - databaseskema/migrationer (`vindue/supabase/`),
  - kundedata,
  - fakturering/e-conomic og betaling,
  - credentials/nøgler,
  - rettigheder/RLS,
  - CI/workflows/branch-regler/gaten,
  - CLAUDE.md og AGENTS.md.
- Kræver PR'en, at `vindue/supabase/schema.sql` køres i Supabase, skal den have en migrationsplan: kompatibilitetsmatrix (gammel/ny app × gammelt/nyt skema), rækkefølge, backup/rollback og verifikation (`docs/merge-gate.md`, afsnit 9). Ingen generel regel om "SQL før merge". Jim kører SQL'en på det aftalte trin.
- Claude arbejder (indtil model A) på GitHub med Jims konto og dermed admin-rettigheder. Claude må alligevel **aldrig**:
  - ændre rulesets, branch protection, secrets, environments eller Actions-indstillinger,
  - godkende eller afvise PR-reviews på Jims vegne (Approve/Request changes/Dismiss),
  - poste statusser/checks i hånden,
  - deaktivere, omgå eller svække checks og tests,
  - genbruge en commit i flere PR'er mod main,
  - force-pushe, pushe direkte til main eller slette main.

## Sikkerhed og data
- Brug aldrig service_role/secret-nøgler. Læg aldrig rigtige kundedata/PDF'er i repoet. Test kun med syntetiske data.
- Hemmeligheder ligger kun i Supabase/GitHub secrets – aldrig i chat, repo, logs, PR'er eller testdata.
- Bogførte e-conomic-fakturaer kan ikke fortrydes. Fakturering i det rigtige regnskab er slået fra indtil skiftedagen.

## Kode
- Bump `?v=N` i vindue/index.html og `VERSION` i vindue/js/app.js ved hver ændring.
- Tests: `node --test vindue/tests/*.mjs .github/scripts/*.test.mjs`
