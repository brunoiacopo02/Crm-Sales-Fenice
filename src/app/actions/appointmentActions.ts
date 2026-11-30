"use server"
import { createClient } from "@/utils/supabase/server"
import { revalidatePath } from "next/cache"

import { db } from "@/db"
import { calendarEvents, leads, leadEvents } from "@/db/schema"
import { eq, asc, desc, and } from "drizzle-orm"
import crypto from "crypto"
import { enqueueMarketingWebhook } from "@/lib/marketing-webhooks/enqueue"
import { notifyAppointmentToBot } from "@/lib/agendaBot"
import { currentTenant, assertSalesArea } from "@/lib/tenancy"
import { filtroVistaDa } from "@/lib/diretta/vistaDa"
import { CONFERME_DISCARD_RESET } from "@/lib/confermeReset"
import { releaseFollowUpBlock } from "@/lib/venditore/calendarBlocks"
import { deleteGoogleCalendarEvent } from "@/lib/googleCalendar"
import { isSelfBooked } from "@/lib/salesPipeline/sentinel"
import { appointmentMoveStamp } from "@/lib/conferme/boardWindow";
import { reverseFissato, riallineaScaliniDopoUscita, syncLeadPiume } from "@/lib/economy/awards";
import { leadDelMondoDiAccount } from "@/lib/prova/sql";
import { controllaAppuntamentoGdo } from "@/lib/appointmentWindow";
import { leggiGiorniChiusi } from "@/lib/giorniChiusiDb";
import { daRifissareDalleConferme, dividiRifissaggi, notaConfermePerGdo } from "@/lib/diretta/daRifissare";
import { leadsPerGdo, noteDelBotSulLead } from "@/lib/diretta/noteBotDb";
import { notaDaSalvareDalGdo } from "@/lib/diretta/noteBotPerGdo";
export async function getAppointments() {
    const supabase = await createClient();
    const { data: { user: supabaseUser } } = await supabase.auth.getUser();
    const session = supabaseUser ? { user: { id: supabaseUser.id, role: supabaseUser.user_metadata?.role, email: supabaseUser.email, name: supabaseUser.user_metadata?.name } } : null;
    if (!session) throw new Error("Unauthorized")

    const ctx = await currentTenant()
    assertSalesArea(ctx)

    const isGdo = session.user.role === 'GDO'
    const userId = session.user.id

    const conditions = [
        eq(leads.companyId, ctx.companyId),
        eq(leads.status, 'APPOINTMENT'),
        // Prova (migr. 0050): ognuno vede gli appuntamenti della sua parte.
        leadDelMondoDiAccount(userId),
    ]
    if (isGdo) conditions.push(eq(leads.assignedToId, userId))
    // Account passato a una persona nuova: niente archivio di chi c'era prima.
    const vistaDa = isGdo ? await filtroVistaDa(userId) : undefined
    if (vistaDa) conditions.push(vistaDa)

    // Fetch only leads with status = APPOINTMENT
    const allAppointmentsDb = await db.select()
            .from(leads)
            .where(and(...conditions))
            .orderBy(desc(leads.appointmentCreatedAt)) // default order by newest booked
    // Al GDO le note del bot non arrivano al browser (PO 25/10 e 29/10/2026):
    // data, ora e "da rifissare" restano, sparisce solo il testo del bot.
    const allAppointments = isGdo ? await leadsPerGdo(allAppointmentsDb) : allAppointmentsDb
        

    const now = new Date()

    // We can split them into Upcoming and Past
    const upcoming = allAppointments.filter(l => l.appointmentDate && l.appointmentDate >= now)
    const past = allAppointments.filter(l => l.appointmentDate && l.appointmentDate < now)

    // Lead parcheggiati dalle Conferme ("da rifissare"): appointmentDate
    // azzerata e data spostata in recallDate. Senza questo bucket il lead
    // spariva dalla vista GDO (QA Conferme 2026-06-12).
    // PO 29/10/2026: in testa quelli che le Conferme stanno rifissando (le
    // Conferme lo richiamano il <recallDate>), poi gli altri senza data (già
    // scartati o esitati), dal fissato più recente. Il GDO li vede, ma a
    // rifissarli restano le Conferme. La nota delle Conferme arriva al GDO
    // solo se non nomina il bot.
    const { attivi, altri } = dividiRifissaggi(allAppointments.filter(l => !l.appointmentDate))
    // PO 29/10/2026 sera: al GDO solo quelli che le Conferme stanno
    // richiamando. Gli altri senza data (scartati dalle Conferme: 3 NR, non
    // interessato...) non sono più suoi da vedere; restano nel DB come sono e
    // manager, admin e Conferme li vedono come prima.
    const inRifissaggio = [...attivi, ...(isGdo ? [] : altri)].map(l => ({
        ...l,
        rifissaggioConferme: daRifissareDalleConferme(l),
        confRecallNotes: isGdo ? notaConfermePerGdo(l.confRecallNotes) : l.confRecallNotes,
    }))

    // Sort upcoming by appointmentDate ascending (closest first)
    upcoming.sort((a, b) => {
        if (!a.appointmentDate || !b.appointmentDate) return 0
        return a.appointmentDate.getTime() - b.appointmentDate.getTime()
    })

    // Sort past by appointmentDate descending (most recent first)
    past.sort((a, b) => {
        if (!a.appointmentDate || !b.appointmentDate) return 0
        return b.appointmentDate.getTime() - a.appointmentDate.getTime()
    })

    return { upcoming, past, inRifissaggio }
}

export async function updateGdoAppointment(leadId: string, appointmentDate: Date, note: string, currentVersion?: number) {
    const supabase = await createClient();
    const { data: { user: supabaseUser } } = await supabase.auth.getUser();
    if (!supabaseUser || supabaseUser.user_metadata?.role !== 'GDO') throw new Error("Unauthorized");

    const ctx = await currentTenant()
    assertSalesArea(ctx)

    // Fetch the lead first to make sure it's theirs E nel suo tenant
    const [lead] = await db.select().from(leads).where(and(
        eq(leads.companyId, ctx.companyId),
        eq(leads.id, leadId),
        eq(leads.assignedToId, supabaseUser.id),
    ));
    if (!lead) throw new Error("Lead not found or unassigned");

    // PO 29/10/2026: un appuntamento messo "da rifissare" dalle Conferme lo
    // rifissano solo loro. Il GDO lo vede ma non ci rimette la data.
    if (daRifissareDalleConferme(lead)) {
        return { success: false, error: 'RIFISSANO_LE_CONFERME', message: "Questo appuntamento lo stanno rifissando le Conferme: la data nuova la mettono loro." };
    }

    // Optimistic locking check
    if (currentVersion !== undefined && lead.version !== currentVersion) {
        return { success: false, error: 'CONCURRENCY_ERROR' };
    }

    // Assicurarsi che appointmentDate sia un oggetto Date valido se Next lo passasse come stringa in JSON
    const dateObj = new Date(appointmentDate);

    // Titolare 24/11/2026: il GDO fissa solo per i due giorni successivi a oggi
    // (domenica esclusa). Se la data e' quella gia' salvata (si cambia solo la
    // nota o si salva senza toccarla) non e' un nuovo fissaggio: non si blocca.
    const dataInvariata = !!lead.appointmentDate && lead.appointmentDate.getTime() === dateObj.getTime();
    if (!dataInvariata) {
        const finestra = controllaAppuntamentoGdo(dateObj, new Date(), await leggiGiorniChiusi());
        if (!finestra.ok) {
            return { success: false, error: 'FUORI_FINESTRA_APPUNTAMENTO', message: finestra.error };
        }
    }

    // Rifissaggio GDO (QA Conferme 2026-06-12):
    // - lead scartato dalle Conferme → azzera lo scarto e il ciclo NR, così
    //   il nuovo appuntamento rientra nel board Conferme;
    // - lead parcheggiato/snoozato dalle Conferme → risolve parcheggio e
    //   snooze (recallDate ospitava la data del parcheggio, va azzerata).
    const confermeReset = lead.confirmationsOutcome === 'scartato'
        ? { ...CONFERME_DISCARD_RESET, recallDate: null }
        : (lead.confNeedsReschedule || lead.confSnoozeAt
            ? { confNeedsReschedule: false, confSnoozeAt: null, recallDate: null }
            : {});

    const updated = await db.update(leads).set({
        ...confermeReset,
        appointmentDate: dateObj,
        // Il GDO non ha visto la nota del bot: se salva senza nota, resta quella.
        appointmentNote: notaDaSalvareDalGdo(note, lead.appointmentNote, await noteDelBotSulLead(leadId)),
        ...appointmentMoveStamp(lead.appointmentDate, dateObj),
        version: lead.version + 1,
        updatedAt: new Date(),
    }).where(and(
        eq(leads.companyId, ctx.companyId),
        eq(leads.id, leadId),
        eq(leads.version, lead.version),
    ))
    .returning({ id: leads.id });

    if (updated.length === 0) {
        return { success: false, error: 'CONCURRENCY_ERROR' };
    }

    // Traccia il reset dello scarto Conferme nella timeline del lead.
    if (lead.confirmationsOutcome === 'scartato') {
        try {
            await db.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'conferme_scarto_reset',
                userId: supabaseUser.id,
                timestamp: new Date(),
                metadata: {
                    previousDiscardReason: lead.confirmationsDiscardReason,
                    trigger: 'gdo_reschedule',
                },
                companyId: ctx.companyId,
            })
        } catch (e) {
            console.error("conferme_scarto_reset event err:", e)
        }
    }

    // Marketing webhook: appointment rescheduled by GDO.
    // Se c'era già una data precedente, prima notifichiamo il rescheduled così
    // il marketing chiude il vecchio record SET invece di crearne uno orfano.
    if (lead.appointmentDate && lead.appointmentDate.getTime() !== dateObj.getTime()) {
        await enqueueMarketingWebhook({
            eventType: 'appointment.rescheduled',
            leadId,
            actorUserId: supabaseUser.id,
            previousAppointmentDate: lead.appointmentDate,
            newAppointmentDate: dateObj,
        }).catch((e: unknown) => console.error("Marketing webhook (appointment.rescheduled) err:", e));
    }
    await enqueueMarketingWebhook({
        eventType: 'appointment.set',
        leadId,
        actorUserId: supabaseUser.id,
    }).catch((e: unknown) => console.error("Marketing webhook (appointment.set) err:", e));

    // Bot: la data è cambiata, va riallineata anche di là — altrimenti al lead
    // ripeterebbe quella vecchia.
    await notifyAppointmentToBot({
        lead: { id: leadId, phone: lead.phone, name: lead.name, funnel: lead.funnel, companyId: ctx.companyId },
        appointmentAt: dateObj,
        trigger: lead.appointmentDate ? 'spostato' : 'fissato',
    });

    return { success: true };
}

/**
 * Cancella SOLO l'appuntamento di un lead (azione admin/manager).
 * Reset di tutti i campi appointment-related ma il lead resta nel CRM
 * con stato IN_PROGRESS — il GDO può eventualmente richiamarlo.
 * NON cancella il lead, NON tocca chiamate / esiti precedenti.
 */
export async function cancelLeadAppointment(leadId: string): Promise<{ success: boolean; error?: string }> {
    try {
        const supabase = await createClient();
        const { data: { user } } = await supabase.auth.getUser();
        const role = user?.user_metadata?.role as string | undefined;
        if (!user || !role || !["ADMIN", "MANAGER", "TL"].includes(role)) {
            return { success: false, error: "Unauthorized — solo admin/manager possono cancellare appuntamenti" };
        }

        const ctx = await currentTenant()
        assertSalesArea(ctx)

        const [lead] = await db.select().from(leads).where(and(
            eq(leads.companyId, ctx.companyId),
            eq(leads.id, leadId),
        ));
        if (!lead) return { success: false, error: "Lead non trovato" };

        // Istante dell'annullamento per lo storno: la storia del lead conta
        // fino a qui, l'evento di annullamento scritto più sotto no.
        const annullatoAlle = new Date();

        const previousState = {
            appointmentDate: lead.appointmentDate,
            appointmentNote: lead.appointmentNote,
            appointmentCreatedAt: lead.appointmentCreatedAt,
            salespersonAssigned: lead.salespersonAssigned,
            salespersonUserId: lead.salespersonUserId,
            confirmationsOutcome: lead.confirmationsOutcome,
            confirmationsDiscardReason: lead.confirmationsDiscardReason,
        };

        const updated = await db.update(leads).set({
            appointmentDate: null,
            appointmentNote: null,
            appointmentCreatedAt: null,
            salespersonAssigned: null,
            salespersonUserId: null,
            salespersonAssignedAt: null,
            // Reset esiti conferme/vendita perché senza appuntamento non hanno senso
            confirmationsOutcome: null,
            confirmationsDiscardReason: null,
            confirmationsUserId: null,
            confirmationsTimestamp: null,
            salespersonOutcome: null,
            salespersonOutcomeNotes: null,
            salespersonOutcomeAt: null,
            // L'annullamento admin cancella l'intera storia appuntamento, presenza inclusa.
            presentedAt: null,
            // Rimette il lead in pipeline come "in lavorazione" (callCount preservato)
            status: lead.callCount > 0 ? 'IN_PROGRESS' : 'NEW',
            version: lead.version + 1,
            updatedAt: new Date(),
        }).where(and(
            eq(leads.companyId, ctx.companyId),
            eq(leads.id, leadId),
            eq(leads.version, lead.version),
        )).returning({ id: leads.id });

        if (updated.length === 0) {
            return { success: false, error: 'CONCURRENCY_ERROR — il lead è stato modificato nel frattempo, ricarica e riprova' };
        }

        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'appointment_cancelled_admin',
            userId: user.id,
            timestamp: new Date(),
            metadata: { previousState, cancelledBy: role },
            companyId: ctx.companyId,
        });

        // Nuova economia (PO 25/10/2026): un appuntamento annullato non vale.
        // Tornano indietro le Scintille del fissato di questo ciclo e le Piume
        // di conferma, presenza e chiusura del GDO (l'update qui sopra ha
        // azzerato conferma, esito e latch presentedAt). Il ciclo si ricostruisce
        // dalla storia del lead (lavori delle Conferme letti prima dell'update),
        // non da appointmentCreatedAt, che un rifissaggio riscrive.
        await reverseFissato(lead, annullatoAlle, 'appuntamento annullato')
            .catch((e: unknown) => console.error('Economia storno fissato (annullamento) err:', e));
        await riallineaScaliniDopoUscita(leadId, ctx.companyId, annullatoAlle)
            .catch((e: unknown) => console.error('Economia scalini (annullamento) err:', e));
        await syncLeadPiume(leadId, user.id)
            .catch((e: unknown) => console.error('Economia Piume (annullamento) err:', e));

        // L'update qui sopra ha azzerato `salespersonUserId`: se quel venditore
        // aveva un blocco follow-up su questo lead, resterebbe appeso al suo
        // calendario senza che lui possa toglierlo (il lead non è più suo).
        // Slot occupato per sempre, fuori copertura, non più segnalabile.
        if (lead.salespersonUserId) {
            await releaseFollowUpBlock(db, { leadId, salesUserId: lead.salespersonUserId });
        }

        // Appuntamento autofissato dal venditore (pipeline autonoma): l'invito
        // su Google Calendar e' gia' arrivato al cliente, con il suo Meet.
        // Annullarlo qui senza cancellarlo lascerebbe il cliente convinto che
        // l'appuntamento c'e' ancora, e il venditore non lo aprirebbe.
        // Limitato alla sentinella: per tutti gli altri appuntamenti il
        // comportamento resta quello di sempre (l'invito, se c'e', nasce dopo
        // il giro Conferme e lo gestisce quel percorso).
        if (isSelfBooked(lead.confirmationsOutcome) && lead.salespersonUserId) {
            const calEvents = await db.select().from(calendarEvents).where(and(
                eq(calendarEvents.companyId, ctx.companyId),
                eq(calendarEvents.leadId, leadId),
                eq(calendarEvents.eventType, 'appointment'),
            ));
            for (const evt of calEvents) {
                if (!evt.googleEventId) {
                    // Riga senza id Google: su Google non c'e' niente da
                    // cancellare, la riga locale e' solo stale.
                    await db.delete(calendarEvents).where(eq(calendarEvents.id, evt.id));
                    continue;
                }
                // Stesso trattamento dell'errore di moveSalesSelfAppointment: la
                // riga si cancella SOLO se Google conferma. Se falliamo e la
                // cancelliamo comunque, l'invito resta vivo sul calendario del
                // cliente E si perde il legame per ritrovarlo.
                const deleted = await deleteGoogleCalendarEvent(lead.salespersonUserId, evt.googleEventId)
                    .catch((err) => {
                        console.error('[appointment-cancel] delete GCal fallita:', err?.message ?? err);
                        return false;
                    });
                if (deleted) {
                    await db.delete(calendarEvents).where(eq(calendarEvents.id, evt.id));
                } else {
                    console.error(`[appointment-cancel] evento Google orfano dopo annullamento: leadId=${leadId} googleEventId=${evt.googleEventId}`);
                }
            }
        }

        // Cancellare un appuntamento resetta esiti conferme/vendita: impatta
        // /appuntamenti, /conferme, /kpi-*, /panoramica-generale, /manager-targets.
        revalidatePath('/', 'layout');

        return { success: true };
    } catch (e: any) {
        return { success: false, error: e?.message || String(e) };
    }
}

/**
 * Cancella DEFINITIVAMENTE un lead (azione admin only). Cascade su
 * leadEvents, callLogs, confirmationsNotes, calendarEvents, ecc tramite
 * FK ON DELETE CASCADE. Rischio: irreversibile. Da usare solo per
 * pulire test/duplicati.
 */
export async function deleteLeadCompletely(leadId: string): Promise<{ success: boolean; error?: string; deletedName?: string }> {
    try {
        const supabase = await createClient();
        const { data: { user } } = await supabase.auth.getUser();
        const role = user?.user_metadata?.role as string | undefined;
        if (!user || role !== "ADMIN") {
            return { success: false, error: "Unauthorized — solo admin può cancellare lead" };
        }

        const ctx = await currentTenant()
        assertSalesArea(ctx)

        const [lead] = await db.select({ name: leads.name }).from(leads).where(and(
            eq(leads.companyId, ctx.companyId),
            eq(leads.id, leadId),
        ));
        if (!lead) return { success: false, error: "Lead non trovato" };

        await db.delete(leads).where(and(
            eq(leads.companyId, ctx.companyId),
            eq(leads.id, leadId),
        ));
        return { success: true, deletedName: lead.name ?? undefined };
    } catch (e: any) {
        return { success: false, error: e?.message || String(e) };
    }
}
