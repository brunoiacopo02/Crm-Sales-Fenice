// Helper condivisi dei pool di /import (Videoeditor, Black Summer, Database
// mensili). Estratti da launchPoolActions.ts (spec 2026-07-20): i file
// actions/ sono "use server" e possono esportare solo async function per il
// client — le utility condivise vivono qui.
import { db } from "@/db"
import { leads, leadEvents } from "@/db/schema"
import { and, eq, sql, inArray } from "drizzle-orm"
import { previewLeadDistribution } from "@/lib/distributionUtils"
import { BATCH_SENSO_UNICO } from "@/lib/intakeBatch"
import crypto from "crypto"

/**
 * Lead pescabile da un pool database (revisione 30/11/2026): da lavorare
 * (status NEW, mai chiamato) e non di un'infornata a SENSO UNICO
 * (BATCH_SENSO_UNICO: il bot li lavora e quello che non converte non torna mai
 * ai GDO, nemmeno da /import). Lo usano la pesca manuale (pickAndAssignBuckets),
 * quella automatica (poolDatabase/assegnaPool.ts) e i «disponibili» di /import.
 */
export function pescabileDaPoolSql() {
    return sql`(${leads.status} = 'NEW' AND ${leads.callCount} = 0 AND (${leads.intakeBatch} IS NULL OR ${leads.intakeBatch} NOT IN (${sql.join(BATCH_SENSO_UNICO.map(b => sql`${b}`), sql`, `)})))`
}

export type BucketRequest = {
    bucket: string
    count: number
    /**
     * Sotto-pool del lancio (colonna lancioPool, migr. 0042). Una stringa pesca
     * solo quel sotto-pool, null solo i lead senza sotto-pool, undefined
     * (default, tutti gli altri pool) non filtra.
     */
    lancioPool?: string | null
}
export type PickAssignResult = {
    /** bucket → gdoId → n. lead assegnati */
    assigned: Record<string, Record<string, number>>
    totalAssigned: number
}

/**
 * Pesca atomica (FOR UPDATE SKIP LOCKED, FIFO su createdAt con tiebreaker id —
 * i lead da sync bulk hanno createdAt identico, stessa lezione del fix
 * pipeline sort 49a61b0) e split equo round-robin sui GDO selezionati.
 * Logga gli eventi ASSIGNED fuori dalla transazione. Condiviso tra pool
 * Videoeditor (WEBINAR/NO_WEBINAR), Black Summer (BLACK_SUMMER) e Database
 * mensili (DB_*).
 */
export async function pickAndAssignBuckets(params: {
    companyId: string
    requests: BucketRequest[]
    selectedGdos: Array<{ id: string; displayName: string | null; name: string | null }>
    adminId?: string
    /**
     * true = i lead arrivano VISIBILI in prima chiamata (scortaStato 'visibile'),
     * anche al GDO con la riserva accesa. Solo i pool database (titolare
     * 30/11/2026, come la consegna al GDO 106 del 30/11): senza, un lead non
     * vergine finiva nascosto in riserva dopo 20 secondi. Default false: gli
     * altri pool restano come prima.
     */
    visibile?: boolean
    /**
     * true (default) = si pescano solo lead da lavorare (pescabileDaPoolSql:
     * status NEW, callCount 0, non a senso unico):
     * nei bucket vecchi ci sono scartati e appuntamenti senza assegnatario che
     * non vanno ridati a nessuno (revisione 30/11/2026). false solo per il pool
     * del lancio, che ha regole sue (lead restituiti dal bot al pool).
     */
    soloDaLavorare?: boolean
}): Promise<PickAssignResult> {
    const { companyId, requests, selectedGdos, adminId, visibile = false, soloDaLavorare = true } = params
    const result: PickAssignResult = { assigned: {}, totalAssigned: 0 }
    const pickedByBucket: Record<string, string[]> = {}
    const pickedSottoPool: Record<string, string> = {}
    for (const r of requests) if (typeof r.lancioPool === 'string') pickedSottoPool[r.bucket] = r.lancioPool

    await db.transaction(async (tx) => {
        for (const { bucket, count, lancioPool } of requests) {
            if (count <= 0) continue
            const filtroSottoPool = lancioPool === undefined
                ? sql``
                : lancioPool === null
                    ? sql`AND "lancioPool" IS NULL`
                    : sql`AND "lancioPool" = ${lancioPool}`
            const picked = await tx.execute(sql`
                SELECT id FROM leads
                WHERE "launchBucket" = ${bucket}
                  AND "assignedToId" IS NULL
                  AND "companyId" = ${companyId}
                  ${filtroSottoPool}
                  ${soloDaLavorare ? sql`AND ${pescabileDaPoolSql()}` : sql``}
                ORDER BY "createdAt" ASC, id ASC
                LIMIT ${count}
                FOR UPDATE SKIP LOCKED
            `)
            const ids: string[] = (picked as any).rows
                ? (picked as any).rows.map((r: any) => r.id)
                : (picked as any).map((r: any) => r.id)
            pickedByBucket[bucket] = ids
        }

        for (const [bucket, ids] of Object.entries(pickedByBucket)) {
            if (ids.length === 0) continue
            result.assigned[bucket] = {}

            const distr = previewLeadDistribution(ids.length, selectedGdos, 'equal', {})
            const assignPlan: string[] = []
            for (const gdoId in distr) {
                for (let i = 0; i < distr[gdoId].count; i++) assignPlan.push(gdoId)
            }

            const idsByGdo: Record<string, string[]> = {}
            for (let i = 0; i < ids.length; i++) {
                const gdo = assignPlan[i] || selectedGdos[0].id
                if (!idsByGdo[gdo]) idsByGdo[gdo] = []
                idsByGdo[gdo].push(ids[i])
            }
            for (const [gdoId, leadIds] of Object.entries(idsByGdo)) {
                await tx
                    .update(leads)
                    // `assignedAt` è la data con cui il lead viene contato nel
                    // mese: qui è il momento vero di ingresso nel funnel, non
                    // l'import nel pool (che può essere di mesi prima).
                    // COALESCE: un lead che era già stato assegnato (il bot lo ha
                    // restituito al pool, spec lancio §4.6) era già stato contato
                    // quando è entrato in circolo la prima volta — regola 0027.
                    // Sui pool di oggi è un no-op: i lead non assegnati hanno
                    // assignedAt NULL.
                    .set({
                        assignedToId: gdoId,
                        assignedAt: sql`coalesce(${leads.assignedAt}, now())`,
                        // Uscito dal pool: il sotto-pool non vale più (no-op fuori dal lancio).
                        lancioPool: null,
                        updatedAt: new Date(),
                    })
                    .where(and(
                        eq(leads.companyId, companyId),
                        inArray(leads.id, leadIds),
                    ))
                if (visibile) {
                    // UPDATE a parte: nello stesso UPDATE dell'assegnatario il
                    // trigger leads_scorta_reset azzererebbe uno stato uguale a
                    // prima (vedi regiaDb.ts); questo non tocca assignedToId.
                    await tx.update(leads)
                        .set({ scortaStato: 'visibile', scortaDal: null })
                        .where(and(
                            eq(leads.companyId, companyId),
                            inArray(leads.id, leadIds),
                            eq(leads.assignedToId, gdoId),
                        ))
                }
                result.assigned[bucket][gdoId] = leadIds.length
                result.totalAssigned += leadIds.length
            }
        }
    })

    // Log eventi ASSIGNED (fuori dalla tx per non bloccarla). Bulk a chunk: 3000
    // insert sequenziali post-tx morivano a metà — lezione review finale. Righe
    // costruite a mano per replicare ESATTAMENTE la shape di logLeadEvent
    // (che qui fa solo un insert singolo su leadEvents, nessun side-effect).
    for (const [bucket, ids] of Object.entries(pickedByBucket)) {
        if (ids.length === 0) continue
        const assignedRows = await db
            .select({ id: leads.id, assignedToId: leads.assignedToId })
            .from(leads)
            .where(and(
                eq(leads.companyId, companyId),
                inArray(leads.id, ids),
            ))
        const eventRows = assignedRows.map((row) => ({
            id: crypto.randomUUID(),
            leadId: row.id,
            eventType: 'ASSIGNED' as const,
            userId: adminId || null,
            fromSection: null,
            toSection: null,
            metadata: {
                source: 'launch_pool', bucket, assignedToUser: row.assignedToId,
                ...(pickedSottoPool[bucket] ? { lancioPool: pickedSottoPool[bucket] } : {}),
            },
            timestamp: new Date(),
            companyId,
        }))
        for (let i = 0; i < eventRows.length; i += 500) {
            await db.insert(leadEvents).values(eventRows.slice(i, i + 500))
        }
    }

    return result
}

// Client AC minimale con retry/backoff anti-429 — stessa logica dell'acGet
// del webhook Fenice (non esportato da lì: route handler). ~5 req/s per
// account, il backoff rispetta Retry-After.
const AC_URL = process.env.ACTIVECAMPAIGN_URL || 'https://feniceacademy0089903.api-us1.com'
export const AC_KEY = process.env.ACTIVECAMPAIGN_API_KEY || ''
const AC_MAX_RETRIES = 4

export async function acGet(path: string, attempt = 0): Promise<any> {
    const res = await fetch(`${AC_URL}/api/3${path}`, {
        headers: { 'Api-Token': AC_KEY, 'Content-Type': 'application/json' },
    })
    if ((res.status === 429 || (res.status >= 500 && res.status < 600)) && attempt < AC_MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after'))
        const backoffMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10000)
            : Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250)
        await new Promise((r) => setTimeout(r, backoffMs))
        return acGet(path, attempt + 1)
    }
    if (!res.ok) throw new Error(`AC API ${res.status}: ${await res.text()}`)
    return res.json()
}

/**
 * Tutti gli id delle liste AC con questo nome normalizzato (trim + lowercase),
 * ordinati. Stessa paginazione difensiva del webhook (5 pagine da 100).
 *
 * Plurale e non singolare perché su AC possono convivere due liste con lo
 * stesso nome (succede quando una campagna viene ricreata): il sync le deve
 * scaricare tutte, altrimenti gli iscritti del "doppione" resterebbero fuori.
 * Stessa regola del webhook (decideLancioIntake, Task 4).
 */
export async function findAcListIdsByName(nameNormalized: string): Promise<string[]> {
    const ids = new Set<string>()
    for (let offset = 0; offset < 500; offset += 100) {
        const res = await acGet(`/lists?limit=100&offset=${offset}`)
        const lists = Array.isArray(res.lists) ? res.lists : []
        if (lists.length === 0) break
        for (const l of lists) {
            const nameNorm = String(l?.name ?? '').trim().toLowerCase()
            if (nameNorm === nameNormalized && l?.id != null) ids.add(String(l.id))
        }
        if (lists.length < 100) break
    }
    return Array.from(ids).sort()
}
