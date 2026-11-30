// Parte del Pool 1 riservata al bot (titolare 30/11/2026, contratto bot v1.19).
//
// Fra i contatti di un pool database (es. `DB_2026_09`) chi a settembre-ottobre aveva GIA'
// RISPOSTO al bot ha la precedenza per il bot:
// 1. PRENOTAZIONE (scripts/diretta/prenota-pool-al-bot.ts, mensile): i lead scelti passano
//    all'account bot nell'infornata a senso unico del mese (`DATABASE_POOL_BOT_202612`),
//    stato NEW e nessun evento DATABASE_BOT = "in attesa di apertura". Escono cosi' dal
//    pool dei GDO (che pesca solo `assignedToId IS NULL`) e, a senso unico, non ci tornano.
// 2. SPINTA (poolAlBot.ts, dentro il cron orario marketing-coda-bot): a ogni giro alcuni
//    prenotati vanno al bot con `database: true, pool: <bucket>`.
//
// Chi conta le aperture di oggi e' il BOT (`app_settings.database_bot.pool_per_numero`,
// 5 a numero): solo lui sa quali numeri oggi possono aprire (HIGH, fuori pausa, tetto > 0,
// `pool_numeri`). Il CRM spinge finche' il bot risponde "non adesso" e si ferma: una
// spinta in piu' all'ora quando la quota e' piena, nessun conteggio doppio che possa
// divergere da quello vero.
//
// ORDINE DI RILASCIO (revisione 30/11/2026): `pool_al_bot` nel CRM si accende SOLO dopo il
// deploy del bot v1.19 verificato. Un bot vecchio ignorerebbe `pool` e aprirebbe questi
// lead come database del marketing, con i tetti e i numeri del marketing.
//
// Modulo puro (testato in regole.test.ts).

import type { AzioneDatabase } from '@/lib/marketingQueue/database'

/** Chiave in `appSettings` del CRM (JSON). Assente o illeggibile = spento. */
export const POOL_AL_BOT_KEY = 'pool_al_bot'

/** Prefisso delle infornate mensili: `DATABASE_POOL_BOT_` + AAAAMM (3NR: `DATABASE_POOL_BOT_3NR_` + AAAAMM). */
export const PREFISSO_BATCH_POOL_BOT = 'DATABASE_POOL_BOT_'
/** Il tratto delle infornate dei pool 3NR (titolare 30/11/2026). */
export const TRATTO_BATCH_3NR = '3NR_'
/** Prefisso dei bucket dei pool 3NR (`DB_3NR_2026_10`): stessa regola del bot (`ePool3nr`). */
export const PREFISSO_BUCKET_3NR = 'DB_3NR_'

/** Evento della prenotazione (oltre ad ASSIGNED) e del rilascio al pool. */
export const VIA_PRENOTAZIONE = 'pool_al_bot_prenotazione'
export const EVENTO_POOL_BOT_RILASCIATO = 'POOL_BOT_RILASCIATO'

export const SCAGLIONE_POOL_DEFAULT = 5
/** Spinte di uno stesso lead (chat ancora viva, errori) oltre le quali non si riprova piu'. */
export const MAX_SPINTE_POOL = 10

export interface ConfigPoolAlBot {
    attivo: boolean
    /** Le infornate mensili da spingere (di solito una: quella del mese). */
    batch: string[]
    /** Spinte al massimo per giro del cron (il tetto vero al giorno lo tiene il bot). */
    scaglione: number
}

export const CONFIG_POOL_SPENTO: ConfigPoolAlBot = { attivo: false, batch: [], scaglione: SCAGLIONE_POOL_DEFAULT }

/** Infornata mensile valida: `DATABASE_POOL_BOT_AAAAMM` (o `DATABASE_POOL_BOT_3NR_AAAAMM`) con un mese vero. */
export function eBatchPoolBot(b: unknown): b is string {
    if (typeof b !== 'string') return false
    const m = new RegExp(`^${PREFISSO_BATCH_POOL_BOT}(?:${TRATTO_BATCH_3NR})?(\\d{4})(\\d{2})$`).exec(b)
    return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 12
}

/** Infornata dei pool 3NR (`DATABASE_POOL_BOT_3NR_AAAAMM`). */
export function eBatch3nr(b: unknown): boolean {
    return eBatchPoolBot(b) && b.startsWith(`${PREFISSO_BATCH_POOL_BOT}${TRATTO_BATCH_3NR}`)
}

export function eBucket3nr(bucket: string | null | undefined): boolean {
    return typeof bucket === 'string' && bucket.toUpperCase().startsWith(PREFISSO_BUCKET_3NR)
}

/**
 * Bucket e infornata devono essere dello stesso tipo: un pool 3NR va solo in un'infornata
 * 3NR (il bot lo apre col template dedicato e la sua quota), e viceversa. null = va bene.
 */
export function problemaBucketBatch(bucket: string, batch: string): string | null {
    if (eBucket3nr(bucket) !== eBatch3nr(batch)) {
        return `il bucket ${bucket} e l'infornata ${batch} non sono dello stesso tipo (3NR con DATABASE_POOL_BOT_3NR_AAAAMM, gli altri con DATABASE_POOL_BOT_AAAAMM)`
    }
    return null
}

/**
 * La quota per numero del bucket, dal file del bot: `pool_quote` del bot se c'e' (es.
 * {"DB_2026_09":3,"DB_3NR_2026_10":2}), altrimenti `pool_per_numero` (mai per un 3NR: senza
 * `pool_quote` il bot non apre i 3NR).
 */
export function perNumeroDelBucket(f: FileTelefoniBot, bucket: string): number {
    const b = bucket.toUpperCase()
    if (f.quote) return f.quote[b] ?? 0
    return eBucket3nr(b) ? 0 : f.perNumero
}

/**
 * `appSettings.pool_al_bot`, per esempio
 * `{"attivo":true,"batch":["DATABASE_POOL_BOT_202612"],"scaglione":5}`.
 * Fallisce verso lo spento: JSON rotto, `attivo` non true, nessuna infornata valida.
 */
export function parseConfigPoolAlBot(raw: string | null | undefined): ConfigPoolAlBot {
    if (!raw) return { ...CONFIG_POOL_SPENTO }
    let o: unknown
    try { o = JSON.parse(raw) } catch { return { ...CONFIG_POOL_SPENTO } }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { ...CONFIG_POOL_SPENTO }
    const c = o as Record<string, unknown>
    const batch = Array.isArray(c.batch) ? [...new Set(c.batch.filter(eBatchPoolBot))] : []
    const n = typeof c.scaglione === 'number' ? c.scaglione : NaN
    return {
        attivo: c.attivo === true && batch.length > 0,
        batch,
        scaglione: Number.isInteger(n) && n > 0 && n <= 50 ? n : SCAGLIONE_POOL_DEFAULT,
    }
}

/** Giorni del mese dell'infornata (`DATABASE_POOL_BOT_202612` → 31). */
export function giorniDelMeseBatch(batch: string): number {
    if (!eBatchPoolBot(batch)) throw new Error(`infornata non valida: ${batch}`)
    const anno = Number(batch.slice(-6, -2)), mese = Number(batch.slice(-2))
    return new Date(Date.UTC(anno, mese, 0)).getUTCDate()
}

/**
 * La quota del mese (titolare 30/11/2026): giorni del mese x numeri ammessi al pool x
 * `pool_per_numero`. Dicembre con 6 numeri: 31 x 6 x 5 = 930; con lo 0042, 7 numeri: 1.085.
 * I database del marketing sono in piu' e non contano qui.
 */
export function quotaDelMese(i: { giorni: number; numeri: number; perNumero: number }): number {
    return Math.max(0, Math.trunc(i.giorni)) * Math.max(0, Math.trunc(i.numeri)) * Math.max(0, Math.trunc(i.perNumero))
}

/**
 * Giorni dal giorno `daGiorno` (AAAA-MM-GG, compreso) alla fine del mese dell'infornata.
 * Serve al secondo lancio di meta' mese (entra lo 0042): la quota si calcola sui soli
 * giorni rimasti e si confronta con i prenotati ancora IN ATTESA, non con tutti.
 */
export function giorniRimastiBatch(batch: string, daGiorno: string): number {
    const giorni = giorniDelMeseBatch(batch)
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(daGiorno)
    if (!m || `${m[1]}${m[2]}` !== batch.slice(-6)) throw new Error(`--da-giorno ${daGiorno} non e' nel mese di ${batch}`)
    const g = Number(m[3])
    if (g < 1 || g > giorni) throw new Error(`--da-giorno ${daGiorno} non valido`)
    return giorni - g + 1
}

/**
 * Quanti prenotarne adesso: la differenza fra la quota e i prenotati che contano (tutti
 * quelli del mese al primo lancio; quelli ancora in attesa di apertura con `--da-giorno`).
 */
export function daPrenotare(i: { quota: number; giaPrenotati: number; disponibili: number }): number {
    return Math.max(0, Math.min(i.quota - i.giaPrenotati, i.disponibili))
}

/** Il file del bot vale 24 ore: i numeri ammessi e la quota cambiano. */
export const VALIDITA_FILE_MS = 24 * 3600_000

/**
 * Il file si puo' usare? Non piu' vecchio di 24 ore e con i numeri presi dalla lista che ci
 * si aspetta (`pool_numeri`: e' quella che tiene fuori lo 0042). null = va bene.
 */
export function problemaFile(f: FileTelefoniBot, i: { nowMs: number; origineAttesa: string }): string | null {
    const t = f.generatoIl ? Date.parse(f.generatoIl) : NaN
    if (Number.isNaN(t)) return 'file senza data di generazione'
    if (i.nowMs - t > VALIDITA_FILE_MS) return `file vecchio (${f.generatoIl}): rifallo dal bot`
    if (f.origineNumeri !== i.origineAttesa) return `numeri presi da "${f.origineNumeri ?? '?'}", attesi da "${i.origineAttesa}": imposta pool_numeri nel bot e rifai il file`
    return null
}

/**
 * Il file dei telefoni scritto dal bot (`scripts/telefoni-risposto-pool.ts` nel repo del
 * bot): l'ordine (chi ha risposto piu' di recente prima) e gli elementi della quota.
 */
export interface FileTelefoniBot {
    telefoni: string[]
    perNumero: number
    /** `pool_quote` del bot (bucket -> quota per numero); null = solo `perNumero`. */
    quote: Record<string, number> | null
    numeri: string[]
    generatoIl: string | null
    origineNumeri: string | null
}

export function leggiFileTelefoniBot(raw: unknown): FileTelefoniBot {
    if (!raw || typeof raw !== 'object') throw new Error('file dei telefoni illeggibile')
    const o = raw as { telefoni?: unknown; generatoIl?: unknown; quota?: { perNumero?: unknown; numeri?: unknown; origineNumeri?: unknown; quote?: unknown } }
    if (!Array.isArray(o.telefoni)) throw new Error('file dei telefoni senza `telefoni`')
    const telefoni: string[] = []
    for (const t of o.telefoni) {
        const v = typeof t === 'string' ? t : (t && typeof t === 'object' ? (t as { telefono?: unknown }).telefono : null)
        const k = typeof v === 'string' ? v.replace(/\D/g, '').slice(-10) : ''
        if (k.length >= 9) telefoni.push(k)
    }
    const perNumero = typeof o.quota?.perNumero === 'number' ? o.quota.perNumero : 0
    const numeri = Array.isArray(o.quota?.numeri)
        ? o.quota.numeri.map((n) => (typeof n === 'string' ? n : (n as { numero?: unknown })?.numero)).filter((n): n is string => typeof n === 'string')
        : []
    const q = o.quota?.quote
    let quote: Record<string, number> | null = null
    if (q && typeof q === 'object' && !Array.isArray(q)) {
        quote = {}
        for (const [k, v] of Object.entries(q as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isInteger(v) && v >= 0) quote[k.trim().toUpperCase()] = v
        }
    }
    return {
        telefoni: [...new Set(telefoni)], perNumero, quote, numeri,
        generatoIl: typeof o.generatoIl === 'string' ? o.generatoIl : null,
        origineNumeri: typeof o.quota?.origineNumeri === 'string' ? o.quota.origineNumeri : null,
    }
}

/**
 * Cosa fa il CRM con la risposta del bot a un prenotato (sopra `azioneDaPush`):
 * - `aperto`: il bot l'ha aperto → evento DATABASE_BOT, resta del bot a senso unico;
 * - `rilascia`: il bot non lo aprira' mai (chat assente, opt-out, numero senza WhatsApp,
 *   apertura database gia' avuta, telefono non valido) → torna nel pool dei GDO com'era
 *   (senza assegnatario e senza infornata): non e' stato lavorato dal bot, e il titolare
 *   vuole che tutti gli altri vadano ai GDO;
 * - `salta`: non adesso solo per lui (chat ancora viva, errore suo) → si riprova a un altro giro;
 * - `ferma`: non adesso per tutti (quota del giorno piena, fuori fascia, pool spento) → il giro si ferma.
 */
export type AzionePool = 'aperto' | 'rilascia' | 'chiudi' | 'salta' | 'ferma'

/**
 * Il bot non lo apre perche' la persona ha GIA' una chat del giro database (revisione
 * 30/11/2026): la sta lavorando il bot, quindi niente GDO. `chiudi` = REJECTED a senso
 * unico, come un database del bot che non converte (reassign.ts).
 */
export const DETTAGLI_GIA_DEL_BOT = ['gia_aperta_dal_database'] as const

export function azionePool(a: AzioneDatabase, dettaglio?: string | null): AzionePool {
    if (a.tipo === 'assegna') return 'aperto'
    if (a.tipo === 'definitivo') return (DETTAGLI_GIA_DEL_BOT as readonly string[]).includes(dettaglio ?? '') ? 'chiudi' : 'rilascia'
    return a.globale ? 'ferma' : 'salta'
}

/**
 * Gli esiti di una spinta che dipendono dal LEAD (chat ancora viva, numero della chat che
 * oggi non apre, errore suo): solo questi contano per `MAX_SPINTE_POOL`. I "non adesso" che
 * valgono per tutti (fascia, quota del giorno piena) no. In SQL sul metadata di BOT_PUSHED.
 */
export const SPINTA_DEL_LEAD_SQL = `(pe.metadata->>'motivo' IN ('database_chat_attiva', 'arruolamento_fallito') OR pe.metadata->>'result' = 'http_error')`
