import { NextRequest, NextResponse } from 'next/server';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import crypto from 'node:crypto';
import { db } from '@/db';
import { leads, users, leadEvents, notifications, botContactRequests } from '@/db/schema';
import { verifySignature } from '@/lib/marketing-webhooks/signing';
import { updateLeadOutcome } from '@/app/actions/pipelineActions';
import { reassignBotLeadToHumanPool } from '@/lib/bot-fissatore/reassign';
import type { BotReport } from '@/lib/bot-fissatore/types';
import { BOT_NOTE_DEDUP_WINDOW_MS, isSameBotNoteIntent } from '@/lib/bot-fissatore/noteDedup';
import { normalizeContactCategory } from '@/lib/bot-fissatore/contactRequests';
import { LANCIO_WEBDEV_BUCKET, isAlreadyReturned, motivoRestituzioneDaNota, needsReturnEventCheck } from '@/lib/bot-fissatore/lancioReturnRules';
import { returnLancioLeadToPool } from '@/lib/bot-fissatore/lancioReturn';
import { richiamoDalBotDiventaNota, buildRichiamoDegradatoNote } from '@/lib/bot-fissatore/richiamoGuard';
import { CONFERME_DISCARD_RESET } from '@/lib/confermeReset';
import { DELIVERED_PUSH_RESULTS_SQL } from '@/lib/bot-fissatore/pushAudit';
import { isSelfBooked } from '@/lib/salesPipeline/sentinel';
import { readSalesPipelineConfig } from '@/app/actions/salesPipelineConfigActions';
import { appointmentMoveStamp } from "@/lib/conferme/boardWindow";
import { leggiGiorniChiusi } from '@/lib/giorniChiusiDb';
import { SPOSTAMENTO_TRIGGER, checkDataSpostamento, checkLeadSpostabile, notaSpostamento, origineSpostamento, riapreScarto } from '@/lib/bot-fissatore/spostamentoGdo';
import { DISDETTA_VERIFICATA_REASON, buildDisdettaVerificataNote, valutaScartoDisdetta } from '@/lib/bot-fissatore/disdettaVerificata';
import { enqueueMarketingWebhook } from '@/lib/marketing-webhooks/enqueue';
import { ignoraEsitoSuScartato } from '@/lib/bot-fissatore/esitoSuScartato';
import { lettoDalCorpo } from '@/lib/bot-fissatore/maiConsegnato';
import { isNotaBotRipreso, ripresaSuLeadDiUnaPersona, ripresaVaAlGdo } from '@/lib/bot-fissatore/ripresaChat';

// INTERROTTO: chat avviata ma interrotta senza obiezione ferrea → ritorno al pool umano.
// NON_RISPOSTO: mai risposto → ritorno al pool umano. DA_SCARTARE: solo obiezione ferrea → scarto.
// NOTA (contratto v1.2): annotazione senza transizione di stato — canale per disdette/
// spostamenti comunicati in chat su lead già appuntati, che il bot non può declassare.
// CONTATTO_UMANO: il lead ha chiesto di parlare con una persona. Segnalazione
// agli admin, nessuna transizione di stato: decide un umano a chi darla.
// SPOSTAMENTO (contratto v1.8, PO 28/10/2026): il bot sposta la call di un lead GDO a
// giorno e ora scelti dal lead in chat. Solo lead GDO, una volta sola, prossimi 3 giorni
// lavorativi, 9-21. Regole in `lib/bot-fissatore/spostamentoGdo.ts`.
// DISDETTA_VERIFICATA (contratto v1.10, PO 28/10/2026): il giudice del bot ha verificato
// che il lead in chat ha disdetto davvero. Scarta il lead dalle Conferme come uno scarto a
// mano (vedi `lib/bot-fissatore/disdettaVerificata.ts`), recuperabile con "Annulla scarto".
const VALID_OUTCOMES = ['APPUNTAMENTO', 'DA_SCARTARE', 'RICHIAMO', 'NON_RISPOSTO', 'INTERROTTO', 'NOTA', 'CONTATTO_UMANO', 'SPOSTAMENTO', 'DISDETTA_VERIFICATA'] as const;
type BotOutcome = typeof VALID_OUTCOMES[number];

interface BotOutcomeBody {
    leadId?: string;
    outcome?: string;
    date?: string;        // ISO 8601 con offset, es. 2026-06-20T15:00:00+02:00
    note?: string;
    discardReason?: string;
    report?: BotReport;
    // CONTATTO_UMANO (contratto v1.5): categoria chiusa del motivo + contesto
    // raccolto in chat. Opzionali per retrocompatibilità: una richiesta senza
    // motivo entra comunque in coda come 'altro', mai un 400.
    motivo?: string;
    info?: Record<string, unknown>;
    // RICHIAMO (contratto v1.5): quando il lead dice "ci risentiamo a settembre"
    // non esiste un istante da scrivere. Alternativa a `date`, non aggiunta.
    periodo?: string;
    // DISDETTA_VERIFICATA (contratto v1.10): il verdetto del giudice del bot.
    disdetta?: { categoria?: string; citazione?: string; motivo?: string };
    // NON_RISPOSTO (contratto v1.11, PO 29/10/2026): il lead ha letto almeno un nostro
    // messaggio. true = va ai GDO invece che al parcheggio. Assente = come prima.
    letto?: boolean;
}

export async function POST(req: NextRequest) {
    const secret = process.env.BOT_WEBHOOK_SECRET;
    if (!secret) {
        console.error('[bot-fissatore] missing BOT_WEBHOOK_SECRET');
        return NextResponse.json({ error: 'not_configured' }, { status: 503 });
    }

    const rawBody = await req.text();
    const sig = req.headers.get('x-bot-signature') ?? '';
    const check = verifySignature(rawBody, sig, secret);
    if (!check.valid) {
        return NextResponse.json({ error: 'invalid_signature', reason: check.reason }, { status: 401 });
    }

    let body: BotOutcomeBody;
    try {
        body = JSON.parse(rawBody);
    } catch {
        return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
    }

    const { leadId, outcome, discardReason, report } = body;
    let note = body.note;
    if (!leadId || !outcome || !VALID_OUTCOMES.includes(outcome as BotOutcome)) {
        return NextResponse.json({ error: 'bad_request', detail: 'leadId e outcome validi richiesti' }, { status: 400 });
    }
    let typedOutcome = outcome as BotOutcome;

    // Data richiesta per APPUNTAMENTO sempre; per RICHIAMO solo se il bot non
    // dichiara un `periodo` indicativo. Pretendere un ISO su ogni richiamo
    // costringeva il bot a INVENTARE giorno e ora quando il lead dice "a
    // settembre": 22 richiami su 26 cadevano su ore tonde che nessuno aveva mai
    // detto. Meglio un richiamo senza data ma vero — `updateLeadOutcome` regge
    // già `recallDate` nullo e mette il lead IN_PROGRESS.
    const recallPeriod = (body.periodo ?? '').trim();
    let date: Date | undefined;
    if (typedOutcome === 'APPUNTAMENTO' || typedOutcome === 'SPOSTAMENTO' || (typedOutcome === 'RICHIAMO' && !recallPeriod)) {
        if (!body.date) {
            return NextResponse.json({
                error: 'bad_request',
                detail: typedOutcome === 'RICHIAMO'
                    ? 'per RICHIAMO serve `date` (ISO con offset) oppure `periodo` (testo libero, es. "a settembre")'
                    : `date richiesta per ${typedOutcome}`,
            }, { status: 400 });
        }
        date = new Date(body.date);
        if (isNaN(date.getTime())) {
            return NextResponse.json({ error: 'bad_request', detail: 'date non valida (atteso ISO 8601)' }, { status: 400 });
        }
        // Richiedi un fuso esplicito: senza offset la data è ambigua e l'appuntamento
        // risulterebbe sfalsato. Es. valido: 2026-06-20T15:00:00+02:00
        if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(body.date)) {
            return NextResponse.json({ error: 'bad_request', detail: 'date deve includere il fuso orario (offset, es. +02:00)' }, { status: 400 });
        }
    }

    // Carica il lead + verifica che appartenga a un account bot Fenice.
    const [lead] = await db.select({
        id: leads.id,
        name: leads.name,
        companyId: leads.companyId,
        assignedToId: leads.assignedToId,
        status: leads.status,
        confNeedsReschedule: leads.confNeedsReschedule,
        appointmentDate: leads.appointmentDate,
        agendaStatus: leads.agendaStatus,
        presentedAt: leads.presentedAt,
        // Lancio Web Developer AI: decide se un NON_RISPOSTO/INTERROTTO torna nel
        // pool di /import invece di finire al round robin dei GDO (spec §4.6).
        launchBucket: leads.launchBucket,
        // Lead che riscrive dopo la restituzione (ripresaChat.ts): solo i lead aperti di
        // nessuno, fuori dal lancio e dalle infornate a senso unico, vanno a un GDO.
        funnel: leads.funnel,
        lancioPool: leads.lancioPool,
        humanTestCohort: leads.humanTestCohort,
        isTest: leads.isTest,
        intakeBatch: leads.intakeBatch,
        // Serve al ramo di rifissaggio: un lead scartato dalle Conferme resta
        // `status = 'APPOINTMENT'`, quindi senza questo campo il rifissaggio
        // non saprebbe di dover riaprire lo scarto.
        confirmationsOutcome: leads.confirmationsOutcome,
        confirmationsDiscardReason: leads.confirmationsDiscardReason,
        // SPOSTAMENTO: un lead confermato ha un venditore in calendario e non si tocca.
        salespersonUserId: leads.salespersonUserId,
        salespersonAssigned: leads.salespersonAssigned,
        salespersonOutcome: leads.salespersonOutcome,
        version: leads.version,
    }).from(leads).where(eq(leads.id, leadId)).limit(1);

    if (!lead) {
        return NextResponse.json({ error: 'lead_not_found' }, { status: 404 });
    }
    if (lead.companyId !== 'fenice') {
        return NextResponse.json({ error: 'forbidden', detail: 'lead non Fenice' }, { status: 403 });
    }

    // Lead già scartato: un esito di stato non lo riapre (PO 29/10/2026, vedi
    // esitoSuScartato.ts). 200 apposta: il bot registra l'esito e chiude, nessun ritento.
    if (ignoraEsitoSuScartato(lead.status, typedOutcome)) {
        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'BOT_ESITO_IGNORATO',
            userId: null,
            timestamp: new Date(),
            metadata: { outcome: typedOutcome, motivo: 'lead_gia_scartato', note: typeof body.note === 'string' ? body.note.slice(0, 500) : null },
            companyId: 'fenice',
        }).catch((e) => console.error('[bot-fissatore] BOT_ESITO_IGNORATO event err', e));
        return NextResponse.json({ ok: true, skipped: 'lead_gia_scartato' });
    }

    const [assignee] = lead.assignedToId
        ? await db.select({ id: users.id, isBot: users.isBot }).from(users).where(eq(users.id, lead.assignedToId)).limit(1)
        : [undefined];
    const assigneeIsBot = !!assignee?.isBot;

    // Lead di un GDO umano: da quando l'agenda parte dal canale bot (AGENDA_CHANNEL=bot,
    // dal 31/07), quel canale recapita anche le agende dei lead che restano assegnati a
    // un GDO — il bot ci chatta comunque, ed è da lì che arrivano note di disdetta o
    // spostamento. Minimo privilegio: il segreto è fidato per operare sui lead che il
    // bot ha davvero lavorato, non per scrivere su qualunque riga solo perché un video
    // è passato dal suo canale. Due prove, non una: `leadWasBotOwned` (BOT_PUSHED oppure
    // agenda consegnata/inviata) è la soglia bassa che basta per NOTA, che non sposta
    // stato. `leadWasWorkedByBot` (solo BOT_PUSHED, prova che il lead gli fosse davvero
    // assegnato) è la soglia che serve per accettare un APPUNTAMENTO: un'agenda
    // recapitata non è mai stata una sua conversazione da chiudere, e un GDO che ha
    // fissato lui l'appuntamento non deve vederselo portare via.
    let leadWasBotOwned = assigneeIsBot;
    let leadWasWorkedByBot = assigneeIsBot;
    if (!assigneeIsBot) {
        // Solo i push andati a buon fine sono prova: `BOT_PUSHED` viene scritto anche
        // per skipped_disabled / missing_env / http_error / rate_limited /
        // network_error (vedi lib/bot-fissatore/push.ts), cioè per lead che al bot
        // non sono mai arrivati. `duplicate` invece SI': e' il lead che il fornitore
        // aveva gia' quando abbiamo ritentato. Nozione unica in pushAudit.ts, usata
        // anche da /api/bot/lead-status.
        const [pushed] = await db.select({ id: leadEvents.id })
            .from(leadEvents)
            .where(and(
                eq(leadEvents.leadId, leadId),
                eq(leadEvents.eventType, 'BOT_PUSHED'),
                sql`${leadEvents.metadata}->>'result' IN (${sql.raw(DELIVERED_PUSH_RESULTS_SQL)})`,
            ))
            .limit(1);
        leadWasWorkedByBot = !!pushed;
        leadWasBotOwned = leadWasWorkedByBot
            || lead.agendaStatus === 'consegnato'
            || lead.agendaStatus === 'inviato';

        // Lead del lancio GIA' restituito al pool: questo esito e' un doppione, non
        // un abuso. Il ritorno al pool toglie l'assegnatario, quindi il secondo
        // tentativo dello stesso NON_RISPOSTO/INTERROTTO ricade qui e senza questa
        // deroga si prenderebbe il 403 «lead non assegnato a un account bot» del
        // blocco sotto — falso (il lead al bot c'e' stato) e per giunta senza
        // uscita: il cron `lancio-restituzioni` segna `restituito` solo dopo una
        // risposta positiva del CRM, quindi ritenterebbe ogni ora per sempre.
        // 200 e nessuna scrittura: la deroga e' ristretta ai lead del lancio nel
        // pool (bucket + assignedToId nullo + NEW + evento gia' scritto), quindi
        // nessun altro lead cambia comportamento. La query sull'evento si paga
        // solo quando tutto il resto combacia gia'.
        //
        // Sta PRIMA delle due guardie di appartenenza, non fra l'una e l'altra:
        // l'evento `LANCIO_RETURNED_TO_POOL` lo scrive solo il nostro ramo di
        // ritorno, che gira unicamente su lead assegnati al bot — quindi e' una
        // prova di appartenenza piu' forte di `BOT_PUSHED`, e non ha senso farla
        // valutare dopo una soglia piu' debole.
        if (needsReturnEventCheck(lead, typedOutcome)) {
            const [returned] = await db.select({ id: leadEvents.id })
                .from(leadEvents)
                .where(and(
                    eq(leadEvents.leadId, leadId),
                    eq(leadEvents.eventType, 'LANCIO_RETURNED_TO_POOL'),
                ))
                .limit(1);
            if (isAlreadyReturned({ ...lead, hasReturnEvent: !!returned }, typedOutcome)) {
                return NextResponse.json({ ok: true, returnedToPool: false, skipped: 'already_returned' });
            }
        }

        // CONTATTO_UMANO è l'unica eccezione, e passa sempre: è l'unico esito che
        // non scrive NIENTE sul lead — mette una riga in coda e manda una notifica,
        // nessuna transizione di stato, nessuna attribuzione toccata. Il danno
        // massimo se il bot sbaglia lead è una riga di coda da chiudere; il danno
        // di rifiutarlo è una persona che ha chiesto di essere richiamata e di cui
        // nessuno saprà mai niente. È successo davvero: `e4ef3953` il 31/07 scriveva
        // «farmi sentire la tua collega» e ha preso un 403.
        // Decisione PO 2026-08-29.
        if (!leadWasBotOwned && typedOutcome !== 'CONTATTO_UMANO') {
            return NextResponse.json({ error: 'forbidden', detail: 'lead mai passato dal bot' }, { status: 403 });
        }
        // Il lead è di un GDO umano. NOTA annota e basta — bastano push o sola agenda.
        // Tutto il resto no — uno scarto o un richiamo dal bot sovrascriverebbe il
        // lavoro di chi ce l'ha in mano.
        // SPOSTAMENTO passa: è fatto apposta per i lead dei GDO, con le sue regole sotto.
        // DISDETTA_VERIFICATA passa con la soglia bassa, come NOTA: non tocca stato,
        // assegnazione né appuntamento, solo l'esito delle Conferme, ed e' recuperabile.
        if (typedOutcome !== 'NOTA' && typedOutcome !== 'APPUNTAMENTO' && typedOutcome !== 'CONTATTO_UMANO' && typedOutcome !== 'SPOSTAMENTO' && typedOutcome !== 'DISDETTA_VERIFICATA') {
            return NextResponse.json({ error: 'forbidden', detail: 'lead non assegnato a un account bot' }, { status: 403 });
        }
        // APPUNTAMENTO torna al bot (vedi sotto): un appuntamento fissato è troppo
        // caro per buttarlo via, ma solo se il bot lo aveva davvero in carico. Sui
        // lead con solo agenda recapitata l'appuntamento resta di chi lo ha fissato.
        if (typedOutcome === 'APPUNTAMENTO' && !leadWasWorkedByBot) {
            return NextResponse.json({ error: 'forbidden', detail: 'agenda recapitata dal bot ma lead mai lavorato da lui (nessun BOT_PUSHED): appuntamento non accettato' }, { status: 403 });
        }
    }

    // Nota "IL BOT HA RIPRESO LA CHAT" su un lead che ha già una persona come assegnatario
    // (PO 31/10/2026: «il bot non deve lasciare note ai GDO, devono chiamarli e basta»).
    // Il lead è del GDO: 200 così il bot non ritenta, e nessuna scrittura — né BOT_NOTE,
    // né notifica, né il report qui sotto. Senza assegnatario (salvataggio ai ridati con
    // stella) o sull'account bot resta tutto come prima, più giù nel ramo NOTA.
    if (typedOutcome === 'NOTA' && ripresaSuLeadDiUnaPersona(note, lead.assignedToId, assigneeIsBot)) {
        console.warn(`[bot-fissatore] nota "ripreso" ignorata su lead ${leadId}: è di un GDO`);
        return NextResponse.json({ ok: true, noted: false, skipped: 'lead_di_un_gdo' });
    }

    // Autore degli eventi. Sui lead umani l'assegnatario è una persona: attribuirgli
    // la nota la farebbe sembrare scritta da lui, quindi si usa l'account bot.
    let actorUserId: string;
    if (assigneeIsBot) {
        actorUserId = assignee!.id;
    } else {
        const [botAccount] = await db.select({ id: users.id }).from(users)
            .where(and(eq(users.isBot, true), eq(users.companyId, 'fenice'))).limit(1);
        if (!botAccount) {
            console.error('[bot-fissatore] nessun account bot Fenice trovato');
            return NextResponse.json({ error: 'not_configured', detail: 'account bot assente' }, { status: 503 });
        }
        actorUserId = botAccount.id;
    }

    // DISDETTA_VERIFICATA: scarto dalle Conferme deciso dal giudice del bot. Mai un
    // errore verso il bot quando non si scarta: `discarded: false` + `skipped`, e il bot
    // ripiega sulla nota DISDETTA di sempre (tranne `gia_scartato_disdetta`, che e'
    // il re-invio dello stesso scarto).
    if (typedOutcome === 'DISDETTA_VERIFICATA') {
        const disdetta = (body.disdetta && typeof body.disdetta === 'object') ? body.disdetta : {};
        const testo = (note ?? '').trim() || (disdetta.citazione ?? '').trim();
        if (!testo) {
            return NextResponse.json({ error: 'bad_request', detail: 'note (o disdetta.citazione) richiesta per DISDETTA_VERIFICATA' }, { status: 400 });
        }
        const verdict = valutaScartoDisdetta(lead);
        if (!verdict.ok) {
            await db.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'BOT_DISDETTA_NON_SCARTATA',
                userId: actorUserId,
                timestamp: new Date(),
                metadata: { motivo: verdict.motivo, categoria: disdetta.categoria ?? null, citazione: disdetta.citazione ?? testo },
                companyId: 'fenice',
            }).catch((e) => console.error('[bot-fissatore] DISDETTA_NON_SCARTATA event err', e));
            return NextResponse.json({ ok: true, discarded: false, skipped: verdict.motivo });
        }
        const now = new Date();
        const updated = await db.update(leads)
            .set({
                confirmationsOutcome: 'scartato',
                confirmationsDiscardReason: DISDETTA_VERIFICATA_REASON,
                confirmationsUserId: actorUserId,
                confirmationsTimestamp: now,
                version: lead.version + 1,
                updatedAt: now,
            })
            .where(and(
                eq(leads.id, leadId),
                eq(leads.companyId, 'fenice'),
                eq(leads.version, lead.version),
                isNull(leads.confirmationsOutcome),
            ))
            .returning({ id: leads.id });
        if (updated.length === 0) {
            return NextResponse.json({ ok: true, discarded: false, skipped: 'conflitto' });
        }
        const nota = buildDisdettaVerificataNote({ citazione: disdetta.citazione, categoria: disdetta.categoria, note: testo });
        await db.insert(leadEvents).values([
            {
                id: crypto.randomUUID(),
                leadId,
                eventType: 'BOT_DISDETTA_SCARTO',
                userId: actorUserId,
                timestamp: now,
                metadata: {
                    reason: DISDETTA_VERIFICATA_REASON,
                    categoria: disdetta.categoria ?? null,
                    citazione: disdetta.citazione ?? null,
                    motivoGiudice: disdetta.motivo ?? null,
                    appointmentDate: lead.appointmentDate ? lead.appointmentDate.toISOString() : null,
                },
                companyId: 'fenice',
            },
            // Nella tab Note delle Conferme, come le altre note del bot. Niente
            // notifica: lo scopo e' proprio che nessuno debba piu' occuparsene.
            {
                id: crypto.randomUUID(),
                leadId,
                eventType: 'BOT_NOTE',
                userId: actorUserId,
                timestamp: now,
                metadata: { note: nota },
                companyId: 'fenice',
            },
        ]).catch((e) => console.error('[bot-fissatore] DISDETTA_SCARTO events err', e));
        await enqueueMarketingWebhook({ eventType: 'appointment.outcome', leadId, actorUserId })
            .catch((e: unknown) => console.error('[bot-fissatore] webhook appointment.outcome (disdetta) err', e));
        await enqueueMarketingWebhook({
            eventType: 'lead.rejected',
            leadId,
            actorUserId,
            rejection: { stage: 'CONFERME', automatic: true, byBot: true },
        }).catch((e: unknown) => console.error('[bot-fissatore] webhook lead.rejected (disdetta) err', e));
        return NextResponse.json({ ok: true, discarded: true });
    }

    // SPOSTAMENTO (contratto v1.8): il bot sposta la call di un lead GDO e, dal 29/10/2026,
    // anche quella che ha fissato lui (lead assegnato al bot; `origine` le distingue). A ogni rifiuto
    // rispondiamo 409 con un `motivo`: il bot ripiega sulla nota "SPOSTAMENTO CHIESTO" di
    // sempre, quindi un rifiuto non perde niente. Non si passa da `updateLeadOutcome`
    // (ritimbrerebbe `appointmentCreatedAt` e l'attribuzione) e non si avvisa il bot con
    // `notifyAppointmentToBot`: la data nuova l'ha appena decisa lui, e la callback gli
    // arriverebbe in mezzo al turno.
    if (typedOutcome === 'SPOSTAMENTO') {
        const now = new Date();
        const [giaSpostato] = await db.select({ id: leadEvents.id })
            .from(leadEvents)
            .where(and(
                eq(leadEvents.leadId, leadId),
                eq(leadEvents.eventType, 'BOT_APPOINTMENT_RESCHEDULED'),
                sql`${leadEvents.metadata}->>'trigger' = ${SPOSTAMENTO_TRIGGER}`,
            ))
            .limit(1);
        const origine = origineSpostamento(assigneeIsBot);
        const leadCheck = checkLeadSpostabile({ ...lead, assigneeIsBot }, !!giaSpostato, now);
        const dataCheck = leadCheck.ok ? checkDataSpostamento(date!, lead.appointmentDate, now, await leggiGiorniChiusi()) : leadCheck;
        if (!dataCheck.ok) {
            console.warn(`[bot-fissatore] SPOSTAMENTO (${origine}) rifiutato su lead ${leadId}: ${dataCheck.motivo}`);
            return NextResponse.json({ error: 'spostamento_rifiutato', motivo: dataCheck.motivo }, { status: 409 });
        }

        const previous = lead.appointmentDate!;
        const newSlot = date!;
        // «Il bot sposta sempre» (PO 12/11/2026): lo scartato dalle Conferme che in chat
        // sceglie un altro giorno si sposta e lo scarto si riapre, con lo stesso
        // CONFERME_DISCARD_RESET del rifissaggio più sotto (lead del bot, dal 20/10). Senza
        // il reset il lead cambierebbe data restando fuori dalla board "da lavorare".
        const reopensDiscard = riapreScarto(lead);
        // Lucchetto ottimistico su versione e data vecchia: se nel frattempo le Conferme
        // hanno spostato o esitato il lead, non si scrive sopra al loro lavoro. L'esito
        // delle Conferme deve essere ancora quello letto sopra: nessuno, oppure lo scarto
        // che stiamo riaprendo.
        const updated = await db.update(leads)
            .set({
                ...(reopensDiscard ? CONFERME_DISCARD_RESET : {}),
                appointmentDate: newSlot,
                ...appointmentMoveStamp(previous, newSlot, now),
                version: lead.version + 1,
                updatedAt: now,
            })
            .where(and(
                eq(leads.id, leadId),
                eq(leads.companyId, 'fenice'),
                eq(leads.version, lead.version),
                eq(leads.appointmentDate, previous),
                reopensDiscard ? eq(leads.confirmationsOutcome, 'scartato') : isNull(leads.confirmationsOutcome),
            ))
            .returning({ id: leads.id });
        if (updated.length === 0) {
            return NextResponse.json({ error: 'spostamento_rifiutato', motivo: 'conflitto' }, { status: 409 });
        }

        const testoNota = notaSpostamento(
            previous,
            newSlot,
            [
                reopensDiscard
                    ? `Era stato scartato dalle Conferme${lead.confirmationsDiscardReason ? ` (${lead.confirmationsDiscardReason})` : ''}: lo scarto è riaperto, il lead è di nuovo da lavorare.`
                    : null,
                note,
            ].filter(Boolean).join(' ') || null,
        );
        if (reopensDiscard) {
            await db.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'conferme_scarto_reset',
                userId: actorUserId,
                timestamp: now,
                metadata: { previousDiscardReason: lead.confirmationsDiscardReason, trigger: SPOSTAMENTO_TRIGGER },
                companyId: 'fenice',
            }).catch((e) => console.error('[bot-fissatore] SPOSTAMENTO scarto_reset event err', e));
        }
        await db.insert(leadEvents).values([
            {
                id: crypto.randomUUID(),
                leadId,
                eventType: 'BOT_APPOINTMENT_RESCHEDULED',
                userId: actorUserId,
                timestamp: now,
                metadata: {
                    from: previous.toISOString(), to: newSlot.toISOString(), trigger: SPOSTAMENTO_TRIGGER, origine, note: note ?? null,
                    // Per la misura: quanti spostamenti arrivano da uno scarto o da una call già passata.
                    ...(reopensDiscard ? { riapreScarto: true } : {}),
                    ...(previous.getTime() <= now.getTime() ? { callPassata: true } : {}),
                },
                companyId: 'fenice',
            },
            {
                // La nota nella tab Note delle Conferme: chi chiama sa che la data è cambiata e perché.
                id: crypto.randomUUID(),
                leadId,
                eventType: 'BOT_NOTE',
                userId: actorUserId,
                timestamp: now,
                metadata: { note: testoNota },
                companyId: 'fenice',
            },
        ]).catch((e) => console.error('[bot-fissatore] SPOSTAMENTO eventi err', e));

        const confermeUsers = await db.select({ id: users.id }).from(users).where(and(
            eq(users.companyId, 'fenice'),
            eq(users.role, 'CONFERME'),
            eq(users.isActive, true),
            eq(users.isTest, false),
        ));
        if (confermeUsers.length > 0) {
            await db.insert(notifications).values(confermeUsers.map(u => ({
                id: crypto.randomUUID(),
                recipientUserId: u.id,
                type: 'bot_appuntamento_spostato',
                // Come nel rifissaggio: un recuperato dopo lo scarto si deve capire dal titolo.
                title: reopensDiscard ? '🎣 Recuperato: era scartato, il bot l\'ha spostato' : '🔄 Spostato dal bot',
                body: `${lead.name}: ${testoNota}`,
                metadata: { leadId },
                status: 'unread',
                createdAt: now,
                companyId: 'fenice',
            }))).catch((e) => console.error('[bot-fissatore] SPOSTAMENTO notify err', e));
        }

        return NextResponse.json({ ok: true, rescheduled: true, origine, from: previous.toISOString(), to: newSlot.toISOString() });
    }

    // Appuntamento autofissato dal venditore (pipeline autonoma): terminale per
    // il bot, esattamente come lo è già un APPUNTAMENTO suo. Il ramo di
    // rifissaggio qui sotto riscriverebbe `appointmentDate` senza toccare
    // Google Calendar (quel ramo non conosce `calendarEvents`): l'evento e il
    // Meet resterebbero all'ora vecchia, e il cliente si presenterebbe su una
    // stanza che il venditore non apre. In più notificherebbe tutte le
    // Conferme per un lead che la loro board non può mostrare (la sentinella
    // non è NULL). Uno spostamento su un autofissato passa da
    // `moveSalesSelfAppointment`, che cancella e ricrea l'evento Google.
    // Raggiungibile davvero: i "ridati dal bot" della pipeline hanno tutti un
    // BOT_PUSHED consegnato, quindi superano il gate di appartenenza.
    if (typedOutcome === 'APPUNTAMENTO' && isSelfBooked(lead.confirmationsOutcome)) {
        console.warn(`[bot-fissatore] APPUNTAMENTO ignorato su lead autofissato dal venditore: leadId=${leadId}`);
        return NextResponse.json({ ok: true, skipped: 'self_booked' });
    }

    // Idempotenza anti ri-fissaggio. Il bot esterno ri-notifica lo stesso
    // APPUNTAMENTO ~ogni ora per lead già appuntati: senza guardia, updateLeadOutcome
    // ri-timbra appointmentCreatedAt=now (inquina "app fissati oggi") e gonfia
    // callCount (visti valori fino a 298). Un lead già in APPOINTMENT e non in
    // attesa di rifissaggio (i rifissaggi legittimi passano dalle Conferme, che
    // settano confNeedsReschedule) NON va ri-processato: no-op senza scritture DB.
    if (typedOutcome === 'APPUNTAMENTO' && lead.status === 'APPOINTMENT' && !lead.confNeedsReschedule) {
        // ...ma solo se è LO STESSO appuntamento. Una data diversa è un
        // rifissaggio concordato in chat: scartarlo in silenzio (com'era fino al
        // 26/08) significa mandare le Conferme a chiamare per un orario che il
        // lead ha già cambiato. Si aggiorna la data e si avvisa, senza passare da
        // `updateLeadOutcome`: quello ritimbrerebbe `appointmentCreatedAt=now` e
        // il rifissaggio finirebbe conteggiato come un fissaggio nuovo di oggi.
        const newSlot = date;
        const sameSlot = !newSlot || (lead.appointmentDate
            && Math.abs(lead.appointmentDate.getTime() - newSlot.getTime()) < 60_000);
        if (sameSlot || !newSlot) {
            return NextResponse.json({ ok: true, deduped: true });
        }

        const previous = lead.appointmentDate;
        // Un lead scartato per "3 NR consecutivi" resta `status = 'APPOINTMENT'`:
        // cambia solo `confirmationsOutcome`. Senza questo reset il rifissaggio
        // aggiornava la data ma il lead restava fuori dalla board "da lavorare"
        // (che filtra su `confirmationsOutcome IS NULL`): la Conferma riceveva la
        // notifica, la cliccava, e non trovava il lead da nessuna parte — lo
        // stesso difetto per cui delle 53 richieste di contatto ne era stata
        // lavorata una sola.
        //
        // Non è una policy nuova: `updateLeadOutcome` applica già lo stesso
        // CONFERME_DISCARD_RESET quando un GDO fissa un appuntamento su un lead
        // scartato (QA Conferme 2026-06-12). Questo ramo bypassa updateLeadOutcome
        // di proposito — per non ritimbrare `appointmentCreatedAt` — e nel farlo
        // si era perso il reset.
        const reopensDiscard = lead.confirmationsOutcome === 'scartato';
        await db.update(leads)
            .set({
                ...(reopensDiscard ? CONFERME_DISCARD_RESET : {}),
                appointmentDate: newSlot,
                // sameSlot è già escluso sopra: qui la data cambia davvero.
                ...appointmentMoveStamp(previous, newSlot),
                updatedAt: new Date(),
            })
            .where(and(eq(leads.id, leadId), eq(leads.companyId, 'fenice')));

        if (reopensDiscard) {
            await db.insert(leadEvents).values({
                id: crypto.randomUUID(),
                leadId,
                eventType: 'conferme_scarto_reset',
                userId: actorUserId,
                timestamp: new Date(),
                metadata: {
                    previousDiscardReason: lead.confirmationsDiscardReason,
                    trigger: 'bot_reschedule',
                },
                companyId: 'fenice',
            }).catch((e) => console.error('[bot-fissatore] scarto_reset event err', e));
        }

        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'BOT_APPOINTMENT_RESCHEDULED',
            userId: actorUserId,
            timestamp: new Date(),
            metadata: {
                from: previous ? previous.toISOString() : null,
                to: newSlot.toISOString(),
                note: note ?? null,
            },
            companyId: 'fenice',
        }).catch((e) => console.error('[bot-fissatore] RESCHEDULED event err', e));

        const confermeUsers = await db.select({ id: users.id }).from(users).where(and(
            eq(users.companyId, 'fenice'),
            eq(users.role, 'CONFERME'),
            eq(users.isActive, true),
            // L'account Conferme di prova (migr. 0050) non riceve avvisi sui lead veri.
            eq(users.isTest, false),
        ));
        if (confermeUsers.length > 0) {
            const now = new Date();
            const when = newSlot.toLocaleString('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'short', timeStyle: 'short' });
            await db.insert(notifications).values(confermeUsers.map(u => ({
                id: crypto.randomUUID(),
                recipientUserId: u.id,
                type: 'bot_appuntamento_spostato',
                // Un lead recuperato dopo lo scarto è una notizia diversa da uno
                // spostamento qualsiasi: era già dato per perso, ed è appena
                // tornato sulla board. Chi legge la campanella deve capirlo
                // dal titolo, senza aprire niente.
                title: reopensDiscard ? '🎣 Recuperato: era scartato, ha rifissato' : '🔄 Appuntamento spostato in chat',
                body: reopensDiscard
                    ? `${lead.name}: risponde dopo lo scarto, nuovo orario ${when} — è di nuovo da lavorare`
                    : `${lead.name}: nuovo orario ${when}`,
                metadata: { leadId },
                status: 'unread',
                createdAt: now,
                companyId: 'fenice',
            }))).catch((e) => console.error('[bot-fissatore] reschedule notify err', e));
        }

        return NextResponse.json({ ok: true, rescheduled: true });
    }

    // Persisti il report (se presente) e logga un evento di audit.
    if (report) {
        await db.update(leads).set({ botReport: report }).where(eq(leads.id, leadId));
        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'BOT_REPORT',
            userId: actorUserId,
            timestamp: new Date(),
            metadata: report as Record<string, unknown>,
            companyId: 'fenice',
        }).catch((e) => console.error('[bot-fissatore] BOT_REPORT event err', e));
    }

    // NOTA: solo annotazione, zero scritture su leads (né stato, né appuntamento,
    // né version). Evento in timeline + notifica alle Conferme se il lead è
    // appuntato (disdetta/spostamento comunicati in chat → qualcuno deve saperlo
    // PRIMA della chiamata di conferma). Su lead non appuntati niente notifica:
    // l'evento in timeline basta e non spamma la campanella.
    // Un RICHIAMO dal bot non scrive mai una recallDate: diventa una nota in timeline.
    // Vedi `richiamoGuard.ts` per il perché. Si riscrive `typedOutcome` e si lascia
    // proseguire nel ramo NOTA, così la nota passa dalla stessa deduplica e dalle stesse
    // notifiche di tutte le altre — nessun percorso parallelo da tenere allineato.
    if (richiamoDalBotDiventaNota(typedOutcome)) {
        console.warn(`[bot-fissatore] RICHIAMO degradato a nota su lead ${leadId}`);
        note = buildRichiamoDegradatoNote({ date: body.date, periodo: recallPeriod || undefined, note });
        typedOutcome = 'NOTA';
        date = undefined;
    }

    if (typedOutcome === 'NOTA') {
        const text = (note ?? '').trim();
        if (!text) {
            return NextResponse.json({ error: 'bad_request', detail: 'note richiesta per esito NOTA' }, { status: 400 });
        }

        // Il bot ri-manda la stessa nota 2-3 volte a distanza di minuti (visti 3
        // invii sullo stesso lead in 3 minuti). L'evento si scrive lo stesso —
        // ogni versione del motivo resta leggibile — ma il re-invio eredita
        // `supersedes` dal capofila e NON fa scattare una seconda notifica.
        const [prev] = await db.select({
            id: leadEvents.id,
            metadata: leadEvents.metadata,
        }).from(leadEvents).where(and(
            eq(leadEvents.leadId, leadId),
            eq(leadEvents.eventType, 'BOT_NOTE'),
            gte(leadEvents.timestamp, new Date(Date.now() - BOT_NOTE_DEDUP_WINDOW_MS)),
        )).orderBy(desc(leadEvents.timestamp)).limit(1);

        const prevMeta = (prev?.metadata ?? {}) as { note?: string; supersedes?: string };
        const isDuplicate = !!prev
            && typeof prevMeta.note === 'string'
            && isSameBotNoteIntent(prevMeta.note, text);

        // Catena piatta: `supersedes` punta sempre al capofila, mai a un anello
        // intermedio. Raggrupparle in lettura resta un group-by, non una risalita.
        const supersedes = isDuplicate ? (prevMeta.supersedes ?? prev.id) : undefined;

        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'BOT_NOTE',
            userId: actorUserId,
            timestamp: new Date(),
            metadata: supersedes ? { note: text, supersedes } : { note: text },
            companyId: 'fenice',
        });

        // Il lead ha riscritto dopo che il bot ce lo aveva restituito (PO 29/10/2026,
        // vedi ripresaChat.ts): il bot riapre la chat ma non manda più un esito, quindi
        // un lead parcheggiato resterebbe fermo per sempre. Se è aperto e non è di
        // nessuno va subito al giro dei ridati come chat interrotta (stella).
        if (isNotaBotRipreso(text) && ripresaVaAlGdo(lead)) {
            const r = await reassignBotLeadToHumanPool(leadId, 'chat_interrotta', actorUserId, text, { haRiscritto: true });
            return NextResponse.json({ ok: true, noted: true, reassigned: r.assignedToId, ...(isDuplicate ? { deduped: true } : {}) });
        }

        // Una notifica per intenzione, non una per re-invio.
        //
        // E nessuna notifica se l'appuntamento è autofissato dal venditore: la
        // sentinella non è NULL, quindi la board Conferme (che filtra
        // `confirmationsOutcome IS NULL`) quel lead non lo può mostrare, e il
        // deep-link `/conferme?lead=...&tab=note` porterebbe due persone su una
        // pagina dove non c'è niente da fare. È lo stesso difetto di C1 su un
        // esito diverso, ed è raggiungibile davvero: metà dei lead del test
        // sono ridati dal bot, che con loro continua a chattare.
        // La nota resta scritta in timeline (l'insert qui sopra è già andato):
        // si perde la campanella, non l'informazione.
        if (!isDuplicate && lead.status === 'APPOINTMENT' && !isSelfBooked(lead.confirmationsOutcome)) {
            const confermeUsers = await db.select({ id: users.id }).from(users).where(and(
                eq(users.companyId, 'fenice'),
                eq(users.role, 'CONFERME'),
                eq(users.isActive, true),
                eq(users.isTest, false),
            ));
            if (confermeUsers.length > 0) {
                const now = new Date();
                await db.insert(notifications).values(confermeUsers.map(u => ({
                    id: crypto.randomUUID(),
                    recipientUserId: u.id,
                    type: 'bot_note',
                    // Lead scartato in automatico per disdetta che riscrive: la nota
                    // può voler dire che ci ha ripensato, e il lead non è in board.
                    title: lead.confirmationsOutcome === 'scartato' && lead.confirmationsDiscardReason === DISDETTA_VERIFICATA_REASON
                        ? '📋 Nota su un lead scartato per disdetta: da recuperare?'
                        : '📋 Nota dal Fissatore',
                    body: `${lead.name}: ${text.length > 200 ? text.slice(0, 200) + '…' : text}`,
                    metadata: { leadId },
                    status: 'unread',
                    createdAt: now,
                    companyId: 'fenice',
                }))).catch((e) => console.error('[bot-fissatore] NOTA notify err', e));
            }
        }

        // `deduped` è informativo, non un errore: per il bot l'invio è andato a buon fine.
        return NextResponse.json({ ok: true, noted: true, ...(isDuplicate ? { deduped: true } : {}) });
    }

    // Il lead ha chiesto di parlare con una persona. Non è una transizione di
    // stato: il lead resta dov'è ed è un admin a decidere a chi darlo. Va agli
    // admin e non al GDO assegnato per decisione del PO — su un lead ridato il
    // GDO potrebbe non essere quello giusto a cui affidarlo. Se il lead è già
    // `APPOINTMENT` la richiesta va anche alle Conferme attive: sono loro che lo
    // richiamano il giorno prima dell'appuntamento, quindi sono loro a doverlo
    // sapere subito.
    if (typedOutcome === 'CONTATTO_UMANO') {
        const text = (note ?? '').trim();
        if (!text) {
            return NextResponse.json({ error: 'bad_request', detail: 'note richiesta per esito CONTATTO_UMANO' }, { status: 400 });
        }

        // Il fornitore non manda un CONTATTO_UMANO isolato: finché il lead continua a
        // scrivere, il bot rivaluta e riemette lo stesso esito a ogni messaggio,
        // riformulando il motivo con parole diverse — non sono retry, sono rivalutazioni.
        // L'evento va scritto a ogni chiamata (ogni riformulazione resta leggibile in
        // timeline, come per NOTA), ma la notifica no: senza soppressione, tre
        // riemissioni in pochi minuti riempiono la campanella di OGNI admin attivo per
        // un solo lead — il modo più rapido per insegnare a un admin a ignorarla, cioè
        // il problema che questa feature doveva chiudere. Finestra di 24h e non i 15
        // min di NOTA DI PROPOSITO: qui non si raggruppa una raffica di re-invii, si
        // copre il tempo entro cui un admin prende in carico la richiesta. Se il lead
        // richiede di essere richiamato la settimana dopo è una richiesta nuova e deve
        // suonare di nuovo — non allineare questa finestra a quella di NOTA.
        const NOTIFY_SUPPRESS_WINDOW_MS = 24 * 60 * 60 * 1000;
        const [recentRequest] = await db.select({ id: leadEvents.id })
            .from(leadEvents)
            .where(and(
                eq(leadEvents.leadId, leadId),
                eq(leadEvents.eventType, 'BOT_CONTACT_REQUEST'),
                gte(leadEvents.timestamp, new Date(Date.now() - NOTIFY_SUPPRESS_WINDOW_MS)),
            ))
            .orderBy(desc(leadEvents.timestamp))
            .limit(1);
        const notifySuppressed = !!recentRequest;

        const category = normalizeContactCategory(body.motivo);
        const leadInfo = (body.info && typeof body.info === 'object') ? body.info : null;

        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'BOT_CONTACT_REQUEST',
            userId: actorUserId,
            timestamp: new Date(),
            // `botOwned: false` = richiesta accettata pur senza prova che il bot
            // avesse quel lead in carico. Non cambia niente per chi la lavora, ma
            // se un giorno la coda si riempisse di richieste su lead altrui, è da
            // qui che si vede senza dover reinterrogare gli eventi.
            metadata: { note: text, category, info: leadInfo, botOwned: leadWasBotOwned },
            companyId: 'fenice',
        });

        // La coda operativa. L'evento sopra è audit e resta uno per riemissione;
        // qui invece deve esserci UNA riga per lead in attesa, altrimenti un lead
        // che scrive cinque volte occupa cinque posti nella lista dell'admin.
        // Finché la richiesta è `pending` si aggiorna quella: il motivo più
        // recente è il più informato (il bot riformula man mano che il lead
        // spiega). Una richiesta già gestita non si riapre: se il lead torna a
        // chiedere dopo giorni è una richiesta NUOVA e deve tornare in cima.
        const [openRequest] = await db.select({ id: botContactRequests.id, updatesCount: botContactRequests.updatesCount })
            .from(botContactRequests)
            .where(and(
                eq(botContactRequests.leadId, leadId),
                eq(botContactRequests.status, 'pending'),
            ))
            .orderBy(desc(botContactRequests.createdAt))
            .limit(1);

        if (openRequest) {
            await db.update(botContactRequests)
                .set({
                    reason: text,
                    category,
                    ...(leadInfo ? { leadInfo } : {}),
                    updatesCount: openRequest.updatesCount + 1,
                    updatedAt: new Date(),
                })
                .where(eq(botContactRequests.id, openRequest.id));
        } else {
            await db.insert(botContactRequests).values({
                id: crypto.randomUUID(),
                leadId,
                companyId: 'fenice',
                category,
                reason: text,
                leadInfo,
                status: 'pending',
            });
        }

        if (!notifySuppressed) {
            const admins = await db.select({ id: users.id }).from(users).where(and(
                eq(users.companyId, 'fenice'),
                eq(users.role, 'ADMIN'),
                eq(users.isActive, true),
            ));
            // Sul lead appuntato la richiesta riguarda anche le Conferme: sono
            // loro a richiamarlo il giorno prima. Stessa selezione del blocco NOTA.
            const confermeUsers = lead.status === 'APPOINTMENT'
                ? await db.select({ id: users.id }).from(users).where(and(
                    eq(users.companyId, 'fenice'),
                    eq(users.role, 'CONFERME'),
                    eq(users.isActive, true),
                    eq(users.isTest, false),
                ))
                : [];
            const recipients = [...admins, ...confermeUsers];
            if (recipients.length > 0) {
                const now = new Date();
                await db.insert(notifications).values(recipients.map(u => ({
                    id: crypto.randomUUID(),
                    recipientUserId: u.id,
                    type: 'bot_contatto_umano',
                    title: '☎️ Il lead vuole essere richiamato',
                    body: `${lead.name}: ${text.length > 200 ? text.slice(0, 200) + '…' : text}`,
                    metadata: { leadId },
                    status: 'unread',
                    createdAt: now,
                    companyId: 'fenice',
                }))).catch((e) => console.error('[bot-fissatore] CONTATTO_UMANO notify err', e));
            }
        }

        return NextResponse.json({ ok: true, noted: true, ...(notifySuppressed ? { notifySuppressed: true } : {}) });
    }

    // Ritorno al pool umano: il bot non ha convertito ma non c'è obiezione ferrea
    // (mai risposto / chat interrotta) → riassegna a un GDO umano via round-robin AC.
    // Il lead riparte come nuovo (status=NEW, callCount=0). updateLeadOutcome NON è
    // coinvolto: i flussi dei GDO umani restano intatti.
    if (typedOutcome === 'NON_RISPOSTO' || typedOutcome === 'INTERROTTO') {
        // Lead del lancio Web Developer AI ancora al bot (spec §4.6): niente round
        // robin, torna nel pool di /import e da lì gli admin lo distribuiscono ai GDO.
        // Un lead del lancio già passato a un GDO umano non arriva qui: il blocco di
        // autorizzazione sopra risponde 403 a questi due esiti sui lead non del bot.
        if (lead.launchBucket === LANCIO_WEBDEV_BUCKET && assigneeIsBot) {
            const motivo = motivoRestituzioneDaNota(note, typedOutcome);
            const r = await returnLancioLeadToPool({
                leadId, motivo, outcome: typedOutcome, botUserId: actorUserId, botNote: note ?? null, assigneeIsBot,
            });
            if (!r.returned) return NextResponse.json({ ok: true, returnedToPool: false, skipped: r.note });
            return NextResponse.json({ ok: true, returnedToPool: true, motivo });
        }

        const reason = typedOutcome === 'NON_RISPOSTO' ? 'mai_risposto' : 'chat_interrotta';
        const r = await reassignBotLeadToHumanPool(leadId, reason, actorUserId, note, {
            letto: typedOutcome === 'NON_RISPOSTO' ? lettoDalCorpo(body.letto) : null,
        });
        // Un 2xx che dice "reassigned: null" e basta è indistinguibile da un
        // successo: il fornitore deve poter leggere DENTRO la risposta che la
        // riassegnazione non è stata applicata, e perché.
        // `parcheggiato` (PO 19/10) e `no_eligible_gdo` sono restituzioni riuscite: il lead e' uscito dal bot.
        if (r.assignedToId === null && 'note' in r && r.note !== 'no_eligible_gdo' && r.note !== 'parcheggiato') {
            return NextResponse.json({ ok: true, reassigned: null, skipped: r.note });
        }
        return NextResponse.json({ ok: true, reassigned: r.assignedToId });
    }

    // Appuntamento su un lead che il bot ci aveva restituito: lo riprende. Guardia
    // ripetuta con `leadWasWorkedByBot` (già verificata sopra, che qui avrebbe già
    // fatto uscire con 403): un'agenda solo recapitata non basta a giustificare la
    // riassegnazione, l'invariante deve leggersi qui senza risalire al blocco di auth.
    // La riassegnazione va PRIMA di updateLeadOutcome, così l'appuntamento è
    // attribuito al bot — che è già escluso dai KPI per GDO — e non al GDO che
    // non l'ha fissato. Decisione del PO: la ripresa è silenziosa, nessuna
    // notifica al GDO che lo perde — resta solo l'evento sotto come audit.
    //
    // ECCEZIONE `presentedAt`: NON si sposta la proprietà di un lead che ha già
    // prodotto storico. Ogni metrica per-GDO di questo codebase è calcolata live
    // sull'assegnatario ATTUALE (presenceCounting.ts conta le presenze per
    // `assignedToId` + `presentedAt` latchato; gdoPerformanceActions.ts costruisce
    // le tabelle manager filtrando `isActive && !isBot`) e il bot non ha riga in
    // quelle tabelle: spostare l'assegnatario non trasferisce i numeri al bot, li
    // fa SPARIRE. Su un lead con `presentedAt` valorizzato significherebbe
    // cancellare a posteriori una presenza da un ciclo bonus già chiuso e pagato
    // (biweeklyBonusActions ricalcola i cicli storici a ogni render) e togliere
    // dal fatturato del GDO un `closeAmountEur` già riconciliato a mano sullo
    // Sheet — una discrepanza che salta fuori settimane dopo senza spiegazione.
    // L'appuntamento si accetta comunque (perderlo contraddice tutta la feature):
    // resta accreditato al GDO umano che tiene il lead. È la distorsione più
    // piccola — un conteggio in avanti attribuito a un umano, invece della
    // riscrittura di un mese già chiuso. NON semplificare via questa condizione.
    const leadHasHistory = lead.presentedAt !== null;
    let reassignedFromOwnerId: string | null = null;
    // Separato da `reassignedFromOwnerId`: quel campo è nullable perché il
    // precedente assegnatario può legittimamente essere null (lead scaduto senza
    // GDO eleggibile), quindi la sua truthiness da sola non basta a distinguere
    // "nessuna riassegnazione avvenuta" da "riassegnazione avvenuta da un lead
    // senza owner". Il rollback deve pilotarsi su questo flag, non su quel valore.
    let didReassign = false;
    // ECCEZIONE pipeline autonoma venditore: sui lead della sua pipeline il bot
    // resta postino, come già fa su quelli dei GDO. Un "ridato dal bot" appena
    // spostato al venditore soddisfa tutte e quattro le condizioni qui sopra
    // finché non se lo fissa lui: senza questa guardia il primo APPUNTAMENTO
    // del bot se lo riprenderebbe, sparendo dalla board del venditore senza una
    // notifica e assottigliando in silenzio il campione del test.
    // La config si legge solo dentro questo ramo, che è già raro: l'esito
    // normale del bot non paga nessuna query in più.
    let leadIsInSalesPipeline = false;
    if (typedOutcome === 'APPUNTAMENTO' && !assigneeIsBot && leadWasWorkedByBot && !leadHasHistory) {
        const salesCfg = await readSalesPipelineConfig();
        leadIsInSalesPipeline = salesCfg.enabled
            && !!salesCfg.salesUserId
            && lead.assignedToId === salesCfg.salesUserId;
    }
    if (typedOutcome === 'APPUNTAMENTO' && !assigneeIsBot && leadWasWorkedByBot && !leadHasHistory && !leadIsInSalesPipeline) {
        const previousOwnerId = lead.assignedToId;

        await db.update(leads)
            .set({ assignedToId: actorUserId })
            .where(and(eq(leads.id, leadId), eq(leads.companyId, 'fenice')));
        reassignedFromOwnerId = previousOwnerId;
        didReassign = true;

        await db.insert(leadEvents).values({
            id: crypto.randomUUID(),
            leadId,
            eventType: 'REASSIGNED_TO_BOT',
            userId: actorUserId,
            timestamp: new Date(),
            metadata: { fromUserId: previousOwnerId, reason: 'appuntamento_dal_bot' },
            companyId: 'fenice',
        }).catch((e) => console.error('[bot-fissatore] REASSIGNED_TO_BOT event err', e));
    }

    // Transizione di stato via riuso totale di updateLeadOutcome (handoff Conferme,
    // call log, marketing webhook). serviceCtx bypassa sessione/tenant e spegne la gamification.
    // Il periodo indicativo vive nella nota del richiamo: è quello che il GDO
    // legge in pipeline quando decide quando riprenderlo in mano.
    const outcomeNote = (typedOutcome === 'RICHIAMO' && recallPeriod)
        ? [note?.trim(), `Richiamo indicativo: ${recallPeriod}`].filter(Boolean).join(' — ')
        : (note ?? '');

    const result = await updateLeadOutcome(
        leadId,
        typedOutcome,
        outcomeNote,
        date,
        undefined,            // userId (non usato: passiamo serviceCtx)
        discardReason,
        undefined,            // currentVersion (no optimistic lock dal bot)
        undefined,            // scriptCompleted
        { companyId: 'fenice', actorUserId, isBot: true },
    );

    if (!result || result.success !== true) {
        // L'esito non è passato (tipicamente CONCURRENCY_ERROR, che il retry orario
        // del bot sana) ma la riassegnazione è già committata: senza rollback il lead
        // resta parcheggiato sull'account bot, fuori dalla pipeline del GDO — e nessun
        // appuntamento esiste. Ripristino best-effort: se fallisce anche questo si
        // torna comunque 409, mai un 500.
        if (didReassign) {
            await db.update(leads)
                .set({ assignedToId: reassignedFromOwnerId })
                .where(and(eq(leads.id, leadId), eq(leads.companyId, 'fenice')))
                .catch((e) => console.error('[bot-fissatore] rollback riassegnazione fallito', e));
        }
        return NextResponse.json({ error: 'update_failed', detail: result?.error ?? 'unknown' }, { status: 409 });
    }

    return NextResponse.json({ ok: true });
}
