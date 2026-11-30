import { pgTable, text, integer, bigint, real, boolean, timestamp, jsonb, index, uniqueIndex, unique, primaryKey, date, numeric, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { DEFAULT_DAILY_APPT_TARGET } from '@/lib/kpi/canon';

// Multi-tenant: una riga per azienda gestita dal CRM unificato (sales + marketing).
// Fenice è il tenant principale; Serenamente parte a vendere entro 2026-06-04;
// FCD seedato ma inattivo. companyId è chiave di tenancy su tutti i tavoli.
export const companies = pgTable('companies', {
    id: text('id').primaryKey(),                                                                          // 'fenice' | 'serenamente' | 'fcd'
    name: text('name').notNull(),
    displayName: text('displayName').notNull(),
    shortCode: text('shortCode').notNull(),                                                               // 'FA' | 'SE' | 'FCD'
    currency: text('currency').default('EUR').notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    sortOrder: integer('sortOrder').default(0).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const users = pgTable('users', {
    id: text('id').primaryKey(),
    name: text('name'),
    email: text('email').unique(),
    password: text('password').notNull(),
    role: text('role').default('GDO').notNull(),

    // Multi-tenant + area discrimination (sales vs marketing).
    // companyId: tenant di appartenenza (default 'fenice' per back-compat con
    // gli utenti esistenti). area: in quale CRM l'utente può entrare —
    // 'sales' (default, accede al CRM tradizionale GDO/Conferme/Venditore),
    // 'marketing' (accede solo a /marketing/*), 'both' (super-admin = Bruno).
    // marketingRole è popolato SOLO per utenti con area 'marketing'|'both'
    // e mappa ai 4 ruoli del CRM marketing: manager|media_buyer|copywriter|social.
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    area: text('area').default('sales').notNull(),         // 'sales' | 'marketing' | 'both'
    marketingRole: text('marketingRole'),                  // 'manager' | 'media_buyer' | 'copywriter' | 'social' | null
    // Aziende sales selezionabili dall'utente (staff condiviso multi-tenant).
    // NULL = back-compat → l'app usa [companyId]. Sync con user_metadata.allowedCompanies.
    allowedCompanies: text('allowed_companies').array(),

    // GDO Profiling
    gdoCode: integer('gdoCode').unique(), // 105, 113, etc.
    displayName: text('displayName'),
    avatarUrl: text('avatarUrl'),
    isActive: boolean('isActive').default(true).notNull(),
    walletCoins: integer('walletCoins').default(0).notNull(),
    equippedItemId: text('equippedItemId'), // references shopItems.id optionally

    // Targets
    dailyApptTarget: integer('dailyApptTarget').default(DEFAULT_DAILY_APPT_TARGET).notNull(),
    weeklyConfirmedTarget: integer('weeklyConfirmedTarget').default(5).notNull(),
    confermeTargetTier1: integer('confermeTargetTier1').default(19).notNull(),
    confermeTargetTier2: integer('confermeTargetTier2').default(24).notNull(),
    confermeExtraTier1: real('confermeExtraTier1').default(0).notNull(),
    confermeExtraTier2: real('confermeExtraTier2').default(0).notNull(),

    // --- GAME & FINANCIAL FIELDS ---
    // Gli obiettivi di fatturato dei venditori sono per mese in salesMonthlyTargets (migr. 0057).
    baseSalaryEur: real('baseSalaryEur').default(1350).notNull(),
    level: integer('level').default(1).notNull(),
    experience: integer('experience').default(0).notNull(),
    totalBonusesEur: real('totalBonusesEur').default(0).notNull(),
    coins: integer('coins').default(0).notNull(),

    // Streak system
    streakCount: integer('streakCount').default(0).notNull(),
    lastStreakDate: text('lastStreakDate'), // 'YYYY-MM-DD' format, nullable

    // Title system
    activeTitle: text('activeTitle'), // Currently equipped title, nullable

    // Restyle "Diretta" (migr. 0045): nome vero mostrato in UI (name/displayName
    // restano "GDO 1xx" per bot, cron e webhook); chi ha firstName è in squadra.
    firstName: text('firstName'),
    // Nuova economia: Scintille (ritmo) e Piume (risultati verificati).
    // Saldi cache del registro currencyLedger, aggiornati nella stessa transazione.
    scintille: integer('scintille').default(0).notNull(),
    piume: integer('piume').default(0).notNull(),
    profileImageUrl: text('profileImageUrl'),

    // Universe: creature drop counter (triggers drop every ~25 actions)
    creatureDropCounter: integer('creatureDropCounter').default(0).notNull(),
    lastTimedChestAt: timestamp('lastTimedChestAt', { withTimezone: true, mode: 'date' }),

    // ActiveCampaign auto-intake (webhook): il manager toggle quali GDO ricevono
    // i lead automatici in round-robin. acLastAssignedAt traccia l'ultimo lead
    // assegnato da AC per bilanciare la distribuzione (LEAST-RECENTLY-ASSIGNED).
    acAutoIntake: boolean('acAutoIntake').default(false).notNull(),
    acLastAssignedAt: timestamp('acLastAssignedAt', { withTimezone: true, mode: 'date' }),

    // --- DUE POOL SEPARATI (PO 2026-09-15) ---
    // Fino al 15/09 `acAutoIntake` faceva da interruttore UNICO: chi lo aveva
    // acceso riceveva sia i lead freschi dal webhook AC sia i lead che il bot
    // restituisce (`reassignBotLeadToHumanPool`). Il PO vuole separarli: alcuni
    // GDO lavorano solo lead freschi, altri solo i ridati dal bot, cosi' i primi
    // non si trovano la pipeline piena di scarti.
    //
    // `acAutoIntake` resta il pool dei FRESCHI (nessuna migrazione di dati:
    // mantiene il significato che ha oggi nel webhook AC).
    //
    // true = riceve i lead che il bot RESTITUISCE (mai risposto / chat interrotta).
    botReturnIntake: boolean('botReturnIntake').default(false).notNull(),
    botReturnLastAssignedAt: timestamp('botReturnLastAssignedAt', { withTimezone: true, mode: 'date' }),

    // true = fa da SCORTA: riceve i lead freschi in eccedenza quando un GDO del
    // pool freschi ha gia' raggiunto `dailyFreshCap` nella giornata di Roma.
    // Senza nessuna scorta accesa l'eccedenza resta nel round-robin dei freschi.
    freshOverflowScorta: boolean('freshOverflowScorta').default(false).notNull(),

    // Tetto giornaliero di lead FRESCHI per questo GDO (giorno solare Europe/Rome).
    // Oltre il tetto i lead vanno alle scorte. null = nessun tetto.
    dailyFreshCap: integer('dailyFreshCap'),

    // Tetto giornaliero di RIDATI dal bot per questo GDO (giorno solare di Roma,
    // migr. 0051, PO 25/10/2026). A tetto pieno esce dal giro dei ridati fino a
    // domani. null = nessun tetto, come per tutti dal 19/10.
    dailyReturnCap: integer('dailyReturnCap'),

    // Scorta personale delle prime chiamate (migr. 0059, PO 29/10/2026): con
    // true il GDO vede in prima chiamata i vergini e una parte dei lead, il
    // resto aspetta nella scorta (src/lib/diretta/scorta.ts). false = come prima.
    scortaAttiva: boolean('scortaAttiva').default(false).notNull(),

    // Pool database di dicembre (migr. 0065, titolare 30/11/2026), regole in
    // src/lib/poolDatabase/regole.ts. Contatore dei ridati ricevuti per la
    // distribuzione automatica (ogni N ridati, lead dei pool): si incrementa e
    // si azzera con un solo UPDATE ... RETURNING. Ora dell'ultima ricarica dal
    // Pool 1 (intervallo minimo fra due ricariche dello stesso GDO).
    poolRidatiContatore: integer('poolRidatiContatore').default(0).notNull(),
    ricaricaPoolUltimaAt: timestamp('ricaricaPoolUltimaAt', { withTimezone: true, mode: 'date' }),

    // Statistiche GDO: il TL/manager sceglie quali GDO contano nelle medie
    // per-GDO (App/gg, alert, scorte). Account isActive ma non operativi
    // (es. in pausa lunga) vengono esclusi dai divisori senza disattivarli.
    statsActive: boolean('statsActive').default(true).notNull(),

    // true = esente dal calendario disponibilità: niente obbligo di compilare,
    // niente promemoria, niente multe. Deciso per Sales 001 (PO 2026-09-12).
    calendarExempt: boolean('calendarExempt').default(false).notNull(),

    // false = il turno di questa persona NON e' misurabile dai tabulati del
    // centralino, perche' divide l'orario con mansioni che non passano dal
    // telefono (es. le Conferme). La scheda "Tempo al telefono" di
    // /monitor-pause la esclude, altrimenti il lavoro non telefonico
    // risulterebbe tempo fermo. Diverso da statsActive: le metriche di
    // PRODUZIONE (appuntamenti, chiamate, KPI) continuano a contarla.
    phoneTimeTracked: boolean('phoneTimeTracked').default(true).notNull(),

    // Account bot (es. bot fissatore gdo205): partecipa al round-robin e ai KPI
    // come un GDO, ma la gamification è disattivata e all'assegnazione il CRM
    // pusha il lead al webhook del bot. Interruttore unico per gamification-off
    // + push + badge report nelle Conferme.
    isBot: boolean('isBot').default(false).notNull(),

    // Account di prova (migr. 0050, PO 25/10/2026): lavora come un GDO o una
    // Conferma veri ma resta fuori da squadra, classifica, cronaca, forzieri,
    // bonus, KPI e instradamento automatico. Vede e tocca solo i lead di prova
    // (src/lib/prova). Lo scrive solo scripts/diretta/prova-setup.ts.
    isTest: boolean('isTest').default(false).notNull(),

    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const leads = pgTable('leads', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone').notNull(), // non più unique: webhook AC consente duplicati intenzionali
    funnel: text('funnel'),
    source: text('source'), // 'activecampaign' | 'csv' | 'manual' | NULL
    // UTM tracking (popolato dal webhook AC dai custom field 31-35).
    // Non mostrato in UI: riservato a future funzioni marketing analytics.
    utmSource: text('utmSource'),
    utmMedium: text('utmMedium'),
    utmCampaign: text('utmCampaign'),
    utmContent: text('utmContent'),
    utmTerm: text('utmTerm'),
    // ID del contatto ActiveCampaign (se source='activecampaign'). Permette
    // lookup O(1) per gestire gli eventi update di AC che arrivano dopo il
    // subscribe (es. Provenienza settata tardi → aggiornamento funnel).
    acContactId: text('acContactId'),
    // Flag impostato dal webhook AC quando il telefono ricevuto è strano
    // (es. meno di 9 cifre). Nell'UI è solo un triangolino accanto al
    // numero, non una nota di testo che occupa spazio.
    phoneSuspicious: boolean('phoneSuspicious').default(false).notNull(),
    // Lead self-booked tramite landing/webinar (es. webinar Video Editing 2026-05-12).
    // I lead self-booked appaiono in una sezione dedicata della dashboard Conferme,
    // dove vengono assegnati direttamente a un venditore (saltando il flusso GDO).
    isSelfBooked: boolean('isSelfBooked').default(false).notNull(),
    // Lancio Videoeditor (maggio 2026): marca i lead pescabili dal pool del lancio.
    // 'WEBINAR' = ha visto il webinar Zoom; 'NO_WEBINAR' = non l'ha visto; null = lead normale.
    launchBucket: text('launchBucket'),
    // Da quale infornata di ingresso arriva questo lead. Serve a isolare a
    // posteriori un blocco di lead entrati insieme, senza doverli ritrovare a
    // colpi di intervallo su createdAt. Primo uso: 'DB_LISTA133_20260915', i
    // lead della lista AC 133 finiti nel CRM per un errore di configurazione il
    // 15/09/2026. Null sui lead normali.
    intakeBatch: text('intakeBatch'),
    // Gruppo di prova "solo umani" (migr. 0040, PO 06/10/2026): primo uso
    // 'LANCIO_UMANI_20261007', 400 lead del lancio tolti al bot e dati ai GDO
    // 106 e 119. Resta anche se il lead cambia assegnatario. Null altrimenti.
    humanTestCohort: text('humanTestCohort'),
    // Lead di prova (migr. 0050, PO 25/10/2026): dato solo agli account di
    // prova e fuori da KPI, pool, bot, ActiveCampaign e webhook marketing
    // (src/lib/prova). Lo scrive solo scripts/diretta/prova-setup.ts, e
    // prova-pulizia.ts cancella soltanto i lead che lo hanno.
    isTest: boolean('isTest').default(false).notNull(),
    // Pool del lancio in cui sta il lead finché non è assegnato (migr. 0042,
    // PO 07/10/2026): 'VERGINI' = lead del lancio mai contattati dal bot dopo
    // la live, tolti al bot. Si azzera quando il TL lo assegna (GDO o bot).
    // Null = pool del lancio di sempre (ridati dal bot) o lead normale.
    lancioPool: text('lancioPool'),
    // Id stabile del contatto nel CRM marketing (migr. 0043): lo scrive la coda
    // del giorno (POST /api/marketing-leads) e viaggia negli eventi al marketing.
    marketingContactId: text('marketingContactId'),
    // Venditore a cui le Conferme devono dare l'appuntamento quando il GDO lo
    // fissa (migr. 0041, PO 06/10/2026): lead del lancio dati prima a un
    // venditore da chiamare e poi passati ai GDO. Il pannello Conferme lo
    // preseleziona. Null sui lead normali.
    reservedSalespersonId: text('reservedSalespersonId').references(() => users.id, { onDelete: 'set null' }),
    // Lancio "Web Developer AI" (ottobre 2026, migr. 0036). L'appartenenza al
    // lancio e' launchBucket='LANCIO_WEBDEV_2026' + funnel='Lancio Web Dev AI';
    // queste dicono come e' entrato e cosa ha scelto la sera della live.
    // Tutte NULL sui lead normali.
    lancioIngresso: text('lancioIngresso'),               // 'lista' | 'pulsante_webinar'
    lancioScelta: text('lancioScelta'),                   // 'chiamata_subito' | 'app_mattina' | 'app_pomeriggio' | 'app_dopodomani' | 'followup'
    lancioSceltaAt: timestamp('lancioSceltaAt', { withTimezone: true, mode: 'date' }),
    lancioCallNowAttempts: integer('lancioCallNowAttempts').default(0).notNull(),
    lancioCallNowNextAt: timestamp('lancioCallNowNextAt', { withTimezone: true, mode: 'date' }),
    lancioBotInfo: jsonb('lancioBotInfo'),
    status: text('status').default('NEW').notNull(),
    callCount: integer('callCount').default(0).notNull(),
    assignedToId: text('assignedToId').references(() => users.id),
    // Data della PRIMA presa in carico da parte di un operatore (migr. 0027).
    // Per i lead che arrivano da ActiveCampaign coincide con `createdAt`: nascono
    // già assegnati. Per i pool /import no — un lead caricato a luglio e
    // distribuito ad agosto entra nel funnel ad agosto, ed è lì che va contato.
    // Non viene riscritta dalle riassegnazioni (bot che restituisce, cambio GDO):
    // quel lead era già stato contato quando è entrato in circolo la prima volta.
    assignedAt: timestamp('assignedAt', { withTimezone: true, mode: 'date' }),
    lastCallDate: timestamp('lastCallDate', { withTimezone: true, mode: 'date' }),
    lastCallNote: text('lastCallNote'),
    recallNote: text('recallNote'),
    agendaSentAt: timestamp('agendaSentAt', { withTimezone: true, mode: 'date' }),
    // Esito dell'ultimo invio agenda dal canale bot: 'consegnato' | 'inviato' | 'fallito'.
    // Su 'inviato' (accettato da Twilio ma consegna non confermata, es. telefono
    // spento) il reinvio va BLOCCATO: arriverebbe doppio al ritorno online.
    // NULL = mai inviata dal bot (lead storici via ActiveCampaign/Spoki).
    agendaStatus: text('agendaStatus'),
    recallDate: timestamp('recallDate', { withTimezone: true, mode: 'date' }),
    // Settato quando un lead con richiamo programmato riceve esito NON_RISPOSTO:
    // indica "aveva un richiamo e non ha risposto" (badge sulla card). Azzerato
    // quando viene programmato un nuovo richiamo o il lead esce dalla pipeline.
    recallMissedAt: timestamp('recallMissedAt', { withTimezone: true, mode: 'date' }),
    appointmentDate: timestamp('appointmentDate', { withTimezone: true, mode: 'date' }),
    appointmentNote: text('appointmentNote'),
    appointmentCreatedAt: timestamp('appointmentCreatedAt', { withTimezone: true, mode: 'date' }),
    // Ultimo spostamento di un appuntamento già fissato (migr. 0044): la board
    // Conferme lo tratta come un fissaggio nuovo (src/lib/conferme/boardWindow.ts).
    appointmentMovedAt: timestamp('appointmentMovedAt', { withTimezone: true, mode: 'date' }),
    discardReason: text('discardReason'),

    // Conferme Flow
    confCall1At: timestamp('confCall1At', { withTimezone: true, mode: 'date' }),
    confCall2At: timestamp('confCall2At', { withTimezone: true, mode: 'date' }),
    confCall3At: timestamp('confCall3At', { withTimezone: true, mode: 'date' }),
    // Durata in secondi delle chiamate Conferme. NULL se il timer non è stato avviato.
    confCall1Duration: integer('confCall1Duration'),
    confCall2Duration: integer('confCall2Duration'),
    confCall3Duration: integer('confCall3Duration'),
    confVslSeen: boolean('confVslSeen').default(false).notNull(),
    confNeedsReschedule: boolean('confNeedsReschedule').default(false).notNull(),
    confSnoozeAt: timestamp('confSnoozeAt', { withTimezone: true, mode: 'date' }),
    confRecallNotes: text('confRecallNotes'),

    // Avviso bloccante sui richiami Conferme (migrazione 0032). Lo stato sta qui
    // e non su una tabella dedicata perché il trigger della 0019 già manda un
    // ping Broadcast 'leads' su crm:<companyId> a ogni UPDATE: il claim si
    // propaga a tutti gli schermi senza un canale o un evento in più.
    // Azzerate tutte e quattro da setConfermeSnooze a ogni nuovo richiamo.
    confAlertSnoozedUntil: timestamp('confAlertSnoozedUntil', { withTimezone: true, mode: 'date' }),
    confAlertClaimedById: text('confAlertClaimedById'),
    confAlertClaimedAt: timestamp('confAlertClaimedAt', { withTimezone: true, mode: 'date' }),
    confAlertHandledAt: timestamp('confAlertHandledAt', { withTimezone: true, mode: 'date' }),

    // "App da verificare" (migr. 0060, PO 07/11/2026): un'ora prima della call il bot
    // chiede la conferma della presenza ai lead confermati dalle Conferme il giorno
    // prima (POST /api/bot/verifica-presenza). Regole in src/lib/conferme/verificaBot.ts.
    // Come le confAlert*: nessuna scrittura tocca `version` o `updatedAt`.
    botVerificaApptAt: timestamp('botVerificaApptAt', { withTimezone: true, mode: 'date' }),
    botVerificaSentAt: timestamp('botVerificaSentAt', { withTimezone: true, mode: 'date' }),
    botVerificaEsito: text('botVerificaEsito'), // 'in_attesa' | 'confermato' | 'non_conferma' | 'risposta'
    botVerificaEsitoAt: timestamp('botVerificaEsitoAt', { withTimezone: true, mode: 'date' }),
    botVerificaRisposta: text('botVerificaRisposta'),
    botVerificaGestitaAt: timestamp('botVerificaGestitaAt', { withTimezone: true, mode: 'date' }),
    botVerificaSparitoAt: timestamp('botVerificaSparitoAt', { withTimezone: true, mode: 'date' }),
    botVerificaSparitoById: text('botVerificaSparitoById'),

    // Report strutturato scritto dal bot fissatore al momento dell'esito.
    // Forma attesa: { summary, painPoints[], budgetSignal, urgency, objections[], levaConsigliata }.
    // Renderizzato come card "🤖 Report Bot" nel ConfermeDrawer. Nullable: solo i lead bot lo hanno.
    botReport: jsonb('botReport'),

    confirmationsOutcome: text('confirmationsOutcome'),
    confirmationsDiscardReason: text('confirmationsDiscardReason'),
    confirmationsUserId: text('confirmationsUserId'),
    confirmationsTimestamp: timestamp('confirmationsTimestamp', { withTimezone: true, mode: 'date' }),
    salespersonAssigned: text('salespersonAssigned'),
    salespersonAssignedAt: timestamp('salespersonAssignedAt', { withTimezone: true, mode: 'date' }),
    salespersonUserId: text('salespersonUserId').references(() => users.id),
    // Check-in "Inizia trattativa": timbra quando il venditore apre il lead nel CRM
    // per condurre la trattativa. NULL = non ancora iniziata. Gatea l'accesso al
    // telefono/briefing lato venditore e l'esito non è registrabile se è NULL.
    negotiationStartedAt: timestamp('negotiationStartedAt', { withTimezone: true, mode: 'date' }),
    salespersonOutcome: text('salespersonOutcome'), // 'Chiuso' | 'Non chiuso' | 'Sparito'
    salespersonOutcomeNotes: text('salespersonOutcomeNotes'),
    salespersonOutcomeAt: timestamp('salespersonOutcomeAt', { withTimezone: true, mode: 'date' }),
    // Latch presenza (decisione PO 2026-07-17): settato alla PRIMA registrazione di
    // un esito Chiuso/Non chiuso, valore = appointmentDate del lead (il giorno in cui
    // ha presenziato). NON viene mai sovrascritto dai path di esito: uno "Sparito" a
    // un follow-up successivo NON cancella la presenza. È la base canonica di TUTTI
    // i conteggi presenze (bonus bisettimanale incluso).
    presentedAt: timestamp('presentedAt', { withTimezone: true, mode: 'date' }),
    closeProduct: text('closeProduct'), // 'advance' | 'gold' | 'exclusive'
    closeAmountEur: real('closeAmountEur'),
    // Upsell di un già cliente (migr. 0064, titolare 21/11/2026): la scheda è un
    // "Chiuso" che porta EURO nel fatturato del mese ma NON conta come chiusura
    // (né numero di chiusure, né closing rate, né bonus/premi a numero).
    // Leggere sempre tramite @/lib/kpi/chiusure (contaComeChiusura) o
    // @/lib/kpi/chiusureSql (chiusuraContataSql / nonUpsellSql).
    closeIsUpsell: boolean('closeIsUpsell').default(false).notNull(),
    notClosedReason: text('notClosedReason'),
    followUp1Date: timestamp('followUp1Date', { withTimezone: true, mode: 'date' }),
    followUp2Date: timestamp('followUp2Date', { withTimezone: true, mode: 'date' }),
    // "In lavorazione" (spec 2026-07-23): se valorizzato il lead è parcheggiato
    // senza data follow-up precisa ed esce dai bucket Scaduti/Oggi/Prossimi.
    inLavorazioneAt: timestamp('inLavorazioneAt', { withTimezone: true, mode: 'date' }),
    // Riapertura trattativa dallo Storico: inizio del ciclo corrente. Il tetto
    // dei 3 follow-up conta solo gli attempt con outcomeAt >= questa data.
    salesCycleStartAt: timestamp('salesCycleStartAt', { withTimezone: true, mode: 'date' }),

    // Scorta delle prime chiamate (migr. 0059, PO 29/10/2026): null = da
    // classificare (si vede come sempre), 'visibile', 'scorta' = nascosto al GDO
    // finché non si sblocca. Il trigger leads_scorta_reset le azzera quando il
    // lead cambia GDO o riceve una telefonata. Regole in src/lib/diretta/scorta.ts.
    scortaStato: text('scortaStato'),
    scortaDal: timestamp('scortaDal', { withTimezone: true, mode: 'date' }),

    // Optimistic Concurrency
    version: integer('version').default(1).notNull(),

    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        statusIdx: index('status_idx').on(table.status),
        assignedToIdx: index('assigned_to_idx').on(table.assignedToId),
        recallDateIdx: index('recall_date_idx').on(table.recallDate),
        appointmentDateIdx: index('appointment_date_idx').on(table.appointmentDate),
        confirmationsOutcomeIdx: index('confirmations_outcome_idx').on(table.confirmationsOutcome),
        assignedStatusIdx: index('assigned_status_idx').on(table.assignedToId, table.status),
        assignedRecallIdx: index('assigned_recall_idx').on(table.assignedToId, table.recallDate),
        overdueOutcomeIdx: index('leads_overdue_idx').on(table.salespersonUserId, table.appointmentDate, table.salespersonOutcome),
        // Poll richiami Conferme (~150k query/g): senza questo indice partiva un seq scan a chiamata
        confSnoozeIdx: index('leads_conf_snooze_idx').on(table.companyId, table.confSnoozeAt)
            .where(sql`"confirmationsOutcome" IS NULL AND "confSnoozeAt" IS NOT NULL`),
        // Idempotenza hard dei sync pool (review Task 3, spec 2026-07-20): due sync
        // concorrenti dello stesso mese non possono duplicare un contatto AC nel
        // bucket. Parziale: lead senza bucket o senza acContactId (import manuali,
        // webhook con duplicati voluti) restano liberi.
        bucketAcContactUq: uniqueIndex('leads_company_bucket_accontact_uq')
            .on(table.companyId, table.launchBucket, table.acContactId)
            .where(sql`"launchBucket" IS NOT NULL AND "acContactId" IS NOT NULL`),
    };
});

export const callLogs = pgTable('callLogs', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    userId: text('userId'),
    outcome: text('outcome').notNull(),
    note: text('note'),
    discardReason: text('discardReason'),
    scriptCompleted: boolean('scriptCompleted').default(false),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        userIdIdx: index('calllogs_user_id_idx').on(table.userId),
        userCreatedAtIdx: index('calllogs_user_created_at_idx').on(table.userId, table.createdAt),
        // Resa per tentativo (row_number PARTITION BY leadId ORDER BY createdAt,id):
        // senza questo indice il sort spillava ~12MB su disco a ogni caricamento.
        // Il prefisso leadId serve anche la timeline chiamate della ContactDrawer.
        leadCreatedIdIdx: index('calllogs_lead_created_id_idx').on(table.leadId, table.createdAt, table.id),
    };
});

export const leadEvents = pgTable('leadEvents', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    eventType: text('eventType').notNull(),
    userId: text('userId').references(() => users.id),

    fromSection: text('fromSection'),
    toSection: text('toSection'),

    metadata: jsonb('metadata'),

    timestamp: timestamp('timestamp', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        leadIdIdx: index('lead_events_lead_id_idx').on(table.leadId),
        userIdIdx: index('lead_events_user_id_idx').on(table.userId),
        // Conteggi gamification (checkAndAdvanceStage): copre companyId+userId+eventType+timestamp in index-only scan
        companyUserEventTsIdx: index('lead_events_company_user_event_ts_idx').on(table.companyId, table.userId, table.eventType, table.timestamp),
    };
});

export const breakSessions = pgTable('breakSessions', {
    id: text('id').primaryKey(),
    gdoUserId: text('gdoUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    dateLocal: text('dateLocal').notNull(),
    breakIndex: integer('breakIndex').notNull(),

    startTime: timestamp('startTime', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    endTime: timestamp('endTime', { withTimezone: true, mode: 'date' }),
    durationSeconds: integer('durationSeconds').default(0),

    status: text('status').default('in_corso').notNull(),
    exceededSeconds: integer('exceededSeconds').default(0),

    overrideFlag: boolean('overrideFlag').default(false),
    overrideReason: text('overrideReason'),

    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const notifications = pgTable('notifications', {
    id: text('id').primaryKey(),
    recipientUserId: text('recipientUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    metadata: jsonb('metadata'),
    status: text('status').default('unread').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    readAt: timestamp('readAt', { withTimezone: true, mode: 'date' }),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        companyRecipientIdx: index('notifications_company_recipient_idx').on(table.companyId, table.recipientUserId),
        // Il client Supabase (NotificationBell) filtra solo per recipientUserId + ORDER BY createdAt DESC: senza questo indice era un seq scan
        recipientCreatedIdx: index('notifications_recipient_created_idx').on(table.recipientUserId, table.createdAt.desc()),
    };
});

export const assignmentSettings = pgTable('assignmentSettings', {
    id: text('id').primaryKey(),
    mode: text('mode').default('equal').notNull(),
    settings: jsonb('settings'),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedBy: text('updatedBy').notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const importLogs = pgTable('importLogs', {
    id: text('id').primaryKey(),
    totalRows: integer('totalRows').notNull(),
    importedCount: integer('importedCount').notNull(),
    duplicateCount: integer('duplicateCount').notNull(),
    invalidCount: integer('invalidCount').notNull(),
    perGdoAssigned: jsonb('perGdoAssigned'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const sprints = pgTable('sprints', {
    id: text('id').primaryKey(),
    startTime: timestamp('startTime', { withTimezone: true, mode: 'date' }).notNull(),
    endTime: timestamp('endTime', { withTimezone: true, mode: 'date' }).notNull(),
    actualEndTime: timestamp('actualEndTime', { withTimezone: true, mode: 'date' }),
    status: text('status').default('active').notNull(),
    startedByManagerId: text('startedByManagerId').references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const shopItems = pgTable('shopItems', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    cost: integer('cost').notNull(),
    cssValue: text('cssValue').notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const userPurchases = pgTable('userPurchases', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    shopItemId: text('shopItemId').notNull().references(() => shopItems.id, { onDelete: 'cascade' }),
    purchasedAt: timestamp('purchasedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const coinTransactions = pgTable('coinTransactions', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const confirmationsNotes = pgTable('confirmationsNotes', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    authorId: text('authorId').notNull().references(() => users.id),
    text: text('text').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const internalAlerts = pgTable('internalAlerts', {
    id: text('id').primaryKey(),
    senderId: text('senderId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    receiverId: text('receiverId').references(() => users.id, { onDelete: 'cascade' }), // Nullable for broadcast
    message: text('message').notNull(),
    isRead: boolean('isRead').default(false).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});


export const calendarConnections = pgTable('calendarConnections', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().unique().references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').default('google').notNull(),
    accessToken: text('accessToken').notNull(),
    refreshToken: text('refreshToken').notNull(),
    tokenExpiry: timestamp('tokenExpiry', { withTimezone: true, mode: 'date' }).notNull(),
    primaryCalendarId: text('primaryCalendarId'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const calendarEvents = pgTable('calendarEvents', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    eventType: text('eventType').notNull(),
    googleEventId: text('googleEventId'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const teamGoals = pgTable('teamGoals', {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    targetCount: integer('targetCount').notNull(),
    currentCount: integer('currentCount').default(0).notNull(),
    deadline: timestamp('deadline', { withTimezone: true, mode: 'date' }).notNull(),
    rewardCoins: integer('rewardCoins').notNull(),
    goalType: text('goalType').default('database').notNull(),
    status: text('status').default('active').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const marketingBudgets = pgTable('marketingBudgets', {
    id: text('id').primaryKey(),
    funnel: text('funnel').notNull(),
    month: text('month').notNull(), // e.g. '2026-03'
    spentAmountEur: real('spentAmountEur').default(0).notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const monthlyTargets = pgTable('monthlyTargets', {
    id: text('id').primaryKey(),
    month: text('month').notNull(), // e.g. '2026-03'
    targetAppFissati: integer('targetAppFissati').default(0).notNull(),
    targetAppConfermati: integer('targetAppConfermati').default(0).notNull(),
    targetTrattative: integer('targetTrattative').default(0).notNull(),
    targetClosed: integer('targetClosed').default(0).notNull(),
    targetValoreContratti: real('targetValoreContratti').default(0).notNull(),
    workingDaysOverride: integer('workingDaysOverride'), // nullable — manager manual override
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (t) => ({
    monthCompanyUnique: unique('monthlyTargets_month_companyId_unique').on(t.month, t.companyId),
}));

export const dailyKpiSnapshots = pgTable('dailyKpiSnapshots', {
    id: text('id').primaryKey(),
    date: text('date').notNull(), // 'YYYY-MM-DD'
    fissaggioVariazionePerc: real('fissaggioVariazionePerc').default(0).notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (t) => ({
    dateCompanyUnique: unique('dailyKpiSnapshots_date_companyId_unique').on(t.date, t.companyId),
}));

// Snapshot per ogni fetch della pipeline GDO. Scritto solo quando il fingerprint
// (concat ordered IDs delle 3 tab) cambia rispetto al precedente, per evitare rumore
// da re-render. Serve a diagnosticare report di "lead spariti" confrontando snapshot consecutivi.
export const pipelineSnapshots = pgTable('pipelineSnapshots', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull(),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
    firstCallCount: integer('firstCallCount').notNull(),
    secondCallCount: integer('secondCallCount').notNull(),
    thirdCallCount: integer('thirdCallCount').notNull(),
    recallsCount: integer('recallsCount').notNull(),
    firstCallIds: jsonb('firstCallIds').$type<string[]>().notNull(),
    secondCallIds: jsonb('secondCallIds').$type<string[]>().notNull(),
    thirdCallIds: jsonb('thirdCallIds').$type<string[]>().notNull(),
    fingerprint: text('fingerprint').notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// Movimenti della scorta delle prime chiamate (migr. 0059, PO 29/10/2026):
// 'iniziale' / 'iniziale_scorta' (accensione: visibili e nascosti), 'vergini',
// 'caldi', 'nascosti' (arrivi classificati), 'sblocco' (30 tornati visibili),
// 'consumato' (un esito in prima chiamata), 'spenta'. Li legge il monitor di
// /import; tipi in src/lib/diretta/scortaDb.ts.
export const gdoScortaMovimenti = pgTable('gdoScortaMovimenti', {
    id: text('id').primaryKey(),
    companyId: text('companyId').notNull(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tipo: text('tipo').notNull(),
    quanti: integer('quanti').notNull(),
    leadIds: jsonb('leadIds').$type<string[]>(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    perGdo: index('gdo_scorta_mov_idx').on(t.companyId, t.userId, t.createdAt),
}));

// Regia dei lead (migr. 0062, PO 09/11/2026): una riga per ogni operazione fatta
// dall'admin in /admin/diretta/regia-lead, con prima e dopo dei campi toccati
// (lead e GDO) per poterla annullare dallo storico della pagina.
export const regiaOperazioni = pgTable('regiaOperazioni', {
    id: text('id').primaryKey(),
    companyId: text('companyId').notNull(),
    adminId: text('adminId').notNull(),
    /** sposta | al_bot | accantona | cima | scarta | doppione | togli_appuntamento | interruttori | annulla */
    tipo: text('tipo').notNull(),
    descrizione: text('descrizione').notNull(),
    quanti: integer('quanti').notNull(),
    /** { lead: [{ id, nome, prima, dopo }], gdo: [{ id, nome, prima, dopo }], extra } */
    dettaglio: jsonb('dettaglio').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    annullataAt: timestamp('annullataAt', { withTimezone: true, mode: 'date' }),
    annullataDa: text('annullataDa'),
    /** { ripristinati, saltati: [{ id, nome, motivo }] } */
    esitoAnnulla: jsonb('esitoAnnulla'),
}, (t) => ({
    perData: index('regia_operazioni_company_created_idx').on(t.companyId, t.createdAt),
}));

// Heartbeat DB come fonte di verità della presence Conferme (Task P1,
// 2026-07-05): il Realtime Supabase (channel `conferme_realtime_board`,
// vedi src/lib/confermePresence.ts) resta il segnale "instant" ma è
// inaffidabile su reti/tab instabili — gli operatori a volte non si vedono
// online a vicenda. Il client fa upsert ogni 45s + a ogni cambio attività;
// il Radar considera "presente" chi è fresco (< 90s) qui OPPURE visibile
// via Realtime. Scritture trascurabili (~4 operatori × 1 upsert/45s).
export const presenceHeartbeats = pgTable('presenceHeartbeats', {
    userId: text('userId').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    activity: text('activity').notNull(), // es. 'board' | 'call' | 'idle'
    leadId: text('leadId'),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).defaultNow().notNull(),
});

export const gdoNotes = pgTable('gdoNotes', {
    id: text('id').primaryKey(),
    gdoUserId: text('gdoUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    authorUserId: text('authorUserId').notNull().references(() => users.id),
    content: text('content').notNull(),
    category: text('category').notNull(), // 'formazione' | 'positivo' | 'negativo' | 'disciplinare'
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- QUEST SYSTEM ---
export const quests = pgTable('quests', {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    type: text('type').notNull(), // 'daily' | 'weekly'
    targetMetric: text('targetMetric').notNull(), // 'appointments_set' | 'calls_made' | 'leads_contacted'
    targetValue: integer('targetValue').notNull(),
    rewardXp: integer('rewardXp').notNull(),
    rewardCoins: integer('rewardCoins').notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    role: text('role').default('GDO').notNull(), // 'GDO' | 'CONFERME' | 'VENDITORE'
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const questProgress = pgTable('questProgress', {
    id: text('id').primaryKey(),
    questId: text('questId').notNull().references(() => quests.id),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    currentValue: integer('currentValue').default(0).notNull(),
    completed: boolean('completed').default(false).notNull(),
    completedAt: timestamp('completedAt', { withTimezone: true, mode: 'date' }),
    dateScope: text('dateScope').notNull(), // 'YYYY-MM-DD' for daily, 'YYYY-Wnn' for weekly
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        userIdIdx: index('quest_progress_user_id_idx').on(table.userId),
        userDateScopeIdx: index('quest_progress_user_date_idx').on(table.userId, table.dateScope),
    };
});

// --- ACHIEVEMENT / BADGE SYSTEM ---
export const achievements = pgTable('achievements', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    icon: text('icon').notNull(), // Lucide icon name (e.g. 'Phone', 'Trophy')
    category: text('category').notNull(), // 'calls' | 'appointments' | 'streak' | 'quests' | 'level' | 'leads' | 'coins'
    metric: text('metric').notNull(), // 'total_calls' | 'total_appointments' | 'current_streak' | 'total_quests_completed' | 'current_level' | 'total_leads_contacted' | 'total_coins_earned'
    tier1Target: integer('tier1Target').notNull(),
    tier2Target: integer('tier2Target').notNull(),
    tier3Target: integer('tier3Target').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const userAchievements = pgTable('userAchievements', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    achievementId: text('achievementId').notNull().references(() => achievements.id),
    tier: integer('tier').notNull(), // 1 = bronze, 2 = silver, 3 = gold
    unlockedAt: timestamp('unlockedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        userIdIdx: index('user_achievements_user_id_idx').on(table.userId),
        // Prevents race-condition double-unlocks (checkAchievements is called fire-and-forget from
        // multiple server actions in parallel — without this, two concurrent calls can both insert).
        uniqUserAchTier: unique('user_ach_tier_unique').on(table.userId, table.achievementId, table.tier),
    };
});

// --- LOOT DROP SYSTEM ---
export const lootDrops = pgTable('lootDrops', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    rarity: text('rarity').notNull(), // 'common' | 'rare' | 'epic' | 'legendary'
    rewardType: text('rewardType').notNull(), // 'coins' | 'coins_xp' | 'coins_title'
    rewardValue: integer('rewardValue').notNull(), // coins amount
    bonusXp: integer('bonusXp').default(0).notNull(), // extra XP for epic
    bonusTitle: text('bonusTitle'), // title string for legendary drops
    opened: boolean('opened').default(false).notNull(),
    openedAt: timestamp('openedAt', { withTimezone: true, mode: 'date' }),
    droppedAt: timestamp('droppedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- BOSS BATTLE SYSTEM ---
export const bossBattles = pgTable('bossBattles', {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    totalHp: integer('totalHp').notNull(),
    currentHp: integer('currentHp').notNull(),
    rewardCoins: integer('rewardCoins').notNull(),
    rewardXp: integer('rewardXp').default(0).notNull(),
    startTime: timestamp('startTime', { withTimezone: true, mode: 'date' }).notNull(),
    endTime: timestamp('endTime', { withTimezone: true, mode: 'date' }).notNull(),
    status: text('status').default('active').notNull(), // 'active' | 'defeated' | 'expired'
    createdBy: text('createdBy').references(() => users.id),
    defeatedAt: timestamp('defeatedAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const bossContributions = pgTable('bossContributions', {
    id: text('id').primaryKey(),
    battleId: text('battleId').notNull().references(() => bossBattles.id),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    damage: integer('damage').notNull(),
    action: text('action').notNull(), // 'appointment_set' | 'manual'
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- SEASONAL EVENTS ---
export const seasonalEvents = pgTable('seasonalEvents', {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    theme: text('theme').notNull(), // 'spring' | 'summer' | 'halloween' | 'christmas' | 'custom'
    startDate: timestamp('startDate', { withTimezone: true, mode: 'date' }).notNull(),
    endDate: timestamp('endDate', { withTimezone: true, mode: 'date' }).notNull(),
    xpMultiplier: real('xpMultiplier').default(1).notNull(),
    coinsMultiplier: real('coinsMultiplier').default(1).notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    creatureDropBoost: boolean('creatureDropBoost').default(false).notNull(),
    createdBy: text('createdBy').references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const weeklyGamificationRules = pgTable('weeklyGamificationRules', {
    id: text('id').primaryKey(),
    month: text('month').notNull(), // e.g. '2026-03'
    targetTier1: integer('targetTier1').default(10).notNull(),
    rewardTier1: real('rewardTier1').default(135).notNull(),
    targetTier2: integer('targetTier2').default(13).notNull(),
    rewardTier2: real('rewardTier2').default(270).notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (t) => ({
    monthCompanyUnique: unique('weeklyGamificationRules_month_companyId_unique').on(t.month, t.companyId),
}));

// --- FENICE UNIVERSE: CREATURE SYSTEM ---
export const creatures = pgTable('creatures', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    rarity: text('rarity').notNull(), // 'common' | 'rare' | 'epic' | 'legendary'
    element: text('element').notNull(), // 'fuoco' | 'terra' | 'acqua' | 'aria' | 'luce' | 'ombra'
    imageUrl: text('imageUrl'),
    baseXpBonus: real('baseXpBonus').notNull(), // 0.02 common, 0.05 rare, 0.10 epic, 0.15 legendary
    baseCoinBonus: real('baseCoinBonus').notNull(), // 0.01 common, 0.03 rare, 0.05 epic, 0.10 legendary
    maxLevel: integer('maxLevel').default(10).notNull(),
    isActive: boolean('isActive').default(true).notNull(),
});

export const userCreatures = pgTable('userCreatures', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    creatureId: text('creatureId').notNull().references(() => creatures.id),
    level: integer('level').default(1).notNull(),
    xpFed: integer('xpFed').default(0).notNull(),
    isEquipped: boolean('isEquipped').default(false).notNull(),
    obtainedAt: timestamp('obtainedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        userIdIdx: index('user_creatures_user_id_idx').on(table.userId),
    };
});

export const adventureProgress = pgTable('adventureProgress', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    currentStage: integer('currentStage').default(1).notNull(),
    currentBossHp: integer('currentBossHp'), // nullable — NULL if not in boss fight
    lastStageCompletedAt: timestamp('lastStageCompletedAt', { withTimezone: true, mode: 'date' }),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const adventureBosses = pgTable('adventureBosses', {
    id: text('id').primaryKey(),
    stageNumber: integer('stageNumber').notNull(), // 10, 20, 30, ...
    name: text('name').notNull(),
    description: text('description').notNull(),
    imageUrl: text('imageUrl'),
    totalHp: integer('totalHp').notNull(),
    element: text('element').notNull(),
    rewardCreatureId: text('rewardCreatureId').references(() => creatures.id),
    rewardCoins: integer('rewardCoins').notNull(),
    rewardTitle: text('rewardTitle'),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const actionChests = pgTable('actionChests', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    chestType: text('chestType').notNull(), // 'bronze' | 'silver' | 'gold' | 'platinum' | 'boss'
    requiredMetric: text('requiredMetric').notNull(), // 'chiamate' | 'fissaggi' | 'conferme' | 'presenze' | 'chiusure'
    requiredValue: integer('requiredValue').notNull(),
    currentValue: integer('currentValue').default(0).notNull(),
    isReady: boolean('isReady').default(false).notNull(),
    openedAt: timestamp('openedAt', { withTimezone: true, mode: 'date' }),
    rewardCreatureId: text('rewardCreatureId').references(() => creatures.id),
    rewardCoins: integer('rewardCoins'),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- FENICE UNIVERSE: TEAM RPG (CONFERME) ---
export const teamRpgProfile = pgTable('teamRpgProfile', {
    id: text('id').primaryKey(),
    teamName: text('teamName').default('Team Conferme').notNull(),
    level: integer('level').default(1).notNull(),
    totalXp: integer('totalXp').default(0).notNull(),
    currentStage: integer('currentStage').default(1).notNull(),
    currentBossHp: integer('currentBossHp'), // nullable
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const teamCreatures = pgTable('teamCreatures', {
    id: text('id').primaryKey(),
    teamId: text('teamId').notNull().references(() => teamRpgProfile.id),
    creatureId: text('creatureId').notNull().references(() => creatures.id),
    level: integer('level').default(1).notNull(),
    xpFed: integer('xpFed').default(0).notNull(),
    isEquipped: boolean('isEquipped').default(false).notNull(),
    obtainedAt: timestamp('obtainedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    contributedByUserId: text('contributedByUserId').references(() => users.id),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- FENICE UNIVERSE: TRADING & DUELS ---
export const tradingOffers = pgTable('tradingOffers', {
    id: text('id').primaryKey(),
    fromUserId: text('fromUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    toUserId: text('toUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    offeredCreatureId: text('offeredCreatureId').notNull().references(() => userCreatures.id),
    requestedCreatureId: text('requestedCreatureId').notNull().references(() => userCreatures.id),
    status: text('status').default('pending').notNull(), // 'pending' | 'accepted' | 'rejected'
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

export const duels = pgTable('duels', {
    id: text('id').primaryKey(),
    challengerId: text('challengerId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    opponentId: text('opponentId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    metric: text('metric').notNull(), // 'fissaggi' | 'chiamate'
    duration: integer('duration').notNull(), // minutes
    startTime: timestamp('startTime', { withTimezone: true, mode: 'date' }).notNull(),
    endTime: timestamp('endTime', { withTimezone: true, mode: 'date' }).notNull(),
    challengerScore: integer('challengerScore').default(0).notNull(),
    opponentScore: integer('opponentScore').default(0).notNull(),
    winnerId: text('winnerId').references(() => users.id),
    rewardCoins: integer('rewardCoins').notNull(),
    status: text('status').default('active').notNull(), // 'active' | 'completed'
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// Aggiustamenti manuali admin (presenze GDO, chiusure Conferme)
export const manualAdjustments = pgTable('manualAdjustments', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull(),
    type: text('type').notNull(), // 'presenze' | 'chiusure'
    count: integer('count').notNull().default(1),
    note: text('note'),
    addedByUserId: text('addedByUserId').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// Monthly lead upload target for the "Panoramica Generale" admin dashboard.
// baseline + live CRM count = ACT shown in the table.
// baselineSetAt is the timestamp at which the baseline was last saved: only leads
// created AFTER this timestamp are summed on top of the baseline (to avoid
// double-counting leads that were already part of the baseline snapshot).
// Obiettivi di fatturato INDIVIDUALI dei venditori, per mese (PO 29/10/2026,
// migr. 0057). Un mese senza riga prende l'ultima riga precedente del venditore
// (src/lib/venditore/obiettivi.ts). Si cambiano da /kpi-venditori.
export const salesMonthlyTargets = pgTable('salesMonthlyTargets', {
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    yearMonth: text('yearMonth').notNull(), // 'YYYY-MM' (Europe/Rome)
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    target1Eur: real('target1Eur'),
    target2Eur: real('target2Eur'),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedBy: text('updatedBy'),
}, (table) => ({
    pk: primaryKey({ columns: [table.salesUserId, table.yearMonth] }),
}));

export const monthlyLeadTargets = pgTable('monthlyLeadTargets', {
    id: text('id').primaryKey(),
    yearMonth: text('yearMonth').notNull().unique(), // 'YYYY-MM' (Europe/Rome)
    targetNuovi: integer('targetNuovi').notNull(),
    targetDatabase: integer('targetDatabase').notNull(),
    workingDays: integer('workingDays').notNull(),
    baselineNuovi: integer('baselineNuovi').default(0).notNull(),
    baselineDatabase: integer('baselineDatabase').default(0).notNull(),
    baselineSetAt: timestamp('baselineSetAt', { withTimezone: true, mode: 'date' }),
    // Monthly metric targets for the "Numeri mensili" overview table.
    // Stored as real to allow fractional targets (e.g. target presenze = 176.4).
    // TARGET/DAY = monthly / workingDays; TARGET PREV = daily × elapsed working days.
    targetAppMonthly: real('targetAppMonthly').default(0).notNull(),
    targetConfMonthly: real('targetConfMonthly').default(0).notNull(),
    targetPresMonthly: real('targetPresMonthly').default(0).notNull(),
    targetCloseMonthly: real('targetCloseMonthly').default(0).notNull(),
    targetFatturatoMonthly: real('targetFatturatoMonthly').default(0).notNull(),
    // Target percentuali manuali (% conversione di tappa). Se > 0 sovrascrivono
    // le percentuali a cascata calcolate in getMetricsOverview; se 0 fallback su
    // cascata (targetConfMonthly / targetAppMonthly, ecc.).
    targetAppPct: real('targetAppPct').default(0).notNull(),
    targetConfPct: real('targetConfPct').default(0).notNull(),
    targetPresPct: real('targetPresPct').default(0).notNull(),
    targetClosePct: real('targetClosePct').default(0).notNull(),
    // Extra offsets: difference between the Excel "Numeri Mensili" totals and the
    // per-funnel delta sums. Added on top of funnel totals in getMetricsOverview.
    appExtra: integer('appExtra').default(0).notNull(),
    confermeExtra: integer('confermeExtra').default(0).notNull(),
    trattativeExtra: integer('trattativeExtra').default(0).notNull(),
    closeExtra: integer('closeExtra').default(0).notNull(),
    fatturatoExtraEur: real('fatturatoExtraEur').default(0).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// --- ACTIVECAMPAIGN INTAKE FAILURES ---
// Traccia i contatti AC che non sono stati importati nel CRM. Il manager
// può esaminare i dettagli, andare a verificare su AC e segnare come
// risolto, oppure forzare un retry via la UI /lead-automatici.
export const acIntakeFailures = pgTable('acIntakeFailures', {
    id: text('id').primaryKey(),
    acContactId: text('acContactId'),
    reason: text('reason').notNull(),
    provenienza: text('provenienza'),
    email: text('email'),
    phoneRaw: text('phoneRaw'),
    payload: jsonb('payload'),
    resolvedAt: timestamp('resolvedAt', { withTimezone: true, mode: 'date' }),
    resolvedBy: text('resolvedBy').references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        createdIdx: index('ac_intake_failures_created_idx').on(table.createdAt),
        resolvedIdx: index('ac_intake_failures_resolved_idx').on(table.resolvedAt),
    };
});

// --- LEAD SURVEYS (Sondaggi lead: GDO, Conferme, Venditore) ---
// One survey per lead per role (unique constraint on leadId).
// Multi-select fields stored as text[]; single-choice as text with
// enum values enforced at application layer (see src/lib/surveys/questions.ts).
// Filtro globale: applicabile SOLO a lead con funnel != 'database'.
export const gdoLeadSurveys = pgTable('gdoLeadSurveys', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().unique().references(() => leads.id, { onDelete: 'cascade' }),
    gdoUserId: text('gdoUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Single-choice
    ageRange: text('ageRange'),              // '18-24'|'25-35'|'35-45'|'45-55'|'55+'
    occupation: text('occupation'),          // 'disoccupato'|'studente'|'full_time'|'part_time'|'p_iva'|'pensionato'
    mainProblem: text('mainProblem'),        // 'economico'|'insoddisfatto'|'tempo'|'competenze'
    digitalKnow: text('digitalKnow'),        // 'nulla'|'ha_visto'|'conosce'|'esperto'
    changeWithin: text('changeWithin'),      // '<30gg'|'30-90gg'|'indefinito'
    changeSince: text('changeSince'),        // '<6m'|'6-12m'|'>12m'
    // Single-choice (erano multi — convertiti 2026-04-17)
    requestReason: text('requestReason'),   // 'corso'|'valuta'|'info'|'curiosita'
    expectation: text('expectation'),       // 'info'|'materiale_gratis'|'comprare'|'capire'
    // Completion & early-exit
    completed: boolean('completed').default(false).notNull(),
    earlyExitReason: text('earlyExitReason'), // 'no_budget'|'solo_corso_10h'|'curioso'|'altro'|null
    // Anti-gaming
    fillDurationMs: integer('fillDurationMs'),
    suspicious: boolean('suspicious').default(false).notNull(),
    invalidatedBy: text('invalidatedBy').references(() => users.id),
    invalidatedAt: timestamp('invalidatedAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        gdoUserIdx: index('gdo_surveys_user_idx').on(table.gdoUserId),
        createdAtIdx: index('gdo_surveys_created_idx').on(table.createdAt),
    };
});

export const confermeLeadSurveys = pgTable('confermeLeadSurveys', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().unique().references(() => leads.id, { onDelete: 'cascade' }),
    confermeUserId: text('confermeUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    remembersAppt: boolean('remembersAppt'),
    watchedVideo: boolean('watchedVideo'),
    confirmed: boolean('confirmed'),
    whyNot: text('whyNot'),                 // 'non_risponde'|'non_interessato'|'no_soldi'|'posticipa_senza_data'|null
    // Diagnosi/qualifica (Parte A)
    works: boolean('works'),                          // "lavora / non lavora"
    // Briefing venditore (Parte B) — stessa forma del botReport
    summary: text('summary'),
    painPoints: text('painPoints').array(),
    urgency: text('urgency'),                          // 'alta'|'media'|'bassa'
    budgetSignal: text('budgetSignal'),               // 'ok'|'incerto'|'no'
    objections: text('objections').array(),
    levaConsigliata: text('levaConsigliata'),
    fillDurationMs: integer('fillDurationMs'),
    suspicious: boolean('suspicious').default(false).notNull(),
    invalidatedBy: text('invalidatedBy').references(() => users.id),
    invalidatedAt: timestamp('invalidatedAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        confermeUserIdx: index('conferme_surveys_user_idx').on(table.confermeUserId),
        createdAtIdx: index('conferme_surveys_created_idx').on(table.createdAt),
    };
});

export const salesLeadSurveys = pgTable('salesLeadSurveys', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().unique().references(() => leads.id, { onDelete: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Multi-select
    problemSignals: text('problemSignals').array(),   // ['problema_specifico','gia_provato','situazione_concreta','nessuna']
    urgencySignals: text('urgencySignals').array(),   // ['entro_3m','non_sostenibile','data_certa','nessuna']
    // Single-choice
    priceReaction: text('priceReaction'),             // 'avanti'|'modalita_pagamento'|'alto'|'non_posso'|'evita'
    fillDurationMs: integer('fillDurationMs'),
    suspicious: boolean('suspicious').default(false).notNull(),
    invalidatedBy: text('invalidatedBy').references(() => users.id),
    invalidatedAt: timestamp('invalidatedAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        salesUserIdx: index('sales_surveys_user_idx').on(table.salesUserId),
        createdAtIdx: index('sales_surveys_created_idx').on(table.createdAt),
    };
});

// Storia degli esiti venditore: un record per ogni tentativo/esito su un lead.
// leads.* resta lo stato "corrente" per KPI/board; questa tabella è la storia
// su cui gira l'analytics performance (motivi, funnel follow-up, tentativi medi).
export const salesAttempts = pgTable('salesAttempts', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // 0 = esito post-appuntamento; 1..3 = follow-up successivi.
    attemptNumber: integer('attemptNumber').notNull(),
    outcome: text('outcome').notNull(),            // 'Chiuso' | 'Non chiuso' | 'Perso' | 'Sparito'
    notClosedReason: text('notClosedReason'),      // uno degli 8 motivi (solo Non chiuso/Perso)
    nextFollowUpDate: timestamp('nextFollowUpDate', { withTimezone: true, mode: 'date' }), // solo se Non chiuso
    closeProduct: text('closeProduct'),            // 'advance'|'gold'|'exclusive' (solo Chiuso)
    closeAmountEur: real('closeAmountEur'),        // solo Chiuso
    // Data effettiva dell'esito (mirror di leads.salespersonOutcomeAt): usata per i bounds periodo.
    outcomeAt: timestamp('outcomeAt', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
}, (table) => {
    return {
        leadIdx: index('sales_attempts_lead_idx').on(table.leadId),
        userDateIdx: index('sales_attempts_user_date_idx').on(table.salesUserId, table.outcomeAt),
        companyDateIdx: index('sales_attempts_company_date_idx').on(table.companyId, table.outcomeAt),
    };
});

// Focus di coaching settimanale assegnato dal manager al venditore.
export const salesWeeklyFocus = pgTable('salesWeeklyFocus', {
    id: text('id').primaryKey(),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    weekStart: text('weekStart').notNull(),        // 'YYYY-MM-DD' = lunedì (Rome)
    objection: text('objection'),                  // uno degli 8 motivi (nullable)
    taskNote: text('taskNote').notNull().default(''),
    createdBy: text('createdBy').notNull().references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
}, (table) => {
    return {
        weekUnique: uniqueIndex('sales_weekly_focus_user_week_uq').on(table.companyId, table.salesUserId, table.weekStart),
    };
});

// Registro dei pool di /import (spec 2026-07-20-database-month-pools).
// Una riga per bucket: i DATABASE_MONTH sono creati dal sync AC per mese
// ('DB_2025_09'...), BLACK_SUMMER è backfillata dalla migrazione 0023.
// archivedAt != null = card nascosta su /import; i lead del bucket non si toccano.
export const launchPools = pgTable('launchPools', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    bucket: text('bucket').notNull(),
    kind: text('kind').notNull(), // 'DATABASE_MONTH' | 'LAUNCH'
    label: text('label').notNull(),
    monthKey: text('monthKey'), // 'YYYY-MM' per i DATABASE_MONTH, null per i lanci
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    createdBy: text('createdBy'),
    archivedAt: timestamp('archivedAt', { withTimezone: true, mode: 'date' }),
    archivedBy: text('archivedBy'),
}, (table) => {
    return {
        bucketUnique: uniqueIndex('launch_pools_company_bucket_uq').on(table.companyId, table.bucket),
    };
});

// Turni venditori dei lanci (spec 2026-09-14 §3.1, migrazione 0037).
// kind: 'SERA' | 'GIORNO_DOPO'. Soft delete con removedAt: la storia dei turni
// sta qui perché leadEvents esige un leadId. Round robin: vedi lib/lancio/slots.ts.
export const launchShifts = pgTable('launchShifts', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    bucket: text('bucket').notNull(),
    kind: text('kind').notNull(),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    lastAssignedAt: timestamp('lastAssignedAt', { withTimezone: true, mode: 'date' }),
    removedAt: timestamp('removedAt', { withTimezone: true, mode: 'date' }),
    removedBy: text('removedBy').references(() => users.id),
    createdBy: text('createdBy').references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        shiftUnique: uniqueIndex('launch_shifts_uq').on(table.bucket, table.kind, table.salesUserId),
        bucketKindIdx: index('launch_shifts_bucket_kind_idx').on(table.companyId, table.bucket, table.kind),
    };
});

// Per-funnel monthly baseline table shown in "Panoramica Generale".
// - leadCount / fatturatoEur / spesaEur are ABSOLUTE values (edited directly).
// - appDelta / confermeDelta / trattativeDelta / closeDelta are DELTAS summed
//   with the live CRM count for that funnel in that month. When the admin edits
//   a displayed value, we store new_delta = new_value - current_crm_count — so
//   subsequent CRM changes still update the counter automatically.
// - dataPrimoSottoSoglia + statoSegnalazione track the alert state: when close%
//   drops below 1% (strictly), the date is recorded and status becomes PRE_RISK;
//   after 7 days without recovery, status becomes ALLERT. When close% returns
//   above 1%, both fields reset.
export const monthlyFunnelBaselines = pgTable('monthlyFunnelBaselines', {
    id: text('id').primaryKey(),
    yearMonth: text('yearMonth').notNull(), // 'YYYY-MM'
    funnelName: text('funnelName').notNull(), // stored UPPER CASE (case-insensitive match with leads.funnel)
    // Absolute values (no summing)
    leadCount: integer('leadCount').default(0).notNull(),
    // Deltas summed with live CRM counts
    appDelta: integer('appDelta').default(0).notNull(),
    confermeDelta: integer('confermeDelta').default(0).notNull(),
    trattativeDelta: integer('trattativeDelta').default(0).notNull(),
    closeDelta: integer('closeDelta').default(0).notNull(),
    // Revenue / ad spend — manual
    fatturatoEur: real('fatturatoEur').default(0).notNull(),
    spesaEur: real('spesaEur').default(0).notNull(),
    // Alert state
    dataPrimoSottoSoglia: timestamp('dataPrimoSottoSoglia', { withTimezone: true, mode: 'date' }),
    statoSegnalazione: text('statoSegnalazione').default('OK').notNull(), // 'OK' | 'PRE_RISK' | 'ALLERT'
    // Timestamp in cui la baseline leadCount è stata impostata. Solo i lead
    // creati DOPO questa data si sommano al leadCount nel display (così
    // l'import automatico aggiunge i nuovi lead al totale del funnel).
    baselineSetAt: timestamp('baselineSetAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        unqYmFunnel: unique('funnel_baseline_unique').on(table.yearMonth, table.funnelName),
    };
});

// Portafoglio clienti post-vendita (entità separata dai leads).
// Per ora ospita solo i clienti del corso SMM (Social Media Manager) già paganti.
// Inserimento manuale; nessun automatismo dal funnel leads.
// Workflow follow-up:
//   1. Cliente aggiunto → presente in "Pacchetto Clienti" (master, sempre)
//   2. Venditore spunta followUpMessageSent → outcome auto = 'IN_TRATTATIVA'
//   3. Venditore traccia followUpResponded / appointmentSet
//   4. Esito finale: outcome = 'CHIUSO' (con upsellAmountEur) | 'NON_CHIUSO'
export const customerPortfolios = pgTable('customerPortfolios', {
    id: text('id').primaryKey(),
    salespersonUserId: text('salespersonUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),

    // Anagrafica
    firstName: text('firstName').notNull(),
    lastName: text('lastName').notNull(),
    email: text('email'),
    phone: text('phone'),

    // Contratto firmato
    course: text('course').default('SMM').notNull(), // 'SMM' (per ora unico)
    packageType: text('packageType').notNull(), // 'ADVANCE' | 'GOLD' | 'EXCLUSIVE'
    contractAmountEur: real('contractAmountEur').notNull(),
    contractSignedAt: timestamp('contractSignedAt', { withTimezone: true, mode: 'date' }).notNull(),

    // Follow-up workflow
    followUpMessageSent: boolean('followUpMessageSent').default(false).notNull(),
    followUpMessageSentAt: timestamp('followUpMessageSentAt', { withTimezone: true, mode: 'date' }),
    followUpResponded: boolean('followUpResponded'), // null = non valutato
    appointmentSet: boolean('appointmentSet'), // null = non valutato (include "risentito")

    // Esito upsell
    outcome: text('outcome'), // null | 'IN_TRATTATIVA' | 'CHIUSO' | 'NON_CHIUSO'
    upsellAmountEur: real('upsellAmountEur'), // valorizzato solo se outcome='CHIUSO'

    notes: text('notes'),

    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
}, (table) => {
    return {
        salespersonIdx: index('customer_portfolios_salesperson_idx').on(table.salespersonUserId),
        outcomeIdx: index('customer_portfolios_outcome_idx').on(table.outcome),
        signedAtIdx: index('customer_portfolios_signed_at_idx').on(table.contractSignedAt),
    };
});

// Settings globali chiave-valore (override modificabili da admin senza redeploy).
// Use case attuale: CPL per il calcolo Costo per Appuntamento / Costo per Contratto
// nella Dashboard Operativa Aziendale. Generica per ospitare altri parametri futuri.
export const appSettings = pgTable('appSettings', {
    key: text('key').primaryKey(),
    value: text('value').notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedBy: text('updatedBy'),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' })
});

// Outbox queue per i webhook al CRM marketing esterno.
// Ogni evento del funnel (appointment.set, appointment.outcome, deal.assigned,
// deal.closed_won, deal.closed_lost) genera una riga qui. Il worker drainer
// (cron + after() inline) la consuma con retry esponenziale.
export const marketingWebhookDeliveries = pgTable('marketingWebhookDeliveries', {
    id: text('id').primaryKey(),                                   // = eventId (UUID v4 deterministic)
    eventType: text('eventType').notNull(),                        // 'appointment.set' | 'appointment.outcome' | 'deal.assigned' | 'deal.closed_won' | 'deal.closed_lost'
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').notNull(),                           // envelope completo già pronto da firmare
    targetUrl: text('targetUrl').notNull(),                        // URL del receiver (snapshot al momento dell'enqueue)

    status: text('status').default('pending').notNull(),           // 'pending' | 'delivered' | 'failed_permanent' | 'dead'
    attempts: integer('attempts').default(0).notNull(),
    lastAttemptAt: timestamp('lastAttemptAt', { withTimezone: true, mode: 'date' }),
    nextAttemptAt: timestamp('nextAttemptAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    deliveredAt: timestamp('deliveredAt', { withTimezone: true, mode: 'date' }),

    lastResponseStatus: integer('lastResponseStatus'),
    lastError: text('lastError'),                                  // troncato a 1000 char in app

    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => {
    return {
        statusNextIdx: index('mkt_webhook_status_next_idx').on(t.status, t.nextAttemptAt),
        leadIdx: index('mkt_webhook_lead_idx').on(t.leadId),
        eventTypeIdx: index('mkt_webhook_event_type_idx').on(t.eventType),
    };
});

// ═══════════════════════════════════════════════════════════════════════════════
// MARKETING TABLES (ex crm-marketing repo, assorbito 2026-05-29)
// Schema portato da docs/merge-marketing-schema.md. Convenzioni:
//   - Tutte le marketing table hanno companyId FK su companies con onUpdate cascade.
//   - DB column names in snake_case per compat col loro raw SQL legacy (se servisse).
//   - Fix applicati durante port (vedi schema doc §"PK rewrites needed"):
//     * marketing_targets PK → (companyId, id) con id default 1
//     * ad_scripts PK → (companyId, ad_name_normalized) (era cross-tenant collision)
//     * ac_sync_state PK → (companyId) single-row
//   - Numeric: numeric(14,4) per cost metrics, numeric(10,2) per €.
//   - Counter: bigint per impressions/clicks/leads_meta.
// ═══════════════════════════════════════════════════════════════════════════════

// Funnel config per-tenant (Meta account, AC list, provenienza patterns).
// Sostituisce la vecchia hardcoded src/lib/funnels.ts.
export const companyFunnels = pgTable('company_funnels', {
    companyId: text('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),                                                // slug funnel ('telegram', 'corso10ore', etc.)
    name: text('name').notNull(),
    metaAccount: text('meta_account'),                                       // act_XXXX Meta ad-account id
    metaKeyword: text('meta_keyword'),                                       // keyword filtro Meta ads
    acList: text('ac_list'),                                                 // ActiveCampaign list name
    acSalesTagId: text('ac_sales_tag_id'),
    acProvenienzaPatterns: jsonb('ac_provenienza_patterns').$type<string[]>().notNull().default([]),
    color: text('color').default('bg-slate-500').notNull(),
    sortOrder: integer('sort_order').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.id] }),
}));

// EAV cache per metriche ActiveCampaign. Una riga per (company, funnel, day, metric).
// Today (Europe/Rome) NON è mai cached, solo le righe per giorni passati.
export const acDailyMetrics = pgTable('ac_daily_metrics', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    funnelId: text('funnel_id').notNull(),
    date: date('date').notNull(),                                            // YYYY-MM-DD
    metric: text('metric').notNull(),                                        // 'leads' | 'leads_by_ad'
    payload: jsonb('payload').notNull(),                                     // shape dipende da metric
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.funnelId, t.date, t.metric] }),
    // 2026-07-05: droppato ac_daily_metrics_company_funnel_date_idx (mai usato, Disk IO)
}));

// Mirror per-contact dei record ActiveCampaign. Popolato da ac-sync cron.
export const acContacts = pgTable('ac_contacts', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    contactId: text('contact_id').notNull(),                                 // AC contact id
    email: text('email'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    phone: text('phone'),
    cdate: timestamp('cdate', { withTimezone: true, mode: 'date' }).notNull(),   // AC created
    udate: timestamp('udate', { withTimezone: true, mode: 'date' }),             // AC updated
    funnelId: text('funnel_id'),                                             // resolved da provenienza
    provenienzaRaw: text('provenienza_raw'),                                 // custom field AC id=2
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmTerm: text('utm_term'),                                               // ad_name
    utmContent: text('utm_content'),
    isCliente: boolean('is_cliente').default(false).notNull(),               // tag id=35 'Cliente'
    contractDate: date('contract_date'),                                     // earliest cdate del Cliente tag
    contractValue: numeric('contract_value', { precision: 12, scale: 2 }),  // custom field id=43
    syncedAt: timestamp('synced_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    manuallyExcluded: boolean('manually_excluded').default(false).notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.contactId] }),
}));

// Cursore sync incrementale AC. Una riga per company.
export const acSyncState = pgTable('ac_sync_state', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    key: text('key').notNull(),                                              // attualmente solo 'last_synced_at'
    value: text('value').notNull(),                                          // ISO timestamp
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.key] }),                      // widened da single-col per future keys
}));

// Per-ad per-day Meta Ads insights cache.
export const adsDailyInsights = pgTable('ads_daily_insights', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    adId: text('ad_id').notNull(),
    date: date('date').notNull(),
    accountId: text('account_id').notNull(),                                 // act_XXXX
    funnelId: text('funnel_id').notNull(),
    campaignName: text('campaign_name'),
    adsetName: text('adset_name'),
    adName: text('ad_name'),
    spend: numeric('spend', { precision: 14, scale: 4 }).notNull(),
    impressions: bigint('impressions', { mode: 'number' }).notNull(),
    clicks: bigint('clicks', { mode: 'number' }).notNull(),
    cpm: numeric('cpm', { precision: 14, scale: 4 }).notNull(),
    ctr: numeric('ctr', { precision: 14, scale: 4 }).notNull(),
    cpc: numeric('cpc', { precision: 14, scale: 4 }).notNull(),
    leadsMeta: integer('leads_meta').notNull(),
    effectiveStatus: text('effective_status'),
    postUrl: text('post_url'),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.adId, t.date] }),
    // 2026-07-05: droppato ads_daily_insights_company_funnel_date_idx (mai usato, Disk IO)
}));

// Marker "fetched" — conferma che per (company, funnel, date) i dati Meta sono
// stati pull-ati, anche se zero ads. Distingue "nessun ad" da "non ancora sincronizzato".
export const adsDailyFetches = pgTable('ads_daily_fetches', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    funnelId: text('funnel_id').notNull(),
    date: date('date').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.funnelId, t.date] }),
}));

// Spend account-level Meta (no keyword filter). Cattura brand/test ads fuori funnel.
export const metaAccountDaily = pgTable('meta_account_daily', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    accountId: text('account_id').notNull(),                                 // act_XXXX
    date: date('date').notNull(),
    spend: numeric('spend', { precision: 14, scale: 4 }).notNull(),
    impressions: bigint('impressions', { mode: 'number' }).notNull(),
    clicks: bigint('clicks', { mode: 'number' }).notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.accountId, t.date] }),
}));

// Target dashboard (CAC, AOV, lead targets, ROAS).
// NOTA fix port: id era hardcoded a 1 + PK su (id) col rischio collision cross-tenant.
// PK ora (companyId, id) con id default 1 — una row per company.
// I lead_target_* funnel-specific sono Fenice-only legacy; in futuro refactor
// in child table marketing_funnel_targets (companyId, funnelId, leadTarget).
export const marketingTargets = pgTable('marketing_targets', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    id: integer('id').default(1).notNull(),                                  // hardcoded 1 — single row per company
    aov: numeric('aov', { precision: 10, scale: 2 }).notNull(),
    cac: numeric('cac', { precision: 10, scale: 2 }).notNull(),
    costApp: numeric('cost_app', { precision: 10, scale: 2 }).notNull(),
    costConf: numeric('cost_conf', { precision: 10, scale: 2 }).notNull(),
    leadTargetTotal: integer('lead_target_total'),
    leadTargetTelegram: integer('lead_target_telegram'),                     // legacy Fenice-specific
    leadTargetCorso10ore: integer('lead_target_corso10ore'),                 // legacy Fenice-specific
    leadTargetJobsimulator: integer('lead_target_jobsimulator'),             // legacy Fenice-specific
    roasTarget: numeric('roas_target', { precision: 10, scale: 2 }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.id] }),
}));

// Script creative per-ad.
// NOTA fix port: PK era (ad_name_normalized) cross-tenant — ora (companyId, ad_name_normalized).
export const adScripts = pgTable('ad_scripts', {
    companyId: text('company_id').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    adNameNormalized: text('ad_name_normalized').notNull(),                  // canonical key (lowercased)
    adName: text('ad_name').notNull(),                                       // display name
    script: text('script').notNull(),                                        // long-form text
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => ({
    pk: primaryKey({ columns: [t.companyId, t.adNameNormalized] }),
}));

// ─── CRM event log + read models (per ora mantenuti per back-compat marketing UI) ───
// Decisione design doc §5: opzione (B) — mantenere read model proiettato in-process.
// In Fase 3+ riscrivere reader marketing su leads/leadEvents diretti, eliminare crm_appointments/crm_deals.

// Audit log immutabile webhook CRM. PK = event_id (idempotency).
export const crmEvents = pgTable('crm_events', {
    eventId: text('event_id').primaryKey(),
    eventType: text('event_type').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('company_id').notNull().references(() => companies.id),
    leadId: text('lead_id'),
    payload: jsonb('payload').notNull(),
}, (t) => ({
    // 2026-07-05: droppati crm_events_company_occurred_idx / _lead_idx / _type_idx (mai usati, Disk IO)
}));

// Read model per appointment.set + appointment.outcome.
export const crmAppointments = pgTable('crm_appointments', {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: text('company_id').notNull().references(() => companies.id),
    leadId: text('lead_id').notNull(),
    appointmentDate: date('appointment_date').notNull(),
    funnel: text('funnel'),
    utmTerm: text('utm_term'),
    status: text('status').default('SET').notNull(),
    leadName: text('lead_name'),
    leadEmail: text('lead_email'),
    leadPhone: text('lead_phone'),
    setEventId: text('set_event_id').references(() => crmEvents.eventId),
    outcomeEventId: text('outcome_event_id').references(() => crmEvents.eventId),
    setAt: timestamp('set_at', { withTimezone: true, mode: 'date' }),
    outcomeAt: timestamp('outcome_at', { withTimezone: true, mode: 'date' }),
    rawOutcome: text('raw_outcome'),
    manuallyExcluded: boolean('manually_excluded').default(false).notNull(),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content'),
}, (t) => ({
    companyLeadDateUnique: unique('crm_appointments_company_lead_date_unique').on(t.companyId, t.leadId, t.appointmentDate),
    // 2026-07-05: droppati crm_appointments_company_date_idx / _company_funnel_date_idx / _status_idx (mai usati, Disk IO)
}));

// Read model per deal.closed_won + deal.closed_lost.
export const crmDeals = pgTable('crm_deals', {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: text('company_id').notNull().references(() => companies.id),
    leadId: text('lead_id').notNull(),
    eventId: text('event_id').notNull().references(() => crmEvents.eventId),
    status: text('status').notNull(),                                        // 'WON' | 'LOST'
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }).notNull(),
    closedDate: date('closed_date').notNull(),
    funnel: text('funnel'),
    utmTerm: text('utm_term'),
    product: text('product'),
    amountEur: numeric('amount_eur', { precision: 10, scale: 2 }),
    salespersonId: text('salesperson_id'),
    salespersonName: text('salesperson_name'),
    manuallyExcluded: boolean('manually_excluded').default(false).notNull(),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content'),
}, (t) => ({
    companyEventUnique: unique('crm_deals_company_event_unique').on(t.companyId, t.eventId),
    // 2026-07-05: droppati crm_deals_company_closed_idx / _company_funnel_closed_idx / _company_salesperson_idx (mai usati, Disk IO)
}));

// Tabulati (CDR) del centralino FreePBX in ufficio, importati da CSV.
// `id` è l'uniqueid assegnato da Asterisk: rende l'import idempotente
// (ON CONFLICT DO NOTHING) e permette di ricaricare lo stesso file senza
// duplicare nulla. `dstKey` sono le ultime 10 cifre del numero chiamato,
// la chiave con cui si aggancia leads.phone.
export const pbxCalls = pgTable('pbxCalls', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    calldate: timestamp('calldate', { withTimezone: true, mode: 'date' }).notNull(),
    dateLocal: text('dateLocal').notNull(),
    src: text('src').notNull(),
    dstKey: text('dstKey'),
    duration: integer('duration').notNull(),
    billsec: integer('billsec').notNull(),
    disposition: text('disposition').notNull(),
    direction: text('direction').notNull(), // 'out' | 'in'
    userId: text('userId').references(() => users.id),
}, (table) => {
    return {
        userDayIdx: index('pbxcalls_user_day_idx').on(table.companyId, table.userId, table.dateLocal),
        dstKeyIdx: index('pbxcalls_dst_key_idx').on(table.dstKey),
    };
});

// Quale interno del centralino corrisponde a quale utente del CRM.
// NON è derivabile da una regola numerica (1007 = GDO 115, non 107):
// va mantenuta a mano quando cambia una postazione.
export const pbxExtensions = pgTable('pbxExtensions', {
    extension: text('extension').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    label: text('label'),
});


// --- RICHIESTE DI CONTATTO UMANO (dal bot fissatore) ---
// Il lead scrive in chat che vuole parlare con una persona: il bot smette di
// rispondere e ce lo passa con `CONTATTO_UMANO`. Fino al 26/08 era solo un evento
// in timeline + una notifica: su 53 richieste UNA sola è stata poi lavorata da un
// umano. Una notifica non è una coda — se nessuno la vede quando suona, il lead
// resta fermo. Questa tabella è lo stato operativo (chi aspetta, da quanto, a chi
// è stato dato); l'evento `BOT_CONTACT_REQUEST` resta come audit immutabile.
//
// Una riga per lead in attesa, NON una per messaggio: il bot rivaluta e riemette
// l'esito a ogni messaggio del lead riformulando il motivo, quindi una richiesta
// ancora `pending` si aggiorna in loco (motivo più recente, updatesCount++).
export const botContactRequests = pgTable('botContactRequests', {
    id: text('id').primaryKey(),
    leadId: text('leadId').notNull().references(() => leads.id, { onDelete: 'cascade' }),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    // Categoria chiusa mandata dal bot (contratto v1.5). Valore ignoto → 'altro':
    // un motivo non previsto non deve mai far perdere la richiesta.
    category: text('category').default('altro').notNull(),
    // Le parole esatte del lead: è quello che permette a chi chiama di aprire la
    // telefonata sapendo già di cosa si parla.
    reason: text('reason').notNull(),
    leadInfo: jsonb('leadInfo'),
    updatesCount: integer('updatesCount').default(1).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'assigned' | 'closed'
    assignedToId: text('assignedToId').references(() => users.id),
    assignedByUserId: text('assignedByUserId').references(() => users.id),
    assignedAt: timestamp('assignedAt', { withTimezone: true, mode: 'date' }),
    closedAt: timestamp('closedAt', { withTimezone: true, mode: 'date' }),
    closedByUserId: text('closedByUserId').references(() => users.id),
    // Il ritorno verso il bot: com'è finita la richiesta. Vocabolario condiviso
    // col fornitore, così non serve tradurre ai due capi. Finché non esisteva,
    // loro consegnavano la richiesta e restavano zitti su quella chat
    // all'infinito, anche a caso chiuso da settimane.
    // 'chiamato_ok' | 'non_raggiungibile' | 'rifissato' | 'disdetto' | 'non_gestito'
    outcome: text('outcome'),
    outcomeAt: timestamp('outcomeAt', { withTimezone: true, mode: 'date' }),
    note: text('note'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        // La coda si legge sempre così: pending della company, i più vecchi in cima.
        statusCreatedIdx: index('bot_contact_requests_status_created_idx').on(table.companyId, table.status, table.createdAt),
        leadIdx: index('bot_contact_requests_lead_idx').on(table.leadId),
    };
});

// Storico delle riconciliazioni CRM <-> Database Clienti.
// Serve a rendere annullabile ogni applicazione: prima di ogni scrittura
// salviamo lo stato precedente dei campi toccati.
export const riconciliazioneRuns = pgTable('riconciliazioneRuns', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    monthKey: text('monthKey').notNull(),
    source: text('source').notNull(),              // 'sheet' | 'csv'
    appliedBy: text('appliedBy').notNull().references(() => users.id),
    appliedAt: timestamp('appliedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    entryCount: integer('entryCount').default(0).notNull(),
    revertedAt: timestamp('revertedAt', { withTimezone: true, mode: 'date' }),
    revertedBy: text('revertedBy').references(() => users.id),
});

export const riconciliazioneEntries = pgTable('riconciliazioneEntries', {
    id: text('id').primaryKey(),
    runId: text('runId').notNull().references(() => riconciliazioneRuns.id, { onDelete: 'cascade' }),
    leadId: text('leadId').references(() => leads.id, { onDelete: 'set null' }),
    family: text('family').notNull(),
    createdLead: boolean('createdLead').default(false).notNull(),
    // Stato dei soli campi toccati, prima e dopo: è ciò che rende annullabile la run.
    before: jsonb('before').notNull(),
    after: jsonb('after').notNull(),
});

// Malus ritardi venditori (decisione PO 2026-09-09): una riga per SCADENZA non
// esitata oltre OVERDUE_GRACE_HOURS. A fine mese ogni riga vale `amountEur` di
// trattenuta. L'importo è congelato sulla riga: cambiare la tariffa domani non
// riscrive lo storico già maturato.
export const salesLatePenalties = pgTable('salesLatePenalties', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    leadId: text('leadId').references(() => leads.id, { onDelete: 'cascade' }),
    // 'ABSENT_SLOT': chi ha premuto "non c'era". Null per le multe automatiche.
    reportedBy: text('reportedBy').references(() => users.id),
    note: text('note'),
    // Annullamento admin: la riga resta a registro, barrata, fuori da ogni totale.
    voidedAt: timestamp('voidedAt', { withTimezone: true, mode: 'date' }),
    voidedBy: text('voidedBy').references(() => users.id),
    voidReason: text('voidReason'),
    // 'APPOINTMENT' = esito post-appuntamento mai registrato; 'FOLLOWUP' = follow-up scaduto.
    kind: text('kind').notNull(),
    // Scadenza che ha fatto scattare il malus: ora dell'appuntamento o del follow-up.
    // Chiave dell'idempotenza: rifissare a una data nuova crea una scadenza nuova,
    // ma la stessa scadenza non può mai generare due penali.
    dueAt: timestamp('dueAt', { withTimezone: true, mode: 'date' }).notNull(),
    // Istante in cui il malus è scattato (dueAt + grazia, arrotondato al giro di cron).
    detectedAt: timestamp('detectedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    // Timbrato quando il venditore registra finalmente l'esito: dà le ore di ritardo reali.
    resolvedAt: timestamp('resolvedAt', { withTimezone: true, mode: 'date' }),
    amountEur: real('amountEur').default(10).notNull(),
    // 'YYYY-MM' della scadenza in Europe/Rome: è il mese su cui si fa la trattenuta.
    monthKey: text('monthKey').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        dueUnique: uniqueIndex('sales_late_penalties_due_uq').on(table.leadId, table.kind, table.dueAt),
        userMonthIdx: index('sales_late_penalties_user_month_idx').on(table.companyId, table.salesUserId, table.monthKey),
    };
});

/**
 * NOTA COMUNE ALLE TRE TABELLE DEL CALENDARIO
 * (`salesAvailabilitySlots`, `salesSlotBlocks`, `salesWeekPlans`)
 *
 * Sono PER-UTENTE, non per-azienda. I venditori sono staff condiviso: tutti
 * hanno `allowedCompanies = ['fenice','serenamente']` e dichiarano UNA
 * disponibilita' sola, valida ovunque lavorino. Per questo le letture e le
 * cancellazioni NON filtrano su `companyId` — e l'indice unico
 * `sales_availability_slot_uq (salesUserId, slotStart)` non lo contiene.
 * La colonna resta valorizzata in scrittura come PROVENIENZA (da quale azienda
 * stava lavorando chi ha salvato), mai come filtro.
 *
 * Non "riparare" il filtro che sembra mancante: con `eq(companyId)` un
 * venditore loggato su Serenamente vede calendario vuoto e copertura a zero, e
 * il salvataggio va in violazione di unicita' perche' prova a reinserire slot
 * che esistono gia' con l'altra provenienza. La copertura su `leads` e
 * appuntamenti resta invece giustamente scoped: quelli appartengono a un tenant.
 */

/**
 * Disponibilità dichiarata dai venditori. Una riga = uno slot offerto.
 * Assenza della riga = non disponibile: non serve un booleano.
 * Tabella per-utente: vedi la NOTA COMUNE qui sopra.
 */
export const salesAvailabilitySlots = pgTable('salesAvailabilitySlots', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Sempre un'ora piena Europe/Rome (vedi calendarSlots.ts).
    slotStart: timestamp('slotStart', { withTimezone: true, mode: 'date' }).notNull(),
    // Lunedì della settimana: ridondante ma evita di ricalcolarlo in ogni query.
    weekStart: date('weekStart').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        slotUnique: uniqueIndex('sales_availability_slot_uq').on(table.salesUserId, table.slotStart),
        weekIdx: index('sales_availability_week_idx').on(table.companyId, table.weekStart),
        slotIdx: index('sales_availability_slot_idx').on(table.companyId, table.slotStart),
    };
});

/**
 * Blocchi su uno slot: 'MANUAL' (imprevisto, almeno 1h di preavviso) o
 * 'FOLLOWUP' (automatico, quando il venditore fissa un follow-up).
 * Tabella per-utente: vedi la NOTA COMUNE sopra `salesAvailabilitySlots`.
 * Righe separate perché due follow-up possono cadere nella stessa ora:
 * il rilascio deve togliere solo il proprio blocco.
 */
export const salesSlotBlocks = pgTable('salesSlotBlocks', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    slotStart: timestamp('slotStart', { withTimezone: true, mode: 'date' }).notNull(),
    kind: text('kind').notNull(),
    leadId: text('leadId').references(() => leads.id, { onDelete: 'cascade' }),
    note: text('note'),
    createdBy: text('createdBy').references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        userSlotIdx: index('sales_slot_blocks_user_slot_idx').on(table.companyId, table.salesUserId, table.slotStart),
    };
});

/**
 * Registro della compilazione settimanale. `submittedAt` è il PRIMO salvataggio
 * e non si aggiorna più: è la prova che il cron del lunedì legge.
 * Tabella per-utente: vedi la NOTA COMUNE sopra `salesAvailabilitySlots`.
 */
export const salesWeekPlans = pgTable('salesWeekPlans', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    weekStart: date('weekStart').notNull(),
    submittedAt: timestamp('submittedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    slotCount: integer('slotCount').default(0).notNull(),
    late: boolean('late').default(false).notNull(),
    // true = settimana compilata dal modello, non a mano.
    fromTemplate: boolean('fromTemplate').default(false).notNull(),
}, (table) => {
    return {
        planUnique: uniqueIndex('sales_week_plans_uq').on(table.salesUserId, table.weekStart),
        weekIdx: index('sales_week_plans_week_idx').on(table.companyId, table.weekStart),
    };
});

/**
 * Settimana tipo: le ore che un venditore offre di solito.
 * Materializzata in `salesAvailabilitySlots` dal giro di cron — vedi
 * `calendarTemplate.ts` per il perché non resta virtuale.
 */
export const salesWeekTemplateSlots = pgTable('salesWeekTemplateSlots', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    salesUserId: text('salesUserId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // 1 = lunedì … 6 = sabato.
    dow: integer('dow').notNull(),
    hour: integer('hour').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => {
    return {
        templateUnique: uniqueIndex('sales_week_template_uq').on(table.salesUserId, table.dow, table.hour),
    };
});

// Incassi dal gestionale (spec 2026-10-02): copia in sola lettura dello snapshot
// GET /api/v1/contratti. Importi in CENTESIMI. Vedi migration 0039.
export const gestionaleContratti = pgTable('gestionaleContratti', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    dataFirma: date('dataFirma'),
    pacchetto: text('pacchetto'),
    importoTotaleCents: integer('importoTotaleCents').default(0).notNull(),
    statoPagamento: text('statoPagamento'),
    venditoreCode: text('venditoreCode'),
    salesUserId: text('salesUserId').references(() => users.id, { onDelete: 'set null' }),
    note: text('note'),
    clienteNome: text('clienteNome'),
    clienteCognome: text('clienteCognome'),
    clienteTelefono: text('clienteTelefono'),
    clienteEmail: text('clienteEmail'),
    deletedAt: timestamp('deletedAt', { withTimezone: true, mode: 'date' }),
    syncedAt: timestamp('syncedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
    salesIdx: index('gestionale_contratti_sales_idx').on(table.salesUserId),
}));

export const gestionaleRate = pgTable('gestionaleRate', {
    id: text('id').primaryKey(),
    contrattoId: text('contrattoId').notNull(),
    numero: integer('numero'),
    tipo: text('tipo'),
    scadenza: date('scadenza'),
    importoCents: integer('importoCents').default(0).notNull(),
    stato: text('stato'),
    incassoId: text('incassoId'),
    deletedAt: timestamp('deletedAt', { withTimezone: true, mode: 'date' }),
    syncedAt: timestamp('syncedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
    contrattoIdx: index('gestionale_rate_contratto_idx').on(table.contrattoId),
}));

export const gestionaleIncassi = pgTable('gestionaleIncassi', {
    id: text('id').primaryKey(),
    contrattoId: text('contrattoId').notNull(),
    data: date('data'),
    importoCents: integer('importoCents').default(0).notNull(),
    metodo: text('metodo'),
    voce: text('voce'),
    stato: text('stato'),
    stornoDi: text('stornoDi'),
    rataId: text('rataId'),
    venditoreCode: text('venditoreCode'),
    salesUserId: text('salesUserId').references(() => users.id, { onDelete: 'set null' }),
    contaCommissione: boolean('contaCommissione').default(false).notNull(),
    meseCommissione: text('meseCommissione'),
    deletedAt: timestamp('deletedAt', { withTimezone: true, mode: 'date' }),
    syncedAt: timestamp('syncedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
    salesMeseIdx: index('gestionale_incassi_sales_mese_idx').on(table.salesUserId, table.meseCommissione),
    dataIdx: index('gestionale_incassi_data_idx').on(table.data),
    contrattoIdx: index('gestionale_incassi_contratto_idx').on(table.contrattoId),
}));

export const gestionaleCommissioni = pgTable('gestionaleCommissioni', {
    venditoreCode: text('venditoreCode').notNull(),
    mese: text('mese').notNull(),
    salesUserId: text('salesUserId').references(() => users.id, { onDelete: 'set null' }),
    totaleIncassatoCents: integer('totaleIncassatoCents').default(0).notNull(),
    commissioneLordaCents: integer('commissioneLordaCents').default(0).notNull(),
    commissioneImponibileCents: integer('commissioneImponibileCents').default(0).notNull(),
    syncedAt: timestamp('syncedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
    pk: primaryKey({ columns: [table.venditoreCode, table.mese] }),
}));

export const gestionaleSyncRuns = pgTable('gestionaleSyncRuns', {
    id: text('id').primaryKey(),
    trigger: text('trigger').notNull(),          // 'cron' | 'manuale'
    status: text('status').notNull(),            // 'running' | 'ok' | 'error' | 'skipped'
    startedAt: timestamp('startedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    finishedAt: timestamp('finishedAt', { withTimezone: true, mode: 'date' }),
    generatoIl: text('generatoIl'),
    inserted: integer('inserted').default(0).notNull(),
    updated: integer('updated').default(0).notNull(),
    deleted: integer('deleted').default(0).notNull(),
    restored: integer('restored').default(0).notNull(),
    warnings: jsonb('warnings').$type<string[]>().default([]).notNull(),
    error: text('error'),
}, (table) => ({
    startedIdx: index('gestionale_sync_runs_started_idx').on(table.startedAt),
}));

// Coda lead del giorno spinta dal CRM marketing (migr. 0043). Una riga per
// (azienda, giorno, contatto marketing): il UNIQUE rende idempotente il
// re-invio. Il lead resta uno solo in `leads`; qui c'è il "perché oggi".
export const marketingQueueEntries = pgTable('marketingQueueEntries', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    queueDate: date('queueDate').notNull(),       // 'YYYY-MM-DD', giorno della coda (ora di Roma)
    marketingContactId: text('marketingContactId').notNull(),
    leadId: text('leadId').references(() => leads.id, { onDelete: 'set null' }),
    posizione: integer('posizione').notNull(),
    motivoChiamata: text('motivoChiamata'),
    punteggio: real('punteggio'),
    funnelOrigine: text('funnelOrigine'),
    dataIngresso: date('dataIngresso'),
    esito: text('esito').notNull(),                // 'creato' | 'aggiornato' | 'scartato'
    motivoScarto: text('motivoScarto'),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updatedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
    companyDateContactUq: uniqueIndex('marketing_queue_company_date_contact_uq').on(table.companyId, table.queueDate, table.marketingContactId),
    leadIdx: index('marketing_queue_lead_idx').on(table.leadId),
}));

// ── Restyle "Diretta" e nuova gamification (migr. 0045, PO 25/10/2026) ──

// Registro unico di Scintille ('S') e Piume ('P'). Ogni riga ha una chiave
// idempotente: rifare la stessa operazione non accredita due volte. Gli storni
// sono righe negative con la loro chiave.
export const currencyLedger = pgTable('currencyLedger', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    currency: text('currency').notNull(),
    amount: integer('amount').notNull(),
    reason: text('reason').notNull(),
    idemKey: text('idemKey').notNull().unique(),
    leadId: text('leadId').references(() => leads.id, { onDelete: 'set null' }),
    metadata: jsonb('metadata'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
}, (t) => [
    index('currency_ledger_user_created_idx').on(t.userId, t.createdAt),
    // migr. 0046: righe di un lead (Piume da allineare, regola dei 30 giorni del fissato).
    index('currency_ledger_lead_idx').on(t.leadId),
]);

// Forzieri di squadra: uno per scalino al giorno ('giorno_1', 'giorno_2',
// 'punta_1', 'punta_2'), creato una volta sola.
export const teamChests = pgTable('teamChests', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    day: date('day').notNull(),
    kind: text('kind').notNull(),
    tier: text('tier').notNull(),
    reached: integer('reached').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => [unique().on(t.companyId, t.day, t.kind)]);

export const teamChestAwards = pgTable('teamChestAwards', {
    id: text('id').primaryKey(),
    chestId: text('chestId').notNull().references(() => teamChests.id, { onDelete: 'cascade' }),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    currency: text('currency').notNull(),
    amount: integer('amount').notNull(),
    openedAt: timestamp('openedAt', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => [
    unique().on(t.chestId, t.userId),
    // migr. 0046: forzieri di una persona (i suoi ancora chiusi).
    index('team_chest_awards_user_idx').on(t.userId, t.createdAt),
]);

// Negozio nuovo (i vecchi shopItems restano come storico).
export const rewardItems = pgTable('rewardItems', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    kind: text('kind').notNull(),            // 'concreto' | 'immagine' | 'personalizzazione' | 'corso'
    currency: text('currency').notNull(),    // 'S' | 'P'
    price: integer('price').notNull(),
    imageUrl: text('imageUrl'),
    roles: text('roles').array().default(sql`array['GDO','CONFERME']`).notNull(),
    giftable: boolean('giftable').default(false).notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    sortOrder: integer('sortOrder').default(0).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const rewardPurchases = pgTable('rewardPurchases', {
    id: text('id').primaryKey(),
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    itemId: text('itemId').notNull().references(() => rewardItems.id),
    currency: text('currency').notNull(),
    price: integer('price').notNull(),
    status: text('status').default('richiesto').notNull(),   // 'richiesto' | 'consegnato' | 'annullato'
    giftTo: text('giftTo'),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    handledAt: timestamp('handledAt', { withTimezone: true, mode: 'date' }),
    handledBy: text('handledBy'),
}, (t) => [index('reward_purchases_user_idx').on(t.userId, t.createdAt)]);

// Citazione del giorno ('citazione') e consiglio di vendita ('vendita').
// suggestedReflection è solo una bozza: in UI si mostra soltanto la
// reflection approvata in dailyQuoteSchedule.
export const dailyQuotes = pgTable('dailyQuotes', {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    text: text('text').notNull(),
    author: text('author').notNull(),
    work: text('work'),
    reference: text('reference'),
    translationUrl: text('translationUrl'),
    translator: text('translator'),
    theme: text('theme'),
    occasions: text('occasions').array().default(sql`'{}'::text[]`).notNull(),
    roles: text('roles').array().default(sql`array['GDO','CONFERME','VENDITORE','ADMIN','MANAGER']`).notNull(),
    suggestedReflection: text('suggestedReflection'),
    reflectionSource: text('reflectionSource'),
    // migr. 0046: tecnica e uso del consiglio di vendita, testo originale della citazione
    technique: text('technique'),
    usage: text('usage'),
    originalText: text('originalText'),
    verified: boolean('verified').default(false).notNull(),
    isActive: boolean('isActive').default(true).notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const dailyQuoteSchedule = pgTable('dailyQuoteSchedule', {
    day: date('day').notNull(),
    kind: text('kind').notNull(),
    quoteId: text('quoteId').notNull().references(() => dailyQuotes.id),
    reflection: text('reflection'),
    approved: boolean('approved').default(false).notNull(),
    approvedBy: text('approvedBy'),
    approvedAt: timestamp('approvedAt', { withTimezone: true, mode: 'date' }),
    // migr. 0052: la spiegazione approvata va in "Approfondisci" solo se true
    showReflection: boolean('showReflection').default(true).notNull(),
}, (t) => [primaryKey({ columns: [t.day, t.kind] })]);

// Premi in euro della settimana lun-sab (migr. 0051, PO 25/10/2026): classifica
// dei primi tre, bonus presenze dei GDO e bonus di squadra delle Conferme,
// calcolati e registrati dall'admin a settimana chiusa
// (/admin/diretta/premi-settimana). `snapshot` è PremiSettimana di
// src/lib/economy/premiSettimana.ts: chi, quanto e su quali numeri.
export const weeklyPrizeRuns = pgTable('weeklyPrizeRuns', {
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    weekStart: date('weekStart').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    totalEur: numeric('totalEur', { precision: 10, scale: 2 }).notNull(),
    computedAt: timestamp('computedAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    computedBy: text('computedBy').references(() => users.id),
}, (t) => [primaryKey({ columns: [t.companyId, t.weekStart] })]);

// Rettifiche manuali del salvadanaio dei GDO (migr. 0063, titolare 19/11/2026):
// un premio extra o un malus in euro una tantum, attribuito a una settimana
// lun-sab. Eccezioni: non cambiano la regola dei premi e non stanno nello
// snapshot di weeklyPrizeRuns, si sommano sopra (src/lib/economy/premiMese.ts).
// `weekStart` è il lunedì, come in weeklyPrizeRuns; `euro` ha il segno;
// `motivo` lo legge il GDO, `nota` resta interna. Per ora si scrivono da script.
export const salvadanaioRettifiche = pgTable('salvadanaioRettifiche', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    userId: text('userId').notNull().references(() => users.id),
    weekStart: date('weekStart').notNull(),
    euro: numeric('euro', { precision: 10, scale: 2 }).notNull(),
    motivo: text('motivo').notNull(),
    nota: text('nota'),
    createdById: text('createdById').notNull().references(() => users.id),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
}, (t) => [
    index('salvadanaio_rettifiche_company_week_idx').on(t.companyId, t.weekStart),
    // Una sola voce per persona, settimana e motivo: rilanciare lo script non raddoppia.
    uniqueIndex('salvadanaio_rettifiche_unica_idx').on(t.companyId, t.userId, t.weekStart, t.motivo),
]);

// Consigli in chiamata dall'admin al GDO o alle Conferme (PO 26/10/2026, migr. 0054).
export const callTips = pgTable('callTips', {
    id: text('id').primaryKey(),
    companyId: text('companyId').default('fenice').notNull().references(() => companies.id, { onUpdate: 'cascade' }),
    senderId: text('senderId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    receiverId: text('receiverId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    message: text('message').notNull(),
    createdAt: timestamp('createdAt', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    readAt: timestamp('readAt', { withTimezone: true, mode: 'date' }),
    // Fisso (migr. 0055): resta in vista finché l'admin non lo toglie (removedAt).
    pinned: boolean('pinned').default(false).notNull(),
    removedAt: timestamp('removedAt', { withTimezone: true, mode: 'date' }),
}, (t) => [index('call_tips_receiver_idx').on(t.receiverId, t.createdAt)]);
