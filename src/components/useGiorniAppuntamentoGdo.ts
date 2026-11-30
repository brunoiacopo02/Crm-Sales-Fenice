"use client"

import { useEffect, useState } from "react"
import { useAuth } from "@/components/AuthProvider"
import { giorniAmmessiAppuntamento } from "@/lib/appointmentWindow"
import { getGiorniChiusi } from "@/app/actions/giorniChiusiActions"
import { giorniChiusiCorrenti, impostaGiorniChiusiCorrenti, isSoloMattina, oraInMattina, type GiorniChiusi } from "@/lib/giorniChiusi"

/**
 * I due giorni in cui questo utente puo' fissare un appuntamento (titolare
 * 24/11/2026), oppure `undefined` se non ha il vincolo: lo hanno solo i GDO.
 * Stessa convenzione del server (`currentTenant`: ruolo mancante = 'GDO').
 * Mentre l'utente si carica non c'e' vincolo lato client: il server controlla comunque.
 * Si ricalcola a ogni render, cosi' una pagina lasciata aperta oltre mezzanotte non resta indietro.
 */
export function useGiorniAppuntamentoGdo(): [string, string] | undefined {
    const { user } = useAuth()
    // Giorni chiusi (titolare 30/11/2026): letti da app_settings, modificabili senza deploy.
    // Finche' non arrivano vale il default; il server controlla comunque.
    const [gc, setGc] = useState<GiorniChiusi>(giorniChiusiCorrenti())
    useEffect(() => {
        let vivo = true
        getGiorniChiusi().then(v => { if (vivo) { impostaGiorniChiusiCorrenti(v); setGc(v) } }).catch(() => {})
        return () => { vivo = false }
    }, [])
    if (!user) return undefined
    const ruolo = user.user_metadata?.role ?? 'GDO'
    return ruolo === 'GDO' ? giorniAmmessiAppuntamento(new Date(), gc) : undefined
}

/** Vero se `valore` ('YYYY-MM-DD[THH:MM]') e' compilato ed esce dai giorni ammessi, o e' di pomeriggio in un giorno solo mattina. */
export function fuoriFinestraAppuntamento(valore: string, giorni: [string, string] | undefined): boolean {
    if (!giorni || !/^\d{4}-\d{2}-\d{2}/.test(valore)) return false
    const giorno = valore.slice(0, 10)
    if (!giorni.includes(giorno)) return true
    const m = /T(\d{2}):(\d{2})/.exec(valore)
    return !!m && isSoloMattina(giorno, giorniChiusiCorrenti()) && !oraInMattina(parseInt(m[1], 10) * 60 + parseInt(m[2], 10))
}
