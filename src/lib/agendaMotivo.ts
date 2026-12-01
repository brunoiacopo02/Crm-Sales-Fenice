// Perché l'invio dell'agenda è fallito, quando il fornitore lo sa con certezza
// (contratto bot v1.12, campo `motivo` di /api/send-agenda). Modulo puro: lo
// usano sia il server (agendaBot, server action) sia il modale del GDO.

/** Unico motivo noto oggi: Twilio 63024, il numero non ha WhatsApp. */
export type AgendaMotivo = 'numero_senza_whatsapp'

const MOTIVI_NOTI: readonly string[] = ['numero_senza_whatsapp']

/** Il motivo dalla risposta del fornitore; qualunque altro valore vale "nessun motivo". */
export function motivoAgenda(raw: unknown): AgendaMotivo | undefined {
    return typeof raw === 'string' && MOTIVI_NOTI.includes(raw) ? (raw as AgendaMotivo) : undefined
}

/**
 * Testo per il GDO. Regole UI: niente bot, niente codici tecnici. Il campo
 * citato è quello del modale ("WhatsApp su un altro numero?").
 */
export const MESSAGGIO_NUMERO_SENZA_WHATSAPP =
    'Questo numero non ha WhatsApp. Chiedi al lead un numero su cui ha WhatsApp, scrivilo nel campo "WhatsApp su un altro numero?" e invia di nuovo.'

/**
 * Due numeri scritti in modo diverso sono lo stesso WhatsApp? Confronta le cifre
 * senza prefisso internazionale italiano (+39 / 0039 / 39 davanti a 10 cifre).
 * Serve al reinvio su un altro numero (titolare 01/12/2026): con la consegna non
 * ancora confermata si può reinviare solo a un numero DIVERSO dal precedente.
 */
export function stessoNumeroWhatsapp(a: string | null | undefined, b: string | null | undefined): boolean {
    const norm = (v: string | null | undefined) => {
        let d = (v ?? '').replace(/\D/g, '').replace(/^00/, '')
        if (d.startsWith('39') && d.length >= 11) d = d.slice(2)
        return d
    }
    const x = norm(a)
    const y = norm(b)
    return x !== '' && x === y
}

/** Testo per il GDO quando prova a reinviare sullo stesso numero con la consegna in sospeso. */
export const MESSAGGIO_STESSO_NUMERO_IN_ATTESA =
    'La consegna dell\'agenda su questo numero non è ancora confermata: se la reinvii, il lead la riceve doppia. Se il lead ha WhatsApp su un altro numero, scrivilo nel campo "WhatsApp su un altro numero?".'
