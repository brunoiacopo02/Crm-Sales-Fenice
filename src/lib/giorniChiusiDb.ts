import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { appSettings } from '@/db/schema'
import { GIORNI_CHIUSI_DEFAULT, KEY_GIORNI_CHIUSI, parseGiorniChiusi, type GiorniChiusi } from './giorniChiusi'

/**
 * `app_settings.giorni_chiusi` (modificabile senza deploy). Chiave assente, scritta male o
 * DB in errore: il default, perche' un guasto non deve riaprire il 25/12. Non lancia mai.
 */
export async function leggiGiorniChiusi(): Promise<GiorniChiusi> {
    try {
        const [row] = await db.select({ value: appSettings.value }).from(appSettings)
            .where(eq(appSettings.key, KEY_GIORNI_CHIUSI)).limit(1)
        if (!row) return GIORNI_CHIUSI_DEFAULT
        return parseGiorniChiusi(row.value) ?? GIORNI_CHIUSI_DEFAULT
    } catch {
        return GIORNI_CHIUSI_DEFAULT
    }
}
