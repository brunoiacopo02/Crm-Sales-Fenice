'use client';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { ChevronLeft, ChevronRight, RotateCcw, Clock, CheckCircle2, AlertTriangle, Mic, LogOut } from 'lucide-react';
import { GdoSurveyInline } from './surveys/GdoSurveyInline';
import { GdoEarlyExitDialog } from './surveys/GdoEarlyExitDialog';
import { AgendaButton } from './AgendaButton';
import { useSalesCompany } from '@/components/providers/SalesCompanyProvider';
import {
    GDO_FIELDS_BY_BLOCK,
    GDO_FIELD_MULTI,
    EXCLUDED_FUNNEL,
    type GdoSurveyField,
} from '@/lib/surveys/questions';
import { saveGdoSurvey, type GdoSurveyPayload } from '@/app/actions/surveyActions';
import { funnelLeggibile } from '@/lib/diretta/funnel';

type ScriptBlock = {
  title: string;
  content?: string | null;
  voice?: string;
  warning?: string;
  requiresTimer?: boolean;
  checklist?: { min: number; sections: { title: string; items: string[] }[] };
};

const SCRIPT_BLOCKS: ScriptBlock[] = [
  {
    title: "1 — Apertura",
    content: `Buongiorno, #NOME#?
🗣️
Ciao #NOME#! Sono #MIO NOME#, il tutor di Fenice Academy, professioni del futuro! Come stai? Tutto bene?
🗣️`,
    voice: "Sorridi mentre parli — si sente al telefono. Voce piena, dal petto. Energia ALTA, entusiasmo vero. Ritmo leggermente veloce — devi sembrare una persona di valore.",
  },
  {
    title: "2 — Gestione risposta",
    content: `"Tutto bene"
Ottimo! Senti, ti chiamo perché hai lasciato i tuoi dati sulla nostra pubblicità riguardo le professioni digitali — mi ha incuriosito, volevo capire direttamente da te: cos'è che ti aveva colpito?

"Più o meno / insomma / male"
Caspita, mi dispiace... spero nulla di grave.
(PAUSA 2-3 secondi — NON riempire il silenzio)
🗣️
Ti chiamo perché hai lasciato i tuoi dati sulla nostra pubblicità riguardo le professioni digitali — e magari è proprio il momento giusto per parlarne, no? Cosa ti aveva incuriosito?

"Non ricordo"
Fenice Academy! Formazione sulle professioni digitali — social media manager, copywriter, graphic designer...
Ti chiamo perché hai lasciato i tuoi dati su una nostra pubblicità su FB o IG — magari era un po' di tempo fa! Tu attualmente lavori già nel digitale o fai tutt'altro?

Se continua: "Nessun problema, capita! L'importante è: ti incuriosisce il mondo digitale? Perché se sì, vale la pena di fare due chiacchiere."

"Non ho tempo / Mi richiami"
Immaginavo tu fossi impegnato! Proprio per questo faccio chiamate da massimo 5 minuti — così sfruttiamo bene il tempo di entrambi. Okay?
Dimmi solo velocemente: cosa ti aveva colpito delle professioni digitali?

Se insiste: "Assolutamente, ti richiamo volentieri! Dimmi quando preferisci — domani mattina o pomeriggio?"

"Mi avete già chiamato"
Certo, mi ricordo! E proprio per questo ti richiamo — in Fenice abbiamo introdotto delle novità importanti. Volevo capire se adesso possiamo venire incontro meglio alle tue esigenze. Ricordami: come mai ti stavi interessando alle professioni digitali?`,
    voice: "Adatta la tua energia a quella del lead. Se è entusiasta, sii entusiasta. Se è giù, abbassa il volume, parla più lentamente, fai sentire che ti importa. Poi risali gradualmente.",
  },
  {
    title: "3 — Motivazione interesse",
    content: `"Curiosità"
Beh oggi se ne fa un gran parlare, è normale essere curiosi! Aiutami a capire meglio — tu oggi lavori in questo settore o fai tutt'altro?

"Voglio cambiare lavoro / Seconda entrata"
Interessante... e dimmi, questa cosa la stai valutando da poco o è un pensiero che hai da un po'?
🗣️

"Studente"
Cosa stai studiando? A che punto sei? Lavori anche?
Hai valutato se sei disposto ad investire in un percorso di formazione?`,
    voice: "Passa dall'entusiasmo alla curiosità. Parla meno e ascolta il DOPPIO. Il tuo tono dice: 'sono genuinamente interessato a te'.",
  },
  {
    title: "4 — Analisi problema",
    content: null,
    voice: "Le prime domande: tono tranquillo, amichevole — come un amico.\nLe domande centrali: tono più serio, empatico — come un dottore.\nLe ultime domande: voce bassa, lenta, PAUSE LUNGHE (3-4 sec) dopo la risposta. Il silenzio è potentissimo.\nRipeti le parole esatte del lead. Se dice 'mi sento bloccato', tu dici 'capisco, ti senti bloccato... e da quanto tempo?'",
    checklist: {
      min: 8,
      sections: [
        { title: "Se lavora", items: [
          "Cosa fai di lavoro? Da quanto tempo?",
          "Part-time o full-time? Dipendente o libero professionista?",
          "Sei soddisfatto del tuo lavoro attuale?",
          "Cosa cambieresti se potessi?",
          "Quanto guadagni più o meno? Ti basta per vivere come vorresti?",
          "Hai mai pensato di avere un'entrata alternativa?",
          "Ti ci vedi a fare questo lavoro per tutta la vita?",
          "Ti senti valorizzato nel lavoro che fai?",
          "Cosa hai già provato per cambiare e non ha funzionato?",
          "Se la situazione non cambiasse nei prossimi 2 anni, ti andrebbe bene?",
          "Come ti fa sentire tutto questo? (PAUSA — lascialo parlare)",
          "Quanto ti costa questa situazione, non solo economicamente ma di tempo e serenità?"
        ]},
        { title: "Se non lavora", items: [
          "Da quanto tempo sei disoccupato/a?",
          "Qual è l'ultimo lavoro che hai fatto?",
          "Cosa è successo? Finito il contratto o sei andato/a via?",
          "Hai provato a cercare lavoro nel tradizionale? Come sta andando?",
          "Come ti fa sentire dipendere da un'altra persona economicamente?",
          "Hai un piano concreto per cambiare la situazione?",
          "Se la tua situazione non cambiasse, ti andrebbe bene?",
          "Come immagini la tua vita tra un anno se non cambi nulla?",
          "Cosa hai già provato che non ha funzionato?",
          "Quanto pesa questa situazione su di te quotidianamente?"
        ]},
        { title: "Se ha figli", items: [
          "Con il lavoro che hai, riesci a stare con loro quanto vorresti?",
          "Ti godi la famiglia come vorresti?",
          "Come ti senti rispetto alla gestione economica familiare?",
          "Cosa ti preoccupa di più per il loro futuro?",
          "Cosa hai già provato che non ha funzionato?"
        ]},
        { title: "Se non ha figli", items: [
          "Riesci a dedicare tempo a te stesso? Viaggiare? Hobby?",
          "Ti senti in ritardo rispetto ai tuoi coetanei?",
          "Tra 5 anni la tua situazione sarà diversa o identica?",
          "Cosa ti trattiene dal fare un cambiamento?",
          "Cosa hai già provato che non ha funzionato?"
        ]}
      ]
    }
  },
  {
    title: "5 — Professione",
    content: `Tranquillo, siamo qui proprio per valutare delle alternative e capire come aiutarti grazie al mondo digitale. Tu hai già visto una professione che ti incuriosisce?

"Vuole farne una"
Il [professione] è un'ottima scelta — c'è tantissima richiesta in questo momento. Però dipende anche dai tuoi obiettivi: cosa vorresti ottenere da un lavoro nel digitale?

"Non sa cosa fare"
Capire se è più razionale/analitico o creativo, poi:
Guarda, per te vedrei bene il [professione] — è perfetto per chi [match]. Però la cosa più importante è capire prima i tuoi obiettivi.`,
    voice: "Torna ad energia ALTA. Quando suggerisci la professione, voce sicura, ZERO esitazione. Tu sei l'esperto.",
  },
  {
    title: "6 — Analisi obiettivi",
    content: null,
    voice: "Tono che SALE, entusiasta, positivo. Qui parli del futuro del lead — deve sentire la differenza tra 'dove sei' (problema, tono basso) e 'dove vuoi arrivare' (obiettivo, tono alto). Tu sei il ponte.",
    checklist: {
      min: 5,
      sections: [
        { title: "Domande obiettivi", items: [
          "Qual è l'obiettivo principale che vuoi raggiungere?",
          "Hai una tempistica precisa o è 'prima o poi'?",
          "Dove vorresti essere tra 6 mesi?",
          "Se questa cosa funzionasse, cosa cambierebbe concretamente?",
          "Cosa ti manca oggi per arrivare al tuo obiettivo?",
          "C'è qualcosa che ti ha fermato finora?",
          "Che tipo di vita vuoi costruirti nei prossimi anni?",
          "Preferisci massimizzare guadagni, tempo libero o stabilità?"
        ]}
      ]
    }
  },
  {
    title: "7 — Urgenza obiettivo",
    content: `"È da molto che stai cercando di raggiungere questo obiettivo?"

Se risponde POCO:
"Ah, e come mai proprio adesso vorresti iniziare un percorso per avere [obiettivo]?"

Se risponde TANTO:
"Ah, e come mai non sei ancora riuscito a farlo?"
(PAUSA LUNGA 3-4 secondi — non dire nulla)`,
    voice: "Se risponde TANTO: dopo la pausa, voce bassa, calma, sincera — come se stessi dicendo una verità importante a un amico.",
  },
  {
    title: "8 — Bridge al pitch",
    content: `"Perfetto #NOME#, sono convinto che noi possiamo aiutarti a fare [OBIETTIVO] e adesso ti spiego come, ok?"`,
    voice: "Cambio di marcia. Fino ad ora ascoltavi. Adesso SEI L'ESPERTO. Voce che sale, tono fermo, dal petto. Certezza totale.",
    warning: "NON PASSARE AL PITCH SE NON AVETE PARLATO ALMENO 4 MINUTI",
    requiresTimer: true,
  },
  {
    title: "9 — Pitch",
    content: `"Considera che noi abbiamo percorsi davvero completi, composti da 3 elementi fondamentali. Adesso riassumo molto, poi ci sentiamo in una videochiamata per vedere tutti i dettagli, okay?"

1. TEORIA
"Per apprendere le competenze richieste — immagino tu abbia una vita abbastanza piena, vero?
(aspetta il sì)
Allora le nostre lezioni sono perfette perché le guardi quando e dove vuoi."

2. PRATICA
"Stage in azienda — immagino che orari fissi ti sarebbero scomodi, vero?
(aspetta il sì)
Immaginavo — per questo faremo lo stage da remoto e con orari flessibili."

3. COLLEGAMENTO AL LAVORO
(ABBASSA il volume, parla quasi sussurrando)
"Fenice Academy garantisce A CONTRATTO due colloqui di lavoro a fine corso."
(PAUSA 2 secondi — torna a volume normale)
"Pensi che sia facile cercare lavoro in autonomia? Proprio per questo noi te li portiamo noi."

"Insomma… molto completo e perfetto anche per te che parti da zero.
Prevede una quota di iscrizione che varia dai 1.000 ai 3.000€ a seconda del corso.
Ma sai cosa penso #NOME#? Che il vero punto sia prima capire bene di cosa si tratta e se è la cosa che fa per te.
Anzi, tu di dove sei?"`,
    voice: "3 livelli tonali:\n• Teoria = entusiasta, positivo\n• Pratica = rassicurante\n• Garanzia lavoro = SUSSURRA, poi pausa, poi torna normale. Questo contrasto la rende memorabile.\n'Tu di dove sei?' = tono leggero, come tra amici.",
  },
  {
    title: "10 — Presa appuntamento",
    content: `"Okay, organizziamoci una videocall. Almeno ci diamo anche un volto…
Parliamo una mezz'ora e vediamo insieme come e se, lavorando nel digitale, puoi risolvere [PROBLEMA] e arrivare a [OBIETTIVO]. Okay?"

SE FA PROBLEMI SULLA QUOTA:
"Comprendo che sia una scelta importante. Proprio per questo fissiamo una videochiamata per capire prima di tutto se il digitale è adatto a te e se è ciò che vuoi fare."

Ti mando il link della mia agenda virtuale su WhatsApp — dimmi quando arriva.

⚠️ "SEI SICURO/A, ALLE ORE X, DI AVERE 45 MINUTI TRANQUILLI IN UN POSTO TRANQUILLO?"

Ti chiedo di leggere il nome della mia collega che appare dopo aver cliccato Invia.
(legge: [NOME CONFERMA])`,
    voice: "Tono ORGANIZZATIVO — come se stessi fissando qualcosa di naturale e ovvio. Non chiedi il permesso, organizzi. 'Organizziamoci' non 'ti andrebbe di...'",
  },
  {
    title: "11 — Chiusura",
    content: `"Perfetto. Adesso ti dico chi è [NOME CONFERMA] — prima però ti mando un video su WhatsApp di circa 20 minuti, che ti spiega chi siamo, cosa facciamo, le professioni, i pacchetti e le quote di iscrizione."

"È FONDAMENTALE vedere il video subito appena puoi, già stasera, così ti fai un'idea generale di tutto."
(pausa — aspetta che dica ok)

"Nella giornata di [GIORNO] ti chiamerà la mia collega [NOME CONFERMA] per effettuare una PRESELEZIONE e mandarti il link per la videochiamata che faremo giorno [X] alle ore [X]."

"Tutto chiaro?"
🗣️

"È stato un piacere #NOME#. Ci vediamo in videochiamata — vedrai che sarà una bella chiacchierata. A presto!"`,
    voice: "Rallenta tutto. Voce bassa, calda, sicura. Come un mentore che dà le ultime indicazioni. L'ultima emozione che lasci è quella che il lead ricorderà.",
  },
];

const SERENAMENTE_BLOCKS: ScriptBlock[] = [
  {
    title: "1 — Apertura & identificazione",
    content: `"Buonasera, parlo con #NOME#?"
🗣️
"Ciao #NOME#, sono #TUO NOME# di Serenamente. Come stai?" (pausa — lascia rispondere davvero)
"Ti chiamo perché ti sei registrato/a all'evento Rinascere in Amore e volevo capire un attimo con te cosa ti ha spinto a iscriverti…"

— "Bene, grazie": "Mi fa piacere" e prosegui subito col motivo della chiamata.
— "Insomma / non un bel periodo": "Mi dispiace #NOME#, immagino non sia semplice. Anzi, è proprio per questo che ti chiamo…" (tono morbido)

NON RICORDA di essersi iscritto/a:
"Tranquillo/a, è normale, lo fanno in tanti e poi la giornata corre. È un evento online gratuito di Serenamente per chi sta vivendo una crisi di coppia o una rottura e vuole ritrovare lucidità e serenità. Ti torna in mente? Volevo capire cosa stai vivendo in questo periodo a livello sentimentale."

"NON HO TEMPO ADESSO":
"Immaginavo fossi nel pieno delle tue cose, infatti volevo parlarti brevemente. Ottimizziamo: dimmi solo in due parole cosa ti ha fatto iscrivere e capiamo insieme se ha senso risentirci. Va bene?"
Se insiste: "Capito. Quando hai 5 minuti tranquilli?" (fissa un orario di richiamo preciso, non 'ci sentiamo')`,
    voice: "Tono caldo, calmo, sicuro. Sorridi mentre parli: si sente. Parla da PARI a PARI, con sicurezza: stai offrendo un aiuto di valore, niente formule di inferiorità ('ti rubo un minuto', 'scusa il disturbo'). Fai parlare più la persona (70/30). Empatia vera, mai recitata. Durata ideale 7-14 min.",
  },
  {
    title: "2 — Ascolto & scoperta",
    content: `Domanda apri-tutto:
"Raccontami: cosa stai vivendo in questo momento? Una crisi con il partner, una rottura…?"
→ Poi STAI ZITTO. Lascia parlare. Prendi appunti.

VALIDA sempre, prima di ogni nuova domanda:
"Capisco." · "Immagino quanto sia pesante." · "Ha senso che tu ti senta così." · "Grazie per avermelo detto, non è scontato."

TECNICA DELLO SPECCHIO: riprendi le sue parole esatte.
Lei: "non riesco a smettere di pensarci" → tu: "quindi la mente torna sempre lì, anche quando vorresti staccare…".

Se MINIMIZZA ("in fondo sto bene"):
"Mi fa piacere. Ti faccio una domanda onesta: se fosse davvero tutto a posto, perché ti sei iscritto/a a un evento come questo?" (riflessione condivisa, senza aggressività)`,
    voice: "Qui parla la persona, tu il 70% ascolti. Dopo la domanda apri-tutto: silenzio, non riempirlo. Valida sempre. Lo specchio crea connessione immediata. Tono empatico, come un medico che ascolta.",
    checklist: {
      min: 0,
      sections: [
        { title: "Domande di approfondimento (scegline 3-4, con delicatezza) — facoltative", items: [
          "Da quanto tempo va avanti questa situazione?",
          "Come ti fa sentire nel quotidiano? Sul sonno, sulla concentrazione, sull'umore?",
          "È più una crisi di coppia ancora aperta o una rottura già avvenuta?",
          "Ti capita di pensarci spesso durante la giornata?",
          "Hai già provato a fare qualcosa per stare meglio? Com'è andata?",
        ]},
      ]
    }
  },
  {
    title: "3 — Obiettivi",
    content: `"Ti faccio una domanda importante: cosa vorresti per te da questa situazione? Capire se si può recuperare il rapporto, tornare a stare bene, ritrovare lucidità per decidere…?"
→ Lascia rispondere e riprendi l'obiettivo con parole sue.

"E quanto conta per te riuscire a [obiettivo della persona] in questo periodo?"

"Se tra qualche settimana ti sentissi di nuovo lucido/a e in equilibrio, cosa cambierebbe nelle tue giornate?"`,
    voice: "Riprendi l'obiettivo con le SUE parole. Porta delicatamente verso il futuro desiderato: deve sentire il contrasto tra come sta ora e come potrebbe stare.",
  },
  {
    title: "4 — Ponte",
    content: `"#NOME#, quello che mi descrivi è esattamente ciò di cui si occupa Serenamente. Il nostro approccio si basa sull'intelligenza emotiva — lo stesso ambito studiato da uno dei più noti psicologi al mondo, Daniel Goleman. In pratica ti dà gli strumenti per capire cosa ti sta travolgendo, ritrovare lucidità e poi decidere con chiarezza se e come recuperare il rapporto, oppure ripartire da te senza perderti."

"Non sono i soliti consigli tipo 'distraiti' o 'dimenticalo': è un metodo strutturato, seguito da coach certificati che ti seguono uno a uno."`,
    voice: "Autorevolezza (Goleman = autorità, alza il valore percepito). Voce sicura. Sottolinea il coach certificato che segue 1:1: è la cosa che fa più valore.",
  },
  {
    title: "5 — Presentazione percorsi (pitch)",
    content: `Obiettivo: dare CONSAPEVOLEZZA di cosa offriamo e a che prezzo, in modo chiaro e sicuro. Non vendi nel dettaglio: dai il quadro così il lead arriva consapevole. La leva che vende di più è il COACH PERSONALE 1:1 — ribadiscila sempre.

"Ti spiego al volo come funziona così sai esattamente di cosa parliamo, poi ci fissiamo una chiamata con più calma per approfondire tutto insieme a un nostro coach. Il nostro è un percorso strutturato con una coach dedicata che ti segue 1:1, passo passo — non solo un video da guardare da solo/a. È per chi vuole un cambiamento profondo e duraturo: 21 giorni intensivi più 6 mesi di accompagnamento, con una sessione di coaching al mese e il supporto chat per tutto il percorso."

"Chiaramente prevede un investimento che varia dai 700 ai 2500 euro, ma sai cosa penso? Che la salute mentale non ha prezzo, anzi oggi è la prima cosa da salvaguardare. Per questo direi che innanzitutto dobbiamo approfondire meglio la tua situazione."

COLLEGA ALLA CALL:
"Anche perché la cosa più importante è la coach personale che ti segue. Quale percorso è giusto per la TUA situazione lo vedi proprio nella videochiamata gratuita con il consulente: serve esattamente a quello, capire dove sei e cosa ti serve davvero."`,
    voice: "Voce sicura e tranquilla sul prezzo: niente esitazione, niente scuse. Il prezzo è un range, dallo con naturalezza e riporta subito il focus sul valore (coach 1:1) e sulla call. 'La salute mentale non ha prezzo' detto con convinzione, non come slogan.",
  },
  {
    title: "6 — Fissaggio",
    content: `Tecnica dell'ALTERNATIVA (non 'vuoi fissare?' ma 'quando?'):
"Facciamo così: fissiamo la videochiamata con uno dei nostri consulenti. In base alla tua situazione specifica ti dirà SE e COME Serenamente può aiutarti davvero, e quale percorso ha senso per te. Ho disponibilità domani alle 18:00 oppure giovedì alle 20:00: quale ti è più comoda?"

CONFERMA SUBITO i dettagli (dopo il sì):
• "Perfetto, ti segno [giorno/ora]. È una chiamata (ti arriva il link), dura circa 40-50 minuti."
• "Trovati in un posto tranquillo, con calma e una buona connessione: è un momento dedicato a te."
• "Se la decisione la condividi col/la partner o con qualcuno di importante, valuta se esserci insieme."

MICRO-IMPEGNO:
"Il consulente blocca quello slot solo per te, quindi posso contare sulla tua presenza, vero?" (aspetta il 'sì')`,
    voice: "Non chiedi il permesso, ORGANIZZI. L'alternativa di orario presuppone il sì. La scarsità ('blocca lo slot solo per te') + il micro-impegno ('posso contare su di te, vero?') attivano la coerenza: chi dice sì a voce tende a presentarsi.",
  },
  {
    title: "7 — Gestione obiezioni",
    content: `SCHEMA: 1) Accogli ("capisco") → 2) Domanda di chiarimento → 3) Riformula il valore → 4) Ri-proponi l'orario.

"È TROPPO / NON SO SE POSSO PERMETTERMELO":
"Capisco, ed è giusto valutarlo con attenzione. Proprio per questo c'è la chiamata gratuita: il consulente ti mostra i diversi livelli e vedete insieme se e quale ha senso per te. Quando ci sentiamo, domani o giovedì?"

"MANDAMI DEL MATERIALE":
"Volentieri, anche se devo essere onesto/a: il materiale generico serve a poco, la tua situazione è specifica. La videochiamata è gratuita ed è tagliata su di te. Meglio domani alle 18 o giovedì alle 20:00?"

"DEVO PENSARCI / PARLARNE COL PARTNER":
"Ci mancherebbe. La videochiamata serve proprio ad avere gli elementi per pensarci con lucidità, invece di rimuginare da solo/a. Ci sentiamo, vedi se ha senso, e poi decidi con calma. Domani o giovedì?"

"NON HO TEMPO":
"Ti capisco, e infatti la prendiamo comoda: 40 minuti, anche la sera dopo cena. Qual è il momento meno caotico della tua giornata?"

"NON SO SE FA PER ME":
"È normale avere dubbi, e non devi essere sicuro/a adesso. La chiamata serve esattamente a toglierti il dubbio: se non è per te, te lo diciamo noi per primi. Cosa ti farebbe sentire più tranquillo/a nel provarci?"

"NON SONO PIÙ INTERESSATO/A":
"Nessun problema, ci sta. Solo una cosa: è perché la situazione si è risolta, o perché in questo momento preferisci gestirla da solo/a?" (se riapre uno spiraglio, riproponi)`,
    voice: "Accogli sempre prima di rispondere: l'obiezione è una richiesta di rassicurazione. Riformula il valore (call gratuita, su misura, coach 1:1) e riproponi l'alternativa di orario. Mai pressione su chi è fragile.",
  },
  {
    title: "8 — Chiusura & conferma",
    content: `Manda l'agenda (pulsante Agenda qui sopra) ed esegui la procedura di fine call:
• Chiedi al lead di leggerti il NOME che compare dopo la compilazione.
• Spiega che riceverà una chiamata di PRE-SELEZIONE dalla collega.
• Ribadisci PIÙ VOLTE di guardare il video appena può.

"È stato un piacere parlarti, #NOME#. Ci vediamo in videochiamata — mi raccomando, esserci. A presto!"`,
    voice: "Rallenta. Voce calda e sicura. Assicurati che il lead abbia capito i 3 passaggi (nome, pre-selezione, video): la conferma e il video sono ciò che riduce i no-show.",
  },
];

const TIMER_SECONDS = 4 * 60;

// Survey state shape
type SurveyAnswers = Partial<Record<GdoSurveyField, string | string[]>>;

function answerIsComplete(field: GdoSurveyField, value: string | string[] | undefined): boolean {
    if (value == null) return false;
    if (GDO_FIELD_MULTI[field]) return Array.isArray(value) && value.length > 0;
    return typeof value === 'string' && value.length > 0;
}

interface ScriptWidgetProps {
  /** Lead ID for saving survey. If absent, survey is disabled (widget works standalone). */
  leadId?: string;
  /** Lead funnel — if 'database' (case-insensitive), survey is skipped. */
  funnel?: string | null;
  /** Pool di provenienza: i 3NR si leggono «Database con app passato». */
  launchBucket?: string | null;
  /** Lead email — shown readonly in the header. */
  leadEmail?: string | null;
  /** Lead name — required to render the Agenda button. */
  leadName?: string;
  /** Lead phone — required to render the Agenda button. */
  leadPhone?: string;
  /** Agenda already-sent timestamp (shows "già inviata" badge on the button). */
  agendaSentAt?: Date | null;
  /** Esito dell'ultimo invio agenda: decide colore del pulsante e blocco del reinvio. */
  agendaStatus?: string | null;
  /** Optional callback invoked when the survey is saved (used by parent to refresh UI). */
  onSurveySaved?: () => void;
  /**
   * 'diretta' = veste scura del GDO (collaudo del 25/10/2026). Cambiano solo
   * colori e contenitori: testo dello script, passi, sondaggio e agenda sono
   * gli stessi della veste di sempre.
   */
  variant?: 'diretta';
}

export function ScriptWidget({ leadId, funnel, launchBucket, leadEmail, leadName, leadPhone, agendaSentAt, agendaStatus, onSurveySaved, variant }: ScriptWidgetProps = {}) {
  const d = variant === 'diretta';
  const company = useSalesCompany();
  const isSerenamente = company === 'serenamente';
  const blocks = isSerenamente ? SERENAMENTE_BLOCKS : SCRIPT_BLOCKS;
  const [current, setCurrent] = useState(0);
  const [checkedItems, setCheckedItems] = useState<Record<number, Set<string>>>({});
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [timerRunning, setTimerRunning] = useState(false);
  const [showVoice, setShowVoice] = useState(false);
  const timerRef = useRef<NodeJS.Timeout | null>(null);

  // Survey state
  const [answers, setAnswers] = useState<SurveyAnswers>({});
  const [surveyStartedAt] = useState<number>(() => Date.now());
  const [surveySaved, setSurveySaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [showEarlyExit, setShowEarlyExit] = useState(false);

  const surveyEnabled = useMemo(() => {
      if (isSerenamente) return false;
      if (!leadId) return false;
      if ((funnel || '').trim().toLowerCase() === EXCLUDED_FUNNEL) return false;
      return true;
  }, [isSerenamente, leadId, funnel]);

  // Distingue "survey escluso per funnel" dallo standalone (senza leadId):
  // mostriamo un banner informativo SOLO nel primo caso.
  const surveyExcludedByFunnel = !isSerenamente && !!leadId && (funnel || '').trim().toLowerCase() === EXCLUDED_FUNNEL;

  const block = blocks[current];
  const checked = checkedItems[current] || new Set<string>();
  const checkedCount = checked.size;
  const minRequired = block.checklist?.min || 0;
  const timerDone = timerSeconds >= TIMER_SECONDS;

  // Timer — single interval
  useEffect(() => {
    if (!timerRunning) return;
    timerRef.current = setInterval(() => {
      setTimerSeconds(prev => {
        const next = prev + 1;
        if (next >= TIMER_SECONDS) setTimerRunning(false);
        return next;
      });
    }, 1000);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [timerRunning]);

  useEffect(() => {
    if (!isSerenamente && current >= 1 && !timerRunning && timerSeconds === 0) setTimerRunning(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  const setAnswer = useCallback((field: GdoSurveyField, next: string | string[]) => {
      setAnswers(prev => ({ ...prev, [field]: next }));
      setSaveError(null);
  }, []);

  const requiredFieldsForBlock = (idx: number): GdoSurveyField[] => {
      // SCRIPT_BLOCKS è 0-based (titolo "1 — Apertura" = index 0).
      // GDO_FIELDS_BY_BLOCK usa chiavi 1-based = numero del titolo (2, 4, 7).
      // Conversione: idx 0-based → idx+1 chiave 1-based.
      return GDO_FIELDS_BY_BLOCK[idx + 1] || [];
  };

  const blockSurveyComplete = (idx: number): boolean => {
      if (!surveyEnabled) return true;
      const fields = requiredFieldsForBlock(idx);
      return fields.every(f => answerIsComplete(f, answers[f]));
  };

  const canGoNext = useCallback(() => {
    if (current >= blocks.length - 1) return false;
    if (block.checklist && checkedCount < minRequired) return false;
    if (blocks[current + 1]?.requiresTimer && !timerDone) return false;
    if (!blockSurveyComplete(current)) return false;
    return true;
  }, [current, checkedCount, minRequired, timerDone, block, answers, surveyEnabled, blocks]);

  // Save survey on completion of last block
  const tryFinalSave = useCallback(async () => {
    if (!surveyEnabled || !leadId || surveySaved) return;
    setSaving(true);
    setSaveError(null);
    const payload: GdoSurveyPayload = {
        ageRange: (answers.ageRange as string) ?? null,
        occupation: (answers.occupation as string) ?? null,
        requestReason: (answers.requestReason as string) ?? null,
        expectation: (answers.expectation as string) ?? null,
        mainProblem: (answers.mainProblem as string) ?? null,
        digitalKnow: (answers.digitalKnow as string) ?? null,
        changeWithin: (answers.changeWithin as string) ?? null,
        changeSince: (answers.changeSince as string) ?? null,
        earlyExitReason: null,
        fillDurationMs: Date.now() - surveyStartedAt,
    };
    const res = await saveGdoSurvey(leadId, payload);
    setSaving(false);
    if (res.success) {
        setSurveySaved(true);
        if (onSurveySaved) onSurveySaved();
    } else {
        setSaveError(res.error || "Errore salvataggio sondaggio");
    }
  }, [surveyEnabled, leadId, answers, surveyStartedAt, onSurveySaved, surveySaved]);

  const goNext = () => {
    if (!canGoNext()) return;
    const nextIndex = current + 1;
    setCurrent(nextIndex);
    if (nextIndex === blocks.length - 1) {
      window.dispatchEvent(new CustomEvent('script_completed', { detail: { leadId: leadId ?? null } }));
      // Flag per-lead letto da GdoQuickActions: l'esito loggato dalle azioni
      // rapide porta scriptCompleted=true in callLogs → le quest "usa lo
      // script" avanzano anche senza passare dall'OutcomeModal.
      if (leadId) {
        try { sessionStorage.setItem(`script_done_${leadId}`, String(Date.now())); } catch { /* no-op */ }
      }
      void tryFinalSave();
    }
  };
  const goPrev = () => { if (current > 0) setCurrent(prev => prev - 1); };
  const resetCall = () => {
    setCurrent(0);
    setCheckedItems({});
    setTimerSeconds(0);
    setTimerRunning(false);
    setShowVoice(false);
    setAnswers({});
    setSurveySaved(false);
    setSaveError(null);
  };

  const toggleCheck = (key: string) => {
    setCheckedItems(prev => {
      const s = new Set(prev[current] || []);
      if (s.has(key)) s.delete(key); else s.add(key);
      return { ...prev, [current]: s };
    });
  };

  const handleEarlyExit = async (reason: string) => {
      if (!surveyEnabled || !leadId) { setShowEarlyExit(false); return; }
      setSaving(true);
      setSaveError(null);
      const payload: GdoSurveyPayload = {
          ageRange: (answers.ageRange as string) ?? null,
          occupation: (answers.occupation as string) ?? null,
          requestReason: (answers.requestReason as string) ?? null,
          expectation: (answers.expectation as string) ?? null,
          mainProblem: (answers.mainProblem as string) ?? null,
          digitalKnow: (answers.digitalKnow as string) ?? null,
          changeWithin: (answers.changeWithin as string) ?? null,
          changeSince: (answers.changeSince as string) ?? null,
          earlyExitReason: reason,
          fillDurationMs: Date.now() - surveyStartedAt,
      };
      const res = await saveGdoSurvey(leadId, payload);
      setSaving(false);
      if (res.success) {
          setSurveySaved(true);
          setShowEarlyExit(false);
          if (onSurveySaved) onSurveySaved();
      } else {
          setSaveError(res.error || "Errore salvataggio");
      }
  };

  const remaining = Math.max(0, TIMER_SECONDS - timerSeconds);
  const timerMin = Math.floor(remaining / 60);
  const timerSec = remaining % 60;
  const progress = ((current + 1) / blocks.length) * 100;

  const blockFields = requiredFieldsForBlock(current);

  if (d) {
    // ── Veste Diretta: stessi blocchi, stessi gestori, stesso ordine. Solo la grafica.
    const attrezzo = "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border-2 border-[#3D3D3D] px-3 text-[13px] font-medium text-[#F2F2F2] transition-colors hover:border-[#8C8C8C] disabled:opacity-30 disabled:hover:border-[#3D3D3D]";
    const freccia = "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border-2 border-[#3D3D3D] text-[#F2F2F2] transition-colors hover:border-[#8C8C8C] disabled:opacity-30 disabled:hover:border-[#3D3D3D]";
    const funnelUi = funnelLeggibile(funnel, launchBucket) ?? funnel;
    return (
      <div className="mx-auto w-full min-w-0 max-w-3xl font-[family-name:var(--font-poppins)] text-[#F2F2F2] tabular-nums [color-scheme:dark]">
        {surveyEnabled && (leadEmail || funnelUi || surveySaved) && (
            <div className="mb-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[#BFBFBF]">
                {leadEmail && <div className="min-w-0 break-all">{leadEmail}</div>}
                {funnelUi && <div className="font-medium text-[#F2F2F2]">{funnelUi}</div>}
                {surveySaved && <div className="inline-flex items-center gap-1 font-medium text-[#31BC00]"><CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" /> Sondaggio salvato</div>}
            </div>
        )}

        {surveyExcludedByFunnel && (
            <div className="mb-3 rounded-lg bg-[#262626] px-3 py-2.5 text-[13px] text-[#BFBFBF]">
                {funnelUi && <span className="mr-2 font-medium text-[#F2F2F2]">{funnelUi}</span>}
                <span>Nessun sondaggio per questo funnel — prosegui liberamente con lo script.</span>
            </div>
        )}

        {/* Barra: passi a sinistra, attrezzi a destra; a 390 vanno a capo */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button type="button" onClick={goPrev} disabled={current === 0} className={freccia} aria-label="Blocco precedente">
              <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <div className="min-w-[3.5rem] text-center text-[13px] font-medium text-[#BFBFBF]">{current + 1} / {blocks.length}</div>
            <button type="button" onClick={goNext} disabled={!canGoNext()} className={freccia} aria-label="Blocco successivo">
              <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setShowVoice(!showVoice)} aria-pressed={showVoice} className={`${attrezzo} ${showVoice ? '!border-[#FF9330] text-[#FF9330]' : ''}`}>
              <Mic className="h-3.5 w-3.5" strokeWidth={1.75} /> Voce
            </button>
            {leadId && leadName && leadPhone && (
                <AgendaButton
                    leadId={leadId}
                    leadName={leadName}
                    leadPhone={leadPhone}
                    agendaSentAt={agendaSentAt ?? null}
                    agendaStatus={agendaStatus ?? null}
                    variant="diretta-testo"
                />
            )}
            {surveyEnabled && !surveySaved && (
                <button type="button" onClick={() => setShowEarlyExit(true)} className={attrezzo}>
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} /> Chiudi script
                </button>
            )}
            <button type="button" onClick={resetCall} className={attrezzo}>
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} /> Nuova chiamata
            </button>
          </div>
        </div>

        {/* Avanzamento */}
        <div className="mb-4 h-1 overflow-hidden rounded-full bg-[#2E2E2E]">
          <div className="h-full rounded-full bg-[#FF9330] transition-all duration-500" style={{ width: `${progress}%` }} />
        </div>

        {timerSeconds > 0 && (
          <div className={`mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border-2 px-4 py-2.5 text-[14px] ${timerDone ? 'border-[#31BC00] text-[#F2F2F2]' : 'border-[#3D3D3D] text-[#BFBFBF]'}`}>
            <Clock className={`h-4 w-4 shrink-0 ${timerDone ? 'text-[#31BC00]' : 'text-[#BFBFBF]'}`} strokeWidth={1.75} aria-hidden="true" />
            <div className="text-[18px] font-semibold text-[#F2F2F2]">{timerMin}:{timerSec.toString().padStart(2, '0')}</div>
            <div className="text-[13px]">{timerDone ? 'Puoi procedere al pitch' : 'Timer — sblocca il pitch dopo 4 min'}</div>
          </div>
        )}

        {saveError && (
            <div role="alert" className="mb-3 rounded-lg border-2 border-[#FF9330] px-4 py-2.5 text-[14px] text-[#F2F2F2]">
                {saveError}
            </div>
        )}

        {/* Il blocco */}
        <div className="overflow-hidden rounded-2xl bg-[#262626]">
          <div className="border-b-2 border-[#2E2E2E] px-4 py-3.5 sm:px-5">
            <h3 className="text-[15px] font-semibold text-[#FF9330]">{block.title}</h3>
          </div>

          <div className="px-4 py-4 sm:px-5">
            {showVoice && block.voice && (
              <div className="mb-4 rounded-lg bg-[#2E2E2E] px-4 py-3 text-[14px] leading-relaxed text-[#D9D9D9]">
                <div className="mb-1.5 flex items-center gap-1.5 text-[13px] font-semibold text-[#FF9330]">
                  <Mic className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" /> Come dirlo
                </div>
                <div className="whitespace-pre-line">{block.voice}</div>
              </div>
            )}

            {block.warning && (
              <div className="mb-4 flex items-start gap-2 rounded-lg border-2 border-[#FF9330] px-4 py-3 text-[14px] font-semibold text-[#F2F2F2]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#FF9330]" strokeWidth={1.75} aria-hidden="true" /> <div className="min-w-0">{block.warning}</div>
              </div>
            )}

            {block.checklist ? (
              <div>
                <div className={`mb-4 flex items-center justify-center gap-2 rounded-lg border-2 px-4 py-2.5 text-[18px] font-semibold ${checkedCount >= minRequired ? 'border-[#31BC00] text-[#F2F2F2]' : 'border-[#3D3D3D] text-[#F2F2F2]'}`}>
                  {checkedCount >= minRequired ? <CheckCircle2 className="h-5 w-5 text-[#31BC00]" strokeWidth={1.75} /> : null}
                  {minRequired === 0 ? `${checkedCount} segnate · facoltative` : `${checkedCount} / ${minRequired}`}
                </div>
                {block.checklist.sections.map((sec, si) => (
                  <div key={si} className="mb-4">
                    <div className="mb-2 text-[13px] font-semibold text-[#FF9330]">{sec.title}</div>
                    {sec.items.map((item, ii) => {
                      const key = `${si}-${ii}`;
                      const isChecked = checked.has(key);
                      return (
                        <div key={key} onClick={() => toggleCheck(key)} className="flex cursor-pointer items-start gap-3 rounded-lg px-3 py-2 transition-colors hover:bg-[#2E2E2E]">
                          <input type="checkbox" checked={isChecked} onChange={() => {}} className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[#FF9330]" />
                          <span className={`text-[15px] leading-relaxed ${isChecked ? 'text-[#8C8C8C] line-through' : 'text-[#F2F2F2]'}`}>{item}</span>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <div className="whitespace-pre-line break-words text-[16px] leading-[1.85] text-[#F2F2F2]">{block.content}</div>
            )}

            {surveyEnabled && !surveySaved && blockFields.length > 0 && (
                <div className="mt-4 space-y-1 border-t-2 border-[#2E2E2E] pt-3">
                    {blockFields.map((f) => (
                        <GdoSurveyInline
                            key={f}
                            field={f}
                            value={answers[f] ?? null}
                            onChange={setAnswer}
                            disabled={saving}
                            variant="diretta"
                        />
                    ))}
                </div>
            )}
          </div>
        </div>

        <GdoEarlyExitDialog
            open={showEarlyExit}
            onClose={() => setShowEarlyExit(false)}
            onConfirm={handleEarlyExit}
            saving={saving}
            variant="diretta"
        />
      </div>
    );
  }

  return (
    <div className="w-full max-w-3xl mx-auto">
      {/* Lead header (only if survey enabled) */}
      {surveyEnabled && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-ash-200 bg-ash-50 px-3 py-2 text-xs">
              {leadEmail && <span className="rounded-md bg-white px-2 py-0.5 font-mono text-ash-700">{leadEmail}</span>}
              {funnel && <span className="rounded-md bg-white px-2 py-0.5 font-semibold uppercase tracking-wider text-brand-orange-700">{funnelLeggibile(funnel, launchBucket) ?? funnel}</span>}
              {surveySaved && <span className="rounded-md bg-emerald-100 px-2 py-0.5 font-bold text-emerald-700">✓ Sondaggio salvato</span>}
          </div>
      )}

      {/* Badge informativo: lead database → sondaggio NON richiesto ma script navigabile */}
      {surveyExcludedByFunnel && (
          <div className="mb-3 flex items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-800">
              <span className="rounded-md bg-white px-2 py-0.5 font-semibold uppercase tracking-wider text-sky-700">{funnelLeggibile(funnel, launchBucket) ?? funnel}</span>
              <span>Nessun sondaggio per questo funnel — prosegui liberamente con lo script.</span>
          </div>
      )}

      {/* Top bar */}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-2">
          <button onClick={goPrev} disabled={current === 0} className="p-1.5 rounded-lg border border-ash-200 hover:bg-ash-50 disabled:opacity-30 transition-colors">
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="text-xs font-mono text-ash-500 tabular-nums">{current + 1} / {blocks.length}</span>
          <button onClick={goNext} disabled={!canGoNext()} className="p-1.5 rounded-lg border border-ash-200 hover:bg-ash-50 disabled:opacity-30 transition-colors">
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => setShowVoice(!showVoice)} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all ${showVoice ? 'bg-brand-orange/10 border-brand-orange/30 text-brand-orange-700' : 'border-ash-200 text-ash-500 hover:bg-ash-50'}`}>
            <Mic className="w-3.5 h-3.5" /> Voce
          </button>
          {leadId && leadName && leadPhone && (
              <AgendaButton
                  leadId={leadId}
                  leadName={leadName}
                  leadPhone={leadPhone}
                  agendaSentAt={agendaSentAt ?? null}
                  agendaStatus={agendaStatus ?? null}
              />
          )}
          {surveyEnabled && !surveySaved && (
              <button onClick={() => setShowEarlyExit(true)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors">
                <LogOut className="w-3.5 h-3.5" /> Chiudi script
              </button>
          )}
          <button onClick={resetCall} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-colors">
            <RotateCcw className="w-3.5 h-3.5" /> Nuova chiamata
          </button>
        </div>
      </div>

      {/* Progress bar */}
      <div className="h-1 bg-ash-100 rounded-full mb-4 overflow-hidden">
        <div className="h-full bg-brand-orange rounded-full transition-all duration-500" style={{ width: `${progress}%` }} />
      </div>

      {/* Timer */}
      {timerSeconds > 0 && (
        <div className={`flex items-center gap-3 px-4 py-2.5 rounded-xl mb-4 text-sm font-medium border transition-all ${timerDone ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-amber-50 border-amber-200 text-amber-700'}`}>
          <Clock className="w-4 h-4 flex-shrink-0" />
          <span className="font-mono text-lg tabular-nums">{timerMin}:{timerSec.toString().padStart(2, '0')}</span>
          <span className="text-xs">{timerDone ? 'Puoi procedere al pitch' : 'Timer — sblocca il pitch dopo 4 min'}</span>
        </div>
      )}

      {/* Save error */}
      {saveError && (
          <div className="mb-3 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700">
              {saveError}
          </div>
      )}

      {/* Card */}
      <div className="bg-white rounded-2xl border border-ash-200 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-ash-100 bg-gradient-to-r from-ash-50 to-white">
          <h3 className="text-xs font-bold text-brand-orange uppercase tracking-widest">{block.title}</h3>
        </div>

        <div className="px-5 py-4">
          {/* Voice note */}
          {showVoice && block.voice && (
            <div className="bg-amber-50/60 border border-amber-200/60 rounded-xl px-4 py-3 mb-4 text-sm text-amber-800 leading-relaxed">
              <div className="flex items-center gap-1.5 text-xs font-bold text-amber-600 uppercase tracking-wider mb-1.5">
                <Mic className="w-3.5 h-3.5" /> Come dirlo
              </div>
              <div className="whitespace-pre-line">{block.voice}</div>
            </div>
          )}

          {/* Warning */}
          {block.warning && (
            <div className="bg-red-50 border border-red-200/60 rounded-xl px-4 py-3 mb-4 text-sm text-red-700 font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" /> {block.warning}
            </div>
          )}

          {/* Checklist */}
          {block.checklist ? (
            <div>
              <div className={`flex items-center justify-center gap-2 px-4 py-3 rounded-xl mb-4 text-lg font-bold border ${checkedCount >= minRequired ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-amber-50 border-amber-200 text-amber-700'}`}>
                {checkedCount >= minRequired ? <CheckCircle2 className="w-5 h-5" /> : null}
                {minRequired === 0 ? `${checkedCount} segnate · facoltative` : `${checkedCount} / ${minRequired}`}
              </div>
              {block.checklist.sections.map((sec, si) => (
                <div key={si} className="mb-4">
                  <div className="text-xs font-bold text-brand-orange uppercase tracking-wider mb-2">{sec.title}</div>
                  {sec.items.map((item, ii) => {
                    const key = `${si}-${ii}`;
                    const isChecked = checked.has(key);
                    return (
                      <div key={key} onClick={() => toggleCheck(key)} className={`flex items-start gap-3 px-3 py-2 rounded-lg cursor-pointer transition-colors hover:bg-ash-50 ${isChecked ? 'opacity-50' : ''}`}>
                        <input type="checkbox" checked={isChecked} onChange={() => {}} className="mt-0.5 w-4 h-4 accent-brand-orange flex-shrink-0 cursor-pointer" />
                        <span className={`text-sm leading-relaxed ${isChecked ? 'line-through text-ash-400' : 'text-ash-800'}`}>{item}</span>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[15px] leading-[1.85] text-ash-800 whitespace-pre-line">{block.content}</div>
          )}

          {/* Survey questions for this block */}
          {surveyEnabled && !surveySaved && blockFields.length > 0 && (
              <div className="mt-4 space-y-1 border-t border-ash-100 pt-3">
                  {blockFields.map((f) => (
                      <GdoSurveyInline
                          key={f}
                          field={f}
                          value={answers[f] ?? null}
                          onChange={setAnswer}
                          disabled={saving}
                      />
                  ))}
              </div>
          )}
        </div>
      </div>

      {/* Early-exit dialog */}
      <GdoEarlyExitDialog
          open={showEarlyExit}
          onClose={() => setShowEarlyExit(false)}
          onConfirm={handleEarlyExit}
          saving={saving}
      />
    </div>
  );
}
