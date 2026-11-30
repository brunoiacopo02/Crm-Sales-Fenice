// Schede scartate dalle Conferme per «3 NR consecutivi» in un mese (titolare
// 30/11/2026). Definizione: evento `conferme_auto_discarded_3nr` con data nel
// mese, ora di Roma (stessa dello script di lettura
// scripts/diretta/lettura-scartati-3nr-ottobre-30-11.ts: 749 lead, 744 telefoni
// a ottobre 2026). Le usano il Pool 2 (schede nuove) e il sync del Pool 1
// (telefoni da escludere).

import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { db } from '@/db'
import { leadEvents, leads } from '@/db/schema'
import { monthBoundsRome } from '@/lib/dateUtils'
import { chiaveTelefono, type SchedaScartata3nr } from './regole'

export const EVENTO_SCARTO_3NR = 'conferme_auto_discarded_3nr'

export async function leggiSchedeScartate3nr(monthKey: string): Promise<SchedaScartata3nr[]> {
    const { start, end } = monthBoundsRome(monthKey)
    const eventi = await db.select({
        leadId: leadEvents.leadId,
        ultimo: sql<string>`max(${leadEvents.timestamp})`,
    }).from(leadEvents).where(and(
        eq(leadEvents.eventType, EVENTO_SCARTO_3NR),
        gte(leadEvents.timestamp, start),
        lt(leadEvents.timestamp, end),
    )).groupBy(leadEvents.leadId)
    const quando = new Map(eventi.map(e => [e.leadId, new Date(e.ultimo)]))
    const ids = [...quando.keys()]
    const out: SchedaScartata3nr[] = []
    for (let i = 0; i < ids.length; i += 500) {
        const righe = await db.select({
            id: leads.id, name: leads.name, phone: leads.phone, email: leads.email, acContactId: leads.acContactId,
            salespersonOutcome: leads.salespersonOutcome, isTest: leads.isTest, companyId: leads.companyId,
        }).from(leads).where(inArray(leads.id, ids.slice(i, i + 500)))
        for (const r of righe) out.push({ ...r, isTest: !!r.isTest, scartatoIl: quando.get(r.id)! })
    }
    return out
}

/** Telefoni (chiaveTelefono) delle schede scartate 3NR del mese, di Fenice e non di prova. */
export async function telefoniScartati3nr(monthKey: string, companyId = 'fenice'): Promise<Set<string>> {
    const out = new Set<string>()
    for (const s of await leggiSchedeScartate3nr(monthKey)) {
        if (s.isTest || s.companyId !== companyId) continue
        const k = chiaveTelefono(s.phone)
        if (k) out.add(k)
    }
    return out
}
