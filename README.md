# Camera Oscura

Piccola web app per sviluppare foto **RAW** (e JPEG) direttamente nel browser:
bilanciamento del bianco, luce, colore, ritaglio e raddrizzamento, salvataggio in JPEG.

Le foto non vengono mai caricate su internet: tutto avviene sul computer di chi la usa.

## Come si usa

1. **Apri foto** (o trascina il file nella finestra). Funziona con i RAW di quasi tutte le fotocamere
   (Canon CR2/CR3, Nikon NEF, Sony ARW, Fuji RAF, Olympus ORF, Panasonic RW2, Pentax PEF, DNG…) e con i JPEG.
2. **Profilo**: *Fotocamera* (predefinito) dà contrasto e colori simili al JPEG della fotocamera;
   *Neutro* mostra il RAW puro, piatto.
3. **Contagocce bianco**: clic su un punto che nella realtà è bianco o grigio neutro → i colori si correggono.
   Poi si rifinisce con *Temperatura* e *Tinta*.
   **Cartoncino grigio 18%**: se nello scatto c'è un cartoncino grigio, si trascina un riquadro sopra di esso.
   L'app lo rende neutro e regola l'esposizione perché valga 118/255 in sRGB (il valore del grigio medio al 18%).
   Per una serie di foto con la stessa luce: si calibra la foto con il cartoncino, poi sulle altre si usa
   *"Usa le regolazioni della foto precedente"*.
4. **Luce**: Esposizione, Contrasto, Alte luci, Ombre, Bianchi, Neri. I triangolini sull'istogramma
   si accendono quando ci sono ombre chiuse (blu) o luci bruciate (rosso).
5. **Ritaglia e raddrizza**: proporzioni fisse o libere, angolo, rotazione di 90°, rifletti.
6. **Salva JPEG**: crea un nuovo file nella cartella Download (l'originale non viene toccato).

**Zoom**: doppio clic sulla foto (o tasto `Z`) per vedere i dettagli al 100% dal file originale; si trascina per spostarsi.

Scorciatoie: `Ctrl/⌘+Z` annulla, `Ctrl/⌘+Maiusc+Z` ripeti, `\` confronta con l'originale, `Esc` esce dal contagocce/ritaglio.
Le modifiche di ogni foto vengono ricordate dal browser: riaprendo lo stesso file si riparte da dove si era rimasti.

## Dettagli tecnici

- Decodifica RAW: [LibRaw](https://www.libraw.org/) compilato in WebAssembly ([libraw-wasm](https://github.com/ybouane/LibRaw-Wasm) 1.6.0, in `vendor/libraw`).
- LibRaw usa i thread di WebAssembly, che richiedono una pagina "cross-origin isolated".
  GitHub Pages non permette di impostare gli header necessari, quindi `coi-serviceworker.js`
  ([coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), MIT) li aggiunge tramite un service worker:
  al primissimo avvio la pagina si ricarica da sola una volta.
- Il profilo *Fotocamera* è una curva tonale ricavata confrontando la decodifica RAW con i JPEG
  della Sony α7 II sugli stessi scatti (saturazione al 97% di quella della fotocamera, prima 63%).
- Elaborazione in RGB lineare a 16 bit; anteprima a 2048 px, salvataggio a piena risoluzione.
- Nessuna dipendenza da installare, nessun passaggio di build: sono file statici.

## Provarla in locale

Serve un piccolo server (non funziona aprendo `index.html` con doppio clic):

```bash
python3 -m http.server 8000
```

poi aprire <http://localhost:8000>.
