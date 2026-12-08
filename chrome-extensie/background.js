// Achtergrondscript: haalt de gedeelde AV Double Check-data (catalogus,
// "altijd nodig", regels) op uit Firestore via de REST-API, met dezelfde
// stille anonieme login als de webapp. Geen Firebase SDK nodig (Chrome-
// extensies mogen geen code van een CDN laden).
import { firebaseConfig } from './firebaseConfig.js';
import { seedProducts } from './seedProducts.js';

// Zelfde database-naam als in src/firebase.js ("default", zonder haakjes).
const DATABASE_ID = 'default';
const BASE = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${DATABASE_ID}/documents`;
const CACHE_TTL_MS = 10 * 60 * 1000;
const KEY = firebaseConfig.apiKey;

async function saveAuth(idToken, refreshToken, expiresInSec) {
  const auth = { idToken, refreshToken, expiresAt: Date.now() + Number(expiresInSec) * 1000 };
  await chrome.storage.local.set({ auth });
  return idToken;
}

/** Geldig ID-token; hergebruikt de bestaande anonieme sessie waar mogelijk. */
async function getIdToken() {
  const { auth } = await chrome.storage.local.get('auth');
  if (auth && auth.expiresAt > Date.now() + 60_000) return auth.idToken;

  if (auth?.refreshToken) {
    const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(auth.refreshToken)}`,
    });
    if (res.ok) {
      const j = await res.json();
      return saveAuth(j.id_token, j.refresh_token, j.expires_in);
    }
  }

  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  if (!res.ok) throw new Error(`Anonieme Firebase-login mislukt (HTTP ${res.status})`);
  const j = await res.json();
  return saveAuth(j.idToken, j.refreshToken, j.expiresIn);
}

/** Firestore REST-waarde -> gewone JS-waarde. */
export function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('referenceValue' in v) return v.referenceValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null;
}

export function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = decodeValue(v);
  return out;
}

// Let op: de REST-lijstfunctie (documents.list) wordt door de Firestore-regels
// geweigerd (HTTP 403), ook al mag je documenten wel lezen. runQuery is
// dezelfde aanroep als die van de webapp en werkt wel.
async function listCollection(name, token) {
  const res = await fetch(`${BASE}:runQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: name }] } }),
  });
  if (!res.ok) throw new Error(`Firestore "${name}" ophalen mislukt (HTTP ${res.status})`);
  const rows = await res.json();
  return rows
    .filter((r) => r.document)
    .map((r) => ({ id: r.document.name.split('/').pop(), ...decodeFields(r.document.fields) }));
}

const byCreatedAt = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''));

async function loadData(force = false) {
  const { data: cached } = await chrome.storage.local.get('data');
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;

  try {
    const token = await getIdToken();
    const [products, alwaysRequired, rules] = await Promise.all([
      listCollection('products', token),
      listCollection('alwaysRequired', token),
      listCollection('rules', token),
    ]);
    const data = {
      products: products.length ? products : seedProducts,
      alwaysRequired: alwaysRequired.sort(byCreatedAt),
      rules: rules.sort(byCreatedAt),
      fetchedAt: Date.now(),
      source: 'firebase',
    };
    await chrome.storage.local.set({ data });
    return data;
  } catch (err) {
    if (cached) return { ...cached, stale: true, error: err.message };
    return { products: seedProducts, alwaysRequired: [], rules: [], fetchedAt: Date.now(), source: 'seed', error: err.message };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getData') {
    loadData(!!msg.force).then(sendResponse, (err) => sendResponse({ error: err.message }));
    return true; // antwoord komt asynchroon
  }
  if (msg?.type === 'openOptions') {
    chrome.runtime.openOptionsPage();
  }
  return false;
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
