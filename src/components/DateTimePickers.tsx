"use client"

// Time pickers for outcome scheduling.
// AppointmentDateTimePicker: only whole hours 10:00 → 21:00
// RecallDateTimePicker: hours + minutes in 5-minute increments

import { etichettaGiornoAppuntamento, notaSoloMattina } from "@/lib/appointmentWindow"
import { giorniChiusiCorrenti, oreAmmesseGiorno } from "@/lib/giorniChiusi"

function getTodayStr() {
    const d = new Date()
    const year = d.getFullYear()
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

function parseValue(value: string, defaultDate: string = getTodayStr()): { date: string; hour: string; minute: string } {
    if (!value) return { date: defaultDate, hour: '', minute: '00' }
    const [datePart, timePart] = value.split('T')
    const [h, m] = (timePart || '').split(':')
    return { date: datePart || defaultDate, hour: h || '', minute: m || '00' }
}

function buildValue(date: string, hour: string, minute: string): string {
    if (!date || !hour) return ''
    return `${date}T${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`
}

const APPT_HOURS = ['09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21']
const RECALL_HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
const FIVE_MIN_STEPS = ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']

/**
 * `impilato` (Diretta, collaudo del 25/10/2026): la data su una riga intera e
 * l'ora sotto. Nei popover stretti la data in una colonna di griglia si
 * leggeva solo come "…/2026".
 */
export function AppointmentDateTimePicker({ value, onChange, compact = false, impilato = false, giorniAmmessi }: { value: string; onChange: (v: string) => void; compact?: boolean; impilato?: boolean; giorniAmmessi?: [string, string] }) {
    // `giorniAmmessi` (titolare 24/11/2026): solo per il GDO, i due giorni in cui puo' fissare.
    const { date, hour } = parseValue(value, giorniAmmessi ? giorniAmmessi[0] : undefined)
    const inputClass = compact ? "input-fenice !text-xs !py-2 !px-2.5" : "input-fenice text-sm"
    const fuori = !!giorniAmmessi && !giorniAmmessi.includes(date)
    // Giorni solo mattina (24/12, 31/12): niente ore del pomeriggio per il GDO.
    const oreAmmesse = giorniAmmessi ? oreAmmesseGiorno(date, APPT_HOURS, giorniChiusiCorrenti()) : APPT_HOURS

    return (
        <div>
        <div className={impilato ? "grid grid-cols-1 gap-2" : "grid grid-cols-2 gap-2"}>
            {giorniAmmessi ? (
                // GDO: un <input type="date"> non sa disabilitare un giorno in mezzo a min e max
                // (l'8/12 restava cliccabile tra il 7 e il 9). Si scelgono solo i due giorni ammessi.
                <select
                    value={giorniAmmessi.includes(date) ? date : ''}
                    onChange={(e) => onChange(buildValue(e.target.value, hour || '09', '00'))}
                    className={inputClass}
                    aria-label="Data"
                    required
                >
                    <option value="" disabled>Giorno</option>
                    {giorniAmmessi.map(g => (
                        <option key={g} value={g}>{etichettaGiornoAppuntamento(g)}</option>
                    ))}
                </select>
            ) : (
                <input
                    type="date"
                    value={date}
                    min={getTodayStr()}
                    onChange={(e) => onChange(buildValue(e.target.value, hour || '09', '00'))}
                    className={inputClass}
                    aria-label="Data"
                    required
                />
            )}
            <select
                value={hour}
                onChange={(e) => onChange(buildValue(date || getTodayStr(), e.target.value, '00'))}
                className={inputClass}
                aria-label="Ora"
                required
            >
                <option value="" disabled>Ora</option>
                {oreAmmesse.map(h => (
                    <option key={h} value={h}>{h}:00</option>
                ))}
            </select>
        </div>
        {giorniAmmessi && (
            <div className={`mt-1.5 ${compact ? 'text-[11px]' : 'text-xs'} ${fuori ? 'font-semibold text-red-600' : 'opacity-70'}`}>
                {fuori
                    ? `Data non ammessa. Puoi fissare solo per ${etichettaGiornoAppuntamento(giorniAmmessi[0])} o ${etichettaGiornoAppuntamento(giorniAmmessi[1])}.${notaSoloMattina(giorniAmmessi)}`
                    : `Si può fissare solo per ${etichettaGiornoAppuntamento(giorniAmmessi[0])} o ${etichettaGiornoAppuntamento(giorniAmmessi[1])}.${notaSoloMattina(giorniAmmessi)}`}
            </div>
        )}
        </div>
    )
}

export function RecallDateTimePicker({ value, onChange, compact = false, impilato = false }: { value: string; onChange: (v: string) => void; compact?: boolean; impilato?: boolean }) {
    const { date, hour, minute } = parseValue(value)
    const inputClass = compact ? "input-fenice !text-xs !py-2 !px-2.5" : "input-fenice text-sm"

    return (
        <div className={impilato ? "grid grid-cols-2 gap-2" : "grid grid-cols-3 gap-2"}>
            <input
                type="date"
                value={date}
                min={getTodayStr()}
                onChange={(e) => onChange(buildValue(e.target.value, hour || '09', minute || '00'))}
                className={impilato ? `${inputClass} col-span-2` : inputClass}
                aria-label="Data"
                required
            />
            <select
                value={hour}
                onChange={(e) => onChange(buildValue(date || getTodayStr(), e.target.value, minute || '00'))}
                className={inputClass}
                aria-label="Ora"
                required
            >
                <option value="" disabled>Ora</option>
                {RECALL_HOURS.map(h => (
                    <option key={h} value={h}>{h}</option>
                ))}
            </select>
            <select
                value={minute}
                onChange={(e) => onChange(buildValue(date || getTodayStr(), hour || '09', e.target.value))}
                className={inputClass}
                aria-label="Minuti"
            >
                {FIVE_MIN_STEPS.map(m => (
                    <option key={m} value={m}>{m}</option>
                ))}
            </select>
        </div>
    )
}
