/**
 * Lead che il bot NON prende (PO 29/10/2026).
 *
 * `/api/bot/intake` risponde 200 anche quando scarta, con `accettato:false` e un
 * `motivo` (contratto 29/08). Fino al 29/10 il push leggeva dal corpo solo
 * `duplicato`: lo scarto veniva scritto come `sent` e il lead restava sul bot per
 * sempre, senza chat e senza esito (fissi, numeri scritti male: 25 lead fermi
 * trovati il 29/10, dal 09/08).
 *
 * Ora: il lead va subito ai GDO del giro dei ridati, col motivo registrato; se il
 * numero non è chiamabile nemmeno a voce (+0000…, poche cifre) si chiude come
 * "numero non valido".
 *
 * Parte pura qui (testabile senza DB); la scrittura in `gestisciRifiutoBot`.
 */

/**
 * I motivi per cui il bot non ha preso il lead e il lead resterebbe fermo.
 * `chat_con_appuntamento` (contratto v1.16, PO 10/11/2026): il numero ha già una chat
 * con un APPUNTAMENTO del bot su un ALTRO lead. Il bot non può riaprirla per il lead
 * nuovo (APPUNTAMENTO terminale) e prima lo attaccava lì: il lead nuovo restava NEW sul
 * bot per sempre (Sara 1e6c1430, Massimiliano 62089433, tania 0fce48cb, 09-10/11).
 */
export const MOTIVO_CHAT_CON_APPUNTAMENTO = 'chat_con_appuntamento'
const MOTIVI_DA_RIDARE = new Set(['telefono_non_valido', 'arruolamento_fallito', MOTIVO_CHAT_CON_APPUNTAMENTO])

export type CorpoIntake = { accettato?: unknown; motivo?: unknown; dettaglio?: unknown; duplicato?: unknown; appuntamento?: unknown; leadIdAppuntamento?: unknown; aperturaBf?: unknown }

/**
 * `aperturaBf: 'richiesta'` (contratto v1.18, PO 12/11/2026: "Va fatta l'apertura se
 * l'appuntamento è stato preso prima che il lead arrivasse al bot, se no no"): solo con
 * `chat_con_appuntamento` su un lead Black Friday. Il bot ha deciso (bot `fenice-enroll.ts`
 * `aperturaBfConAppuntamentoDiAltroLead`) che l'appuntamento dell'altro lead era stato
 * fissato prima dell'arrivo di questo, quindi manda comunque l'apertura Black Friday su
 * WhatsApp. Per il CRM non cambia la strada (il lead va ai GDO), cambia solo la nota.
 */
export type RifiutoBot = { motivo: string; dettaglio?: string; appuntamento?: string; leadIdAppuntamento?: string; aperturaBf?: 'richiesta' }

/** Il corpo di una risposta 2xx dell'intake dice che il lead NON è stato preso? */
export function rifiutoDalCorpo(bodyText: string | null): RifiutoBot | null {
    if (!bodyText) return null
    let c: CorpoIntake
    try { c = JSON.parse(bodyText) as CorpoIntake } catch { return null }
    if (!c || c.accettato !== false || c.duplicato === true) return null
    return {
        motivo: typeof c.motivo === 'string' ? c.motivo : 'sconosciuto',
        // Il perche' preciso dei lead di database (es. `gia_aperta_dal_database`): lo legge il pool al bot.
        ...(typeof c.dettaglio === 'string' && c.dettaglio ? { dettaglio: c.dettaglio } : {}),
        ...(typeof c.appuntamento === 'string' && c.appuntamento ? { appuntamento: c.appuntamento } : {}),
        ...(typeof c.leadIdAppuntamento === 'string' && c.leadIdAppuntamento ? { leadIdAppuntamento: c.leadIdAppuntamento } : {}),
        // Solo il valore che conosciamo: qualunque altra cosa vale "nessuna apertura".
        ...(c.aperturaBf === 'richiesta' ? { aperturaBf: 'richiesta' as const } : {}),
    }
}

/**
 * Il rifiuto lascia il lead fermo sul bot? `apertura_non_partita` no: la chat
 * esiste e il bot la riprova da solo (cron riapri-mute).
 */
export function rifiutoDaRidare(motivo: string): boolean {
    return MOTIVI_DA_RIDARE.has(motivo)
}

/**
 * Numero che non si può chiamare nemmeno a voce: nessuna cifra utile, meno di 6
 * cifre dopo prefissi e zeri, oppure una sola cifra ripetuta (+000000000000000,
 * 3333333333). Un fisso (0xx…) o un numero scritto male ma completo (+0393…)
 * resta chiamabile: lo decide il GDO.
 */
export function numeroNonChiamabile(phone: string | null | undefined): boolean {
    const d = (phone ?? '').replace(/\D/g, '')
    if (!d) return true
    const utili = d.replace(/^0+/, '')
    if (utili.length < 6) return true
    if (/^(\d)\1+$/.test(d)) return true
    if (/^0000/.test(d)) return true
    return false
}

/** Nota che finisce nel ridato al GDO e nella timeline del lead. */
export function notaRifiuto(motivo: string, dettagli: { appuntamento?: string; aperturaBf?: 'richiesta' } = {}): string {
    if (motivo === MOTIVO_CHAT_CON_APPUNTAMENTO) {
        const ms = dettagli.appuntamento ? Date.parse(dettagli.appuntamento) : NaN
        const quando = Number.isNaN(ms) ? '' : ` (videocall del ${new Date(ms).toLocaleString('it-IT', {
            timeZone: 'Europe/Rome', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
        })})`
        // v1.18: il bot gli manda comunque l'apertura Black Friday (appuntamento preso prima
        // dell'arrivo del lead). Il GDO deve saperlo prima di chiamare.
        if (dettagli.aperturaBf === 'richiesta') {
            return `Doppione: questo numero ha già un appuntamento fissato su un altro lead${quando}. Il bot gli manda su WhatsApp solo il primo messaggio del Black Friday, la richiesta nuova non la lavora: chiamare a voce.`
        }
        return `Doppione: questo numero ha già un appuntamento fissato su un altro lead${quando}. La richiesta nuova non l'ha lavorata nessuno: chiamare a voce.`
    }
    return motivo === 'telefono_non_valido'
        ? 'Il bot non ha preso il lead: numero non raggiungibile su WhatsApp (fisso o scritto male). Chiamare a voce.'
        : `Il bot non ha preso il lead (${motivo}). Chiamare a voce.`
}
