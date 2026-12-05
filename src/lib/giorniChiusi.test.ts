import { test } from 'node:test'
import assert from 'node:assert/strict'
import { giorniAmmessiAppuntamento, appuntamentoAmmesso, controllaAppuntamentoGdo } from './appointmentWindow'
import { GIORNI_CHIUSI_DEFAULT, parseGiorniChiusi, isDomenica, isGiornoChiuso } from './giorniChiusi'
import { giorniSpostamento, checkDataSpostamento } from './bot-fissatore/spostamentoGdo'

const gc = GIORNI_CHIUSI_DEFAULT
const A = (iso: string) => new Date(iso)

test('esempi del titolare: 31/12, 7/12, 23/12', () => {
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-31T10:00:00Z'), gc), ['2027-01-04', '2027-01-05'])
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-07T10:00:00Z'), gc), ['2026-12-09', '2026-12-10'])
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-23T10:00:00Z'), gc), ['2026-12-24', '2026-12-28'])
})

test('altri casi: 24/12 -> 28 e 29; 5/1 -> 7 e 8; 1/12 normale', () => {
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-24T10:00:00Z'), gc), ['2026-12-28', '2026-12-29'])
    assert.deepEqual(giorniAmmessiAppuntamento(A('2027-01-05T10:00:00Z'), gc), ['2027-01-07', '2027-01-08'])
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-01T10:00:00Z'), gc), ['2026-12-02', '2026-12-03'])
})

test('2/1 e` chiuso anche se sabato; 6/1 chiuso', () => {
    assert.equal(new Date('2027-01-02T12:00:00Z').getUTCDay(), 6)
    assert.ok(isGiornoChiuso('2027-01-02', gc) && isGiornoChiuso('2027-01-06', gc))
    assert.deepEqual(giorniAmmessiAppuntamento(A('2027-01-01T10:00:00Z'), gc), ['2027-01-04', '2027-01-05'])
})

test('il 24 alle 15 e` rifiutato con messaggio chiaro, alle 11 e 13:00 accettato, 13:30 no', () => {
    const now = A('2026-12-23T10:00:00Z')
    const tardi = controllaAppuntamentoGdo('2026-12-24T15:00', now, gc)
    assert.equal(tardi.ok, false)
    if (!tardi.ok) assert.match(tardi.error, /solo la mattina.*13:00/)
    assert.deepEqual(controllaAppuntamentoGdo('2026-12-24T11:00', now, gc), { ok: true })
    assert.deepEqual(controllaAppuntamentoGdo('2026-12-24T13:00', now, gc), { ok: true })
    assert.equal(appuntamentoAmmesso('2026-12-24T13:30', now, gc), false)
    // Come istante: 15:00 e 11:00 di Roma (CET, +1) il 24/12.
    assert.equal(appuntamentoAmmesso(A('2026-12-24T14:00:00Z'), now, gc), false)
    assert.equal(appuntamentoAmmesso(A('2026-12-24T10:00:00Z'), now, gc), true)
    // Il 28 invece vale tutto il giorno.
    assert.equal(appuntamentoAmmesso('2026-12-28T18:00', now, gc), true)
})

test('i giorni chiusi non si possono scegliere, anche se in mezzo', () => {
    const now = A('2026-12-23T10:00:00Z')
    for (const g of ['2026-12-25T11:00', '2026-12-26T11:00', '2026-12-27T11:00']) {
        assert.equal(appuntamentoAmmesso(g, now, gc), false, g)
    }
    assert.equal(appuntamentoAmmesso('2026-12-08T11:00', A('2026-12-07T10:00:00Z'), gc), false)
})

test('dall 1/12 al 10/1 nessuna domenica e nessun festivo proposto', () => {
    for (let t = Date.UTC(2026, 11, 1, 10); t <= Date.UTC(2027, 0, 10, 10); t += 24 * 3600 * 1000) {
        const now = new Date(t)
        for (const g of giorniAmmessiAppuntamento(now, gc)) {
            assert.equal(isDomenica(g), false, `${g} domenica (oggi ${now.toISOString()})`)
            assert.equal(isGiornoChiuso(g, gc), false, `${g} chiuso`)
        }
        for (const g of giorniSpostamento(now, gc)) {
            assert.equal(isDomenica(g), false, g)
            assert.equal(isGiornoChiuso(g, gc), false, g)
        }
    }
})

test('impostazione: lista vuota spegne, scritta male tiene il default', () => {
    assert.deepEqual(giorniAmmessiAppuntamento(A('2026-12-23T10:00:00Z'), { chiusi: [], solo_mattina: [] }), ['2026-12-24', '2026-12-25'])
    assert.deepEqual(parseGiorniChiusi('{"chiusi":["2026-12-25"],"solo_mattina":[]}'), { chiusi: ['2026-12-25'], solo_mattina: [] })
    assert.equal(parseGiorniChiusi('{"chiusi":["2026-13-45"]}'), null)
    assert.equal(parseGiorniChiusi('boh'), null)
})

test('spostamento: giorno chiuso e pomeriggio solo mattina rifiutati', () => {
    const now = A('2026-12-23T10:00:00Z')
    assert.deepEqual(giorniSpostamento(now, gc), ['2026-12-24', '2026-12-28', '2026-12-29'])
    const r = (iso: string) => checkDataSpostamento(A(iso), null, now, gc)
    assert.deepEqual(r('2026-12-25T10:00:00Z'), { ok: false, motivo: 'giorno_chiuso' })
    assert.deepEqual(r('2026-12-24T14:00:00Z'), { ok: false, motivo: 'solo_mattina' }) // 15:00 Roma
    assert.deepEqual(r('2026-12-24T10:00:00Z'), { ok: true }) // 11:00 Roma
    assert.deepEqual(r('2026-12-28T17:00:00Z'), { ok: true })
})

test('5/12: ammessi lunedi 7 e mercoledi 9, l\'8/12 festivo e` rifiutato con messaggio chiaro', () => {
    const now = A('2026-12-05T10:00:00Z')
    assert.deepEqual(giorniAmmessiAppuntamento(now, gc), ['2026-12-07', '2026-12-09'])
    const r = controllaAppuntamentoGdo('2026-12-08T11:00', now, gc)
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /8\/12 è festivo: fissa lunedì 07\/12 o mercoledì 09\/12/)
    assert.deepEqual(controllaAppuntamentoGdo('2026-12-07T11:00', now, gc), { ok: true })
    assert.deepEqual(controllaAppuntamentoGdo('2026-12-09T11:00', now, gc), { ok: true })
})
