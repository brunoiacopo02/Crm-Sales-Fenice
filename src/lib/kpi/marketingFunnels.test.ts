import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    PINNED_FUNNELS,
    byVolumeThenName,
    funnelKey,
    funnelStatistico,
    isServiceFunnel,
    etichettaFunnel,
    orderFunnels,
} from './marketingFunnels';
import { contaNeiKpi } from '@/lib/intakeBatch';
import { isDatabaseFunnel } from './coachingRows';
import { PREFISSO_BUCKET_3NR } from '@/lib/poolAlBot/regole';

const noWeight = byVolumeThenName(() => 0, () => 0);

test('funnelKey fonde le grafie della stessa cosa', () => {
    assert.equal(funnelKey('Database'), 'DATABASE');
    assert.equal(funnelKey('DATABASE'), 'DATABASE');
    assert.equal(funnelKey('  Lancio Web Dev AI '), 'LANCIO WEB DEV AI');
    assert.equal(funnelKey(null), '');
});

test('il Corso 10 ore TikTok ha una riga sua, mai dentro il Corso 10 ore', () => {
    for (const g of ['CORSO10ORE-TK', 'corso-10-ore-tk', 'Corso 10 ore TK', 'corso10oretk', 'CORSO_10_ORE_TK']) {
        assert.equal(funnelKey(g), 'CORSO10ORE-TK', g);
    }
    assert.equal(funnelKey('CORSO 10 ORE'), 'CORSO 10 ORE');
    assert.equal(funnelKey('corso10ore'), 'CORSO10ORE');
    assert.ok(PINNED_FUNNELS.includes('CORSO10ORE-TK' as never));
    const i = PINNED_FUNNELS.indexOf('CORSO 10 ORE');
    assert.equal(PINNED_FUNNELS[i + 1], 'CORSO10ORE-TK');
    assert.equal(etichettaFunnel('CORSO10ORE-TK'), 'CORSO 10 ORE TIKTOK');
    assert.equal(etichettaFunnel('TELEGRAM'), 'TELEGRAM');
});

test('esclusi solo i funnel di test/servizio', () => {
    assert.equal(isServiceFunnel('test'), true);
    assert.equal(isServiceFunnel('BLT'), true);
    assert.equal(isServiceFunnel(''), true);
    assert.equal(isServiceFunnel(null), true);
    assert.equal(isServiceFunnel('Lancio Web Dev AI'), false);
    assert.equal(isServiceFunnel('CORSO10ORE-TK'), false);
});

test('i funnel storici restano in testa e nel loro ordine, anche a zero', () => {
    const out = orderFunnels([], noWeight);
    assert.deepEqual(out, [...PINNED_FUNNELS]);
});

test('un funnel nuovo compare in coda e non duplica i pinned', () => {
    const out = orderFunnels(['Lancio Web Dev AI', 'DATABASE', 'Database'], noWeight);
    assert.deepEqual(out, [...PINNED_FUNNELS, 'LANCIO WEB DEV AI']);
    assert.equal(out.filter((f) => f === 'DATABASE').length, 1);
});

test('la coda è ordinata per volume, poi per la seconda chiave, poi alfabetico', () => {
    const lead: Record<string, number> = { 'LANCIO WEB DEV AI': 50, SMM: 83, INBOUND: 0, JOBSIMULATOR: 0 };
    const app: Record<string, number> = { 'LANCIO WEB DEV AI': 0, SMM: 0, INBOUND: 11, JOBSIMULATOR: 0 };
    const out = orderFunnels(
        ['INBOUND', 'JOBSIMULATOR', 'SMM', 'Lancio Web Dev AI'],
        byVolumeThenName((f) => lead[f] ?? 0, (f) => app[f] ?? 0),
    );
    assert.deepEqual(out.slice(PINNED_FUNNELS.length), [
        'SMM',                 // 83 lead
        'LANCIO WEB DEV AI',   // 50 lead
        'INBOUND',             // 0 lead ma 11 appuntamenti
        'JOBSIMULATOR',        // 0 e 0
    ]);
});

test('i funnel di servizio non entrano mai nell ordine', () => {
    const out = orderFunnels(['test', 'BLT', '', 'SMM'], noWeight);
    assert.deepEqual(out, [...PINNED_FUNNELS, 'SMM']);
});

test('funnelStatistico: i 3NR hanno la riga «DATABASE APP PASSATO», gli altri come funnelKey', () => {
    assert.equal(funnelStatistico('Database', 'DB_3NR_2026_10'), 'DATABASE APP PASSATO');
    assert.equal(funnelStatistico('DATABASE', 'DB_3NR_2027_01'), 'DATABASE APP PASSATO');
    assert.equal(funnelStatistico(' database ', `${PREFISSO_BUCKET_3NR}2026_10`), 'DATABASE APP PASSATO');
    assert.equal(funnelStatistico('DATABASE', 'DB_2026_09'), 'DATABASE');
    assert.equal(funnelStatistico('Database', null), 'DATABASE');
    assert.equal(funnelStatistico('BLACK FRIDAY', 'DB_3NR_2026_10'), 'BLACK FRIDAY');
    assert.equal(funnelStatistico(null, null), '');
    assert.equal(funnelStatistico(null, 'DB_3NR_2026_10'), '');
    assert.equal(funnelStatistico('corso-10-ore-tk', null), funnelKey('corso-10-ore-tk'));
});

test('la riga DATABASE APP PASSATO sta subito dopo DATABASE', () => {
    const i = PINNED_FUNNELS.indexOf('DATABASE');
    assert.equal(PINNED_FUNNELS[i + 1], 'DATABASE APP PASSATO');
    const ord = orderFunnels(['DATABASE APP PASSATO', 'DATABASE'], noWeight);
    assert.equal(ord[ord.indexOf('DATABASE') + 1], 'DATABASE APP PASSATO');
    assert.equal(ord.filter((f) => f === 'DATABASE APP PASSATO').length, 1);
});

test('raggruppamento: 3NR e settembre in righe diverse, la somma è la vecchia riga DATABASE', () => {
    const rows = [
        { funnel: 'Database', launchBucket: 'DB_3NR_2026_10' },
        { funnel: 'DATABASE', launchBucket: 'DB_3NR_2026_10' },
        { funnel: 'Database', launchBucket: 'DB_2026_09' },
        { funnel: 'DATABASE', launchBucket: null },
        { funnel: 'BLACK FRIDAY', launchBucket: 'DB_3NR_2026_10' },
    ];
    const per = new Map<string, number>();
    for (const r of rows) per.set(funnelStatistico(r.funnel, r.launchBucket), (per.get(funnelStatistico(r.funnel, r.launchBucket)) ?? 0) + 1);
    assert.equal(per.get('DATABASE APP PASSATO'), 2);
    assert.equal(per.get('DATABASE'), 2);
    assert.equal(per.get('BLACK FRIDAY'), 1);
    const vecchia = rows.filter((r) => funnelKey(r.funnel) === 'DATABASE').length;
    assert.equal((per.get('DATABASE') ?? 0) + (per.get('DATABASE APP PASSATO') ?? 0), vecchia);
});

test('non regressione: un 3NR resta database per obiettivi e Nuovi/Database', () => {
    assert.equal(isDatabaseFunnel('Database'), true);
    assert.equal(isDatabaseFunnel('DATABASE'), true);
    assert.equal(contaNeiKpi({ intakeBatch: null, funnel: 'Database', isTest: false }), true);
});
