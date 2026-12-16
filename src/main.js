import { isFirebaseConfigured, TEAM_PASSCODE } from './firebaseConfig.js';
import { ensureAnonymousAuth } from './auth.js';
import {
  fetchAllProducts,
  seedProductsIfEmpty,
  importProducts,
  addProduct,
  listenAlwaysRequired,
  addAlwaysRequired,
  updateAlwaysRequired,
  deleteAlwaysRequired,
  listenRules,
  addRule,
  updateRule,
  deleteRule,
  listenHistory,
  addHistoryEntry,
  deleteHistoryEntry,
} from './db.js';
import { runCheck, buildProductIndex, normalize } from './engine.js';
import { extractPdfText } from './pdfText.js';
import { readWorkbookFile, parseWorkbookToProducts } from './productImport.js';
import { seedProducts } from './seedProducts.js';

/* ---------------------------------------------------------------------- */
/* Helpers                                                                  */
/* ---------------------------------------------------------------------- */

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function initials(name) {
  return (name || '?').split(' ').filter(Boolean).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
}

function formatTimestamp(ts) {
  if (!ts) return 'zonet';
  const date = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts.seconds ? ts.seconds * 1000 : ts);
  return date.toLocaleString('nl-BE');
}

function withQty(itemRef) {
  const q = Number(itemRef.qty) || 1;
  if (itemRef.type === 'product' && itemRef.perTrigger) {
    return `${itemRef.label} (${q > 1 ? `${q}× ` : ''}evenveel als de trigger)`;
  }
  return itemRef.type === 'product' && q > 1 ? `${q}× ${itemRef.label}` : itemRef.label;
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Een "altijd nodig"-item is ofwel één los item (oud schema) ofwel een
 * OR-groep van alternatieven (`items: [...]`) — bv. "Schuko-adapter OF
 * krachtstroomkabel". Geeft altijd een array van {type,code?,label} terug.
 */
function alwaysItemGroup(item) {
  if (Array.isArray(item.items) && item.items.length > 0) return item.items;
  return [item.type === 'product' ? { type: 'product', code: item.code, label: item.label } : { type: 'custom', label: item.label }];
}

/* ---------------------------------------------------------------------- */
/* State                                                                    */
/* ---------------------------------------------------------------------- */

const NAME_KEY = 'avdc_display_name';
const UNLOCKED_KEY = 'avdc_unlocked';

const state = {
  screen: 'loading', // loading | setup | gate | app
  gateError: null,
  user: null,
  tab: 'controle',

  products: [],
  productIndex: [],
  alwaysRequired: [],
  rules: [],
  history: [],

  currentReport: null, // { fileName, bonText, report, timestamp, overrides: Set }
  pasteMode: false,
  dragOver: false,
  uploadError: null,
  toast: null,

  pendingNewProducts: [], // nog te tonen codes uit een link van de extensie: [{code, name}]
  newProduct: null, // {code, name, group, groupCode, category}: formulier "toevoegen aan catalogus"
  addingAlways: false,
  editingAlwaysId: null,
  addingRule: false,
  editingRuleId: null,

  productsTab: {
    category: 'all',
    importing: false,
    importPreview: null,
    importError: null,
  },
};

const app = document.getElementById('app');
const unsubscribers = [];
let appDataLoaded = false;

function formOpen() {
  return state.addingAlways || !!state.editingAlwaysId || state.addingRule || !!state.editingRuleId || state.productsTab.importing || !!state.newProduct;
}

function showToast(msg) {
  state.toast = msg;
  render();
  setTimeout(() => {
    state.toast = null;
    if (!formOpen()) render();
  }, 2600);
}

function myRules() {
  if (!state.user) return [];
  return state.rules.filter((r) => r.scope === 'shared' || r.ownerUid === state.user.uid);
}

/* ---------------------------------------------------------------------- */
/* Product picker (chips + zoek-dropdown), scoped DOM, geen volledige render */
/* ---------------------------------------------------------------------- */

const pickerInstances = new Map();

/**
 * Rij-gebaseerde picker: elk gekozen item krijgt een eigen regel. Onderaan
 * staat een "+"-knop; die opent één nieuwe zoekregel per klik (i.p.v. één
 * doorlopend zoekveld waar je blind opnieuw in moet typen). Start met een
 * open zoekregel zolang de lijst nog leeg is, zodat je meteen kan zoeken.
 */
function mountProductPicker(containerEl, initialItems, options = {}) {
  let items = initialItems.map((i) => ({ ...i }));
  let inputOpen = items.length === 0;
  const placeholder = containerEl.dataset.placeholder || 'Zoek een product of typ een los tekstitem...';

  const rowsEl = containerEl.querySelector('.picker-rows');
  const addBtn = containerEl.querySelector('.picker-add-btn');

  function itemKey(it) {
    return it.type === 'product' ? `product:${it.code}` : `custom:${it.label.toLowerCase()}`;
  }

  function addItem(itemRef) {
    if (!items.some((i) => itemKey(i) === itemKey(itemRef))) items.push(itemRef);
    inputOpen = false;
    renderRows();
  }

  function wireInputRow(rowEl) {
    const input = rowEl.querySelector('.picker-input');
    const resultsEl = rowEl.querySelector('.picker-results');

    input.addEventListener('input', () => {
      const q = normalize(input.value);
      if (!q) {
        resultsEl.innerHTML = '';
        resultsEl.classList.remove('open');
        return;
      }
      const matches = state.productIndex
        .filter((p) => p.normName.includes(q) || p.normCode.includes(q))
        .slice(0, 20);
      const customLabel = input.value.trim();
      resultsEl.innerHTML = `
        ${matches
          .map(
            (p) => `
          <div class="picker-result" data-code="${escapeHtml(p.code)}">
            <span class="picker-result-name">${escapeHtml(p.name)}</span>
            <span class="picker-result-code">${escapeHtml(p.code)} · ${escapeHtml(p.category)}</span>
          </div>`
          )
          .join('')}
        ${
          customLabel
            ? `<div class="picker-result picker-result-custom" data-custom="${escapeHtml(customLabel)}">+ Toevoegen als los tekstitem: "${escapeHtml(customLabel)}"</div>`
            : ''
        }
        ${matches.length === 0 && !customLabel ? '<div class="picker-result-empty">Geen resultaten</div>' : ''}
      `;
      resultsEl.classList.add('open');
    });

    input.addEventListener('focus', () => {
      if (input.value.trim()) resultsEl.classList.add('open');
    });

    resultsEl.addEventListener('mousedown', (e) => {
      // mousedown i.p.v. click zodat dit vóór de blur van het inputveld vuurt
      const row = e.target.closest('.picker-result');
      if (!row) return;
      e.preventDefault();
      if (row.dataset.code) {
        const p = state.products.find((x) => x.code === row.dataset.code);
        if (p) addItem({ type: 'product', code: p.code, label: p.name });
      } else if (row.dataset.custom) {
        addItem({ type: 'custom', label: row.dataset.custom });
      }
    });

    input.focus();
  }

  function renderRows() {
    const confirmedHtml = items
      .map(
        (it, idx) => `
      <div class="picker-row">
        ${it.type === 'product' ? `<input type="number" min="1" class="picker-qty" data-idx="${idx}" value="${Math.max(1, Number(it.qty) || 1)}" title="Minimum aantal dat op de bon moet staan" aria-label="Aantal" />` : ''}
        <span class="picker-row-label ${it.type === 'custom' ? 'picker-row-custom' : ''}">${escapeHtml(it.label)}</span>
        ${options.perTrigger && it.type === 'product' ? `<label class="picker-pertrigger" title="Aantal = dit getal × het aantal van de (eerste) trigger op de bon. Bv. 2× A10 WIDE op de bon geeft 2× dit item."><input type="checkbox" class="picker-pt" data-idx="${idx}" ${it.perTrigger ? 'checked' : ''} /> per trigger-stuk</label>` : ''}
        <button type="button" class="picker-row-remove" data-idx="${idx}" aria-label="Verwijderen">×</button>
      </div>`
      )
      .join('');

    const inputRowHtml = inputOpen
      ? `
      <div class="picker-row picker-row-input">
        <div class="picker-input-wrap">
          <input type="text" class="picker-input" placeholder="${escapeHtml(placeholder)}" autocomplete="off" />
          <div class="picker-results"></div>
        </div>
        ${items.length > 0 ? '<button type="button" class="picker-row-remove picker-cancel-input" aria-label="Annuleren">×</button>' : ''}
      </div>`
      : '';

    rowsEl.innerHTML = confirmedHtml + inputRowHtml || (inputOpen ? '' : '<span class="picker-empty-hint">Nog niets gekozen</span>');

    rowsEl.querySelectorAll('.picker-row-remove[data-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        items.splice(Number(btn.dataset.idx), 1);
        renderRows();
      });
    });
    rowsEl.querySelectorAll('.picker-qty').forEach((inp) => {
      inp.addEventListener('input', () => {
        items[Number(inp.dataset.idx)].qty = Math.max(1, Math.floor(Number(inp.value)) || 1);
      });
    });
    rowsEl.querySelectorAll('.picker-pt').forEach((box) => {
      box.addEventListener('change', () => {
        items[Number(box.dataset.idx)].perTrigger = box.checked;
        options.onChange?.(items);
      });
    });
    const cancelBtn = rowsEl.querySelector('.picker-cancel-input');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        inputOpen = false;
        renderRows();
      });
    }
    if (inputOpen) wireInputRow(rowsEl.querySelector('.picker-row-input'));

    addBtn.style.display = inputOpen ? 'none' : '';
    options.onChange?.(items);
  }

  addBtn.addEventListener('click', () => {
    inputOpen = true;
    renderRows();
  });

  renderRows();

  const apiObj = { getItems: () => items.slice() };
  pickerInstances.set(containerEl.dataset.pickerKey, apiObj);
  return apiObj;
}

function pickerMountHtml(key, placeholder) {
  return `
    <div class="product-picker" data-picker-key="${key}" data-placeholder="${escapeHtml(placeholder)}">
      <div class="picker-rows"></div>
      <button type="button" class="btn btn-sm picker-add-btn">+ Materiaal toevoegen</button>
    </div>
  `;
}

/* ---------------------------------------------------------------------- */
/* Header / shell                                                          */
/* ---------------------------------------------------------------------- */

const TABS = [
  { id: 'controle', label: 'Controle' },
  { id: 'checklist', label: 'Altijd nodig' },
  { id: 'regels', label: 'Regels' },
  { id: 'producten', label: 'Producten' },
  { id: 'geschiedenis', label: 'Geschiedenis' },
  { id: 'extensie', label: 'Extensie' },
];

function renderHeader() {
  const u = state.user;
  return `
    <header class="header">
      <div class="brand">
        <span class="brand-icon"><svg width="30" height="30" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#037c84"/><g transform="translate(4.8 10.3) scale(1.7)"><line x1="16" y1="6.4" x2="16" y2="3.2" stroke="#e9fdff" stroke-width="1.2" stroke-linecap="round"/><circle cx="16" cy="2.3" r="1.8" fill="#f5a524"/><circle cx="15.4" cy="1.7" r=".55" fill="#fff" opacity=".85"/><circle cx="3.1" cy="14.6" r="2.1" fill="#c9dde2" stroke="#01171c" stroke-width=".9"/><circle cx="28.9" cy="14.6" r="2.1" fill="#c9dde2" stroke="#01171c" stroke-width=".9"/><rect x="3.6" y="5.8" width="24.8" height="19" rx="9" fill="#e9fdff" stroke="#01171c" stroke-width="1.2"/><circle cx="11" cy="14" r="4.6" fill="#fff" stroke="#01171c" stroke-width=".9"/><circle cx="21" cy="14" r="4.6" fill="#fff" stroke="#01171c" stroke-width=".9"/><circle cx="11.8" cy="13.4" r="2.8" fill="#01171c"/><circle cx="21.8" cy="13.4" r="2.8" fill="#01171c"/><circle cx="10.7" cy="12.2" r=".95" fill="#fff"/><circle cx="12.9" cy="14.6" r=".45" fill="#fff" opacity=".8"/><circle cx="20.7" cy="12.2" r=".95" fill="#fff"/><circle cx="22.9" cy="14.6" r=".45" fill="#fff" opacity=".8"/><path d="M12.9 20.2 Q16 23.4 19.1 20.2" fill="none" stroke="#01171c" stroke-width="1.1" stroke-linecap="round"/></g></svg></span>
        AV Double Check
      </div>
      <nav class="tabs">
        ${TABS.map(
          (t) => `<button class="tab-btn ${state.tab === t.id ? 'active' : ''}" data-action="set-tab" data-tab="${t.id}">${t.label}</button>`
        ).join('')}
      </nav>
      <div class="user-chip">
        <span class="avatar">${initials(u?.displayName || '?')}</span>
        <span>${escapeHtml(u?.displayName || '')}</span>
        <button class="btn btn-sm" data-action="sign-out">Andere naam</button>
      </div>
    </header>
  `;
}

function completenessValue() {
  if (state.currentReport) return state.currentReport.report.stats.completeness;
  return null;
}

function renderSubheader() {
  const meta = {
    controle: { title: 'Bon controleren', sub: 'Upload een werkbon of magazijnbon (PDF) en check op vergeten materiaal.' },
    checklist: { title: 'Altijd nodig', sub: 'Materiaal dat bij élke job mee moet, los van wat er op de bon staat.' },
    regels: { title: 'Logische regels', sub: 'Als dit én dit op de bon staat, is dit waarschijnlijk ook nodig.' },
    extensie: { title: 'Chrome-extensie', sub: 'Laat AV Double Check live meekijken in appv5.bluemoon.be.' },
    producten: { title: 'Materiaalcatalogus', sub: 'De volledige Blue Moon materiaallijst waarop controles en regels gebaseerd zijn.' },
    geschiedenis: { title: 'Geschiedenis', sub: 'Eerder uitgevoerde controles door jou en je collega\'s.' },
  }[state.tab];

  const completeness = completenessValue();

  return `
    <div class="subheader">
      <div>
        <h1>${meta.title}</h1>
        <p>${meta.sub}</p>
      </div>
      ${
        state.tab === 'controle' && completeness !== null
          ? `<div class="completeness">
              <div class="completeness-label">${completeness}% compleet</div>
              <div class="progress-track"><div class="progress-fill" style="width:${completeness}%"></div></div>
            </div>`
          : ''
      }
    </div>
  `;
}

function renderSidebar() {
  const grouped = {};
  state.alwaysRequired.forEach((item) => {
    const cat = item.category || 'Algemeen';
    if (!grouped[cat]) grouped[cat] = [];
    let status = 'pending';
    if (state.currentReport) {
      const found = state.currentReport.report.always.find((m) => m.id === item.id);
      if (found) status = found.present ? 'ok' : 'missing';
    }
    const group = alwaysItemGroup(item);
    grouped[cat].push({
      label: group.length > 1 ? `${group[0].label} (+${group.length - 1} alternatief${group.length > 2 ? 'en' : ''})` : group[0].label,
      status,
    });
  });

  const statusLabel = { ok: 'OK', missing: 'MIST', pending: 'TBD' };

  return `
    <aside class="sidebar">
      <div class="sidebar-group">
        <h3>Altijd nodig</h3>
        ${Object.entries(grouped)
          .map(
            ([cat, items]) => `
            <div style="margin-bottom:14px;">
              <div style="font-size:11.5px;font-weight:700;color:var(--navy-soft);margin-bottom:4px;">${escapeHtml(cat)}</div>
              ${items
                .map(
                  (it) => `
                <div class="sidebar-row">
                  <span>${escapeHtml(it.label)}</span>
                  <span class="status-tag ${it.status}">${statusLabel[it.status]}</span>
                </div>`
                )
                .join('')}
            </div>`
          )
          .join('') || '<p class="empty-state">Nog geen items. Voeg ze toe via "Altijd nodig".</p>'}
      </div>
    </aside>
  `;
}

function renderSummaryPanel() {
  if (state.tab === 'controle') {
    const r = state.currentReport?.report;
    const missingList = r
      ? [
          ...r.always.filter((m) => !m.present).map((m) => m.label),
          ...r.rules.filter((x) => x.triggered).flatMap((x) => x.requires.filter((q) => !q.present).map((q) => q.label)),
        ]
      : [];
    return `
      <aside class="summary-panel">
        <h3>Samenvatting</h3>
        ${
          r
            ? `
          <div class="summary-block">
            <div class="summary-stat"><span>Gevonden op bon</span><strong>${r.stats.foundProductsCount}</strong></div>
            <div class="summary-stat"><span>Altijd nodig OK</span><strong>${r.stats.alwaysPresent}/${r.stats.alwaysTotal}</strong></div>
            <div class="summary-stat"><span>Regels getriggerd</span><strong>${r.stats.rulesTriggered}</strong></div>
            <div class="summary-stat"><span>Regels met gaten</span><strong>${r.stats.rulesWithGaps}</strong></div>
          </div>
          ${
            missingList.length
              ? `<div class="summary-block"><label>Ontbreekt (${missingList.length})</label>${missingList.map((m) => `<div class="missing-line">${escapeHtml(m)}</div>`).join('')}</div>`
              : '<div class="summary-block"><div class="ok-line">Niets ontbreekt</div></div>'
          }
          <div class="summary-block">
            <label>Bestand</label>
            <div style="font-size:13px;">${escapeHtml(state.currentReport.fileName)}</div>
          </div>
          <button class="btn" data-action="recheck" style="width:100%;margin-bottom:8px;">Opnieuw controleren</button>
          <button class="btn btn-primary" data-action="new-check" style="width:100%;">Nieuwe controle</button>
        `
            : '<p class="empty-state">Upload een bon om een samenvatting te zien.</p>'
        }
      </aside>
    `;
  }
  if (state.tab === 'checklist') {
    return `
      <aside class="summary-panel">
        <h3>Samenvatting</h3>
        <div class="summary-stat"><span>Aantal items</span><strong>${state.alwaysRequired.length}</strong></div>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:14px;">Deze items worden bij élke controle gevlagd als ze niet gevonden worden op de bon.</p>
      </aside>
    `;
  }
  if (state.tab === 'regels') {
    return `
      <aside class="summary-panel">
        <h3>Samenvatting</h3>
        <div class="summary-stat"><span>Gedeelde regels</span><strong>${state.rules.filter((r) => r.scope === 'shared').length}</strong></div>
        <div class="summary-stat"><span>Mijn privé-regels</span><strong>${state.rules.filter((r) => r.scope === 'private' && r.ownerUid === state.user?.uid).length}</strong></div>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:14px;">Voorbeeld: staan er <em>2 speakers</em> én een <em>mixer</em> op de bon, verwacht dan ook <em>speakerstatieven</em>.</p>
      </aside>
    `;
  }
  if (state.tab === 'extensie') {
    return `
      <aside class="summary-panel">
        <h3>Samenvatting</h3>
        <div class="summary-stat"><span>Werkt in</span><strong>Chrome</strong></div>
        <div class="summary-stat"><span>Op pagina</span><strong>appv5</strong></div>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:14px;">Op de tab <em>Quote</em> telt enkel de regels, op <em>Equipment</em> ook "Altijd nodig". De regels komen uit deze app, dus wat je hier instelt, telt daar mee.</p>
      </aside>
    `;
  }
  if (state.tab === 'producten') {
    return `
      <aside class="summary-panel">
        <h3>Samenvatting</h3>
        <div class="summary-stat"><span>Aantal producten</span><strong>${state.products.length}</strong></div>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:14px;">Deze lijst komt uit de Blue Moon materiaalexport en wordt gebruikt om bonnen automatisch te herkennen.</p>
      </aside>
    `;
  }
  return `
    <aside class="summary-panel">
      <h3>Samenvatting</h3>
      <div class="summary-stat"><span>Aantal controles</span><strong>${state.history.length}</strong></div>
    </aside>
  `;
}

/* ---------------------------------------------------------------------- */
/* Controle tab                                                            */
/* ---------------------------------------------------------------------- */

function renderControleTab() {
  if (!state.currentReport) {
    return `
      <div class="main">
        ${state.uploadError ? `<div class="error-box">${escapeHtml(state.uploadError)}</div>` : ''}
        <div class="dropzone ${state.dragOver ? 'dragover' : ''}" data-action="dropzone-click">
          <p><strong>Sleep een PDF hierheen</strong> of klik om te bladeren</p>
          <p>Werkbon of magazijnbon met selecteerbare tekst (.pdf)</p>
          <input type="file" id="file-input" accept="application/pdf" style="display:none;" />
        </div>
        <div class="divider-text">of</div>
        ${
          state.pasteMode
            ? `
          <form data-action="submit-paste">
            <div class="field">
              <label>Plak de tekst van de bon manueel</label>
              <textarea name="bonText" rows="8" placeholder="Plak hier de inhoud van de bon..."></textarea>
            </div>
            <button type="submit" class="btn btn-primary">Controleer tekst</button>
          </form>`
            : `<button class="btn" data-action="toggle-paste" style="width:100%;">Tekst manueel plakken</button>`
        }
      </div>
    `;
  }

  const r = state.currentReport.report;

  return `
    <div class="main">
      <div class="section-title"><h2>Gevonden materiaal op de bon (${r.foundProducts.length})</h2></div>
      <details class="card">
        <summary style="cursor:pointer;font-size:13px;color:var(--text-muted);">${r.foundProducts.length === 0 ? 'Geen producten uit de catalogus herkend — controleer of de PDF selecteerbare tekst bevat.' : 'Toon lijst'}</summary>
        ${r.foundProducts.map((p) => `<div class="chip">${p.onBon ? `${p.onBon}× ` : ''}${escapeHtml(p.name)} <span style="color:var(--text-muted)">(${escapeHtml(p.code)})</span></div>`).join('')}
      </details>
      ${
        r.unmatchedCodes?.length
          ? `<div class="warning-box"><strong>${r.unmatchedCodes.length} code(s) op de bon staan niet in de catalogus</strong> en worden dus niet gecontroleerd (catalogus verouderd of code gewijzigd?). Klik op een code om ze toe te voegen aan de catalogus:
              <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;">${r.unmatchedCodes.map((c) => `<button type="button" class="btn btn-sm" data-action="add-product-open" data-code="${escapeHtml(c)}">+ ${escapeHtml(c)}</button>`).join('')}</div>
            </div>`
          : ''
      }

      <div class="section-title">
        <h2>Altijd nodig</h2>
      </div>
      <div class="card">
        ${r.always
          .map(
            (m) => `
          <div class="item-row ${m.present ? 'ok' : 'missing'}">
            <span class="item-dot"></span>
            <span class="item-label">${escapeHtml(m.label)} <span style="color:var(--text-muted);font-weight:400;">(${escapeHtml(m.category)})</span></span>
            ${m.detail ? `<span class="item-detail">${escapeHtml(m.detail)}</span>` : ''}
            <span class="item-status">${m.present ? 'AANWEZIG' : 'VERGETEN'}</span>
            ${!m.present ? `<button class="btn btn-sm" data-action="toggle-override" data-key="${escapeHtml(m.itemKey)}">Toch aanwezig</button>` : ''}
          </div>`
          )
          .join('') || '<p class="empty-state">Geen items ingesteld onder "Altijd nodig".</p>'}
      </div>

      <div class="section-title">
        <h2>Logische regels (EN-condities)</h2>
      </div>
      ${
        r.rules.filter((rule) => rule.triggered).length === 0
          ? '<div class="card"><p class="empty-state">Geen regels getriggerd op basis van deze bon.</p></div>'
          : r.rules
              .filter((rule) => rule.triggered)
              .map(
                (rule) => `
          <div class="card">
            <div class="card-header">
              <span class="badge-num">${rule.missingCount === 0 ? '✓' : rule.missingCount}</span>
              <span class="card-title">${rule.triggerLabels.map(escapeHtml).join(' + ')} gevonden op de bon</span>
              <span class="scope-badge ${rule.scope === 'shared' ? 'shared' : 'private'}">${rule.scope === 'shared' ? 'gedeeld' : 'privé · ' + escapeHtml(rule.ownerName || '')}</span>
            </div>
            <p class="card-sub">Verwacht bijhorend materiaal:</p>
            ${rule.requires
              .map(
                (s) => `
              <div class="item-row ${s.present ? 'ok' : 'missing'}" style="margin-left:34px;">
                <span class="item-dot"></span>
                <span class="item-label">${escapeHtml(s.label)}</span>
                ${s.detail ? `<span class="item-detail">${escapeHtml(s.detail)}</span>` : ''}
                <span class="item-status">${s.present ? 'AANWEZIG' : 'VERGETEN'}</span>
                ${!s.present ? `<button class="btn btn-sm" data-action="toggle-override" data-key="${escapeHtml(s.itemKey)}">Toch aanwezig</button>` : ''}
              </div>`
              )
              .join('')}
          </div>`
              )
              .join('')
      }

      <details style="margin-top:20px;">
        <summary style="cursor:pointer;color:var(--text-muted);font-size:12.5px;">Geëxtraheerde tekst tonen</summary>
        <div class="card" style="white-space:pre-wrap;font-size:12px;color:var(--text-muted);max-height:220px;overflow:auto;">${escapeHtml(state.currentReport.bonText)}</div>
      </details>
    </div>
  `;
}

function rerunCurrentCheck() {
  if (!state.currentReport) return;
  const report = runCheck(state.currentReport.bonText, state.products, state.alwaysRequired, myRules(), state.currentReport.overrides);
  state.currentReport = { ...state.currentReport, report };
}

function renderRecheckBanner() {
  if (!state.currentReport) return '';
  return `
    <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
      <span style="font-size:13px;color:var(--text-muted);">Actieve controle: <strong>${escapeHtml(state.currentReport.fileName)}</strong> — wijzigingen hierboven worden automatisch verrekend zodra ze opgeslagen zijn; klik hieronder om het manueel te forceren.</span>
      <button class="btn btn-primary btn-sm" data-action="recheck">Opnieuw controleren</button>
    </div>
  `;
}

/* ---------------------------------------------------------------------- */
/* Altijd nodig tab                                                        */
/* ---------------------------------------------------------------------- */

function renderChecklistTab() {
  return `
    <div class="main">
      ${renderRecheckBanner()}
      <div class="section-title">
        <h2>Altijd nodig (${state.alwaysRequired.length})</h2>
        <button class="btn btn-primary btn-sm" data-action="add-always-open">+ Item toevoegen</button>
      </div>

      ${state.addingAlways ? renderAlwaysForm(null) : ''}

      ${
        state.alwaysRequired.length === 0
          ? '<p class="empty-state">Nog geen vaste items. Voeg er een toe, bv. "EHBO-kit" of "Gaffer tape".</p>'
          : state.alwaysRequired
              .map((item) =>
                state.editingAlwaysId === item.id
                  ? renderAlwaysForm(item)
                  : `
            <div class="list-item">
              <div class="list-item-main">
                <div class="list-item-title">${alwaysItemGroup(item).map((it) => escapeHtml(withQty(it))).join(' <span class="rule-and">OF</span> ')}</div>
                <div class="list-item-meta">Categorie: ${escapeHtml(item.category || 'Algemeen')} · toegevoegd door ${escapeHtml(item.addedBy || '?')}</div>
              </div>
              <div class="list-item-actions">
                <button class="btn btn-sm" data-action="edit-always-open" data-id="${escapeHtml(item.id)}">Bewerken</button>
                <button class="btn btn-sm btn-danger" data-action="delete-always" data-id="${escapeHtml(item.id)}">Verwijderen</button>
              </div>
            </div>`
              )
              .join('')
      }
    </div>
  `;
}

function renderAlwaysForm(item) {
  const isEdit = !!item;
  const initial = item ? alwaysItemGroup(item) : [];
  return `
    <form class="card" data-action="submit-always" data-id="${escapeHtml(isEdit ? item.id : '')}">
      <div class="field">
        <label>Materiaal — kies er meerdere als je bedoelt "één van deze is voldoende" (bv. Schuko-adapter OF krachtstroomkabel)</label>
        ${pickerMountHtml('always-picker', 'bv. EHBO-kit, gaffer tape, of zoek een product...')}
      </div>
      <div class="field">
        <label>Categorie</label>
        <input type="text" name="category" value="${escapeHtml(item?.category || '')}" placeholder="bv. Veiligheid, Werkmateriaal..." />
      </div>
      <div style="display:flex;gap:8px;">
        <button type="submit" class="btn btn-primary">${isEdit ? 'Opslaan' : 'Toevoegen'}</button>
        <button type="button" class="btn" data-action="cancel-always-form">Annuleren</button>
      </div>
      <input type="hidden" data-picker-init='${escapeHtml(JSON.stringify(initial))}' />
    </form>
  `;
}

/* ---------------------------------------------------------------------- */
/* Regels tab                                                              */
/* ---------------------------------------------------------------------- */

function renderRegelsTab() {
  const visibleRules = myRules();
  return `
    <div class="main">
      ${renderRecheckBanner()}
      <div class="section-title">
        <h2>Logische regels (${visibleRules.length})</h2>
        <button class="btn btn-primary btn-sm" data-action="add-rule-open">+ Regel toevoegen</button>
      </div>

      ${state.addingRule ? renderRuleForm(null) : ''}

      ${
        visibleRules.length === 0
          ? '<p class="empty-state">Nog geen regels. Voeg er een toe, bv. "2x speaker" + "mixer" → "speakerstatieven".</p>'
          : visibleRules
              .map((rule) =>
                state.editingRuleId === rule.id
                  ? renderRuleForm(rule)
                  : `
            <div class="list-item">
              <div class="list-item-main">
                <div class="list-item-title">
                  Als ${rule.triggerMode === 'any' ? 'één hiervan' : 'dit allemaal'} op de bon staat...
                  <span class="scope-badge ${rule.scope === 'shared' ? 'shared' : 'private'}">${rule.scope === 'shared' ? 'gedeeld' : 'privé'}</span>
                </div>
                <div class="rule-flow">
                  ${rule.triggers.map((t) => `<span class="rule-trigger-chip">${escapeHtml(withQty(t))}</span>`).join(`<span class="rule-and">${rule.triggerMode === 'any' ? 'OF' : 'EN'}</span>`)}
                  <span class="rule-arrow">→ verwacht ${rule.requireMode === 'any' ? 'één van' : 'ook'}</span>
                  ${rule.requires.map((s) => `<span class="rule-sugg-chip">${escapeHtml(withQty(s))}</span>`).join(rule.requireMode === 'any' ? '<span class="rule-and">OF</span>' : '')}
                </div>
                <div class="list-item-meta" style="margin-top:6px;">door ${escapeHtml(rule.ownerName || '?')}</div>
              </div>
              ${
                rule.scope === 'shared' || rule.ownerUid === state.user?.uid
                  ? `<div class="list-item-actions">
                      <button class="btn btn-sm" data-action="edit-rule-open" data-id="${escapeHtml(rule.id)}">Bewerken</button>
                      <button class="btn btn-sm btn-danger" data-action="delete-rule" data-id="${escapeHtml(rule.id)}">Verwijderen</button>
                    </div>`
                  : ''
              }
            </div>`
              )
              .join('')
      }
    </div>
  `;
}

function renderRuleForm(rule) {
  const isEdit = !!rule;
  const initialTriggers = rule?.triggers || [];
  const initialRequires = rule?.requires || [];
  return `
    <form class="card" data-action="submit-rule" data-id="${escapeHtml(isEdit ? rule.id : '')}">
      <div class="field">
        <label>ALS dit op de bon staat</label>
        <select name="triggerMode" class="mode-select">
          <option value="all" ${rule?.triggerMode !== 'any' ? 'selected' : ''}>alles hieronder moet erop staan (EN)</option>
          <option value="any" ${rule?.triggerMode === 'any' ? 'selected' : ''}>één hiervan volstaat (OF)</option>
        </select>
        ${pickerMountHtml('rule-triggers', 'Zoek een product of typ een los tekstitem...')}
      </div>
      <div class="field">
        <label>...MOET ik dit ook bij hebben</label>
        <select name="requireMode" class="mode-select">
          <option value="all" ${rule?.requireMode !== 'any' ? 'selected' : ''}>alles hieronder moet mee (EN)</option>
          <option value="any" ${rule?.requireMode === 'any' ? 'selected' : ''}>één hiervan volstaat (OF)</option>
        </select>
        ${pickerMountHtml('rule-requires', 'Zoek een product of typ een los tekstitem...')}
      </div>
      <div class="field">
        <label>Zichtbaarheid</label>
        <select name="scope">
          <option value="shared" ${rule?.scope === 'shared' || !rule ? 'selected' : ''}>Gedeeld — telt mee voor iedereen bij Blue Moon</option>
          <option value="private" ${rule?.scope === 'private' ? 'selected' : ''} ${rule && rule.ownerUid !== state.user?.uid ? 'disabled' : ''}>Privé — telt enkel mee bij mijn eigen controles</option>
        </select>
      </div>
      <div style="display:flex;gap:8px;">
        <button type="submit" class="btn btn-primary">${isEdit ? 'Opslaan' : 'Toevoegen'}</button>
        <button type="button" class="btn" data-action="cancel-rule-form">Annuleren</button>
      </div>
      <input type="hidden" data-picker-triggers-init='${escapeHtml(JSON.stringify(initialTriggers))}' />
      <input type="hidden" data-picker-requires-init='${escapeHtml(JSON.stringify(initialRequires))}' />
    </form>
  `;
}

/* ---------------------------------------------------------------------- */
/* Producten tab                                                           */
/* ---------------------------------------------------------------------- */

function productMatches(query, category) {
  const q = normalize(query);
  return state.products.filter((p) => {
    if (category !== 'all' && p.category !== category) return false;
    if (!q) return true;
    return normalize(p.name).includes(q) || normalize(p.code).includes(q);
  });
}

function renderProductRows(list) {
  const capped = list.slice(0, 150);
  return `
    <div class="product-table">
      ${capped
        .map(
          (p) => `
        <div class="product-row">
          <span class="product-row-code">${escapeHtml(p.code)}</span>
          <span class="product-row-name">${escapeHtml(p.name)}</span>
          <span class="product-row-cat">${escapeHtml(p.category)}</span>
        </div>`
        )
        .join('') || '<p class="empty-state">Geen producten gevonden.</p>'}
      ${list.length > capped.length ? `<p class="empty-state">... en ${list.length - capped.length} andere. Verfijn je zoekopdracht.</p>` : ''}
    </div>
  `;
}

function renderProductenTab() {
  const categories = [...new Set(state.products.map((p) => p.category))].sort();
  const pt = state.productsTab;

  return `
    <div class="main">
      <div class="card">
        <div class="section-title" style="margin-bottom:10px;">
          <h2 style="font-size:14px;">Catalogus vernieuwen</h2>
          ${!pt.importing ? `<button class="btn btn-sm" data-action="import-open">Excel/CSV importeren</button>` : ''}
        </div>
        ${
          pt.importing
            ? `
          <div class="dropzone" data-action="import-dropzone-click">
            <p><strong>Sleep een Excel-bestand hierheen</strong> of klik om te bladeren</p>
            <p>Zelfde formaat als de originele materiaallijst (sheets "products" + "productgroups")</p>
            <input type="file" id="import-file-input" accept=".xlsx,.xls,.csv" style="display:none;" />
          </div>
          ${pt.importError ? `<div class="error-box">${escapeHtml(pt.importError)}</div>` : ''}
          ${
            pt.importPreview
              ? `
            <div class="card" style="background:var(--gray-bg);">
              <p style="margin:0 0 10px;font-size:13.5px;">${pt.importPreview.length} producten gevonden in het bestand. Dit vervangt/overschrijft de bestaande catalogus (items die niet in dit bestand staan blijven bewaard).</p>
              <div style="display:flex;gap:8px;">
                <button class="btn btn-primary btn-sm" data-action="import-confirm">Bevestig import</button>
                <button class="btn btn-sm" data-action="import-cancel">Annuleren</button>
              </div>
            </div>`
              : `<button class="btn btn-sm" data-action="import-cancel" style="margin-top:10px;">Annuleren</button>`
          }
        `
            : '<p style="font-size:12.5px;color:var(--text-muted);margin:0;">Update de volledige lijst wanneer het magazijn nieuw materiaal krijgt, zonder de app opnieuw te moeten bouwen.</p>'
        }
      </div>

      <div class="section-title">
        <h2>Producten (${state.products.length})</h2>
      </div>
      <div class="field" style="display:flex;gap:10px;">
        <input type="text" id="products-search-input" placeholder="Zoek op naam of alfacode..." style="flex:1;" />
        <select id="products-category-select">
          <option value="all" ${pt.category === 'all' ? 'selected' : ''}>Alle categorieën</option>
          ${categories.map((c) => `<option value="${escapeHtml(c)}" ${pt.category === c ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
        </select>
      </div>
      <div id="products-list">${renderProductRows(productMatches('', pt.category))}</div>
    </div>
  `;
}

/* ---------------------------------------------------------------------- */
/* Geschiedenis tab                                                        */
/* ---------------------------------------------------------------------- */

/* ---------------------------------------------------------------------- */
/* Extensie tab (download van de Chrome-extensie)                          */
/* ---------------------------------------------------------------------- */

const EXTENSION_ZIP_NAME = 'AV-Double-Check-extensie.zip';
let embeddedZipUrl = null;

/**
 * Op de website staat de zip als bestand naast de app (downloads/). In het
 * Blue Moon Apps-pakket (één losse HTML, ook offline) zit de zip als base64
 * ingebouwd in de pagina (zie scripts/maak-blue-moon-app.py).
 */
function extensionDownloadUrl() {
  const embedded = document.getElementById('extension-zip-b64');
  if (!embedded) return `./downloads/${EXTENSION_ZIP_NAME}`;
  if (!embeddedZipUrl) {
    const bin = atob(embedded.textContent.trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    embeddedZipUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
  }
  return embeddedZipUrl;
}

function renderExtensieTab() {
  return `
    <div class="main">
      <div class="card">
        <h2 style="margin:0 0 6px;font-size:16px;color:var(--navy);">AV Double Check live meekijken</h2>
        <p style="margin:0 0 14px;font-size:13.5px;color:var(--text-muted);line-height:1.5;">
          Een klein paneel rechtsonder op <strong>appv5.bluemoon.be</strong> dat tijdens het invullen van de offerte meteen
          toont welk materiaal volgens jullie regels ontbreekt. Met een robotje dat meekijkt. De extensie leest enkel mee en
          wijzigt niets aan de offerte.
        </p>
        <a class="btn btn-primary btn-link" href="${extensionDownloadUrl()}" download="${EXTENSION_ZIP_NAME}">Download de extensie (zip)</a>
      </div>

      <div class="card">
        <h2 style="margin:0 0 8px;font-size:15px;color:var(--navy);">Installeren (eenmalig, ±2 minuten)</h2>
        <ol class="steps">
          <li><strong>Pak de zip uit</strong> naar een vaste map op je eigen computer, bv. in <em>Documenten</em>. Laat ze niet in OneDrive staan: Chrome moet de bestanden altijd kunnen lezen.</li>
          <li>Open in Chrome <code>chrome://extensions</code> (typ dit in de adresbalk).</li>
          <li>Zet rechtsboven <strong>Ontwikkelaarsmodus</strong> aan.</li>
          <li>Klik <strong>Uitgepakte extensie laden</strong> en kies de uitgepakte map <code>chrome-extensie</code> (waar <code>manifest.json</code> in staat).</li>
          <li>Klik op het puzzelstukje in de werkbalk en pin <em>AV Double Check</em> vast.</li>
          <li>Klik op het icoon, vul je naam in zoals in deze app (dan tellen ook je privé-regels mee) en klik <strong>Bewaren</strong>.</li>
          <li>Herlaad een offerte in appv5.bluemoon.be. Het paneel verschijnt zodra er een alfacode op het scherm staat.</li>
        </ol>
        <p class="ext-note">Lukt stap 3 of 4 niet, dan heeft IT extensies in Chrome afgeschermd. Vraag dan om deze extensie toe te laten.</p>
      </div>

      <div class="card">
        <h2 style="margin:0 0 8px;font-size:15px;color:var(--navy);">Wat doet het paneel?</h2>
        <ul class="steps">
          <li>Op de tab <strong>Quote</strong> controleert het enkel de regels. Op <strong>Equipment</strong> ook het verplichte materiaal ("Altijd nodig"). Op andere tabs staat er geen paneel.</li>
          <li>Het robotje kijkt blij als alles klopt, schrikt als er iets ontbreekt en is slaperig als er geen verbinding is met de gedeelde regels. Klik op hem voor een knipoog; uitzetten kan bij de instellingen.</li>
          <li>Sleep het paneel aan de blauwe balk om het te verplaatsen. De plek wordt onthouden.</li>
          <li><strong>ok</strong> betekent "toch in orde voor deze offerte". Regels worden elke 10 minuten ververst, of meteen via <em>Regels vernieuwen</em>.</li>
        </ul>
        <p class="ext-note"><strong>Bijwerken:</strong> download hier opnieuw, pak uit over de oude map, ga naar <code>chrome://extensions</code> en klik op het herlaadpijltje bij de extensie.</p>
      </div>
    </div>
  `;
}

function renderGeschiedenisTab() {
  return `
    <div class="main">
      <div class="section-title">
        <h2>Eerdere controles (${state.history.length})</h2>
      </div>
      ${
        state.history.length === 0
          ? '<p class="empty-state">Nog geen controles uitgevoerd.</p>'
          : state.history
              .map(
                (h) => `
          <div class="history-row">
            <div class="history-row-main">
              <span class="history-filename">${escapeHtml(h.fileName)}</span>
              <span class="history-meta">${formatTimestamp(h.timestamp)} · door ${escapeHtml(h.userName || '?')} · ${h.stats?.alwaysPresent ?? 0}/${h.stats?.alwaysTotal ?? 0} altijd-nodig · ${h.stats?.rulesWithGaps ?? 0} regel(s) met gaten</span>
            </div>
            <div style="display:flex;align-items:center;gap:14px;">
              <span class="history-score" style="color:${(h.stats?.completeness ?? 0) >= 90 ? 'var(--green)' : (h.stats?.completeness ?? 0) >= 60 ? 'var(--orange)' : 'var(--red)'}">${h.stats?.completeness ?? 0}%</span>
              ${h.uid === state.user?.uid ? `<button class="btn btn-sm btn-danger" data-action="delete-history" data-id="${escapeHtml(h.id)}">Verwijderen</button>` : ''}
            </div>
          </div>`
              )
              .join('')
      }
    </div>
  `;
}

/* ---------------------------------------------------------------------- */
/* Login / setup schermen                                                  */
/* ---------------------------------------------------------------------- */

function renderSetupScreen() {
  app.innerHTML = `
    <div class="gate-screen">
      <div class="gate-card">
        <h1>AV Double Check — nog niet geconfigureerd</h1>
        <p>Deze app heeft een gratis Firebase-project nodig om data te delen tussen collega's bij Blue Moon.</p>
        <p>Vul <code>src/firebaseConfig.js</code> in met je eigen projectgegevens. Zie <code>SETUP.md</code> in de repo voor de volledige stap-voor-stap instructies.</p>
        <button class="btn btn-primary" data-action="reload">Herladen</button>
      </div>
    </div>
  `;
  app.querySelector('[data-action="reload"]').addEventListener('click', () => window.location.reload());
}

function renderGateScreen() {
  const unlocked = localStorage.getItem(UNLOCKED_KEY) === '1';
  const savedName = localStorage.getItem(NAME_KEY) || '';
  app.innerHTML = `
    <div class="gate-screen">
      <div class="gate-card">
        <h1>AV Double Check</h1>
        <p>${unlocked ? 'Onder welke naam wil je verdergaan?' : 'Voer de teamcode van Blue Moon in om verder te gaan.'}</p>
        ${state.gateError ? `<div class="error-box">${escapeHtml(state.gateError)}</div>` : ''}
        <form data-action="gate-submit" style="text-align:left;">
          <div class="field">
            <label>Jouw naam</label>
            <input type="text" name="displayName" value="${escapeHtml(savedName)}" placeholder="bv. Jan Peeters" required />
          </div>
          ${
            unlocked
              ? ''
              : `<div class="field">
                  <label>Toegangscode</label>
                  <input type="password" name="passcode" autocomplete="off" required />
                </div>`
          }
          <button type="submit" class="btn btn-primary" style="width:100%;">Binnen</button>
        </form>
      </div>
    </div>
  `;
  app.querySelector('[data-action="gate-submit"]').addEventListener('submit', async (e) => {
    e.preventDefault();
    state.gateError = null;
    const data = new FormData(e.target);
    const displayName = (data.get('displayName') || '').toString().trim();
    if (!displayName) return;
    if (!unlocked) {
      const passcode = (data.get('passcode') || '').toString();
      if (passcode !== TEAM_PASSCODE) {
        state.gateError = 'Onjuiste toegangscode.';
        renderGateScreen();
        return;
      }
      localStorage.setItem(UNLOCKED_KEY, '1');
    }
    localStorage.setItem(NAME_KEY, displayName);
    if (appDataLoaded) {
      // Data en live-listeners staan al klaar van een vorige sessie in dit
      // tabblad ("Andere naam" na een eerdere keer inloggen) — enkel de
      // weergavenaam wijzigen, niet alles heropnieuw ophalen/abonneren.
      state.user = { ...state.user, displayName };
      state.screen = 'app';
      render();
    } else {
      await enterApp(displayName);
    }
  });
}

async function enterApp(displayName) {
  state.screen = 'loading';
  render();
  try {
    const anonUser = await ensureAnonymousAuth();
    state.user = { uid: anonUser.uid, displayName };
    await loadAppData();
  } catch (err) {
    console.error('Kon geen verbinding maken', err);
    renderFatalError('Kon geen verbinding maken met de gedeelde database. Controleer je internetverbinding en probeer opnieuw.');
  }
}

function renderLoadingScreen() {
  app.innerHTML = `<div class="gate-screen"><div class="gate-card"><p>Laden...</p></div></div>`;
}

/* ---------------------------------------------------------------------- */
/* Root render                                                             */
/* ---------------------------------------------------------------------- */

function renderTabMain() {
  switch (state.tab) {
    case 'controle':
      return renderControleTab();
    case 'checklist':
      return renderChecklistTab();
    case 'regels':
      return renderRegelsTab();
    case 'producten':
      return renderProductenTab();
    case 'geschiedenis':
      return renderGeschiedenisTab();
    case 'extensie':
      return renderExtensieTab();
    default:
      return '';
  }
}

function render() {
  if (state.screen === 'loading') return renderLoadingScreen();
  if (state.screen === 'setup') return renderSetupScreen();
  if (state.screen === 'gate') return renderGateScreen();

  app.innerHTML = `
    ${renderHeader()}
    ${renderSubheader()}
    ${state.newProduct ? `<div style="max-width:720px;margin:16px auto 0;padding:0 16px;">${renderNewProductForm()}</div>` : ''}
    <div class="layout">
      ${renderSidebar()}
      ${renderTabMain()}
      ${renderSummaryPanel()}
    </div>
    ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}
  `;
  attachDynamicListeners();
}

function attachDynamicListeners() {
  const fileInput = document.getElementById('file-input');
  if (fileInput) {
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) handleFile(file);
    });
  }
  const dropzone = document.querySelector('.dropzone[data-action="dropzone-click"]');
  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (!state.dragOver) {
        state.dragOver = true;
        render();
      }
    });
    dropzone.addEventListener('dragleave', () => {
      state.dragOver = false;
      render();
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      state.dragOver = false;
      const file = e.dataTransfer.files[0];
      if (file) handleFile(file);
    });
  }

  const importFileInput = document.getElementById('import-file-input');
  if (importFileInput) {
    importFileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) handleImportFile(file);
    });
  }
  const importDropzone = document.querySelector('[data-action="import-dropzone-click"]');
  if (importDropzone) {
    importDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file) handleImportFile(file);
    });
    importDropzone.addEventListener('dragover', (e) => e.preventDefault());
  }

  // Product picker mounten in open formulieren
  const alwaysPicker = document.querySelector('[data-picker-key="always-picker"]');
  if (alwaysPicker) {
    const initEl = alwaysPicker.closest('form').querySelector('[data-picker-init]');
    const initial = JSON.parse(initEl.dataset.pickerInit || '[]');
    mountProductPicker(alwaysPicker, initial);
  }
  const triggersPicker = document.querySelector('[data-picker-key="rule-triggers"]');
  const requiresPicker = document.querySelector('[data-picker-key="rule-requires"]');
  if (triggersPicker && requiresPicker) {
    const form = triggersPicker.closest('form');
    const initTriggers = JSON.parse(form.querySelector('[data-picker-triggers-init]').dataset.pickerTriggersInit || '[]');
    const initRequires = JSON.parse(form.querySelector('[data-picker-requires-init]').dataset.pickerRequiresInit || '[]');
    mountProductPicker(triggersPicker, initTriggers);
    mountProductPicker(requiresPicker, initRequires, { perTrigger: true });
  }

  // Producten-zoekbalk: scoped update, geen volledige render (behoudt focus tijdens typen)
  const searchInput = document.getElementById('products-search-input');
  const categorySelect = document.getElementById('products-category-select');
  const productsList = document.getElementById('products-list');
  if (searchInput && productsList) {
    searchInput.addEventListener('input', () => {
      productsList.innerHTML = renderProductRows(productMatches(searchInput.value, categorySelect.value));
    });
  }
  if (categorySelect) {
    categorySelect.addEventListener('change', () => {
      state.productsTab.category = categorySelect.value;
      productsList.innerHTML = renderProductRows(productMatches(searchInput?.value || '', categorySelect.value));
    });
  }
}

/* ---------------------------------------------------------------------- */
/* Data laden (Firestore realtime + eenmalige catalogus-fetch)             */
/* ---------------------------------------------------------------------- */

async function loadAppData() {
  try {
    await seedProductsIfEmpty(seedProducts);
  } catch (err) {
    console.error('Kon catalogus niet seeden', err);
  }
  try {
    state.products = await fetchAllProducts();
  } catch (err) {
    console.error('Kon producten niet laden', err);
    state.products = seedProducts;
  }
  state.productIndex = buildProductIndex(state.products);

  unsubscribers.push(
    listenAlwaysRequired((items) => {
      state.alwaysRequired = items;
      rerunCurrentCheck();
      if (!formOpen()) render();
    })
  );
  unsubscribers.push(
    listenRules((items) => {
      state.rules = items;
      rerunCurrentCheck();
      if (!formOpen()) render();
    })
  );
  unsubscribers.push(
    listenHistory((items) => {
      state.history = items;
      if (!formOpen()) render();
    })
  );

  appDataLoaded = true;
  state.screen = 'app';
  openProductsFromLink();
  render();
}

/**
 * De Chrome-extensie linkt naar de app met #toevoegen=CODE~naam;CODE~naam
 * (in het fragment, dat nooit naar een server gaat). Alles uit de link is
 * onbetrouwbare invoer: lengte en aantal beperkt, en enkel als tekst getoond.
 */
function openProductsFromLink() {
  const m = location.hash.match(/^#toevoegen=(.*)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  const known = new Set(state.products.map((p) => p.code));
  const queue = [];
  let already = 0;
  for (const part of m[1].split(';').slice(0, 20)) {
    let decoded;
    try { decoded = decodeURIComponent(part); } catch { continue; }
    const [rawCode, ...rest] = decoded.split('~');
    const code = (rawCode || '').trim().toUpperCase().slice(0, 40);
    if (!/^[A-Z0-9][A-Z0-9/._-]*$/.test(code)) continue;
    if (known.has(code) || queue.some((q) => q.code === code)) { already += 1; continue; }
    queue.push({ code, name: rest.join('~').trim().slice(0, 120) });
  }
  if (queue.length === 0) {
    if (already) showToast('Die code(s) staan al in de catalogus.');
    return;
  }
  state.pendingNewProducts = queue.slice(1);
  state.newProduct = { ...queue[0], ...guessProductGroup(queue[0].code) };
}

/* ---------------------------------------------------------------------- */
/* Acties                                                                   */
/* ---------------------------------------------------------------------- */

async function handleFile(file) {
  if (file.type !== 'application/pdf') {
    state.uploadError = 'Enkel PDF-bestanden worden ondersteund.';
    render();
    return;
  }
  state.uploadError = null;
  try {
    const text = await extractPdfText(file);
    runAndStoreCheck(file.name, text);
  } catch (err) {
    state.uploadError = err.message;
    render();
  }
}

function runAndStoreCheck(fileName, bonText) {
  const overrides = new Set();
  const report = runCheck(bonText, state.products, state.alwaysRequired, myRules(), overrides);
  const timestamp = Date.now();
  state.currentReport = { fileName, bonText, report, timestamp, overrides };
  addHistoryEntry({ fileName, stats: report.stats }, state.user).catch((err) => console.error('history opslaan mislukt', err));
  render();
}

async function handleImportFile(file) {
  state.productsTab.importError = null;
  try {
    const wb = await readWorkbookFile(file);
    const products = parseWorkbookToProducts(wb);
    if (products.length === 0) throw new Error('Geen producten gevonden in dit bestand. Controleer het formaat.');
    state.productsTab.importPreview = products;
  } catch (err) {
    state.productsTab.importError = err.message;
    state.productsTab.importPreview = null;
  }
  render();
}

/** Raadt groep en categorie van een nieuwe code aan de hand van bestaande producten (zelfde groepscode). */
function guessProductGroup(code) {
  const norm = normalize(code);
  let best = null;
  for (const p of state.products) {
    const g = normalize(p.groupCode || '');
    if (g && norm.startsWith(g) && (!best || g.length > normalize(best.groupCode).length)) best = p;
  }
  return best
    ? { group: best.group || '', groupCode: best.groupCode, category: best.category || 'Overig' }
    : { group: '', groupCode: code.slice(0, 5), category: 'Overig' };
}

function renderNewProductForm() {
  const np = state.newProduct;
  const groupText = np.group ? `${np.group} (${np.groupCode})` : `${np.groupCode} (nieuwe groep)`;
  return `
    <form class="card" data-action="submit-add-product">
      <div class="section-title"><h2>Toevoegen aan de catalogus${state.pendingNewProducts.length ? ` <span style="font-weight:400;color:var(--text-muted);font-size:13px;">(nog ${state.pendingNewProducts.length} daarna)</span>` : ''}</h2></div>
      <div class="field">
        <label>Alfacode</label>
        <input type="text" name="code" value="${escapeHtml(np.code)}" required />
      </div>
      <div class="field">
        <label>Naam van het product</label>
        <input type="text" name="name" value="${escapeHtml(np.name)}" placeholder="bv. USB-pro adapter" required autofocus />
      </div>
      <div style="font-size:12.5px;color:var(--text-muted);margin-bottom:12px;">Groep: ${escapeHtml(groupText)} · categorie: ${escapeHtml(np.category)} (automatisch bepaald). Het product komt in de gedeelde catalogus, dus iedereen ziet het.</div>
      <div style="display:flex;gap:8px;">
        <button type="submit" class="btn btn-primary">Toevoegen</button>
        <button type="button" class="btn" data-action="add-product-cancel">Annuleren</button>
      </div>
    </form>`;
}

function resetAlwaysForms() {
  state.addingAlways = false;
  state.editingAlwaysId = null;
}

function resetRuleForms() {
  state.addingRule = false;
  state.editingRuleId = null;
}

app.addEventListener('click', (e) => {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const { action, id, tab, key } = target.dataset;

  switch (action) {
    case 'set-tab':
      state.tab = tab;
      state.uploadError = null;
      resetAlwaysForms();
      resetRuleForms();
      render();
      break;

    case 'sign-out':
      state.gateError = null;
      state.screen = 'gate';
      render();
      break;

    case 'dropzone-click':
      document.getElementById('file-input').click();
      break;

    case 'toggle-paste':
      state.pasteMode = true;
      render();
      break;

    case 'new-check':
      state.currentReport = null;
      state.pasteMode = false;
      state.uploadError = null;
      render();
      break;

    case 'toggle-override': {
      if (!state.currentReport) break;
      const set = state.currentReport.overrides;
      if (set.has(key)) set.delete(key); else set.add(key);
      rerunCurrentCheck();
      render();
      break;
    }

    case 'add-product-open':
      state.newProduct = { code: target.dataset.code, name: '', ...guessProductGroup(target.dataset.code) };
      render();
      break;

    case 'add-product-cancel': {
      const next = state.pendingNewProducts.shift();
      state.newProduct = next ? { ...next, ...guessProductGroup(next.code) } : null;
      render();
      break;
    }

    case 'add-always-open':
      resetAlwaysForms();
      state.addingAlways = true;
      render();
      break;

    case 'edit-always-open':
      resetAlwaysForms();
      state.editingAlwaysId = id;
      render();
      break;

    case 'cancel-always-form':
      resetAlwaysForms();
      render();
      break;

    case 'delete-always':
      deleteAlwaysRequired(id)
        .then(() => showToast('Item verwijderd.'))
        .catch((err) => showToast(`Verwijderen mislukt: ${err.message}`));
      break;

    case 'add-rule-open':
      resetRuleForms();
      state.addingRule = true;
      render();
      break;

    case 'edit-rule-open':
      resetRuleForms();
      state.editingRuleId = id;
      render();
      break;

    case 'cancel-rule-form':
      resetRuleForms();
      render();
      break;

    case 'delete-rule':
      deleteRule(id)
        .then(() => showToast('Regel verwijderd.'))
        .catch((err) => showToast(`Verwijderen mislukt: ${err.message}`));
      break;

    case 'recheck':
      rerunCurrentCheck();
      showToast('Controle opnieuw uitgevoerd.');
      break;

    case 'delete-history':
      deleteHistoryEntry(id);
      break;

    case 'import-open':
      state.productsTab.importing = true;
      state.productsTab.importPreview = null;
      state.productsTab.importError = null;
      render();
      break;

    case 'import-dropzone-click':
      document.getElementById('import-file-input').click();
      break;

    case 'import-cancel':
      state.productsTab.importing = false;
      state.productsTab.importPreview = null;
      state.productsTab.importError = null;
      render();
      break;

    case 'import-confirm': {
      const products = state.productsTab.importPreview;
      if (!products) break;
      importProducts(products)
        .then(async () => {
          state.products = await fetchAllProducts();
          state.productIndex = buildProductIndex(state.products);
          state.productsTab.importing = false;
          state.productsTab.importPreview = null;
          rerunCurrentCheck();
          showToast(`Catalogus bijgewerkt (${products.length} producten).`);
        })
        .catch((err) => {
          state.productsTab.importError = `Import mislukt: ${err.message}`;
          render();
        });
      break;
    }

    default:
      break;
  }
});

app.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-action]');
  if (!form) return;
  e.preventDefault();
  const { action, id } = form.dataset;
  const data = new FormData(form);

  if (action === 'submit-paste') {
    const bonText = data.get('bonText')?.trim();
    if (!bonText) return;
    runAndStoreCheck('Manueel geplakte tekst', bonText);
    state.pasteMode = false;
    return;
  }

  if (action === 'submit-add-product') {
    const code = data.get('code').trim().toUpperCase();
    const name = data.get('name').trim();
    if (!code || !name) {
      showToast('Vul zowel de code als de naam in.');
      return;
    }
    const np = state.newProduct;
    const guess = code === np.code ? np : guessProductGroup(code);
    const product = { code, name, qty: null, group: guess.group, groupCode: guess.groupCode, category: guess.category };
    const exists = state.products.some((p) => p.code === code);
    const count = state.products.length + (exists ? 0 : 1);
    addProduct(product, count)
      .then(() => {
        state.products = [...state.products.filter((p) => p.code !== code), product];
        state.productIndex = buildProductIndex(state.products);
        const next = state.pendingNewProducts.shift();
        state.newProduct = next ? { ...next, ...guessProductGroup(next.code) } : null;
        rerunCurrentCheck();
        showToast(`${name} toegevoegd aan de catalogus.`);
      })
      .catch((err) => showToast(`Toevoegen mislukt: ${err.message}`));
    return;
  }

  if (action === 'submit-always') {
    const picked = pickerInstances.get('always-picker')?.getItems() || [];
    if (picked.length === 0) {
      showToast('Kies of typ eerst minstens één materiaal.');
      return;
    }
    const category = data.get('category').trim() || 'Algemeen';
    const items = picked.map((p) => (p.type === 'product' ? { type: 'product', code: p.code, label: p.label, qty: Math.max(1, Number(p.qty) || 1) } : { type: 'custom', label: p.label }));
    const item = { items, category };
    const promise = id ? updateAlwaysRequired(id, item) : addAlwaysRequired(item, state.user);
    promise
      .then(() => showToast('Opgeslagen.'))
      .catch((err) => showToast(`Opslaan mislukt: ${err.message}`));
    resetAlwaysForms();
    render();
    return;
  }

  if (action === 'submit-rule') {
    const triggers = pickerInstances.get('rule-triggers')?.getItems() || [];
    const requires = pickerInstances.get('rule-requires')?.getItems() || [];
    if (triggers.length === 0 || requires.length === 0) {
      showToast('Vul zowel de "ALS"- als de "MOET ik ook"-lijst in.');
      return;
    }
    const scope = data.get('scope');
    const rule = {
      triggers,
      requires,
      scope,
      triggerMode: data.get('triggerMode') === 'any' ? 'any' : 'all',
      requireMode: data.get('requireMode') === 'any' ? 'any' : 'all',
    };
    const promise = id ? updateRule(id, rule) : addRule(rule, state.user);
    promise
      .then(() => showToast('Regel opgeslagen.'))
      .catch((err) => showToast(`Opslaan mislukt: ${err.message}`));
    resetRuleForms();
    render();
    return;
  }
});

/* ---------------------------------------------------------------------- */
/* Bootstrap                                                               */
/* ---------------------------------------------------------------------- */

function renderFatalError(message) {
  app.innerHTML = `
    <div class="gate-screen">
      <div class="gate-card">
        <h1>Er ging iets mis</h1>
        <p>${escapeHtml(message)}</p>
        <button class="btn btn-primary" data-action="reload">Herladen</button>
      </div>
    </div>
  `;
  app.querySelector('[data-action="reload"]').addEventListener('click', () => window.location.reload());
}

async function bootstrap() {
  if (!isFirebaseConfigured()) {
    state.screen = 'setup';
    render();
    return;
  }

  const unlocked = localStorage.getItem(UNLOCKED_KEY) === '1';
  const savedName = localStorage.getItem(NAME_KEY);
  if (!unlocked || !savedName) {
    state.screen = 'gate';
    render();
    return;
  }

  await enterApp(savedName);
}

bootstrap();
