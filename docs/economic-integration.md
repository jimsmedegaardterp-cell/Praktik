# e-conomic: gennemgang, design og testplan (Issue #111)

**Status:** forslag til teknisk review. Denne PR ændrer ingen adfærd: der er ingen live-kald, nøgler, kundedata, migration eller deploy. Kun syntetiske tests.

## 1. Konklusion
- **Vi beholder den eksisterende serveradapter.** Edge-funktionen `vindue/supabase/functions/economic/index.ts` holder nøglerne, og appen kalder den via `EconomicApi`. Vi laver ingen dobbelt implementering og ingen direkte API-kald fra browseren.
- **REST er nødvendigt til fakturaer.** OpenAPI-suiten "Quote to Cash" (Q2C) kan læse kladder og linjer, men har intet endpoint, der bogfører en kladde (§3).
- **Hvad det nuværende flow allerede klarer:** de simple fejltilfælde er dækket, nemlig samme besøg to gange, tabt svar på bogføring, genforsøg inden for en time, 503 og delbetaling.
- **Reproducerede huller:** seks huller er reproduceret med syntetiske tests (`vindue/tests/economic-risks.test.mjs`; alle seks er siden lukket, 4 og 6 af valg B). Kodegennemgangen fandt tre mere: kundekobling, overskrivning af kundedata og kreditnota. Tre af hullerne kan give **dobbeltfaktura** og ét kan give et **besøg, der aldrig faktureres**.
- **Anbefaling:** fase 1 (valg A) lukker hullerne i det nuværende flow mod mock. **Før rigtige kladder** (fase 3, "kun kladder") skal overlap mellem grupper stoppes med en atomisk reservation pr. (org, besøg) på serveren (valg B). Automatisk bogføring, mailafsendelse og registrering af kontant betaling kræver hver en særskilt beslutning fra Jim.

## 2. Nuværende implementering
| Del | Fil | Rolle |
|---|---|---|
| Serveradapter | `supabase/functions/economic/index.ts` | Nøgler kun som secrets. Kun admin (med to-trinslogin). Faste handlinger: `ping`, `options`, `findCustomer`, `createCustomer`, `patchCustomer` (kun de viste felter, og kun hvis de gamle værdier passer), `createInvoiceDraft`, `releaseReference`, `book`, `findBooked`, `findDraft`, `status`. `updateCustomer` og `createDraft` afviser altid (ældre app-versioner skal genindlæses). `upsertCustomer` og `payment` findes kun til ældre app-versioner (uden overskrivning, dubletter og kasseposteringer). Sender `Idempotency-Key`. |
| Klient | `js/adapters.js` (`EconomicApi`, `MockEconomic`) | Samme grænseflade som mock. Idempotensnøgler: kladde `draft:<ref>:<hash af indhold>`, bogføring `book:<ref>`, betaling `pay:<link>`. |
| Flow | `js/services.js` (`approveInvoices`, `pushDraft`, `bookInvoice`, `autoInvoice`, `syncPayments`, `registerOnSitePayment`) | Besøg udført → kø → link `afventer` (lokal lås, id = hash af besøgene) → kunde → `findBooked` → kladde (`kladde`) → bogfør og send (`bogført`) → kontant i kassekladden → restbeløb hver 3. time. |
| Automatik | `js/app.js` (`autoEconomic`, hvert minut) | Kører på **hver** synlig admin-enhed, når e-conomic er slået til. Besøg faktureres 5 min efter færdigmelding, og "samlet pr. måned" efter månedsskiftet. |
| Tests | `tests/economic.test.mjs` (16), `tests/economic-risks.test.mjs` (3 + 6 todo) | Falsk server. Den nye følger den dokumenterede adfærd (§3). |

Reference på fakturaen: `references.other = "SV-<link-id>"`. Den er stabil pr. link og bruges til opslag efter tabte svar.

## 3. API'et: dokumenteret vs. hypotese
Kilder: [restdocs.e-conomic.com](https://restdocs.e-conomic.com/), [choosing-your-api](https://www.e-conomic.com/developer/choosing-your-api), [connect](https://www.e-conomic.com/developer/connect) og [apis.e-conomic.com](https://apis.e-conomic.com/) (Q2C 7.0.1, Customers, Journals, Webhooks). Hentet 31/12-2026.

| Emne | Dokumenteret | Hypotese / ukendt |
|---|---|---|
| REST vs. OpenAPI | "Integrations should be OpenAPI-first". REST er i feature freeze og skal kun bruges, når OpenAPI mangler funktionen. Begge bruger samme tokens og kan bruges side om side. Q2C har `/invoices/drafts…` og læsning af linjer på bogførte fakturaer, men **ingen bogføring**. | Om Q2C får bogføring senere. |
| Godkendelse | Headerne `X-AppSecretToken` og `X-AgreementGrantToken` (ingen URL-parametre). Developer agreement er gratis. Appen har en rolle. Grant-token fås via installations-URL. | Hvilken mindste rolle der er nok. Den bør være mindre end SuperUser i drift. |
| Idempotens | Headeren `Idempotency-Key`. Et genforsøg med samme nøgle giver **det oprindelige svar fra cache i 1 time** (`X-ResultFromCache: true`). Ikke for GET. Vi skal selv holde styr på nøglerne. | **Samtidige** kald med samme nøgle, før det første er færdigt. Om indholdet sammenlignes. Om fejlsvar caches. |
| Opslag | `references.other` (højst 250 tegn) kan filtreres på `GET /invoices/drafts` og `GET /invoices/booked` (og unpaid/overdue …). `$`, `(`, `)`, `*`, `,`, `[`, `]` skal escapes. | – |
| Bogføring | `POST /invoices/booked` med `draftInvoice`. `sendBy` er `none`, `ean` eller `Email`; udeladt betyder ingen afsendelse. Valgfri `bookWithNumber`. Fakturaen sendes kun, hvis bogføringen lykkes. | At kladden forsvinder ved bogføring, så en ny bogføring giver 404. Serverfunktionen bygger på det. |
| Kladder | `DELETE /invoices/drafts/:n` findes (ikke finansielt). | – |
| Fejlkoder | 400, 401, 403, 404, 405, 415, 500 og 501 er dokumenteret. | **429 og rate limit er ikke dokumenteret.** Designet tåler 429/5xx alligevel. |
| Betaling | `remainder` på bogførte fakturaer ("Remaining amount to be paid"). En kreditnota har negativ `grossAmount`. | Om en kreditnota lavet i e-conomic får vores `references.other`, og hvordan originalens `remainder` ændres. |
| Kassekladde | `POST /journals/:n/vouchers` (med `customerPayments`). | At bilaget ligger ubogført i kassekladden, indtil Jim bogfører den (serverkommentaren siger det). |
| Sandbox | Gratis 14-dages prøve med demodata eller tom. Kan forlænges efter aftale. | – |
| Pris på API-adgang | – | **Ikke bekræftet** for Jims abonnement. Skal afklares før fase 3. |

## 4. Farer: status i dag
| # | Fare | I dag | Bevis | Fase 1 |
|---|---|---|---|---|
| 1 | Samme besøg faktureres to gange efter hinanden | Beskyttet (nøgle = besøgene, link pr. nøgle) | `economic.test` | – |
| 2 | En samlefaktura fejler, og en ny gruppe tager de samme besøg med | **Dobbeltfaktura.** Det fejlede link prøves igen, selv om besøgene er faktureret i et nyt link | HUL 1 | Ét levende link pr. besøg. Et fejlet link, hvis besøg ligger i et andet link, bliver `erstattet` og prøves ikke igen |
| 3 | Appen lukkes eller synkroniserer midt i oprettelsen | **Besøget faktureres aldrig.** Linket hænger i `afventer`, som hverken kø eller genforsøg ser | HUL 2 | `afventer` ældre end 5 min genoptages som `fejl`, og kladden findes via reference |
| 4 | Tabt svar på kladde, genforsøg under 1 time | Beskyttet (dokumenteret idempotens) | test | – |
| 5 | Tabt svar på kladde, genforsøg over 1 time | Forældreløs kladde med samme reference. Bogføres den i hånden, faktureres kunden to gange | HUL 3 | Slå kladde op på `references.other` før oprettelse. Er der flere, stoppes der med "tvetydig" |
| 6 | Tabt svar på bogføring | Beskyttet, **hvis** en bogført kladde giver 404 ved ny bogføring (hypotese, §3) → `findBooked` | `economic.test` (den falske server antager 404) | Også opslag **før** bogføring. Sandbox bekræfter 404-adfærden |
| 7a | To admin-enheder samtidig med **samme** gruppe | Afhænger af udokumenteret adfærd. I værste fald to fakturaer | HUL 4 (består, hvis e-conomic deduplikerer samtidige kald) | Automatikken kører kun på én enhed (lås med udløb) og slår op før bogføring |
| 7b | To enheder samtidig med **overlappende** grupper, fx [a,b] og [a,b,c] | **Dobbeltfaktura**, også med perfekt deduplikering: grupperne har forskellige nøgler og referencer | HUL 6 | Kan ikke løses i klienten. Kræver valg B: atomisk reservation pr. (org, besøg) for hele gruppen, før e-conomic kaldes |
| 8 | Timeout/503 ved bogføring | Beskyttet | test | – |
| 9 | 429/5xx og gentagelser | Køen samler fejlede besøg op hvert minut og omgår 10-minutters ventetiden og grænsen på 6 forsøg | HUL 5 | Fælles backoff for begge stier |
| 10 | Kundenummeret findes i e-conomic med et andet navn | **Der oprettes stille en ny dubletkunde** med nyt nummer (`index.ts` `upsertCustomer`, faldet efter navnetjekket) | kode | Status "kobling kræves". Jim vælger: kobl til nummer X eller opret ny. Ingen automatik ved tvetydighed |
| 11 | Kundedata ændret | Første fakturering pr. kunde laver `PUT` af appens data **over** e-conomic-kunden, inkl. global kundegruppe, momszone og layout | kode | Eksisterende e-conomic-kunder læses kun. Ændringer sendes kun efter et udtrykkeligt valg |
| 12 | Kreditnota eller annullering | Ikke understøttet. En krediteret faktura vises som **betalt** (restbeløb 0) | kode | Handlingen "Krediteret i e-conomic" i appen (status `krediteret`, besøg tilbage i køen kun efter valg). Ingen automatisk kreditering |
| 13 | Delbetaling | Beskyttet (`delvis` med restbeløb) | test | – |
| 14 | Kontant på stedet | Bogføres automatisk som kassekladde-postering med idempotens i 1 time. Er svaret tabt i over 1 time, bliver posteringen dobbelt | kode | Slået fra i fase 3 (`[JIM]`). Vises som liste til manuel registrering |
| 15 | Moms og afrunding | Priser er ekskl. moms → `unitNetPrice` (2 decimaler). e-conomic beregner moms og afrunding (`roundingAmount`). Appen viser nogle steder `total × 1,25` | kode | Vis altid e-conomics `gross`. Test med decimalpriser |
| 16 | Gamle fakturaer (SkvizBiz) og skift af regnskab | Skæringsdato (`invoiceFrom`/`autoFrom`). Skift af regnskab arkiverer links og glemmer kundenumre | `economic.test` | – |

**Invariant, der skal holde efter fase 1:** intet besøg står på mere end én bogført faktura, og intet udført besøg efter skæringsdatoen står uden et levende link, når automatikken har kørt.

### Fase 1b: sådan er 10, 11, 12, 14 og 15 løst (kolonnen "I dag" ovenfor beskriver koden før fase 1)
- **Kobling (10):** samme kundenummer **og** navn → kobles automatisk. Nummeret findes med et andet navn, navnet findes under et andet nummer, eller nummeret bruges af en anden kunde i appen → status `kobling`. Besøgene er fortsat reserveret, og intet skrives i e-conomic, før Jim har valgt kunde, nummer eller "opret ny". En kunde med samme navn, som allerede er koblet til en anden kunde i appen, giver ingen spørgsmål.
- **Overskrivning (11):** appen laver aldrig `PUT` af sig selv. På kundekortet kan Jim se forskellen og sende kontaktfelterne. Kundegruppe, momszone, layout og betalingsbetingelse røres aldrig. Betalingsbetingelse og modtageradresse følger fortsat med på hver kladde. Fakturamailen går til e-mailen **i e-conomic**, så en afvigelse vises.
- **Kreditering (12):** `krediteret` sættes af Jim. Besøgene er låst, indtil de udtrykkeligt frigives, og faktureres derefter kun i hånden med ny reference. Det samme gælder en kladde, der er slettet i e-conomic (`annulleret`), men først efter et nyt opslag.
- **Kun kladder:** standard. Appen bogfører kun, når `autoBook === true`. Bogføring i e-conomic opdages via `findBooked`. Forudsætning: referencen ("Øvrig ref.") slettes ikke på kladden.
- **Kontant (14):** appen kan ikke længere bogføre kontant. Listen "Kontant – registrér i e-conomic" tømmes, når Jim markerer linjen, eller når fakturaen er betalt.
- **Beløb (15):** `gross`/`remainder` fra e-conomic bruges overalt. `total × 1,25` er kun et skøn, når e-conomic ikke har svaret.
- **Kompatibilitet:** ny app + gammel serverfunktion → intet oprettes, og fejlen siger hvorfor (siden valg B; den gamle `upsertCustomer` kaldes aldrig). Gammel app + ny serverfunktion → ingen overskrivning, dublet eller kassepostering; tvivl giver en fejl. En gammel app kender ikke "kun kladder" og kan bogføre kladder, så alle admin-enheder skal være på mindst #140, før e-conomic slås til.

### Valg B: låsen mod dobbeltfakturering (7a og 7b)
- **Reservation:** `createInvoiceDraft` reserverer alle gruppens besøg i én transaktion (`invoice_reserve`), slår referencen op i e-conomic og opretter først derefter kladden. Et besøg kan kun høre til én reference pr. (firma, aftalenummer). Et overlap giver `conflict`, og intet oprettes.
- **Fundet eller oprettet:** svaret har `found` (#118 punkt 15). Er `found` sand, og har besøget været fortrudt, bliver fakturaen uafklaret og bogføres først, når admin har kontrolleret den. Det samme gælder, hvis beløbet er et andet end ventet, eller en ældre serverfunktion ikke sender feltet. En app fra før #163 sender ikke `knowsFound` og får en fejl ("Opdatér appen"), når dokumentet fandtes i forvejen. App og serverfunktion kan opdateres i vilkårlig rækkefølge.
- **Regnskabets identitet (#147):** appen bekræftes til ét aftalenummer (`confirmedAgreement`) og sender det med hvert kald. Serverfunktionen afviser alt fra apps før #165 (`MIN_APP`), også `ping`, fordi de henter aftalenummeret dér, før de bruger databasens lås til at fortryde. For nyere apps afvises alt undtagen `ping` og `options`, hvis nummeret mangler eller ikke er det, nøglen hører til. Nummeret ligger fast gennem hele handlingen; skifter opsætningen undervejs, stopper den. Fakturaer og kundekoblinger mærkes med aftalenummeret; det, der ikke hører til, tæller som rester og spærrer for fakturering, til det er ryddet.
- **Saml, til betalerens egen adresse er taget (#148):** betalerens `invoiceInterval = 'betaler'`. Besøgene venter til dagen efter (dansk kalenderdag), at betalerens egen adresse er færdigmeldt, og bliver én faktura. Et hus, der først synkroniseres bagefter, får sin egen faktura, og intet besøg faktureres to gange. Ældre apps ville fakturere enkeltvis, så valget er låst, til serverfunktionen selv oplyser `minApp` ≥ 165. **Rækkefølge:** merge → `index.ts` → åbn Admin → e-conomic → vælg på kundekortet.
- **Moms før bogføring (#143):** `findDraft` og `findBooked` oplyser `net` og `vatZone`. Uden dem bogfører appen ikke (kladder kan stadig oprettes), så serverfunktionen skal lægges ind, før der kan bogføres fra appen.
- **Ekstraopgaver (#145):** id'et på en ekstraopgave fra en påmindelse reserveres sammen med besøgene som `ekstra:<id>`, så den kun kan komme på én faktura.
- **Tidslås:** kun ét kald ad gangen pr. reference. Ved kendt udfald slippes den straks. Ved timeout/5xx udløber den efter 10 min; hvert kald til e-conomic afbrydes efter 60 s, så handlingen er altid slut før låsen. Reservationen af besøgene udløber **ikke**.
- **Frigivelse:** kun gennem `releaseReference`, som spærrer referencen, kontrollerer e-conomic (hverken kladde eller faktura, eller en bogført faktura, som Jim har markeret som krediteret) og frigiver besøgene. En frigivet reference kan aldrig bruges igen, så et forsinket kald ikke kan genoplive den. Derfor kan "Fakturér besøgene igen" ikke fortrydes.
- **Rettigheder:** tabellerne kan kun læses af firmaets admin og kun skrives gennem funktionerne (admin med to-trinslogin). De indeholder kun id'er. Ingen service_role.
- **Rest:** en kladde, som nogen laver i hånden i e-conomic uden om appen, kendes ikke af låsen. Kladder fra før låsen er kun beskyttet af referenceopslaget; der findes ingen i det rigtige regnskab.

| | Gammelt skema | Nyt skema |
|---|---|---|
| **Gammel app/serverfunktion** | som før | som før (tabellerne bruges ikke) |
| **Ny serverfunktion** | intet oprettes: "Kør den nye schema.sql" | målet. En ældre app får "Opdatér appen" |

Ny app med gammel serverfunktion opretter heller intet. **Rækkefølge:** merge → `schema.sql` → serverfunktion (fra `main`, i ét hug). Indtil begge er lagt ind, kan der ikke oprettes fakturaer; alt andet er upåvirket. Den omvendte rækkefølge er lige så sikker. **Rollback:** den forrige serverfunktion og app; tabellerne kan blive stående. Ingen eksisterende tabeller ændres, så der er intet at tage backup af. **Kontrol:** `select count(*) from public.invoice_refs;` svarer 0.

## 5. Valg
| | A. Hærdet klientflow + kun kladder (**anbefalet**) | B. Server-ejet faktureringsjob | C. Fuld serverautomatik |
|---|---|---|---|
| Indhold | Fase 1 i §4. Tilstanden "kun kladder". Automatikken på én enhed. Edge-funktionen får `findDraft` (GET på kladder med filter) | Før e-conomic kaldes, reserverer serveren **alle gruppens besøg i én transaktion**: unik (org, besøg), alt eller intet. Et overlap afvises, og gruppen dannes igen uden de reserverede besøg. Ved tvetydigt svar (timeout efter afsendelse) bevares reservationen, indtil fakturaen er afstemt via reference. Derefter find → opret → find → bogfør | Planlagt kørsel uden åben app |
| Indsats | 1–2 dage + tests. Ingen skemaændring | 3–5 dage. Ny tabel, RLS og migrationsplan (`needs-jim`) | Mest |
| Kroner | 0 ud over abonnementet | 0 | 0 |
| Restrisiko | Samtidige manuelle klik på to enheder (udokumenteret dedupe). I "kun kladder" bliver en dublet til en kladde, som Jim ser, ikke en sendt faktura | Lavest | Kræver serveradgang uden brugersession, hvilket strider mod "aldrig service_role" uden en særskilt, begrænset rolle |

**Anbefaling:** A nu (fase 1, kun mock). **B før rigtige kladder** (fase 3), fordi overlappende grupper fra to enheder (7b) ikke kan stoppes i klienten. C ikke nu.

**Rettelse (efter review):** første udgave låste pr. (org, reference) i B og lod en sandbox-test afgøre, om B var nødvendig. Det var forkert. Linkets reference afhænger af hele gruppen, så [a,b] og [a,b,c] får hver sin lås. Ens idempotensnøgler i sandbox siger heller intet om forskellige grupper. Låsen skal derfor være pr. besøg.

**Stærkeste alternativ uden ny tabel:** reservationsrækker pr. besøg via den eksisterende synk med versionskontrol (`push_cas`), og ved delvis reservation frigives det hele, og der prøves igen. Det er fravalgt, fordi det binder fakturasikkerhed til synkens semantik og ikke er én transaktion. En dedikeret tabel med unik (org, besøg) og en RPC, der reserverer hele gruppen atomisk og tjekker admin, er enklere at bevise og at teste.

## 6. Udrulning
1. **Fase 0 (denne PR):** design og reproducerende tests. Ingen ændring af adfærd.
2. **Fase 1 (kode, kun mock):** valg A. HUL 1, 2, 3 og 5 bliver almindelige tests (HUL 4 og 6 først med valg B før fase 3), og der kommer nye tests for kobling, tvetydig reference, kreditnota og afrunding. ChatGPT reviewer.
3. **Fase 2 (sandbox, særskilt OK fra Jim):** et 14-dages prøveregnskab (ikke det rigtige) med egen app og eget grant-token i Supabase secrets. Testplanen i §7 køres live, inkl. samtidige kald med samme `Idempotency-Key` og kreditnota. Resultatet dokumenteres (404-adfærd, dedupe af samtidige kald med samme nøgle, kreditnota). Det afgør ikke B, som er nødvendig uanset (7b).
4. **Fase 3 (rigtigt regnskab, kun kladder, `[JIM]`):** forudsætningen er, at valg B (reservation pr. besøg, med migrationsplan) er merget og testet, så HUL 4 og 6 er almindelige tests. På skiftedagen opretter appen kun kladder. Jim kontrollerer og bogfører i e-conomic. Appen opdager bogføringen via reference og henter betalingsstatus.
5. **Fase 4 (senere, særskilt `[JIM]`):** automatisk bogføring og mail, registrering af kontant betaling og senere bilag/bankafstemning som et selvstændigt spor.

## 7. Testplan (accept)
| Tilfælde | Test | I dag |
|---|---|---|
| Samme besøg to gange | `economic.test`: ingen dobbeltfakturering | ✓ |
| To samtidige requests, samme gruppe / overlappende grupper | HUL 4 / HUL 6 i `economic-risks` · `economic-lock` (rigtig serverkode) · `lock_parity.mjs` (8 forbindelser mod PostgreSQL) | ✓ / ✓ |
| Tabt svar efter oprettelse < 1 t / > 1 t | `economic-risks`: idempotens / HUL 3 | ✓ / ✓ |
| Tabt svar efter bogføring | `economic.test` | ✓ |
| Timeout / 429 / 5xx | 503 ved bogføring / HUL 5 | ✓ / ✓ |
| Appen lukkes midt i et kald | HUL 2 | ✓ |
| Fejlet samlefaktura + ny gruppe | HUL 1 | ✓ |
| Ukendt kunde / navnekonflikt | `economic-phase1b` (rigtig serverkode mod falsk REST) | ✓ |
| Tvetydig status (flere fakturaer eller kladder med samme reference) | `economic-risks` fare 5: stop og alarm, ingen gæt | ✓ |
| Delbetaling | `economic-risks` | ✓ |
| Kreditnota / annullering | `economic-phase1b` (manuel markering) + sandbox (API-adfærd) | ✓ / – |
| Afrunding | `economic-phase1b` (decimalpriser, `gross` fra e-conomic) | ✓ |
| Invarianten i §4 | `economic-phase1b`: tilfældige forløb med fejl, tabte svar, sletning, bogføring i hånden og kreditering på én enhed. `economic-lock`: to enheder samtidig med overlap og forsinket synk | ✓ / ✓ |

## 8. Beslutninger til Jim (senere, når fase 1 er reviewet)
1. Fase 3: kun kladder i det rigtige regnskab (anbefalet) eller automatisk bogføring fra start.
2. Kontant på stedet: manuel registrering (anbefalet i fase 3) eller automatisk kassekladde-postering.
3. Sandbox: oprettelse af prøveregnskab og app/grant. Det kræver Jims e-conomic-login.
4. API-adgang og pris på Jims abonnement skal bekræftes.
