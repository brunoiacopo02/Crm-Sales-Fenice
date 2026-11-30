// Ricarica dai pool database (titolare 30/11/2026): la sequenza delle decisioni,
// senza DB. Le letture e le scritture vere le passa assegnaPool.ts
// (ricaricaSeServe); i test passano un magazzino finto (ricarica.test.ts).
//
// La riserva (scortaAttiva) cambia SOLO come si contano i lead da chiamare:
// accesa o spenta, con `soglia` o meno lead la ricarica scatta lo stesso.

import { deveRicaricare, pescaCompensata, type ImpostazioneRicarica } from './regole'

export interface StatoGdoRicarica {
    scortaAttiva: boolean
    ricaricaPoolUltimaAt: Date | null
}

/** Quello che si fa sotto il lock consultivo del GDO (dentro la transazione). */
export interface OperazioniSottoLock {
    gdo(): Promise<StatoGdoRicarica | null>
    conta(riservaAccesa: boolean): Promise<number>
    segnaRicarica(ora: Date): Promise<void>
    pesca(bucket: string, n: number, daChiamarePrima: number): Promise<string[]>
}

export interface PortaRicarica {
    impostazione(): Promise<ImpostazioneRicarica>
    /** Il GDO può ricevere lead dei pool? null = no (fuori squadra o senza flag Ridati). */
    gdo(): Promise<StatoGdoRicarica | null>
    conta(riservaAccesa: boolean): Promise<number>
    sottoLock<T>(f: (op: OperazioniSottoLock) => Promise<T>): Promise<T>
}

export type MotivoRicarica = 'fatta' | 'spenta' | 'sopra_soglia' | 'fuori_squadra' | 'non_serve'

export interface EsitoRicarica {
    motivo: MotivoRicarica
    perPool: Record<string, string[]>
    ids: string[]
}

const nessuna = (motivo: MotivoRicarica): EsitoRicarica => ({ motivo, perPool: {}, ids: [] })

/**
 * Ricarica il GDO se serve. `daChiamareVisti` è il conteggio che il chiamante
 * ha già (la board), null se va contato (dopo un esito). Controllo veloce senza
 * lock, poi sotto lock si rilegge tutto (intervallo minimo e conteggio): due
 * letture insieme non danno 40 lead.
 */
export async function eseguiRicarica(porta: PortaRicarica, daChiamareVisti: number | null, ora: Date): Promise<EsitoRicarica> {
    const imp = await porta.impostazione()
    if (!imp.attivo || imp.pool.length === 0) return nessuna('spenta')
    if (daChiamareVisti !== null && daChiamareVisti > imp.soglia) return nessuna('sopra_soglia')
    const prima = await porta.gdo()
    if (!prima) return nessuna('fuori_squadra')
    const visti = daChiamareVisti ?? await porta.conta(prima.scortaAttiva)
    if (!deveRicaricare({ impostazione: imp, daChiamare: visti, ultimaRicarica: prima.ricaricaPoolUltimaAt, ora })) return nessuna('non_serve')

    return porta.sottoLock(async (op) => {
        const gdo = await op.gdo()
        if (!gdo) return nessuna('fuori_squadra')
        const daChiamare = await op.conta(gdo.scortaAttiva)
        if (!deveRicaricare({ impostazione: imp, daChiamare, ultimaRicarica: gdo.ricaricaPoolUltimaAt, ora })) return nessuna('non_serve')
        // L'ora si scrive anche se i pool sono vuoti: per `intervalloMinuti`
        // la board non riprova a ogni lettura.
        await op.segnaRicarica(ora)
        const perPool = await pescaCompensata(imp.pool, imp.compensa, (bucket, n) => op.pesca(bucket, n, daChiamare))
        return { motivo: 'fatta', perPool, ids: Object.values(perPool).flat() }
    })
}
