/**
 * Spegnimento della riserva personale dei GDO (scortaAttiva / scortaStato='scorta'),
 * sostituita dalla ricarica dai pool database (titolare 30/11/2026, ricarica_pool_gdo).
 * NON VA LANCIATO: la riserva è già stata spenta in produzione la sera del 30/11/2026
 * con spegniScorta (scripts/diretta/riserva-spenta-30-11.ts). Resta solo come riferimento.
 *
 * Solo i GDO di Fenice con la riserva accesa E il flag Ridati (botReturnIntake), gli
 * stessi che ricevono la ricarica. Per ognuno chiama spegniScorta (src/lib/diretta/
 * scortaDb.ts, lo stesso codice del monitor): interruttore spento, scortaStato e
 * scortaDal azzerati su tutti i suoi lead (con la riserva spenta la board mostra
 * l'intera prima chiamata, quindi i lead in riserva tornano visibili), movimento
 * 'spenta'. Prima scrive un file di ripristino con lo stato di ogni lead toccato.
 * Con la riserva spenta i ridati nuovi arrivano 'visibile' (dopoRidatoAlGdo).
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts                        (prova a vuoto)
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts --esegui
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts --ripristina <file> [--esegui]
 */
import fs from 'node:fs'
import path from 'node:path'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { db } from '../../src/db'
import { leads, users } from '../../src/db/schema'
import { spegniScorta } from '../../src/lib/diretta/scortaDb'

const FENICE = 'fenice'
const CARTELLA = path.join(process.cwd(), 'scripts', 'diretta', 'ripristino')
const PREFISSO = 'riserva-spegni-'

type StatoLead = { id: string; scortaStato: string | null; scortaDal: Date | string | null }

async function main() {
    const esegui = process.argv.includes('--esegui')
    if (process.argv.includes('--ripristina')) return ripristina(esegui)

    const gdos = await db.select({ id: users.id, nome: users.firstName, codice: users.gdoCode })
        .from(users).where(and(eq(users.companyId, FENICE), eq(users.scortaAttiva, true), eq(users.botReturnIntake, true)))
    if (gdos.length === 0) { console.log('Nessun GDO col flag Ridati e la riserva accesa.'); return }

    const prima: Record<string, StatoLead[]> = {}
    for (const g of gdos) {
        prima[g.id] = await db.select({ id: leads.id, scortaStato: leads.scortaStato, scortaDal: leads.scortaDal })
            .from(leads).where(and(eq(leads.companyId, FENICE), eq(leads.assignedToId, g.id), isNotNull(leads.scortaStato)))
        const inRiserva = prima[g.id].filter(l => l.scortaStato === 'scorta').length
        console.log(`GDO ${g.codice} ${g.nome}: in riserva ${inRiserva}, con stato scritto ${prima[g.id].length}`)
    }
    if (!esegui) { console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.'); return }

    const ora = new Date()
    fs.mkdirSync(CARTELLA, { recursive: true })
    const file = path.join(CARTELLA, `${PREFISSO}${ora.toISOString().replace(/[:.]/g, '-')}.json`)
    fs.writeFileSync(file, JSON.stringify({ creato: ora.toISOString(), gdo: gdos.map(g => g.id), prima }, null, 1))
    console.log(`File di ripristino: ${file}`)

    for (const g of gdos) {
        const n = await spegniScorta(FENICE, g.id, ora)
        console.log(`GDO ${g.codice}: riserva spenta, stato azzerato su ${n} lead`)
    }
    console.log(`Per annullare: --ripristina ${file} --esegui`)
}

/** Riaccende la riserva e rimette lo stato di prima ai lead ancora del GDO, mai chiamati e senza stato. */
async function ripristina(esegui: boolean) {
    const file = process.argv[process.argv.indexOf('--ripristina') + 1]
    if (!file || file.startsWith('--')) throw new Error('Serve il file')
    const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { gdo: string[]; prima: Record<string, StatoLead[]> }
    console.log(`Ripristino da ${file}: ${d.gdo.length} GDO.`)
    if (!esegui) { console.log('Prova a vuoto. --esegui per scrivere.'); return }
    for (const gdoId of d.gdo) {
        const n = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'scorta:' + gdoId}))`)
            await tx.update(users).set({ scortaAttiva: true }).where(eq(users.id, gdoId))
            let k = 0
            for (const l of d.prima[gdoId] ?? []) {
                const r = await tx.update(leads)
                    .set({ scortaStato: l.scortaStato, scortaDal: l.scortaDal ? new Date(l.scortaDal) : null })
                    .where(and(eq(leads.id, l.id), eq(leads.assignedToId, gdoId), eq(leads.callCount, 0), sql`${leads.scortaStato} is null`))
                    .returning({ id: leads.id })
                k += r.length
            }
            return k
        })
        console.log(`GDO ${gdoId}: riserva riaccesa, ${n} lead ripristinati`)
    }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
