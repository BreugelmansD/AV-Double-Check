# AV Double Check – live meekijken (Chrome-extensie)

Een klein paneel rechtsonder op **appv5.bluemoon.be** dat meteen toont welk
materiaal volgens de AV Double Check-regels ontbreekt, terwijl je de offerte
invult. Zelfde regels, zelfde "altijd nodig"-lijst en zelfde controle als de
webapp: wat je in de app instelt, telt hier ook.

De extensie **leest enkel**: ze wijzigt niets aan de offerte.

## Installeren (eenmalig, ±2 minuten)

1. **Pak de zip uit naar een vaste map op je eigen computer**, bv. in
   *Documenten*. Niet in OneDrive laten staan: Chrome moet de bestanden altijd
   kunnen lezen, ook als OneDrive ze enkel online bewaart.
2. Open in Chrome `chrome://extensions`.
3. Zet rechtsboven **Ontwikkelaarsmodus** aan.
4. Klik **Uitgepakte extensie laden** en kies de uitgepakte map
   `chrome-extensie` (de map waar `manifest.json` in staat).
5. Klik op het puzzelstukje in de werkbalk en pin "AV Double Check" vast.
6. Klik op het icoon, vul je naam in zoals in de webapp (dan tellen ook je
   privé-regels mee) en klik **Bewaren**.
7. Herlaad een offerte in appv5.bluemoon.be.

> Lukt stap 3 of 4 niet, dan heeft IT extensies in Chrome afgeschermd. Vraag
> dan om deze extensie toe te laten.

## Wanneer verschijnt het paneel?

Enkel op twee tabs van een project:

| Tab | Wat er gecontroleerd wordt |
|---|---|
| **Quote** | enkel de regels |
| **Equipment** | de regels én het verplichte materiaal ("Altijd nodig") |

Op andere tabs (Margin, Planning, …) staat er geen paneel.

## Het paneel

- **Rood getal**: aantal ontbrekende items. **Groen ✓**: alles in orde.
- Per actieve regel: waarom (de triggers) en wat ontbreekt, ook bij een te klein
  aantal ("1 op bon, 4 nodig").
- **ok** = toch in orde voor deze offerte (per tab onthouden). "Herstel" zet dat terug.
- **Niet in de catalogus**: codes op de offerte die de app niet kent. Klik op
  "Toevoegen aan de catalogus": er opent een pagina van de extensie zelf met die
  codes en de benaming uit appv5 (de tooltip bij de code) al ingevuld. Vul de naam aan, klik
  Toevoegen, en het product staat voor iedereen in de gedeelde catalogus (geen
  website nodig).

## Het robotje

Links in de balk kijkt een klein robotje mee. Hij volgt je muis en knippert.
Hij kijkt **blij** als alles klopt, **schrikt** (grote ogen, rood knipperend
bolletje) als er iets ontbreekt, en is **slaperig** als er geen verbinding is
met de gedeelde regels. Klik op hem voor een trucje: knipogen, hupje, een
draai, knikken, nee schudden, dansen of hartjesogen (nooit twee keer hetzelfde;
vijf keer snel klikken maakt hem duizelig). Los van klikken doet hij zelf af en
toe iets kleins, danst hij een feestje als je het laatste ontbrekende item hebt
opgelost, schudt hij zijn hoofd als er iets bijkomt, en valt hij na een minuut
zonder muisbeweging in slaap (zzz) tot je de muis weer beweegt. Wil je hem niet: zet hem
uit bij de instellingen (tandwiel in de balk, "Robotje in de balk tonen").

## Hoe leest de extensie de offerte?

Ze zoekt op het scherm naar alfacodes in Blue Moon-formaat ("AUSUB LAKS21"),
neemt per regel het eerste getalveld als aantal (Qty) en controleert dat met
dezelfde logica als een magazijnbon. De kolom "×" (multiplier) telt niet mee.
Alle regels op de pagina tellen samen, over alle zalen en subprojecten heen.

## Bijwerken

Kom je een nieuwe versie van deze zip tegen: pak ze uit over de oude map, ga naar
`chrome://extensions` en klik het herlaadpijltje bij "AV Double Check".

## Bestanden

```
manifest.json      Extensie-instellingen (enkel actief op appv5.bluemoon.be)
content.js         Leest de offerte, voert de controle uit, tekent het paneel en het robotje
background.js      Haalt regels/catalogus op uit de gedeelde database
options.html/.js   Instellingen: je naam, "altijd nodig" aan/uit, robotje aan/uit
toevoegen.html/.js   Pagina om ontbrekende codes aan de catalogus toe te voegen
engine.js          De controlelogica (kopie uit de webapp)
firebaseConfig.js  Verbinding met de gedeelde database (kopie uit de webapp)
seedProducts.js    Reservecatalogus als de verbinding wegvalt
```
