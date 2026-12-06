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
5. **Zone**: schiarisce o scurisce solo una parte della foto, con passaggio graduale.
   *+ Sfumatura*: l'effetto è pieno dal punto pieno e svanisce fino al punto vuoto (come un filtro digradante).
   *+ Zona circolare*: un'ellisse con bordo morbido, che si sposta e si allarga trascinando i punti;
   *"Agisci fuori dal cerchio"* la inverte (vignettatura). *"Mostra la zona in rosso"* evidenzia dove agisce.
6. **Ritaglio e prospettiva**: *Correggi prospettiva* → si trascinano i 4 punti sugli angoli dell'opera
   (con lente d'ingrandimento) e l'opera torna rettangolare. Se si indicano le misure reali (es. 21 × 35,
   lette in automatico dal nome del file se presenti) le proporzioni sono esatte.
   Poi proporzioni fisse o libere, angolo, rotazione di 90°, rifletti.
7. **Salva JPEG**: crea un nuovo file nella cartella Download (l'originale non viene toccato).
   Il file viene calcolato direttamente dal RAW a piena risoluzione; se il browser non riesce a creare
   il JPEG (succede con foto molto grandi su Safari/iPad) entra in gioco un codificatore interno.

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
- Codificatore JPEG di riserva: [jpeg-js](https://github.com/jpeg-js/jpeg-js) (BSD-3, `vendor/jpeg-encoder.js`).
- Nessuna dipendenza da installare, nessun passaggio di build: sono file statici.

## Provarla in locale

Serve un piccolo server (non funziona aprendo `index.html` con doppio clic):

```bash
python3 -m http.server 8000
```

poi aprire <http://localhost:8000>.
