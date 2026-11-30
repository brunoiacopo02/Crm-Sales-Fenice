// Sync di un pool database mensile da ActiveCampaign (spec 2026-07-20). Spostato
// da actions/databasePoolActions.ts il 30/11/2026 per poterlo provare a vuoto da
// script (scripts/diretta/pool1-sync-settembre.ts): le regole sono le stesse di
// prima. In più, SOLO per i mesi in ESCLUSIONI_EXTRA_PER_MESE (regole.ts), due
// esclusioni decise dal titolare per il Pool 1 (settembre 2026): una lista AC per
// id e i telefoni delle schede scartate per 3 NR nel mese indicato.

import crypto from 'crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { launchPools, leads } from '@/db/schema'
import { acGet } from '@/lib/launchPoolShared'
import { isPlausiblePhone, normalizePhoneLenient, normalizePhoneStrict } from '@/lib/phoneNormalize'
import { esclusioniExtraPerMese } from './regole'
import { telefoniScartati3nr } from './scartati3nr'

export const DB_POOL_COMPANY = 'fenice'
export const DB_POOL_FUNNEL = 'Database' // valore canonico: 13.734 lead storici lo usano già

// --- ESCLUSIONE "GIÀ CLIENTI" ---
// Nomi normalizzati (trim+lowercase) di tag e liste AC che identificano un
// cliente: i loro membri NON entrano mai nei pool database. Config nel codice
// come BLOCKED_LIST_NAMES_NORMALIZED del webhook (default di prodotto, non env).
// Confermati dal PO 2026-07-20 (esplorazione AC: union 2.625+ contatti;
// validazione set 2025: 6.392 nel mese, ~90 clienti esclusi → ~6.272
// importabili, coerente con l'atteso ~6.300 del PO).
export const CLIENT_TAG_NAMES_NORMALIZED: string[] = [
    'cliente',
    'corso-finito',
    'gold',
    'exclusive',
    'advance',
    'sondaggio-cliente',
]
export const CLIENT_LIST_NAMES_NORMALIZED: string[] = [
    'clienti',
    'clienti-save',
    'studenti - social media manager',
    'studenti - copywriter',
    'studenti - sales rappresentative',
    'studenti - e-commerce manager',
    'collocamento studente',
    'clienti lancio nuovo corso 497',
    'iscritti nuovo percorso 497',
    'clienti corso intelligenza artificiale nuovo',
    'clienti black friday 2025 (masterclass con il commercialista)',
    'clienti data analyst lezione live',
    'lista studenti corso data analyst (per mail lezioni live)',
    'studenti corso project manager',
    'studenti abb',
    "studenti iscritti all'abbonamento mensile",
    'clienti data analyst 2026 (marta)',
    'lista stage',
]

const MESI_IT = ['Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
    'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre']

export function bucketForMonth(monthKey: string): string {
    return 'DB_' + monthKey.replace('-', '_')
}

export function labelForMonth(monthKey: string): string {
    const [y, m] = monthKey.split('-').map(Number)
    return `Database ${MESI_IT[m - 1]} ${y}`
}

export type DatabaseSyncReport = {
    ok: boolean
    imported: number
    skippedClienti: number
    skippedExisting: number
    skippedNoPhone: number
    /** Esclusi perché iscritti a una lista AC in più del mese (Pool 1: lista 132). */
    skippedListeExtra: number
    /** Esclusi perché lo stesso telefono ha una scheda scartata per 3 NR (Pool 1: ottobre). */
    skippedScartati3nr: number
    totalMonth: number
    errors: string[]
}

export function reportVuoto(): DatabaseSyncReport {
    return {
        ok: false, imported: 0, skippedClienti: 0, skippedExisting: 0, skippedNoPhone: 0,
        skippedListeExtra: 0, skippedScartati3nr: 0, totalMonth: 0, errors: [],
    }
}

/** Membri di una lista AC (tutti gli stati), paginazione difensiva con hard-cap 50.000. */
async function membriLista(listId: string, into: Set<string>): Promise<void> {
    for (let offset = 0; offset < 50000; offset += 100) {
        const page = await acGet(`/contacts?listid=${listId}&status=-1&limit=100&offset=${offset}`)
        const contacts = Array.isArray(page.contacts) ? page.contacts : []
        if (contacts.length === 0) break
        for (const c of contacts) if (c?.id != null) into.add(String(c.id))
        if (contacts.length < 100) break
    }
}

// Scarica UNA volta i membri dei tag/liste "cliente" → Set di contactId da
// escludere. Lookup per-contatto impraticabile: 6300 contatti a ~5 req/s
// sarebbero 20+ minuti. Tag/lista configurata ma non trovata per nome = errore
// bloccante (meglio fermarsi che importare clienti).
async function buildClientExclusionSet(): Promise<Set<string>> {
    const excluded = new Set<string>()
    if (CLIENT_TAG_NAMES_NORMALIZED.length === 0 && CLIENT_LIST_NAMES_NORMALIZED.length === 0) {
        return excluded
    }

    const tagIds: string[] = []
    if (CLIENT_TAG_NAMES_NORMALIZED.length > 0) {
        const found = new Map<string, string>() // nameNorm -> id
        for (let offset = 0; offset < 2000; offset += 100) {
            const res = await acGet(`/tags?limit=100&offset=${offset}`)
            const tags = Array.isArray(res.tags) ? res.tags : []
            if (tags.length === 0) break
            for (const t of tags) {
                const nameNorm = String(t?.tag ?? '').trim().toLowerCase()
                if (CLIENT_TAG_NAMES_NORMALIZED.includes(nameNorm) && t?.id != null) found.set(nameNorm, String(t.id))
            }
            if (tags.length < 100) break
        }
        for (const name of CLIENT_TAG_NAMES_NORMALIZED) {
            const id = found.get(name)
            if (!id) throw new Error(`Tag cliente "${name}" non trovato su ActiveCampaign`)
            tagIds.push(id)
        }
    }

    const listIds: string[] = []
    if (CLIENT_LIST_NAMES_NORMALIZED.length > 0) {
        const found = new Map<string, string>()
        for (let offset = 0; offset < 500; offset += 100) {
            const res = await acGet(`/lists?limit=100&offset=${offset}`)
            const lists = Array.isArray(res.lists) ? res.lists : []
            if (lists.length === 0) break
            for (const l of lists) {
                const nameNorm = String(l?.name ?? '').trim().toLowerCase()
                if (CLIENT_LIST_NAMES_NORMALIZED.includes(nameNorm) && l?.id != null) found.set(nameNorm, String(l.id))
            }
            if (lists.length < 100) break
        }
        for (const name of CLIENT_LIST_NAMES_NORMALIZED) {
            const id = found.get(name)
            if (!id) throw new Error(`Lista clienti "${name}" non trovata su ActiveCampaign`)
            listIds.push(id)
        }
    }

    // Membri: paginazione difensiva con hard-cap 50.000 per sorgente.
    for (const tagId of tagIds) {
        for (let offset = 0; offset < 50000; offset += 100) {
            const page = await acGet(`/contacts?tagid=${tagId}&limit=100&offset=${offset}`)
            const contacts = Array.isArray(page.contacts) ? page.contacts : []
            if (contacts.length === 0) break
            for (const c of contacts) if (c?.id != null) excluded.add(String(c.id))
            if (contacts.length < 100) break
        }
    }
    for (const listId of listIds) await membriLista(listId, excluded)
    return excluded
}

/**
 * Esclusioni in più del mese (solo i mesi in ESCLUSIONI_EXTRA_PER_MESE).
 * Una lista configurata che non c'è, o con un nome diverso da quello atteso,
 * è un errore bloccante: meglio fermarsi che importare chi andava escluso.
 */
async function buildEsclusioniExtra(monthKey: string, companyId: string): Promise<{ contatti: Set<string>; telefoni: Set<string>; descrizione: string[] }> {
    const out = { contatti: new Set<string>(), telefoni: new Set<string>(), descrizione: [] as string[] }
    const extra = esclusioniExtraPerMese(monthKey)
    if (!extra) return out
    for (const l of extra.liste) {
        let nome = ''
        try {
            const res = await acGet(`/lists/${l.id}`)
            nome = String(res?.list?.name ?? '').trim().toLowerCase()
        } catch (e: any) {
            throw new Error(`Lista AC ${l.id} non leggibile: ${e?.message || e}`)
        }
        if (nome !== l.nomeAtteso) throw new Error(`Lista AC ${l.id}: nome "${nome}", atteso "${l.nomeAtteso}"`)
        const prima = out.contatti.size
        await membriLista(l.id, out.contatti)
        out.descrizione.push(`lista AC ${l.id} «${nome}»: ${out.contatti.size - prima} iscritti`)
    }
    if (extra.scartati3nrDelMese) {
        out.telefoni = await telefoniScartati3nr(extra.scartati3nrDelMese, companyId)
        if (out.telefoni.size === 0) throw new Error(`Nessun telefono scartato 3NR in ${extra.scartati3nrDelMese}: lettura sospetta, mi fermo`)
        out.descrizione.push(`telefoni scartati 3NR ${extra.scartati3nrDelMese}: ${out.telefoni.size}`)
    }
    return out
}

/**
 * Il sync vero: scarica i contatti AC creati nel mese, esclude clienti (e le
 * esclusioni in più del mese), deduplica nel bucket e inserisce. Con `dryRun`
 * non scrive niente (né lead né registro) e `imported` conta i lead che
 * entrerebbero. I controlli di ruolo/azienda li fa il chiamante.
 */
export async function eseguiSyncMese(p: {
    companyId: string
    monthKey: string
    userId: string | null
    dryRun?: boolean
    /** Solo per la prova a vuoto: riceve le righe che entrerebbero. */
    onDaInserire?: (righe: Array<typeof leads.$inferInsert>) => void
    log?: (riga: string) => void
}): Promise<DatabaseSyncReport> {
    const report = reportVuoto()
    const { companyId, monthKey } = p
    const bucket = bucketForMonth(monthKey)

    // Range date per il filtro AC, allargato di 1 giorno per lato: la semantica
    // timezone di created_before/after non è garantita, il taglio ESATTO al mese
    // lo fa il check su cdate (prefisso YYYY-MM) contatto per contatto.
    const [y, m] = monthKey.split('-').map(Number)
    const monthStart = new Date(Date.UTC(y, m - 1, 1))
    const nextMonthStart = new Date(Date.UTC(y, m, 1))
    const dayBefore = new Date(monthStart.getTime() - 24 * 3600 * 1000)
    const dayAfter = new Date(nextMonthStart.getTime() + 24 * 3600 * 1000)
    const fmt = (d: Date) => d.toISOString().slice(0, 10)

    let clientSet: Set<string>
    let extra: Awaited<ReturnType<typeof buildEsclusioniExtra>>
    try {
        clientSet = await buildClientExclusionSet()
    } catch (e: any) {
        report.errors.push(`Esclusione clienti non costruibile: ${e?.message || e}`)
        return report
    }
    try {
        extra = await buildEsclusioniExtra(monthKey, companyId)
    } catch (e: any) {
        report.errors.push(`Esclusioni del mese non costruibili: ${e?.message || e}`)
        return report
    }
    for (const d of extra.descrizione) p.log?.(`esclusione in più: ${d}`)

    // Dedup SOLO dentro al bucket (idempotenza re-sync). Niente dedup sul resto
    // del CRM: decisione PO 2026-07-20, i duplicati cross-funnel vanno richiamati.
    const existingRows = await db
        .select({ acContactId: leads.acContactId, phone: leads.phone })
        .from(leads)
        .where(and(
            eq(leads.companyId, companyId),
            eq(leads.launchBucket, bucket),
        ))
    const existingIds = new Set(existingRows.map(r => r.acContactId).filter(Boolean) as string[])
    const existingPhones = new Set(existingRows.map(r => r.phone))

    type NewLeadRow = typeof leads.$inferInsert
    const toInsert: NewLeadRow[] = []
    const importedContactIds: string[] = []

    let hitPaginationCap = true
    try {
        for (let offset = 0; offset < 20000; offset += 100) {
            const page = await acGet(
                `/contacts?filters[created_after]=${fmt(dayBefore)}&filters[created_before]=${fmt(dayAfter)}&limit=100&offset=${offset}`
            )
            const contacts = Array.isArray(page.contacts) ? page.contacts : []
            if (contacts.length === 0) { hitPaginationCap = false; break }

            for (const c of contacts) {
                const contactId = String(c?.id ?? '')
                if (!contactId) continue
                // Taglio esatto al mese richiesto (cdate es. "2025-09-15T10:33:00-05:00")
                if (!String(c?.cdate ?? '').startsWith(monthKey)) continue
                report.totalMonth++

                if (clientSet.has(contactId)) { report.skippedClienti++; continue }
                if (extra.contatti.has(contactId)) { report.skippedListeExtra++; continue }
                if (existingIds.has(contactId)) { report.skippedExisting++; continue }

                const rawPhone = String(c?.phone || '').trim()
                const phoneStrict = normalizePhoneStrict(rawPhone)
                const phoneFinalNormalized = phoneStrict ?? normalizePhoneLenient(rawPhone)
                const phoneFinal = phoneFinalNormalized?.startsWith('+39')
                    ? phoneFinalNormalized.slice(3)
                    : phoneFinalNormalized
                if (!rawPhone || !phoneFinal) { report.skippedNoPhone++; continue }
                // phoneFinal è già nella forma di chiaveTelefono (regole.ts).
                if (extra.telefoni.has(phoneFinal)) { report.skippedScartati3nr++; continue }
                if (existingPhones.has(phoneFinal)) { report.skippedExisting++; continue }

                const firstName = String(c?.firstName || '').trim()
                const lastName = String(c?.lastName || '').trim()
                const fullName = [firstName, lastName].filter(Boolean).join(' ').trim() || 'Lead senza nome'
                const email = String(c?.email || '').trim() || null

                existingIds.add(contactId)
                existingPhones.add(phoneFinal)
                importedContactIds.push(contactId)
                toInsert.push({
                    id: crypto.randomUUID(),
                    name: fullName,
                    email,
                    phone: phoneFinal,
                    phoneSuspicious: !isPlausiblePhone(phoneStrict),
                    funnel: DB_POOL_FUNNEL,
                    source: 'activecampaign',
                    acContactId: contactId,
                    launchBucket: bucket,
                    status: 'NEW',
                    assignedToId: null,
                    companyId,
                })
            }
            if (contacts.length < 100) { hitPaginationCap = false; break }
        }
        if (hitPaginationCap) {
            report.errors.push('Attenzione: raggiunto il limite di sicurezza di 20.000 contatti — mese non scaricato per intero, riclicca per verificare.')
        }
    } catch (e: any) {
        report.errors.push(`Errore AC durante il download dei contatti: ${e?.message || e} — importati quelli scaricati finora, riclicca per riprendere.`)
    }

    if (p.dryRun) {
        p.onDaInserire?.(toInsert)
        report.imported = toInsert.length
        report.ok = report.errors.length === 0
        return report
    }

    // Re-check pre-insert anti doppio-sync (pattern BS: il download dura minuti,
    // due sync paralleli non si vedono; ultimo sguardo al DB prima dell'insert).
    if (toInsert.length > 0 && importedContactIds.length > 0) {
        const recheck = new Set<string>()
        for (let i = 0; i < importedContactIds.length; i += 500) {
            const rows = await db
                .select({ acContactId: leads.acContactId })
                .from(leads)
                .where(and(
                    eq(leads.companyId, companyId),
                    eq(leads.launchBucket, bucket),
                    inArray(leads.acContactId, importedContactIds.slice(i, i + 500)),
                ))
            for (const r of rows) if (r.acContactId) recheck.add(r.acContactId)
        }
        if (recheck.size > 0) {
            const before = toInsert.length
            for (let i = toInsert.length - 1; i >= 0; i--) {
                if (recheck.has(toInsert[i].acContactId as string)) toInsert.splice(i, 1)
            }
            report.skippedExisting += before - toInsert.length
        }
    }

    for (let i = 0; i < toInsert.length; i += 500) {
        const chunk = toInsert.slice(i, i + 500)
        // ON CONFLICT DO NOTHING sull'indice parziale: un sync concorrente che
        // ha vinto la corsa non fa fallire questo, e imported conta i soli
        // inserimenti reali.
        const inserted = await db.insert(leads).values(chunk)
            .onConflictDoNothing()
            .returning({ id: leads.id })
        report.imported += inserted.length
        report.skippedExisting += chunk.length - inserted.length
    }

    // Niente riga registro per sync falliti a vuoto o mesi senza contatti.
    if (report.imported > 0 || report.totalMonth > 0) {
        // Upsert atomico sul vincolo (companyId, bucket): il primo sync crea la
        // riga, i successivi (o un mese rimosso e ri-sincronizzato) la de-archiviano.
        await db.insert(launchPools).values({
            id: crypto.randomUUID(),
            companyId,
            bucket,
            kind: 'DATABASE_MONTH',
            label: labelForMonth(monthKey),
            monthKey,
            createdBy: p.userId,
        }).onConflictDoUpdate({
            target: [launchPools.companyId, launchPools.bucket],
            set: { archivedAt: null, archivedBy: null },
        })
    }

    report.ok = report.errors.length === 0
    return report
}
