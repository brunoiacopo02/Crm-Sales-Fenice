// Pool database di dicembre 2026 (decisioni del titolare, 30/11/2026): regole
// pure, senza DB, testate in regole.test.ts. Le letture e le scritture sono in
// assegnaPool.ts, scartati3nr.ts e syncMese.ts.
//
//  - Pool 1 «Database settembre 2026» (DB_2026_09): il sync dei pool database
//    con due esclusioni in più, solo per quel mese (ESCLUSIONI_EXTRA_PER_MESE).
//  - Pool 2 «Database con app passato (3NR ottobre)» (DB_3NR_2026_10): una
//    scheda NUOVA per ogni persona scartata dalle Conferme per 3 NR a ottobre.
//  - Distribuzione automatica: ogni `ogni` ridati dati a un GDO, `n` lead per
//    pool allo stesso GDO (appSettings `distribuzione_pool_ridati`).
//  - Ricarica: GDO con `soglia` o meno lead da chiamare in prima chiamata →
//    `n` lead per pool (10 + 10), con compensazione fra pool
//    (appSettings `ricarica_pool_gdo`).

import { normalizePhoneLenient, normalizePhoneStrict } from '@/lib/phoneNormalize'

export const BUCKET_POOL_SETTEMBRE = 'DB_2026_09'
export const BUCKET_POOL_3NR = 'DB_3NR_2026_10'
export const LABEL_POOL_3NR = 'Database con app passato (3NR ottobre)'

/**
 * Nome che il GDO legge al posto del funnel per i lead di certi pool (il
 * funnel nel DB resta 'Database', così KPI e logiche dei database valgono).
 */
export const ETICHETTA_POOL_PER_GDO: Readonly<Record<string, string>> = {
    [BUCKET_POOL_3NR]: 'Database con app passato',
}

/** Etichetta del pool da mostrare al GDO, null se il bucket non ne ha una. */
export function etichettaPoolPerGdo(launchBucket: string | null | undefined): string | null {
    if (!launchBucket) return null
    return ETICHETTA_POOL_PER_GDO[launchBucket] ?? null
}

/**
 * Chiave di confronto dei telefoni: la stessa forma che il sync dei pool scrive
 * in `leads.phone` (normalizzato, senza +39). null se non ci sono cifre.
 */
export function chiaveTelefono(raw: string | null | undefined): string | null {
    const s = String(raw ?? '').trim()
    if (!s) return null
    const n = normalizePhoneStrict(s) ?? normalizePhoneLenient(s)
    if (!n) return null
    return n.startsWith('+39') ? n.slice(3) : n
}

// ── Pool 1: esclusioni in più per mese ─────────────────────────────────────

export interface EsclusioniExtraMese {
    /** Liste AC da escludere per id, con il nome atteso (trim + minuscolo) come verifica. */
    liste: ReadonlyArray<{ id: string; nomeAtteso: string }>
    /** Escludere i telefoni delle schede scartate dalle Conferme per 3 NR nel mese dato (YYYY-MM, ora di Roma). */
    scartati3nrDelMese?: string
}

/**
 * Esclusioni in più del sync, SOLO per i mesi elencati: gli altri mesi
 * sincronizzano con le regole di sempre. Titolare 30/11/2026, Pool 1:
 * fuori gli iscritti alla lista AC 132 «Lancio Web Developer AI» e chi ha una
 * scheda scartata per 3 NR a ottobre 2026 (quelli vanno nel Pool 2). Niente
 * altro.
 */
export const ESCLUSIONI_EXTRA_PER_MESE: Readonly<Record<string, EsclusioniExtraMese>> = {
    '2026-09': {
        liste: [{ id: '132', nomeAtteso: 'lancio web developer ai' }],
        scartati3nrDelMese: '2026-10',
    },
}

export function esclusioniExtraPerMese(monthKey: string): EsclusioniExtraMese | null {
    return ESCLUSIONI_EXTRA_PER_MESE[monthKey] ?? null
}

// ── Pool 2: schede nuove dagli scartati 3NR ────────────────────────────────

export interface SchedaScartata3nr {
    id: string
    name: string
    phone: string
    email: string | null
    acContactId: string | null
    salespersonOutcome: string | null
    isTest: boolean
    companyId: string
    /** Ora dell'evento conferme_auto_discarded_3nr (il più recente del mese). */
    scartatoIl: Date
}

export interface SchedaPool3nr {
    chiave: string
    name: string
    phone: string
    email: string | null
    acContactId: string | null
    /** La scheda vecchia da cui viene (la più recente scartata con quel telefono). */
    schedaVecchiaId: string
    /** Tutte le schede vecchie con quel telefono. */
    schedeVecchie: string[]
    scartatoIl: Date
}

export interface PianoPool3nr {
    nuove: SchedaPool3nr[]
    saltateChiuso: string[]
    saltateProva: string[]
    saltateSenzaTelefono: string[]
    giaNelPool: number
}

/**
 * Le schede da creare nel Pool 2. Una per telefono (chiaveTelefono); per i
 * doppioni vale la scheda scartata più di recente, l'acContactId si prende da
 * qualunque scheda del gruppo che lo abbia. Si salta: chi ha Chiuso sulla
 * stessa scheda (titolare), le schede di prova o di un'altra azienda, chi non
 * ha telefono, i telefoni e gli acContactId già nel pool (idempotenza).
 * Ordine: scartati prima → prima nel pool (FIFO della pesca).
 */
export function pianoPool3nr(
    schede: readonly SchedaScartata3nr[],
    giaNelPool: { chiavi: ReadonlySet<string>; acContactIds: ReadonlySet<string> },
    companyId = 'fenice',
): PianoPool3nr {
    const piano: PianoPool3nr = { nuove: [], saltateChiuso: [], saltateProva: [], saltateSenzaTelefono: [], giaNelPool: 0 }
    const gruppi = new Map<string, SchedaScartata3nr[]>()
    for (const s of schede) {
        if (s.isTest || s.companyId !== companyId) { piano.saltateProva.push(s.id); continue }
        if (s.salespersonOutcome === 'Chiuso') { piano.saltateChiuso.push(s.id); continue }
        const k = chiaveTelefono(s.phone)
        if (!k) { piano.saltateSenzaTelefono.push(s.id); continue }
        const g = gruppi.get(k)
        if (g) g.push(s)
        else gruppi.set(k, [s])
    }
    const acUsati = new Set(giaNelPool.acContactIds)
    for (const [chiave, gruppo] of gruppi) {
        const ordinato = [...gruppo].sort((a, b) => b.scartatoIl.getTime() - a.scartatoIl.getTime() || (a.id < b.id ? -1 : 1))
        const capo = ordinato[0]
        const acDelGruppo = ordinato.map(s => s.acContactId).filter((x): x is string => !!x)
        if (giaNelPool.chiavi.has(chiave) || acDelGruppo.some(a => giaNelPool.acContactIds.has(a))) {
            piano.giaNelPool++
            continue
        }
        // Un acContactId può comparire una volta sola nel bucket (indice unico):
        // se due telefoni diversi hanno lo stesso contatto AC, il secondo resta senza.
        const ac = acDelGruppo.find(a => !acUsati.has(a)) ?? null
        if (ac) acUsati.add(ac)
        piano.nuove.push({
            chiave,
            name: capo.name?.trim() || 'Lead senza nome',
            // Forma normalizzata, come il sync del Pool 1 (senza +39).
            phone: chiave,
            email: capo.email?.trim() || ordinato.find(s => s.email?.trim())?.email?.trim() || null,
            acContactId: ac,
            schedaVecchiaId: capo.id,
            schedeVecchie: ordinato.map(s => s.id),
            scartatoIl: capo.scartatoIl,
        })
    }
    piano.nuove.sort((a, b) => a.scartatoIl.getTime() - b.scartatoIl.getTime() || (a.chiave < b.chiave ? -1 : 1))
    return piano
}

// ── Impostazioni (appSettings) ─────────────────────────────────────────────

export const CHIAVE_DISTRIBUZIONE = 'distribuzione_pool_ridati'
export const CHIAVE_RICARICA = 'ricarica_pool_gdo'

/** Solo i bucket dei pool database: mai un lancio o un bucket qualunque. */
const BUCKET_DATABASE = /^DB_[A-Z0-9_]+$/

export interface RichiestaPool { bucket: string; n: number }

export interface ImpostazioneDistribuzione {
    attivo: boolean
    ogni: number
    pool: RichiestaPool[]
    /** Se un pool non ha abbastanza lead, i mancanti si prendono dagli altri (titolare 30/11/2026). */
    compensa: boolean
}

export const DISTRIBUZIONE_SPENTA: ImpostazioneDistribuzione = { attivo: false, ogni: 3, pool: [], compensa: true }

/** Valori iniziali decisi dal titolare il 30/11/2026: ogni 3 ridati, 1 dal Pool 1 e 1 dal Pool 2. */
export const DISTRIBUZIONE_INIZIALE: ImpostazioneDistribuzione = {
    attivo: true,
    ogni: 3,
    pool: [{ bucket: BUCKET_POOL_SETTEMBRE, n: 1 }, { bucket: BUCKET_POOL_3NR, n: 1 }],
    compensa: true,
}

const intero = (v: unknown, min: number, max: number): number | null => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    if (!Number.isInteger(n) || n < min || n > max) return null
    return n
}

/** Elenco di pool { bucket, n }: null se anche uno solo è fuori regola. */
function parsePool(v: unknown, maxN: number): RichiestaPool[] | null {
    if (!Array.isArray(v)) return null
    const pool: RichiestaPool[] = []
    for (const p of v) {
        const bucket = typeof p?.bucket === 'string' ? p.bucket.trim() : ''
        const n = intero(p?.n, 0, maxN)
        if (!BUCKET_DATABASE.test(bucket) || n === null) return null
        if (pool.some(x => x.bucket === bucket)) return null
        if (n > 0) pool.push({ bucket, n })
    }
    return pool
}

/**
 * Legge l'impostazione della distribuzione. Assente, illeggibile o con valori
 * fuori misura → spenta (un errore di battitura non deve dare lead a nessuno).
 * `compensa` assente vale true (decisione del titolare).
 */
export function parseDistribuzione(raw: string | null | undefined): ImpostazioneDistribuzione {
    if (!raw) return DISTRIBUZIONE_SPENTA
    let v: any
    try { v = JSON.parse(raw) } catch { return DISTRIBUZIONE_SPENTA }
    if (!v || typeof v !== 'object') return DISTRIBUZIONE_SPENTA
    const ogni = intero(v.ogni, 1, 1000)
    const pool = parsePool(v.pool, 50)
    if (ogni === null || pool === null) return DISTRIBUZIONE_SPENTA
    return { attivo: v.attivo === true, ogni, pool, compensa: v.compensa !== false }
}

/**
 * Compensazione fra pool (titolare 30/11/2026): dopo il primo giro, i lead che
 * mancano (richiesti meno presi) si chiedono, in ordine, ai pool che hanno dato
 * tutto quello che si era chiesto (gli altri sono già vuoti). Ogni pool riceve
 * tutto il mancante rimasto: quello che non dà passa al pool successivo.
 */
export async function pescaCompensata(
    richieste: readonly RichiestaPool[],
    compensa: boolean,
    pesca: (bucket: string, n: number) => Promise<string[]>,
): Promise<Record<string, string[]>> {
    const presi: Record<string, string[]> = {}
    for (const { bucket, n } of richieste) presi[bucket] = n > 0 ? await pesca(bucket, n) : []
    if (!compensa) return presi
    let mancanti = richieste.reduce((t, r) => t + Math.max(0, r.n - presi[r.bucket].length), 0)
    for (const { bucket, n } of richieste) {
        if (mancanti <= 0) break
        // Un pool che non ha dato tutto è vuoto: inutile richiederglielo.
        if (presi[bucket].length < n) continue
        const altri = await pesca(bucket, mancanti)
        presi[bucket] = [...presi[bucket], ...altri]
        mancanti -= altri.length
    }
    return presi
}

/**
 * Un passo del contatore dei ridati di un GDO: +1, e quando arriva a `ogni`
 * scatta la distribuzione e torna a 0. Se nel frattempo `ogni` è stato
 * abbassato e il contatore è già oltre, scatta al ridato successivo.
 * La stessa regola è scritta in SQL in assegnaPool.ts (UPDATE ... RETURNING).
 */
export function passoContatore(contatore: number, ogni: number): { nuovo: number; scatta: boolean } {
    const c = Math.max(0, Math.floor(contatore)) + 1
    if (c >= ogni) return { nuovo: 0, scatta: true }
    return { nuovo: c, scatta: false }
}

/**
 * Turno dei GDO in cui la ricarica può scattare, ora di Roma: una o più finestre.
 * `giorni` ISO: 1 = lunedì ... 6 = sabato, 7 = domenica. Orario [da, a): da incluso, a escluso.
 * Nell'impostazione salvata `turno` può essere una finestra sola (formato vecchio) o un elenco.
 */
export interface FinestraTurno { giorni: number[]; da: string; a: string }
export type TurnoRicarica = FinestraTurno[]

/** Turno dei GDO (titolare): lun-ven 13:30-20:00, sabato 10:00-16:30. */
export const TURNO_GDO: TurnoRicarica = [
    { giorni: [1, 2, 3, 4, 5], da: '13:30', a: '20:00' },
    { giorni: [6], da: '10:00', a: '16:30' },
]

const ORA_HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const minutiDi = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

function parseFinestra(t: any): FinestraTurno | null {
    if (!t || typeof t !== 'object') return null
    if (!Array.isArray(t.giorni) || t.giorni.length === 0) return null
    const giorni = t.giorni.map((g: unknown) => intero(g, 1, 7))
    if (giorni.some((g: number | null) => g === null)) return null
    if (typeof t.da !== 'string' || typeof t.a !== 'string' || !ORA_HHMM.test(t.da) || !ORA_HHMM.test(t.a)) return null
    if (minutiDi(t.da) >= minutiDi(t.a)) return null
    return { giorni: [...new Set(giorni as number[])].sort(), da: t.da, a: t.a }
}

/** Assente → default. Finestra sola (formato vecchio) → elenco di una. Elenco vuoto o con una finestra sbagliata → null. */
function parseTurno(v: unknown): TurnoRicarica | null {
    if (v === undefined) return TURNO_GDO
    if (Array.isArray(v)) {
        if (v.length === 0) return null
        const fin = v.map(parseFinestra)
        return fin.some(f => f === null) ? null : (fin as FinestraTurno[])
    }
    const f = parseFinestra(v)
    return f ? [f] : null
}

const FMT_ROMA = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const GIORNO_ISO: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }

/** `ora` cade nel turno? Giorno e ora di Roma (ora legale compresa). */
export function nelTurno(turno: TurnoRicarica, ora: Date): boolean {
    const parti = FMT_ROMA.formatToParts(ora)
    const giorno = GIORNO_ISO[parti.find(p => p.type === 'weekday')?.value ?? '']
    const minuti = Number(parti.find(p => p.type === 'hour')?.value) * 60 + Number(parti.find(p => p.type === 'minute')?.value)
    return turno.some(f => f.giorni.includes(giorno) && minuti >= minutiDi(f.da) && minuti < minutiDi(f.a))
}

export interface ImpostazioneRicarica {
    attivo: boolean
    soglia: number
    pool: RichiestaPool[]
    compensa: boolean
    intervalloMinuti: number
    turno: TurnoRicarica
}

/** Valori iniziali decisi dal titolare il 30/11/2026: a 5 o meno, 10 dal Pool 1 e 10 dal Pool 2, solo nel turno. */
export const RICARICA_INIZIALE: ImpostazioneRicarica = {
    attivo: true,
    soglia: 5,
    pool: [{ bucket: BUCKET_POOL_SETTEMBRE, n: 10 }, { bucket: BUCKET_POOL_3NR, n: 10 }],
    compensa: true,
    intervalloMinuti: 10,
    turno: TURNO_GDO,
}

export const RICARICA_SPENTA: ImpostazioneRicarica = { ...RICARICA_INIZIALE, attivo: false }

/** Come parseDistribuzione: assente o fuori misura → spenta. soglia, compensa, intervallo e turno hanno un default. */
export function parseRicarica(raw: string | null | undefined): ImpostazioneRicarica {
    if (!raw) return RICARICA_SPENTA
    let v: any
    try { v = JSON.parse(raw) } catch { return RICARICA_SPENTA }
    if (!v || typeof v !== 'object') return RICARICA_SPENTA
    const soglia = v.soglia === undefined ? RICARICA_INIZIALE.soglia : intero(v.soglia, 0, 100)
    const intervalloMinuti = v.intervalloMinuti === undefined ? RICARICA_INIZIALE.intervalloMinuti : intero(v.intervalloMinuti, 1, 24 * 60)
    const pool = parsePool(v.pool, 100)
    const turno = parseTurno(v.turno)
    if (soglia === null || intervalloMinuti === null || pool === null || turno === null) return RICARICA_SPENTA
    return { attivo: v.attivo === true, soglia, pool, compensa: v.compensa !== false, intervalloMinuti, turno }
}

/** Il testo salvato dice attivo=true? Per segnalare nei log un'impostazione accesa che non si legge. */
export function dichiaraAttivo(raw: string | null | undefined): boolean {
    if (!raw) return false
    try { return JSON.parse(raw)?.attivo === true } catch { return false }
}

/**
 * Serve una ricarica? Accesa, dentro il turno dei GDO, `soglia` o meno lead da chiamare in prima
 * chiamata, e l'ultima ricarica di questo GDO più vecchia dell'intervallo
 * minimo (due letture della board insieme non danno 40 lead: la seconda,
 * sotto lock, trova l'ultima ricarica appena scritta).
 */
export function deveRicaricare(p: {
    impostazione: ImpostazioneRicarica
    daChiamare: number
    ultimaRicarica: Date | null
    ora: Date
}): boolean {
    if (!p.impostazione.attivo) return false
    if (!nelTurno(p.impostazione.turno, p.ora)) return false
    if (p.daChiamare > p.impostazione.soglia) return false
    if (p.ultimaRicarica && p.ora.getTime() - p.ultimaRicarica.getTime() < p.impostazione.intervalloMinuti * 60_000) return false
    return true
}
