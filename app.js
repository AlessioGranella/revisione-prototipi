/* alessio granella · Revisione prototipi
 *
 * Come funziona
 * - Il prototipo viene scaricato con fetch (GitHub Pages risponde con CORS aperto) e
 *   caricato nella cornice come srcdoc con <base href> sull'indirizzo originale: così la
 *   pagina è "stessa origine" del tool e i commenti si agganciano agli elementi veri.
 * - Il livello dei commenti vive dentro la pagina (shadow DOM), quindi scorre con lei.
 * - I commenti si salvano nel browser (localStorage). «Invia» crea un link di ritorno
 *   che contiene tutti i commenti compressi: chi lo apre vede il prototipo con i commenti.
 */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ------------------------------------------------------------------ STATO */
const PREFISSO = 'ag-revisione:';
const memoria = {
  leggi(k, d = null) { try { const v = localStorage.getItem(PREFISSO + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  scrivi(k, v) { try { localStorage.setItem(PREFISSO + k, JSON.stringify(v)); } catch {} },
};

let S = null;            // { v, url, progetto, email, commenti, ritorno? }
let chiave = '';         // chiave di salvataggio della revisione
let pagina = '';         // indirizzo assoluto della pagina caricata, senza #
let strumento = 'naviga';
let selezionato = null;  // id del commento aperto
let bozza = null;        // ancora di un commento in scrittura
let doc = null, win = null;
let ov = null;           // livello dei commenti dentro la pagina
let larghezza = 0;       // 0 = piena

const frame = $('#frame');
const fumetto = $('#fumetto');
const finestra = $('#finestra');

const AIUTI = {
  naviga: 'Usa il prototipo come un sito: i link portano alle altre pagine.',
  nota: 'Clicca un punto della pagina per lasciare una nota.',
  testo: 'Seleziona una parte di testo per evidenziarla e commentarla.',
  area: 'Trascina per disegnare un riquadro sulla zona da commentare.',
  elemento: 'Passa sopra la pagina: clicca il blocco evidenziato per commentarlo.',
};
const TIPI = { nota: 'Nota', testo: 'Testo', area: 'Area', elemento: 'Elemento' };

/* ---------------------------------------------------------------- UTILITÀ */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
const dataBreve = (iso) => new Date(iso).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const dataLunga = (iso) => new Date(iso).toLocaleString('it-IT', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const nomeUtente = () => memoria.leggi('nome', '');
const urlTool = () => location.origin + location.pathname;

function avviso(testo) {
  const a = $('#avviso');
  a.textContent = testo; a.hidden = false;
  clearTimeout(avviso.t); avviso.t = setTimeout(() => (a.hidden = true), 2600);
}

async function comprimi(obj) {
  const flusso = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const byte = new Uint8Array(await new Response(flusso).arrayBuffer());
  let bin = ''; for (let i = 0; i < byte.length; i += 0x8000) bin += String.fromCharCode(...byte.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function decomprimi(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const byte = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const flusso = new Blob([byte]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return JSON.parse(await new Response(flusso).text());
}

/* Link corto: i commenti compressi vanno nell'archivio su Cloudflare e il link porta solo il codice.
   Se l'archivio non risponde si torna al link lungo con i commenti dentro (#r=). */
const ARCHIVIO = 'https://archivio-commenti.archivio-commenti.workers.dev';
const linkSalvati = new Map();
async function linkRitorno(dati) {
  const r = await comprimi(dati);
  if (linkSalvati.has(r)) return linkSalvati.get(r);
  try {
    const risp = await fetch(ARCHIVIO + '/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ r }), signal: AbortSignal.timeout(8000),
    });
    const { id } = await risp.json();
    if (!risp.ok || !id) throw new Error('archivio');
    const link = urlTool() + '#c=' + id;
    linkSalvati.set(r, link);
    return link;
  } catch {
    return urlTool() + '#r=' + r;
  }
}
// «Invia i commenti»: salva nell'archivio e fa partire la mail di notifica ad Alessio.
async function inviaCommenti(dati, info) {
  const r = await comprimi(dati);
  const risp = await fetch(ARCHIVIO + '/invia', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ r, strumento: urlTool(), ...info }), signal: AbortSignal.timeout(12000),
  });
  const esito = await risp.json().catch(() => ({}));
  if (!risp.ok || !esito.link) throw new Error('archivio');
  linkSalvati.set(r, esito.link);
  return esito; // { link, mail }
}
async function leggiArchivio(id) {
  const risp = await fetch(ARCHIVIO + '/' + encodeURIComponent(id), { signal: AbortSignal.timeout(10000) });
  if (risp.status === 404) throw new Error('scaduto');
  if (!risp.ok) throw new Error('rete');
  return (await risp.json()).r;
}

/* ------------------------------------------------- REVISIONE CONDIVISA
   Una «stanza» per prototipo: stesso link per tutti (#s=<id>), commenti in diretta via websocket.
   Chi apre la stanza ha la chiave (#k=, salvata nel browser): solo lui segna i commenti come risolti.
   Ognuno può modificare ed eliminare solo i propri commenti. */
const segreto = memoria.leggi('segreto') || (() => { const x = uid() + uid() + uid(); memoria.scrivi('segreto', x); return x; })();
const io = { aid: '', prop: false };
let ws = null, coda = [], tentativi = 0, presenti = [];

async function creaStanza(url, progetto) {
  const risp = await fetch(ARCHIVIO + '/stanza', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, progetto, strumento: urlTool() }), signal: AbortSignal.timeout(10000),
  });
  const esito = await risp.json().catch(() => ({}));
  if (!risp.ok || !esito.id) throw new Error(esito.errore || 'rete');
  memoria.scrivi('prop:' + esito.id, esito.k);
  return esito; // { id, k }
}
const linkStanza = (id, k = '') => urlTool() + '#s=' + id + (k ? '&k=' + k : '');

function connetti() {
  statoConnessione('collego');
  ws = new WebSocket(ARCHIVIO.replace(/^http/, 'ws') + '/stanza/' + S.stanza);
  ws.onopen = () => ws.send(JSON.stringify({ t: 'ciao', nome: nomeUtente(), segreto, k: memoria.leggi('prop:' + S.stanza, '') }));
  ws.onmessage = (e) => { try { ricevi(JSON.parse(e.data)); } catch (err) { console.warn(err); } };
  ws.onclose = () => {
    ws = null; statoConnessione('offline');
    setTimeout(connetti, Math.min(10000, 800 * 2 ** tentativi++));
  };
}
function manda(m) {
  if (ws && ws.readyState === 1 && io.aid) ws.send(JSON.stringify(m));
  else coda.push(m);
}
function statoConnessione(st) {
  const el = $('#presenti'); if (!el) return;
  el.hidden = false;
  el.dataset.stato = st;
  if (st === 'online') {
    const altri = presenti.length;
    el.querySelector('span').textContent = altri <= 1 ? 'Solo tu qui' : altri + ' persone qui';
    el.dataset.tip = presenti.join(', ');
  } else {
    el.querySelector('span').textContent = st === 'collego' ? 'Mi collego…' : 'Non connesso, riprovo…';
    el.dataset.tip = 'I commenti nuovi partono appena torna la connessione';
  }
}
function ricevi(m) {
  if (m.t === 'stato') {
    io.aid = m.aid; io.prop = m.prop; tentativi = 0;
    const inAttesa = new Map(coda.filter((x) => x.t === 'aggiungi').map((x) => [x.c.id, x.c]));
    S.commenti = [...m.commenti, ...[...inAttesa.values()].filter((c) => !m.commenti.some((x) => x.id === c.id))];
    S.progetto = m.meta.progetto || S.progetto;
    const da = coda; coda = []; da.forEach((x) => ws.send(JSON.stringify(x)));
    $('#titolo-modo').textContent = io.prop ? 'Revisione condivisa · sei il proprietario' : 'Revisione condivisa';
    etichettaRisolviTutti();
    statoConnessione('online');
    aggiornaTutto();
  }
  if (m.t === 'presenti') { presenti = m.persone; statoConnessione('online'); }
  if (m.t === 'commento') {
    const i = S.commenti.findIndex((c) => c.id === m.c.id);
    if (i >= 0) S.commenti[i] = m.c; else S.commenti.push(m.c);
    aggiornaTutto(m.c.id);
  }
  if (m.t === 'rimosso') {
    S.commenti = S.commenti.filter((c) => c.id !== m.id);
    if (selezionato === m.id) { selezionato = null; fumetto.hidden = true; }
    aggiornaTutto();
  }
  if (m.t === 'errore') avviso(m.testo);
}
// Ridisegna dopo un cambiamento arrivato dagli altri, senza perdere quello che si sta scrivendo.
function aggiornaTutto(idCambiato = null) {
  salva();
  if (!ov) return;
  costruisciLivello(); disegnaLista(); aggiornaSelettorePagine();
  if (!fumetto.hidden && !bozza && selezionato && (!idCambiato || idCambiato === selezionato)) {
    const scritto = $('[data-campo="testo"]', fumetto)?.value;
    if (!scritto) apriFumetto();
  } else posizionaFumetto();
}
const mio = (c) => (S.stanza ? c.aid && c.aid === io.aid : c.autore === nomeUtente());
const puoRisolvere = (c) => !S.stanza || io.prop || mio(c);

// «Risolvi tutti»: nella revisione condivisa chi commenta risolve i suoi, il proprietario tutti.
function risolviTutti() {
  const da = S.commenti.filter((c) => !c.risolto && puoRisolvere(c));
  if (!da.length) { avviso(S.stanza && !io.prop ? 'Non hai commenti tuoi da risolvere' : 'Non ci sono commenti da risolvere'); return; }
  const quali = S.stanza && !io.prop ? (da.length === 1 ? 'il tuo commento aperto' : `i tuoi ${da.length} commenti aperti`) : (da.length === 1 ? "l'unico commento aperto" : `tutti i ${da.length} commenti aperti`);
  if (!confirm(`Segno come risolti ${quali}? Potrai riaprirli uno per uno.`)) return;
  for (const c of da) { c.risolto = true; if (S.stanza) manda({ t: 'risolvi', id: c.id, risolto: true }); }
  salva(); costruisciLivello(); disegnaLista();
  if (!fumetto.hidden && selezionato) apriFumetto();
  avviso(da.length === 1 ? 'Commento risolto' : da.length + ' commenti risolti');
}
function etichettaRisolviTutti() {
  const solo = S.stanza && !io.prop;
  $('#btn-risolvi-tutti').textContent = solo ? 'Risolvi i miei' : 'Risolvi tutti';
  $('#btn-cancella-tutti').textContent = solo ? 'Cancella i miei' : 'Cancella tutti';
}

// «Cancella tutti»: per ricominciare da zero. Nella revisione condivisa chi commenta cancella i suoi,
// il proprietario tutti (per tutti). Non si può annullare: chiede sempre conferma.
function cancellaTutti() {
  const solo = S.stanza && !io.prop;
  const da = S.commenti.filter((c) => !S.stanza || io.prop || mio(c));
  if (!da.length) { avviso(solo ? 'Non hai commenti tuoi da cancellare' : 'Non ci sono commenti da cancellare'); return; }
  const n = da.length;
  const quali = solo ? (n === 1 ? 'il tuo commento' : `i tuoi ${n} commenti`) : (n === 1 ? "l'unico commento" : `tutti i ${n} commenti`);
  const chi = S.stanza && !solo ? ' Spariranno per tutte le persone della revisione.' : '';
  if (!confirm(`Cancello ${quali}, con le risposte?${chi}\n\nNon si può annullare.`)) return;
  const via = new Set(da.map((c) => c.id));
  if (S.stanza) for (const id of via) manda({ t: 'elimina', id });
  S.commenti = S.commenti.filter((c) => !via.has(c.id));
  selezionato = null; bozza = null; fumetto.hidden = true;
  salva(); costruisciLivello(); disegnaLista(); aggiornaSelettorePagine();
  avviso(n === 1 ? 'Commento cancellato' : n + ' commenti cancellati');
}

async function copia(testo) {
  try { await navigator.clipboard.writeText(testo); avviso('Link copiato'); }
  catch { prompt('Copia il link:', testo); }
}

/* Chiave stabile della pagina: percorso senza index.html né slash finale */
function chiavePagina(indirizzo) {
  const u = new URL(indirizzo);
  return u.pathname.replace(/index\.html?$/i, '').replace(/\/$/, '') || '/';
}
function etichettaPagina(k) {
  if (doc && k === chiavePagina(pagina) && doc.title) return doc.title;
  const titolo = S.commenti.find((c) => c.pagina === k && c.titoloPagina)?.titoloPagina;
  if (titolo) return titolo;
  if (k === chiavePagina(S.url)) return 'Pagina iniziale';
  return k.split('/').filter(Boolean).pop() || k;
}

function salva() { memoria.scrivi(chiave, S); }

/* ---------------------------------------------------------------- AVVIO */
async function init() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const qs = new URLSearchParams(location.search);

  if (hash.get('s')) {
    const id = hash.get('s');
    if (hash.get('k')) { memoria.scrivi('prop:' + id, hash.get('k')); history.replaceState(null, '', urlTool() + '#s=' + id); } // replaceState non scatena hashchange
    let st;
    try {
      const risp = await fetch(ARCHIVIO + '/stanza/' + encodeURIComponent(id), { signal: AbortSignal.timeout(10000) });
      if (risp.status === 404 || risp.status === 400) throw new Error('scaduto');
      if (!risp.ok) throw new Error('rete');
      st = await risp.json();
    } catch (e) {
      mostraAvvio(e.message === 'scaduto' ? 'Non trovo questa revisione condivisa: controlla il link.' : 'Non riesco ad aprire la revisione: controlla la connessione e ricarica la pagina.');
      return;
    }
    chiave = 'stanza:' + id;
    S = { v: 1, url: st.meta.url, progetto: st.meta.progetto, email: '', commenti: st.commenti, stanza: id };
    salva();
    avviaRevisione();
    connetti();
    if (!memoria.leggi('visto-guida')) guida();
    return;
  }

  if (hash.get('c')) {
    let r;
    try { r = await leggiArchivio(hash.get('c')); }
    catch (e) {
      mostraAvvio(e.message === 'scaduto'
        ? 'Non trovo questi commenti: il link è sbagliato o è scaduto. Usa il report allegato.'
        : 'Non riesco a leggere i commenti: controlla la connessione e ricarica la pagina.');
      return;
    }
    hash.set('r', r);
  }

  if (hash.get('r')) {
    let dati;
    try { dati = await decomprimi(hash.get('r')); }
    catch { mostraAvvio('Il link di ritorno è incompleto: forse è stato tagliato dal programma di posta. Usa il report allegato.'); return; }
    chiave = 'ritorno:' + dati.url + ':' + dati.inviato;
    S = memoria.leggi(chiave) || { ...dati, ritorno: true };
    S.ritorno = true;
    salva();
    avviaRevisione();
    return;
  }

  const url = qs.get('p');
  if (url) {
    chiave = 'rev:' + url;
    const salvato = memoria.leggi(chiave);
    S = { v: 1, url, progetto: qs.get('n') || salvato?.progetto || '', email: qs.get('e') || '', commenti: salvato?.commenti || [] };
    salva();
    avviaRevisione();
    if (!memoria.leggi('visto-guida')) guida();
    return;
  }
  mostraAvvio();
}

function mostraAvvio(errore = '') {
  $('#avvio').hidden = false;
  $('#revisione').hidden = true;
  const f = $('#form-avvio');
  const ultimo = memoria.leggi('ultimo-avvio', {});
  for (const k of ['url', 'nome', 'email']) if (ultimo[k] && !f[k].value) f[k].value = ultimo[k];
  $('#avvio-esito').textContent = errore;

  const leggiModulo = () => {
    const url = f.url.value.trim();
    if (!/^https?:\/\//i.test(url)) { $('#avvio-esito').textContent = 'Scrivi l\'indirizzo completo, con https://'; return null; }
    const dati = { url, nome: f.nome.value.trim(), email: f.email.value.trim() };
    memoria.scrivi('ultimo-avvio', dati);
    const p = new URLSearchParams({ p: url });
    if (dati.nome) p.set('n', dati.nome);
    if (dati.email) p.set('e', dati.email);
    return urlTool() + '?' + p.toString();
  };

  f.onsubmit = (e) => { e.preventDefault(); const l = leggiModulo(); if (l) location.href = l; };
  $('#btn-link-cliente').onclick = () => {
    const l = leggiModulo(); if (!l) return;
    $('#link-cliente').value = l;
    $('#link-pronto').hidden = false;
    $('#avvio-esito').textContent = location.protocol === 'file:' ? 'Attenzione: il tool è aperto dal disco. Per mandare il link al cliente deve essere pubblicato online.' : '';
  };
  $('#btn-copia-cliente').onclick = () => copia($('#link-cliente').value);
  $('#btn-stanza').onclick = async (e) => {
    const url = f.url.value.trim();
    if (!/^https?:\/\//i.test(url)) { $('#avvio-esito').textContent = 'Scrivi l\'indirizzo completo, con https://'; return; }
    memoria.scrivi('ultimo-avvio', { url, nome: f.nome.value.trim(), email: f.email.value.trim() });
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Creo la revisione…';
    try {
      const { id, k } = await creaStanza(url, f.nome.value.trim());
      $('#link-stanza').value = linkStanza(id);
      $('#link-proprietario').value = linkStanza(id, k);
      $('#stanza-pronta').hidden = false;
      $('#avvio-esito').textContent = '';
      $('#btn-apri-stanza').onclick = () => { location.href = linkStanza(id, k); };
      $('#btn-copia-stanza').onclick = () => copia($('#link-stanza').value);
      $('#btn-copia-proprietario').onclick = () => copia($('#link-proprietario').value);
    } catch (err) {
      $('#avvio-esito').textContent = location.protocol === 'file:' ? 'La revisione condivisa funziona solo con il tool online.' : 'Non riesco a creare la revisione: ' + (err.message === 'rete' ? 'controlla la connessione.' : err.message);
    }
    b.disabled = false; b.textContent = 'Crea revisione condivisa';
  };
}

/* ------------------------------------------------------------ REVISIONE */
function avviaRevisione() {
  $('#avvio').hidden = true;
  $('#revisione').hidden = false;
  $('#titolo-progetto').textContent = S.progetto || new URL(S.url).host;
  $('#titolo-modo').textContent = S.stanza ? 'Revisione condivisa' : S.ritorno ? `Commenti ricevuti${S.da ? ' da ' + S.da : ''} · ${dataBreve(S.inviato)}` : 'Revisione del prototipo';
  document.title = `${S.progetto || 'Prototipo'} · Revisione · alessio granella`;
  if (S.ritorno) $('#btn-invia').textContent = 'Condividi i commenti';
  if (S.ritorno) $('#filtro-pagina').value = 'tutte';

  $$('#strumenti button').forEach((b) => (b.onclick = () => scegliStrumento(b.dataset.tool)));
  $$('#viewport button').forEach((b) => (b.onclick = () => scegliLarghezza(+b.dataset.w)));
  $('#mostra-commenti').onchange = () => ov && (ov.root.host.style.setProperty('visibility', $('#mostra-commenti').checked ? 'visible' : 'hidden', 'important'));
  $('#filtro-pagina').onchange = disegnaLista;
  $('#filtro-stato').onchange = disegnaLista;
  $('#sel-pagina').onchange = (e) => e.target.value && caricaPagina(e.target.value);
  $('#btn-invia').onclick = apriInvio;
  $('#btn-elenco').onclick = apriElenco;
  $('#btn-aiuto').onclick = () => guida();
  $('#btn-risolvi-tutti').onclick = risolviTutti;
  $('#btn-cancella-tutti').onclick = cancellaTutti;
  etichettaRisolviTutti();
  document.addEventListener('keydown', scorciatoie);
  window.addEventListener('resize', () => { posiziona(); posizionaFumetto(); });

  scegliStrumento('naviga');
  const prima = S.ritorno && S.commenti.length ? assoluto(S.commenti[0].pagina) : S.url;
  caricaPagina(prima);
}

function assoluto(chiaveP) {
  const u = new URL(S.url);
  return u.origin + chiaveP + (chiaveP.endsWith('/') || /\.[a-z0-9]+$/i.test(chiaveP) ? '' : '/');
}

function scegliStrumento(t) {
  strumento = t;
  $$('#strumenti button').forEach((b) => b.classList.toggle('attivo', b.dataset.tool === t));
  $('#aiuto-tool').textContent = AIUTI[t];
  if (ov) {
    ov.root.host.dataset.strumento = t;
    ov.evidenza.hidden = true;
    impostaCursore();
  }
  if (t !== 'testo' && win) win.getSelection()?.removeAllRanges();
}

function impostaCursore() {
  if (!doc) return;
  let st = doc.getElementById('ag-revisione-cursore');
  if (!st) { st = doc.createElement('style'); st.id = 'ag-revisione-cursore'; doc.head.appendChild(st); }
  st.textContent = {
    nota: '*,*::before,*::after{cursor:crosshair!important}',
    area: '*,*::before,*::after{cursor:crosshair!important;user-select:none!important}',
    elemento: '*,*::before,*::after{cursor:pointer!important;user-select:none!important}',
    testo: '*,*::before,*::after{cursor:text!important;user-select:text!important;-webkit-user-select:text!important}',
    naviga: '',
  }[strumento];
}

function scegliLarghezza(w) {
  larghezza = w;
  $$('#viewport button').forEach((b) => b.classList.toggle('attivo', +b.dataset.w === w));
  const c = $('#cornice');
  c.style.width = w ? w + 'px' : '100%';
  c.classList.toggle('ridotta', !!w);
  setTimeout(() => { posiziona(); posizionaFumetto(); }, 260);
}

function scorciatoie(e) {
  const t = e.target;
  if (t.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const mappa = { v: 'naviga', n: 'nota', t: 'testo', a: 'area', e: 'elemento' };
  const k = e.key.toLowerCase();
  if (mappa[k]) { e.preventDefault(); scegliStrumento(mappa[k]); }
  if (e.key === 'Escape') { chiudiFumetto(); scegliStrumento('naviga'); }
}

/* ------------------------------------------------------ CARICA UNA PAGINA */
async function caricaPagina(indirizzo, ancoraHash = '') {
  chiudiFumetto();
  const car = $('#caricamento');
  car.hidden = false; car.classList.remove('errore');
  car.innerHTML = '<span>Carico la pagina…</span>';

  let html, finale;
  try {
    const r = await fetch(indirizzo, { mode: 'cors', cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const tipo = r.headers.get('content-type') || '';
    if (tipo && !/html/i.test(tipo)) { window.open(indirizzo, '_blank', 'noopener'); car.hidden = true; return; }
    html = await r.text();
    finale = r.url || indirizzo;
  } catch (err) {
    car.classList.add('errore');
    car.innerHTML = `<span><strong>Non riesco ad aprire questa pagina.</strong>
      ${esc(indirizzo)}<br><br>Il sito deve essere online e permettere la lettura da altri siti (CORS):
      i prototipi pubblicati su GitHub Pages funzionano. Controlla l'indirizzo e riprova.</span>`;
    return;
  }

  pagina = finale.split('#')[0];
  html = await spriteNelTesto(html);
  const base = `<base href="${esc(pagina)}">`;
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + base) : base + html;

  await new Promise((ok) => { frame.onload = ok; frame.srcdoc = html; });
  win = frame.contentWindow; doc = frame.contentDocument;

  preparaPagina();
  aggiornaSelettorePagine();
  disegnaLista();
  car.hidden = true;

  if (ancoraHash) {
    const el = doc.getElementById(decodeURIComponent(ancoraHash.slice(1)));
    el?.scrollIntoView();
  }
}

function preparaPagina() {
  // Livello commenti in shadow DOM, attaccato a <html> per non disturbare il layout del body
  const host = doc.createElement('ag-revisione');
  host.setAttribute('style', 'all:initial!important;position:absolute!important;top:0!important;left:0!important;width:0!important;height:0!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;');
  doc.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS_LIVELLO}</style><div class="strato"></div><div class="evidenza" hidden></div><div class="riquadro" hidden></div>`;
  ov = { root, strato: $('.strato', root), evidenza: $('.evidenza', root), riquadro: $('.riquadro', root), gruppi: new Map() };
  host.dataset.strumento = strumento;
  host.style.setProperty('visibility', $('#mostra-commenti').checked ? 'visible' : 'hidden', 'important');
  impostaCursore();

  // Intercetta navigazione e clic a seconda dello strumento
  const blocca = (e) => {
    if (e.composedPath().includes(host)) return;            // clic sui pallini: passano
    if (strumento === 'naviga') return;
    if (strumento === 'testo' && /^(mousedown|mouseup|pointerdown|pointerup|mousemove|selectstart)$/.test(e.type)) return;
    // annullare pointerdown/touchstart sopprimerebbe i mouseup che usiamo: lì si ferma solo la propagazione
    if (!/^(pointerdown|pointerup|touchstart)$/.test(e.type)) e.preventDefault();
    e.stopPropagation();   // i nostri ascoltatori su window restano attivi
  };
  for (const t of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'submit', 'auxclick', 'contextmenu'])
    win.addEventListener(t, blocca, { capture: true, passive: false });

  win.addEventListener('click', clicNavigazione);             // fase di bolla: prima agisce il prototipo
  win.addEventListener('submit', (e) => e.preventDefault());
  win.addEventListener('mousedown', inizioGesto, true);
  win.addEventListener('mousemove', movimentoGesto, true);
  win.addEventListener('mouseup', fineGesto, true);
  win.addEventListener('keydown', scorciatoie);
  win.addEventListener('scroll', () => requestAnimationFrame(() => { posiziona(); posizionaFumetto(); }), { passive: true });
  win.addEventListener('resize', () => requestAnimationFrame(posiziona));
  doc.documentElement.addEventListener('mouseleave', () => (ov.evidenza.hidden = true));

  // Le pagine cambiano dopo il caricamento (font, immagini, animazioni): riposiziona spesso all'inizio
  let n = 0; const giro = setInterval(() => { if (win !== frame.contentWindow || ++n > 20) return clearInterval(giro); posiziona(); }, 250);
  win.addEventListener('load', posiziona);
  new win.ResizeObserver(() => posiziona()).observe(doc.body || doc.documentElement);

  costruisciLivello();
  incorporaSprite();
}

/* Prima del caricamento: stessa operazione sull'HTML scritto nel file */
async function spriteNelTesto(html) {
  const re = /(<use\b[^>]*?\b(?:xlink:)?href=)(["'])([^"'#][^"']*)#([^"']+)\2/gi;
  const file = new Map();
  for (const m of html.matchAll(re)) {
    const f = new URL(m[3], pagina).href;
    if (!file.has(f)) file.set(f, 'drt' + file.size + '-');
  }
  if (!file.size) return html;
  let blocco = '';
  await Promise.all([...file].map(async ([f, pref]) => {
    try {
      let svg = (await (await fetch(f)).text()).replace(/<\?xml[^>]*>/, '');
      svg = svg.replace(/\bid=(["'])([^"']+)\1/g, (_, q, id) => `id=${q}${pref}${id}${q}`)
               .replace(/((?:xlink:)?href=)(["'])#([^"']+)\2/g, (_, a, q, id) => `${a}${q}#${pref}${id}${q}`)
               .replace(/<svg\b/i, '<svg aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden"');
      blocco += svg;
    } catch { file.delete(f); }
  }));
  html = html.replace(re, (m, a, q, rel, id) => {
    const pref = file.get(new URL(rel, pagina).href);
    return pref ? `${a}${q}#${pref}${id}${q}` : m;
  });
  return /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + blocco) : html + blocco;
}

/* <use href="icone.svg#x"> non funziona da srcdoc (origine diversa): scarico i file
   SVG, li incollo nascosti nella pagina e riscrivo i riferimenti come #id locali */
async function incorporaSprite() {
  const usi = $$('use', doc).map((u) => [u, u.getAttribute('href') || u.getAttribute('xlink:href') || '']).filter(([, h]) => h && !h.startsWith('#'));
  if (!usi.length) return;
  const d = doc;
  const file = new Map();
  for (const [u, h] of usi) {
    const ass = new URL(h, pagina);
    const f = ass.href.split('#')[0];
    if (!file.has(f)) file.set(f, { pref: 'drs' + file.size + '-', usi: [] });
    file.get(f).usi.push([u, ass.hash.slice(1)]);
  }
  for (const [f, info] of file) {
    try {
      const testo = await (await fetch(f)).text();
      if (d !== doc) return;
      const tmp = d.createElement('div');
      tmp.innerHTML = testo.replace(/<\?xml[^>]*>/, '');
      const svg = tmp.querySelector('svg'); if (!svg) continue;
      svg.querySelectorAll('[id]').forEach((n) => (n.id = info.pref + n.id));
      svg.querySelectorAll('use').forEach((u) => { const h = u.getAttribute('href') || u.getAttribute('xlink:href'); if (h?.startsWith('#')) u.setAttribute('href', '#' + info.pref + h.slice(1)); });
      svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden');
      svg.setAttribute('aria-hidden', 'true');
      d.body.appendChild(svg);
      for (const [u, id] of info.usi) { u.removeAttribute('xlink:href'); u.setAttribute('href', '#' + info.pref + id); }
    } catch {}
  }
}

function clicNavigazione(e) {
  if (strumento !== 'naviga' || e.defaultPrevented) return;
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  const href = a.getAttribute('href') || '';
  if (/^javascript:/i.test(href)) return;
  e.preventDefault();
  const dest = new URL(a.href);
  if (/^(mailto|tel|sms):/i.test(dest.protocol)) { window.open(dest.href, '_blank'); return; }
  const senzaHash = dest.href.split('#')[0];
  if (senzaHash === pagina || href.startsWith('#')) {
    if (dest.hash.length > 1) doc.getElementById(decodeURIComponent(dest.hash.slice(1)))?.scrollIntoView({ behavior: 'smooth' });
    else win.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (a.target === '_blank' || dest.origin !== new URL(S.url).origin || /\.(pdf|zip|jpe?g|png|webp|svg|mp4|docx?|xlsx?)$/i.test(dest.pathname)) {
    window.open(dest.href, '_blank', 'noopener'); return;
  }
  caricaPagina(senzaHash, dest.hash);
}

/* ----------------------------------------------------------- ANCORAGGIO */
function selettore(el) {
  if (!el || el === doc.body || el === doc.documentElement) return 'body';
  const parti = [];
  let n = el;
  while (n && n.nodeType === 1 && n !== doc.body && n !== doc.documentElement) {
    if (n.id && !/^\d/.test(n.id) && doc.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parti.unshift('#' + CSS.escape(n.id)); break; }
    let i = 1, s = n;
    while ((s = s.previousElementSibling)) if (s.tagName === n.tagName) i++;
    parti.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${i})`);
    n = n.parentElement;
  }
  if (!parti[0].startsWith('#')) parti.unshift('body');
  return parti.join(' > ');
}
function trova(sel) { try { return doc.querySelector(sel); } catch { return null; } }

function bersaglio(x, y) {
  let el = doc.elementFromPoint(x, y);
  if (!el) return doc.body;
  if (el instanceof win.SVGElement) el = el.closest('svg') || el;
  return el;
}

/* Elemento "sensato" per lo strumento Elemento: salta i contenitori inline minuscoli */
function bloccoSensato(el) {
  let n = el;
  while (n && n !== doc.body) {
    const r = n.getBoundingClientRect();
    if (r.width >= 24 && r.height >= 16) return n;
    n = n.parentElement;
  }
  return el;
}

function descrivi(el) {
  if (!el || el === doc.body) return 'Pagina';
  const nomi = { h1: 'Titolo', h2: 'Titolo', h3: 'Sottotitolo', h4: 'Sottotitolo', p: 'Paragrafo', a: 'Link', button: 'Pulsante', img: 'Immagine', picture: 'Immagine', svg: 'Grafica', video: 'Video', nav: 'Menu', header: 'Testata', footer: 'Piè di pagina', section: 'Sezione', form: 'Modulo', input: 'Campo', ul: 'Elenco', ol: 'Elenco', li: 'Voce', figure: 'Figura', table: 'Tabella' };
  const tag = el.tagName.toLowerCase();
  const nome = nomi[tag] || 'Blocco';
  let testo = (el.getAttribute('alt') || el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim();
  if (testo.length > 60) testo = testo.slice(0, 58) + '…';
  return testo ? `${nome} «${testo}»` : nome;
}

function rettDoc(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left + win.scrollX, y: r.top + win.scrollY, w: r.width, h: r.height };
}

function fisso(el) {
  for (let n = el; n && n !== doc.documentElement; n = n.parentElement) {
    const p = win.getComputedStyle(n).position;
    if (p === 'fixed' || p === 'sticky') return true;
  }
  return false;
}

/* Calcola la posizione (coordinate di documento) di un'ancora */
function risolvi(a) {
  const el = a.sel ? trova(a.sel) : null;
  const visibile = el && el.getClientRects().length > 0;
  if (!visibile) {
    // ripiego: posizione salvata, scalata sulla larghezza attuale
    const k = a.vw ? doc.documentElement.clientWidth / a.vw : 1;
    return { pin: { x: a.dx * k, y: a.dy }, box: a.dw ? { x: a.dx * k, y: a.dy, w: a.dw * k, h: a.dh } : null, approssimata: true };
  }
  const r = rettDoc(el);
  if (a.tipo === 'nota') return { pin: { x: r.x + a.fx * r.w, y: r.y + a.fy * r.h } };
  if (a.tipo === 'elemento') return { pin: { x: r.x + r.w, y: r.y }, box: r };
  if (a.tipo === 'area') {
    const box = { x: r.x + a.fx * r.w, y: r.y + a.fy * r.h, w: a.fw * r.w, h: a.fh * r.h };
    return { pin: { x: box.x + box.w, y: box.y }, box };
  }
  if (a.tipo === 'testo') {
    const range = rangeTesto(el, a.inizio, a.citazione);
    if (!range) return { pin: { x: r.x + r.w, y: r.y }, box: r, approssimata: true };
    const rett = [...range.getClientRects()].filter((q) => q.width > 1).map((q) => ({ x: q.left + win.scrollX, y: q.top + win.scrollY, w: q.width, h: q.height }));
    if (!rett.length) return { pin: { x: r.x, y: r.y }, approssimata: true };
    const ultimo = rett[rett.length - 1];
    return { pin: { x: ultimo.x + ultimo.w, y: rett[0].y }, righe: rett };
  }
  return { pin: { x: r.x, y: r.y } };
}

function nodiTesto(el) {
  const w = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out = []; let n; while ((n = w.nextNode())) out.push(n);
  return out;
}
function rangeTesto(el, inizio, citazione) {
  const nodi = nodiTesto(el);
  const tutto = nodi.map((n) => n.data).join('');
  let start = inizio;
  if (tutto.substr(start, citazione.length) !== citazione) {
    start = tutto.indexOf(citazione);
    if (start < 0) return null;
  }
  const fine = start + citazione.length;
  const range = doc.createRange();
  let pos = 0, fatto = 0;
  for (const n of nodi) {
    const len = n.data.length;
    if (!fatto && start <= pos + len) { range.setStart(n, start - pos); fatto = 1; }
    if (fatto && fine <= pos + len) { range.setEnd(n, fine - pos); return range; }
    pos += len;
  }
  return null;
}

/* ------------------------------------------------------- GESTI DEL MOUSE */
let gesto = null;

function inizioGesto(e) {
  if (e.button !== 0 || e.composedPath().includes(ov.root.host)) return;
  if (strumento === 'area') gesto = { x0: e.clientX, y0: e.clientY, sx: win.scrollX, sy: win.scrollY };
}

function movimentoGesto(e) {
  if (strumento === 'elemento' && !bozza) {
    const el = bloccoSensato(bersaglio(e.clientX, e.clientY));
    const r = rettDoc(el);
    Object.assign(ov.evidenza.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
    ov.evidenza.dataset.etichetta = descrivi(el);
    ov.evidenza.hidden = false;
  }
  if (strumento === 'area' && gesto) {
    const x = Math.min(gesto.x0, e.clientX) + win.scrollX, y = Math.min(gesto.y0, e.clientY) + win.scrollY;
    Object.assign(ov.riquadro.style, { left: x + 'px', top: y + 'px', width: Math.abs(e.clientX - gesto.x0) + 'px', height: Math.abs(e.clientY - gesto.y0) + 'px' });
    ov.riquadro.hidden = false;
  }
}

function fineGesto(e) {
  if (e.button !== 0 || e.composedPath().includes(ov.root.host)) return;
  const x = e.clientX, y = e.clientY;
  const vw = doc.documentElement.clientWidth;
  const base = { vw, larghezza: larghezza || 'desktop' };

  if (strumento === 'nota') {
    const el = bersaglio(x, y); const r = el.getBoundingClientRect();
    nuovaBozza({ ...base, tipo: 'nota', sel: selettore(el), fx: (x - r.left) / (r.width || 1), fy: (y - r.top) / (r.height || 1), dx: x + win.scrollX, dy: y + win.scrollY, descr: descrivi(el) });
  }

  if (strumento === 'elemento') {
    const el = bloccoSensato(bersaglio(x, y)); const r = rettDoc(el);
    nuovaBozza({ ...base, tipo: 'elemento', sel: selettore(el), dx: r.x, dy: r.y, dw: r.w, dh: r.h, descr: descrivi(el) });
  }

  if (strumento === 'area' && gesto) {
    const g = gesto; gesto = null;
    const x0 = Math.min(g.x0, x), y0 = Math.min(g.y0, y), w = Math.abs(x - g.x0), h = Math.abs(y - g.y0);
    if (w < 8 || h < 8) { ov.riquadro.hidden = true; return; }
    // contenitore: il più piccolo antenato comune che contiene il riquadro
    let el = bersaglio(x0 + w / 2, y0 + h / 2);
    const contiene = (n) => { const r = n.getBoundingClientRect(); return r.left <= x0 + 1 && r.top <= y0 + 1 && r.right >= x0 + w - 1 && r.bottom >= y0 + h - 1; };
    while (el && el !== doc.body && !contiene(el)) el = el.parentElement;
    el = el || doc.body;
    const r = el.getBoundingClientRect();
    const rif = el === doc.body ? { left: -win.scrollX, top: -win.scrollY, width: doc.documentElement.scrollWidth, height: doc.documentElement.scrollHeight } : r;
    nuovaBozza({ ...base, tipo: 'area', sel: selettore(el), fx: (x0 - rif.left) / rif.width, fy: (y0 - rif.top) / rif.height, fw: w / rif.width, fh: h / rif.height,
      dx: x0 + win.scrollX, dy: y0 + win.scrollY, dw: w, dh: h, descr: 'Riquadro su ' + descrivi(el).toLowerCase() });
  }

  if (strumento === 'testo') {
    setTimeout(() => {
      const s = win.getSelection();
      if (!s || s.isCollapsed) return;
      const testo = s.toString();
      if (!testo.trim()) return;
      const range = s.getRangeAt(0);
      let el = range.commonAncestorContainer;
      if (el.nodeType !== 1) el = el.parentElement;
      const prima = doc.createRange(); prima.setStart(el, 0); prima.setEnd(range.startContainer, range.startOffset);
      const inizio = prima.toString().length;
      const r = range.getBoundingClientRect();
      nuovaBozza({ ...base, tipo: 'testo', sel: selettore(el), inizio, citazione: testo, dx: r.left + win.scrollX, dy: r.top + win.scrollY, descr: descrivi(el) });
      s.removeAllRanges();
    }, 0);
  }
}

/* ------------------------------------------------------------- COMMENTI */
function nuovaBozza(ancora) {
  bozza = ancora;
  selezionato = null;
  disegnaLista();
  costruisciLivello();
  apriFumetto();
}

function prossimoNumero() { return S.commenti.reduce((m, c) => Math.max(m, c.n), 0) + 1; }

function salvaBozza(testo, nome) {
  if (nome) { memoria.scrivi('nome', nome); if (S.stanza) manda({ t: 'nome', nome }); }
  const c = {
    id: uid(), n: prossimoNumero(), pagina: chiavePagina(pagina), titoloPagina: doc.title || '',
    ancora: bozza, testo, autore: nome || nomeUtente() || 'Anonimo', data: new Date().toISOString(),
    risolto: false, risposte: [],
  };
  if (S.stanza) { c.aid = io.aid; manda({ t: 'aggiungi', c }); }
  S.commenti.push(c);
  bozza = null; ov.riquadro.hidden = true;
  salva();
  selezionato = c.id;
  costruisciLivello(); disegnaLista(); aggiornaSelettorePagine();
  apriFumetto();
}

function annullaBozza() { bozza = null; if (ov) ov.riquadro.hidden = true; costruisciLivello(); }

function commento(id) { return S.commenti.find((c) => c.id === id); }

function seleziona(id, { scorri = true } = {}) {
  const c = commento(id); if (!c) return;
  bozza = null;
  if (c.pagina !== chiavePagina(pagina)) {
    caricaPagina(assoluto(c.pagina)).then(() => seleziona(id));
    return;
  }
  selezionato = id;
  costruisciLivello(); disegnaLista();
  if (scorri) {
    const pos = risolvi(c.ancora);
    const alto = pos.box ? pos.box.y : pos.pin.y;
    win.scrollTo({ top: Math.max(0, alto - win.innerHeight * 0.3), behavior: 'smooth' });
    setTimeout(apriFumetto, 380);
  } else apriFumetto();
  $(`.scheda[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ------------------------------------------------------ LIVELLO NELLA PAGINA */
const CSS_LIVELLO = `
:host{all:initial}
*{box-sizing:border-box}
.strato,.evidenza,.riquadro{position:absolute;left:0;top:0}
.gruppo{position:absolute;left:0;top:0}
.pin{position:absolute;width:28px;height:28px;margin:-14px 0 0 -14px;
 background:#D14124;color:#fff;font:600 12px/28px 'Inter',system-ui,-apple-system,'Segoe UI',sans-serif;text-align:center;
 outline:2px solid #F0EFEE;pointer-events:auto;cursor:pointer;user-select:none;
 transition:transform 180ms cubic-bezier(.2,.7,.2,1)}
.pin:hover{transform:scale(1.1)}
.attivo .pin,.bozza .pin{background:#1A2B1E;color:#E4E8E4;transform:scale(1.12)}
.risolto .pin{background:#8FAF90;color:#1A2B1E}
.approssimata .pin{outline:2px dashed #D14124;outline-offset:2px}
.box{position:absolute;border:2px solid #D14124;background:rgba(209,65,36,.06);pointer-events:none}
.attivo .box,.bozza .box{border-color:#1A2B1E;background:rgba(26,43,30,.07)}
.risolto .box{border-color:#8FAF90;background:transparent;border-style:dashed}
.riga{position:absolute;background:rgba(209,65,36,.22);border-bottom:2px solid #D14124;pointer-events:none;mix-blend-mode:multiply}
.attivo .riga,.bozza .riga{background:rgba(26,43,30,.16);border-color:#1A2B1E}
.risolto .riga{background:transparent;border-bottom-style:dashed;border-color:#8FAF90}
.evidenza{position:absolute;outline:2px solid #1A2B1E;outline-offset:1px;background:rgba(26,43,30,.06);pointer-events:none}
.evidenza::after{content:attr(data-etichetta);position:absolute;left:-2px;bottom:100%;margin-bottom:4px;max-width:340px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
 background:#1A2B1E;color:#E4E8E4;font:500 11px/1 'Inter',system-ui,-apple-system,'Segoe UI',sans-serif;padding:6px 8px}
.riquadro{position:absolute;border:2px dashed #1A2B1E;background:rgba(26,43,30,.07);pointer-events:none}
[hidden]{display:none!important}
`;

function costruisciLivello() {
  if (!ov) return;
  ov.strato.textContent = '';
  ov.gruppi.clear();
  const qui = chiavePagina(pagina);
  const voci = S.commenti.filter((c) => c.pagina === qui);
  if (bozza) voci.push({ id: '__bozza', n: '+', ancora: bozza, bozza: true });
  for (const c of voci) {
    const g = doc.createElement('div');
    g.className = 'gruppo' + (c.bozza ? ' bozza' : '') + (c.id === selezionato ? ' attivo' : '') + (c.risolto ? ' risolto' : '');
    const pin = doc.createElement('div');
    pin.className = 'pin'; pin.textContent = c.n;
    pin.title = c.bozza ? 'Nuovo commento' : `${c.autore}: ${c.testo.slice(0, 80)}`;
    if (!c.bozza) pin.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); seleziona(c.id, { scorri: false }); });
    g.appendChild(pin);
    ov.strato.appendChild(g);
    ov.gruppi.set(c.id, { g, pin, c });
  }
  posiziona();
}

function posiziona() {
  if (!ov || !doc) return;
  for (const { g, pin, c } of ov.gruppi.values()) {
    const p = risolvi(c.ancora);
    g.classList.toggle('approssimata', !!p.approssimata);
    $$('.box, .riga', g).forEach((n) => n.remove());
    if (p.box) {
      const b = doc.createElement('div'); b.className = 'box';
      Object.assign(b.style, { left: p.box.x + 'px', top: p.box.y + 'px', width: p.box.w + 'px', height: p.box.h + 'px' });
      g.insertBefore(b, pin);
    }
    for (const r of p.righe || []) {
      const b = doc.createElement('div'); b.className = 'riga';
      Object.assign(b.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
      g.insertBefore(b, pin);
    }
    // i pallini non escono dalla pagina
    const maxX = doc.documentElement.clientWidth + win.scrollX - 18;
    pin.style.left = Math.min(Math.max(p.pin.x, 18), maxX) + 'px';
    pin.style.top = Math.max(p.pin.y, 18) + 'px';
  }
}

/* --------------------------------------------------------------- FUMETTO */
function apriFumetto() {
  const c = selezionato && commento(selezionato);
  if (!bozza && !c) return chiudiFumetto();
  const nome = nomeUtente();

  if (bozza) {
    fumetto.innerHTML = `
      <div class="fumetto__testa"><span class="numero">+</span><span class="titolo">${esc(TIPI[bozza.tipo])} · nuovo commento</span>
        <button class="fumetto__chiudi" data-az="annulla">Chiudi</button></div>
      ${bozza.tipo === 'testo' ? `<div class="scheda__citazione">«${esc(bozza.citazione.slice(0, 160))}${bozza.citazione.length > 160 ? '…' : ''}»</div>` : `<p class="suggerimento">${esc(bozza.descr)}</p>`}
      ${nome ? '' : '<label class="campo"><span>Il tuo nome</span><input type="text" data-campo="nome" placeholder="Nome e cognome" autocomplete="name"></label>'}
      <label class="campo"><span class="visivamente-nascosto">Commento</span><textarea data-campo="testo" placeholder="Scrivi il commento…"></textarea></label>
      <div class="fumetto__azioni"><span class="suggerimento spinta">⌘ + Invio per salvare</span>
        <button class="btn btn--testo" data-az="annulla">Annulla</button>
        <button class="btn btn--teal btn--piccolo" data-az="salva">Salva</button></div>`;
  } else {
    const suo = mio(c);
    fumetto.innerHTML = `
      <div class="fumetto__testa"><span class="numero">${c.n}</span><span class="titolo">${esc(TIPI[c.ancora.tipo])}${c.risolto ? ' · risolto' : ''}</span>
        <button class="fumetto__chiudi" data-az="chiudi">Chiudi</button></div>
      ${c.ancora.tipo === 'testo' ? `<div class="scheda__citazione">«${esc(c.ancora.citazione.slice(0, 160))}${c.ancora.citazione.length > 160 ? '…' : ''}»</div>` : `<p class="suggerimento">${esc(c.ancora.descr || '')}</p>`}
      <div class="voce"><div class="voce__meta"><strong>${esc(c.autore)}</strong> · ${dataBreve(c.data)}${c.modificato ? ' · modificato' : ''}</div>
        <div class="voce__testo" data-testo>${esc(c.testo)}</div></div>
      ${c.risposte.map((r) => `<div class="voce"><div class="voce__meta"><strong>${esc(r.autore)}</strong> · ${dataBreve(r.data)}</div><div class="voce__testo">${esc(r.testo)}</div></div>`).join('')}
      ${nome ? '' : '<label class="campo"><span>Il tuo nome</span><input type="text" data-campo="nome" placeholder="Nome e cognome" autocomplete="name"></label>'}
      <label class="campo"><span class="visivamente-nascosto">Risposta</span><textarea data-campo="testo" placeholder="Rispondi…" rows="2" style="min-height:56px"></textarea></label>
      <div class="fumetto__azioni">
        ${suo || (S.stanza && io.prop) ? '<button class="btn btn--pericolo btn--piccolo" data-az="elimina">Elimina</button>' : ''}
        ${suo ? '<button class="btn btn--testo btn--piccolo" data-az="modifica">Modifica</button>' : ''}
        <span class="spinta"></span>
        ${puoRisolvere(c) ? `<button class="btn btn--piccolo" data-az="risolvi">${c.risolto ? 'Riapri' : 'Segna come risolto'}</button>` : ''}
        <button class="btn btn--teal btn--piccolo" data-az="rispondi">Rispondi</button></div>`;
  }
  fumetto.hidden = false;
  posizionaFumetto();

  const campo = (k) => $(`[data-campo="${k}"]`, fumetto);
  const conferma = () => {
    const testo = campo('testo').value.trim();
    const n = campo('nome')?.value.trim();
    if (campo('nome') && !n) { campo('nome').focus(); avviso('Scrivi il tuo nome, così sappiamo chi ha commentato'); return; }
    if (!testo) { campo('testo').focus(); return; }
    if (bozza) return salvaBozza(testo, n);
    if (n) { memoria.scrivi('nome', n); if (S.stanza) manda({ t: 'nome', nome: n }); }
    const r = { id: uid(), autore: n || nome, testo, data: new Date().toISOString(), aid: io.aid };
    c.risposte.push(r);
    if (S.stanza) manda({ t: 'rispondi', id: c.id, r });
    $('[data-campo="testo"]', fumetto).value = '';
    salva(); disegnaLista(); apriFumetto();
  };
  fumetto.onclick = (e) => {
    const az = e.target.closest('[data-az]')?.dataset.az; if (!az) return;
    if (az === 'annulla') { annullaBozza(); chiudiFumetto(); }
    if (az === 'chiudi') chiudiFumetto();
    if (az === 'salva' || az === 'rispondi') conferma();
    if (az === 'modifica') {
      const nuovo = prompt('Modifica il commento', c.testo);
      if (nuovo && nuovo.trim() && nuovo.trim() !== c.testo) {
        c.testo = nuovo.trim(); if (S.stanza) manda({ t: 'modifica', id: c.id, testo: c.testo });
        salva(); disegnaLista(); apriFumetto();
      }
    }
    if (az === 'risolvi') { c.risolto = !c.risolto; if (S.stanza) manda({ t: 'risolvi', id: c.id, risolto: c.risolto }); salva(); costruisciLivello(); disegnaLista(); apriFumetto(); }
    if (az === 'elimina' && confirm(`Elimino il commento ${c.n}?`)) {
      if (S.stanza) manda({ t: 'elimina', id: c.id });
      S.commenti = S.commenti.filter((x) => x.id !== c.id); selezionato = null;
      salva(); chiudiFumetto(); costruisciLivello(); disegnaLista(); aggiornaSelettorePagine();
    }
  };
  fumetto.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); conferma(); }
    if (e.key === 'Escape') { e.stopPropagation(); if (bozza) annullaBozza(); chiudiFumetto(); }
  };
  (campo('nome') && bozza ? campo('nome') : bozza ? campo('testo') : null)?.focus();
}

function posizionaFumetto() {
  if (fumetto.hidden || !ov) return;
  const id = bozza ? '__bozza' : selezionato;
  const voce = ov.gruppi.get(id);
  if (!voce) return;
  const fr = frame.getBoundingClientRect();
  const pr = voce.pin.getBoundingClientRect();
  const fw = fumetto.offsetWidth, fh = fumetto.offsetHeight;
  let x = fr.left + pr.right + 12;
  if (x + fw > fr.right - 8) x = fr.left + pr.left - fw - 12;
  x = Math.max(fr.left + 8, x);
  let y = fr.top + pr.top - 8;
  y = Math.min(Math.max(fr.top + 8, y), window.innerHeight - fh - 12);
  fumetto.style.left = x + 'px';
  fumetto.style.top = y + 'px';
  // se il pallino esce dalla vista, il fumetto si attenua
  const fuori = pr.bottom < 0 || pr.top > fr.height;
  fumetto.style.opacity = fuori ? '.35' : '1';
}

function chiudiFumetto() {
  fumetto.hidden = true;
  if (selezionato) { selezionato = null; costruisciLivello(); disegnaLista(); }
}

/* ------------------------------------------------------------ PANNELLO */
function disegnaLista() {
  const qui = chiavePagina(pagina || S.url);
  const fp = $('#filtro-pagina').value, fs = $('#filtro-stato').value;
  const voci = S.commenti
    .filter((c) => fp === 'tutte' || c.pagina === qui)
    .filter((c) => fs === 'tutti' || (fs === 'risolti' ? c.risolto : !c.risolto))
    .sort((a, b) => a.n - b.n);
  $('#conteggio').textContent = S.commenti.length;
  const lista = $('#lista');
  if (!voci.length) {
    lista.innerHTML = `<li class="lista__vuota"><strong>${S.commenti.length ? 'Nessun commento con questi filtri' : 'Ancora nessun commento'}</strong>
      ${S.commenti.length ? 'Cambia i filtri qui sopra per vedere gli altri.' : 'Scegli uno strumento in alto (Nota, Testo, Area o Elemento) e clicca sul sito per commentare.'}</li>`;
    return;
  }
  lista.innerHTML = voci.map((c) => `
    <li class="scheda${c.id === selezionato ? ' selezionata' : ''}${c.risolto ? ' risolta' : ''}" data-id="${c.id}" tabindex="0">
      <span class="scheda__num">${c.n}</span>
      <div class="scheda__meta"><strong>${esc(c.autore)}</strong><span>${dataBreve(c.data)}</span></div>
      ${fp === 'tutte' ? `<span class="scheda__dove">${esc(etichettaPagina(c.pagina))}</span>` : ''}
      ${c.ancora.tipo === 'testo' ? `<div class="scheda__citazione">«${esc(c.ancora.citazione.slice(0, 90))}${c.ancora.citazione.length > 90 ? '…' : ''}»</div>` : `<span class="scheda__dove">${esc(TIPI[c.ancora.tipo])} · ${esc(c.ancora.descr || '')}</span>`}
      <div class="scheda__corpo">${esc(c.testo)}</div>
      ${c.risposte.length || c.risolto ? `<div class="scheda__piede">${c.risposte.length ? `<span>${c.risposte.length} ${c.risposte.length === 1 ? 'risposta' : 'risposte'}</span>` : ''}${c.risolto ? '<span class="stato-risolto">Risolto</span>' : ''}</div>` : ''}
    </li>`).join('');
  $$('.scheda', lista).forEach((li) => {
    li.onclick = () => seleziona(li.dataset.id);
    li.onkeydown = (e) => e.key === 'Enter' && seleziona(li.dataset.id);
  });
}

function aggiornaSelettorePagine() {
  const sel = $('#sel-pagina');
  const qui = chiavePagina(pagina);
  const pagine = new Map();
  pagine.set(chiavePagina(S.url), 0);
  for (const c of S.commenti) pagine.set(c.pagina, (pagine.get(c.pagina) || 0) + 1);
  if (!pagine.has(qui)) pagine.set(qui, 0);
  sel.innerHTML = [...pagine].map(([k, n]) => `<option value="${esc(assoluto(k))}"${k === qui ? ' selected' : ''}>${esc(etichettaPagina(k))}${n ? ` (${n})` : ''}</option>`).join('');
}

/* --------------------------------------------------------------- FINESTRE */
function mostraAiuto() {
  finestra.innerHTML = `<form method="dialog" class="finestra__corpo">
    <span class="occhiello">${esc(S.progetto || 'Revisione del prototipo')}</span>
    <h2>Come lasciare i commenti</h2>
    <ol class="passi">
      <li><span>Scegli uno strumento nella barra in alto: <strong>Nota</strong> per un punto, <strong>Testo</strong> per evidenziare una frase, <strong>Area</strong> per un riquadro, <strong>Elemento</strong> per un blocco intero.</span></li>
      <li><span>Clicca sul sito e scrivi il commento. Con <strong>Naviga</strong> puoi passare alle altre pagine e continuare.</span></li>
      <li><span>${S.stanza ? 'È una <strong>revisione condivisa</strong>: vedi in diretta i commenti degli altri e puoi rispondere. Puoi modificare, eliminare e risolvere solo i tuoi.' : 'I commenti restano salvati in questo browser: puoi chiudere e riprendere più tardi.'}</span></li>
      <li><span>Quando hai finito, premi <strong>Invia i commenti</strong> in alto a destra: i commenti arrivano subito a chi ti ha mandato il prototipo.</span></li>
    </ol>
    <div class="azioni"><button class="btn btn--teal" value="ok">Inizia</button></div>
  </form>`;
  finestra.showModal();
  finestra.onclose = () => memoria.scrivi('visto-aiuto', true);
}

/* ----------------------------------------------------------- GUIDA
   Al primo accesso: pochi passi, ognuno illumina una parte dell'interfaccia.
   Si salta in qualsiasi momento («Salta la guida» o Esc); si riapre da «Come funziona». */
function passiGuida() {
  const p = [
    { titolo: S.progetto ? `Benvenuto nella revisione di «${S.progetto}»` : 'Benvenuto nella revisione',
      testo: 'Qui puoi lasciare commenti direttamente sul sito, come su un PDF. Ti mostro le parti dello strumento in pochi passi.' },
    { el: '#strumenti', titolo: 'Gli strumenti',
      testo: '<strong>Naviga</strong> per usare il sito come sempre. Per commentare scegli <strong>Nota</strong> (un punto), <strong>Testo</strong> (una frase), <strong>Area</strong> (un riquadro) o <strong>Elemento</strong> (un blocco intero).' },
    { el: '#palco', titolo: 'Clicca sul sito e scrivi',
      testo: 'Con uno strumento scelto, clicca sulla pagina: si apre un riquadro dove scrivere il commento. Resta segnato con un numero nel punto giusto.' },
    { el: '#sel-pagina', titolo: 'Le pagine',
      testo: 'Il sito ha più pagine: passa da una all\'altra con <strong>Naviga</strong> o da questo menu, che mostra anche quanti commenti ha ogni pagina.' },
    { el: '.pannello', titolo: 'L\'elenco dei commenti',
      testo: S.stanza ? 'Qui trovi tutti i commenti, anche quelli degli altri, in diretta. Clicca una scheda per tornare al punto e rispondere.' : 'Qui trovi tutti i commenti. Clicca una scheda per tornare al punto; i filtri mostrano una pagina o tutte.' },
    { el: '.barra__dx .gruppo--icone', titolo: 'Desktop, tablet e mobile',
      testo: 'Guarda il sito com\'è su tablet e telefono e commenta anche lì. L\'occhio accanto nasconde i commenti per vedere la pagina pulita.' },
  ];
  if (S.stanza) p.push({ el: '#presenti', titolo: 'Chi c\'è', testo: 'È una revisione condivisa: qui vedi quante persone stanno commentando adesso. Puoi modificare, eliminare e segnare come risolti solo i tuoi commenti.' });
  p.push({ el: '#btn-invia', titolo: 'Quando hai finito',
    testo: S.ritorno ? 'Da qui condividi o scarichi i commenti.' : 'Premi <strong>Invia i commenti</strong>: arrivano subito, non serve scrivere nessuna email. Intanto restano salvati: puoi chiudere e riprendere.' });
  return p;
}

function guida(da = 0) {
  chiudiFumetto();
  if (finestra.open) finestra.close();
  document.querySelector('.guida')?.remove();
  const passi = passiGuida();
  const g = document.createElement('div');
  g.className = 'guida';
  g.innerHTML = `<div class="guida__luce" hidden></div>
    <div class="guida__scheda" role="dialog" aria-modal="true" aria-labelledby="guida-titolo">
      <div class="guida__testa"><span class="guida__passo"></span><button type="button" class="guida__salta" data-az="salta">Salta la guida</button></div>
      <h2 id="guida-titolo"></h2><p class="guida__testo"></p>
      <div class="guida__azioni"><span class="guida__punti"></span>
        <button type="button" class="btn btn--testo btn--piccolo" data-az="indietro">Indietro</button>
        <button type="button" class="btn btn--teal btn--piccolo" data-az="avanti">Avanti</button></div>
    </div>`;
  document.body.appendChild(g);
  const luce = $('.guida__luce', g), scheda = $('.guida__scheda', g);
  let i = da;

  const chiudi = () => {
    memoria.scrivi('visto-guida', true);
    g.remove();
    document.removeEventListener('keydown', tasti, true);
    window.removeEventListener('resize', mostra);
  };
  function mostra() {
    const p = passi[i];
    const el = p.el && $(p.el);
    const r = el && !el.hidden && el.offsetParent !== null ? el.getBoundingClientRect() : null;
    $('.guida__passo', g).textContent = `${i + 1} di ${passi.length}`;
    $('#guida-titolo', g).textContent = p.titolo;
    $('.guida__testo', g).innerHTML = p.testo;
    $('.guida__punti', g).innerHTML = passi.map((_, k) => `<i${k === i ? ' class="attivo"' : ''}></i>`).join('');
    $('[data-az="indietro"]', g).hidden = i === 0;
    $('[data-az="avanti"]', g).textContent = i === 0 ? 'Iniziamo' : i === passi.length - 1 ? 'Ho capito' : 'Avanti';
    g.classList.toggle('guida--centro', !r);
    luce.hidden = !r;
    scheda.style.left = scheda.style.top = '';
    if (!r) return;
    const m = 6;
    Object.assign(luce.style, { left: r.left - m + 'px', top: r.top - m + 'px', width: r.width + m * 2 + 'px', height: r.height + m * 2 + 'px' });
    // la scheda va sotto, sopra o accanto all'elemento, dove c'è spazio
    const sw = scheda.offsetWidth, sh = scheda.offsetHeight, W = innerWidth, H = innerHeight, gap = 14;
    let x, y;
    if (r.bottom + gap + sh < H) { y = r.bottom + gap; x = r.left + r.width / 2 - sw / 2; }
    else if (r.top - gap - sh > 0) { y = r.top - gap - sh; x = r.left + r.width / 2 - sw / 2; }
    else if (r.left - gap - sw > 0) { x = r.left - gap - sw; y = r.top + 24; }
    else { x = r.left + 24; y = r.top + 24; }
    scheda.style.left = Math.min(Math.max(12, x), W - sw - 12) + 'px';
    scheda.style.top = Math.min(Math.max(12, y), H - sh - 12) + 'px';
  }
  const vai = (d) => { const n = i + d; if (n < 0) return; if (n >= passi.length) return chiudi(); i = n; mostra(); };
  function tasti(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); chiudi(); }
    if (e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); vai(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); vai(-1); }
  }
  g.onclick = (e) => {
    const az = e.target.closest('[data-az]')?.dataset.az;
    if (az === 'salta') chiudi();
    if (az === 'avanti') vai(1);
    if (az === 'indietro') vai(-1);
  };
  document.addEventListener('keydown', tasti, true);
  window.addEventListener('resize', mostra);
  mostra();
  $('[data-az="avanti"]', g).focus();
}

async function pacchetto(extra = {}) {
  return { v: 1, url: S.url, progetto: S.progetto, email: S.email, inviato: new Date().toISOString(), da: nomeUtente(), commenti: S.commenti, ...extra };
}

async function apriInvio() {
  chiudiFumetto();
  const tot = S.commenti.length;
  const aperti = S.commenti.filter((c) => !c.risolto).length;
  const pagine = new Set(S.commenti.map((c) => c.pagina)).size;
  const dest = S.email ? `<strong>${esc(S.email)}</strong>` : 'chi ti ha mandato il prototipo';
  finestra.innerHTML = `<form method="dialog" class="finestra__corpo" id="form-invio">
    <span class="occhiello">${esc(S.progetto || 'Revisione del prototipo')}</span>
    <h2>${S.ritorno ? 'Condividi i commenti' : 'Invia i commenti'}</h2>
    <div class="riepilogo"><div><b>${tot}</b><span>${tot === 1 ? 'commento' : 'commenti'}</span></div><div><b>${aperti}</b><span>da fare</span></div><div><b>${pagine}</b><span>${pagine === 1 ? 'pagina' : 'pagine'}</span></div></div>
    ${tot ? '' : '<p class="esito">Non hai ancora scritto commenti.</p>'}
    <label class="campo"><span>Il tuo nome</span><input type="text" name="nome" value="${esc(nomeUtente())}" required></label>
    <label class="campo"><span>Messaggio (facoltativo)</span><textarea name="messaggio" rows="2" placeholder="Due righe per accompagnare i commenti"></textarea></label>
    ${S.ritorno ? `<ol class="passi">
      <li><span>Premi <strong>Copia il link</strong>: dentro ci sono tutti i commenti.</span></li>
      <li><span>Scrivi un'email a chi vuoi, incolla il link e invia.</span></li>
    </ol>` : S.stanza ? `<p class="nota-tenue" id="invio-spiega">Premi <strong>Invia i commenti</strong>: chi ti ha mandato il prototipo riceve tutti i commenti della revisione, anche quelli degli altri. Puoi inviare più volte: ogni volta arriva l'elenco aggiornato.</p>`
      : `<p class="nota-tenue" id="invio-spiega">Premi <strong>Invia i commenti</strong>: arrivano subito a chi ti ha mandato il prototipo, non serve scrivere nessuna email.</p>`}
    <div class="link-pronto" id="invio-link" hidden>
      <span class="etichetta" id="invio-esito">Link copiato</span>
      <input type="text" readonly id="invio-campo" aria-label="Link con i commenti">
    </div>
    <div class="azioni">
      <button class="btn btn--testo" value="annulla" formnovalidate>Chiudi</button>
      <button class="btn" type="button" data-az="scarica" ${tot ? '' : 'disabled'}>Scarica il report</button>
      ${S.ritorno
        ? `<button class="btn btn--arancio" type="button" data-az="copia" ${tot ? '' : 'disabled'}>Copia il link</button>`
        : `<button class="btn btn--arancio" type="button" data-az="invia" ${tot ? '' : 'disabled'}>Invia i commenti</button>
      <button class="btn btn--arancio" type="button" data-az="copia" hidden>Copia il link</button>`}
    </div>
    <p class="nota-tenue" id="invio-nota">${S.ritorno ? "Il report è un file con l'elenco dei commenti: allegalo all'email se preferisci." : 'Il report è un file con l\'elenco dei commenti, da tenere per te.'}</p>
  </form>`;
  finestra.showModal();
  const f = $('#form-invio');

  const prepara = async () => {
    const nome = f.nome.value.trim();
    if (!nome) { f.nome.focus(); avviso('Scrivi il tuo nome'); return null; }
    memoria.scrivi('nome', nome);
    const dati = await pacchetto({ da: nome, messaggio: f.messaggio.value.trim() });
    const link = S.stanza ? linkStanza(S.stanza) : await linkRitorno(dati);
    return { dati, link };
  };

  const mostraLink = (link, ok) => {
    $('#invio-link').hidden = false;
    $('#invio-esito').textContent = ok ? `Link copiato. Ora incollalo in un'email${S.email ? ' a ' + S.email : ''} e invia.` : 'Seleziona il link qui sotto e copialo (⌘ + C).';
    const c = $('#invio-campo'); c.value = link;
    if (!ok) { c.focus(); c.select(); }
  };

  const inviaOra = async (bottone) => {
    const nome = f.nome.value.trim();
    if (!nome) { f.nome.focus(); avviso('Scrivi il tuo nome'); return; }
    memoria.scrivi('nome', nome);
    const dati = await pacchetto({ da: nome, messaggio: f.messaggio.value.trim() });
    bottone.disabled = true; bottone.textContent = 'Invio in corso…';
    try {
      if (S.stanza) {
        const risp = await fetch(ARCHIVIO + '/stanza/' + S.stanza + '/invia', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ da: nome, messaggio: dati.messaggio, segreto }), signal: AbortSignal.timeout(15000),
        });
        const esito = await risp.json().catch(() => ({}));
        if (!risp.ok || !esito.mail) throw new Error('mail');
        bottone.disabled = false; bottone.textContent = 'Invia di nuovo';
        $('#invio-spiega').innerHTML = '<strong>Fatto, i commenti sono stati inviati.</strong> Grazie! Se aggiungi altri commenti puoi inviare di nuovo.';
        return;
      }
      const esito = await inviaCommenti(dati, { progetto: S.progetto, da: nome, messaggio: dati.messaggio, totale: tot, aperti, pagine });
      if (!esito.mail) throw new Error('mail');
      S.inviato = dati.inviato; salva();
      bottone.textContent = 'Commenti inviati';
      $('#invio-spiega').innerHTML = '<strong>Fatto, i commenti sono stati inviati.</strong> Grazie! Puoi chiudere questa finestra.';
    } catch {
      bottone.hidden = true;
      f.querySelector('[data-az="copia"]').hidden = false;
      $('#invio-spiega').innerHTML = `Non sono riuscito a inviarli in automatico. Premi <strong>Copia il link</strong> e mandalo con un'email a ${dest}.`;
    }
  };

  f.onclick = async (e) => {
    const az = e.target.closest('[data-az]')?.dataset.az; if (!az) return;
    if (az === 'invia') { await inviaOra(e.target.closest('[data-az]')); return; }
    const p = await prepara(); if (!p) return;
    if (az === 'copia') {
      let ok = true;
      try { await navigator.clipboard.writeText(p.link); } catch { ok = false; }
      mostraLink(p.link, ok);
    }
    if (az === 'scarica') scarica(reportHTML(p.dati, p.link), nomeFile(p.dati));
  };
}

function nomeFile(d) {
  const base = (d.progetto || 'prototipo').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `commenti-${base}-${d.inviato.slice(0, 10)}.html`;
}

function scarica(html, nome) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function apriElenco() {
  const dati = await pacchetto();
  const link = urlTool() + '#r=' + (await comprimi(dati));
  const w = window.open(URL.createObjectURL(new Blob([reportHTML(dati, link, true)], { type: 'text/html' })), '_blank');
  if (!w) avviso('Il browser ha bloccato la finestra: consenti i popup');
}

/* ----------------------------------------------------- REPORT AUTONOMO */
let logoSVG = '';
fetch('assets/monogramma-rust.svg').then((r) => r.text()).then((t) => (logoSVG = t.replace(/<\?xml[^>]*>/, ''))).catch(() => {});

function reportHTML(d, link, stampa = false) {
  const radice = chiavePagina(d.url);
  const perPagina = new Map();
  for (const c of [...d.commenti].sort((a, b) => a.n - b.n)) {
    if (!perPagina.has(c.pagina)) perPagina.set(c.pagina, []);
    perPagina.get(c.pagina).push(c);
  }
  const titoloP = (k, lista) => lista.find((c) => c.titoloPagina)?.titoloPagina || (k === radice ? 'Pagina iniziale' : k);
  const aperti = d.commenti.filter((c) => !c.risolto).length;
  const sezioni = [...perPagina].map(([k, lista]) => `
    <section class="pag">
      <h2>${esc(titoloP(k, lista))}</h2>
      <p class="perc">${esc(new URL(d.url).origin + k)}</p>
      ${lista.map((c) => `
        <article class="c${c.risolto ? ' ris' : ''}">
          <div class="n">${c.n}</div>
          <div>
            <p class="meta"><b>${esc(c.autore)}</b> · ${dataLunga(c.data)} · ${esc(TIPI[c.ancora.tipo])}${c.ancora.larghezza && c.ancora.larghezza !== 'desktop' ? ` · vista ${c.ancora.larghezza}px` : ''}${c.risolto ? ' · <span class="ok">Risolto</span>' : ''}</p>
            ${c.ancora.tipo === 'testo' ? `<blockquote>«${esc(c.ancora.citazione)}»</blockquote>` : `<p class="dove">${esc(c.ancora.descr || '')}</p>`}
            <p class="t">${esc(c.testo)}</p>
            ${c.risposte.map((r) => `<div class="r"><p class="meta"><b>${esc(r.autore)}</b> · ${dataLunga(r.data)}</p><p class="t">${esc(r.testo)}</p></div>`).join('')}
          </div>
        </article>`).join('')}
    </section>`).join('');

  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Commenti · ${esc(d.progetto || 'Prototipo')}</title>
<style>
@font-face{font-family:Augustina;src:url('${urlTool().replace(/[^/]*$/, '')}assets/DTAugustinaSlab-3Light.woff2') format('woff2');font-weight:300}
@font-face{font-family:Augustina;src:url('${urlTool().replace(/[^/]*$/, '')}assets/DTAugustinaSlab-3Regular.woff2') format('woff2');font-weight:400}
@font-face{font-family:Augustina;src:url('${urlTool().replace(/[^/]*$/, '')}assets/DTAugustinaSlab-3Medium.woff2') format('woff2');font-weight:500}
*{box-sizing:border-box}body{margin:0;font:400 17px/1.55 Augustina,Georgia,serif;color:#344238;background:#F0EFEE}
.pagina{max-width:880px;margin:0 auto;padding:56px 32px 96px}
.logo{display:flex;align-items:center;gap:14px;margin-bottom:72px;color:#1A2B1E;font-weight:500;font-size:18px}
.logo svg{width:46px;height:auto;display:block}
.occ{font-size:12px;font-weight:500;letter-spacing:.15em;text-transform:uppercase;color:#B8381F;margin:0}
h1{font-size:56px;line-height:1;font-weight:300;color:#1A2B1E;margin:14px 0 20px;letter-spacing:-.035em}
h2{font-size:28px;font-weight:300;color:#1A2B1E;margin:0;letter-spacing:-.02em}
.intro{display:flex;flex-wrap:wrap;gap:8px 28px;font-size:15px;color:#5D6A60;margin:0 0 28px}
.intro b{color:#1A2B1E;font-weight:500}
.msg{background:#DFDAD5;padding:18px 22px;margin:0 0 28px;white-space:pre-wrap}
.cta,.sec{display:inline-flex;align-items:center;min-height:46px;padding:0 24px;font:500 13px Augustina,Georgia,serif;letter-spacing:.09em;text-transform:uppercase;text-decoration:none;margin-right:8px;cursor:pointer}
.cta{background:#D14124;color:#fff;border:1px solid #D14124}
.sec{border:1px solid #1A2B1E;color:#1A2B1E;background:transparent}
.pag{margin-top:64px;padding-top:28px;border-top:1px solid #C8C6C2}
.perc{font-size:13px;color:#5D6A60;margin:6px 0 20px;word-break:break-all}
.c{display:grid;grid-template-columns:30px 1fr;gap:16px;padding:20px 0;border-bottom:1px solid #C8C6C2;break-inside:avoid}
.n{width:28px;height:28px;background:#D14124;color:#fff;font-size:13px;font-weight:500;display:grid;place-items:center}
.ris .n{background:#8FAF90;color:#1A2B1E}.ris .t{color:#5D6A60}
.meta{font-size:13px;color:#5D6A60;margin:0 0 6px}.meta b{color:#1A2B1E;font-weight:500}
.ok{color:#5D6A60;font-weight:500}
.dove{font-size:14px;color:#5D6A60;margin:0 0 6px}
blockquote{margin:0 0 8px;padding-left:12px;border-left:2px solid #D14124;color:#5D6A60;font-style:italic;font-size:15px}
.t{margin:0;white-space:pre-wrap;color:#1A2B1E}
.r{margin-top:12px;padding:12px 16px;background:#DFDAD5}
@media print{body{background:#fff}.pagina{padding:0}.nostampa{display:none}a{color:inherit}}
</style></head><body><div class="pagina">
<div class="logo">${logoSVG}<span>alessio granella</span></div>
<p class="occ">Commenti al prototipo</p>
<h1>${esc(d.progetto || new URL(d.url).host)}</h1>
<p class="intro"><span>Da <b>${esc(d.da || '—')}</b></span><span>${dataLunga(d.inviato)}</span><span><b>${d.commenti.length}</b> ${d.commenti.length === 1 ? 'commento' : 'commenti'} · <b>${aperti}</b> da fare</span></p>
${d.messaggio ? `<div class="msg">${esc(d.messaggio)}</div>` : ''}
<p class="nostampa"><a class="cta" href="${esc(link)}">Apri i commenti sul sito</a>${stampa ? '<button class="sec" onclick="print()">Stampa o salva PDF</button>' : ''}</p>
${sezioni || '<p>Nessun commento.</p>'}
</div></body></html>`;
}

// Un link con un altro #… nella stessa scheda (stanza, commenti) fa ripartire il tool.
window.addEventListener('hashchange', () => location.reload());
init();
