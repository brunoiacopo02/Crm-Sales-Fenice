import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    CONFIG_POOL_SPENTO, SCAGLIONE_POOL_DEFAULT, azionePool, daPrenotare, eBatchPoolBot, giorniDelMeseBatch, leggiFileTelefoniBot,
    parseConfigPoolAlBot, quotaDelMese,
} from './regole'
import { azioneDaPush } from '@/lib/marketingQueue/database'
import { BATCH_SENSO_UNICO, BATCH_ESCLUSI_DAI_KPI, BATCH_FREDDI } from '@/lib/intakeBatch'
import { ripresaVaAlGdo } from '@/lib/bot-fissatore/ripresaChat'

test('infornata di dicembre: a senso unico, nei KPI come i lead di sempre, non fredda', () => {
    assert.ok(BATCH_SENSO_UNICO.includes('DATABASE_POOL_BOT_202612'))
    assert.ok(!BATCH_ESCLUSI_DAI_KPI.includes('DATABASE_POOL_BOT_202612'))
    assert.ok(!BATCH_FREDDI.includes('DATABASE_POOL_BOT_202612'))
    assert.ok(eBatchPoolBot('DATABASE_POOL_BOT_202612'))
})

test('un prenotato che torna dal bot non va ai GDO (ripresa della chat)', () => {
    const l = {
        assignedToId: null, status: 'NEW', appointmentDate: null, presentedAt: null, launchBucket: 'DB_2026_09', funnel: 'Database',
        lancioPool: null, humanTestCohort: null, isTest: false, intakeBatch: 'DATABASE_POOL_BOT_202612',
    }
    assert.equal(ripresaVaAlGdo(l), false)
    assert.equal(ripresaVaAlGdo({ ...l, intakeBatch: null }), true)
})

test('infornata valida solo col mese vero', () => {
    for (const b of ['DATABASE_POOL_BOT_202613', 'DATABASE_POOL_BOT_2026', 'DATABASE_BOT_202611', '', null]) assert.equal(eBatchPoolBot(b), false)
    assert.ok(eBatchPoolBot('DATABASE_POOL_BOT_202701'))
})

test('config: spenta se assente, rotta, senza attivo true o senza infornate valide', () => {
    assert.deepEqual(parseConfigPoolAlBot(null), CONFIG_POOL_SPENTO)
    assert.deepEqual(parseConfigPoolAlBot('{rotto'), CONFIG_POOL_SPENTO)
    assert.equal(parseConfigPoolAlBot('{"attivo":"true","batch":["DATABASE_POOL_BOT_202612"]}').attivo, false)
    assert.equal(parseConfigPoolAlBot('{"attivo":true,"batch":["DATABASE_BOT_202611"]}').attivo, false)
    assert.deepEqual(parseConfigPoolAlBot('{"attivo":true,"batch":["DATABASE_POOL_BOT_202612","x"],"scaglione":8}'),
        { attivo: true, batch: ['DATABASE_POOL_BOT_202612'], scaglione: 8 })
    assert.equal(parseConfigPoolAlBot('{"attivo":true,"batch":["DATABASE_POOL_BOT_202612"],"scaglione":500}').scaglione, SCAGLIONE_POOL_DEFAULT)
})

test('quota del mese: giorni x numeri x quota per numero (titolare 30/11/2026)', () => {
    assert.equal(giorniDelMeseBatch('DATABASE_POOL_BOT_202612'), 31)
    assert.equal(giorniDelMeseBatch('DATABASE_POOL_BOT_202702'), 28)
    assert.equal(quotaDelMese({ giorni: 31, numeri: 6, perNumero: 5 }), 930)
    assert.equal(quotaDelMese({ giorni: 31, numeri: 7, perNumero: 5 }), 1085)
    assert.equal(quotaDelMese({ giorni: 31, numeri: 6, perNumero: 0 }), 0)
})

test('a meta\' mese si prenota solo la differenza, mai oltre i disponibili', () => {
    assert.equal(daPrenotare({ quota: 930, giaPrenotati: 0, disponibili: 5000 }), 930)
    assert.equal(daPrenotare({ quota: 1085, giaPrenotati: 930, disponibili: 5000 }), 155)
    assert.equal(daPrenotare({ quota: 930, giaPrenotati: 930, disponibili: 5000 }), 0)
    assert.equal(daPrenotare({ quota: 930, giaPrenotati: 1000, disponibili: 5000 }), 0)
    assert.equal(daPrenotare({ quota: 930, giaPrenotati: 0, disponibili: 400 }), 400)
})

test('file del bot: telefoni nelle due forme, quota e numeri', () => {
    const f = leggiFileTelefoniBot({
        quota: { perNumero: 5, numeri: [{ numero: 'whatsapp:+393520158061', highOggi: true }, 'whatsapp:+393522018718'] },
        telefoni: [{ telefono: '3331234567', ultimaRisposta: 'x' }, '+39 333 765 4321', '3331234567', 'abc'],
    })
    assert.deepEqual(f, { telefoni: ['3331234567', '3337654321'], perNumero: 5, numeri: ['whatsapp:+393520158061', 'whatsapp:+393522018718'] })
    assert.throws(() => leggiFileTelefoniBot({}))
})

test('risposta del bot: aperto, rilascio al pool, salta solo lui, ferma il giro', () => {
    const a = (result: string, motivo?: string) => azionePool(azioneDaPush({ result, motivo }))
    assert.equal(a('sent'), 'aperto')
    assert.equal(a('duplicate'), 'aperto')
    assert.equal(a('not_accepted', 'apertura_non_partita'), 'aperto')
    assert.equal(a('not_accepted', 'database_chat_esistente'), 'rilascia')
    assert.equal(a('not_accepted', 'telefono_non_valido'), 'rilascia')
    assert.equal(a('not_accepted', 'database_chat_attiva'), 'salta')
    assert.equal(a('http_error'), 'salta')
    assert.equal(a('not_accepted', 'database_non_aperto'), 'ferma')
    assert.equal(a('network_error'), 'ferma')
    assert.equal(a('skipped_disabled'), 'ferma')
})
