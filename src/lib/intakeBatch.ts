/**
 * Le infornate di ingresso "anomale", e come vanno trattate.
 *
 * `leads.intakeBatch` marca un blocco di lead entrati insieme. Nasce il
 * 15/09/2026 con `DB_LISTA133_20260915`: 7.891 lead database riversati nel CRM
 * da un'automazione ActiveCampaign, per errore.
 *
 * Un'infornata del genere sporca tre cose diverse, e ognuna vuole una regola
 * sua. Stanno tutte qui perché tre liste in tre file finiscono per divergere,
 * e il giorno in cui divergono nessuno se ne accorge: i numeri restano
 * plausibili e sbagliati.
 */

/**
 * Infornate che NON contano come lead acquisiti nei KPI.
 *
 * Un lead di queste infornate conta SOLO se è stato davvero lavorato — cioè se
 * porta `funnel = 'Database'`, che è la marcatura che riceve chi il bot ha
 * effettivamente contattato. Tutti gli altri sono scarti mai chiamati: non
 * sono lead che abbiamo acquisito, e contarli gonfia l'acquisizione del mese.
 *
 * Quanto pesava davvero: al 16/09/2026 la dashboard Sales Manager mostrava
 * 10.968 "lead nuovi" di settembre, di cui **6.895 erano scarti del flood**.
 * Il numero vero era 4.073 — un gonfiaggio del 169%.
 */
export const BATCH_ESCLUSI_DAI_KPI: readonly string[] = ['DB_LISTA133_20260915'];

/**
 * Infornate a SENSO UNICO: il bot le lavora, ma i lead che non convertono NON
 * tornano ai GDO umani (decisione del PO, 16/09/2026).
 *
 * Chi non risponde a un messaggio WhatsApp non vale una chiamata a mano, e
 * restituirli riempirebbe la pipeline dei GDO di gente già dimostratasi fredda.
 */
// `DATABASE_BOT_202611`: i lead di database della coda marketing dati al bot
// (PO 10/11/2026, src/lib/marketingQueue/database.ts): il bot li lavora da solo,
// nessuno torna ai GDO. NON e' nelle altre due liste: sono lead gia' contati
// quando sono entrati, e lo restano.
// `DATABASE_POOL_BOT_202612`: la parte del Pool 1 (DB_2026_09) riservata al bot
// (titolare 30/11/2026, src/lib/poolAlBot/regole.ts): chi aveva gia' risposto al bot,
// prenotato per lui e mai dato ai GDO. Un'infornata al mese: quella di gennaio
// (`DATABASE_POOL_BOT_202701`) va aggiunta qui prima della sua prenotazione.
// `DATABASE_POOL_BOT_3NR_202612`: la parte del Pool 2 (DB_3NR_2026_10, scartati 3NR di
// ottobre) riservata al bot (titolare 30/11/2026): 2 a numero al giorno, apertura dedicata.
export const BATCH_SENSO_UNICO: readonly string[] = ['DB_LISTA133_20260915', 'DATABASE_BOT_202611', 'DATABASE_POOL_BOT_202612', 'DATABASE_POOL_BOT_3NR_202612'];

/**
 * Infornate che valgono come CODA FREDDA nel ribilanciamento serale dei pool:
 * si comportano come un lead restituito dal bot, non come un lead fresco.
 */
export const BATCH_FREDDI: readonly string[] = ['DB_LISTA133_20260915'];

/**
 * Oggi le tre liste coincidono, ma restano separate di proposito: un domani
 * potrebbe esserci un'infornata legittima (un pool comprato) da escludere dal
 * ribilanciamento senza però toglierla dai KPI, o viceversa. Fonderle adesso
 * vorrebbe dire scoprire troppo tardi che erano due cose diverse.
 */

// ---------------------------------------------------------------------------
// Come si applica la regola, nelle due forme che servono.
// ---------------------------------------------------------------------------

import { sql, and, eq, inArray, isNotNull, isNull, or, not } from 'drizzle-orm';
import { leads } from '@/db/schema';

/**
 * Predicato SQL: il lead è fuori dal magazzino dei pool, cioè conta come lead
 * acquisito? Da mettere accanto alla data COALESCE(assignedAt, createdAt).
 *
 *  - senza `launchBucket` (evergreen, lanci a pagamento): sempre, come prima;
 *  - di un pool (/import, database mensili, 3NR): solo da quando qualcuno lo
 *    lavora davvero, cioè ha un assegnatario E `assignedAt`. `assignedAt` lo
 *    scrive l'assegnazione a un GDO (pickAndAssignBuckets, assegnaDaPool) e
 *    l'apertura del bot (evento DATABASE_BOT, poolAlBot.ts); la prenotazione per
 *    il bot NO. Così la data COALESCE è quella dell'assegnazione o
 *    dell'apertura, e il lead conta in quel mese, non in quello del sync.
 *
 * Titolare 30/11/2026: i 1.302 prenotati per il bot del pool di settembre e
 * dei 3NR, ancora chiusi, gonfiavano i database di novembre. Prima la regola
 * (PO 2026-07-20) era solo `assignedToId IS NOT NULL`: sullo storico non
 * cambia nulla, tutti i lead di pool assegnati avevano già `assignedAt`.
 */
export const fuoriDalMagazzinoSql = () => or(
    isNull(leads.launchBucket),
    and(isNotNull(leads.assignedToId), isNotNull(leads.assignedAt)),
)!;

/**
 * Predicato SQL: questo lead conta nei KPI di acquisizione?
 *
 * Da usare nel WHERE delle query che CONTANO lead acquisiti. Attenzione: NON va
 * messo nel WHERE delle query che pescano i lead per contarne poi appuntamenti
 * e presenze in memoria — lì taglierebbe via anche le conversioni vere. Per
 * quelle c'è `contaNeiKpi()`, da applicare al solo contatore.
 *
 * I lead di prova (`isTest`, migr. 0050) non contano mai, nemmeno col funnel
 * 'database': non sono lead acquisiti e non sono di nessuna infornata vera.
 */
export const contaNeiKpiSql = () => and(
    eq(leads.isTest, false),
    or(
        isNull(leads.intakeBatch),
        // `inArray` e non un `= ANY(...)` scritto a mano: passare un array JS come
        // singolo parametro dentro un template `sql` lo serializza in un modo che
        // Postgres rifiuta, e la query esplode a runtime invece che in compilazione.
        // E' costato la dashboard Sales Manager in produzione il 16/09/2026.
        not(inArray(leads.intakeBatch, [...BATCH_ESCLUSI_DAI_KPI])),
        sql`LOWER(COALESCE(${leads.funnel}, '')) = 'database'`,
    ),
)!;

/**
 * Stessa regola, in JavaScript, per le funzioni che pescano i lead con un OR su
 * più date e poi contano in memoria: lì il filtro va sul contatore, non sulla
 * query, altrimenti spariscono anche gli appuntamenti veri nati da
 * quell'infornata. `isTest` è obbligatorio: chi pesca i lead senza la colonna
 * non deve poter contare la prova.
 */
export const contaNeiKpi = (l: { intakeBatch: string | null; funnel: string | null; isTest: boolean }): boolean =>
    !l.isTest && (
        !l.intakeBatch
        || !BATCH_ESCLUSI_DAI_KPI.includes(l.intakeBatch)
        || (l.funnel ?? '').trim().toLowerCase() === 'database'
    );
