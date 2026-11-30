"use server"
import { leggiGiorniChiusi } from "@/lib/giorniChiusiDb"
import type { GiorniChiusi } from "@/lib/giorniChiusi"

/** Giorni chiusi in vigore, per i selettori lato client. Non sono dati sensibili. */
export async function getGiorniChiusi(): Promise<GiorniChiusi> {
    return leggiGiorniChiusi()
}
