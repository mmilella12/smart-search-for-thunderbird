"""Deterministic Italian + English test corpus for the ML spike.

Writes $SPIKE_DATA/ref/corpus.json (default ~/Hack-week-tests/ml-spike):
  sentences: 30 short fixed sentences (cosine check, no truncation)
  mails:     200 synthetic mails {id, lang, topic, subject, body} of varied length
  long:      12 long mails (> 600 tokens) for the 128/256/512-token speed runs
  queries:   24 short queries {text, lang, topic} (12 cross-lingual)
"""
import json
import os
import random
from pathlib import Path

OUT = Path(os.environ.get("SPIKE_DATA", Path.home() / "Hack-week-tests" / "ml-spike")) / "ref" / "corpus.json"
rnd = random.Random(20261203)

SENTENCES = [
    "La fattura di marzo è stata pagata ieri.",
    "The March invoice was paid yesterday.",
    "Ci vediamo lunedì alle dieci per la riunione di progetto.",
    "Let's meet on Monday at ten for the project meeting.",
    "Il volo per Berlino è stato cancellato a causa dello sciopero.",
    "My flight to Berlin was cancelled because of the strike.",
    "Allego il contratto firmato e la copia del documento d'identità.",
    "Please find attached the signed contract and a copy of my ID.",
    "Il server di produzione non risponde da stamattina.",
    "The production server has been down since this morning.",
    "Buon compleanno! Ti auguro una splendida giornata.",
    "Happy birthday! I hope you have a wonderful day.",
    "Il pacco è in consegna e arriverà entro venerdì.",
    "Your parcel is out for delivery and will arrive by Friday.",
    "Abbiamo aggiornato la nostra informativa sulla privacy.",
    "We have updated our privacy policy.",
    "La password del tuo account scade tra sette giorni.",
    "Your account password expires in seven days.",
    "Grazie per il colloquio, attendo vostre notizie.",
    "Thank you for the interview, I look forward to hearing from you.",
    "Il preventivo per la ristrutturazione del bagno è di 4.500 euro.",
    "The quote for the bathroom renovation is 4,500 euros.",
    "Domani la scuola resterà chiusa per neve.",
    "School will be closed tomorrow because of snow.",
    "Ho trovato un bug nel parser delle date: il 29 febbraio va in errore.",
    "I found a bug in the date parser: February 29 throws an error.",
    "Prenotazione confermata: due notti, camera doppia, colazione inclusa.",
    "Booking confirmed: two nights, double room, breakfast included.",
    "Ricordati di comprare il latte e il pane tornando a casa.",
    "Remember to buy milk and bread on your way home.",
]

TOPICS = {
    "invoice": {
        "it": (["Fattura n. {n}", "Sollecito pagamento fattura {n}", "Ricevuta di pagamento {n}"],
               ["In allegato la fattura numero {n} relativa ai servizi di {month}.",
                "L'importo totale è di {amount} euro, IVA inclusa.",
                "Il pagamento va effettuato tramite bonifico entro trenta giorni.",
                "Se il pagamento è già stato fatto, ignori questo messaggio.",
                "Per qualsiasi domanda sull'addebito può rispondere a questa email."]),
        "en": (["Invoice #{n}", "Payment reminder for invoice {n}", "Payment receipt {n}"],
               ["Attached is invoice number {n} for the services provided in {month}.",
                "The total amount is {amount} euros, VAT included.",
                "Payment is due by bank transfer within thirty days.",
                "If you have already paid, please disregard this message.",
                "If you have any questions about the charge, just reply to this email."]),
    },
    "meeting": {
        "it": (["Riunione di {day}", "Spostamento call di progetto", "Ordine del giorno per {day}"],
               ["Propongo di vederci {day} alle {hour} in sala riunioni.",
                "All'ordine del giorno: avanzamento lavori, budget e prossime scadenze.",
                "Chi non può essere presente può collegarsi in videoconferenza.",
                "Fatemi sapere se l'orario va bene per tutti.",
                "Porterò le slide aggiornate con i numeri del trimestre."]),
        "en": (["Meeting on {day}", "Rescheduling the project call", "Agenda for {day}"],
               ["I suggest we meet on {day} at {hour} in the conference room.",
                "On the agenda: progress update, budget and upcoming deadlines.",
                "Anyone who cannot attend in person can join by video call.",
                "Let me know whether the time works for everyone.",
                "I will bring the updated slides with this quarter's figures."]),
    },
    "travel": {
        "it": (["Conferma prenotazione volo", "Il tuo viaggio a {city}", "Variazione orario del treno"],
               ["La tua prenotazione per {city} è confermata.",
                "Partenza {day} alle {hour}, posto 14C, bagaglio a mano incluso.",
                "Ti consigliamo di arrivare in aeroporto almeno due ore prima.",
                "Il check-in online apre ventiquattro ore prima della partenza.",
                "In caso di sciopero riceverai una notifica con le alternative."]),
        "en": (["Flight booking confirmation", "Your trip to {city}", "Train schedule change"],
               ["Your booking to {city} is confirmed.",
                "Departure on {day} at {hour}, seat 14C, carry-on included.",
                "We recommend arriving at the airport at least two hours early.",
                "Online check-in opens twenty-four hours before departure.",
                "If there is a strike you will get a notification with alternatives."]),
    },
    "outage": {
        "it": (["Disservizio server di produzione", "Incidente: database non raggiungibile", "Post-mortem del {day}"],
               ["Dalle {hour} il server di produzione non risponde alle richieste.",
                "Il team operativo sta analizzando i log per trovare la causa.",
                "Il database primario è andato in failover sulla replica.",
                "Il servizio è stato ripristinato dopo circa quaranta minuti.",
                "Nel post-mortem descriveremo le azioni per evitare che si ripeta."]),
        "en": (["Production server outage", "Incident: database unreachable", "Post-mortem for {day}"],
               ["Since {hour} the production server has not been answering requests.",
                "The operations team is going through the logs to find the cause.",
                "The primary database failed over to the replica.",
                "Service was restored after about forty minutes.",
                "The post-mortem will list the actions to keep it from happening again."]),
    },
    "family": {
        "it": (["Cena di domenica", "Auguri di compleanno", "Foto delle vacanze"],
               ["Domenica siete tutti invitati a cena da noi.",
                "La nonna prepara le lasagne, voi portate il dolce.",
                "Ti mando le foto del mare, i bambini si sono divertiti tantissimo.",
                "Tanti auguri di buon compleanno, ci vediamo presto!",
                "Chiamami quando torni così organizziamo per il weekend."]),
        "en": (["Sunday dinner", "Birthday wishes", "Holiday photos"],
               ["You are all invited to dinner at our place on Sunday.",
                "Grandma is making lasagna, you bring dessert.",
                "Here are the beach photos, the kids had a great time.",
                "Happy birthday, see you soon!",
                "Call me when you are back so we can plan the weekend."]),
    },
    "contract": {
        "it": (["Contratto di locazione", "Rinnovo contratto di fornitura", "Documenti da firmare"],
               ["In allegato il contratto da firmare e restituire entro {day}.",
                "Il canone mensile resta invariato rispetto all'anno scorso.",
                "La disdetta va comunicata con almeno sei mesi di preavviso.",
                "Serve anche una copia del documento d'identità e del codice fiscale.",
                "Per le modifiche alle clausole contatti l'ufficio legale."]),
        "en": (["Lease agreement", "Supply contract renewal", "Documents to sign"],
               ["Attached is the contract to sign and return by {day}.",
                "The monthly rent stays the same as last year.",
                "Notice of termination must be given at least six months in advance.",
                "We also need a copy of your ID and tax code.",
                "For changes to the clauses, please contact the legal office."]),
    },
}

QUERIES = [
    ("fattura non pagata", "it", "invoice"), ("unpaid invoice", "en", "invoice"),
    ("riunione spostata", "it", "meeting"), ("meeting moved to another day", "en", "meeting"),
    ("volo cancellato", "it", "travel"), ("flight booking", "en", "travel"),
    ("server giù", "it", "outage"), ("database down", "en", "outage"),
    ("cena in famiglia", "it", "family"), ("birthday wishes", "en", "family"),
    ("contratto da firmare", "it", "contract"), ("lease renewal", "en", "contract"),
    # cross-lingual: query language differs from most relevant mails' language on purpose
    ("payment reminder", "en", "invoice"), ("sollecito di pagamento", "it", "invoice"),
    ("agenda of the call", "en", "meeting"), ("ordine del giorno", "it", "meeting"),
    ("train delayed", "en", "travel"), ("check-in online", "it", "travel"),
    ("service restored after incident", "en", "outage"), ("analisi dei log", "it", "outage"),
    ("holiday pictures of the kids", "en", "family"), ("invito a pranzo", "it", "family"),
    ("termination notice period", "en", "contract"), ("disdetta del contratto", "it", "contract"),
]

DAYS = {"it": ["lunedì", "martedì", "mercoledì", "giovedì", "venerdì"],
        "en": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]}
MONTHS = {"it": ["gennaio", "febbraio", "marzo", "aprile", "maggio"],
          "en": ["January", "February", "March", "April", "May"]}
CITIES = ["Berlino", "Parigi", "Madrid", "Vienna", "Lisbona"]
FILLER = {
    "it": ["Cordiali saluti,\nMario", "Grazie e buona giornata.", "> Il giorno ieri Anna ha scritto:\n> va bene, ci sentiamo domani.",
           "-- \nUfficio amministrazione\nTel. 02 1234567", "Per maggiori informazioni visita https://example.com/info?id=42"],
    "en": ["Best regards,\nJohn", "Thanks and have a nice day.", "> On Monday Anna wrote:\n> sounds good, talk tomorrow.",
           "-- \nAccounts department\nPhone +44 20 1234 5678", "More information at https://example.com/info?id=42"],
}


def fill(text, lang):
    return text.format(n=rnd.randint(100, 9999), month=rnd.choice(MONTHS[lang]),
                       amount=f"{rnd.randint(50, 5000)}", day=rnd.choice(DAYS[lang]),
                       hour=f"{rnd.randint(8, 18)}:00", city=rnd.choice(CITIES))


def mail(i, topic, lang, paragraphs):
    subjects, lines = TOPICS[topic][lang]
    body = []
    for _ in range(paragraphs):
        body.append(" ".join(fill(s, lang) for s in rnd.sample(lines, k=rnd.randint(2, len(lines)))))
    body.append(rnd.choice(FILLER[lang]))
    return {"id": i, "lang": lang, "topic": topic, "subject": fill(rnd.choice(subjects), lang), "body": "\n\n".join(body)}


mails = []
topics = list(TOPICS)
for i in range(200):
    mails.append(mail(i, topics[i % len(topics)], "it" if i % 2 == 0 else "en", rnd.randint(1, 6)))
long = [mail(1000 + i, topics[i % len(topics)], "it" if i % 2 == 0 else "en", 30) for i in range(12)]

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps({
    "sentences": SENTENCES,
    "mails": mails,
    "long": long,
    "queries": [{"text": t, "lang": l, "topic": tp} for t, l, tp in QUERIES],
}, ensure_ascii=False, indent=1))
print(f"wrote {OUT}: {len(SENTENCES)} sentences, {len(mails)} mails, {len(long)} long, {len(QUERIES)} queries")
