import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUCKET_POOL_3NR, BUCKET_POOL_SETTEMBRE, dichiaraAttivo, parseRicarica } from './regole'
import { eseguiRicarica, type PortaRicarica, type StatoGdoRicarica } from './ricarica'

// L'impostazione com'è salvata in produzione il 30/11/2026 (appSettings.ricarica_pool_gdo, testo).
const IMPOSTAZIONE_PROD = '{"pool": [{"n": 10, "bucket": "DB_2026_09"}, {"n": 10, "bucket": "DB_3NR_2026_10"}], "turno": [{"a": "20:00", "da": "13:30", "giorni": [1, 2, 3, 4, 5]}, {"a": "16:30", "da": "10:00", "giorni": [6]}], "attivo": true, "soglia": 5, "compensa": true, "intervalloMinuti": 10}'

// Lunedì 30/11/2026 19:47 ora di Roma: Antony (105) a zero lead.
const LUNEDI_1947 = new Date('2026-11-30T18:47:00Z')

/** Magazzino finto: pool con N lead liberi, un GDO con i suoi lead da chiamare. */
function magazzino(p: { scortaAttiva: boolean; daChiamare: number; liberi: Record<string, number>; ultima?: Date | null; raw?: string }) {
    const pool: Record<string, string[]> = {}
    for (const [b, n] of Object.entries(p.liberi)) pool[b] = Array.from({ length: n }, (_, i) => `${b}-${i}`)
    const stato: StatoGdoRicarica = { scortaAttiva: p.scortaAttiva, ricaricaPoolUltimaAt: p.ultima ?? null }
    const gdo = { daChiamare: p.daChiamare, ricevuti: [] as string[], conteggiConRiserva: [] as boolean[] }
    const conta = async (riserva: boolean) => { gdo.conteggiConRiserva.push(riserva); return gdo.daChiamare }
    const porta: PortaRicarica = {
        impostazione: async () => parseRicarica(p.raw ?? IMPOSTAZIONE_PROD),
        gdo: async () => ({ ...stato }),
        conta,
        sottoLock: async (f) => f({
            gdo: async () => ({ ...stato }),
            conta,
            segnaRicarica: async (ora) => { stato.ricaricaPoolUltimaAt = ora },
            pesca: async (bucket, n) => {
                const presi = (pool[bucket] ?? []).splice(0, n)
                gdo.ricevuti.push(...presi)
                gdo.daChiamare += presi.length
                return presi
            },
        }),
    }
    return { porta, gdo, stato, pool }
}

test('caso del 30/11: riserva spenta, 0 lead, nel turno → 20 lead (10 + 10)', async () => {
    const m = magazzino({ scortaAttiva: false, daChiamare: 0, liberi: { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 373 } })
    // Come la board: conteggio già fatto (0).
    const e = await eseguiRicarica(m.porta, 0, LUNEDI_1947)
    assert.equal(e.motivo, 'fatta')
    assert.equal(e.ids.length, 20)
    assert.equal(e.perPool[BUCKET_POOL_SETTEMBRE].length, 10)
    assert.equal(e.perPool[BUCKET_POOL_3NR].length, 10)
    assert.equal(m.gdo.ricevuti.length, 20)
    assert.deepEqual(m.stato.ricaricaPoolUltimaAt, LUNEDI_1947)
    // Sotto lock si conta con la riserva spenta (tutti i mai chiamati).
    assert.deepEqual(m.gdo.conteggiConRiserva, [false])
})

test('stesso caso dopo un esito (conteggio dal DB): 20 lead', async () => {
    const m = magazzino({ scortaAttiva: false, daChiamare: 0, liberi: { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 373 } })
    const e = await eseguiRicarica(m.porta, null, LUNEDI_1947)
    assert.equal(e.ids.length, 20)
})

test('riserva accesa: stessa ricarica, conteggio sui soli visibili', async () => {
    const m = magazzino({ scortaAttiva: true, daChiamare: 3, liberi: { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 373 } })
    const e = await eseguiRicarica(m.porta, null, LUNEDI_1947)
    assert.equal(e.ids.length, 20)
    assert.deepEqual(m.gdo.conteggiConRiserva, [true, true])
})

test('una seconda lettura subito dopo non dà altri 20 lead', async () => {
    const m = magazzino({ scortaAttiva: false, daChiamare: 0, liberi: { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 373 } })
    await eseguiRicarica(m.porta, 0, LUNEDI_1947)
    m.gdo.daChiamare = 0
    const e = await eseguiRicarica(m.porta, 0, new Date(LUNEDI_1947.getTime() + 60_000))
    assert.equal(e.motivo, 'non_serve')
    assert.equal(m.gdo.ricevuti.length, 20)
})

test('Pool 2 quasi vuoto: la compensazione porta comunque a 20', async () => {
    const m = magazzino({ scortaAttiva: false, daChiamare: 0, liberi: { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 3 } })
    const e = await eseguiRicarica(m.porta, 0, LUNEDI_1947)
    assert.equal(e.ids.length, 20)
    assert.equal(e.perPool[BUCKET_POOL_3NR].length, 3)
})

test('sopra soglia, fuori turno o impostazione spenta: niente', async () => {
    const liberi = { [BUCKET_POOL_SETTEMBRE]: 8100, [BUCKET_POOL_3NR]: 373 }
    assert.equal((await eseguiRicarica(magazzino({ scortaAttiva: false, daChiamare: 6, liberi }).porta, 6, LUNEDI_1947)).motivo, 'sopra_soglia')
    // Lunedì 20:05 di Roma.
    assert.equal((await eseguiRicarica(magazzino({ scortaAttiva: false, daChiamare: 0, liberi }).porta, 0, new Date('2026-11-30T19:05:00Z'))).motivo, 'non_serve')
    const spenta = magazzino({ scortaAttiva: false, daChiamare: 0, liberi, raw: IMPOSTAZIONE_PROD.replace('"attivo": true', '"attivo": false') })
    assert.equal((await eseguiRicarica(spenta.porta, 0, LUNEDI_1947)).motivo, 'spenta')
})

test('impostazione accesa ma illeggibile: si riconosce per segnalarla nei log', () => {
    assert.equal(dichiaraAttivo(IMPOSTAZIONE_PROD), true)
    assert.equal(parseRicarica(IMPOSTAZIONE_PROD).attivo, true)
    const rotta = IMPOSTAZIONE_PROD.replace('"giorni": [6]', '"giorni": [9]')
    assert.equal(parseRicarica(rotta).attivo, false)
    assert.equal(dichiaraAttivo(rotta), true)
    assert.equal(dichiaraAttivo('{"attivo":false}'), false)
    assert.equal(dichiaraAttivo('non json'), false)
    assert.equal(dichiaraAttivo(null), false)
})
