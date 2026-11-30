"use server"

import { db } from "@/db"
import { leads, users, launchPools } from "@/db/schema"
import { and, eq, isNull, sql, inArray, asc } from "drizzle-orm"
import { createClient } from "@/utils/supabase/server"
import { revalidatePath } from "next/cache"
import { currentTenant, assertSalesArea, assertSingleCompany, type TenantContext } from "@/lib/tenancy"
import { pickAndAssignBuckets, pescabileDaPoolSql, AC_KEY } from "@/lib/launchPoolShared"
import {
    CLIENT_LIST_NAMES_NORMALIZED, CLIENT_TAG_NAMES_NORMALIZED, DB_POOL_COMPANY, eseguiSyncMese, reportVuoto,
    type DatabaseSyncReport,
} from "@/lib/poolDatabase/syncMese"
import { LANCIO_BUCKET, isLancioIntakeEnabled } from "@/lib/lancio/intake"
import { chiusuraContataSql } from "@/lib/kpi/chiusureSql"

const DB_POOL_ROLES = ['ADMIN', 'MANAGER', 'TL']

/** Contesto validato per tutte le action dei pool database. Lancia se non autorizzato. */
async function requireDbPoolCtx(): Promise<TenantContext> {
    const ctx = await currentTenant()
    assertSalesArea(ctx)
    if (!DB_POOL_ROLES.includes(ctx.role)) {
        throw new Error(`Forbidden: ruolo ${ctx.role} non autorizzato sui pool database`)
    }
    return ctx
}

export type { DatabaseSyncReport }

export async function syncDatabaseMonthPool(monthKey: string): Promise<DatabaseSyncReport> {
    const report = reportVuoto()
    let ctx: TenantContext
    try {
        ctx = await requireDbPoolCtx()
        assertSingleCompany(ctx) // scrittura: bloccata in modalità "Tutte le aziende"
    } catch (e: any) {
        report.errors.push(String(e?.message || e)); return report
    }
    if (ctx.companyId !== DB_POOL_COMPANY) {
        report.errors.push("I pool database sono disponibili solo con azienda attiva Fenice.")
        return report
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
        report.errors.push(`Mese non valido: "${monthKey}" (atteso YYYY-MM).`)
        return report
    }
    if (!AC_KEY) {
        report.errors.push("ACTIVECAMPAIGN_API_KEY non configurata sul server.")
        return report
    }
    // Guardia temporanea (review finale 2026-07-20): finché l'esclusione "già
    // clienti" non è configurata (Task 7, conferma PO), il sync è disabilitato —
    // un import senza esclusioni sarebbe irreversibile e contraddirebbe la UI.
    if (CLIENT_TAG_NAMES_NORMALIZED.length === 0 && CLIENT_LIST_NAMES_NORMALIZED.length === 0) {
        report.errors.push("Esclusione già clienti non ancora configurata: sync disabilitato fino alla conferma dei tag/liste clienti (in arrivo).")
        return report
    }

    // Il sync vero è in @/lib/poolDatabase/syncMese (provabile a vuoto da script).
    // Per i mesi in ESCLUSIONI_EXTRA_PER_MESE (Pool 1, settembre 2026) applica
    // anche le esclusioni decise dal titolare il 30/11/2026.
    const esito = await eseguiSyncMese({ companyId: ctx.companyId, monthKey, userId: ctx.userId })

    revalidatePath('/', 'layout')
    return esito
}

export type DatabasePoolRow = {
    bucket: string
    label: string
    monthKey: string | null
    archived: boolean
    totale: number
    assegnati: number
    disponibili: number
    chiamati: number
    fissati: number
    confermati: number
    chiusi: number
    fatturatoEur: number
}

/**
 * Una riga per ogni pool DATABASE_MONTH mai sincronizzato (anche archiviati:
 * servono al confronto storico "quale mese rende meglio"). Scope per
 * launchBucket, NON per funnel: i ~17k lead Database storici non c'entrano.
 * Definizioni canon identiche a blackSummerStats (fissati=appointmentCreatedAt,
 * confermati=confirmationsOutcome, chiusi=salespersonOutcome, fatturato=closeAmountEur).
 * Ritorna null con azienda attiva ≠ Fenice (sezione nascosta).
 */
export async function getDatabasePoolStats(): Promise<DatabasePoolRow[] | null> {
    const ctx = await requireDbPoolCtx()
    // Sezione operativa: nascosta in modalità "Tutte le aziende" (sola lettura, no assertSingleCompany).
    if (ctx.isAllCompanies) return null
    if (ctx.companyId !== DB_POOL_COMPANY) return null

    const pools = await db.select().from(launchPools).where(and(
        eq(launchPools.companyId, ctx.companyId),
        eq(launchPools.kind, 'DATABASE_MONTH'),
    )).orderBy(asc(launchPools.monthKey))
    if (pools.length === 0) return []

    const buckets = pools.map(p => p.bucket)
    const aggRows = await db
        .select({
            bucket: leads.launchBucket,
            totale: sql<number>`count(*)::int`,
            assegnati: sql<number>`count(*) FILTER (WHERE ${leads.assignedToId} IS NOT NULL)::int`,
            // Pescabili davvero: come pickAndAssignBuckets (NEW, mai chiamati, non a senso unico).
            disponibili: sql<number>`count(*) FILTER (WHERE ${leads.assignedToId} IS NULL AND ${pescabileDaPoolSql()})::int`,
            chiamati: sql<number>`count(*) FILTER (WHERE ${leads.callCount} >= 1)::int`,
            fissati: sql<number>`count(*) FILTER (WHERE ${leads.appointmentCreatedAt} IS NOT NULL)::int`,
            confermati: sql<number>`count(*) FILTER (WHERE ${leads.confirmationsOutcome} = 'confermato')::int`,
            // Upsell (migr. 0064): negli euro, non nel numero di chiusi.
            chiusi: sql<number>`count(*) FILTER (WHERE ${chiusuraContataSql()})::int`,
            fatturatoEur: sql<number>`COALESCE(sum(${leads.closeAmountEur}) FILTER (WHERE ${leads.salespersonOutcome} = 'Chiuso'), 0)::float`,
        })
        .from(leads)
        .where(and(
            eq(leads.companyId, ctx.companyId),
            inArray(leads.launchBucket, buckets),
        ))
        .groupBy(leads.launchBucket)
    const byBucket = new Map(aggRows.map(r => [r.bucket as string, r]))

    return pools.map(p => {
        const agg = byBucket.get(p.bucket)
        return {
            bucket: p.bucket,
            label: p.label,
            monthKey: p.monthKey,
            archived: p.archivedAt != null,
            totale: agg?.totale ?? 0,
            assegnati: agg?.assegnati ?? 0,
            disponibili: agg?.disponibili ?? 0,
            chiamati: agg?.chiamati ?? 0,
            fissati: agg?.fissati ?? 0,
            confermati: agg?.confermati ?? 0,
            chiusi: agg?.chiusi ?? 0,
            fatturatoEur: agg?.fatturatoEur ?? 0,
        }
    })
}

export type DatabaseAssignReport = {
    ok: boolean
    errors: string[]
    perGdo: Record<string, { count: number, name: string }>
    totalAssigned: number
}

export async function assignFromDatabasePool(input: { bucket: string; count: number; gdoIds: string[] }): Promise<DatabaseAssignReport> {
    const report: DatabaseAssignReport = { ok: false, errors: [], perGdo: {}, totalAssigned: 0 }
    let ctx: TenantContext
    try {
        ctx = await requireDbPoolCtx()
        assertSingleCompany(ctx) // scrittura: bloccata in modalità "Tutte le aziende"
    } catch (e: any) {
        report.errors.push(String(e?.message || e)); return report
    }
    if (ctx.companyId !== DB_POOL_COMPANY) {
        report.errors.push("I pool database sono disponibili solo con azienda attiva Fenice.")
        return report
    }

    // Il bucket DEVE essere un pool DATABASE_MONTH attivo del registro: mai
    // fidarsi del bucket arrivato dal client (potrebbe puntare a WEBINAR ecc.).
    const [pool] = await db.select().from(launchPools).where(and(
        eq(launchPools.companyId, ctx.companyId),
        eq(launchPools.bucket, input.bucket),
        eq(launchPools.kind, 'DATABASE_MONTH'),
        isNull(launchPools.archivedAt),
    )).limit(1)
    if (!pool) {
        report.errors.push("Pool non trovato o già rimosso.")
        return report
    }

    const count = Math.max(0, Math.floor(input.count || 0))
    if (count === 0) {
        report.errors.push("Devi specificare almeno 1 lead da pescare.")
        return report
    }
    if (!input.gdoIds || input.gdoIds.length === 0) {
        report.errors.push("Devi selezionare almeno 1 GDO destinatario.")
        return report
    }

    const selectedGdos = (await db.select().from(users).where(and(
        eq(users.companyId, ctx.companyId),
        inArray(users.id, input.gdoIds),
    )))
        // L'account di prova (migr. 0050) non riceve lead veri.
        .filter((u: any) => u.role === 'GDO' && u.isActive === true && u.isTest !== true)
    if (selectedGdos.length === 0) {
        report.errors.push("Nessuno dei GDO selezionati è attivo.")
        return report
    }
    if (selectedGdos.length !== input.gdoIds.length) {
        report.errors.push(`${input.gdoIds.length - selectedGdos.length} GDO selezionati ignorati perché non attivi.`)
    }

    const supabase = await createClient()
    const { data: { user: supabaseUser } } = await supabase.auth.getUser()

    for (const g of selectedGdos) {
        report.perGdo[g.id] = { count: 0, name: g.displayName || g.name || g.id }
    }

    const result = await pickAndAssignBuckets({
        companyId: ctx.companyId,
        requests: [{ bucket: input.bucket, count }],
        selectedGdos,
        adminId: supabaseUser?.id,
        // Pool database: i lead arrivano visibili, mai in riserva (titolare 30/11/2026).
        visibile: true,
    })
    for (const [gdoId, n] of Object.entries(result.assigned[input.bucket] ?? {})) {
        report.perGdo[gdoId].count += n
    }
    report.totalAssigned = result.totalAssigned

    revalidatePath('/', 'layout')
    report.ok = report.totalAssigned > 0
    if (report.totalAssigned === 0 && report.errors.length === 0) {
        report.errors.push("Nessun lead pescato (il pool potrebbe essere vuoto).")
    }
    return report
}

/**
 * Archivia un pool del registro (card nascosta su /import). Generica: vale per
 * i pool database (DB_*) e per BLACK_SUMMER. Guardia server: rifiuta finché
 * esistono lead del bucket non assegnati — regola PO "si rimuove solo dopo
 * aver assegnato tutto". Non cancella MAI nessun lead.
 */
export async function archiveLaunchPool(bucket: string): Promise<{ ok: boolean; error?: string }> {
    let ctx: TenantContext
    try {
        ctx = await requireDbPoolCtx()
        assertSingleCompany(ctx) // scrittura: bloccata in modalità "Tutte le aziende"
    } catch (e: any) {
        return { ok: false, error: String(e?.message || e) }
    }
    if (ctx.companyId !== DB_POOL_COMPANY) {
        return { ok: false, error: "Disponibile solo con azienda attiva Fenice." }
    }

    // Pool del lancio: la precondizione qui sotto (zero lead non assegnati) e'
    // lo stato NORMALE del lancio, perche' i suoi lead nascono assegnati al
    // bot. Senza questa riga bastava un click per far sparire la card e con lei
    // sync, push e distribuzione mentre il lancio e' vivo. La regola piu'
    // semplice che tiene: finche' l'interruttore dell'intake e' acceso il pool
    // non si rimuove. Spento il lancio, la rimozione torna possibile — e resta
    // comunque reversibile, un sync riuscito de-archivia la riga.
    if (bucket === LANCIO_BUCKET && isLancioIntakeEnabled()) {
        return { ok: false, error: "Il lancio è ancora acceso (LANCIO_WEBDEV_INTAKE=on): spegni l'interruttore prima di rimuovere il pool." }
    }

    const [pool] = await db.select().from(launchPools).where(and(
        eq(launchPools.companyId, ctx.companyId),
        eq(launchPools.bucket, bucket),
        isNull(launchPools.archivedAt),
    )).limit(1)
    if (!pool) return { ok: false, error: "Pool non trovato o già rimosso." }

    const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(leads)
        .where(and(
            eq(leads.companyId, ctx.companyId),
            eq(leads.launchBucket, bucket),
            isNull(leads.assignedToId),
        ))
    if (n > 0) {
        return { ok: false, error: `Ci sono ancora ${n} lead non assegnati: assegnali tutti prima di rimuovere il pool.` }
    }

    await db.update(launchPools)
        .set({ archivedAt: new Date(), archivedBy: ctx.userId })
        .where(eq(launchPools.id, pool.id))

    revalidatePath('/', 'layout')
    return { ok: true }
}
