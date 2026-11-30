/**
 * Spegnimento della riserva personale dei GDO (scortaAttiva / scortaStato='scorta'),
 * sostituita dalla ricarica dai pool database (titolare 30/11/2026, ricarica_pool_gdo).
 * NON lanciarlo senza la conferma del titolare su cosa fare dei lead oggi in riserva.
 *
 * Per ogni GDO di Fenice con la riserva accesa, in una transazione con lo stesso lock
 * consultivo della riserva ('scorta:'+id):
 *  - users.scortaAttiva = false;
 *  - i suoi lead in riserva (scortaStato 'scorta') diventano 'visibile', scortaDal null;
 *  - i suoi lead aperti mai chiamati "da classificare" (scortaStato null) diventano 'visibile'
 *    (la board con la riserva spenta li mostra comunque; così anche il giro serale e i
 *    conteggi della regia li vedono visibili);
 *  - un movimento 'spenta' in gdoScortaMovimenti (monitor di /import).
 * Non tocca assegnatario, stato, tentativi, updatedAt, version.
 * Con la riserva spenta i ridati nuovi arrivano già 'visibile' (dopoRidatoAlGdo).
 *
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts                        (prova a vuoto)
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts --esegui
 *   node --import tsx --env-file=.env.local scripts/diretta/riserva-spegni.ts --ripristina <file> [--esegui]
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { db } from '../../src/db'
import { gdoScortaMovimenti, leads, users } from '../../src/db/schema'

const FENICE = 'fenice'
const CARTELLA = path.join(process.cwd(), 'scripts', 'diretta', 'ripristino')
const PREFISSO = 'riserva-spegni-'

const daRendereVisibili = (gdoId: string) => and(
    eq(leads.companyId, FENICE),
    eq(leads.assignedToId, gdoId),
    or(
        eq(leads.scortaStato, 'scorta'),
        and(isNull(leads.scortaStato), eq(leads.callCount, 0), inArray(leads.status, ['NEW', 'IN_PROGRESS'])),
    ),
)

async function main() {
    const esegui = process.argv.includes('--esegui')
    if (process.argv.includes('--ripristina')) return ripristina(esegui)

    const gdos = await db.select({ id: users.id, nome: users.firstName, codice: users.gdoCode })
        .from(users).where(and(eq(users.companyId, FENICE), eq(users.scortaAttiva, true)))
    if (gdos.length === 0) { console.log('Nessun GDO con la riserva accesa.'); return }

    const prima: Record<string, Array<{ id: string; scortaStato: string | null; scortaDal: Date | null }>> = {}
    for (const g of gdos) {
        prima[g.id] = await db.select({ id: leads.id, scortaStato: leads.scortaStato, scortaDal: leads.scortaDal })
            .from(leads).where(daRendereVisibili(g.id))
        const inRiserva = prima[g.id].filter(l => l.scortaStato === 'scorta').length
        console.log(`GDO ${g.codice} ${g.nome}: in riserva ${inRiserva}, da classificare ${prima[g.id].length - inRiserva}`)
    }
    if (!esegui) { console.log('\nProva a vuoto: nessuna scrittura. --esegui per scrivere.'); return }

    const ora = new Date()
    fs.mkdirSync(CARTELLA, { recursive: true })
    const file = path.join(CARTELLA, `${PREFISSO}${ora.toISOString().replace(/[:.]/g, '-')}.json`)
    fs.writeFileSync(file, JSON.stringify({ creato: ora.toISOString(), gdo: gdos.map(g => g.id), prima }, null, 1))
    console.log(`File di ripristino: ${file}`)

    for (const g of gdos) {
        const n = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'scorta:' + g.id}))`)
            await tx.update(users).set({ scortaAttiva: false }).where(eq(users.id, g.id))
            const ids = prima[g.id].map(l => l.id)
            let fatti: string[] = []
            for (let i = 0; i < ids.length; i += 300) {
                const r = await tx.update(leads).set({ scortaStato: 'visibile', scortaDal: null })
                    .where(and(inArray(leads.id, ids.slice(i, i + 300)), daRendereVisibili(g.id)))
                    .returning({ id: leads.id })
                fatti = fatti.concat(r.map(x => x.id))
            }
            await tx.insert(gdoScortaMovimenti).values({
                id: crypto.randomUUID(), companyId: FENICE, userId: g.id, tipo: 'spenta', quanti: fatti.length, leadIds: fatti, createdAt: ora,
            })
            return fatti.length
        })
        console.log(`GDO ${g.codice}: riserva spenta, ${n} lead resi visibili`)
    }
    console.log(`Per annullare: --ripristina ${file} --esegui`)
}

async function ripristina(esegui: boolean) {
    const file = process.argv[process.argv.indexOf('--ripristina') + 1]
    if (!file || file.startsWith('--')) throw new Error('Serve il file')
    const d = JSON.parse(fs.readFileSync(file, 'utf8')) as { gdo: string[]; prima: Record<string, Array<{ id: string; scortaStato: string | null; scortaDal: string | null }>> }
    console.log(`Ripristino da ${file}: ${d.gdo.length} GDO (riserva riaccesa; lead rimessi com'erano se ancora del GDO, mai chiamati e visibili).`)
    if (!esegui) { console.log('Prova a vuoto. --esegui per scrivere.'); return }
    for (const gdoId of d.gdo) {
        const n = await db.transaction(async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'scorta:' + gdoId}))`)
            await tx.update(users).set({ scortaAttiva: true }).where(eq(users.id, gdoId))
            let k = 0
            for (const l of d.prima[gdoId] ?? []) {
                const r = await tx.update(leads)
                    .set({ scortaStato: l.scortaStato, scortaDal: l.scortaDal ? new Date(l.scortaDal) : null })
                    .where(and(eq(leads.id, l.id), eq(leads.assignedToId, gdoId), eq(leads.callCount, 0), eq(leads.scortaStato, 'visibile'), ne(leads.status, 'REJECTED')))
                    .returning({ id: leads.id })
                k += r.length
            }
            return k
        })
        console.log(`GDO ${gdoId}: riserva riaccesa, ${n} lead ripristinati`)
    }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1) })
