import { db } from '@/db';
import { leads, users, leadEvents } from '@/db/schema';
import { and, eq, asc, isNull, or, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { isLeadLocked } from './contactRequests';
import { BATCH_SENSO_UNICO } from '@/lib/intakeBatch';
import { dayBoundsRome } from '@/lib/dateUtils';
import { EVENTO_RIDATO_PARCHEGGIATO } from './iaVocale';
import { eFunnelBlackFriday, etichettaInstradato, instradamentoRidato, motivoParcheggio } from './maiConsegnato';
import { notificaBfArrivati } from '@/lib/diretta/notificaBfDb';
import { dopoRidatoAlGdo } from '@/lib/poolDatabase/assegnaPool';

const FENICE = 'fenice';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Il prossimo GDO del giro dei ridati: squadra col flag Ridati (`botReturnIntake`),
 * sotto il suo tetto giornaliero se ne ha uno (`dailyReturnCap`), a turno su
 * `botReturnLastAssignedAt`. `ignoraTetto` (solo per i Black Friday, PO 07/11/2026:
 * priorità su tutto) fa scegliere anche fra chi è già a tetto, con lo stesso turno.
 * I GDO senza flag Ridati restano fuori in ogni caso.
 */
export async function prossimoGdoRidati(tx: Tx, now: Date, ignoraTetto = false): Promise<string | null> {
    const inizioGiorno = dayBoundsRome(now).start;
    const eligible = await tx.select({ id: users.id })
        .from(users)
        .where(and(
            eq(users.companyId, FENICE),
            eq(users.role, 'GDO'),
            eq(users.isActive, true),
            eq(users.botReturnIntake, true),
            eq(users.isBot, false),
            // L'account di prova (migr. 0050) non riceve mai ridati veri.
            eq(users.isTest, false),
            sql`btrim(coalesce(${users.firstName}, '')) <> ''`,
            ignoraTetto ? undefined : or(
                isNull(users.dailyReturnCap),
                sql`(
                    select count(*) from ${leadEvents} e
                    where e."companyId" = ${FENICE}
                      and e."userId" = ${users.id}
                      and e."eventType" = 'REASSIGNED_FROM_BOT'
                      and e."timestamp" >= ${inizioGiorno}
                ) < ${users.dailyReturnCap}`,
            ),
        ))
        .orderBy(asc(sql`coalesce(${users.botReturnLastAssignedAt}, 'epoch'::timestamptz)`), asc(users.id))
        .limit(1);
    return eligible[0]?.id ?? null;
}

/** `rifiutato_dal_bot` (PO 29/10/2026): il bot ha risposto `accettato:false` al push
 *  (fisso, numero scritto male): non ha mai avuto il lead, va al giro dei ridati. */
export type ReassignReason = 'mai_risposto' | 'chat_interrotta' | 'rifiutato_dal_bot';

type ReassignResult =
    | { ok: true; assignedToId: string }
    | { ok: true; assignedToId: null; note: 'no_eligible_gdo' | 'parcheggiato' | 'locked_appointment' | 'already_rejected' | 'lead_not_found' | 'batch_senso_unico' };

/**
 * Restituisce al pool umano un lead che il bot non ha convertito (mai risposto /
 * chat interrotta senza obiezione ferrea). La chat interrotta va a un GDO della
 * squadra col flag Ridati (`botReturnIntake`) e sotto il suo tetto giornaliero
 * se ne ha uno (`dailyReturnCap`), a turno su `botReturnLastAssignedAt`; il mai
 * risposto resta parcheggiato (PO 19/10), tranne chi ha letto il messaggio
 * (`opzioni.letto`, PO 29/10) e i Black Friday (PO 07/11), che vanno al giro
 * come la chat interrotta. Il WhatsApp mai consegnato è andato al giro dal
 * 28/10 al 19/11/2026; da allora (titolare) si parcheggia, salvo Black Friday.
 * Il lead riparte come nuovo (status=NEW, callCount=0).
 *
 * Se non c'è nessun GDO eleggibile: lead lasciato non assegnato (recuperabile da admin).
 */
export async function reassignBotLeadToHumanPool(
    leadId: string,
    reason: ReassignReason,
    botUserId: string,
    botNote?: string | null,
    opzioni: {
        /** NON_RISPOSTO: il lead ha letto il messaggio (contratto v1.11, PO 29/10/2026). */
        letto?: boolean | null;
        /** Il lead ha riscritto dopo la restituzione (nota "il bot ha ripreso la chat"). */
        haRiscritto?: boolean;
    } = {},
): Promise<ReassignResult> {
    const esito = await assegna(leadId, reason, botUserId, botNote, opzioni);
    // Lead Black Friday: il GDO che lo riceve lo sa subito dalla campanella (PO 09/11/2026).
    if (esito.ok && esito.assignedToId) await notificaBfArrivati([leadId]);
    // Pool database (titolare 30/11/2026): ogni N ridati il GDO riceve anche i
    // lead dei pool. DOPO la transazione del ridato, già chiusa: un pool vuoto o
    // un errore non possono annullare il ridato. Solo un ridato andato davvero a
    // un GDO (non i parcheggiati, non i senza GDO). dopoRidatoAlGdo non lancia;
    // il catch è una seconda cintura.
    if (esito.ok && esito.assignedToId) {
        try {
            await dopoRidatoAlGdo(esito.assignedToId, leadId);
        } catch (e) {
            console.error('[pool-ridati] dopo ridato fallito', e);
        }
    }
    return esito;
}

async function assegna(
    leadId: string,
    reason: ReassignReason,
    botUserId: string,
    botNote: string | null | undefined,
    opzioni: { letto?: boolean | null; haRiscritto?: boolean },
): Promise<ReassignResult> {
    return await db.transaction(async (tx) => {
        // Un lead che ha già un appuntamento o una presenza non torna nel pool:
        // riportarlo a NEW lo fa sparire dalla board Conferme con la data ancora
        // addosso, e la call passa senza che nessuno la faccia. È successo
        // davvero (lead 0f90aa98, 25/06). La guardia sta QUI e non nel route
        // perché così copre anche i chiamanti futuri.
        const [cur] = await tx.select({
            status: leads.status,
            presentedAt: leads.presentedAt,
            intakeBatch: leads.intakeBatch,
            funnel: leads.funnel,
        })
            .from(leads).where(eq(leads.id, leadId)).limit(1);
        if (!cur) return { ok: true, assignedToId: null, note: 'lead_not_found' as const };
        if (isLeadLocked(cur.status, cur.presentedAt)) {
            return { ok: true, assignedToId: null, note: 'locked_appointment' as const };
        }

        // Le infornate a SENSO UNICO: il bot le lavora, ma quello che non
        // converte non torna ai GDO. Decisione del PO il 16/09/2026 sui ~1.150
        // lead della lista 133 a cui il bot ha scritto: se una persona non
        // risponde a un messaggio, farla richiamare a mano è tempo speso su
        // qualcuno che si è già dimostrato freddo. Erano già passati 3 lead
        // prima che mettessimo questa guardia.
        //
        // Il lead non sparisce: resta scartato e riconoscibile da `intakeBatch`,
        // quindi si può ripescare in blocco se un domani si decide altrimenti.
        if (cur.intakeBatch && BATCH_SENSO_UNICO.includes(cur.intakeBatch)) {
            await tx.update(leads)
                .set({
                    status: 'REJECTED',
                    assignedToId: null,
                    // Come in `resetFields`: un lead che esce dal bot non porta con sé
                    // il richiamo del bot. Senza questo, un lead di questo ramo ripescato
                    // dalla coda /richieste-contatto arriva al GDO con la data addosso
                    // (Adelmo Anselmo, 22/09/2026).
                    recallDate: null,
                    recallNote: null,
                    recallMissedAt: null,
                    updatedAt: new Date(),
                })
                .where(eq(leads.id, leadId));
            await tx.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'REASSIGNED_FROM_BOT',
                userId: null,
                timestamp: new Date(),
                metadata: {
                    reason, botNote: botNote ?? null, fromBot: botUserId, toGdo: null,
                    note: 'batch_senso_unico', intakeBatch: cur.intakeBatch,
                },
                companyId: FENICE,
            });
            return { ok: true, assignedToId: null, note: 'batch_senso_unico' as const };
        }
        // Uno scarto è una decisione presa: un INTERROTTO che arriva dopo non la
        // annulla. Quattro lead già REJECTED sono stati resuscitati a NEW così
        // (12/07, 27/07, 13/08, 17/08) e sono tornati in pipeline a chiamare
        // gente che qualcuno aveva deciso di non chiamare più.
        //
        // Guardia SEPARATA da isLeadLocked di proposito: quella protegge storico
        // e attribuzione, questa protegge una decisione. In assignContactRequest
        // la resurrezione di un REJECTED è VOLUTA — un lead scartato che chiede
        // di essere richiamato torna in pipeline apposta. Fonderle romperebbe
        // quel flusso.
        if (cur.status === 'REJECTED') {
            return { ok: true, assignedToId: null, note: 'already_rejected' as const };
        }

        const now = new Date();

        // Reset comune: il lead riparte come nuovo, senza storico richiami del bot.
        const resetFields = {
            status: 'NEW',
            callCount: 0,
            recallDate: null,
            recallNote: null,
            recallMissedAt: null,
            updatedAt: now,
            version: sql`${leads.version} + 1`,
        };

        // Chi non ha mai risposto al bot non va ai GDO (PO 19/10/2026): con tre GDO
        // presenti il loro tempo va al lancio e ai ridati con chat interrotta. Il
        // lead resta NEW e non assegnato, ripescabile in blocco.
        //
        // WhatsApp mai consegnato (numero senza WhatsApp, nota del bot "WhatsApp
        // mai consegnato ... chiamare a voce"): dal 28/10 al 19/11/2026 seguiva
        // il giro dei ridati come la chat interrotta; oggi lo fa solo se è un
        // Black Friday. Nell'evento `reason` resta 'mai_risposto' (statistiche
        // del bot e stella "Chiama per primo" non cambiano) e `instradato` ne
        // dice il perché.
        // Dal 29/10/2026 (PO) anche il NON_RISPOSTO che ha LETTO il messaggio va al
        // giro (`letto` nel corpo, contratto v1.11); `instradato` dice perché.
        // Black Friday (PO 07/11/2026): mai parcheggiato, va ai GDO come la chat
        // interrotta; `instradato: 'black_friday'` quando il motivo è solo il funnel.
        const bf = eFunnelBlackFriday(cur.funnel);
        const instradamento = instradamentoRidato(reason, botNote, opzioni.letto, cur.funnel);
        // Titolare 19/11/2026: il WhatsApp mai consegnato rende il 2% e non va più
        // ai GDO: si parcheggia (motivo 'wa_mai_consegnato'), tranne i Black Friday.
        // `instradato: 'mai_consegnato'` resta sull'evento anche da parcheggiato,
        // così scorta, serbatoio e script continuano a riconoscerlo.
        const etichetta = etichettaInstradato(reason, botNote, opzioni.letto, instradamento);
        const extraMeta = {
            ...(etichetta ? { instradato: etichetta } : {}),
            ...(opzioni.letto != null ? { letto: opzioni.letto } : {}),
            ...(opzioni.haRiscritto ? { haRiscritto: true } : {}),
        };
        if (instradamento === 'parcheggia') {
            await tx.update(leads)
                .set({ ...resetFields, assignedToId: null })
                .where(eq(leads.id, leadId));

            await tx.insert(leadEvents).values([
                {
                    id: crypto.randomUUID(),
                    leadId,
                    eventType: 'REASSIGNED_FROM_BOT',
                    userId: null,
                    timestamp: now,
                    metadata: { reason, ...extraMeta, botNote: botNote ?? null, fromBot: botUserId, toGdo: null, note: 'parcheggiato' },
                    companyId: FENICE,
                },
                {
                    id: crypto.randomUUID(),
                    leadId,
                    eventType: EVENTO_RIDATO_PARCHEGGIATO,
                    userId: null,
                    timestamp: now,
                    metadata: { motivo: motivoParcheggio(botNote), botNote: botNote ?? null },
                    companyId: FENICE,
                },
            ]);

            return { ok: true, assignedToId: null, note: 'parcheggiato' };
        }

        // Pool dei RIDATI, separato da quello dei freschi dal 15/09/2026: i GDO
        // che lavorano lead freschi non devono trovarsi la pipeline piena di
        // scarti del bot. Round-robin sul proprio contatore
        // (`botReturnLastAssignedAt`) e non su `acLastAssignedAt`, altrimenti i
        // due flussi si sposterebbero il turno a vicenda.
        // Senza tetto giornaliero dal 19/10/2026 (PO): i ridati con chat
        // interrotta vanno tutti, a turno, ai GDO del giro.
        // Dal 25/10/2026 (PO) il giro è tutta la squadra: chi ha il flag Ridati
        // acceso in /gestione ed è della squadra, cioè ha un nome vero. 108 e
        // gli account senza nome non ricevono nemmeno col flag acceso; chi è
        // assente si spegne da /gestione. Stessa regola di `riceveRidati`.
        //
        // Tetto per GDO facoltativo (`dailyReturnCap`, /gestione, PO 25/10
        // mattina: Lorenzo a 30 al giorno quando Bruno lo accende). Si contano
        // i ridati ricevuti oggi, giorno di Roma; chi è a tetto esce dal giro
        // fino a domani. Senza tetto (null) il giro è quello di sempre. Il
        // conteggio passa dall'indice (companyId, userId, eventType, timestamp).
        // Stessa regola di `sottoTetto` in instradamento.ts.
        let gdoId = await prossimoGdoRidati(tx, now);
        // Black Friday: se tutti sono a tetto, lo prende comunque il prossimo del giro.
        if (!gdoId && bf) gdoId = await prossimoGdoRidati(tx, now, true);

        if (!gdoId) {
            // Nessun GDO nel giro: il lead resta non assegnato (recuperabile da admin).
            // Un Black Friday NON va nel parcheggio (nessun RIDATO_PARCHEGGIATO): lo
            // riprende `assegnaBfSenzaGdo` appena c'è un GDO col flag Ridati.
            await tx.update(leads)
                .set({ ...resetFields, assignedToId: null })
                .where(eq(leads.id, leadId));

            await tx.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'REASSIGNED_FROM_BOT',
                userId: null,
                timestamp: now,
                metadata: { reason, ...extraMeta, botNote: botNote ?? null, fromBot: botUserId, toGdo: null, note: 'no_eligible_gdo', ...(bf ? { bfInAttesa: true } : {}) },
                companyId: FENICE,
            });

            return { ok: true, assignedToId: null, note: 'no_eligible_gdo' };
        }

        await tx.update(leads)
            // Latch su assignedAt: il lead che il bot restituisce era già stato
            // contato quando è entrato in circolo, non è un lead nuovo di oggi.
            .set({ ...resetFields, assignedToId: gdoId, assignedAt: sql`COALESCE(${leads.assignedAt}, ${now})` })
            .where(eq(leads.id, leadId));

        await tx.update(users)
            .set({ botReturnLastAssignedAt: now })
            .where(eq(users.id, gdoId));

        await tx.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'REASSIGNED_FROM_BOT',
            userId: gdoId,
            timestamp: now,
            metadata: { reason, ...extraMeta, botNote: botNote ?? null, fromBot: botUserId, toGdo: gdoId },
            companyId: FENICE,
        });

        return { ok: true, assignedToId: gdoId };
    });
}
