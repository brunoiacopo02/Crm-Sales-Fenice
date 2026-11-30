// Spinta giornaliera dei prenotati del pool al bot (titolare 30/11/2026). Le regole e il
// perche' stanno in ./regole.ts; qui le letture e le scritture. Gira dentro il cron orario
// marketing-coda-bot, dopo i database del marketing: nessun cron nuovo.

import crypto from 'node:crypto'
import { and, asc, eq, inArray, isNull, notExists, sql } from 'drizzle-orm'
import { db } from '@/db'
import { appSettings, leadEvents, leads } from '@/db/schema'
import { pushLeadToBot } from '@/lib/bot-fissatore/push'
import { accountBotFenice, segnaProvenienzaDatabase } from '@/lib/marketingQueue/databaseAlBot'
import { EVENTO_DATABASE_BOT, azioneDaPush } from '@/lib/marketingQueue/database'
import { EVENTO_POOL_BOT_RILASCIATO, MAX_SPINTE_POOL, POOL_AL_BOT_KEY, azionePool, parseConfigPoolAlBot, type ConfigPoolAlBot } from './regole'

const FENICE = 'fenice'

export type EsitoPoolAlBot =
    | { ok: true; motivo: 'spento' | 'nessun_prenotato' }
    | { ok: false; error: string }
    | { ok: true; motivo: 'ok' | 'fermato'; spinti: number; aperti: number; rilasciati: number; saltati: number; fermatoPer?: string }

export async function leggiConfigPoolAlBot(): Promise<ConfigPoolAlBot> {
    const [row] = await db.select({ value: appSettings.value }).from(appSettings)
        .where(and(eq(appSettings.key, POOL_AL_BOT_KEY), eq(appSettings.companyId, FENICE))).limit(1)
    return parseConfigPoolAlBot(row?.value)
}

/**
 * I prenotati ancora "in attesa di apertura": dell'account bot, in un'infornata del pool,
 * NEW, senza un evento DATABASE_BOT. Prima chi e' stato spinto meno volte (una chat ancora
 * viva non tiene in testa sempre gli stessi), poi l'ordine della prenotazione.
 */
export async function leggiPrenotati(config: ConfigPoolAlBot, bot: { id: string }, limite: number) {
    const spinte = sql<number>`(SELECT COUNT(*)::int FROM "leadEvents" pe WHERE pe."leadId" = "leads"."id" AND pe."eventType" = 'BOT_PUSHED')`
    return db.select({
        id: leads.id, name: leads.name, phone: leads.phone, email: leads.email, funnel: leads.funnel,
        launchBucket: leads.launchBucket, intakeBatch: leads.intakeBatch, version: leads.version, spinte,
    }).from(leads).where(and(
        eq(leads.companyId, FENICE),
        eq(leads.assignedToId, bot.id),
        inArray(leads.intakeBatch, config.batch),
        eq(leads.status, 'NEW'),
        eq(leads.isTest, false),
        sql`${leads.launchBucket} IS NOT NULL`,
        sql`${spinte} < ${MAX_SPINTE_POOL}`,
        notExists(db.select({ x: sql`1` }).from(leadEvents).where(and(
            sql`${leadEvents.leadId} = "leads"."id"`, eq(leadEvents.eventType, EVENTO_DATABASE_BOT),
        ))),
    )).orderBy(asc(spinte), asc(leads.updatedAt), asc(leads.id)).limit(limite)
}

export async function eseguiPoolAlBot(): Promise<EsitoPoolAlBot> {
    const config = await leggiConfigPoolAlBot()
    if (!config.attivo) return { ok: true, motivo: 'spento' }
    const bot = await accountBotFenice()
    if (!bot) return { ok: false, error: 'account bot non trovato' }

    const lista = await leggiPrenotati(config, bot, config.scaglione)
    if (lista.length === 0) return { ok: true, motivo: 'nessun_prenotato' }

    let spinti = 0, aperti = 0, rilasciati = 0, saltati = 0
    for (const r of lista) {
        const pool = r.launchBucket as string
        const esito = await pushLeadToBot({
            leadId: r.id, name: r.name, phone: r.phone ?? '', email: r.email, funnel: r.funnel,
            companyId: FENICE, database: true, pool,
        })
        spinti++
        const azioneDb = azioneDaPush({ result: esito.result, motivo: 'motivo' in esito ? esito.motivo : undefined })
        const azione = azionePool(azioneDb)
        if (azione === 'ferma') {
            console.log(`[pool-al-bot] fermato su ${r.id}: ${azioneDb.esito}`)
            return { ok: true, motivo: 'fermato', spinti, aperti, rilasciati, saltati, fermatoPer: azioneDb.esito }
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
                        esito: azioneDb.esito, assegnato: true, via: 'pool_al_bot', pool, intakeBatch: r.intakeBatch, ...provenienza,
                        motivo: 'Titolare 30/11/2026: parte del pool riservata al bot (chi aveva gia\' risposto), senso unico',
                    },
                    companyId: FENICE,
                })
            })
            aperti++
            continue
        }

        // `rilascia`: il bot non lo aprira' mai. Torna nel pool dei GDO come prima della
        // prenotazione (senza assegnatario ne' infornata); il guardiano e' che sia ancora
        // del bot, in quell'infornata, NEW. L'esito resta in un evento DATABASE_BOT (cosi'
        // il giro del marketing non lo ripropone al bot) e in POOL_BOT_RILASCIATO.
        await db.transaction(async (tx) => {
            const agg = await tx.update(leads)
                .set({ assignedToId: null, intakeBatch: null, updatedAt: now, version: sql`${leads.version} + 1` })
                .where(and(eq(leads.id, r.id), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, r.intakeBatch as string), eq(leads.status, 'NEW')))
                .returning({ id: leads.id })
            const ok = agg.length > 0
            await tx.insert(leadEvents).values([
                {
                    id: crypto.randomUUID(), leadId: r.id, eventType: EVENTO_DATABASE_BOT, userId: null, timestamp: now,
                    metadata: { esito: azioneDb.esito, assegnato: false, via: 'pool_al_bot', pool, intakeBatch: r.intakeBatch, rilasciato: ok },
                    companyId: FENICE,
                },
                ...(ok ? [{
                    id: crypto.randomUUID(), leadId: r.id, eventType: EVENTO_POOL_BOT_RILASCIATO, userId: null, timestamp: now,
                    metadata: { pool, intakeBatch: r.intakeBatch, esitoBot: azioneDb.esito, motivo: 'Il bot non apre questa chat: il lead torna nel pool dei GDO' },
                    companyId: FENICE,
                }] : []),
            ])
        })
        rilasciati++
    }
    return { ok: true, motivo: 'ok', spinti, aperti, rilasciati, saltati }
}

/** I prenotati di un'infornata mai aperti (per il rilascio di fine mese). Sola lettura. */
export async function prenotatiMaiAperti(batch: string, bot: { id: string }) {
    return db.select({ id: leads.id, launchBucket: leads.launchBucket }).from(leads).where(and(
        eq(leads.companyId, FENICE), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, batch), eq(leads.status, 'NEW'),
        notExists(db.select({ x: sql`1` }).from(leadEvents).where(and(
            sql`${leadEvents.leadId} = "leads"."id"`, eq(leadEvents.eventType, EVENTO_DATABASE_BOT),
        ))),
        isNull(leads.appointmentDate),
    ))
}
