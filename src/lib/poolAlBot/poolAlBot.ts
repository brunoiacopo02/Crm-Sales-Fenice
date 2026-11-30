// Spinta giornaliera dei prenotati del pool al bot (titolare 30/11/2026). Le regole e il
// perche' stanno in ./regole.ts; qui le letture e le scritture. Gira dentro il cron orario
// marketing-coda-bot, PRIMA degli altri giri: nessun cron nuovo.
// ORDINE DI RILASCIO: `pool_al_bot` si accende solo dopo il deploy del bot v1.19 verificato.

import crypto from 'node:crypto'
import { and, asc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm'
import { db } from '@/db'
import { appSettings, leadEvents, leads } from '@/db/schema'
import { pushLeadToBot } from '@/lib/bot-fissatore/push'
import { accountBotFenice, segnaProvenienzaDatabase } from '@/lib/marketingQueue/databaseAlBot'
import { EVENTO_DATABASE_BOT, azioneDaPush } from '@/lib/marketingQueue/database'
import {
    EVENTO_POOL_BOT_RILASCIATO, MAX_SPINTE_POOL, POOL_AL_BOT_KEY, SPINTA_DEL_LEAD_SQL, VIA_PRENOTAZIONE, azionePool, parseConfigPoolAlBot,
    type ConfigPoolAlBot,
} from './regole'

const FENICE = 'fenice'

export type EsitoPoolAlBot =
    | { ok: true; motivo: 'spento' | 'nessun_prenotato' }
    | { ok: false; error: string }
    | { ok: true; motivo: 'ok' | 'fermato'; spinti: number; aperti: number; rilasciati: number; chiusi: number; saltati: number; fermatoPer?: string }
    /** Piu' infornate (settembre + 3NR, titolare 30/11/2026): un giro per ognuna. */
    | { ok: true; motivo: 'per_infornata'; infornate: Record<string, EsitoPoolAlBot> }

export async function leggiConfigPoolAlBot(): Promise<ConfigPoolAlBot> {
    const [row] = await db.select({ value: appSettings.value }).from(appSettings)
        .where(and(eq(appSettings.key, POOL_AL_BOT_KEY), eq(appSettings.companyId, FENICE))).limit(1)
    return parseConfigPoolAlBot(row?.value)
}

/** I prenotati di un'infornata ancora "in attesa di apertura" (nessun evento DATABASE_BOT). */
function inAttesaSql() {
    return notExists(db.select({ x: sql`1` }).from(leadEvents).where(and(
        sql`${leadEvents.leadId} = "leads"."id"`, eq(leadEvents.eventType, EVENTO_DATABASE_BOT),
    )))
}

/**
 * I prenotati in attesa di apertura: dell'account bot, in un'infornata del pool, NEW, senza
 * evento DATABASE_BOT, con meno di MAX_SPINTE_POOL spinte fallite per colpa loro. Ordine:
 * la posizione salvata alla prenotazione (chi ha risposto al bot piu' di recente prima).
 */
export async function leggiPrenotati(config: ConfigPoolAlBot, bot: { id: string }, limite: number) {
    const spinteDelLead = sql<number>`(SELECT COUNT(*)::int FROM "leadEvents" pe WHERE pe."leadId" = "leads"."id" AND pe."eventType" = 'BOT_PUSHED' AND ${sql.raw(SPINTA_DEL_LEAD_SQL)})`
    const posizione = sql<number>`COALESCE((SELECT MIN((ae.metadata->>'posizione')::int) FROM "leadEvents" ae
        WHERE ae."leadId" = "leads"."id" AND ae."eventType" = 'ASSIGNED' AND ae.metadata->>'via' = ${VIA_PRENOTAZIONE}
          AND ae.metadata->>'posizione' ~ '^[0-9]+$'), 2147483647)`
    return db.select({
        id: leads.id, name: leads.name, phone: leads.phone, email: leads.email, funnel: leads.funnel,
        launchBucket: leads.launchBucket, intakeBatch: leads.intakeBatch,
    }).from(leads).where(and(
        eq(leads.companyId, FENICE),
        eq(leads.assignedToId, bot.id),
        inArray(leads.intakeBatch, config.batch),
        eq(leads.status, 'NEW'),
        eq(leads.isTest, false),
        sql`${leads.launchBucket} IS NOT NULL`,
        sql`${spinteDelLead} < ${MAX_SPINTE_POOL}`,
        inAttesaSql(),
    )).orderBy(asc(posizione), asc(leads.id)).limit(limite)
}

export async function eseguiPoolAlBot(): Promise<EsitoPoolAlBot> {
    const config = await leggiConfigPoolAlBot()
    if (!config.attivo) return { ok: true, motivo: 'spento' }
    const bot = await accountBotFenice()
    if (!bot) return { ok: false, error: 'account bot non trovato' }
    if (config.batch.length === 1) return giroInfornata(config, bot)
    // Un giro per infornata (titolare 30/11/2026): ognuna col suo scaglione e il suo "non
    // adesso". Il 3NR spento o non approvato ferma solo il suo giro, non settembre; la quota
    // di settembre piena non ferma il 3NR.
    const infornate: Record<string, EsitoPoolAlBot> = {}
    for (const b of config.batch) {
        try {
            infornate[b] = await giroInfornata({ ...config, batch: [b] }, bot)
        } catch (e) {
            infornate[b] = { ok: false, error: e instanceof Error ? e.message : 'errore' }
        }
    }
    return { ok: true, motivo: 'per_infornata', infornate }
}

async function giroInfornata(config: ConfigPoolAlBot, bot: { id: string }): Promise<EsitoPoolAlBot> {
    const lista = await leggiPrenotati(config, bot, config.scaglione)
    if (lista.length === 0) return { ok: true, motivo: 'nessun_prenotato' }

    let spinti = 0, aperti = 0, rilasciati = 0, chiusi = 0, saltati = 0
    for (const r of lista) {
        const pool = r.launchBucket as string
        const batch = r.intakeBatch as string
        const esito = await pushLeadToBot({
            leadId: r.id, name: r.name, phone: r.phone ?? '', email: r.email, funnel: r.funnel,
            companyId: FENICE, database: true, pool,
        })
        spinti++
        const azioneDb = azioneDaPush({ result: esito.result, motivo: 'motivo' in esito ? esito.motivo : undefined })
        const dettaglio = 'dettaglio' in esito ? esito.dettaglio ?? null : null
        const azione = azionePool(azioneDb, dettaglio)
        if (azione === 'ferma') {
            console.log(`[pool-al-bot] fermato su ${r.id}: ${azioneDb.esito}`)
            return { ok: true, motivo: 'fermato', spinti, aperti, rilasciati, chiusi, saltati, fermatoPer: azioneDb.esito }
        }
        if (azione === 'salta') { saltati++; continue }

        const now = new Date()
        if (azione === 'aperto') {
            // Resta del bot, a senso unico. `assignedAt` parte da qui: la prenotazione non lo tocca.
            await db.transaction(async (tx) => {
                await tx.update(leads)
                    .set({ assignedAt: sql`COALESCE(${leads.assignedAt}, ${now})`, updatedAt: now, version: sql`${leads.version} + 1` })
                    .where(and(eq(leads.id, r.id), eq(leads.assignedToId, bot.id)))
                const provenienza = await segnaProvenienzaDatabase(tx, r.id, now)
                await tx.insert(leadEvents).values({
                    id: crypto.randomUUID(), leadId: r.id, eventType: EVENTO_DATABASE_BOT, userId: null, timestamp: now,
                    metadata: {
                        esito: azioneDb.esito, assegnato: true, via: 'pool_al_bot', pool, intakeBatch: batch, ...provenienza,
                        motivo: 'Titolare 30/11/2026: parte del pool riservata al bot (chi aveva gia\' risposto), senso unico',
                    },
                    companyId: FENICE,
                })
            })
            aperti++
            continue
        }

        if (azione === 'chiudi') {
            // La persona ha gia' una chat del giro database: la lavora il bot. Chiuso a senso
            // unico come i database del bot che non convertono (reassign.ts): REJECTED, di
            // nessuno, infornata intatta (ripescabile in blocco), mai ai GDO.
            await db.transaction(async (tx) => {
                const agg = await tx.update(leads)
                    .set({
                        status: 'REJECTED', assignedToId: null, recallDate: null, recallNote: null, recallMissedAt: null,
                        updatedAt: now, version: sql`${leads.version} + 1`,
                    })
                    .where(and(eq(leads.id, r.id), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, batch), eq(leads.status, 'NEW')))
                    .returning({ id: leads.id })
                await tx.insert(leadEvents).values({
                    id: crypto.randomUUID(), leadId: r.id, eventType: EVENTO_DATABASE_BOT, userId: null, timestamp: now,
                    metadata: {
                        esito: azioneDb.esito, dettaglio, assegnato: false, chiuso: agg.length > 0, via: 'pool_al_bot', pool, intakeBatch: batch,
                        motivo: 'La persona ha gia\' una chat del giro database: la lavora il bot, senso unico',
                    },
                    companyId: FENICE,
                })
            })
            chiusi++
            continue
        }

        // `rilascia`: il bot non lo aprira' mai. Torna nel pool dei GDO come prima della
        // prenotazione (senza assegnatario ne' infornata); guardiano: ancora del bot, in
        // quell'infornata, NEW. Solo POOL_BOT_RILASCIATO: un DATABASE_BOT toglierebbe per
        // sempre la persona dal giro database del marketing.
        await db.transaction(async (tx) => {
            const agg = await tx.update(leads)
                .set({ assignedToId: null, intakeBatch: null, updatedAt: now, version: sql`${leads.version} + 1` })
                .where(and(eq(leads.id, r.id), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, batch), eq(leads.status, 'NEW')))
                .returning({ id: leads.id })
            if (agg.length) {
                await tx.insert(leadEvents).values({
                    id: crypto.randomUUID(), leadId: r.id, eventType: EVENTO_POOL_BOT_RILASCIATO, userId: null, timestamp: now,
                    metadata: { pool, intakeBatch: batch, esitoBot: azioneDb.esito, dettaglio, motivo: 'Il bot non apre questa chat: il lead torna nel pool dei GDO' },
                    companyId: FENICE,
                })
            }
        })
        rilasciati++
    }
    return { ok: true, motivo: 'ok', spinti, aperti, rilasciati, chiusi, saltati }
}

/** I prenotati di un'infornata mai aperti (rilascio di fine mese, conteggio dei prenotati in attesa). Sola lettura. */
export async function prenotatiMaiAperti(batch: string, bot: { id: string }) {
    return db.select({ id: leads.id, launchBucket: leads.launchBucket }).from(leads).where(and(
        eq(leads.companyId, FENICE), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, batch), eq(leads.status, 'NEW'),
        inAttesaSql(),
        isNull(leads.appointmentDate),
    ))
}
