import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    CONFIG_POOL_SPENTO, SCAGLIONE_POOL_DEFAULT, SPINTA_DEL_LEAD_SQL, azionePool, daPrenotare, eBatchPoolBot, giorniDelMeseBatch,
    giorniRimastiBatch, leggiFileTelefoniBot, parseConfigPoolAlBot, problemaFile, quotaDelMese, eBatch3nr, problemaBucketBatch, perNumeroDelBucket,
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
    assert.deepEqual(f, {
        telefoni: ['3331234567', '3337654321'], perNumero: 5, quote: null, numeri: ['whatsapp:+393520158061', 'whatsapp:+393522018718'],
        generatoIl: null, origineNumeri: null,
    })
    assert.throws(() => leggiFileTelefoniBot({}))
})

test('quota a meta\' mese: giorni rimasti, compreso il giorno di partenza', () => {
    assert.equal(giorniRimastiBatch('DATABASE_POOL_BOT_202612', '2026-12-01'), 31)
    assert.equal(giorniRimastiBatch('DATABASE_POOL_BOT_202612', '2026-12-07'), 25)
    assert.equal(giorniRimastiBatch('DATABASE_POOL_BOT_202612', '2026-12-31'), 1)
    assert.throws(() => giorniRimastiBatch('DATABASE_POOL_BOT_202612', '2027-01-02'))
    assert.throws(() => giorniRimastiBatch('DATABASE_POOL_BOT_202612', '2026-12-32'))
    // Dal 7/12 con lo 0042: 25 x 7 x 5 = 875, contro i ~750 ancora in attesa → 125 in piu'.
    assert.equal(daPrenotare({ quota: quotaDelMese({ giorni: 25, numeri: 7, perNumero: 5 }), giaPrenotati: 750, disponibili: 5000 }), 125)
})

test('file del bot: non piu\' vecchio di 24 ore e con i numeri da pool_numeri', () => {
    const ora = Date.parse('2026-12-01T10:00:00Z')
    const f = { telefoni: [], perNumero: 5, quote: null, numeri: [], generatoIl: '2026-12-01T08:00:00Z', origineNumeri: 'pool_numeri' }
    assert.equal(problemaFile(f, { nowMs: ora, origineAttesa: 'pool_numeri' }), null)
    assert.match(problemaFile({ ...f, generatoIl: '2026-11-30T08:00:00Z' }, { nowMs: ora, origineAttesa: 'pool_numeri' })!, /vecchio/)
    assert.match(problemaFile({ ...f, generatoIl: null }, { nowMs: ora, origineAttesa: 'pool_numeri' })!, /data/)
    assert.match(problemaFile({ ...f, origineNumeri: 'tutti i numeri con tetto > 0' }, { nowMs: ora, origineAttesa: 'pool_numeri' })!, /pool_numeri/)
})

test('spinte che contano per il tetto: solo quelle per colpa del lead', () => {
    assert.match(SPINTA_DEL_LEAD_SQL, /database_chat_attiva/)
    assert.match(SPINTA_DEL_LEAD_SQL, /http_error/)
    assert.doesNotMatch(SPINTA_DEL_LEAD_SQL, /database_non_aperto/)
})

test('risposta del bot: aperto, rilascio al pool, chiuso a senso unico, salta solo lui, ferma il giro', () => {
    const a = (result: string, motivo?: string, dettaglio?: string) => azionePool(azioneDaPush({ result, motivo }), dettaglio)
    assert.equal(a('not_accepted', 'database_chat_esistente', 'gia_aperta_dal_database'), 'chiudi')
    assert.equal(a('not_accepted', 'database_chat_esistente', 'opt_out'), 'rilascia')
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

test('infornata 3NR (titolare 30/11/2026): valida, a senso unico, separata da settembre', () => {
    assert.ok(eBatchPoolBot('DATABASE_POOL_BOT_3NR_202612'))
    assert.ok(eBatch3nr('DATABASE_POOL_BOT_3NR_202612'))
    assert.equal(eBatch3nr('DATABASE_POOL_BOT_202612'), false)
    assert.equal(eBatchPoolBot('DATABASE_POOL_BOT_3NR_202613'), false)
    assert.ok(BATCH_SENSO_UNICO.includes('DATABASE_POOL_BOT_3NR_202612'))
    assert.ok(!BATCH_ESCLUSI_DAI_KPI.includes('DATABASE_POOL_BOT_3NR_202612'))
    assert.equal(giorniDelMeseBatch('DATABASE_POOL_BOT_3NR_202612'), 31)
    assert.equal(giorniRimastiBatch('DATABASE_POOL_BOT_3NR_202612', '2026-12-03'), 29)
    assert.deepEqual(parseConfigPoolAlBot('{"attivo":true,"batch":["DATABASE_POOL_BOT_202612","DATABASE_POOL_BOT_3NR_202612"]}').batch,
        ['DATABASE_POOL_BOT_202612', 'DATABASE_POOL_BOT_3NR_202612'])
})

test('bucket e infornata dello stesso tipo', () => {
    assert.equal(problemaBucketBatch('DB_3NR_2026_10', 'DATABASE_POOL_BOT_3NR_202612'), null)
    assert.equal(problemaBucketBatch('DB_2026_09', 'DATABASE_POOL_BOT_202612'), null)
    assert.ok(problemaBucketBatch('DB_3NR_2026_10', 'DATABASE_POOL_BOT_202612'))
    assert.ok(problemaBucketBatch('DB_2026_09', 'DATABASE_POOL_BOT_3NR_202612'))
})

test('quota per numero del bucket dal file del bot: pool_quote, poi pool_per_numero (mai per il 3NR)', () => {
    const base = { telefoni: [], generatoIl: '2026-11-30T18:00:00Z', quota: { perNumero: 5, numeri: ['a', 'b', 'c', 'd', 'e', 'f'], origineNumeri: 'pool_numeri' } }
    const senza = leggiFileTelefoniBot(base)
    assert.equal(senza.quote, null)
    assert.equal(perNumeroDelBucket(senza, 'DB_2026_09'), 5)
    assert.equal(perNumeroDelBucket(senza, 'DB_3NR_2026_10'), 0)
    const con = leggiFileTelefoniBot({ ...base, quota: { ...base.quota, quote: { DB_2026_09: 3, db_3nr_2026_10: 2, rotto: -1 } } })
    assert.deepEqual(con.quote, { DB_2026_09: 3, DB_3NR_2026_10: 2 })
    assert.equal(perNumeroDelBucket(con, 'DB_2026_09'), 3)
    assert.equal(perNumeroDelBucket(con, 'DB_3NR_2026_10'), 2)
    // Dicembre con 6 numeri: 3NR 31 x 6 x 2 = 372; settembre a 3 = 558 (i 930 prenotati bastano).
    assert.equal(quotaDelMese({ giorni: 31, numeri: 6, perNumero: perNumeroDelBucket(con, 'DB_3NR_2026_10') }), 372)
    assert.equal(quotaDelMese({ giorni: 31, numeri: 6, perNumero: perNumeroDelBucket(con, 'DB_2026_09') }), 558)
})
