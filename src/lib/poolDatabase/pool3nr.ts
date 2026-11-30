// Pool 2 «Database con app passato (3NR ottobre)» (titolare 30/11/2026).
// Una scheda NUOVA per persona scartata dalle Conferme per 3 NR a ottobre 2026,
// come fanno tutti i pool database: funnel 'Database' (KPI e logiche dei
// database), bucket DB_3NR_2026_10, registrata in launchPools. La scheda vecchia
// non si tocca (le statistiche di ottobre restano com'erano); il legame è
// nell'evento POOL_DATABASE_CREATO della scheda nuova (schedaVecchiaId).
// Idempotente: un secondo lancio trova telefoni e contatti AC già nel bucket e
// non crea niente.

import crypto from 'crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { launchPools, leadEvents, leads } from '@/db/schema'
import { isPlausiblePhone, normalizePhoneStrict } from '@/lib/phoneNormalize'
import { BUCKET_POOL_3NR, LABEL_POOL_3NR, chiaveTelefono, pianoPool3nr, type PianoPool3nr } from './regole'
import { leggiSchedeScartate3nr } from './scartati3nr'

export const MESE_3NR = '2026-10'
export const EVENTO_POOL_CREATO = 'POOL_DATABASE_CREATO'
const FENICE = 'fenice'

export interface EsitoPool3nr {
    lette: number
    piano: PianoPool3nr
    create: number
    registroScritto: boolean
}

export async function creaPool3nr(p: { esegui: boolean; userId: string | null; ora?: Date }): Promise<EsitoPool3nr> {
    const ora = p.ora ?? new Date()
    const schede = await leggiSchedeScartate3nr(MESE_3NR)
    const gia = await db.select({ phone: leads.phone, acContactId: leads.acContactId }).from(leads)
        .where(and(eq(leads.companyId, FENICE), eq(leads.launchBucket, BUCKET_POOL_3NR)))
    const piano = pianoPool3nr(schede, {
        chiavi: new Set(gia.map(g => chiaveTelefono(g.phone)).filter((k): k is string => !!k)),
        acContactIds: new Set(gia.map(g => g.acContactId).filter((a): a is string => !!a)),
    }, FENICE)
    const esito: EsitoPool3nr = { lette: schede.length, piano, create: 0, registroScritto: false }
    if (!p.esegui) return esito

    await db.transaction(async (tx) => {
        const base = ora.getTime()
        for (let i = 0; i < piano.nuove.length; i += 200) {
            const blocco = piano.nuove.slice(i, i + 200)
            const righe = blocco.map((s, j) => ({
                id: crypto.randomUUID(),
                name: s.name,
                email: s.email,
                phone: s.phone,
                phoneSuspicious: !isPlausiblePhone(normalizePhoneStrict(s.phone)),
                funnel: 'Database',
                source: 'activecampaign',
                acContactId: s.acContactId,
                launchBucket: BUCKET_POOL_3NR,
                status: 'NEW',
                assignedToId: null,
                companyId: FENICE,
                // FIFO della pesca: prima chi è stato scartato prima.
                createdAt: new Date(base + i + j),
                updatedAt: new Date(base + i + j),
            }))
            const inserite = await tx.insert(leads).values(righe).onConflictDoNothing().returning({ id: leads.id })
            const fatte = new Set(inserite.map(r => r.id))
            const eventi = righe.map((r, j) => ({ r, s: blocco[j] })).filter(x => fatte.has(x.r.id)).map(({ r, s }) => ({
                id: crypto.randomUUID(),
                leadId: r.id,
                eventType: EVENTO_POOL_CREATO,
                userId: p.userId,
                timestamp: ora,
                metadata: {
                    bucket: BUCKET_POOL_3NR, schedaVecchiaId: s.schedaVecchiaId, schedeVecchie: s.schedeVecchie,
                    scartatoIl: s.scartatoIl.toISOString(), motivo: 'scartato 3NR ottobre 2026',
                },
                companyId: FENICE,
            }))
            if (eventi.length) await tx.insert(leadEvents).values(eventi)
            esito.create += inserite.length
        }
        await tx.insert(launchPools).values({
            id: crypto.randomUUID(),
            companyId: FENICE,
            bucket: BUCKET_POOL_3NR,
            kind: 'DATABASE_MONTH',
            label: LABEL_POOL_3NR,
            monthKey: null, // non è un mese di creazione AC
            createdBy: p.userId,
        }).onConflictDoUpdate({
            target: [launchPools.companyId, launchPools.bucket],
            set: { archivedAt: null, archivedBy: null, label: LABEL_POOL_3NR },
        })
        esito.registroScritto = true
    })
    return esito
}
