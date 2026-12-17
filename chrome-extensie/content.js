// Content script op appv5.bluemoon.be: leest de materiaalregels van de
// offerte die op het scherm staat, draait dezelfde engine.js als de
// AV Double Check-webapp en toont het resultaat live in een klein paneel.
// Puur lezen: de extensie wijzigt niets aan de offerte.
(async () => {
  const engine = await import(chrome.runtime.getURL('engine.js'));

  const HOST_ID = 'av-double-check-host';
  // Alfacode zoals op het scherm: "AURFA LAKARA2", "AUSPK 5XT/2", ...
  const CODE_RE = /^([A-Z]{3,6})\s+([A-Z0-9][A-Z0-9/.+\-]*)$/;
  const NUM_RE = /^\d+(?:[.,]\d+)?$/;

  let data = null;
  let groupCodes = new Set();
  let settings = { myName: '', showAlways: true, showRobot: true };
  let collapsed = false;
  let alwaysOpen = false;
  let panelPos = null; // {left, top} zodra je het paneel verschoven hebt; anders rechtsonder
  let lastRows = null; // laatst gelezen offerterijen (voor het opzoeken van productnamen)
  let suppressToggleUntil = 0; // een sleepbeweging mag het paneel niet in-/uitklappen
  const overridesByPage = new Map(); // pad -> Set(itemKey)

  /* ------------------------------ Data ------------------------------ */

  function loadData(force = false) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'getData', force }, (resp) => {
        if (chrome.runtime.lastError || !resp) {
          resolve();
          return;
        }
        if (resp.products) {
          data = resp;
          groupCodes = new Set(resp.products.map((p) => String(p.groupCode || '').toUpperCase()).filter(Boolean));
        } else if (data) {
          data = { ...data, error: resp.error };
        }
        resolve();
      });
    });
  }

  async function loadSettings() {
    const s = await chrome.storage.sync.get({ myName: '', showAlways: true, showRobot: true });
    const l = await chrome.storage.local.get({ panelCollapsed: false, panelPos: null });
    settings = s;
    collapsed = l.panelCollapsed;
    panelPos = l.panelPos;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && (changes.myName || changes.showAlways || changes.showRobot)) {
      loadSettings().then(scheduleCheck);
    }
  });

  /* ---------------------- Offerte van het scherm lezen ---------------------- */

  const flat = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function fieldValue(el) {
    if (el.matches('input, textarea, select')) return el.value;
    return el.textContent;
  }

  /** Alle elementen die exact een alfacode bevatten (de diepste per code). */
  function findCodeCells(root) {
    const host = document.getElementById(HOST_ID);
    const candidates = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walker.currentNode; el; el = walker.nextNode()) {
      if (el === host || (host && host.contains(el))) continue;
      if (el.matches('script, style, input, textarea, select, option')) continue;
      const text = flat(el.textContent);
      if (text.length > 40 || text.length < 5) continue;
      const m = CODE_RE.exec(text);
      if (!m || !groupCodes.has(m[1])) continue;
      candidates.push({ el, group: m[1], suffix: m[2] });
    }
    // enkel het diepste element houden (ouders met dezelfde tekst wegfilteren)
    return candidates.filter((c) => !candidates.some((o) => o !== c && c.el.contains(o.el)));
  }

  /** Kleinste voorouder die de volledige regel omvat (velden, maar geen andere code). */
  function findRow(cell, allCells) {
    let node = cell.el.parentElement;
    for (let depth = 0; node && depth < 10; depth += 1, node = node.parentElement) {
      const otherCodes = allCells.filter((c) => c !== cell && node.contains(c.el)).length;
      if (otherCodes > 0) break;
      const fields = node.querySelectorAll('input, textarea, [contenteditable="true"]');
      if (fields.length >= 2) return node;
      if (node.matches('tr, [role="row"]')) return node;
    }
    return cell.el.parentElement;
  }

  function readQtyAndDescription(row, cell) {
    const fields = [...row.querySelectorAll('input:not([type=hidden]), textarea, [contenteditable="true"]')];
    let qty = null;
    let desc = '';
    for (const f of fields) {
      const v = flat(fieldValue(f));
      if (!v) continue;
      if (qty === null && NUM_RE.test(v)) qty = v;
      else if (!desc && !NUM_RE.test(v)) desc = v;
    }
    if (qty === null) {
      // weergave zonder invulvelden: eerste "blad" met enkel een getal
      const leaves = [...row.querySelectorAll('*')].filter((e) => e.children.length === 0 && !cell.el.contains(e));
      for (const leaf of leaves) {
        const v = flat(leaf.textContent);
        if (NUM_RE.test(v)) { qty = v; break; }
      }
    }
    if (!desc) desc = flat(row.textContent).replace(`${cell.group} ${cell.suffix}`, '').slice(0, 160);
    const n = qty === null ? 1 : Math.max(0, Math.round(parseFloat(qty.replace(',', '.'))));
    return { qty: n, qtyKnown: qty !== null, desc };
  }

  function readQuote() {
    const cells = findCodeCells(document.body);
    return cells.map((cell) => {
      const row = findRow(cell, cells);
      return { code: `${cell.group} ${cell.suffix}`, ...readQtyAndDescription(row, cell) };
    });
  }

  /* ------------------------------ Controle ------------------------------ */

  const norm = (s) => engine.normalize(s || '');

  function myRules() {
    const me = norm(settings.myName);
    return (data?.rules || []).filter(
      (r) => r.scope === 'shared' || (me && r.scope === 'private' && norm(r.ownerName) === me)
    );
  }

  function pageOverrides() {
    const key = location.pathname;
    if (!overridesByPage.has(key)) overridesByPage.set(key, new Set());
    return overridesByPage.get(key);
  }

  let lastSignature = '';

  /**
   * Op welke tab van het project zitten we? Het adres eindigt op
   * /show/quote of /show/materiaal (= tab "Equipment"). Elders: geen paneel.
   *  - quote:     enkel de regels
   *  - equipment: de regels én het verplichte materiaal ("Altijd nodig")
   */
  function pageMode() {
    const tab = (location.pathname.match(/\/show\/([^/]+)\/?$/) || [])[1];
    if (tab === 'quote') return 'quote';
    if (tab === 'materiaal') return 'equipment';
    return null;
  }

  function check(force = false) {
    if (!data) return;
    const mode = pageMode();
    if (!mode) {
      lastSignature = '';
      removePanel();
      return;
    }
    const rows = readQuote();
    const overrides = pageOverrides();
    const signature = JSON.stringify([mode, rows, [...overrides], settings, collapsed, alwaysOpen, data.fetchedAt]);
    if (!force && signature === lastSignature) return;
    lastSignature = signature;

    if (rows.length === 0) {
      removePanel();
      return;
    }
    // Zelfde opbouw als een Blue Moon-bon: "GROEP SUFFIX AANTAL omschrijving"
    const bonText = rows.map((r) => `${r.code} ${r.qty} ${r.desc}`).join('\n');
    const report = engine.runCheck(
      bonText,
      data.products,
      mode === 'equipment' && settings.showAlways ? data.alwaysRequired : [],
      myRules(),
      overrides
    );
    render(report, rows, mode);
  }

  let timer = null;
  function scheduleCheck() {
    clearTimeout(timer);
    timer = setTimeout(() => check(), 400);
  }

  /* -------------------------------- Paneel -------------------------------- */

  // Pagina van de extensie zelf (toevoegen.html) waar je ontbrekende codes aan de catalogus
  // toevoegt. De codes gaan mee in het fragment (#).
  // Op de Equipment-tab staat in de rij soms enkel beschikbaarheid ("01 feb – 03 feb: 4 [own 4] Geboekt")
  // en niet de productnaam. Zulke tekst is geen naam: dan laten we het veld liever leeg.
  const STATUS_RE = /\b\d{1,2}\s?(jan|feb|mrt|mar|apr|mei|jun|jul|aug|sep|okt|oct|nov|dec)\b|\[own|\(short|geboekt|te boeken|\[[—–-]\]/i;
  function cleanName(desc) {
    const t = String(desc || '').replace(/[~;]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || STATUS_RE.test(t) || !/[A-Za-z]{3,}/.test(t)) return '';
    return t.slice(0, 120);
  }

  /* ---------------- Productnaam uit de tooltip bij de code ---------------- */

  // In appv5 toont de muis boven een alfacode een tooltip met de benaming van het item.
  // Eerst kijken we naar attributen (title, aria-label, ...), anders "hoveren" we kort.
  const TIP_ATTRS = ['title', 'aria-label', 'data-original-title', 'data-bs-original-title', 'data-tooltip', 'data-title', 'data-tip', 'data-content', 'mattooltip', 'ng-reflect-message', 'ng-reflect-content'];
  const TIP_SELECTOR = '[role="tooltip"], .mat-mdc-tooltip, .mdc-tooltip__surface, .mat-tooltip, .v-tooltip__content, .tooltip-inner, .tippy-content, .q-tooltip, .ant-tooltip-inner, .MuiTooltip-tooltip, .p-tooltip-text, .el-popper';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const codeKey = (c) => norm(c).replace(/\s+/g, '');

  function nameFromAttributes(el) {
    const around = [el, ...el.querySelectorAll('*'), el.parentElement, el.parentElement?.parentElement].filter(Boolean);
    for (const node of around) {
      for (const a of TIP_ATTRS) {
        const v = cleanName(node.getAttribute?.(a));
        if (v && codeKey(v) !== codeKey(el.textContent)) return v;
      }
    }
    return '';
  }

  function visibleTooltipText() {
    const host = document.getElementById(HOST_ID);
    for (const t of document.querySelectorAll(TIP_SELECTOR)) {
      if (host && host.contains(t)) continue;
      const v = cleanName(flat(t.textContent));
      if (v) return v;
    }
    return '';
  }

  async function nameFromHover(el) {
    const fire = (types, Ctor) => types.forEach((t) => el.dispatchEvent(new Ctor(t, { bubbles: true, cancelable: true, view: window })));
    fire(['pointerover', 'pointerenter'], window.PointerEvent || MouseEvent);
    fire(['mouseover', 'mouseenter', 'mousemove'], MouseEvent);
    let name = '';
    for (let i = 0; i < 6 && !name; i += 1) {
      await sleep(100);
      name = visibleTooltipText();
    }
    fire(['pointerout', 'pointerleave'], window.PointerEvent || MouseEvent);
    fire(['mouseout', 'mouseleave'], MouseEvent);
    return name;
  }

  /** Zoekt per onbekende code de benaming op; valt terug op de tekst uit de rij. */
  async function resolveNames(codes, rows) {
    const cells = findCodeCells(document.body);
    const cellByKey = new Map(cells.map((c) => [codeKey(`${c.group} ${c.suffix}`), c]));
    const descByKey = new Map(rows.map((r) => [codeKey(r.code), cleanName(r.desc)]));
    const names = new Map();
    for (const code of codes.slice(0, 20)) {
      const cell = cellByKey.get(codeKey(code));
      let name = cell ? nameFromAttributes(cell.el) : '';
      if (!name && cell) name = await nameFromHover(cell.el);
      names.set(code, name || descByKey.get(codeKey(code)) || '');
    }
    return names;
  }

  function hashFromNames(names) {
    return `#toevoegen=${[...names].map(([c, n]) => encodeURIComponent(n ? `${c}~${n}` : c)).join(';')}`;
  }

  function addToCatalogHash(unmatchedCodes, rows) {
    const key = (c) => norm(c).replace(/\s+/g, '');
    const descByCode = new Map(rows.map((r) => [key(r.code), r.desc]));
    const parts = unmatchedCodes.slice(0, 20).map((c) => {
      const name = cleanName(descByCode.get(key(c)));
      return encodeURIComponent(name ? `${c}~${name}` : c);
    });
    return `#toevoegen=${parts.join(';')}`;
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function removePanel() {
    document.getElementById(HOST_ID)?.remove();
  }

  const clampPos = (p) => ({
    left: Math.min(Math.max(0, p.left), Math.max(0, window.innerWidth - 90)),
    top: Math.min(Math.max(0, p.top), Math.max(0, window.innerHeight - 50)),
  });

  /** Paneel slepen aan de kop; een klik zonder verslepen blijft in-/uitklappen. */
  function onPanelPointerDown(e) {
    const header = e.target.closest('header');
    if (!header || e.button > 0) return;
    const panel = header.closest('.panel');
    const rect = panel.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;

    const move = (ev) => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      dragging = true;
      panelPos = clampPos({ left: rect.left + ev.clientX - startX, top: rect.top + ev.clientY - startY });
      panel.style.left = `${panelPos.left}px`;
      panel.style.top = `${panelPos.top}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      ev.preventDefault();
    };
    const up = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      if (dragging) {
        suppressToggleUntil = Date.now() + 250;
        chrome.storage.local.set({ panelPos });
        check(true);
      }
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
  }

  window.addEventListener('resize', () => {
    if (!panelPos) return;
    panelPos = clampPos(panelPos);
    check(true);
  });

  function getShadow() {
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.attachShadow({ mode: 'open' });
      host.shadowRoot.addEventListener('click', onPanelClick);
      host.shadowRoot.addEventListener('pointerdown', onPanelPointerDown);
      document.documentElement.appendChild(host);
    }
    return host.shadowRoot;
  }

  function onPanelClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'robot') {
      if (Date.now() < suppressToggleUntil) return;
      onRobotClick();
      return;
    }
    if (action === 'toggle') {
      if (Date.now() < suppressToggleUntil) return;
      collapsed = !collapsed;
      chrome.storage.local.set({ panelCollapsed: collapsed });
    } else if (action === 'override') {
      pageOverrides().add(btn.dataset.key);
    } else if (action === 'resetpos') {
      panelPos = null;
      chrome.storage.local.set({ panelPos: null });
    } else if (action === 'reset') {
      pageOverrides().clear();
    } else if (action === 'always') {
      alwaysOpen = !alwaysOpen;
    } else if (action === 'refresh') {
      btn.classList.add('spin');
      loadData(true).then(() => check(true));
      return;
    } else if (action === 'options') {
      chrome.runtime.sendMessage({ type: 'openOptions' });
      return;
    } else if (action === 'add-catalog') {
      e.preventDefault();
      // Na het bijwerken van de extensie draait deze pagina nog met de oude versie: dan faalt het
      // bericht. Zeg dat duidelijk in plaats van stil niets te doen.
      const verouderd = () => { btn.textContent = 'Herlaad deze pagina (F5): de extensie is bijgewerkt.'; };
      const label = btn.textContent;
      btn.textContent = 'Namen opzoeken…';
      const codes = (btn.dataset.codes || '').split(',').filter(Boolean);
      resolveNames(codes, lastRows || [])
        .catch(() => new Map(codes.map((c) => [c, ''])))
        .then((names) => {
          btn.textContent = label;
          try {
            chrome.runtime.sendMessage({ type: 'openAdd', hash: hashFromNames(names) }, () => {
              if (chrome.runtime.lastError) verouderd();
            });
          } catch {
            verouderd();
          }
        });
      return;
    }
    check(true);
  }

  /* ----------------------------- Robot-trucjes ----------------------------- */

  const TRICKS = ['wink', 'spin', 'nod', 'shake', 'dance', 'hearts', 'hop'];
  const TRICK_MS = { wink: 900, hop: 800, spin: 1100, nod: 1100, shake: 900, dance: 1700, hearts: 1900, cheer: 1200, dizzy: 1900 };
  const SLEEP_AFTER_MS = 60 * 1000;
  let botAsleep = false;
  let lastIssues = null;
  let lastTrick = '';
  let trickTimer = null;
  let clickTimes = [];

  function botEl() {
    return document.getElementById(HOST_ID)?.shadowRoot?.querySelector('.bot') || null;
  }

  function playTrick(name) {
    const bot = botEl();
    if (!bot || REDUCED_MOTION) return;
    [...bot.classList].filter((c) => c.startsWith('a-')).forEach((c) => bot.classList.remove(c));
    void bot.getBoundingClientRect(); // animatie opnieuw laten starten
    bot.classList.add(`a-${name}`);
    clearTimeout(trickTimer);
    trickTimer = setTimeout(() => bot.classList.remove(`a-${name}`), TRICK_MS[name] || 1000);
  }

  /** Klik: een willekeurig trucje (nooit twee keer hetzelfde); snel achter elkaar klikken maakt hem duizelig. */
  function onRobotClick() {
    if (botAsleep) { wakeBot(); return; }
    const now = Date.now();
    clickTimes = clickTimes.filter((t) => now - t < 3000).concat(now);
    if (clickTimes.length >= 5) {
      clickTimes = [];
      playTrick('dizzy');
      return;
    }
    const options = TRICKS.filter((t) => t !== lastTrick);
    lastTrick = options[Math.floor(Math.random() * options.length)];
    playTrick(lastTrick);
  }

  function wakeBot() {
    if (!botAsleep) return;
    botAsleep = false;
    botEl()?.classList.remove('asleep');
    playTrick('hop');
  }

  // Na een minuut zonder muisbeweging valt hij in slaap; een beweging wekt hem.
  setInterval(() => {
    const bot = botEl();
    if (REDUCED_MOTION || !bot || botAsleep || bot.classList.contains('sleepy')) return;
    if (Date.now() - lastMoveAt > SLEEP_AFTER_MS) {
      botAsleep = true;
      bot.classList.add('asleep');
    }
  }, 5000);

  // Af en toe vanzelf een klein trucje, enkel als alles in orde is en hij wakker is.
  (function idleTricks() {
    setTimeout(() => {
      const bot = botEl();
      if (!REDUCED_MOTION && bot && !botAsleep && bot.classList.contains('ok')) {
        playTrick(['hop', 'nod', 'wink'][Math.floor(Math.random() * 3)]);
      }
      idleTricks();
    }, 25000 + Math.random() * 25000);
  })();

  /** Reageert op een verandering: alles opgelost = feest; er komt iets bij = hoofdschudden. */
  function reactToIssues(issues) {
    const prev = lastIssues;
    lastIssues = issues;
    if (prev === null || botAsleep) return;
    if (issues === 0 && prev > 0) playTrick('cheer');
    else if (issues > prev) playTrick('shake');
  }

  /* ------------------------- Robotje volgt de muis ------------------------- */

  const REDUCED_MOTION = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const FOLLOW_MS = 2500; // zo lang na de laatste muisbeweging blijft hij kijken
  let pointer = null;
  let lastMoveAt = Date.now();
  let followFrame = 0;
  let followTimer = null;

  /** Zet de pupillen richting de muis; elk oog kijkt vanuit zijn eigen plek (dichtbij = ogen kijken net scheel naar elkaar). */
  function lookAtPointer() {
    const bot = document.getElementById(HOST_ID)?.shadowRoot?.querySelector('.bot');
    if (!bot || !pointer || bot.classList.contains('sleepy')) return;
    const r = bot.getBoundingClientRect();
    const eye = (cx, cy) => {
      const ex = r.left + (r.width * cx) / 32;
      const ey = r.top + (r.height * cy) / 28;
      const dx = pointer.x - ex;
      const dy = pointer.y - ey;
      const dist = Math.hypot(dx, dy) || 1;
      const reach = 1.8 * Math.min(1, dist / 90); // max. uitslag in tekeneenheden
      return [(dx / dist) * reach, (dy / dist) * reach];
    };
    const [lx, ly] = eye(11, 14);
    const [rx, ry] = eye(21, 14);
    bot.style.setProperty('--lx', `${lx.toFixed(2)}px`);
    bot.style.setProperty('--ly', `${ly.toFixed(2)}px`);
    bot.style.setProperty('--rx', `${rx.toFixed(2)}px`);
    bot.style.setProperty('--ry', `${ry.toFixed(2)}px`);
    bot.classList.add('follow');
  }

  function stopFollowing() {
    const bot = document.getElementById(HOST_ID)?.shadowRoot?.querySelector('.bot');
    if (!bot) return;
    ['--lx', '--ly', '--rx', '--ry'].forEach((v) => bot.style.setProperty(v, '0px'));
    setTimeout(() => bot.classList.remove('follow'), 300); // pupillen glijden eerst terug naar het midden
  }

  function onPointerMove(e) {
    pointer = { x: e.clientX, y: e.clientY };
    lastMoveAt = Date.now();
    if (botAsleep) wakeBot();
    if (!followFrame) {
      followFrame = requestAnimationFrame(() => {
        followFrame = 0;
        lookAtPointer();
      });
    }
    clearTimeout(followTimer);
    followTimer = setTimeout(stopFollowing, FOLLOW_MS);
  }

  if (!REDUCED_MOTION) window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });

  function render(report, rows, mode) {
    lastRows = rows;
    const root = getShadow();
    const gaps = report.rules.filter((r) => r.triggered && r.missingCount > 0);
    const missingRuleItems = gaps.reduce((n, r) => n + r.missingCount, 0);
    const missingAlways = report.always.filter((a) => !a.present);
    const issues = missingRuleItems + missingAlways.length;
    const unknownQty = rows.filter((r) => !r.qtyKnown).length;
    const overrideCount = pageOverrides().size;

    const ruleHtml = gaps.length
      ? gaps.map((r) => `
          <div class="rule">
            <div class="why">Omdat er ${r.triggerLabels.map(esc).join(' + ')} op staat:</div>
            ${r.requires.filter((x) => !x.present).map((x) => `
              <div class="item">
                <span class="dot red"></span>
                <span class="label">${esc(x.label)}${x.detail ? ` <em>(${esc(x.detail)})</em>` : ''}</span>
                <button data-action="override" data-key="${esc(x.itemKey)}" title="Markeer als toch in orde voor deze offerte">ok</button>
              </div>`).join('')}
          </div>`).join('')
      : `<div class="ok">✓ Geen ontbrekend materiaal volgens de regels</div>`;

    const alwaysHtml = mode === 'equipment' && settings.showAlways && report.always.length
      ? `<button class="section" data-action="always">${alwaysOpen ? '▾' : '▸'} Altijd nodig: ${report.stats.alwaysPresent}/${report.stats.alwaysTotal}</button>
         ${alwaysOpen ? missingAlways.map((a) => `
            <div class="item">
              <span class="dot orange"></span>
              <span class="label">${esc(a.label)}${a.detail ? ` <em>(${esc(a.detail)})</em>` : ''}</span>
              <button data-action="override" data-key="${esc(a.itemKey)}">ok</button>
            </div>`).join('') || '<div class="ok small">✓ Alles aanwezig</div>' : ''}`
      : '';

    // Het robotje in de balk: blij / alert (ontbrekend materiaal) / slaperig (geen verbinding)
    const botState = data.source === 'seed' || data.stale ? 'sleepy' : issues ? 'alert' : 'ok';
    const botTitle = { ok: 'Alles in orde', alert: 'Er ontbreekt iets', sleepy: 'Geen verbinding met de gedeelde regels' }[botState];
    const robotHtml = settings.showRobot ? `
      <span class="bot-wrap" data-action="robot" title="${botTitle} · klik voor een trucje">
        <svg class="bot ${botState}${botAsleep && botState !== 'sleepy' ? ' asleep' : ''}" width="30" height="26" viewBox="0 0 32 28" aria-hidden="true">
          <defs>
            <clipPath id="avdc-cl"><circle cx="11" cy="14" r="4.6"/></clipPath>
            <clipPath id="avdc-cr"><circle cx="21" cy="14" r="4.6"/></clipPath>
          </defs>
          <g class="bob"><g class="tilt">
            <g class="antenna">
              <line x1="16" y1="6.4" x2="16" y2="3.2" stroke="#e9fdff" stroke-width="1.2" stroke-linecap="round"/>
              <circle class="ball" cx="16" cy="2.3" r="1.8"/>
              <circle cx="15.4" cy="1.7" r=".55" fill="#fff" opacity=".85"/>
            </g>
            <circle cx="3.1" cy="14.6" r="2.1" fill="#c9dde2" stroke="#01171c" stroke-width=".9"/>
            <circle cx="28.9" cy="14.6" r="2.1" fill="#c9dde2" stroke="#01171c" stroke-width=".9"/>
            <rect x="3.6" y="5.8" width="24.8" height="19" rx="9" fill="#e9fdff" stroke="#01171c" stroke-width="1.2"/>
            <g class="eyewrap"><g class="eye eye-l">
              <circle cx="11" cy="14" r="4.6" fill="#fff" stroke="#01171c" stroke-width=".9"/>
              <g clip-path="url(#avdc-cl)"><g class="pupil"><circle cx="11" cy="14" r="2.8" fill="#01171c"/>
                <circle cx="9.9" cy="12.8" r=".95" fill="#fff"/><circle cx="12.1" cy="15.2" r=".45" fill="#fff" opacity=".8"/></g></g>
            </g></g>
            <g class="eyewrap"><g class="eye eye-r">
              <circle cx="21" cy="14" r="4.6" fill="#fff" stroke="#01171c" stroke-width=".9"/>
              <g clip-path="url(#avdc-cr)"><g class="pupil"><circle cx="21" cy="14" r="2.8" fill="#01171c"/>
                <circle cx="19.9" cy="12.8" r=".95" fill="#fff"/><circle cx="22.1" cy="15.2" r=".45" fill="#fff" opacity=".8"/></g></g>
            </g></g>
            <g transform="translate(11 14)"><path class="heart" d="M0 2.1 C-4 -.7 -2.4 -3.4 0 -1.6 C2.4 -3.4 4 -.7 0 2.1Z"/></g>
            <g transform="translate(21 14)"><path class="heart" d="M0 2.1 C-4 -.7 -2.4 -3.4 0 -1.6 C2.4 -3.4 4 -.7 0 2.1Z"/></g>
            <path class="m-ok" d="M12.9 20.2 Q16 23.4 19.1 20.2" fill="none" stroke="#01171c" stroke-width="1.1" stroke-linecap="round"/>
            <ellipse class="m-alert" cx="16" cy="21.6" rx="1.3" ry="1.7" fill="#01171c"/>
            <path class="m-sleepy" d="M14.2 21.2 H17.8" fill="none" stroke="#01171c" stroke-width="1.1" stroke-linecap="round"/>
          </g></g>
          <g transform="translate(3 4)"><path class="spark sp1" d="M0 -1.8 V1.8 M-1.8 0 H1.8"/></g>
          <g transform="translate(29 3)"><path class="spark sp2" d="M0 -1.8 V1.8 M-1.8 0 H1.8"/></g>
          <g transform="translate(30 12)"><path class="spark sp3" d="M0 -1.4 V1.4 M-1.4 0 H1.4"/></g>
          <text class="zzz z1" x="24" y="6" font-size="6" font-weight="700">z</text>
          <text class="zzz z2" x="28" y="2" font-size="4.5" font-weight="700">z</text>
        </svg>
      </span>` : '';

    const when = data.fetchedAt ? new Date(data.fetchedAt).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' }) : '';
    const sourceNote = data.source === 'seed'
      ? '<div class="warn">Geen verbinding met de gedeelde regels – enkel de ingebouwde catalogus.</div>'
      : data.stale ? `<div class="warn">Regels van ${when} (vernieuwen mislukt).</div>` : '';

    root.innerHTML = `
      <style>
        :host { all: initial; }
        .panel { position: fixed; ${panelPos ? `left: ${clampPos(panelPos).left}px; top: ${clampPos(panelPos).top}px;` : 'right: 16px; bottom: 16px;'} z-index: 2147483647; width: 340px; max-height: 70vh;
          display: flex; flex-direction: column; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          color: #1d2b2f; background: #fff; border-radius: 10px; box-shadow: 0 6px 24px rgba(0,0,0,.18); overflow: hidden; }
        .panel.collapsed { width: auto; }
        header { display: flex; align-items: center; gap: 8px; padding: ${settings.showRobot ? '5px' : '9px'} 12px; background: #037c84; color: #fff; cursor: grab; touch-action: none; user-select: none; border: 0; font: inherit; text-align: left; }
        header strong { flex: 1; font-weight: 600; }
        .badge { min-width: 20px; padding: 1px 7px; border-radius: 10px; font-weight: 700; text-align: center; }
        .badge.bad { background: #e5484d; } .badge.good { background: #2fb36d; }
        .body { overflow-y: auto; padding: 10px 12px; }
        .meta { color: #5b6b70; font-size: 12px; margin-bottom: 8px; }
        .rule { margin-bottom: 10px; }
        .why { font-size: 12px; color: #5b6b70; margin-bottom: 3px; }
        .item { display: flex; align-items: flex-start; gap: 7px; padding: 3px 0; }
        .label { flex: 1; } em { color: #c2410c; font-style: normal; font-size: 12px; }
        .dot { width: 8px; height: 8px; border-radius: 50%; margin-top: 5px; flex: none; }
        .dot.red { background: #e5484d; } .dot.orange { background: #f59e0b; }
        .ok { color: #1f8a52; font-weight: 600; margin: 4px 0 10px; } .ok.small { font-weight: 400; margin: 2px 0 6px 14px; }
        .warn a { color: #8a4b00; font-weight: 600; }
        .warn { background: #fff4e5; color: #8a4b00; padding: 6px 8px; border-radius: 6px; font-size: 12px; margin-bottom: 8px; }
        button { font: inherit; cursor: pointer; }
        .item button { border: 1px solid #c9d4d6; background: #fff; border-radius: 5px; padding: 0 7px; font-size: 11px; color: #37474b; }
        .item button:hover { background: #eef5f6; }
        .section { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 6px 0; font-weight: 600; color: #1d2b2f; border-top: 1px solid #e6ecee; }
        footer { display: flex; gap: 12px; padding: 7px 12px; border-top: 1px solid #e6ecee; font-size: 12px; }
        footer button { border: 0; background: none; color: #037c84; padding: 0; }
        .ico { display: flex; border: 0; background: none; color: #fff; padding: 4px; border-radius: 6px; opacity: .85; cursor: pointer; }
        .ico:hover { background: rgba(255,255,255,.18); opacity: 1; }
        .ico svg { width: 16px; height: 16px; display: block; }
        .ico.spin svg { animation: rot .8s linear infinite; }
        @keyframes rot { to { transform: rotate(360deg); } }

        /* robotje */
        .bot-wrap { display: flex; cursor: pointer; }
        .bot { display: block; overflow: visible; }
        .bob { animation: bob 3.4s ease-in-out infinite; }
        .tilt { transform-origin: 16px 25px; animation: tilt 8s ease-in-out infinite; }
        .antenna { transform-origin: 16px 6.4px; animation: wob 2.4s ease-in-out infinite alternate; }
        .ball { fill: #f5a524; }
        .eyewrap { transform-box: fill-box; transform-origin: center; transition: transform .25s ease; }
        .eye { transform-box: fill-box; transform-origin: center; animation: blink 5.6s infinite; }
        .pupil { transform-box: fill-box; transform-origin: center; animation: look 10s ease-in-out infinite; transition: scale .25s ease; }
        .m-alert, .m-sleepy { display: none; }
        /* volgt de muis: de rondkijk-animatie pauzeert en de pupillen glijden naar de muis */
        .follow .pupil { animation: none; transition: transform .12s ease-out; }
        .follow .eye-l .pupil { transform: translate(var(--lx, 0px), var(--ly, 0px)); }
        .follow .eye-r .pupil { transform: translate(var(--rx, 0px), var(--ry, 0px)); }
        /* alert: grote ogen met kleine pupillen, "oh!"-mondje, rood knipperend antennebolletje */
        .alert .eyewrap { transform: scale(1.12); }
        .alert .pupil { animation: none; scale: .8; }
        .alert .m-ok { display: none; } .alert .m-alert { display: block; }
        .alert .ball { animation: alarm .8s steps(1) infinite; }
        .alert .antenna { animation-duration: 1s; }
        /* slaperig: halfdichte ogen, vlakke mond, grijs bolletje */
        .sleepy .eye { animation: none; transform: scaleY(.45); }
        .sleepy .pupil { animation: none; transform: translateY(1.2px); }
        .sleepy .m-ok { display: none; } .sleepy .m-sleepy { display: block; }
        .sleepy .ball { fill: #9fb8bf; } .sleepy .antenna { animation: none; transform: rotate(-12deg); }
        .sleepy .bob { animation-duration: 6s; }
        /* trucjes (klik, of vanzelf): elk trucje is een klasse a-... op de svg */
        .heart, .spark, .zzz { opacity: 0; transform-box: fill-box; transform-origin: center; }
        .heart { fill: #e5484d; }
        .spark { stroke: #f5a524; stroke-width: 1; stroke-linecap: round; fill: none; }
        .zzz { fill: #e9fdff; }
        .a-wink .eye-r { animation: wink .8s ease-in-out 1; }
        .a-wink .antenna { animation: wave .8s ease-in-out 1; }
        .a-wink .bob { animation: jump .8s ease-out 1; }
        .a-hop .bob { animation: jump .7s ease-out 1; }
        .a-spin .tilt { transform-origin: 16px 15px; animation: spin 1s ease-in-out 1; }
        .a-nod .tilt { animation: nod 1s ease-in-out 1; }
        .a-shake .tilt { transform-origin: 16px 25px; animation: shake .8s ease-in-out 1; }
        .a-shake .pupil { animation: none; scale: .75; }
        .a-dance .tilt { transform-origin: 16px 25px; animation: dance 1.6s ease-in-out 1; }
        .a-dance .bob { animation: danceb .8s ease-in-out 2; }
        .a-dance .antenna { animation-duration: .4s; }
        .a-hearts .pupil { opacity: 0; }
        .a-hearts .heart { animation: heart .9s ease-in-out 2; }
        .a-cheer .bob { animation: cheer 1.1s ease-out 1; }
        .a-cheer .ball { fill: #ffd34d; }
        .a-cheer .antenna { animation: wave .55s ease-in-out 2; }
        .a-cheer .spark { animation: spark 1.1s ease-out 1; }
        .a-cheer .sp2 { animation-delay: .12s; } .a-cheer .sp3 { animation-delay: .24s; }
        .a-dizzy .tilt { transform-origin: 16px 25px; animation: dizzy 1.8s ease-in-out 1; }
        .a-dizzy .pupil { animation: swirl .5s linear 4; }
        /* slapen na een minuut stilte: ogen dicht, zzz */
        .asleep .eye { animation: none; transform: scaleY(.1); }
        .asleep .pupil { animation: none; }
        .asleep .m-ok { display: none; } .asleep .m-sleepy { display: block; }
        .asleep .antenna { animation: none; transform: rotate(-14deg); }
        .asleep .bob { animation-duration: 6s; }
        .asleep .z1 { animation: zzz 3s ease-out infinite; }
        .asleep .z2 { animation: zzz 3s ease-out 1.5s infinite; }
        @keyframes spin { 0%,100% { transform: scaleX(1); } 25%,75% { transform: scaleX(0); } 50% { transform: scaleX(-1); } }
        @keyframes nod { 0%,50%,100% { transform: translateY(0); } 20%,70% { transform: translateY(1.6px) scaleY(.94); } }
        @keyframes shake { 0%,100% { transform: rotate(0); } 15% { transform: rotate(-7deg) translateX(-.6px); } 45% { transform: rotate(7deg) translateX(.6px); } 75% { transform: rotate(-5deg); } }
        @keyframes dance { 0%,100% { transform: rotate(0); } 12% { transform: rotate(-11deg); } 37% { transform: rotate(11deg); } 62% { transform: rotate(-11deg); } 87% { transform: rotate(9deg); } }
        @keyframes danceb { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-1.8px); } }
        @keyframes heart { 0%,100% { opacity: 0; transform: scale(.4); } 25%,60% { opacity: 1; transform: scale(1.15); } 42% { transform: scale(.9); } }
        @keyframes cheer { 0%,100% { transform: translateY(0); } 25% { transform: translateY(-4px); } 50% { transform: translateY(0); } 70% { transform: translateY(-2px); } }
        @keyframes spark { 0% { opacity: 0; transform: scale(.3) rotate(0); } 30% { opacity: 1; transform: scale(1.3) rotate(45deg); } 100% { opacity: 0; transform: scale(.6) rotate(90deg); } }
        @keyframes dizzy { 0%,100% { transform: rotate(0); } 20% { transform: rotate(-9deg); } 40% { transform: rotate(8deg); } 60% { transform: rotate(-6deg); } 80% { transform: rotate(4deg); } }
        @keyframes swirl { 0% { transform: translate(1.5px,0); } 25% { transform: translate(0,1.5px); } 50% { transform: translate(-1.5px,0); } 75% { transform: translate(0,-1.5px); } 100% { transform: translate(1.5px,0); } }
        @keyframes zzz { 0% { opacity: 0; transform: translate(0,2px) scale(.7); } 30% { opacity: .95; } 100% { opacity: 0; transform: translate(3px,-5px) scale(1.2); } }
        @keyframes bob { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-.7px); } }
        @keyframes tilt { 0%,100% { transform: rotate(0); } 30% { transform: rotate(-5deg); } 65% { transform: rotate(4deg); } }
        @keyframes wob { from { transform: rotate(-9deg); } to { transform: rotate(9deg); } }
        @keyframes blink {
          0%,40%,46%,78%,100% { transform: scaleY(1); } 43% { transform: scaleY(.07); }
          80%,83% { transform: scaleY(.07); } 85% { transform: scaleY(1); }
        }
        @keyframes look {
          0%,6% { transform: translate(0,0); } 14%,26% { transform: translate(-1.8px,.2px); }
          34%,44% { transform: translate(-1.2px,-1.7px); } 52%,64% { transform: translate(1.8px,-.3px); }
          72%,80% { transform: translate(1.3px,1.6px); } 90%,100% { transform: translate(0,0); }
        }
        @keyframes alarm { 0%,100% { fill: #e5484d; } 50% { fill: #ffd6d6; } }
        @keyframes wink { 0%,100% { transform: scaleY(1); } 25%,70% { transform: scaleY(.07); } }
        @keyframes wave { 0%,100% { transform: rotate(0); } 20% { transform: rotate(-28deg); } 45% { transform: rotate(26deg); } 70% { transform: rotate(-18deg); } }
        @keyframes jump { 0%,100% { transform: translateY(0); } 30% { transform: translateY(-2.4px); } 55% { transform: translateY(0); } 75% { transform: translateY(-.8px); } }
        @media (prefers-reduced-motion: reduce) {
          .bob, .tilt, .antenna, .eye, .pupil, .ball, .zzz, .heart, .spark, .bot[class*=" a-"] * { animation: none !important; }
        }
      </style>
      <div class="panel ${collapsed ? 'collapsed' : ''}">
        <header data-action="toggle" title="${collapsed ? 'Openen' : 'Inklappen'} · sleep om te verplaatsen">
          ${robotHtml}
          <strong>AV Double Check</strong>
          ${collapsed ? '' : `<button class="ico" data-action="refresh" title="Regels vernieuwen${when ? ` · laatst om ${esc(when)}` : ''}" aria-label="Regels vernieuwen"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg></button><button class="ico" data-action="options" title="Instellingen" aria-label="Instellingen"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>`}
          <span class="badge ${issues ? 'bad' : 'good'}">${issues || '✓'}</span>
          <span>${collapsed ? '▴' : '▾'}</span>
        </header>
        ${collapsed ? '' : `
          <div class="body">
            ${sourceNote}
            <div class="meta">${mode === 'equipment' ? 'Equipment: regels + altijd nodig' : 'Quote: enkel de regels'}<br>${report.stats.foundProductsCount} producten herkend · ${report.stats.rulesTriggered} regel(s) actief${unknownQty ? ` · ${unknownQty} zonder leesbaar aantal` : ''}</div>
            ${report.unmatchedCodes.length ? `<div class="warn">Niet in de catalogus: ${report.unmatchedCodes.map(esc).join(', ')}<br><a href="#" data-action="add-catalog" data-codes="${esc(report.unmatchedCodes.slice(0, 20).join(','))}" data-hash="${esc(addToCatalogHash(report.unmatchedCodes, rows))}">Toevoegen aan de catalogus ›</a></div>` : ''}
            ${ruleHtml}
            ${alwaysHtml}
          </div>
          ${overrideCount || panelPos ? `<footer>
            ${overrideCount ? `<button data-action="reset">Herstel ${overrideCount}× ok</button>` : ''}
            ${panelPos ? '<button data-action="resetpos">Plek herstellen</button>' : ''}
          </footer>` : ''}`}
      </div>`;
    if (pointer && Date.now() - lastMoveAt < FOLLOW_MS) lookAtPointer();
    reactToIssues(issues);
  }

  /* ------------------------------ Opstarten ------------------------------ */

  await loadSettings();
  await loadData();

  // Typen in velden geeft geen DOM-mutatie, dus ook op input/change letten.
  document.addEventListener('input', scheduleCheck, true);
  document.addEventListener('change', scheduleCheck, true);
  new MutationObserver((mutations) => {
    const host = document.getElementById(HOST_ID);
    if (mutations.every((m) => host && (m.target === host || host.contains(m.target)))) return;
    scheduleCheck();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  setInterval(() => loadData().then(scheduleCheck), 10 * 60 * 1000);
  check(true);
})();
