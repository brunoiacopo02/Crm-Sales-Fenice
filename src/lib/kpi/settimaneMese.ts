import { monthBoundsRome, weekBoundsRome } from '../dateUtils'

/**
 * Settimane INTERE (lun-dom, Europe/Rome) che toccano il mese "YYYY-MM".
 *
 * Righe settimanali della Performance GDO (titolare 1/12/2026): la Week 1 di
 * dicembre 2026 va da lunedì 30/11 a domenica 6/12 e deve contare anche le
 * presenze del 30/11. Prima le settimane erano tagliate ai confini del mese
 * (Week 1 = 1-6/12), così il lunedì di novembre spariva.
 *
 * Contratto come il vecchio getMonthWeeks: start inclusivo (lunedì 00:00),
 * end inclusivo (ultimo istante della domenica). I totali del mese restano
 * sui confini del mese: per quelli c'è dentroIlMese.
 */
export function settimaneIntereDelMese(yearMonth: string): { name: string; start: Date; end: Date }[] {
    const { start: inizioMese, end: fineMese } = monthBoundsRome(yearMonth)
    const settimane: { name: string; start: Date; end: Date }[] = []
    let w = weekBoundsRome(inizioMese)
    while (w.start < fineMese) {
        settimane.push({ name: `Week ${settimane.length + 1}`, start: w.start, end: new Date(w.end.getTime() - 1) })
        w = weekBoundsRome(w.end)
    }
    return settimane
}

/** L'istante cade nel mese "YYYY-MM" (Europe/Rome, fine esclusiva). */
export function dentroIlMese(d: Date, yearMonth: string): boolean {
    const { start, end } = monthBoundsRome(yearMonth)
    return d >= start && d < end
}
