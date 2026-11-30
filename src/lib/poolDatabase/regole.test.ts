import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    BUCKET_POOL_3NR, BUCKET_POOL_SETTEMBRE, DISTRIBUZIONE_INIZIALE, DISTRIBUZIONE_SPENTA, RICARICA_INIZIALE, RICARICA_SPENTA,
    chiaveTelefono, deveRicaricare, esclusioniExtraPerMese, etichettaPoolPerGdo, parseDistribuzione, parseRicarica,
    TURNO_GDO, nelTurno, passoContatore, pescaCompensata, pianoPool3nr, type SchedaScartata3nr,
} from './regole'
import { funnelLeggibile, funnelPerGdo } from '@/lib/diretta/funnel'

test('chiaveTelefono: stessa forma del sync dei pool (senza +39)', () => {
    assert.equal(chiaveTelefono('+39 333 123 4567'), '3331234567')
    assert.equal(chiaveTelefono('3331234567'), '3331234567')
    assert.equal(chiaveTelefono('0039 333-1234567'), '3331234567')
    assert.equal(chiaveTelefono('393331234567'), '3331234567')
    assert.equal(chiaveTelefono('+41 79 123 45 67'), '+41791234567')
    assert.equal(chiaveTelefono('  '), null)
    assert.equal(chiaveTelefono(null), null)
})

test('esclusioni in più: solo settembre 2026, lista 132 e 3NR di ottobre; gli altri mesi come sempre', () => {
    const set = esclusioniExtraPerMese('2026-09')
    assert.deepEqual(set?.liste, [{ id: '132', nomeAtteso: 'lancio web developer ai' }])
    assert.equal(set?.scartati3nrDelMese, '2026-10')
    assert.equal(esclusioniExtraPerMese('2026-08'), null)
    assert.equal(esclusioniExtraPerMese('2026-10'), null)
    assert.equal(esclusioniExtraPerMese('2025-09'), null)
})

test('etichetta del Pool 2 per i GDO, funnel invariato per gli altri', () => {
    assert.equal(etichettaPoolPerGdo(BUCKET_POOL_3NR), 'Database con app passato')
    assert.equal(etichettaPoolPerGdo(BUCKET_POOL_SETTEMBRE), null)
    assert.equal(etichettaPoolPerGdo(null), null)
    assert.equal(funnelLeggibile('Database', BUCKET_POOL_3NR), 'Database con app passato')
    assert.equal(funnelLeggibile('Database', BUCKET_POOL_SETTEMBRE), 'Database')
    assert.equal(funnelLeggibile('CORSO 10 ORE'), 'Corso 10 ore')
    assert.equal(funnelPerGdo('Database', BUCKET_POOL_3NR), 'Database con app passato')
    assert.equal(funnelPerGdo('JOB SIMULATOR', null), 'JOB SIMULATOR')
    assert.equal(funnelPerGdo(null, undefined), null)
})

const s = (id: string, phone: string, giorno: number, extra: Partial<SchedaScartata3nr> = {}): SchedaScartata3nr => ({
    id, name: `Nome ${id}`, phone, email: null, acContactId: null, salespersonOutcome: null, isTest: false,
    companyId: 'fenice', scartatoIl: new Date(Date.UTC(2026, 9, giorno, 10)), ...extra,
})

test('Pool 2: una scheda per telefono, salta Chiuso, prova, senza telefono; FIFO per data di scarto', () => {
    const piano = pianoPool3nr([
        s('a', '3331111111', 20),
        s('b', '+39 333 1111111', 25, { acContactId: '77', email: 'b@x.it' }), // stesso telefono di a, più recente
        s('c', '3332222222', 5, { salespersonOutcome: 'Chiuso' }),
        s('d', '3333333333', 3, { isTest: true }),
        s('e', '', 4),
        s('f', '3334444444', 2, { companyId: 'altra' }),
        s('g', '3335555555', 10),
    ], { chiavi: new Set(), acContactIds: new Set() })
    assert.deepEqual(piano.saltateChiuso, ['c'])
    assert.deepEqual(piano.saltateProva.sort(), ['d', 'f'])
    assert.deepEqual(piano.saltateSenzaTelefono, ['e'])
    assert.equal(piano.nuove.length, 2)
    // FIFO: g (scartato il 10) prima del gruppo a/b (scartato il 25)
    assert.equal(piano.nuove[0].schedaVecchiaId, 'g')
    const ab = piano.nuove[1]
    assert.equal(ab.schedaVecchiaId, 'b')
    assert.deepEqual(ab.schedeVecchie, ['b', 'a'])
    assert.equal(ab.acContactId, '77')
    assert.equal(ab.email, 'b@x.it')
    assert.equal(ab.name, 'Nome b')
    // Telefono nella forma normalizzata, come il Pool 1.
    assert.equal(ab.phone, '3331111111')
})

test('Pool 2: idempotente, telefoni e contatti AC già nel bucket non si ricreano', () => {
    const schede = [s('a', '3331111111', 1), s('b', '3332222222', 2, { acContactId: '9' }), s('c', '3336666666', 3)]
    const piano = pianoPool3nr(schede, { chiavi: new Set(['3331111111']), acContactIds: new Set(['9']) })
    assert.equal(piano.giaNelPool, 2)
    assert.deepEqual(piano.nuove.map(n => n.schedaVecchiaId), ['c'])
    const di_nuovo = pianoPool3nr(schede, { chiavi: new Set(['3331111111', '3332222222', '3336666666']), acContactIds: new Set(['9']) })
    assert.equal(di_nuovo.nuove.length, 0)
})

test('Pool 2: due telefoni con lo stesso contatto AC, il secondo resta senza (indice unico nel bucket)', () => {
    const piano = pianoPool3nr([s('a', '3331111111', 1, { acContactId: '5' }), s('b', '3332222222', 2, { acContactId: '5' })],
        { chiavi: new Set(), acContactIds: new Set() })
    assert.equal(piano.nuove.length, 2)
    assert.deepEqual(piano.nuove.map(n => n.acContactId).sort(), ['5', null].sort())
})

test('distribuzione: valori iniziali, compensa di default, valori sbagliati = spenta', () => {
    assert.deepEqual(parseDistribuzione(JSON.stringify(DISTRIBUZIONE_INIZIALE)), DISTRIBUZIONE_INIZIALE)
    const senzaCompensa = parseDistribuzione('{"attivo":true,"ogni":7,"pool":[{"bucket":"DB_2026_09","n":2}]}')
    assert.deepEqual(senzaCompensa, { attivo: true, ogni: 7, pool: [{ bucket: 'DB_2026_09', n: 2 }], compensa: true })
    assert.equal(parseDistribuzione('{"attivo":true,"ogni":3,"pool":[],"compensa":false}').compensa, false)
    assert.deepEqual(parseDistribuzione(null), DISTRIBUZIONE_SPENTA)
    assert.deepEqual(parseDistribuzione('non json'), DISTRIBUZIONE_SPENTA)
    assert.deepEqual(parseDistribuzione('{"attivo":true,"ogni":0,"pool":[]}'), DISTRIBUZIONE_SPENTA)
    // Mai un bucket che non sia di un pool database (es. il lancio).
    assert.deepEqual(parseDistribuzione('{"attivo":true,"ogni":3,"pool":[{"bucket":"LANCIO_WEBDEV_2026","n":1}]}'), DISTRIBUZIONE_SPENTA)
    assert.deepEqual(parseDistribuzione('{"attivo":true,"ogni":3,"pool":[{"bucket":"DB_2026_09","n":1},{"bucket":"DB_2026_09","n":1}]}'), DISTRIBUZIONE_SPENTA)
    assert.equal(parseDistribuzione('{"attivo":"si","ogni":3,"pool":[]}').attivo, false)
})

test('contatore: scatta al 3° ridato e riparte; abbassare `ogni` fa scattare al successivo', () => {
    let c = 0
    const scatti: boolean[] = []
    for (let i = 0; i < 7; i++) { const p = passoContatore(c, 3); c = p.nuovo; scatti.push(p.scatta) }
    assert.deepEqual(scatti, [false, false, true, false, false, true, false])
    assert.deepEqual(passoContatore(5, 3), { nuovo: 0, scatta: true })
    assert.deepEqual(passoContatore(0, 1), { nuovo: 0, scatta: true })
    assert.deepEqual(passoContatore(2, 7), { nuovo: 3, scatta: false })
})

test('ricarica: valori iniziali 10 + 10, soglia 5, intervallo 10 minuti; valori sbagliati = spenta', () => {
    const r = parseRicarica(JSON.stringify(RICARICA_INIZIALE))
    assert.deepEqual(r, RICARICA_INIZIALE)
    assert.deepEqual(r.pool, [{ bucket: 'DB_2026_09', n: 10 }, { bucket: 'DB_3NR_2026_10', n: 10 }])
    assert.equal(r.soglia, 5)
    assert.equal(r.compensa, true)
    assert.equal(r.intervalloMinuti, 10)
    // Esempio del titolare, senza intervallo: default 10.
    assert.deepEqual(parseRicarica('{"attivo":true,"soglia":5,"pool":[{"bucket":"DB_2026_09","n":10},{"bucket":"DB_3NR_2026_10","n":10}],"compensa":true}'), RICARICA_INIZIALE)
    assert.deepEqual(parseRicarica(null), RICARICA_SPENTA)
    assert.deepEqual(parseRicarica('{"attivo":true,"soglia":-1,"pool":[]}'), RICARICA_SPENTA)
    assert.deepEqual(parseRicarica('{"attivo":true,"pool":"DB_2026_09"}'), RICARICA_SPENTA)
})

test('deveRicaricare: soglia inclusa, intervallo minimo, spenta', () => {
    const ora = new Date('2026-12-01T15:00:00Z')
    const imp = RICARICA_INIZIALE
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 5, ultimaRicarica: null, ora }), true)
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 6, ultimaRicarica: null, ora }), false)
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 0, ultimaRicarica: new Date(ora.getTime() - 9 * 60_000), ora }), false)
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 0, ultimaRicarica: new Date(ora.getTime() - 10 * 60_000), ora }), true)
    assert.equal(deveRicaricare({ impostazione: RICARICA_SPENTA, daChiamare: 0, ultimaRicarica: null, ora }), false)
})

/** Pool finti: ogni bucket ha un certo numero di lead; la pesca li consuma. */
function poolFinti(disponibili: Record<string, number>, rotti: string[] = []) {
    const chiamate: Array<[string, number]> = []
    const pesca = async (bucket: string, n: number) => {
        chiamate.push([bucket, n])
        if (rotti.includes(bucket)) return [] // errore: chi pesca lo trasforma in [] e lo logga
        const k = Math.min(n, disponibili[bucket] ?? 0)
        disponibili[bucket] = (disponibili[bucket] ?? 0) - k
        return Array.from({ length: k }, (_, i) => `${bucket}#${i}`)
    }
    return { pesca, chiamate }
}
const conta = (r: Record<string, string[]>) => Object.fromEntries(Object.entries(r).map(([b, ids]) => [b, ids.length]))
const RIC = [{ bucket: 'P1', n: 10 }, { bucket: 'P2', n: 10 }]

test('compensazione: pool pieni → 10 + 10', async () => {
    const { pesca } = poolFinti({ P1: 100, P2: 100 })
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 10, P2: 10 })
})

test('compensazione: Pool 2 con 3 lead → 17 dal Pool 1, totale 20', async () => {
    const { pesca } = poolFinti({ P1: 100, P2: 3 })
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 17, P2: 3 })
})

test('compensazione: Pool 1 vuoto → 20 dal Pool 2', async () => {
    const { pesca } = poolFinti({ P1: 0, P2: 100 })
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 0, P2: 20 })
})

test('compensazione: tutti e due quasi vuoti → quello che c\'è, senza ripescare dai pool finiti', async () => {
    const { pesca, chiamate } = poolFinti({ P1: 4, P2: 6 })
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 4, P2: 6 })
    assert.equal(chiamate.length, 2)
})

test('compensazione: pool vuoti → 0, nessun errore', async () => {
    const { pesca } = poolFinti({})
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 0, P2: 0 })
})

test('compensazione: un pool in errore si compensa con l\'altro', async () => {
    const { pesca } = poolFinti({ P1: 100, P2: 100 }, ['P2'])
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 20, P2: 0 })
})

test('compensazione: secondo pool con meno del mancante → il resto resta scoperto', async () => {
    const { pesca } = poolFinti({ P1: 12, P2: 2 })
    assert.deepEqual(conta(await pescaCompensata(RIC, true, pesca)), { P1: 12, P2: 2 })
})

test('distribuzione 3 → 5: un pool vuoto, il lead che manca si prende dall\'altro', async () => {
    const DIS = [{ bucket: 'P1', n: 1 }, { bucket: 'P2', n: 1 }]
    assert.deepEqual(conta(await pescaCompensata(DIS, true, poolFinti({ P1: 50, P2: 0 }).pesca)), { P1: 2, P2: 0 })
    assert.deepEqual(conta(await pescaCompensata(DIS, true, poolFinti({ P1: 0, P2: 50 }).pesca)), { P1: 0, P2: 2 })
    assert.deepEqual(conta(await pescaCompensata(DIS, false, poolFinti({ P1: 0, P2: 50 }).pesca)), { P1: 0, P2: 1 })
})

test('turno GDO: lun-ven 13:30-20:00, sabato 10:00-16:30, ora di Roma, ora legale compresa', () => {
    const fuori = (iso: string) => assert.equal(nelTurno(TURNO_GDO, new Date(iso)), false, iso)
    const dentro = (iso: string) => assert.equal(nelTurno(TURNO_GDO, new Date(iso)), true, iso)
    // Martedì 1/12/2026 (ora solare, UTC+1)
    fuori('2026-12-01T12:29:00Z')  // 13:29
    dentro('2026-12-01T12:30:00Z') // 13:30
    dentro('2026-12-01T18:59:00Z') // 19:59
    fuori('2026-12-01T19:00:00Z')  // 20:00
    // Lunedì 30/11: 13:00 fuori, 14:00 dentro
    fuori('2026-11-30T12:00:00Z')
    dentro('2026-11-30T13:00:00Z')
    // Sabato 5/12: 10:00-16:30
    fuori('2026-12-05T08:59:00Z')  // 09:59
    dentro('2026-12-05T09:00:00Z') // 10:00
    dentro('2026-12-05T09:30:00Z') // 10:30
    dentro('2026-12-05T15:29:00Z') // 16:29
    fuori('2026-12-05T15:30:00Z')  // 16:30
    fuori('2026-12-05T16:00:00Z')  // 17:00
    // Il sabato non eredita l'orario feriale: 18:00 fuori
    fuori('2026-12-05T17:00:00Z')
    // Domenica 6/12 mai
    fuori('2026-12-06T10:00:00Z')
    fuori('2026-12-06T15:00:00Z')
    // Giugno (ora legale, UTC+2): martedì 13:30 Roma = 11:30 UTC; sabato 10:00 Roma = 08:00 UTC
    dentro('2026-06-02T11:30:00Z')
    fuori('2026-06-02T11:29:00Z')
    dentro('2026-06-06T08:00:00Z')
    fuori('2026-06-06T07:59:00Z')
    fuori('2026-06-06T14:30:00Z')  // 16:30
    // Cambio ora legale: sabato 28/3/2026 ancora solare (UTC+1), sabato 4/4 legale (UTC+2)
    dentro('2026-03-28T09:00:00Z') // 10:00 CET
    fuori('2026-03-28T08:59:00Z')
    dentro('2026-10-24T08:00:00Z') // sabato 24/10 ancora legale: 10:00 CEST
    fuori('2026-10-24T07:59:00Z')
    dentro('2026-10-31T09:00:00Z') // sabato 31/10 solare dal 25/10: 10:00 CET
    fuori('2026-10-31T08:59:00Z')
})

test('turno: formato vecchio a finestra sola ancora valido', () => {
    const r = parseRicarica('{"attivo":true,"pool":[{"bucket":"DB_2026_09","n":10}],"turno":{"giorni":[1,2,3,4,5],"da":"13:30","a":"20:00"}}')
    assert.equal(r.attivo, true)
    assert.deepEqual(r.turno, [{ giorni: [1, 2, 3, 4, 5], da: '13:30', a: '20:00' }])
    assert.equal(nelTurno(r.turno, new Date('2026-12-05T10:00:00Z')), false) // sabato 11:00: nel vecchio formato non c'è
    const n = parseRicarica(JSON.stringify({ attivo: true, pool: [{ bucket: 'DB_2026_09', n: 10 }], turno: TURNO_GDO }))
    assert.deepEqual(n.turno, TURNO_GDO)
    assert.equal(parseRicarica('{"attivo":true,"pool":[],"turno":[]}').attivo, false)
    assert.equal(parseRicarica('{"attivo":true,"pool":[],"turno":[{"giorni":[6],"da":"10:00","a":"16:30"},{"giorni":[9],"da":"10:00","a":"16:30"}]}').attivo, false)
})

test('ricarica: turno da impostazione, default lun-ven 13:30-20:00 + sab 10:00-16:30, turno sbagliato = spenta', () => {
    assert.deepEqual(parseRicarica('{"attivo":true,"pool":[{"bucket":"DB_2026_09","n":10}]}').turno, TURNO_GDO)
    const t = parseRicarica('{"attivo":true,"pool":[{"bucket":"DB_2026_09","n":10}],"turno":{"giorni":[1,2,3,4,5],"da":"09:00","a":"18:00"}}')
    assert.deepEqual(t.turno, [{ giorni: [1, 2, 3, 4, 5], da: '09:00', a: '18:00' }])
    assert.equal(t.attivo, true)
    assert.equal(parseRicarica('{"attivo":true,"pool":[],"turno":{"giorni":[8],"da":"09:00","a":"18:00"}}').attivo, false)
    assert.equal(parseRicarica('{"attivo":true,"pool":[],"turno":{"giorni":[1],"da":"20:00","a":"13:30"}}').attivo, false)
    assert.equal(parseRicarica('{"attivo":true,"pool":[],"turno":{"giorni":[1],"da":"9:00","a":"18:00"}}').attivo, false)
})

test('deveRicaricare: fuori turno mai, anche a zero lead', () => {
    const imp = RICARICA_INIZIALE
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 0, ultimaRicarica: null, ora: new Date('2026-12-01T10:00:00Z') }), false) // 11:00
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 0, ultimaRicarica: null, ora: new Date('2026-12-06T15:00:00Z') }), false) // domenica
    assert.equal(deveRicaricare({ impostazione: imp, daChiamare: 0, ultimaRicarica: null, ora: new Date('2026-12-07T15:00:00Z') }), true)  // lunedì 16:00
})
