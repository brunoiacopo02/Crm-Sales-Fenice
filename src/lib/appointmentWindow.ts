/**
 * Finestra in cui un GDO puo' fissare un appuntamento (titolare 24/11/2026, giorni chiusi
 * 30/11/2026): i DUE giorni DISPONIBILI successivi a oggi. Domeniche e giorni chiusi
 * (`giorniChiusi.ts`) non contano: il 31/12 restano il 4 e il 5 gennaio. Nei giorni «solo
 * mattina» (24/12, 31/12) si fissa fino alle 13:00. Mai oggi, mai il passato.
 *
 * Tutto in giorni di calendario Europe/Rome ('YYYY-MM-DD'): non conta il fuso
 * del browser né UTC. Funzioni pure, usate sia dal client (campo data) sia
 * dal server (Server Action), che è il controllo che vale. I giorni chiusi si passano
 * da fuori (server: `leggiGiorniChiusi()`); senza, valgono quelli correnti del client/default.
 */
import { toRomeDateStr } from './dateUtils'
import {
    giorniChiusiCorrenti, giornoApertoDopo, isGiornoChiuso, isSoloMattina, oraInMattina, ULTIMA_ORA_MATTINA, type GiorniChiusi,
} from './giorniChiusi'

/** I due giorni ammessi ('YYYY-MM-DD' di Roma), dal più vicino al più lontano. */
export function giorniAmmessiAppuntamento(now: Date, gc: GiorniChiusi = giorniChiusiCorrenti()): [string, string] {
    const g1 = giornoApertoDopo(toRomeDateStr(now), gc)
    return [g1, giornoApertoDopo(g1, gc)]
}

/** Il giorno di Roma di `quando`: stringa 'YYYY-MM-DD[THH:MM]' (già ora di Roma) oppure istante. */
function giornoDi(quando: string | Date): string | null {
    if (typeof quando === 'string') {
        const m = /^(\d{4}-\d{2}-\d{2})/.exec(quando)
        return m ? m[1] : null
    }
    if (isNaN(quando.getTime())) return null
    return toRomeDateStr(quando)
}

/** Minuti dalla mezzanotte (Roma) di `quando`; null se la stringa non ha l'ora. */
function minutiDi(quando: string | Date): number | null {
    if (typeof quando === 'string') {
        const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(quando)
        return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null
    }
    const parti = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(quando)
    const h = parseInt(parti.find(p => p.type === 'hour')?.value ?? '0', 10) % 24
    return h * 60 + parseInt(parti.find(p => p.type === 'minute')?.value ?? '0', 10)
}

export function appuntamentoAmmesso(quando: string | Date, now: Date, gc: GiorniChiusi = giorniChiusiCorrenti()): boolean {
    const giorno = giornoDi(quando)
    if (!giorno || !giorniAmmessiAppuntamento(now, gc).includes(giorno)) return false
    if (isSoloMattina(giorno, gc)) {
        const minuti = minutiDi(quando)
        // Senza ora (solo il giorno) non c'è nulla da rifiutare sull'ora.
        return minuti === null || oraInMattina(minuti)
    }
    return true
}

/** 'mercoledì 25/11' */
export function etichettaGiornoAppuntamento(giorno: string): string {
    const [y, m, d] = giorno.split('-').map(Number)
    const nome = new Intl.DateTimeFormat('it-IT', { timeZone: 'UTC', weekday: 'long' })
        .format(new Date(Date.UTC(y, m - 1, d, 12)))
    return `${nome} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`
}

/** ' 24/12: solo la mattina...' per i giorni solo mattina fra quelli ammessi, altrimenti ''. */
export function notaSoloMattina(giorni: readonly string[], gc: GiorniChiusi = giorniChiusiCorrenti()): string {
    return giorni.filter(g => isSoloMattina(g, gc)).map(g => ` ${etichettaGiornoAppuntamento(g)}: solo la mattina, ultima call alle ${ULTIMA_ORA_MATTINA}:00.`).join('')
}

export function messaggioFinestraAppuntamento(now: Date, gc: GiorniChiusi = giorniChiusiCorrenti()): string {
    const [a, b] = giorniAmmessiAppuntamento(now, gc)
    const nota = notaSoloMattina([a, b], gc)
    return `L'appuntamento si può fissare solo per ${etichettaGiornoAppuntamento(a)} o ${etichettaGiornoAppuntamento(b)}.${nota}`
}

export function controllaAppuntamentoGdo(
    quando: string | Date | null | undefined,
    now: Date,
    gc: GiorniChiusi = giorniChiusiCorrenti(),
): { ok: true } | { ok: false; error: string } {
    const giorno = quando ? giornoDi(quando) : null
    if (!quando || !giorno) return { ok: false, error: "Data dell'appuntamento non valida." }
    if (appuntamentoAmmesso(quando, now, gc)) return { ok: true }
    if (isSoloMattina(giorno, gc) && giorniAmmessiAppuntamento(now, gc).includes(giorno)) {
        return { ok: false, error: `${etichettaGiornoAppuntamento(giorno)} si fissa solo la mattina: l'ultima call è alle ${ULTIMA_ORA_MATTINA}:00.` }
    }
    if (isGiornoChiuso(giorno, gc)) {
        const [a, b] = giorniAmmessiAppuntamento(now, gc)
        const [, m, d] = giorno.split('-').map(Number)
        return { ok: false, error: `Il ${d}/${m} è festivo: fissa ${etichettaGiornoAppuntamento(a)} o ${etichettaGiornoAppuntamento(b)}.` }
    }
    return { ok: false, error: messaggioFinestraAppuntamento(now, gc) }
}
