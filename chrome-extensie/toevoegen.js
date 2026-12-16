// Pagina van de extensie: ontbrekende codes (uit het fragment van de URL) aan de catalogus toevoegen.
import { normalize } from './engine.js';

const lijst = document.getElementById('lijst');
const knop = document.getElementById('voegtoe');

/** Codes uit de link zijn onbetrouwbare invoer: beperkt in aantal/lengte/tekens, en enkel als tekst getoond. */
function parseHash() {
  const m = location.hash.match(/^#toevoegen=(.*)$/);
  if (!m) return [];
  const out = [];
  for (const part of m[1].split(';').slice(0, 20)) {
    let decoded;
    try { decoded = decodeURIComponent(part); } catch { continue; }
    const [rawCode, ...rest] = decoded.split('~');
    const code = (rawCode || '').trim().toUpperCase().slice(0, 40);
    if (!/^[A-Z0-9][A-Z0-9/._-]*$/.test(code) || out.some((o) => o.code === code)) continue;
    out.push({ code, name: rest.join('~').trim().slice(0, 120) });
  }
  return out;
}

function guessGroup(code, products) {
  const norm = normalize(code);
  let best = null;
  for (const p of products) {
    const g = normalize(p.groupCode || '');
    if (g && norm.startsWith(g) && (!best || g.length > normalize(best.groupCode).length)) best = p;
  }
  return best
    ? { group: best.group || '', groupCode: best.groupCode, category: best.category || 'Overig' }
    : { group: '', groupCode: code.slice(0, 5), category: 'Overig' };
}

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

async function start() {
  const items = parseHash();
  if (!items.length) {
    lijst.textContent = 'Geen codes om toe te voegen. Open deze pagina via de melding "Niet in de catalogus" in het paneel op de offerte.';
    return;
  }
  const data = await new Promise((resolve) => chrome.runtime.sendMessage({ type: 'getData', force: true }, resolve));
  if (!data || data.error || data.source !== 'firebase') {
    lijst.textContent = `Geen verbinding met de gedeelde catalogus${data?.error ? ` (${data.error})` : ''}. Probeer het later opnieuw.`;
    return;
  }
  const known = new Set(data.products.map((p) => p.code));
  lijst.textContent = '';
  const rows = [];

  for (const it of items) {
    const row = el('div', { className: 'row' });
    if (known.has(it.code)) {
      row.append(el('strong', {}, it.code), el('div', { className: 'status' }, 'Staat al in de catalogus.'));
      lijst.append(row);
      continue;
    }
    const g = guessGroup(it.code, data.products);
    const codeIn = el('input', { type: 'text', value: it.code });
    const nameIn = el('input', { type: 'text', value: it.name, placeholder: 'Naam van het product' });
    const status = el('div', { className: 'status' });
    row.append(
      el('label', {}, 'Alfacode'), codeIn,
      el('label', {}, 'Naam van het product'), nameIn,
      el('div', { className: 'groep' }, `Groep: ${g.group ? `${g.group} (${g.groupCode})` : `${g.groupCode} (nieuwe groep)`} · categorie: ${g.category} (automatisch bepaald)`),
      status
    );
    lijst.append(row);
    rows.push({ row, codeIn, nameIn, status, g, done: false });
  }
  if (!rows.length) return;
  knop.hidden = false;

  knop.addEventListener('click', async () => {
    knop.disabled = true;
    for (const r of rows) {
      const name = r.nameIn.value.trim();
      const code = r.codeIn.value.trim().toUpperCase();
      if (r.done || !name) continue;
      if (!/^[A-Z0-9][A-Z0-9/._-]*$/.test(code) || code.length > 40) {
        r.row.className = 'row fout'; r.status.textContent = 'Ongeldige code.'; continue;
      }
      const g = code === r.codeIn.defaultValue.toUpperCase() ? r.g : guessGroup(code, data.products);
      const resp = await new Promise((resolve) => chrome.runtime.sendMessage(
        { type: 'addProduct', product: { code, name, group: g.group, groupCode: g.groupCode, category: g.category } }, resolve));
      if (resp?.ok) {
        r.done = true; r.row.className = 'row done'; r.status.textContent = 'Toegevoegd ✓';
        r.codeIn.disabled = true; r.nameIn.disabled = true;
      } else {
        r.row.className = 'row fout'; r.status.textContent = `Mislukt: ${resp?.error || 'geen antwoord'}`;
      }
    }
    knop.disabled = false;
    if (rows.every((r) => r.done)) {
      knop.hidden = true;
      lijst.prepend(el('div', { className: 'status' }, 'Klaar. Herlaad de offerte of klik "Regels vernieuwen" in het paneel om de controle opnieuw te doen.'));
    }
  });
}

start();
