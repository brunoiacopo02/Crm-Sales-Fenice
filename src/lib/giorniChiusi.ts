/**
 * Giorni chiusi e mezze giornate (titolare 30/11/2026). Stessa forma di dato e stessa
 * definizione di mattina del bot (`lib/giorni-chiusi.ts` nel repo Software Messaggistica):
 * `app_settings.giorni_chiusi` = `{ chiusi: ['YYYY-MM-DD'], solo_mattina: ['YYYY-MM-DD'] }`.
 *
 * - `chiusi`: nessun appuntamento in tutto il giorno, nemmeno dai GDO. Si saltano come la
 *   domenica nel calcolo dei DUE giorni disponibili dopo oggi.
 * - `solo_mattina`: si fissa solo la mattina, cioe' gli slot 10, 11, 12 e 13: l'ultima
 *   call parte alle 13:00 (la fascia «la mattina» del bot).
 *
 * Modulo puro (niente DB): la lettura dall'impostazione sta in `giorniChiusiDb.ts`.
 * Tutto in giorni di calendario Europe/Rome ('YYYY-MM-DD').
 */

export const KEY_GIORNI_CHIUSI = 'giorni_chiusi'

export type GiorniChiusi = { chiusi: readonly string[]; solo_mattina: readonly string[] }

/** Vale se in `app_settings` la chiave manca o e' scritta male. Identico al default del bot. */
export const GIORNI_CHIUSI_DEFAULT: GiorniChiusi = {
    chiusi: ['2026-12-08', '2026-12-25', '2026-12-26', '2027-01-01', '2027-01-02', '2027-01-06'],
    solo_mattina: ['2026-12-24', '2026-12-31'],
}

/** Ultima ora (Roma) in cui parte una call nei giorni solo mattina: l'ultimo slot della mattina del bot (10-13). */
export const ULTIMA_ORA_MATTINA = 13

function isRealIsoDate(s: unknown): s is string {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
    const d = new Date(`${s}T12:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

function listaDate(v: unknown): string[] | null {
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) return null
    return v.every(isRealIsoDate) ? [...v] : null
}

/**
 * Il valore di `app_settings.giorni_chiusi`. `null` = scritto male (anche una sola data):
 * il chiamante tiene il default, perche' un errore di battitura non deve riaprire il 25/12.
 * Liste vuote valgono: e' il modo di spegnere la regola senza deploy.
 */
export function parseGiorniChiusi(raw: unknown): GiorniChiusi | null {
    const v = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown } catch { return null } })() : raw
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    if (!('chiusi' in o) && !('solo_mattina' in o)) return null
    const chiusi = listaDate(o.chiusi)
    const soloMattina = listaDate(o.solo_mattina)
    if (!chiusi || !soloMattina) return null
    return { chiusi, solo_mattina: soloMattina }
}

export const isGiornoChiuso = (iso: string, gc: GiorniChiusi = GIORNI_CHIUSI_DEFAULT): boolean => gc.chiusi.includes(iso)
/** Un giorno chiuso non e' anche «solo mattina»: chiuso vince. */
export const isSoloMattina = (iso: string, gc: GiorniChiusi = GIORNI_CHIUSI_DEFAULT): boolean =>
    !isGiornoChiuso(iso, gc) && gc.solo_mattina.includes(iso)

/** Domenica: non si lavora mai. `iso` e' un giorno di Roma. */
export const isDomenica = (iso: string): boolean => new Date(`${iso}T12:00:00Z`).getUTCDay() === 0

/** Il giorno e' aperto agli appuntamenti (ne' domenica ne' chiuso; solo mattina conta come aperto). */
export const isGiornoAperto = (iso: string, gc: GiorniChiusi = GIORNI_CHIUSI_DEFAULT): boolean =>
    !isDomenica(iso) && !isGiornoChiuso(iso, gc)

/** Primo giorno aperto dopo `iso` ('YYYY-MM-DD'): salta domeniche e giorni chiusi. */
export function giornoApertoDopo(iso: string, gc: GiorniChiusi = GIORNI_CHIUSI_DEFAULT): string {
    const [y, m, d] = iso.split('-').map(Number)
    // Mezzogiorno UTC: lontano da ogni mezzanotte, il giorno non slitta col fuso.
    const cur = new Date(Date.UTC(y, m - 1, d, 12))
    do {
        cur.setUTCDate(cur.getUTCDate() + 1)
    } while (!isGiornoAperto(cur.toISOString().slice(0, 10), gc))
    return cur.toISOString().slice(0, 10)
}

/** L'ora (minuti dalla mezzanotte) sta nella mattina consentita? Ultima call alle 13:00. */
export const oraInMattina = (minuti: number): boolean => minuti <= ULTIMA_ORA_MATTINA * 60

/** Le ore di appuntamento ('09'..'21') ammesse in quel giorno. */
export function oreAmmesseGiorno(iso: string, ore: readonly string[], gc: GiorniChiusi = GIORNI_CHIUSI_DEFAULT): string[] {
    return isSoloMattina(iso, gc) ? ore.filter(h => parseInt(h, 10) <= ULTIMA_ORA_MATTINA) : [...ore]
}

// Copia per il client: l'hook la riempie con la lettura del server, cosi' le funzioni
// sincrone (picker, controlli del form) la usano senza passarla ovunque.
let correnti: GiorniChiusi = GIORNI_CHIUSI_DEFAULT
export function giorniChiusiCorrenti(): GiorniChiusi { return correnti }
export function impostaGiorniChiusiCorrenti(gc: GiorniChiusi): void { correnti = gc }
