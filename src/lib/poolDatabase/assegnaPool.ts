// Pool database di dicembre (titolare 30/11/2026): assegnazioni automatiche ai
// GDO. Regole pure in regole.ts.
//
//  - dopoRidatoAlGdo: chiamata da reassignBotLeadToHumanPool DOPO che la
//    transazione del ridato è chiusa, solo quando il ridato è andato davvero a
//    un GDO. Ogni `ogni` ridati dà al GDO `n` lead per pool. Non lancia mai.
//  - ricaricaSeServe: GDO con `soglia` o meno lead da chiamare in prima
//    chiamata → `n` lead per pool (10 Pool 1 + 10 Pool 2, con compensazione),
//    sotto lock consultivo per GDO e con un intervallo minimo fra due
//    ricariche. Non lancia mai.
//
// Ogni lead pescato: FIFO (createdAt, id) con FOR UPDATE SKIP LOCKED, solo
// non assegnati e solo da un pool database attivo del registro; assegnato al
// GDO, VISIBILE (scortaStato 'visibile', scortaDal null), evento ASSIGNED con
// metadata.source. Mai REASSIGNED_FROM_BOT: il tetto dei ridati e le
// statistiche del bot non li devono contare.

import crypto from 'crypto'
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { db } from '@/db'
import { appSettings, launchPools, leadEvents, leads, users } from '@/db/schema'
import { isTeamMember } from '@/lib/diretta/config'
import { leadDelMondoDiAccount } from '@/lib/prova/sql'
import { pescabileDaPoolSql } from '@/lib/launchPoolShared'
import {
    CHIAVE_DISTRIBUZIONE, CHIAVE_RICARICA, deveRicaricare, parseDistribuzione, parseRicarica, pescaCompensata,
    type ImpostazioneDistribuzione, type ImpostazioneRicarica,
} from './regole'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Esecutore = typeof db | Tx

const FENICE = 'fenice'

export type SorgenteAssegnazione = 'distribuzione_pool' | 'ricarica_pool'

// ── Impostazioni, con una piccola cache per istanza ─────────────────────────
// La board si rilegge spesso: l'impostazione si rilegge al massimo ogni 30 s.
const CACHE_MS = 30_000
const cache = new Map<string, { valore: string | null; fino: number }>()

async function leggiImpostazione(chiave: string): Promise<string | null> {
    const c = cache.get(chiave)
    if (c && c.fino > Date.now()) return c.valore
    const [r] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, chiave)).limit(1)
    const valore = r?.value ?? null
    cache.set(chiave, { valore, fino: Date.now() + CACHE_MS })
    return valore
}

export async function leggiDistribuzione(): Promise<ImpostazioneDistribuzione> {
    return parseDistribuzione(await leggiImpostazione(CHIAVE_DISTRIBUZIONE))
}

export async function leggiRicarica(): Promise<ImpostazioneRicarica> {
    return parseRicarica(await leggiImpostazione(CHIAVE_RICARICA))
}

// ── Pesca e assegnazione ───────────────────────────────────────────────────

/**
 * Pesca fino a `n` lead del bucket e li assegna al GDO, visibili. Va chiamata
 * dentro una transazione. Il bucket deve essere un pool database attivo del
 * registro (kind DATABASE_MONTH, non archiviato): altrimenti non fa niente.
 * Restituisce gli id assegnati (vuoto = pool vuoto, archiviato o inesistente).
 */
export async function assegnaDaPool(tx: Tx, p: {
    companyId: string
    bucket: string
    n: number
    gdoId: string
    source: SorgenteAssegnazione
    ora: Date
    meta?: Record<string, unknown>
}): Promise<string[]> {
    if (p.n <= 0) return []
    const [pool] = await tx.select({ id: launchPools.id }).from(launchPools).where(and(
        eq(launchPools.companyId, p.companyId),
        eq(launchPools.bucket, p.bucket),
        eq(launchPools.kind, 'DATABASE_MONTH'),
        isNull(launchPools.archivedAt),
    )).limit(1)
    if (!pool) return []

    const presi = await tx.select({ id: leads.id }).from(leads)
        .where(and(
            eq(leads.companyId, p.companyId),
            eq(leads.launchBucket, p.bucket),
            isNull(leads.assignedToId),
            eq(leads.isTest, false),
            // Solo lead da lavorare: nei bucket vecchi ci sono anche scartati e
            // appuntamenti senza assegnatario, che non vanno ridati a nessuno.
            // e non di un'infornata a senso unico (BATCH_SENSO_UNICO).
            pescabileDaPoolSql(),
        ))
        .orderBy(asc(leads.createdAt), asc(leads.id))
        .limit(p.n)
        .for('update', { skipLocked: true })
    if (presi.length === 0) return []

    const base = p.ora.getTime()
    const fatti: string[] = []
    for (let i = 0; i < presi.length; i++) {
        const quando = new Date(base + i)
        const res = await tx.update(leads).set({
            assignedToId: p.gdoId,
            // Il lead entra nel funnel adesso (come pickAndAssignBuckets).
            assignedAt: sql`COALESCE(${leads.assignedAt}, ${quando})`,
            lancioPool: null,
            updatedAt: quando,
            version: sql`${leads.version} + 1`,
        }).where(and(eq(leads.id, presi[i].id), isNull(leads.assignedToId), pescabileDaPoolSql())).returning({ id: leads.id })
        if (res.length) fatti.push(presi[i].id)
    }
    if (fatti.length === 0) return []

    // Visibile in un UPDATE a parte: nello stesso UPDATE dell'assegnatario il
    // trigger leads_scorta_reset azzererebbe uno stato uguale a prima (vedi
    // regiaDb.ts). Questo UPDATE non tocca assignedToId/callCount, il trigger tace.
    await tx.update(leads).set({ scortaStato: 'visibile', scortaDal: null })
        .where(and(inArray(leads.id, fatti), eq(leads.assignedToId, p.gdoId)))

    await tx.insert(leadEvents).values(fatti.map((id, i) => ({
        id: crypto.randomUUID(),
        leadId: id,
        eventType: 'ASSIGNED',
        userId: null,
        timestamp: new Date(base + i),
        metadata: { source: p.source, bucket: p.bucket, assignedToUser: p.gdoId, ...(p.meta ?? {}) },
        companyId: p.companyId,
    })))
    return fatti
}

/**
 * Il GDO può ricevere lead dei pool? Squadra vera (GDO attivo, non bot, non
 * prova, con un nome) E nel giro dei ridati (`botReturnIntake`, il flag Ridati
 * di /gestione): al 30/11/2026 sono 105, 106, 115, 116, 119 (110 rientra quando
 * gli si riaccendono i rubinetti). Chi ha il flag spento non riceve né la
 * distribuzione né la ricarica, chiunque metta l'esito.
 */
async function gdoDellaSquadra(ex: Esecutore, gdoId: string): Promise<{ scortaAttiva: boolean; ricaricaPoolUltimaAt: Date | null } | null> {
    const [u] = await ex.select({
        role: users.role, isActive: users.isActive, isBot: users.isBot, isTest: users.isTest, firstName: users.firstName,
        companyId: users.companyId, scortaAttiva: users.scortaAttiva, ricaricaPoolUltimaAt: users.ricaricaPoolUltimaAt,
        botReturnIntake: users.botReturnIntake,
    }).from(users).where(eq(users.id, gdoId)).limit(1)
    if (!u || u.companyId !== FENICE || !u.botReturnIntake || !isTeamMember({ ...u, isActive: !!u.isActive })) return null
    return { scortaAttiva: u.scortaAttiva, ricaricaPoolUltimaAt: u.ricaricaPoolUltimaAt }
}

// ── Dopo un ridato ─────────────────────────────────────────────────────────

export interface EsitoDopoRidato {
    resoVisibile: boolean
    scattata: boolean
    assegnati: Record<string, string[]>
}

/**
 * Dopo un ridato assegnato a un GDO (transazione del ridato già chiusa):
 *  1. riserva spenta per quel GDO → il ridato si scrive 'visibile' (altrimenti
 *     resterebbe "da classificare" per i conteggi della riserva e del giro serale;
 *     la board lo mostra comunque);
 *  2. distribuzione accesa → contatore +1 atomico; al passo `ogni` si pescano
 *     i lead dei pool, ogni pool in una transazione sua.
 * Non lancia mai: un errore o un pool vuoto finiscono nei log, il ridato resta com'è.
 */
export async function dopoRidatoAlGdo(gdoId: string, ridatoLeadId: string, ora: Date = new Date()): Promise<EsitoDopoRidato> {
    const esito: EsitoDopoRidato = { resoVisibile: false, scattata: false, assegnati: {} }
    let gdo: Awaited<ReturnType<typeof gdoDellaSquadra>> = null
    try {
        // Sotto lo stesso lock consultivo della riserva ('scorta:'+id): la
        // lettura dell'interruttore e la scrittura dello stato non si
        // intrecciano con una classificazione, uno sblocco o un'accensione.
        gdo = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'scorta:' + gdoId}))`)
            const g = await gdoDellaSquadra(tx, gdoId)
            if (!g || g.scortaAttiva) return g
            const r = await tx.update(leads).set({ scortaStato: 'visibile', scortaDal: null })
                .where(and(eq(leads.id, ridatoLeadId), eq(leads.assignedToId, gdoId), isNull(leads.scortaStato)))
                .returning({ id: leads.id })
            esito.resoVisibile = r.length > 0
            return g
        })
    } catch (e) {
        console.error('[pool-ridati] ridato visibile non scritto', { gdoId, ridatoLeadId }, e)
        // Il contatore va avanti lo stesso.
        try { gdo = await gdoDellaSquadra(db, gdoId) } catch { gdo = null }
    }
    if (!gdo) return esito

    let imp: ImpostazioneDistribuzione
    try {
        imp = await leggiDistribuzione()
    } catch (e) {
        console.error('[pool-ridati] impostazione non letta', e)
        return esito
    }
    if (!imp.attivo || imp.pool.length === 0) return esito

    try {
        // +1 e azzeramento in un solo UPDATE: due ridati insieme allo stesso GDO
        // non possono vedere lo stesso valore. Stessa regola di passoContatore.
        const [r] = await db.update(users).set({
            poolRidatiContatore: sql`CASE WHEN ${users.poolRidatiContatore} + 1 >= ${imp.ogni} THEN 0 ELSE ${users.poolRidatiContatore} + 1 END`,
        }).where(eq(users.id, gdoId)).returning({ c: users.poolRidatiContatore })
        esito.scattata = !!r && r.c === 0
    } catch (e) {
        console.error('[pool-ridati] contatore non aggiornato', { gdoId }, e)
        return esito
    }
    if (!esito.scattata) return esito

    // Ogni pesca in una transazione sua; un pool vuoto o in errore dà [] e,
    // con `compensa`, il lead che manca si chiede all'altro pool.
    esito.assegnati = await pescaCompensata(imp.pool, imp.compensa, async (bucket, n) => {
        try {
            const ids = await db.transaction(tx => assegnaDaPool(tx, {
                companyId: FENICE, bucket, n, gdoId, source: 'distribuzione_pool', ora, meta: { ridatoLeadId },
            }))
            if (ids.length < n) console.warn(`[pool-ridati] pool ${bucket} vuoto o non attivo: ${ids.length}/${n} al GDO ${gdoId}`)
            return ids
        } catch (e) {
            console.error(`[pool-ridati] pesca dal pool ${bucket} fallita per il GDO ${gdoId}`, e)
            return []
        }
    })
    console.log(`[pool-ridati] GDO ${gdoId} ridato ${ridatoLeadId}: ${JSON.stringify(Object.fromEntries(Object.entries(esito.assegnati).map(([b, ids]) => [b, ids.length])))}`)
    return esito
}

// ── Ricarica dal Pool 1 ────────────────────────────────────────────────────

/**
 * Lead da chiamare in prima chiamata che il GDO VEDE: mai chiamati, non
 * scartati, non in appuntamento, senza richiamo. Con la riserva accesa solo i
 * visibili (stessa regola di contaVisibiliDaChiamare in scortaDb.ts), con la
 * riserva spenta tutti, come li mostra la board.
 */
export async function contaDaChiamareVisibili(ex: Esecutore, companyId: string, userId: string, riservaAccesa: boolean): Promise<number> {
    const [r] = await ex.select({ n: sql<number>`count(*)::int` }).from(leads).where(and(
        eq(leads.companyId, companyId),
        leadDelMondoDiAccount(userId),
        eq(leads.assignedToId, userId),
        ne(leads.status, 'REJECTED'),
        ne(leads.status, 'APPOINTMENT'),
        isNull(leads.recallDate),
        eq(leads.callCount, 0),
        riservaAccesa ? or(
            eq(leads.scortaStato, 'visibile'),
            sql`upper(trim(coalesce(${leads.funnel}, ''))) = 'BLACK FRIDAY'`,
            sql`exists (select 1 from "botContactRequests" r where r."leadId" = ${leads.id} and r."status" <> 'closed')`,
        ) : undefined,
    ))
    return Number(r?.n ?? 0)
}

/**
 * Ricarica il GDO dai pool se serve. `daChiamareVisti` è il conteggio che il
 * chiamante ha già (la board): sopra soglia non si apre nessuna transazione.
 * Sotto lock consultivo per GDO (lo stesso della riserva, così non si
 * intreccia con uno sblocco) si rilegge tutto: intervallo minimo dall'ultima
 * ricarica e conteggio dal DB. Restituisce gli id assegnati; non lancia mai.
 */
export async function ricaricaSeServe(companyId: string, userId: string, daChiamareVisti: number | null, ora: Date = new Date()): Promise<string[]> {
    try {
        if (companyId !== FENICE) return []
        const imp = await leggiRicarica()
        if (!imp.attivo || imp.pool.length === 0) return []
        if (daChiamareVisti !== null && daChiamareVisti > imp.soglia) return []
        // Controllo veloce senza lock: dentro l'intervallo minimo non si apre
        // nessuna transazione (la board di un GDO a pool vuoti si rilegge spesso).
        const prima = await gdoDellaSquadra(db, userId)
        if (!prima) return []
        const visti = daChiamareVisti ?? await contaDaChiamareVisibili(db, companyId, userId, prima.scortaAttiva)
        if (!deveRicaricare({ impostazione: imp, daChiamare: visti, ultimaRicarica: prima.ricaricaPoolUltimaAt, ora })) return []

        let fatta = false
        const ids = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'scorta:' + userId}))`)
            const gdo = await gdoDellaSquadra(tx, userId)
            if (!gdo) return {} as Record<string, string[]>
            const daChiamare = await contaDaChiamareVisibili(tx, companyId, userId, gdo.scortaAttiva)
            if (!deveRicaricare({ impostazione: imp, daChiamare, ultimaRicarica: gdo.ricaricaPoolUltimaAt, ora })) return {} as Record<string, string[]>
            // L'ora si scrive anche se il pool è vuoto: per `intervalloMinuti`
            // la board non riprova a ogni lettura.
            await tx.update(users).set({ ricaricaPoolUltimaAt: ora }).where(eq(users.id, userId))
            fatta = true
            // Una pesca per pool in un savepoint: un errore su un pool non
            // annulla quello che l'altro ha già dato; con `compensa` i mancanti
            // si chiedono all'altro pool (10 + 10, totale 20 se c'è).
            const presi = await pescaCompensata(imp.pool, imp.compensa, async (bucket, n) => {
                try {
                    return await tx.transaction(sp => assegnaDaPool(sp, {
                        companyId, bucket, n, gdoId: userId, source: 'ricarica_pool', ora,
                        meta: { daChiamarePrima: daChiamare },
                    }))
                } catch (e) {
                    console.error(`[ricarica-pool] pesca dal pool ${bucket} fallita per il GDO ${userId}`, e)
                    return []
                }
            })
            return presi
        })
        if (!fatta) return []
        const tutti = Object.values(ids).flat()
        const voluti = imp.pool.reduce((t, p) => t + p.n, 0)
        if (tutti.length < voluti) console.warn(`[ricarica-pool] GDO ${userId}: ${tutti.length}/${voluti} (pool vuoti o non attivi)`)
        if (tutti.length) console.log(`[ricarica-pool] GDO ${userId}: ${JSON.stringify(Object.fromEntries(Object.entries(ids).map(([b, x]) => [b, x.length])))}`)
        return tutti
    } catch (e) {
        console.error('[ricarica-pool] fallita', { userId }, e)
        return []
    }
}
