'use server';

import { db } from "@/db";
import { leads, monthlyLeadTargets, monthlyFunnelBaselines, launchPools } from "@/db/schema";
import { and, gte, lt, sql, eq, or, isNull, isNotNull } from "drizzle-orm";
import { createClient } from "@/utils/supabase/server";
import { currentTenant, assertSalesArea, assertSingleCompany, type TenantContext } from '@/lib/tenancy';
import { isConfermeTl } from "@/lib/confermeTl";
import {
    countWorkingDaysInMonth,
    countWorkingDaysElapsed,
    currentYearMonthRome,
    parseYearMonth,
} from "@/lib/workingDaysUtils";
import { stageHits } from "@/lib/kpi/funnelStages";
import { funnelStatistico, FUNNEL_DATABASE_APP_PASSATO } from "@/lib/kpi/marketingFunnels";
import { PREFISSO_BUCKET_3NR } from "@/lib/poolAlBot/regole";
import { nonUpsellSql } from "@/lib/kpi/chiusureSql";
import { contaNeiKpiSql, fuoriDalMagazzinoSql } from "@/lib/intakeBatch";
import { leadVero } from "@/lib/prova/sql";
import { LANCIO_BUCKET } from "@/lib/lancio/intake";
import { isSelfBooked } from "@/lib/salesPipeline/sentinel";
import crypto from "crypto";

async function requireAdmin() {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    const role = user.user_metadata?.role;
    if (role !== 'ADMIN') return null;
    return { id: user.id, role };
}

/**
 * Guard di sola lettura per la dashboard Sales Manager: oltre all'ADMIN,
 * consente l'accesso in lettura al TL del team Conferme (Alberto, gating per
 * email via isConfermeTl) e al TL GDO (role TL, decisione PO 2026-07-05, che
 * ha accesso pieno alla pagina /panoramica-generale). NON usare per le
 * mutation: i target restano ADMIN-only.
 */
async function requireSalesOverviewRead() {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    const role = user.user_metadata?.role;
    if (role === 'ADMIN' || role === 'TL') return { id: user.id, role };
    if (role === 'CONFERME' && isConfermeTl(user.email)) return { id: user.id, role };
    return null;
}

/**
 * Ctx "forzato" su una singola azienda, usato in modalità "Tutte le aziende"
 * per calcolare la panoramica per ciascuna azienda con la logica single-company
 * esistente (baseline/delta per-azienda preservati), prima di sommare i risultati.
 */
function singleCompanyCtx(ctx: TenantContext, companyId: string): TenantContext {
    return { ...ctx, companyId, isAllCompanies: false };
}

export type LeadOverviewRow = {
    label: string;            // 'Nuovi' | 'DB' | 'Totale'
    actCount: number;
    actPercent: number | null;
    targetCount: number;
    targetPercent: number | null;
    aggiungere: number | null; // null for Totale row
};

export type LeadOverviewResult = {
    success: true;
    yearMonth: string;
    isConfigured: boolean;
    config: {
        targetNuovi: number;
        targetDatabase: number;
        /** Valore RISOLTO (mai 0): override manuale se > 0 nel DB, altrimenti countWorkingDaysInMonth. */
        workingDays: number;
        /** true se nel DB workingDays=0 (convenzione "auto"): il modal la usa per inizializzare il checkbox. */
        workingDaysIsAuto: boolean;
        baselineNuovi: number;
        baselineDatabase: number;
        baselineSetAt: string | null;
    } | null;
    workingDaysElapsed: number;
    rows: LeadOverviewRow[];
    totals: {
        actCount: number;
        actDailyAvg: number;
        targetCount: number;
        targetDailyAvg: number;
    };
} | { success: false; error: string };

/**
 * Fetch the panoramica overview for a given month (defaults to current).
 */
export async function getLeadOverview(yearMonth?: string): Promise<LeadOverviewResult> {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireSalesOverviewRead();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };

        const ym = yearMonth || currentYearMonthRome();
        if (ctx.isAllCompanies) {
            const parts = await Promise.all(
                ctx.allowedCompanies.map((c) => leadOverviewForCompany(singleCompanyCtx(ctx, c), ym)),
            );
            return mergeLeadOverviews(parts, ym);
        }
        return await leadOverviewForCompany(ctx, ym);
    } catch (error: any) {
        console.error('Errore getLeadOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

async function leadOverviewForCompany(ctx: TenantContext, ym: string): Promise<LeadOverviewResult> {
    try {
        const { year, month } = parseYearMonth(ym);

        // Month boundaries — Europe/Rome interpreted via UTC-ish dates. We use UTC
        // midpoints to avoid DST off-by-one; the DB column is timestamptz.
        const monthStart = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
        const monthEnd = new Date(Date.UTC(year, month, 1, 0, 0, 0));

        // Load config for this month
        const [cfg] = await db.select().from(monthlyLeadTargets)
            .where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.yearMonth, ym),
            ));

        // Count leads added in this month, by category.
        // Category = 'DB' if funnel (lowercased) = 'database', else 'Nuovi'.
        // ACT = baseline + every lead created in the current month. If that causes
        // double-counting, the admin adjusts the baseline via the modal.
        const grouped = await db
            .select({
                isDb: sql<boolean>`LOWER(COALESCE(${leads.funnel}, '')) = 'database'`,
                c: sql<number>`count(*)::int`,
            })
            .from(leads)
            .where(and(
                eq(leads.companyId, ctx.companyId),
                // Lead dei pool /import (launchBucket) non ancora assegnati =
                // magazzino: contano solo dall'assegnazione (PO 2026-07-20), e
                // dal mese in cui vengono assegnati (migr. 0027) — prima
                // rientravano nel mese di caricamento del pool.
                sql`COALESCE(${leads.assignedAt}, ${leads.createdAt}) >= ${monthStart}`,
                sql`COALESCE(${leads.assignedAt}, ${leads.createdAt}) < ${monthEnd}`,
                fuoriDalMagazzinoSql(),
                // Infornate anomale: contano SOLO i lead davvero lavorati, cioè
                // quelli passati a funnel 'Database'. Gli altri sono scarti mai
                // chiamati, e non sono lead che abbiamo acquisito.
                //
                // Senza questa riga, il 16/09/2026 la dashboard mostrava 10.968
                // lead nuovi di settembre contro i 4.073 veri: 6.895 erano gli
                // scarti del flood della lista 133.
                contaNeiKpiSql(),
            ))
            .groupBy(sql`LOWER(COALESCE(${leads.funnel}, '')) = 'database'`);

        let liveNuovi = 0;
        let liveDb = 0;
        for (const r of grouped) {
            if (r.isDb) liveDb = r.c;
            else liveNuovi = r.c;
        }

        const baselineNuovi = cfg?.baselineNuovi || 0;
        const baselineDb = cfg?.baselineDatabase || 0;

        const actNuovi = baselineNuovi + liveNuovi;
        const actDb = baselineDb + liveDb;
        const actTotal = actNuovi + actDb;

        // Target proportional to working days elapsed
        const workingDays = cfg?.workingDays || countWorkingDaysInMonth(year, month);
        const elapsed = countWorkingDaysElapsed(year, month, new Date());
        const dailyTargetNuovi = cfg ? cfg.targetNuovi / workingDays : 0;
        const dailyTargetDb = cfg ? cfg.targetDatabase / workingDays : 0;
        const targetNuoviProportional = cfg ? Math.round(dailyTargetNuovi * elapsed) : 0;
        const targetDbProportional = cfg ? Math.round(dailyTargetDb * elapsed) : 0;
        const targetTotal = targetNuoviProportional + targetDbProportional;

        // Percentages
        const actPercentNuovi = actTotal > 0 ? (actNuovi / actTotal) * 100 : 0;
        const actPercentDb = actTotal > 0 ? (actDb / actTotal) * 100 : 0;
        const targetPercentNuovi = targetTotal > 0 ? (targetNuoviProportional / targetTotal) * 100 : 0;
        const targetPercentDb = targetTotal > 0 ? (targetDbProportional / targetTotal) * 100 : 0;

        // "Aggiungere" — how many of each category to add now so that the split
        // matches the target percentage. If the current share is above the target
        // share, return 0 (can't remove leads).
        // Formula: X = (target_share * total - current) / (1 - target_share)
        function aggiungere(current: number, total: number, targetShare: number): number {
            if (targetShare >= 1 || targetShare <= 0) return 0;
            const currentShare = total > 0 ? current / total : 0;
            if (currentShare >= targetShare) return 0;
            const X = (targetShare * total - current) / (1 - targetShare);
            return Math.max(0, Math.round(X));
        }

        const targetShareNuovi = targetTotal > 0 ? targetNuoviProportional / targetTotal : 0;
        const targetShareDb = targetTotal > 0 ? targetDbProportional / targetTotal : 0;
        const aggiungereNuovi = cfg ? aggiungere(actNuovi, actTotal, targetShareNuovi) : 0;
        const aggiungereDb = cfg ? aggiungere(actDb, actTotal, targetShareDb) : 0;

        const rows: LeadOverviewRow[] = [
            {
                label: 'Nuovi',
                actCount: actNuovi,
                actPercent: actTotal > 0 ? actPercentNuovi : null,
                targetCount: targetNuoviProportional,
                targetPercent: targetTotal > 0 ? targetPercentNuovi : null,
                aggiungere: aggiungereNuovi,
            },
            {
                label: 'DB',
                actCount: actDb,
                actPercent: actTotal > 0 ? actPercentDb : null,
                targetCount: targetDbProportional,
                targetPercent: targetTotal > 0 ? targetPercentDb : null,
                aggiungere: aggiungereDb,
            },
            {
                label: 'Totale',
                actCount: actTotal,
                actPercent: null,
                targetCount: targetTotal,
                targetPercent: null,
                aggiungere: null, // intentionally empty (as per screenshot)
            },
        ];

        const actDailyAvg = elapsed > 0 ? Math.round(actTotal / elapsed) : 0;
        const targetDailyAvg = elapsed > 0 ? Math.round(targetTotal / elapsed) : 0;

        return {
            success: true,
            yearMonth: ym,
            isConfigured: !!cfg,
            config: cfg ? {
                targetNuovi: cfg.targetNuovi,
                targetDatabase: cfg.targetDatabase,
                // workingDays risolto (0 = auto → countWorkingDaysInMonth), mai 0 grezzo verso il client.
                workingDays,
                workingDaysIsAuto: cfg.workingDays === 0,
                baselineNuovi: cfg.baselineNuovi,
                baselineDatabase: cfg.baselineDatabase,
                baselineSetAt: cfg.baselineSetAt ? cfg.baselineSetAt.toISOString() : null,
            } : null,
            workingDaysElapsed: elapsed,
            rows,
            totals: {
                actCount: actTotal,
                actDailyAvg,
                targetCount: targetTotal,
                targetDailyAvg,
            },
        };
    } catch (error: any) {
        console.error('Errore getLeadOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

/**
 * Upsert the monthly lead target config. Admin-only.
 * On each save, baselineSetAt is updated to NOW so future CRM lead uploads
 * are summed on top of the freshly-entered baseline.
 */
export async function setLeadMonthlyTarget(input: {
    yearMonth: string;
    targetNuovi: number;
    targetDatabase: number;
    workingDays: number;
    baselineNuovi: number;
    baselineDatabase: number;
}) {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireAdmin();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };
        assertSingleCompany(ctx); // scrittura: bloccata in modalità "Tutte le aziende"

        // workingDays: 0 = automatico (calcolo Rome-aware), > 0 = override manuale. Solo i negativi sono invalidi.
        if (input.targetNuovi < 0 || input.targetDatabase < 0 || input.workingDays < 0) {
            return { success: false, error: 'Valori non validi' };
        }
        if (!/^\d{4}-\d{2}$/.test(input.yearMonth)) {
            return { success: false, error: 'yearMonth deve essere YYYY-MM' };
        }

        const [existing] = await db.select().from(monthlyLeadTargets)
            .where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.yearMonth, input.yearMonth),
            ));

        const now = new Date();

        if (existing) {
            await db.update(monthlyLeadTargets).set({
                targetNuovi: input.targetNuovi,
                targetDatabase: input.targetDatabase,
                workingDays: input.workingDays,
                baselineNuovi: input.baselineNuovi,
                baselineDatabase: input.baselineDatabase,
                baselineSetAt: now,
                updatedAt: now,
            }).where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.id, existing.id),
            ));
        } else {
            await db.insert(monthlyLeadTargets).values({
                id: crypto.randomUUID(),
                companyId: ctx.companyId,
                yearMonth: input.yearMonth,
                targetNuovi: input.targetNuovi,
                targetDatabase: input.targetDatabase,
                workingDays: input.workingDays,
                baselineNuovi: input.baselineNuovi,
                baselineDatabase: input.baselineDatabase,
                baselineSetAt: now,
                createdAt: now,
                updatedAt: now,
            });
        }

        return { success: true };
    } catch (error: any) {
        console.error('Errore setLeadMonthlyTarget:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

/**
 * Upsert ONLY the monthly metric targets (Fissati/Conf/Pres/Close/Fatturato)
 * + fatturatoExtraEur override. Does not touch lead targets or baselines.
 */
export async function setMonthlyMetricTargets(input: {
    yearMonth: string;
    targetAppMonthly: number;
    targetConfMonthly: number;
    targetPresMonthly: number;
    targetCloseMonthly: number;
    targetFatturatoMonthly: number;
    fatturatoExtraEur: number;
    targetAppPct: number;
    targetConfPct: number;
    targetPresPct: number;
    targetClosePct: number;
}) {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireAdmin();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };
        assertSingleCompany(ctx); // scrittura: bloccata in modalità "Tutte le aziende"

        if (!/^\d{4}-\d{2}$/.test(input.yearMonth)) {
            return { success: false, error: 'yearMonth deve essere YYYY-MM' };
        }
        if ([input.targetAppMonthly, input.targetConfMonthly, input.targetPresMonthly,
             input.targetCloseMonthly, input.targetFatturatoMonthly].some(v => v < 0)) {
            return { success: false, error: 'I target non possono essere negativi' };
        }
        if ([input.targetAppPct, input.targetConfPct, input.targetPresPct, input.targetClosePct]
            .some(v => v < 0 || v > 100)) {
            return { success: false, error: 'Le percentuali devono essere tra 0 e 100' };
        }

        const [existing] = await db.select().from(monthlyLeadTargets)
            .where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.yearMonth, input.yearMonth),
            ));

        const now = new Date();

        if (existing) {
            await db.update(monthlyLeadTargets).set({
                targetAppMonthly: input.targetAppMonthly,
                targetConfMonthly: input.targetConfMonthly,
                targetPresMonthly: input.targetPresMonthly,
                targetCloseMonthly: input.targetCloseMonthly,
                targetFatturatoMonthly: input.targetFatturatoMonthly,
                fatturatoExtraEur: input.fatturatoExtraEur,
                targetAppPct: input.targetAppPct,
                targetConfPct: input.targetConfPct,
                targetPresPct: input.targetPresPct,
                targetClosePct: input.targetClosePct,
                updatedAt: now,
            }).where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.id, existing.id),
            ));
        } else {
            // No lead-target row yet → create a stub with zero lead targets.
            await db.insert(monthlyLeadTargets).values({
                id: crypto.randomUUID(),
                companyId: ctx.companyId,
                yearMonth: input.yearMonth,
                targetNuovi: 0,
                targetDatabase: 0,
                workingDays: 22,
                baselineNuovi: 0,
                baselineDatabase: 0,
                targetAppMonthly: input.targetAppMonthly,
                targetConfMonthly: input.targetConfMonthly,
                targetPresMonthly: input.targetPresMonthly,
                targetCloseMonthly: input.targetCloseMonthly,
                targetFatturatoMonthly: input.targetFatturatoMonthly,
                fatturatoExtraEur: input.fatturatoExtraEur,
                targetAppPct: input.targetAppPct,
                targetConfPct: input.targetConfPct,
                targetPresPct: input.targetPresPct,
                targetClosePct: input.targetClosePct,
                createdAt: now,
                updatedAt: now,
            });
        }

        return { success: true };
    } catch (error: any) {
        console.error('Errore setMonthlyMetricTargets:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

/** Utility: suggest working days for a given month (for the modal prefill). */
export async function getSuggestedWorkingDays(yearMonth: string): Promise<number> {
    try {
        const { year, month } = parseYearMonth(yearMonth);
        return countWorkingDaysInMonth(year, month);
    } catch {
        return 22;
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Metrics Overview ("Numeri mensili") — roll-up of APP/Conf/Pres/Close + revenue
// ─────────────────────────────────────────────────────────────────────────

export type MetricsOverviewRow = {
    label: string;
    actCount: number;
    actPct: number | null;
    targetPrevCount: number;
    targetPrevPct: number | null;
    targetPerDay: number;
    today: number;
    isCurrency?: boolean;
    /**
     * Solo sulla riga "Trattative presenziati": quante delle presenze contate
     * NON sono passate dalle Conferme (`confirmationsOutcome` diverso da
     * 'confermato': chiamate subito del lancio senza appuntamento, chiusure da
     * riconciliazione, ...). Restano nel totale della riga, ma la % sulle
     * conferme si calcola senza (PO 29/10/2026, stessa regola di Performance
     * GDO e bonus): altrimenti il rapporto presenze/confermati sale oltre il vero.
     */
    presenzeFuoriConferme?: number;
};

export type MetricsOverviewResult =
    | {
          success: true;
          yearMonth: string;
          workingDays: number;
          workingDaysElapsed: number;
          isConfigured: boolean;
          config: {
              targetAppMonthly: number;
              targetConfMonthly: number;
              targetPresMonthly: number;
              targetCloseMonthly: number;
              targetFatturatoMonthly: number;
              fatturatoExtraEur: number;
              targetAppPct: number;
              targetConfPct: number;
              targetPresPct: number;
              targetClosePct: number;
          } | null;
          rows: MetricsOverviewRow[];
          trattativeSuLeadPct: number | null;
          aovEur: number | null;
      }
    | { success: false; error: string };

/** Start/end of "today" in Europe/Rome as UTC-aligned Dates. */
function todayBoundsRome(): { start: Date; end: Date } {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date()).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {} as Record<string, string>);
    const y = parseInt(parts.year, 10);
    const m = parseInt(parts.month, 10);
    const d = parseInt(parts.day, 10);
    // Rome is UTC+1 or UTC+2. We bracket generously to avoid DST issues.
    const offsetParts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Europe/Rome', timeZoneName: 'longOffset'
    }).formatToParts(new Date());
    const offsetLabel = offsetParts.find(p => p.type === 'timeZoneName')?.value || 'GMT+01:00';
    const offset = offsetLabel.replace('GMT', '') || '+01:00';
    const pad = (n: number) => String(n).padStart(2, '0');
    const start = new Date(`${y}-${pad(m)}-${pad(d)}T00:00:00${offset}`);
    const end = new Date(`${y}-${pad(m)}-${pad(d)}T23:59:59.999${offset}`);
    return { start, end };
}

export async function getMetricsOverview(yearMonth?: string): Promise<MetricsOverviewResult> {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireSalesOverviewRead();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };

        const ym = yearMonth || currentYearMonthRome();
        if (ctx.isAllCompanies) {
            const parts = await Promise.all(
                ctx.allowedCompanies.map((c) => metricsOverviewForCompany(singleCompanyCtx(ctx, c), ym)),
            );
            // Lead aggregato (già sommato) come denominatore per le % "su lead".
            const aggLead = await getLeadOverview(ym);
            const actLead = aggLead.success ? aggLead.totals.actCount : 0;
            return mergeMetricsOverviews(parts, ym, actLead);
        }
        return await metricsOverviewForCompany(ctx, ym);
    } catch (error: any) {
        console.error('Errore getMetricsOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

async function metricsOverviewForCompany(ctx: TenantContext, ym: string): Promise<MetricsOverviewResult> {
    try {
        // 1) Re-use funnel overview to get APP/Conf/Trat/Close totals (per stage).
        //    Su mesi passati non persistere lo stato allarme (read-only).
        const persistAlerts = ym === currentYearMonthRome();
        const funnelOverview = await funnelOverviewForCompany(ctx, ym, persistAlerts);
        if (!funnelOverview.success) {
            return { success: false, error: funnelOverview.error };
        }
        const { totals } = funnelOverview;

        // Il totale lead per la % ACT deve essere quello mostrato nella tabella
        // "Caricamento Lead" sopra (baseline + lead caricati nel mese), non il
        // conteggio funnel — così le due tabelle restano coerenti.
        const leadOverview = await leadOverviewForCompany(ctx, ym);
        const actLeadFromOverview = leadOverview.success ? leadOverview.totals.actCount : 0;

        // 2) Fetch target config
        const [cfg] = await db.select().from(monthlyLeadTargets)
            .where(and(
                eq(monthlyLeadTargets.companyId, ctx.companyId),
                eq(monthlyLeadTargets.yearMonth, ym),
            ));

        const isConfigured = !!cfg;

        // 3) Working days
        const { year, month } = parseYearMonth(ym);
        const workingDays = cfg?.workingDays || countWorkingDaysInMonth(year, month);
        const elapsed = countWorkingDaysElapsed(year, month, new Date());

        // 4) TODAY counts — live from leads table, Europe/Rome midnight bounds
        const { start: todayStart, end: todayEnd } = todayBoundsRome();

        // TODAY counts (semantica: "cosa stiamo facendo oggi"):
        //  - APP: appointmentCreatedAt = oggi (fissaggi GDO eseguiti oggi per giorni futuri)
        //  - Conferme: appointmentDate = oggi AND confirmationsOutcome = 'confermato'
        //    (gli appuntamenti che il team Conferme deve sciogliere oggi)
        //  - Presenziati: presentedAt = oggi (latch al giorno dell'appuntamento —
        //    PO 2026-07-17: la presenza non sparisce né migra con esiti successivi)
        //  - Close/Valore: salespersonOutcomeAt = oggi (la chiusura è stata fatta
        //    oggi, indipendentemente da quando era l'appuntamento — il venditore
        //    può chiudere oggi un deal il cui meeting era ieri).
        const [appToday, confToday, presToday, closeToday, valoreTodayRows] = await Promise.all([
            db.select({ c: sql<number>`count(*)::int` }).from(leads).where(and(
                eq(leads.companyId, ctx.companyId),
                leadVero(),
                gte(leads.appointmentCreatedAt, todayStart),
                lt(leads.appointmentCreatedAt, todayEnd),
            )),
            db.select({ c: sql<number>`count(*)::int` }).from(leads).where(and(
                eq(leads.companyId, ctx.companyId),
                leadVero(),
                gte(leads.appointmentDate, todayStart),
                lt(leads.appointmentDate, todayEnd),
                eq(leads.confirmationsOutcome, 'confermato'),
            )),
            db.select({ c: sql<number>`count(*)::int` }).from(leads).where(and(
                eq(leads.companyId, ctx.companyId),
                leadVero(),
                gte(leads.presentedAt, todayStart),
                lt(leads.presentedAt, todayEnd),
            )),
            db.select({ c: sql<number>`count(*)::int` }).from(leads).where(and(
                eq(leads.companyId, ctx.companyId),
                leadVero(),
                gte(leads.salespersonOutcomeAt, todayStart),
                lt(leads.salespersonOutcomeAt, todayEnd),
                eq(leads.salespersonOutcome, 'Chiuso'),
                nonUpsellSql(), // upsell (migr. 0064): euro sì (riga sotto), chiusura no
            )),
            db.select({
                s: sql<number>`COALESCE(SUM(${leads.closeAmountEur}), 0)::real`,
            }).from(leads).where(and(
                eq(leads.companyId, ctx.companyId),
                leadVero(),
                gte(leads.salespersonOutcomeAt, todayStart),
                lt(leads.salespersonOutcomeAt, todayEnd),
                eq(leads.salespersonOutcome, 'Chiuso'),
            )),
        ]);

        const todayApp = appToday[0]?.c || 0;
        const todayConf = confToday[0]?.c || 0;
        const todayPres = presToday[0]?.c || 0;
        const todayClose = closeToday[0]?.c || 0;
        const todayValore = Number(valoreTodayRows[0]?.s || 0);

        // 5) ACT — from funnel overview totals + revenue from live CRM.
        //    actLead = totale della tabella "Caricamento Lead" (baseline + live),
        //    NON totals.leadCount del funnel — così la % ACT Fissati matcha
        //    esattamente il numero che il manager vede nella tabella sopra.
        const actLead = actLeadFromOverview;
        // Funnel table totals + extra offsets (for when the Excel "Numeri Mensili"
        // totals don't match the per-funnel delta sums)
        const actApp = totals.appCount + (cfg?.appExtra || 0);
        const actConf = totals.confermeCount + (cfg?.confermeExtra || 0);
        const actPres = totals.trattativeCount + (cfg?.trattativeExtra || 0);
        // Presenze del mese che non vengono da un appuntamento confermato.
        // Stessi filtri di getCrmFunnelCounts (azienda, lead veri, funnel non
        // TEST/vuoto, mese UTC su presentedAt): sono un sottoinsieme esatto di
        // `totals.trattativeCount`.
        const [fuoriRow] = await db.select({ c: sql<number>`count(*)::int` }).from(leads).where(and(
            eq(leads.companyId, ctx.companyId),
            leadVero(),
            sql`UPPER(COALESCE(${leads.funnel}, '')) NOT IN ('TEST', '')`,
            gte(leads.presentedAt, new Date(Date.UTC(year, month - 1, 1))),
            lt(leads.presentedAt, new Date(Date.UTC(year, month, 1))),
            sql`${leads.confirmationsOutcome} IS DISTINCT FROM 'confermato'`,
        ));
        const presenzeFuoriConferme = Number(fuoriRow?.c ?? 0);
        const actPresConfermate = Math.max(0, actPres - presenzeFuoriConferme);
        const actClose = totals.closeCount + (cfg?.closeExtra || 0);

        // Fatturato ACT = somma closeAmountEur dei lead chiusi nel mese.
        // Campo data canonico = salespersonOutcomeAt (allineato a getMarketingStats
        // del Sales Manager e a getVenditoriKpi). Prima usavamo COALESCE su 3 campi
        // → divergeva dal Sales Manager / KPI Venditori per gli stessi mesi.
        const [valoreMeseRow] = await db.select({
            s: sql<number>`COALESCE(SUM(${leads.closeAmountEur}), 0)::real`,
        }).from(leads).where(and(
            eq(leads.companyId, ctx.companyId),
            leadVero(),
            gte(leads.salespersonOutcomeAt, new Date(Date.UTC(year, month - 1, 1))),
            lt(leads.salespersonOutcomeAt, new Date(Date.UTC(year, month, 1))),
            eq(leads.salespersonOutcome, 'Chiuso'),
        ));
        const actValore = Number(valoreMeseRow?.s || 0) + (cfg?.fatturatoExtraEur || 0);

        // 6) Target monthly values (from config). Target proportional = monthly / workingDays * elapsed.
        const targetAppMonthly = cfg?.targetAppMonthly || 0;
        const targetConfMonthly = cfg?.targetConfMonthly || 0;
        const targetPresMonthly = cfg?.targetPresMonthly || 0;
        const targetCloseMonthly = cfg?.targetCloseMonthly || 0;
        const targetFatturatoMonthly = cfg?.targetFatturatoMonthly || 0;

        const dayFactor = workingDays > 0 ? elapsed / workingDays : 0;

        const targetPrevApp = targetAppMonthly * dayFactor;
        const targetPrevConf = targetConfMonthly * dayFactor;
        const targetPrevPres = targetPresMonthly * dayFactor;
        const targetPrevClose = targetCloseMonthly * dayFactor;
        const targetPrevFatturato = targetFatturatoMonthly * dayFactor;

        const targetPerDayApp = workingDays > 0 ? targetAppMonthly / workingDays : 0;
        const targetPerDayConf = workingDays > 0 ? targetConfMonthly / workingDays : 0;
        const targetPerDayPres = workingDays > 0 ? targetPresMonthly / workingDays : 0;
        const targetPerDayClose = workingDays > 0 ? targetCloseMonthly / workingDays : 0;
        const targetPerDayFatturato = workingDays > 0 ? targetFatturatoMonthly / workingDays : 0;

        // Percentages (funnel cascade) — both for ACT and TARGET
        function safeDiv(n: number, d: number): number | null {
            return d > 0 ? (n / d) * 100 : null;
        }

        // Target percentages a cascata (fallback se non c'è valore manuale).
        const targetLeadMonthly = cfg ? cfg.targetNuovi + cfg.targetDatabase : 0;
        // Se il manager imposta una % manuale (> 0) la usiamo, altrimenti fallback
        // alla % a cascata calcolata dai target assoluti.
        const pickPct = (manual: number, cascadeN: number, cascadeD: number): number | null =>
            manual > 0 ? manual : safeDiv(cascadeN, cascadeD);

        const targetAppPct = cfg?.targetAppPct || 0;
        const targetConfPct = cfg?.targetConfPct || 0;
        const targetPresPct = cfg?.targetPresPct || 0;
        const targetClosePct = cfg?.targetClosePct || 0;

        const rows: MetricsOverviewRow[] = [
            {
                label: 'Appuntamenti fissati',
                actCount: actApp,
                actPct: safeDiv(actApp, actLead),
                targetPrevCount: Math.round(targetPrevApp),
                targetPrevPct: pickPct(targetAppPct, targetAppMonthly, targetLeadMonthly),
                targetPerDay: targetPerDayApp,
                today: todayApp,
            },
            {
                label: 'Appuntamenti Confermati',
                actCount: actConf,
                actPct: safeDiv(actConf, actApp),
                targetPrevCount: Math.round(targetPrevConf),
                targetPrevPct: pickPct(targetConfPct, targetConfMonthly, targetAppMonthly),
                targetPerDay: targetPerDayConf,
                today: todayConf,
            },
            {
                label: 'Trattative presenziati',
                actCount: actPres,
                // % sulle conferme: solo le presenze passate dalle Conferme.
                actPct: safeDiv(actPresConfermate, actConf),
                targetPrevCount: Math.round(targetPrevPres),
                targetPrevPct: pickPct(targetPresPct, targetPresMonthly, targetConfMonthly),
                targetPerDay: targetPerDayPres,
                today: todayPres,
                presenzeFuoriConferme,
            },
            {
                label: 'Closed',
                actCount: actClose,
                actPct: safeDiv(actClose, actPres),
                targetPrevCount: Math.round(targetPrevClose),
                targetPrevPct: pickPct(targetClosePct, targetCloseMonthly, targetPresMonthly),
                targetPerDay: targetPerDayClose,
                today: todayClose,
            },
            {
                label: 'Valore Contratti firmati',
                actCount: actValore,
                actPct: null,
                targetPrevCount: Math.round(targetPrevFatturato),
                targetPrevPct: null,
                targetPerDay: targetPerDayFatturato,
                today: todayValore,
                isCurrency: true,
            },
        ];

        const trattativeSuLeadPct = safeDiv(actPres, actLead);
        const aovEur = actClose > 0 ? actValore / actClose : null;

        return {
            success: true,
            yearMonth: ym,
            workingDays,
            workingDaysElapsed: elapsed,
            isConfigured,
            config: cfg ? {
                targetAppMonthly,
                targetConfMonthly,
                targetPresMonthly,
                targetCloseMonthly,
                targetFatturatoMonthly,
                fatturatoExtraEur: cfg.fatturatoExtraEur || 0,
                targetAppPct,
                targetConfPct,
                targetPresPct,
                targetClosePct,
            } : null,
            rows,
            trattativeSuLeadPct,
            aovEur,
        };
    } catch (error: any) {
        console.error('Errore getMetricsOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Funnel Overview table — per-funnel APP/CONFERME/TRATTATIVE/CLOSE + ROAS
// ─────────────────────────────────────────────────────────────────────────

export type FunnelStato = 'OK' | 'PRE_RISK' | 'ALLERT';

/**
 * Split per origine del lead (spec 2026-08-28). Le due popolazioni hanno rese
 * strutturalmente diverse e la loro media non è interpretabile:
 *  - NUOVI    → `leads.launchBucket IS NULL` (evergreen, arrivano live da AC)
 *               PIÙ il bucket del LANCIO IN CORSO (`LANCIO_BUCKET`, oggi
 *               `LANCIO_WEBDEV_2026`) — decisione PO 2026-09-19: sono persone
 *               fresche arrivate dalle ads e iscritte alla lista del webinar,
 *               non un database rilavorato, e hanno un bucket solo perché il
 *               lancio ha un suo pool. Vedi `originOf()`.
 *  - DATABASE → `leads.launchBucket` in uno dei bucket `launchPools.kind =
 *               'DATABASE_MONTH'` (pool di contatti vecchi ricaricati da AC).
 *               L'elenco è letto dal DB, così i pool mensili futuri entrano da soli.
 *  - ALTRO    → gli altri bucket (lanci PASSATI: BLACK_SUMMER, WEBINAR,
 *               LANCIO DATA ANALYST, ...). Restano nei TOTALI di riga ma sono
 *               FUORI da entrambi gli split. Questi NON si spostano: la
 *               decisione del 19/09/2026 riguarda solo il lancio corrente.
 *
 * ATTENZIONE — questi contatori sono 100% CRM live: i delta manuali degli admin
 * (`monthlyFunnelBaselines.appDelta/...`) e il `leadCount` assoluto di baseline
 * si applicano SOLO al totale di riga e NON sono ripartiti qui (non esiste una
 * ripartizione affidabile di un numero inserito a mano). Di conseguenza
 * `nuovi + database + altro` può non fare il totale della riga: è voluto.
 */
export type FunnelSplitCounts = {
    /** Lead CRM del mese per questa origine (denominatore delle % qui sotto). */
    leadCount: number;
    appCount: number;
    appPct: number | null;
    confermeCount: number;
    confermePct: number | null;
    trattativeCount: number;
    trattativePct: number | null;
    closeCount: number;
    closePct: number | null;
    fatturatoEur: number;
};

export type FunnelOverviewRow = {
    funnelName: string;
    leadCount: number;
    appCount: number;
    appPct: number | null;
    confermeCount: number;
    confermePct: number | null;
    trattativeCount: number;
    trattativePct: number | null;
    closeCount: number;
    closePct: number | null;
    fatturatoEur: number;
    spesaEur: number;
    roas: number | null;
    dataPrimoSottoSoglia: string | null;
    statoSegnalazione: FunnelStato;
    /** Lead nuovi: nessun bucket, più il bucket del lancio in corso. Vedi FunnelSplitCounts. */
    nuovi: FunnelSplitCounts;
    /** Solo lead dei pool DATABASE_MONTH. Vedi FunnelSplitCounts. */
    database: FunnelSplitCounts;
    /** Lead di lanci PASSATI: nel totale, fuori dai due split. */
    altroLeadCount: number;
    /**
     * "Di cui" autofissati dal venditore (pipeline autonoma, sentinella
     * `confirmationsOutcome = 'autofissato'`). NON è una terza origine come
     * nuovi/db: quelle dicono da dove viene il lead, questa dice chi ha
     * fissato l'appuntamento. Un autofissato conta sia nella sua origine sia
     * qui — somma parallela, mai un dirottamento dei totali di riga.
     * `conferme` resta sempre 0 per costruzione (stageHits la calcola su
     * `confermato`, che un autofissato non ha mai): non mostrarla in UI.
     */
    self: StageCounts;
};

export type FunnelOverviewResult =
    | {
          success: true;
          yearMonth: string;
          rows: FunnelOverviewRow[];
          totals: {
              leadCount: number;
              appCount: number;
              confermeCount: number;
              trattativeCount: number;
              closeCount: number;
              fatturatoEur: number;
              spesaEur: number;
              roas: number | null;
              nuovi: FunnelSplitCounts;
              database: FunnelSplitCounts;
              altroLeadCount: number;
              /** Somma di riga del "di cui" autofissati. Vedi FunnelOverviewRow.self. */
              self: StageCounts;
          };
      }
    | { success: false; error: string };

/** Contatori di stage grezzi (senza percentuali) per una popolazione di lead. */
type StageCounts = { app: number; conferme: number; trattative: number; close: number; fatturato: number };

/**
 * Totale di funnel + gli stessi contatori divisi per origine del lead, più il
 * "di cui" autofissati (`self`). `self` NON e' una terza origine come
 * nuovi/db: quelle dicono da dove viene il lead, questa dice chi ha fissato.
 * Un autofissato conta sia nella sua origine sia qui, e per questo si somma a
 * parte e non dentro lo split.
 */
type CrmCounts = StageCounts & { nuovi: StageCounts; db: StageCounts; self: StageCounts };

/** Origine del lead, derivata da `launchBucket` + registro `launchPools`. */
type LeadOrigin = 'nuovi' | 'db' | 'altro';

function emptyStage(): StageCounts {
    return { app: 0, conferme: 0, trattative: 0, close: 0, fatturato: 0 };
}

function emptyCrmCounts(): CrmCounts {
    return { ...emptyStage(), nuovi: emptyStage(), db: emptyStage(), self: emptyStage() };
}

/**
 * Bucket dei pool "Database mensile" (`launchPools.kind = 'DATABASE_MONTH'`).
 * Letti dal DB e non hardcodati: un pool nuovo caricato da /import entra nello
 * split senza toccare il codice.
 */
async function getDatabaseBuckets(companyId: string): Promise<Set<string>> {
    const rows = await db.select({ bucket: launchPools.bucket })
        .from(launchPools)
        .where(and(
            eq(launchPools.companyId, companyId),
            eq(launchPools.kind, 'DATABASE_MONTH'),
        ));
    return new Set(rows.map((r) => r.bucket));
}

function originOf(launchBucket: string | null | undefined, dbBuckets: Set<string>): LeadOrigin {
    if (!launchBucket) return 'nuovi';
    // Il LANCIO IN CORSO conta come lead NUOVO (decisione PO 2026-09-19).
    // I suoi lead sono persone fresche arrivate dalle ads e iscritte alla lista
    // del webinar: è esattamente ciò che significa "lead nuovo" in questa
    // tabella. Hanno un `launchBucket` solo perché il lancio ha un suo pool,
    // non perché siano un database rilavorato.
    // ATTENZIONE: vale SOLO per il bucket del lancio corrente. I lanci passati
    // (BLACK_SUMMER, WEBINAR, LANCIO DATA ANALYST…) restano in 'altro' come
    // dichiarato sopra — non spostarli. Il controllo sta prima di `dbBuckets`
    // di proposito: se un domani qualcuno registrasse per sbaglio il bucket del
    // lancio fra i pool Database, resterebbe comunque un lead nuovo.
    if (launchBucket === LANCIO_BUCKET) return 'nuovi';
    return dbBuckets.has(launchBucket) ? 'db' : 'altro';
}

/**
 * Count CRM events per funnel for the given month.
 * Ogni metrica è attribuita al mese in cui è avvenuta l'azione corrispondente,
 * NON al mese di creazione del lead. Stesso pattern di marketingActions
 * (post-f8992e1): pesca i lead con OR su tutte le date evento, poi conta in
 * ogni bucket solo se la data evento corrispondente cade nel mese.
 */
async function getCrmFunnelCounts(
    yearMonth: string,
    companyId: string,
    dbBuckets: Set<string> = new Set(),
): Promise<Map<string, CrmCounts>> {
    const { year, month } = parseYearMonth(yearMonth);
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month, 1));

    const rows = await db.select().from(leads).where(and(
        eq(leads.companyId, companyId),
        // Lead di prova (migr. 0050): fuori da ogni stadio del funnel.
        leadVero(),
        sql`UPPER(COALESCE(${leads.funnel}, '')) NOT IN ('TEST', '')`,
        or(
            and(gte(leads.appointmentCreatedAt, monthStart), lt(leads.appointmentCreatedAt, monthEnd)),
            and(gte(leads.appointmentDate, monthStart), lt(leads.appointmentDate, monthEnd)),
            and(gte(leads.confirmationsTimestamp, monthStart), lt(leads.confirmationsTimestamp, monthEnd)),
            and(gte(leads.salespersonOutcomeAt, monthStart), lt(leads.salespersonOutcomeAt, monthEnd)),
            // Le trattative si contano sul latch `presentedAt`: senza questo ramo
            // una presenza del mese il cui ultimo esito cade in un mese diverso
            // (follow-up successivo) non verrebbe nemmeno pescata.
            and(gte(leads.presentedAt, monthStart), lt(leads.presentedAt, monthEnd)),
        ),
    ));

    const map = new Map<string, CrmCounts>();
    for (const l of rows) {
        // I 3NR hanno la riga «DATABASE APP PASSATO» (titolare 03/12/2026).
        const funnel = funnelStatistico(l.funnel, l.launchBucket);
        if (!funnel || funnel === 'TEST') continue;
        let bucket = map.get(funnel);
        if (!bucket) {
            bucket = emptyCrmCounts();
            map.set(funnel, bucket);
        }

        // Ogni incremento va sul totale di funnel E, in parallelo, sullo split
        // per origine (nuovi / database). I lanci passati ('altro') restano solo
        // nel totale: nessuna delle due colonne split li conta.
        const origin = originOf(l.launchBucket, dbBuckets);
        const split: StageCounts | null = origin === 'altro' ? null : bucket[origin];

        // Il di-cui autofissati: stessa regola di conteggio del totale, applicata
        // ai soli lead con la sentinella. `conferme` non si incrementa mai perché
        // stageHits lo calcola su 'confermato', che un autofissato non ha: la
        // colonna resta vuota per costruzione, ed è la decisione del PO.
        const self: StageCounts | null = isSelfBooked(l.confirmationsOutcome) ? bucket.self : null;

        // Attribuzione al mese: regola unica condivisa con Marketing Analytics
        // (src/lib/kpi/funnelStages.ts). Le trattative girano sul latch
        // `presentedAt`, non su `salespersonOutcomeAt`: quest'ultimo si sposta a
        // ogni follow-up e faceva migrare la stessa presenza di mese in mese.
        const hits = stageHits(l, monthStart, monthEnd);
        if (hits.app) {
            bucket.app++;
            if (split) split.app++;
            if (self) self.app++;
        }
        if (hits.conferme) {
            bucket.conferme++;
            if (split) split.conferme++;
            if (self) self.conferme++;
        }
        if (hits.trattative) {
            bucket.trattative++;
            if (split) split.trattative++;
            if (self) self.trattative++;
        }
        // Upsell (migr. 0064): `fatturato` è valorizzato anche per l'upsell,
        // `close` no: gli euro entrano, la chiusura non si conta.
        if (hits.close) {
            bucket.close++;
            if (split) split.close++;
            if (self) self.close++;
        }
        if (hits.fatturato) {
            bucket.fatturato += hits.fatturato;
            if (split) split.fatturato += hits.fatturato;
            if (self) self.fatturato += hits.fatturato;
        }
    }
    return map;
}

type LeadSplit = { nuovi: number; db: number; altro: number };

/**
 * Denominatori dello split: quanti lead di ciascuna origine sono entrati nel
 * mese, per funnel.
 *
 * Perché non si riusa il `leadCount` della riga: quello è il valore ASSOLUTO
 * inserito a mano dall'admin (baseline Excel) + i lead creati dopo il salvataggio,
 * e un numero digitato a mano non è ripartibile per origine. Qui si conta il CRM
 * live con la stessa regola di attribuzione al mese usata da `getLeadOverview`:
 *  - data = COALESCE(assignedAt, createdAt) (migr. 0027: i lead dei pool contano
 *    dal mese di assegnazione, non da quello di caricamento);
 *  - i lead di un pool non ancora assegnati sono magazzino e non contano.
 */
async function getLeadSplitByFunnel(
    yearMonth: string,
    companyId: string,
    dbBuckets: Set<string>,
): Promise<Map<string, LeadSplit>> {
    const { year, month } = parseYearMonth(yearMonth);
    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month, 1));

    const rows = await db
        .select({
            funnel: sql<string>`UPPER(COALESCE(${leads.funnel}, ''))`,
            bucket: leads.launchBucket,
            c: sql<number>`count(*)::int`,
        })
        .from(leads)
        .where(and(
            eq(leads.companyId, companyId),
            sql`UPPER(COALESCE(${leads.funnel}, '')) NOT IN ('TEST', '')`,
            sql`COALESCE(${leads.assignedAt}, ${leads.createdAt}) >= ${monthStart}`,
            sql`COALESCE(${leads.assignedAt}, ${leads.createdAt}) < ${monthEnd}`,
            fuoriDalMagazzinoSql(),
            // Stessa regola della riga Totale (leadOverviewForCompany): gli
            // scarti mai chiamati di un'infornata anomala non sono lead
            // acquisiti. Senza, le colonne split della stessa tabella
            // sommavano 6.895 lead più del Totale, e non quadravano.
            contaNeiKpiSql(),
        ))
        .groupBy(sql`UPPER(COALESCE(${leads.funnel}, ''))`, leads.launchBucket);

    const map = new Map<string, LeadSplit>();
    for (const r of rows) {
        const funnel = funnelStatistico(r.funnel, r.bucket);
        if (!funnel || funnel === 'TEST') continue;
        let acc = map.get(funnel);
        if (!acc) {
            acc = { nuovi: 0, db: 0, altro: 0 };
            map.set(funnel, acc);
        }
        acc[originOf(r.bucket, dbBuckets)] += Number(r.c ?? 0);
    }
    return map;
}

function emptySplitCounts(): FunnelSplitCounts {
    return {
        leadCount: 0,
        appCount: 0,
        appPct: null,
        confermeCount: 0,
        confermePct: null,
        trattativeCount: 0,
        trattativePct: null,
        closeCount: 0,
        closePct: null,
        fatturatoEur: 0,
    };
}

/** Compone le percentuali di uno split sul suo denominatore di origine. */
function buildSplitCounts(leadCount: number, s: StageCounts): FunnelSplitCounts {
    return {
        leadCount,
        appCount: s.app,
        appPct: pct(s.app, leadCount),
        confermeCount: s.conferme,
        confermePct: pct(s.conferme, leadCount),
        trattativeCount: s.trattative,
        trattativePct: pct(s.trattative, leadCount),
        closeCount: s.close,
        closePct: pct(s.close, leadCount),
        fatturatoEur: s.fatturato,
    };
}

/**
 * Apply the PRE_RISK / ALLERT state machine based on current close percentage
 * vs. 1% threshold (strictly). Side-effect: writes the updated state back to
 * the DB when it transitions. Returns the resolved state.
 */
async function resolveAlertState(
    row: typeof monthlyFunnelBaselines.$inferSelect,
    closeCount: number,
    companyId: string,
): Promise<{ dataPrimoSottoSoglia: Date | null; statoSegnalazione: FunnelStato }> {
    const now = new Date();
    // Close% denominator = leadCount (the absolute "fixed" value per Bruno)
    const closePct = row.leadCount > 0 ? (closeCount / row.leadCount) * 100 : null;

    // If leadCount is 0 → no basis for percentage → OK + null date
    if (closePct === null) {
        if (row.dataPrimoSottoSoglia || row.statoSegnalazione !== 'OK') {
            await db.update(monthlyFunnelBaselines).set({
                dataPrimoSottoSoglia: null,
                statoSegnalazione: 'OK',
                updatedAt: now,
            }).where(and(
                eq(monthlyFunnelBaselines.companyId, companyId),
                eq(monthlyFunnelBaselines.id, row.id),
            ));
        }
        return { dataPrimoSottoSoglia: null, statoSegnalazione: 'OK' };
    }

    // Above 1% (strictly) → OK + reset
    if (closePct > 1) {
        if (row.dataPrimoSottoSoglia || row.statoSegnalazione !== 'OK') {
            await db.update(monthlyFunnelBaselines).set({
                dataPrimoSottoSoglia: null,
                statoSegnalazione: 'OK',
                updatedAt: now,
            }).where(and(
                eq(monthlyFunnelBaselines.companyId, companyId),
                eq(monthlyFunnelBaselines.id, row.id),
            ));
        }
        return { dataPrimoSottoSoglia: null, statoSegnalazione: 'OK' };
    }

    // Below or equal to 1% → trouble
    const storedDate = row.dataPrimoSottoSoglia;
    if (!storedDate) {
        // Just dropped below — record today as the reference
        const newState: FunnelStato = 'PRE_RISK';
        await db.update(monthlyFunnelBaselines).set({
            dataPrimoSottoSoglia: now,
            statoSegnalazione: newState,
            updatedAt: now,
        }).where(and(
            eq(monthlyFunnelBaselines.companyId, companyId),
            eq(monthlyFunnelBaselines.id, row.id),
        ));
        return { dataPrimoSottoSoglia: now, statoSegnalazione: newState };
    }

    // Already below — escalate to ALLERT after 7 full days
    const daysElapsed = (now.getTime() - new Date(storedDate).getTime()) / (1000 * 60 * 60 * 24);
    const newState: FunnelStato = daysElapsed > 7 ? 'ALLERT' : 'PRE_RISK';
    if (newState !== row.statoSegnalazione) {
        await db.update(monthlyFunnelBaselines).set({
            statoSegnalazione: newState,
            updatedAt: now,
        }).where(and(
            eq(monthlyFunnelBaselines.companyId, companyId),
            eq(monthlyFunnelBaselines.id, row.id),
        ));
    }
    return { dataPrimoSottoSoglia: storedDate, statoSegnalazione: newState };
}

function pct(num: number, den: number): number | null {
    return den > 0 ? (num / den) * 100 : null;
}

export async function getFunnelOverview(yearMonth?: string): Promise<FunnelOverviewResult> {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireSalesOverviewRead();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };

        const ym = yearMonth || currentYearMonthRome();
        const persistAlerts = ym === currentYearMonthRome();
        if (ctx.isAllCompanies) {
            const parts = await Promise.all(
                ctx.allowedCompanies.map((c) => funnelOverviewForCompany(singleCompanyCtx(ctx, c), ym, persistAlerts)),
            );
            return mergeFunnelOverviews(parts, ym);
        }
        return await funnelOverviewForCompany(ctx, ym, persistAlerts);
    } catch (error: any) {
        console.error('Errore getFunnelOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

async function funnelOverviewForCompany(ctx: TenantContext, ym: string, persistAlertState = true): Promise<FunnelOverviewResult> {
    try {
        // 1) Load baseline rows for the month
        const baselines = await db.select().from(monthlyFunnelBaselines)
            .where(and(
                eq(monthlyFunnelBaselines.companyId, ctx.companyId),
                eq(monthlyFunnelBaselines.yearMonth, ym),
            ));

        // 1b) Per ogni baseline con baselineSetAt valorizzato, conta quanti
        //     lead CRM sono stati CREATI dopo quel timestamp per quel funnel.
        //     Questo permette all'import automatico di sommare i nuovi lead
        //     al leadCount assoluto storico, senza doppi conteggi.
        const newLeadsByFunnel = new Map<string, number>();
        for (const b of baselines) {
            if (!b.baselineSetAt) continue;
            const [r] = await db.select({ c: sql<number>`count(*)::int` })
                .from(leads)
                .where(and(
                    eq(leads.companyId, ctx.companyId),
                    leadVero(),
                    // Stessa chiave di funnelStatistico: i 3NR non finiscono nella baseline
                    // DATABASE (hanno la loro riga, titolare 03/12/2026).
                    sql`(CASE WHEN lower(btrim(coalesce(${leads.funnel}, ''))) = 'database'
                        AND left(coalesce(${leads.launchBucket}, ''), ${PREFISSO_BUCKET_3NR.length}) = ${PREFISSO_BUCKET_3NR}::text
                        THEN ${FUNNEL_DATABASE_APP_PASSATO}::text
                        ELSE upper(btrim(coalesce(${leads.funnel}, ''))) END) = ${b.funnelName}`,
                    sql`${leads.createdAt} > ${b.baselineSetAt}`,
                ));
            newLeadsByFunnel.set(b.funnelName, Number(r?.c ?? 0));
        }

        // 2) Live CRM counts per funnel (uppercased, excluding TEST/empty).
        //    Counts ALL April leads. The baseline delta is purely external (Excel)
        //    and gets summed on top — no double-counting filter.
        //    `dbBuckets` alimenta lo split nuovi/database delle colonne dedicate:
        //    NON entra nei totali di riga, che restano identici a prima.
        const dbBuckets = await getDatabaseBuckets(ctx.companyId);
        const crmMap = await getCrmFunnelCounts(ym, ctx.companyId, dbBuckets);
        const leadSplitMap = await getLeadSplitByFunnel(ym, ctx.companyId, dbBuckets);

        // 3) Merge: include all baseline funnels, plus any CRM funnel that isn't in the baseline yet
        const allFunnels = new Set<string>();
        for (const b of baselines) allFunnels.add(b.funnelName);
        for (const f of crmMap.keys()) allFunnels.add(f);

        // NB: leadSplitMap NON contribuisce a `allFunnels`. Le colonne split sono
        // informative e non devono far comparire righe che prima non c'erano.

        // Preserve a stable display order matching the Excel layout, then append any extras alphabetically
        const CANONICAL_ORDER = ['TELEGRAM', 'JOB SIMULATOR', 'CORSO 10 ORE', 'CORSO10ORE-TK', 'ORG', 'DATABASE', 'DATABASE APP PASSATO', 'GOOGLE', 'SOCIAL', 'TELEGRAM-TK', 'PROFESSIONI', 'BLACK FRIDAY'];
        const extras = [...allFunnels].filter(f => !CANONICAL_ORDER.includes(f)).sort();
        const ordered = [...CANONICAL_ORDER.filter(f => allFunnels.has(f)), ...extras];

        const rows: FunnelOverviewRow[] = [];
        let totalLead = 0, totalApp = 0, totalConf = 0, totalTratt = 0, totalClose = 0, totalFat = 0, totalSpesa = 0;
        // Accumulatori dello split (solo CRM live, nessun delta manuale).
        const totNuoviStage = emptyStage();
        const totDbStage = emptyStage();
        const totSelfStage = emptyStage();
        let totNuoviLead = 0, totDbLead = 0, totAltroLead = 0;

        for (const funnelName of ordered) {
            const baseline = baselines.find(b => b.funnelName === funnelName);
            const crm = crmMap.get(funnelName) || emptyCrmCounts();
            const leadSplit = leadSplitMap.get(funnelName) || { nuovi: 0, db: 0, altro: 0 };

            // leadCount = baseline assoluto (quello inserito dall'admin) + lead
            // CRM importati DOPO baselineSetAt. Se non c'è baseline → 0.
            // La riga dei 3NR (titolare 03/12/2026) senza baseline manuale prende i lead dal CRM live
            // (stessa regola dello split), altrimenti le percentuali sarebbero tutte vuote.
            const leadCountLive = funnelName === FUNNEL_DATABASE_APP_PASSATO && !baseline
                ? leadSplit.nuovi + leadSplit.db + leadSplit.altro
                : 0;
            const leadCount = (baseline?.leadCount ?? 0) + (newLeadsByFunnel.get(funnelName) ?? 0) + leadCountLive;
            const appCount = crm.app + (baseline?.appDelta ?? 0);
            const confermeCount = crm.conferme + (baseline?.confermeDelta ?? 0);
            const trattativeCount = crm.trattative + (baseline?.trattativeDelta ?? 0);
            const closeCount = crm.close + (baseline?.closeDelta ?? 0);
            // Fatturato: live somma chiusure CRM + eventuale extra manuale dall'admin.
            // Stesso pattern dei count (CRM + delta). Se l'admin ha gia' inserito il
            // totale a mano e non vuole sommare i live, lasciare fatturatoEur a 0.
            const fatturatoEur = crm.fatturato + (baseline?.fatturatoEur ?? 0);
            const spesaEur = baseline?.spesaEur ?? 0;

            // Resolve alert state. Su mesi passati (persistAlertState=false) NON si
            // scrive sul DB: si mostrano i valori memorizzati così com'erano, altrimenti
            // consultare uno storico ne sovrascriverebbe lo stato macchina in base a oggi.
            let dataPrimoSottoSoglia: string | null = null;
            let statoSegnalazione: FunnelStato = 'OK';
            if (baseline) {
                if (persistAlertState) {
                    const resolved = await resolveAlertState(baseline, closeCount, ctx.companyId);
                    dataPrimoSottoSoglia = resolved.dataPrimoSottoSoglia ? resolved.dataPrimoSottoSoglia.toISOString() : null;
                    statoSegnalazione = resolved.statoSegnalazione;
                } else {
                    dataPrimoSottoSoglia = baseline.dataPrimoSottoSoglia ? baseline.dataPrimoSottoSoglia.toISOString() : null;
                    statoSegnalazione = baseline.statoSegnalazione as FunnelStato;
                }
            }

            rows.push({
                funnelName,
                leadCount,
                appCount,
                appPct: pct(appCount, leadCount),
                confermeCount,
                confermePct: pct(confermeCount, leadCount),
                trattativeCount,
                trattativePct: pct(trattativeCount, leadCount),
                closeCount,
                closePct: pct(closeCount, leadCount),
                fatturatoEur,
                spesaEur,
                roas: spesaEur > 0 ? fatturatoEur / spesaEur : null,
                dataPrimoSottoSoglia,
                statoSegnalazione,
                nuovi: buildSplitCounts(leadSplit.nuovi, crm.nuovi),
                database: buildSplitCounts(leadSplit.db, crm.db),
                altroLeadCount: leadSplit.altro,
                self: crm.self,
            });

            totalLead += leadCount;
            totalApp += appCount;
            totalConf += confermeCount;
            totalTratt += trattativeCount;
            totalClose += closeCount;
            totalFat += fatturatoEur;
            totalSpesa += spesaEur;

            totNuoviLead += leadSplit.nuovi;
            totDbLead += leadSplit.db;
            totAltroLead += leadSplit.altro;
            for (const k of ['app', 'conferme', 'trattative', 'close', 'fatturato'] as const) {
                totNuoviStage[k] += crm.nuovi[k];
                totDbStage[k] += crm.db[k];
                totSelfStage[k] += crm.self[k];
            }
        }

        return {
            success: true,
            yearMonth: ym,
            rows,
            totals: {
                leadCount: totalLead,
                appCount: totalApp,
                confermeCount: totalConf,
                trattativeCount: totalTratt,
                closeCount: totalClose,
                fatturatoEur: totalFat,
                spesaEur: totalSpesa,
                roas: totalSpesa > 0 ? totalFat / totalSpesa : null,
                nuovi: buildSplitCounts(totNuoviLead, totNuoviStage),
                database: buildSplitCounts(totDbLead, totDbStage),
                altroLeadCount: totAltroLead,
                self: totSelfStage,
            },
        };
    } catch (error: any) {
        console.error('Errore getFunnelOverview:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

/**
 * Upsert a funnel baseline row. Admin-only.
 *
 * Inputs are the DISPLAYED values (what the admin types into the modal).
 * For the delta fields (app/conferme/trattative/close), we re-query the live
 * CRM count for that funnel and store `new_delta = displayed - crm_count`,
 * so future CRM changes keep updating the counter on top of the edit.
 * Lead / fatturato / spesa are stored as absolute values.
 */
export async function setFunnelRow(input: {
    yearMonth: string;
    funnelName: string;
    leadCount: number;
    appDisplay: number;
    confermeDisplay: number;
    trattativeDisplay: number;
    closeDisplay: number;
    fatturatoEur: number;
    spesaEur: number;
}) {
    try {
        const ctx = await currentTenant();
        assertSalesArea(ctx);
        const admin = await requireAdmin();
        if (!admin) return { success: false, error: 'UNAUTHORIZED' };
        assertSingleCompany(ctx); // scrittura: bloccata in modalità "Tutte le aziende"

        if (!/^\d{4}-\d{2}$/.test(input.yearMonth)) {
            return { success: false, error: 'yearMonth deve essere YYYY-MM' };
        }
        if (!input.funnelName || input.funnelName.trim() === '') {
            return { success: false, error: 'funnelName obbligatorio' };
        }

        const funnelName = input.funnelName.trim().toUpperCase();
        if (funnelName === 'TEST') {
            return { success: false, error: 'Il funnel TEST è ignorato' };
        }

        // Re-query current CRM count to compute deltas
        // Split per origine non serve qui: i delta si calcolano sul TOTALE.
        const crmMap = await getCrmFunnelCounts(input.yearMonth, ctx.companyId);
        const crm = crmMap.get(funnelName) || emptyCrmCounts();

        const appDelta = Math.round(input.appDisplay - crm.app);
        const confermeDelta = Math.round(input.confermeDisplay - crm.conferme);
        const trattativeDelta = Math.round(input.trattativeDisplay - crm.trattative);
        const closeDelta = Math.round(input.closeDisplay - crm.close);

        const [existing] = await db.select().from(monthlyFunnelBaselines).where(and(
            eq(monthlyFunnelBaselines.companyId, ctx.companyId),
            eq(monthlyFunnelBaselines.yearMonth, input.yearMonth),
            eq(monthlyFunnelBaselines.funnelName, funnelName),
        ));

        const now = new Date();

        // Il valore leadCount ricevuto è il display attuale (baseline + lead
        // CRM importati dopo baselineSetAt). Salvandolo, diventa il nuovo
        // assoluto e resettiamo baselineSetAt a now così da ricominciare
        // il conteggio solo sui lead creati dopo questo save.
        if (existing) {
            await db.update(monthlyFunnelBaselines).set({
                leadCount: Math.round(input.leadCount),
                appDelta,
                confermeDelta,
                trattativeDelta,
                closeDelta,
                fatturatoEur: input.fatturatoEur,
                spesaEur: input.spesaEur,
                baselineSetAt: now,
                updatedAt: now,
            }).where(and(
                eq(monthlyFunnelBaselines.companyId, ctx.companyId),
                eq(monthlyFunnelBaselines.id, existing.id),
            ));
        } else {
            await db.insert(monthlyFunnelBaselines).values({
                id: crypto.randomUUID(),
                companyId: ctx.companyId,
                yearMonth: input.yearMonth,
                funnelName,
                leadCount: Math.round(input.leadCount),
                appDelta,
                confermeDelta,
                trattativeDelta,
                closeDelta,
                fatturatoEur: input.fatturatoEur,
                spesaEur: input.spesaEur,
                statoSegnalazione: 'OK',
                baselineSetAt: now,
                createdAt: now,
                updatedAt: now,
            });
        }

        return { success: true };
    } catch (error: any) {
        console.error('Errore setFunnelRow:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Aggregazione "Tutte le aziende" — merge dei risultati per-azienda
// ─────────────────────────────────────────────────────────────────────────
// Le percentuali sono ricalcolate sui valori assoluti sommati (i conteggi si
// sommano in modo pulito; le % derivate vanno ricomputate). Config sommata solo
// per visualizzazione: l'editing dei target è disabilitato in modalità all.

type OkLead = Extract<LeadOverviewResult, { success: true }>;
type OkFunnel = Extract<FunnelOverviewResult, { success: true }>;
type OkMetrics = Extract<MetricsOverviewResult, { success: true }>;

function mergeLeadOverviews(parts: LeadOverviewResult[], ym: string): LeadOverviewResult {
    const ok = parts.filter((p): p is OkLead => p.success);
    if (ok.length === 0) return parts[0] ?? { success: false, error: 'NO_DATA' };

    const elapsed = ok[0].workingDaysElapsed;
    const sumRow = (label: string, key: 'actCount' | 'targetCount') =>
        ok.reduce((s, p) => s + (p.rows.find(r => r.label === label)?.[key] ?? 0), 0);

    const actNuovi = sumRow('Nuovi', 'actCount');
    const actDb = sumRow('DB', 'actCount');
    const actTotal = actNuovi + actDb;
    const targetNuovi = sumRow('Nuovi', 'targetCount');
    const targetDb = sumRow('DB', 'targetCount');
    const targetTotal = targetNuovi + targetDb;

    const share = (n: number, d: number): number | null => d > 0 ? (n / d) * 100 : null;
    const aggiungere = (current: number, total: number, targetShare: number): number => {
        if (targetShare >= 1 || targetShare <= 0) return 0;
        const currentShare = total > 0 ? current / total : 0;
        if (currentShare >= targetShare) return 0;
        const X = (targetShare * total - current) / (1 - targetShare);
        return Math.max(0, Math.round(X));
    };
    const targetShareNuovi = targetTotal > 0 ? targetNuovi / targetTotal : 0;
    const targetShareDb = targetTotal > 0 ? targetDb / targetTotal : 0;
    const isConfigured = ok.some(p => p.isConfigured);

    const rows: LeadOverviewRow[] = [
        { label: 'Nuovi', actCount: actNuovi, actPercent: actTotal > 0 ? share(actNuovi, actTotal) : null, targetCount: targetNuovi, targetPercent: targetTotal > 0 ? share(targetNuovi, targetTotal) : null, aggiungere: isConfigured ? aggiungere(actNuovi, actTotal, targetShareNuovi) : 0 },
        { label: 'DB', actCount: actDb, actPercent: actTotal > 0 ? share(actDb, actTotal) : null, targetCount: targetDb, targetPercent: targetTotal > 0 ? share(targetDb, targetTotal) : null, aggiungere: isConfigured ? aggiungere(actDb, actTotal, targetShareDb) : 0 },
        { label: 'Totale', actCount: actTotal, actPercent: null, targetCount: targetTotal, targetPercent: null, aggiungere: null },
    ];

    const anyCfg = ok.find(p => p.config)?.config ?? null;
    const config = anyCfg ? {
        targetNuovi: ok.reduce((s, p) => s + (p.config?.targetNuovi ?? 0), 0),
        targetDatabase: ok.reduce((s, p) => s + (p.config?.targetDatabase ?? 0), 0),
        workingDays: anyCfg.workingDays,
        // Merge multi-azienda: "auto" solo se TUTTE le config presenti sono auto.
        // Solo visualizzazione: in modalità "Tutte le aziende" il modal è nascosto (canEditTargets=false).
        workingDaysIsAuto: ok.every(p => !p.config || p.config.workingDaysIsAuto),
        baselineNuovi: ok.reduce((s, p) => s + (p.config?.baselineNuovi ?? 0), 0),
        baselineDatabase: ok.reduce((s, p) => s + (p.config?.baselineDatabase ?? 0), 0),
        baselineSetAt: null,
    } : null;

    return {
        success: true,
        yearMonth: ym,
        isConfigured,
        config,
        workingDaysElapsed: elapsed,
        rows,
        totals: {
            actCount: actTotal,
            actDailyAvg: elapsed > 0 ? Math.round(actTotal / elapsed) : 0,
            targetCount: targetTotal,
            targetDailyAvg: elapsed > 0 ? Math.round(targetTotal / elapsed) : 0,
        },
    };
}

/** Accumulatore dello split in modalità "Tutte le aziende": solo valori assoluti. */
type SplitAcc = { leadCount: number } & StageCounts;

function emptySplitAcc(): SplitAcc {
    return { leadCount: 0, ...emptyStage() };
}

function addSplitAcc(acc: SplitAcc, s: FunnelSplitCounts): void {
    acc.leadCount += s.leadCount;
    acc.app += s.appCount;
    acc.conferme += s.confermeCount;
    acc.trattative += s.trattativeCount;
    acc.close += s.closeCount;
    acc.fatturato += s.fatturatoEur;
}

function splitAccToCounts(a: SplitAcc): FunnelSplitCounts {
    return buildSplitCounts(a.leadCount, { app: a.app, conferme: a.conferme, trattative: a.trattative, close: a.close, fatturato: a.fatturato });
}

/** Somma in place un secondo StageCounts nel primo. Usato per il "di cui" autofissati, che non ha un proprio denominatore lead (niente pct/leadCount) e quindi non passa da SplitAcc. */
function addStage(dst: StageCounts, src: StageCounts): void {
    dst.app += src.app;
    dst.conferme += src.conferme;
    dst.trattative += src.trattative;
    dst.close += src.close;
    dst.fatturato += src.fatturato;
}

function mergeFunnelOverviews(parts: FunnelOverviewResult[], ym: string): FunnelOverviewResult {
    const ok = parts.filter((p): p is OkFunnel => p.success);
    if (ok.length === 0) return parts[0] ?? { success: false, error: 'NO_DATA' };

    type Acc = { leadCount: number; appCount: number; confermeCount: number; trattativeCount: number; closeCount: number; fatturatoEur: number; spesaEur: number; dataPrimoSottoSoglia: string | null; statoSegnalazione: FunnelStato; nuovi: SplitAcc; database: SplitAcc; altroLeadCount: number; self: StageCounts };
    const byFunnel = new Map<string, Acc>();
    const order: string[] = [];
    const sev = (s: FunnelStato): number => s === 'ALLERT' ? 2 : s === 'PRE_RISK' ? 1 : 0;

    for (const p of ok) {
        for (const r of p.rows) {
            let acc = byFunnel.get(r.funnelName);
            if (!acc) {
                acc = { leadCount: 0, appCount: 0, confermeCount: 0, trattativeCount: 0, closeCount: 0, fatturatoEur: 0, spesaEur: 0, dataPrimoSottoSoglia: null, statoSegnalazione: 'OK', nuovi: emptySplitAcc(), database: emptySplitAcc(), altroLeadCount: 0, self: emptyStage() };
                byFunnel.set(r.funnelName, acc);
                order.push(r.funnelName);
            }
            addSplitAcc(acc.nuovi, r.nuovi);
            addSplitAcc(acc.database, r.database);
            addStage(acc.self, r.self);
            acc.altroLeadCount += r.altroLeadCount;
            acc.leadCount += r.leadCount;
            acc.appCount += r.appCount;
            acc.confermeCount += r.confermeCount;
            acc.trattativeCount += r.trattativeCount;
            acc.closeCount += r.closeCount;
            acc.fatturatoEur += r.fatturatoEur;
            acc.spesaEur += r.spesaEur;
            if (sev(r.statoSegnalazione) > sev(acc.statoSegnalazione)) acc.statoSegnalazione = r.statoSegnalazione;
            if (r.dataPrimoSottoSoglia && (!acc.dataPrimoSottoSoglia || r.dataPrimoSottoSoglia < acc.dataPrimoSottoSoglia)) {
                acc.dataPrimoSottoSoglia = r.dataPrimoSottoSoglia;
            }
        }
    }

    const pctLocal = (n: number, d: number): number | null => d > 0 ? (n / d) * 100 : null;
    const rows: FunnelOverviewRow[] = order.map(name => {
        const a = byFunnel.get(name)!;
        return {
            funnelName: name,
            leadCount: a.leadCount,
            appCount: a.appCount,
            appPct: pctLocal(a.appCount, a.leadCount),
            confermeCount: a.confermeCount,
            confermePct: pctLocal(a.confermeCount, a.leadCount),
            trattativeCount: a.trattativeCount,
            trattativePct: pctLocal(a.trattativeCount, a.leadCount),
            closeCount: a.closeCount,
            closePct: pctLocal(a.closeCount, a.leadCount),
            fatturatoEur: a.fatturatoEur,
            spesaEur: a.spesaEur,
            roas: a.spesaEur > 0 ? a.fatturatoEur / a.spesaEur : null,
            dataPrimoSottoSoglia: a.dataPrimoSottoSoglia,
            statoSegnalazione: a.statoSegnalazione,
            nuovi: splitAccToCounts(a.nuovi),
            database: splitAccToCounts(a.database),
            altroLeadCount: a.altroLeadCount,
            self: a.self,
        };
    });

    let tLead = 0, tApp = 0, tConf = 0, tTratt = 0, tClose = 0, tFat = 0, tSpesa = 0, tAltro = 0;
    const tNuovi = emptySplitAcc();
    const tDb = emptySplitAcc();
    const tSelf = emptyStage();
    for (const r of rows) {
        tLead += r.leadCount; tApp += r.appCount; tConf += r.confermeCount; tTratt += r.trattativeCount; tClose += r.closeCount; tFat += r.fatturatoEur; tSpesa += r.spesaEur;
        addSplitAcc(tNuovi, r.nuovi); addSplitAcc(tDb, r.database); tAltro += r.altroLeadCount;
        addStage(tSelf, r.self);
    }

    return {
        success: true,
        yearMonth: ym,
        rows,
        totals: { leadCount: tLead, appCount: tApp, confermeCount: tConf, trattativeCount: tTratt, closeCount: tClose, fatturatoEur: tFat, spesaEur: tSpesa, roas: tSpesa > 0 ? tFat / tSpesa : null, nuovi: splitAccToCounts(tNuovi), database: splitAccToCounts(tDb), altroLeadCount: tAltro, self: tSelf },
    };
}

function mergeMetricsOverviews(parts: MetricsOverviewResult[], ym: string, actLead: number): MetricsOverviewResult {
    const ok = parts.filter((p): p is OkMetrics => p.success);
    if (ok.length === 0) return parts[0] ?? { success: false, error: 'NO_DATA' };

    const labels = ok[0].rows.map(r => r.label);
    const sumBy = (i: number, key: 'actCount' | 'targetPrevCount' | 'targetPerDay' | 'today') =>
        ok.reduce((s, p) => s + (p.rows[i]?.[key] ?? 0), 0);

    const a = labels.map((_, i) => sumBy(i, 'actCount'));
    const t = labels.map((_, i) => sumBy(i, 'targetPrevCount'));
    const safeDiv = (n: number, d: number): number | null => d > 0 ? (n / d) * 100 : null;

    // Denominatori a cascata: App su lead, Conf su App, Pres su Conf, Close su Pres.
    const actDenoms: (number | null)[] = [actLead, a[0], a[1], a[2], null];
    const targetDenoms: (number | null)[] = [null, t[0], t[1], t[2], null];
    // Riga Trattative: la % sulle conferme conta solo le presenze confermate.
    const fuori = labels.map((_, i) => {
        const vals = ok.map(p => p.rows[i]?.presenzeFuoriConferme);
        return vals.some(v => v !== undefined) ? vals.reduce<number>((s, v) => s + (v ?? 0), 0) : undefined;
    });

    const rows: MetricsOverviewRow[] = labels.map((label, i) => ({
        label,
        actCount: a[i],
        actPct: actDenoms[i] != null ? safeDiv(Math.max(0, a[i] - (fuori[i] ?? 0)), actDenoms[i] as number) : null,
        targetPrevCount: t[i],
        targetPrevPct: targetDenoms[i] != null ? safeDiv(t[i], targetDenoms[i] as number) : null,
        targetPerDay: sumBy(i, 'targetPerDay'),
        today: sumBy(i, 'today'),
        isCurrency: ok[0].rows[i]?.isCurrency,
        ...(fuori[i] !== undefined ? { presenzeFuoriConferme: fuori[i] } : {}),
    }));

    return {
        success: true,
        yearMonth: ym,
        workingDays: ok[0].workingDays,
        workingDaysElapsed: ok[0].workingDaysElapsed,
        isConfigured: ok.some(p => p.isConfigured),
        config: null, // editing target disabilitato in modalità "Tutte le aziende"
        rows,
        trattativeSuLeadPct: safeDiv(a[2], actLead),
        aovEur: a[3] > 0 ? a[4] / a[3] : null,
    };
}
