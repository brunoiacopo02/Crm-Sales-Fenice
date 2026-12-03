/**
 * Elenco e ordine dei funnel di Marketing Analytics.
 *
 * Fino al 2026-09 la pagina girava su una WHITELIST (`OFFICIAL_FUNNELS`): un
 * funnel fuori da quella lista non compariva e i suoi lead sparivano dalla
 * pagina senza lasciare traccia. A settembre 2026 restavano fuori, fra gli
 * altri, `Lancio Web Dev AI` (l'intero lancio del 5 ottobre sarebbe stato
 * invisibile), `CORSO10ORE-TK` (74 lead e 11 appuntamenti), `JOBSIMULATOR`,
 * `SMM`, `SCONOSCIUTO`, `LEAD BF 2024`, `LANCIO DATA ANALYST`, `INBOUND`.
 *
 * Decisione PO 2026-09-19: si passa a un'ESCLUSIONE. Si tolgono solo i funnel
 * di test/servizio, tutto il resto entra e l'elenco è derivato dai dati —
 * come fanno già la Panoramica Generale (`getCrmFunnelCounts`) e la panoramica
 * TL Conferme (vedi il commento in `confermeKpiActions.ts:358`, che cita
 * proprio questo problema).
 *
 * Logica pura: niente DB, niente `use server`. Così è testabile.
 */

import { PREFISSO_BUCKET_3NR } from '@/lib/poolAlBot/regole';

/** Funnel di test/servizio: gli unici che non entrano mai nelle statistiche. */
export const SERVICE_FUNNELS = ['TEST', 'BLT', ''] as const;

/**
 * Chiave canonica di un funnel: MAIUSCOLO e senza spazi ai bordi.
 * A DB convivono più grafie della stessa cosa (`Database` / `DATABASE`,
 * `test`): la chiave le fonde, come fa da sempre `funnel.toUpperCase()`.
 */
export function funnelKey(funnel: string | null | undefined): string {
    const k = (funnel ?? '').trim().toUpperCase();
    // Corso 10 ore TikTok (PO 10/11/2026): il funnel arriva come 'CORSO10ORE-TK',
    // la landing si chiama 'corso-10-ore-tk'. Tutte le grafie finiscono in una
    // riga sola, separata dal Corso 10 ore normale (mai accorpata).
    if (CORSO_10_ORE_TK_GRAFIE.has(k.replace(/[\s_-]+/g, ''))) return CORSO_10_ORE_TK;
    return k;
}

/**
 * Riga delle statistiche per i lead dei pool 3NR (titolare 03/12/2026, strada B):
 * nel DB restano con funnel «Database», ma ogni schermata che divide per funnel li
 * mostra in una riga a parte, subito dopo DATABASE, per vedere cosa rende di più.
 */
export const FUNNEL_DATABASE_APP_PASSATO = 'DATABASE APP PASSATO';

/**
 * Funnel con cui un lead entra nelle statistiche per funnel: `funnelKey`, tranne i
 * lead database (stessa grafia di `isDatabaseFunnel`) in un bucket 3NR, che vanno in
 * 'DATABASE APP PASSATO'. Un 3NR passato a un altro funnel (es. BLACK FRIDAY) resta lì.
 * Solo per le statistiche: obiettivi e divisione Nuovi/Database restano su `isDatabaseFunnel`.
 */
export function funnelStatistico(
    funnel: string | null | undefined,
    launchBucket: string | null | undefined,
): string {
    const k = funnelKey(funnel);
    if (k === 'DATABASE' && (launchBucket ?? '').startsWith(PREFISSO_BUCKET_3NR)) {
        return FUNNEL_DATABASE_APP_PASSATO;
    }
    return k;
}

/** Il Corso 10 ore delle inserzioni TikTok: riga propria, mai dentro 'CORSO 10 ORE'. */
export const CORSO_10_ORE_TK = 'CORSO10ORE-TK';
const CORSO_10_ORE_TK_GRAFIE = new Set(['CORSO10ORETK', 'CORSO10HTK', 'CORSO10ORETIKTOK', 'CORSO10HTIKTOK']);

/** Nome da leggere in pagina; la chiave resta quella del DB (budget, filtri). */
export function etichettaFunnel(key: string): string {
    return key === CORSO_10_ORE_TK ? 'CORSO 10 ORE TIKTOK' : key;
}

/** true se il funnel è di test/servizio e va escluso dalle statistiche. */
export function isServiceFunnel(funnel: string | null | undefined): boolean {
    return (SERVICE_FUNNELS as readonly string[]).includes(funnelKey(funnel));
}

/**
 * I funnel storici, sempre presenti e sempre in testa in QUEST'ORDINE (è
 * l'ordine della vecchia `OFFICIAL_FUNNELS`): le righe della tabella non
 * ballano da un mese all'altro e chi legge ritrova le colonne dove erano.
 *
 * NON è più un filtro: un funnel fuori da questa lista compare comunque, in
 * coda, ordinato per volume.
 */
export const PINNED_FUNNELS = [
    'TELEGRAM',
    'JOB SIMULATOR',
    'CORSO 10 ORE',
    // Corso 10 ore dalle inserzioni TikTok (PO 10/11/2026): accanto al corso
    // normale, così si confrontano a colpo d'occhio.
    'CORSO10ORE-TK',
    'ORG',
    'DATABASE',
    // Lead dei pool 3NR (titolare 03/12/2026): riga propria subito dopo DATABASE.
    FUNNEL_DATABASE_APP_PASSATO,
    'TELEGRAM-TK',
    'GOOGLE',
    'SOCIAL',
    'PROFESSIONI',
    // Funnel Black Friday del bot (link wa.me sul 3199, dal 09/11/2026).
    'BLACK FRIDAY',
] as const;

/**
 * Ordine finale delle righe: prima i `PINNED_FUNNELS` nel loro ordine fisso
 * (anche a zero), poi tutti gli altri funnel visti nel mese secondo
 * `compareExtras` — tipicamente per volume decrescente, con l'alfabetico come
 * spareggio perché l'ordine sia deterministico.
 *
 * I funnel di servizio vengono scartati qui per sicurezza, anche se le query
 * li hanno già esclusi a monte.
 */
export function orderFunnels(
    names: Iterable<string>,
    compareExtras: (a: string, b: string) => number,
): string[] {
    const pinned = new Set<string>(PINNED_FUNNELS);
    const extras = Array.from(new Set(Array.from(names, funnelKey)))
        .filter((f) => !pinned.has(f) && !isServiceFunnel(f))
        .sort(compareExtras);
    return [...PINNED_FUNNELS, ...extras];
}

/**
 * Comparatore standard per la coda: volume decrescente su due chiavi
 * (tipicamente lead, poi appuntamenti), alfabetico a parità.
 */
export function byVolumeThenName(
    primary: (funnel: string) => number,
    secondary: (funnel: string) => number,
): (a: string, b: string) => number {
    return (a, b) =>
        primary(b) - primary(a) ||
        secondary(b) - secondary(a) ||
        a.localeCompare(b);
}
