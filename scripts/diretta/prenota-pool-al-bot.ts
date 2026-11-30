/**
 * Parte del Pool 1 riservata al bot (titolare 30/11/2026). Regole in src/lib/poolAlBot/regole.ts.
 *
 * PRENOTAZIONE (mensile). Fra i lead del bucket NON assegnati sceglie le persone che avevano
 * gia' risposto al bot (file scritto dal bot: `scripts/telefoni-risposto-pool.ts` nel repo
 * del bot, chi ha risposto piu' di recente prima) e le passa all'account bot nell'infornata
 * a senso unico del mese: stato NEW e nessun evento DATABASE_BOT = in attesa di apertura.
 * Da li' le spinge il cron marketing-coda-bot (src/lib/poolAlBot/poolAlBot.ts).
 *
 * Quanti: la quota del mese = giorni del mese x numeri ammessi al pool x `pool_per_numero`,
 * letti dal file del bot (stessa impostazione e stessa lista dell'arruolamento; il file vale
 * 24 ore e i numeri devono venire da `pool_numeri`). Si prenota solo la DIFFERENZA con i gia'
 * prenotati dell'infornata. Dicembre, 6 numeri (0047, 2245, 2508, 3199, 8061, 8718; il 3199 e'
 * di nuovo nelle aperture dal 30/11): 31 x 6 x 5 = 930.
 *
 * A META' MESE (entra lo 0042): si aggiunge a `pool_numeri`, si rifa' il file e si rilancia con
 * `--da-giorno=AAAA-MM-GG` (il primo giorno in cui il numero apre): la quota si calcola sui
 * soli giorni rimasti (es. dal 7/12: 25 x 7 x 5 = 875) e si confronta con i prenotati ANCORA
 * IN ATTESA, cosi' si aggiunge solo cio' che manca (circa 25 x 5 = 125) e non di piu'.
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/prenota-pool-al-bot.ts \
 *        --telefoni=telefoni-risposto-set-ott.json --bucket=DB_2026_09 --batch=DATABASE_POOL_BOT_202612 \
 *        [--da-giorno=2026-12-07] [--quota=930] [--esegui]
 *
 * ORDINE DI RILASCIO (revisione 30/11/2026): deploy del bot v1.19 verificato, impostazioni
 * `pool_*` nel bot, file dei telefoni, prenotazione, e solo per ULTIMO `pool_al_bot` nel CRM.
 *
 * RILASCIO (fine mese o per annullare): i prenotati dell'infornata mai aperti dal bot tornano
 * nel pool dei GDO (senza assegnatario ne' infornata).
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/prenota-pool-al-bot.ts \
 *        --rilascia --batch=DATABASE_POOL_BOT_202612 [--esegui]
 *
 * POOL 3NR (titolare 30/11/2026): gli scartati 3NR di ottobre (`DB_3NR_2026_10`) nella loro
 * infornata `DATABASE_POOL_BOT_3NR_AAAAMM`, 2 a numero al giorno (`pool_quote` del bot). Il
 * file del bot serve solo per i numeri e la quota (eta' e `pool_numeri` controllati): i
 * telefoni NON filtrano, vanno bene tutti i 3NR liberi con telefono valido, in ordine di
 * scheda (prima chi e' stato scartato prima). La quota parte da OGGI (giorni rimasti) se
 * non si passa `--da-giorno`. Il resto del bucket resta ai GDO.
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/prenota-pool-al-bot.ts \
 *        --telefoni=telefoni-risposto-set-ott.json --bucket=DB_3NR_2026_10 --batch=DATABASE_POOL_BOT_3NR_202612 [--esegui]
 *
 * Senza `--esegui` e' una prova a vuoto: nessuna scrittura.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../src/db'
import { launchPools, leadEvents, leads } from '../../src/db/schema'
import { BATCH_SENSO_UNICO } from '../../src/lib/intakeBatch'
import { personKeyOf } from '../../src/lib/bot-fissatore/personKey'
import { chiave10Sql } from '../../src/lib/marketingQueue/telefonoSql'
import { accountBotFenice } from '../../src/lib/marketingQueue/databaseAlBot'
import { prenotatiMaiAperti } from '../../src/lib/poolAlBot/poolAlBot'
import {
    EVENTO_POOL_BOT_RILASCIATO, VIA_PRENOTAZIONE, daPrenotare, eBatchPoolBot, eBucket3nr, giorniDelMeseBatch, giorniRimastiBatch, leggiFileTelefoniBot,
    perNumeroDelBucket, problemaBucketBatch, problemaFile, quotaDelMese,
} from '../../src/lib/poolAlBot/regole'

const FENICE = 'fenice'
const CARTELLA = path.join(process.cwd(), 'scripts', 'diretta', 'ripristino')

function arg(nome: string): string | undefined {
    const a = process.argv.find((x) => x.startsWith(`--${nome}=`))
    return a ? a.slice(nome.length + 3) : undefined
}

async function main() {
    const esegui = process.argv.includes('--esegui')
    const batch = arg('batch') ?? ''
    if (!eBatchPoolBot(batch)) throw new Error(`--batch non valido: "${batch}" (DATABASE_POOL_BOT_AAAAMM)`)
    if (!BATCH_SENSO_UNICO.includes(batch)) throw new Error(`${batch} non e' in BATCH_SENSO_UNICO (src/lib/intakeBatch.ts): aggiungilo e fai il deploy prima`)
    const bot = await accountBotFenice()
    if (!bot) throw new Error('account bot non trovato')
    if (process.argv.includes('--rilascia')) return rilascia(batch, bot, esegui)

    const bucket = arg('bucket') ?? ''
    const fileTelefoni = arg('telefoni')
    if (!bucket || !fileTelefoni) throw new Error('servono --bucket e --telefoni')
    const problemaTipo = problemaBucketBatch(bucket, batch)
    if (problemaTipo) throw new Error(problemaTipo)
    // 3NR: tutti i liberi del bucket, senza il filtro dei telefoni del bot.
    const tre = eBucket3nr(bucket)
    const [pool] = await db.select({ id: launchPools.id }).from(launchPools)
        .where(and(eq(launchPools.companyId, FENICE), eq(launchPools.bucket, bucket), isNull(launchPools.archivedAt))).limit(1)
    if (!pool) throw new Error(`pool ${bucket} non trovato o archiviato (prima il sync del pool)`)

    // La quota del mese.
    const file = leggiFileTelefoniBot(JSON.parse(fs.readFileSync(fileTelefoni, 'utf8')))
    const problema = problemaFile(file, { nowMs: Date.now(), origineAttesa: arg('origine-attesa') ?? 'pool_numeri' })
    if (problema) throw new Error(problema)
    // 3NR: dai giorni rimasti, cioe' da oggi (Roma) se oggi e' nel mese dell'infornata.
    const oggiRoma = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date())
    const daGiorno = arg('da-giorno') ?? (tre && oggiRoma.replace(/-/g, '').slice(0, 6) === batch.slice(-6) ? oggiRoma : undefined)
    const giorni = daGiorno ? giorniRimastiBatch(batch, daGiorno) : giorniDelMeseBatch(batch)
    const perNumero = arg('per-numero') ? Number(arg('per-numero')) : perNumeroDelBucket(file, bucket)
    if (!Number.isInteger(perNumero) || perNumero < 0) throw new Error('--per-numero non valido')
    const quotaCalcolata = quotaDelMese({ giorni, numeri: file.numeri.length, perNumero })
    const quota = arg('quota') ? Number(arg('quota')) : quotaCalcolata
    if (!Number.isInteger(quota) || quota < 0) throw new Error('--quota non valida')
    console.log(`Quota ${batch}${daGiorno ? ` dal ${daGiorno}` : ''}: ${giorni} giorni x ${file.numeri.length} numeri x ${perNumero} = ${quotaCalcolata}${arg('quota') ? ` (forzata a ${quota})` : ''}`)
    console.log(`  numeri: ${file.numeri.join(', ') || '(nessuno)'}`)
    if (quota === 0) throw new Error(`quota 0: imposta \`${tre ? 'pool_quote' : 'pool_per_numero'}\` (e \`pool_numeri\`) nel bot e rifai il file, oppure passa --quota`)

    // Al primo lancio contano tutti i prenotati del mese; con --da-giorno solo quelli ancora in attesa.
    const giaPrenotati = daGiorno
        ? (await prenotatiMaiAperti(batch, bot)).length
        : (await db.select({ n: sql<number>`COUNT(*)::int` }).from(leads).where(and(eq(leads.companyId, FENICE), eq(leads.intakeBatch, batch))))[0].n

    // I lead del bucket non assegnati, filtrati sui telefoni del bot, nell'ordine del file.
    // 3NR: nessun filtro, nell'ordine delle schede (prima chi e' stato scartato prima).
    const liberi = await db.select({ id: leads.id, name: leads.name, phone: leads.phone }).from(leads).where(and(
        eq(leads.companyId, FENICE), eq(leads.launchBucket, bucket), isNull(leads.assignedToId), eq(leads.status, 'NEW'),
        isNull(leads.intakeBatch), isNull(leads.appointmentDate), eq(leads.isTest, false), sql`COALESCE(${leads.phoneSuspicious}, false) = false`,
    )).orderBy(asc(leads.createdAt), asc(leads.id))
    const ordine = new Map<string, number>(tre ? [] : file.telefoni.map((k, i) => [k, i]))
    const perPersona = new Map<string, typeof liberi[number]>()
    for (const l of liberi) {
        const k = personKeyOf(l.phone)
        if (k && tre && !ordine.has(k)) ordine.set(k, ordine.size)
        if (k && ordine.has(k) && !perPersona.has(k)) perPersona.set(k, l)
    }

    // Fuori la persona se: ha gia' avuto il giro database, ha un appuntamento futuro, una sua
    // scheda aperta e' in mano a una persona, o e' gia' prenotata per il bot su un'altra scheda.
    const chiavi = [...perPersona.keys()]
    const fuori = new Map<string, string>()
    const K = chiave10Sql(sql`"leads"."phone"`)
    for (let i = 0; i < chiavi.length; i += 2000) {
        const blocco = chiavi.slice(i, i + 2000)
        const righe = await db.select({
            k: sql<string>`${K}`,
            database: sql<boolean>`EXISTS (SELECT 1 FROM "leadEvents" e WHERE e."leadId" = "leads"."id" AND e."eventType" = 'DATABASE_BOT')`,
            appuntamento: sql<boolean>`("leads"."appointmentDate" >= now())`,
            diUnaPersona: sql<boolean>`("leads"."status" IN ('NEW','IN_PROGRESS') AND "leads"."assignedToId" IS NOT NULL AND "leads"."assignedToId" <> ${bot.id})`,
            prenotata: sql<boolean>`("leads"."intakeBatch" LIKE 'DATABASE\\_POOL\\_BOT\\_%')`,
        }).from(leads).where(and(eq(leads.companyId, FENICE), sql`${K} IN (${sql.join(blocco.map((k) => sql`${k}`), sql`, `)})`))
        for (const r of righe) {
            const m = r.database ? 'giro database gia\' avuto' : r.appuntamento ? 'appuntamento futuro' : r.diUnaPersona ? 'scheda aperta di un GDO' : r.prenotata ? 'gia\' prenotata' : null
            if (m && !fuori.has(r.k)) fuori.set(r.k, m)
        }
    }
    const scelti = chiavi.filter((k) => !fuori.has(k)).sort((a, b) => ordine.get(a)! - ordine.get(b)!).map((k) => perPersona.get(k)!)
    const quanti = daPrenotare({ quota, giaPrenotati, disponibili: scelti.length })
    const daFare = scelti.slice(0, quanti)

    const motivi: Record<string, number> = {}
    for (const m of fuori.values()) motivi[m] = (motivi[m] ?? 0) + 1
    console.log(tre
        ? `3NR: nessun filtro sui telefoni del bot; lead liberi del bucket ${liberi.length}; persone con telefono valido ${chiavi.length}`
        : `Telefoni nel file ${file.telefoni.length}; lead liberi del bucket ${liberi.length}; persone in comune ${chiavi.length}`)
    console.log(`Esclusi ${fuori.size}: ${JSON.stringify(motivi)}`)
    console.log(`${daGiorno ? 'Prenotati ancora in attesa' : 'Gia\' prenotati'} in ${batch}: ${giaPrenotati}. Da prenotare adesso: ${quanti} (idonei ${scelti.length})`)
    for (const l of daFare.slice(0, 10)) console.log(`  ${l.id.slice(0, 8)} ${l.name ?? ''} ${l.phone ?? ''}`)
    if (!esegui) { console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.'); return }
    if (daFare.length === 0) { console.log('Niente da prenotare.'); return }

    const ora = new Date()
    fs.mkdirSync(CARTELLA, { recursive: true })
    const fileRipristino = path.join(CARTELLA, `prenota-pool-al-bot-${batch}-${ora.toISOString().replace(/[:.]/g, '-')}.json`)
    fs.writeFileSync(fileRipristino, JSON.stringify({ creato: ora.toISOString(), batch, bucket, ids: daFare.map((l) => l.id) }, null, 1))
    console.log(`File (ripristino: --rilascia --batch=${batch}): ${fileRipristino}`)

    // La posizione (chi ha risposto piu' di recente prima) e' l'ordine della spinta; un
    // secondo lancio continua dopo l'ultima posizione gia' usata.
    const [{ ultima }] = await db.select({ ultima: sql<number>`COALESCE(MAX((${leadEvents.metadata}->>'posizione')::int), 0)` }).from(leadEvents)
        .where(and(eq(leadEvents.companyId, FENICE), eq(leadEvents.eventType, 'ASSIGNED'),
            sql`${leadEvents.metadata}->>'via' = ${VIA_PRENOTAZIONE}`, sql`${leadEvents.metadata}->>'intakeBatch' = ${batch}`,
            sql`${leadEvents.metadata}->>'posizione' ~ '^[0-9]+$'`))
    const posizioneDi = new Map(daFare.map((l, i) => [l.id, Number(ultima) + i + 1]))
    let prenotati = 0
    for (let i = 0; i < daFare.length; i += 200) {
        const ids = daFare.slice(i, i + 200).map((l) => l.id)
        prenotati += await db.transaction(async (tx) => {
            // `assignedAt` non si tocca: parte quando il bot apre la chat. Guardiano: ancora
            // libero, NEW e senza infornata (un'assegnazione nel frattempo vince).
            const presi = await tx.update(leads)
                .set({ assignedToId: bot.id, intakeBatch: batch, updatedAt: ora, version: sql`${leads.version} + 1` })
                .where(and(inArray(leads.id, ids), isNull(leads.assignedToId), eq(leads.status, 'NEW'), isNull(leads.intakeBatch)))
                .returning({ id: leads.id })
            if (presi.length) {
                await tx.insert(leadEvents).values(presi.map(({ id }) => ({
                    id: crypto.randomUUID(), leadId: id, eventType: 'ASSIGNED' as const, userId: bot.id, timestamp: ora,
                    metadata: {
                        via: VIA_PRENOTAZIONE, source: 'launch_pool', bucket, intakeBatch: batch, assignedToUser: bot.id, posizione: posizioneDi.get(id),
                        motivo: 'Titolare 30/11/2026: parte del pool riservata al bot (chi aveva gia\' risposto), in attesa di apertura',
                    },
                    companyId: FENICE,
                })))
            }
            return presi.length
        })
    }
    console.log(`Prenotati: ${prenotati} su ${daFare.length}`)
}

async function rilascia(batch: string, bot: { id: string }, esegui: boolean) {
    const lista = await prenotatiMaiAperti(batch, bot)
    console.log(`${batch}: prenotati mai aperti da rilasciare ${lista.length}`)
    if (!esegui) { console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.'); return }
    const ora = new Date()
    let rilasciati = 0
    for (let i = 0; i < lista.length; i += 200) {
        const blocco = lista.slice(i, i + 200)
        rilasciati += await db.transaction(async (tx) => {
            const liberati = await tx.update(leads)
                .set({ assignedToId: null, intakeBatch: null, updatedAt: ora, version: sql`${leads.version} + 1` })
                .where(and(inArray(leads.id, blocco.map((l) => l.id)), eq(leads.assignedToId, bot.id), eq(leads.intakeBatch, batch), eq(leads.status, 'NEW')))
                .returning({ id: leads.id, launchBucket: leads.launchBucket })
            if (liberati.length) {
                await tx.insert(leadEvents).values(liberati.map((l) => ({
                    id: crypto.randomUUID(), leadId: l.id, eventType: EVENTO_POOL_BOT_RILASCIATO, userId: null, timestamp: ora,
                    metadata: { pool: l.launchBucket, intakeBatch: batch, motivo: 'Rilascio dei prenotati mai aperti: tornano nel pool dei GDO' },
                    companyId: FENICE,
                })))
            }
            return liberati.length
        })
    }
    console.log(`Rilasciati: ${rilasciati}`)
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
