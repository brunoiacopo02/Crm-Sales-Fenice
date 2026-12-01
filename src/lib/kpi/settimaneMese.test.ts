import { test } from 'node:test'
import assert from 'node:assert/strict'
import { settimaneIntereDelMese, dentroIlMese } from './settimaneMese'
import { toRomeDateStr } from '../dateUtils'

const giorni = (w: { start: Date; end: Date }) => [toRomeDateStr(w.start), toRomeDateStr(w.end)]

test('dicembre 2026: la Week 1 parte da lunedì 30/11, l\'ultima arriva a domenica 3/1', () => {
    const w = settimaneIntereDelMese('2026-12')
    assert.equal(w.length, 5)
    assert.equal(w[0].name, 'Week 1')
    assert.deepEqual(giorni(w[0]), ['2026-11-30', '2026-12-06'])
    assert.deepEqual(giorni(w[1]), ['2026-12-07', '2026-12-13'])
    assert.deepEqual(giorni(w[4]), ['2026-12-28', '2027-01-03'])
})

test('novembre 2026: l\'ultima settimana (lun 30/11) copre anche 1-6/12', () => {
    const w = settimaneIntereDelMese('2026-11')
    // 1/11 è domenica: Week 1 = 26/10 - 1/11
    assert.deepEqual(giorni(w[0]), ['2026-10-26', '2026-11-01'])
    assert.deepEqual(giorni(w[w.length - 1]), ['2026-11-30', '2026-12-06'])
    assert.equal(w.length, 6)
})

test('una presenza di lunedì 30/11 alle 17 cade nella Week 1 di dicembre ma non nel mese', () => {
    const w = settimaneIntereDelMese('2026-12')
    const d = new Date('2026-11-30T16:00:00Z') // 17:00 Roma
    assert.ok(d >= w[0].start && d <= w[0].end)
    assert.equal(dentroIlMese(d, '2026-12'), false)
    assert.equal(dentroIlMese(new Date('2026-12-01T13:00:00Z'), '2026-12'), true)
})

test('settimane contigue, senza buchi né sovrapposizioni (cambio ora di ottobre)', () => {
    const w = settimaneIntereDelMese('2026-10')
    for (let i = 1; i < w.length; i++) {
        assert.equal(w[i].start.getTime(), w[i - 1].end.getTime() + 1)
    }
})
