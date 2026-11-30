/**
 * Pool 1 «Database settembre 2026» (bucket DB_2026_09, titolare 30/11/2026): sync da
 * ActiveCampaign con le regole di sempre PIU' le due esclusioni del mese (lista AC 132
 * «Lancio Web Developer AI» e telefoni scartati 3NR a ottobre), definite in
 * ESCLUSIONI_EXTRA_PER_MESE (src/lib/poolDatabase/regole.ts). Stesso codice del bottone
 * "Sincronizza mese" di /import (eseguiSyncMese); da script per non dipendere dal
 * tempo massimo di una richiesta Vercel (scarica migliaia di contatti).
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/pool1-sync-settembre.ts            (prova a vuoto: solo GET su AC e SELECT)
 *   node --import tsx --env-file=.env.local scripts/diretta/pool1-sync-settembre.ts --esegui
 *
 * Va lanciato DOPO la migrazione 0065 e il deploy. Idempotente (dedup nel bucket).
 */
import { eseguiSyncMese } from '../../src/lib/poolDatabase/syncMese'

const ADMIN = 'a9572fa1-1824-49b2-b523-ed68ec262702'
const MESE = '2026-09'

async function main() {
    const esegui = process.argv.includes('--esegui')
    if (!process.env.ACTIVECAMPAIGN_API_KEY) throw new Error('ACTIVECAMPAIGN_API_KEY mancante')
    let campione: any[] = []
    const r = await eseguiSyncMese({
        companyId: 'fenice', monthKey: MESE, userId: ADMIN, dryRun: !esegui,
        onDaInserire: (righe) => { campione = righe.slice(0, 5) },
        log: (riga) => console.log(riga),
    })
    const { errors, ...conti } = r
    console.log(JSON.stringify(conti, null, 1))
    for (const e of errors) console.log('ERRORE:', e)
    for (const c of campione) console.log(`  es. ${c.name} ${c.phone} ac=${c.acContactId}`)
    console.log(esegui ? `\nImportati: ${r.imported}` : `\nProva a vuoto: entrerebbero ${r.imported}. Nessuna scrittura. --esegui per scrivere.`)
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
