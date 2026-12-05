# alessio granella · Revisione prototipi

Versione con il brand personale (token `--ag-*` da `Alessio Granella/design-system`). Gemella di `Drop/Strumenti/Revisione prototipi`: le modifiche alla logica vanno riportate in entrambe.

Strumento per far commentare ai clienti i prototipi HTML/CSS dei siti, con le note
appoggiate direttamente sulle aree della pagina (stile commenti di Acrobat).
Statico: `index.html` + `app.css` + `app.js` + `assets/`. Niente server, niente database.

## Flusso
1. Apri il tool → inserisci indirizzo del prototipo, nome progetto, email di ritorno.
2. «Crea il link per il cliente» → lo mandi al cliente.
3. Il cliente commenta con quattro strumenti: **Nota** (punto), **Evidenzia testo**,
   **Area** (riquadro), **Elemento** (blocco intero). **Naviga** per cambiare pagina.
   Desktop / Tablet / Mobile in alto. I commenti restano salvati nel suo browser.
4. «Invia i commenti» → apre l'email con un **link di ritorno** (contiene i commenti
   compressi) e, volendo, scarica un **report HTML** da allegare. Se i commenti sono
   tanti, il tool scarica il report e prepara un'email corta da allegare.
5. Apri il link di ritorno → il prototipo con tutti i commenti al loro posto; puoi
   rispondere, segnare come risolti e ricondividere. «Vista elenco e stampa» → PDF.

## Requisiti del prototipo
- Online, con CORS aperto (GitHub Pages va bene così com'è).
- I commenti si agganciano agli elementi HTML: se la struttura della pagina cambia molto
  fra una versione e l'altra, un pallino può finire in posizione approssimata (bordo doppio).

## In locale
`python3 -m http.server 8765` in questa cartella → http://localhost:8765
Il link per il cliente funziona solo quando il tool è pubblicato online.
