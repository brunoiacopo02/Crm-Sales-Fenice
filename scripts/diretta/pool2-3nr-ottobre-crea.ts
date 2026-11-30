/**
 * Pool 2 «Database con app passato (3NR ottobre)» (titolare 30/11/2026): crea una
 * scheda NUOVA per ogni persona scartata dalle Conferme per 3 NR a ottobre 2026
 * (evento conferme_auto_discarded_3nr, ora di Roma), bucket DB_3NR_2026_10, funnel
 * 'Database', e la riga in launchPools. Salta solo chi ha Chiuso sulla stessa scheda
 * (e le schede di prova). Idempotente: rilanciato non duplica.
 * Logica in src/lib/poolDatabase/pool3nr.ts (regole pure in regole.ts).
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/pool2-3nr-ottobre-crea.ts            (prova a vuoto)
 *   node --import tsx --env-file=.env.local scripts/diretta/pool2-3nr-ottobre-crea.ts --esegui
 *
 * Annullare (solo finché nessuna scheda è stata assegnata):
 *   delete from "leadEvents" where "eventType"='POOL_DATABASE_CREATO' and metadata->>'bucket'='DB_3NR_2026_10';
 *   delete from leads where "launchBucket"='DB_3NR_2026_10' and "assignedToId" is null;
 *   delete from "launchPools" where bucket='DB_3NR_2026_10';
 */
import { creaPool3nr } from '../../src/lib/poolDatabase/pool3nr'

const ADMIN = 'a9572fa1-1824-49b2-b523-ed68ec262702'

async function main() {
    const esegui = process.argv.includes('--esegui')
    const e = await creaPool3nr({ esegui, userId: ADMIN })
    const p = e.piano
    console.log(`Schede scartate 3NR a ottobre (evento): ${e.lette}`)
    console.log(`Saltate: Chiuso sulla scheda ${p.saltateChiuso.length}, prova/altra azienda ${p.saltateProva.length}, senza telefono ${p.saltateSenzaTelefono.length}, gia' nel pool ${p.giaNelPool}`)
    console.log(`Schede nuove da creare (una per telefono): ${p.nuove.length}, con acContactId ${p.nuove.filter(n => n.acContactId).length}`)
    console.log(`Telefoni con piu' schede vecchie unite: ${p.nuove.filter(n => n.schedeVecchie.length > 1).length}`)
    for (const n of p.nuove.slice(0, 5)) console.log(`  es. ${n.name} ${n.phone} da ${n.schedaVecchiaId.slice(0, 8)} scartato ${n.scartatoIl.toISOString().slice(0, 10)}`)
    if (!esegui) { console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.'); return }
    console.log(`\nCreate: ${e.create}. Registro launchPools: ${e.registroScritto ? 'scritto' : 'NO'}`)
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
