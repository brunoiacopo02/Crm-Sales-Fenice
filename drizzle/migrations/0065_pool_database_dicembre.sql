-- 0065: pool database di dicembre (titolare 30/11/2026). Solo aggiunte.
--
-- users."poolRidatiContatore": quanti ridati dal bot ha ricevuto il GDO dall'ultima
--   distribuzione automatica dei pool (appSettings 'distribuzione_pool_ridati').
--   Si incrementa e si azzera con un solo UPDATE ... RETURNING (atomico per GDO).
-- users."ricaricaPoolUltimaAt": ora dell'ultima ricarica dal Pool 1 al GDO rimasto
--   senza lead da chiamare (appSettings 'ricarica_pool_gdo'): intervallo minimo fra
--   due ricariche.
--
-- Default 0 / null: nessuna riga esistente cambia comportamento, e il codice di prima
-- non legge queste colonne. ATTENZIONE: va applicata PRIMA del deploy del codice che
-- le legge (Drizzle seleziona tutte le colonne di users in molte query).

alter table public.users add column if not exists "poolRidatiContatore" integer not null default 0;
alter table public.users add column if not exists "ricaricaPoolUltimaAt" timestamptz;
