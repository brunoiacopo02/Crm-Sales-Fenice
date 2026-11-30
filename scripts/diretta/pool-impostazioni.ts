/**
 * Impostazioni dei pool database (titolare 30/11/2026), in appSettings, modificabili
 * senza deploy. Regole e lettura in src/lib/poolDatabase/regole.ts.
 *  - distribuzione_pool_ridati: ogni `ogni` ridati a un GDO, `n` lead per pool allo stesso GDO.
 *  - ricarica_pool_gdo: GDO a `soglia` o meno lead da chiamare in prima chiamata → `n` per pool,
 *    al massimo una ricarica ogni `intervalloMinuti` per GDO.
 *    `turno`: elenco di finestre (ora di Roma), nel formato nuovo lun-ven 13:30-20:00 + sabato 10:00-16:30;
 *    il valore iniziale scritto da questo script lo contiene già (il formato vecchio a finestra sola si legge ancora).
 *  `compensa`: se un pool non ne ha abbastanza, i mancanti si prendono dall'altro.
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/pool-impostazioni.ts              (mostra oggi e cosa scriverebbe)
 *   node --import tsx --env-file=.env.local scripts/diretta/pool-impostazioni.ts --esegui     (valori iniziali di entrambe)
 *   ... --solo-distribuzione | --solo-ricarica          una sola delle due
 *   ... --spegni --esegui                               attivo=false (il resto resta com'è)
 *   ... --solo-ricarica --json '{"attivo":true,"soglia":5,"pool":[...],"compensa":true}' --esegui
 *
 * Sicurezza (revisione 30/11/2026): non accende niente che peschi dal Pool 1 (DB_2026_09)
 * finché nel bucket non c'è almeno un lead prenotato per il bot (intakeBatch che comincia
 * con DATABASE_POOL_BOT_, assegnato a un account bot): altrimenti i GDO si prenderebbero
 * anche la parte del bot. --forza supera il blocco.
 */
import { and, eq, like } from 'drizzle-orm'
import { db } from '../../src/db'
import { appSettings, leads, users } from '../../src/db/schema'
import {
    BUCKET_POOL_SETTEMBRE, CHIAVE_DISTRIBUZIONE, CHIAVE_RICARICA, DISTRIBUZIONE_INIZIALE, RICARICA_INIZIALE, parseDistribuzione, parseRicarica,
} from '../../src/lib/poolDatabase/regole'

const ADMIN = 'a9572fa1-1824-49b2-b523-ed68ec262702'

async function main() {
    const a = process.argv
    const esegui = a.includes('--esegui'), spegni = a.includes('--spegni'), forza = a.includes('--forza')
    const json = a.includes('--json') ? a[a.indexOf('--json') + 1] : null
    const chiavi = a.includes('--solo-distribuzione') ? [CHIAVE_DISTRIBUZIONE]
        : a.includes('--solo-ricarica') ? [CHIAVE_RICARICA] : [CHIAVE_DISTRIBUZIONE, CHIAVE_RICARICA]
    if (json && chiavi.length !== 1) throw new Error('--json vuole --solo-distribuzione o --solo-ricarica')
    for (const k of chiavi) {
        const parse = k === CHIAVE_DISTRIBUZIONE ? parseDistribuzione : parseRicarica
        const iniziale = k === CHIAVE_DISTRIBUZIONE ? DISTRIBUZIONE_INIZIALE : RICARICA_INIZIALE
        const [oggi] = await db.select().from(appSettings).where(eq(appSettings.key, k)).limit(1)
        const voluto = json ? JSON.parse(json) : (spegni ? { ...parse(oggi?.value), attivo: false } : iniziale)
        const valore = JSON.stringify(voluto)
        const letto = parse(valore)
        // Il CRM legge ESATTAMENTE quello che scriviamo? Un campo fuori misura lo spegnerebbe.
        if (voluto.attivo === true && !letto.attivo) throw new Error(`${k}: valore non valido, il CRM lo leggerebbe spento: ${valore}`)
        if (letto.attivo && letto.pool.some(p => p.bucket === BUCKET_POOL_SETTEMBRE)) {
            const [prenotato] = await db.select({ id: leads.id }).from(leads)
                .innerJoin(users, eq(users.id, leads.assignedToId))
                .where(and(
                    eq(leads.companyId, 'fenice'),
                    eq(leads.launchBucket, BUCKET_POOL_SETTEMBRE),
                    like(leads.intakeBatch, 'DATABASE\\_POOL\\_BOT\\_%'),
                    eq(users.isBot, true),
                )).limit(1)
            if (!prenotato) {
                const msg = `${k}: nessun lead di ${BUCKET_POOL_SETTEMBRE} e' ancora prenotato per il bot (intakeBatch DATABASE_POOL_BOT_*): accenderla darebbe ai GDO anche la parte del bot.`
                if (!forza) {
                    console.log(`BLOCCATO: ${msg} Prima la prenotazione del bot, oppure --forza.`)
                    if (esegui) process.exitCode = 2
                    continue
                }
                console.log(`ATTENZIONE (--forza): ${msg}`)
            }
        }
        console.log(`${k}\n  oggi:   ${oggi?.value ?? '(assente = spenta)'}\n  scrivo: ${valore}\n  letto:  ${JSON.stringify(letto)}`)
        if (esegui) {
            await db.insert(appSettings).values({ key: k, value: valore, updatedBy: ADMIN, updatedAt: new Date(), companyId: 'fenice' })
                .onConflictDoUpdate({ target: appSettings.key, set: { value: valore, updatedBy: ADMIN, updatedAt: new Date() } })
            console.log('  SCRITTO')
        }
    }
    if (!esegui) console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.')
    console.log("Le istanze del CRM rileggono l'impostazione entro 30 secondi.")
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
