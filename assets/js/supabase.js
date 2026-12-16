import { clearMaxAIConnection } from './max-ai-connection.js';
import {
  getAllProperties,
  getActivePropertyId,
  setActivePropertyId,
  getActivePropertyConfig,
  savePropertyConfig,
  addPropertyConfig,
  saveAllProperties,
  initPropertyUI,
} from './config.js';
import { annotateCleanerCleans, prepareCleanerCache, localDateStr } from './utils.js';
/* ═══════════════════════════════════════════════════════════════════════════
   STAYOPS — Supabase Integration Layer v2
   Tables: host_config, properties, cleaners, cleaning_jobs,
           cleans, notes, expenses, inventory
   ═══════════════════════════════════════════════════════════════════════════ */

const SUPABASE_URL      = 'https://nbeuyypgiipptxlqnhel.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5iZXV5eXBnaWlwcHR4bHFuaGVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQwMDg0MDEsImV4cCI6MjA4OTU4NDQwMX0.TfsTKhDDMiOptoMCRXD149KC4pYGvuFM2px9_auwDG0';

const SUPABASE_PROJECT_REF = (() => {
  try {
    return new URL(SUPABASE_URL).hostname.split('.')[0];
  } catch (_) {
    return 'nbeuyypgiipptxlqnhel';
  }
})();

function isRecoverableSessionError(error) {
  if (!error) return false;
  const msg = String(error.message || error || '');
  return (
    msg.includes('Refresh Token') ||
    msg.includes('Invalid') ||
    error.status === 400 ||
    error.status === 401
  );
}

export function handleAuthFailure() {
  clearMaxAIConnection();
  console.warn('[StayOps] Auth failure — clearing stale session, showing login');

  const keysToRemove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('sb-')) keysToRemove.push(key);
  }
  keysToRemove.forEach((k) => localStorage.removeItem(k));

  sessionStorage.clear();

  window._supabaseUser = null;

  showLoginScreen();
  hideLoadingScreen();
}

// ── INIT ──────────────────────────────────────────────────────────────────────
(function initSupabase() {
  if (!window.supabase) {
    console.error('[StayOps] Supabase SDK not loaded');
    return;
  }
  window._sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  console.log('[StayOps] Supabase client ready');

  window._sb.auth.onAuthStateChange((event, session) => {
    if (event === 'TOKEN_REFRESHED' && !session) {
      console.warn('[StayOps] Token refresh failed — clearing session');
      localStorage.removeItem('sb-' + SUPABASE_PROJECT_REF + '-auth-token');
      handleAuthFailure();
    }
    if (event === 'SIGNED_OUT') {
      clearMaxAIConnection();
      if (typeof showLoginScreen === 'function') showLoginScreen();
    }
  });
})();


// ── AUTH ──────────────────────────────────────────────────────────────────────

async function supabaseSignIn(email, password) {
  if (!window._sb) return { data: null, error: 'Supabase not ready' };
  try {
    const { data, error } = await window._sb.auth.signInWithPassword({ email, password });
    if (!error && data && data.user) window._supabaseUser = data.user;
    return { data, error };
  } catch (e) {
    return { data: null, error: e.message };
  }
}

async function supabaseSignInWithMagicLink(email) {
  if (!window._sb) return { error: 'Supabase not ready' };
  try {
    const { error } = await window._sb.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: window.location.origin }
    });
    return { error };
  } catch (e) {
    return { error: e.message };
  }
}

async function supabaseSignUp(email, password) {
  if (!window._sb) return { data: null, error: 'Supabase not ready' };
  try {
    const { data, error } = await window._sb.auth.signUp({ email, password });
    return { data, error };
  } catch (e) {
    return { data: null, error: e.message };
  }
}

async function supabaseSignOut() {
  clearMaxAIConnection();
  if (!window._sb) return;
  await window._sb.auth.signOut();
  window._supabaseUser = null;
}

export async function detectUserRole() {
  if (!window._sb) return null;
  const user = await getCurrentSupabaseUser();
  if (!user) return null;

  const { data: roles } = await window._sb
    .from('user_roles')
    .select('role')
    .eq('auth_user_id', user.id);

  if (roles?.some((r) => r.role === 'host')) return 'host';
  if (roles?.some((r) => r.role === 'cleaner')) return 'cleaner';
  return 'unlinked';
}

// ── Cleaner offline cache ───────────────────────────────────────────────────
// The last good dashboard payload per auth user, so the day plan (and today's
// lockbox codes) still render in a basement with no signal. Keyed by auth user
// id so one cleaner never sees another's plan on a shared phone. Writes are
// non-fatal; reads happen only when the live load fails (showCleanerApp).
const CLEANER_CACHE_PREFIX = 'stayops-cleaner-cache:';

function writeCleanerCache(userId, data) {
  try {
    const prepared = prepareCleanerCache(data, localDateStr(new Date()));
    if (prepared) localStorage.setItem(CLEANER_CACHE_PREFIX + userId, JSON.stringify(prepared));
  } catch (e) {
    console.warn('[StayOps] cleaner cache write failed:', e && e.message);
  }
}

function readCleanerCache(userId) {
  try {
    const raw = localStorage.getItem(CLEANER_CACHE_PREFIX + userId);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && parsed.data ? parsed : null;
  } catch (_e) {
    return null;
  }
}

export function clearCleanerCache() {
  try {
    Object.keys(localStorage)
      .filter(k => k.startsWith(CLEANER_CACHE_PREFIX))
      .forEach(k => localStorage.removeItem(k));
  } catch (_e) { /* ignore */ }
}
globalThis.clearCleanerCache = clearCleanerCache;

/** The signed-in user's id without a network round-trip (getSession reads local storage). */
async function offlineUserId() {
  if (window._supabaseUser && window._supabaseUser.id) return window._supabaseUser.id;
  try {
    const { data } = await window._sb.auth.getSession();
    return data && data.session && data.session.user ? data.session.user.id : null;
  } catch (_e) {
    return null;
  }
}

export async function loadCleanerDashboard() {
  if (!window._sb) return null;
  const user = await getCurrentSupabaseUser();
  if (!user) return null;

  // Every cleaner row linked to this login. A cleaner who works for two hosts
  // has one row per host (same auth_user_id): the first row is the "primary"
  // record for name/contact, while cleans, days off and hosts span all rows.
  // (The old .single() here threw on the second host's row.)
  const { data: cleanerRows } = await window._sb
    .from('cleaners')
    .select('id, name, email, phone, user_id')
    .eq('auth_user_id', user.id)
    .order('created_at', { ascending: true });
  let cleanerRecords = Array.isArray(cleanerRows) ? cleanerRows : [];

  // Fallback: match by email (for hosts who are also cleaners but haven't linked auth_user_id)
  if (!cleanerRecords.length && user.email) {
    const { data: byEmail } = await window._sb
      .from('cleaners')
      .select('id, name, email, phone, user_id')
      .eq('email', user.email);
    if (byEmail && byEmail.length) {
      cleanerRecords = byEmail;
      // Backfill auth_user_id so future lookups work natively
      window._sb.from('cleaners').update({ auth_user_id: user.id, updated_at: new Date().toISOString() }).in('id', byEmail.map(r => r.id)).then(() => {
        console.log('[StayOps] Linked', byEmail.length, 'cleaner record(s) to auth user via email match');
      }).catch(() => {});
    }
  }

  if (!cleanerRecords.length) return null;
  const cleanerRecord = cleanerRecords[0];
  const cleanerIds = cleanerRecords.map(r => r.id);

  const { data: myCleans } = await window._sb
    .from('cleans')
    .select('*, properties:property_id (id, name, address, suburb, state, bedrooms, bathrooms, max_guests, check_in_info)')
    .in('cleaner_uuid', cleanerIds)
    .order('clean_date', { ascending: true });
  const cleans = myCleans || [];

  // Host contact + sibling bookings come from the cleaner_dashboard_context()
  // RPC (SECURITY DEFINER, scoped to auth.uid() — see supabase/migrations/
  // 20261010_100000_cleaner_phase1_started_at_and_context.sql). RLS hides
  // host_config from cleaners entirely, and only exposes bookings whose cloud
  // UUID is stored in cleans.booking_id — but booking_id canonically holds the
  // host's local_id, so a plain bookings query returns nothing for most cleans.
  // The RPC returns a minimal column list (dates/times/guests/status) for every
  // booking at a property this cleaner is assigned to: enough to work out each
  // clean's deadline (the next guest's check-in) and whether its own booking
  // was cancelled. A missing/failed RPC degrades to "no deadline info".
  // It also lists `teammates` — the other active cleaners of every host this
  // cleaner works for ({ id, name, user_id } only) — for "Can't make it? →
  // Hand off" (the reassignment itself runs in cleaner-handoff.js).
  let hosts = [];
  let ctxBookings = [];
  let teammates = [];
  try {
    const { data: ctx, error: ctxErr } = await window._sb.rpc('cleaner_dashboard_context');
    if (ctxErr) console.warn('[StayOps] cleaner_dashboard_context failed:', ctxErr.message);
    if (ctx && typeof ctx === 'object') {
      hosts = Array.isArray(ctx.hosts) ? ctx.hosts : [];
      ctxBookings = Array.isArray(ctx.bookings) ? ctx.bookings : [];
      teammates = Array.isArray(ctx.teammates) ? ctx.teammates.filter(t => t && t.id) : [];
    }
  } catch (e) {
    console.warn('[StayOps] cleaner_dashboard_context threw:', e && e.message);
  }

  annotateCleanerCleans(cleans, ctxBookings);

  // Days off (cleaner_unavailable; RLS: own rows, across every cleaner row) as { 'YYYY-MM-DD': note }.
  const daysOff = {};
  try {
    const { data: offRows, error: offErr } = await window._sb
      .from('cleaner_unavailable')
      .select('day, note')
      .in('cleaner_uuid', cleanerIds);
    if (offErr) console.warn('[StayOps] cleaner_unavailable load failed:', offErr.message);
    (offRows || []).forEach(r => { if (r && r.day) daysOff[String(r.day).slice(0, 10)] = r.note || ''; });
  } catch (e) {
    console.warn('[StayOps] cleaner_unavailable threw:', e && e.message);
  }

  const hostByUserId = {};
  hosts.forEach(h => { if (h && h.user_id) hostByUserId[String(h.user_id)] = h; });
  const host = hostByUserId[String(cleanerRecord.user_id || '')] || hosts[0] || null;

  const result = { cleanerRecord, cleanerRecords, myCleans: cleans, host, hosts, hostByUserId, daysOff, teammates };
  writeCleanerCache(user.id, result);
  return result;
}

export async function getSupabaseSession() {
  if (!window._sb) return null;
  try {
    const { data, error } = await window._sb.auth.getSession();
    if (error) {
      console.warn('[StayOps] getSession error:', error.message);
      if (isRecoverableSessionError(error)) {
        handleAuthFailure();
        return null;
      }
    }
    return data?.session || null;
  } catch (e) {
    console.warn('[StayOps] getSession exception:', e.message);
    handleAuthFailure();
    return null;
  }
}

export async function getCurrentSupabaseUser() {
  if (!window._sb) return null;
  if (window._supabaseUser) return window._supabaseUser;
  try {
    const { data, error } = await window._sb.auth.getUser();
    if (error) {
      console.warn('[StayOps] getUser error:', error.message);
      if (isRecoverableSessionError(error)) {
        handleAuthFailure();
        return null;
      }
    }
    if (data && data.user) {
      window._supabaseUser = data.user;
      return data.user;
    }
  } catch (e) {
    console.warn('[StayOps] getUser exception:', e.message);
    handleAuthFailure();
    return null;
  }
  return null;
}

// ── NATIVE SHELL (Capacitor) API ROUTING ────────────────────────────────────
// In the native iOS app the page is served from capacitor://localhost, so a
// relative '/.netlify/functions/...' URL resolves against that scheme and 404s.
// Detect the Capacitor shell and prefix backend calls with the production
// origin. On the web, API_BASE is '' so calls stay same-origin (unchanged).
const NATIVE_API_ORIGIN = 'https://strmanagement.netlify.app';
function isNativeShell() {
  try {
    return !!(globalThis.Capacitor
      && typeof globalThis.Capacitor.isNativePlatform === 'function'
      && globalThis.Capacitor.isNativePlatform());
  } catch (_) { return false; }
}
const API_BASE = isNativeShell() ? NATIVE_API_ORIGIN : '';
/** Prefix an app-relative backend path with the prod origin on native. */
export function apiUrl(path) {
  if (typeof path === 'string' && API_BASE && path.charAt(0) === '/') return API_BASE + path;
  return path;
}
globalThis.apiUrl = apiUrl;
globalThis.API_BASE = API_BASE;

/** Get auth headers with JWT for authenticated Netlify function calls. */
export async function getAuthHeaders() {
  if (!window._sb) return { 'Content-Type': 'application/json' };
  try {
    const { data } = await window._sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    if (token) return { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
  } catch (_) { /* fallback to no auth */ }
  return { 'Content-Type': 'application/json' };
}
globalThis.getAuthHeaders = getAuthHeaders;

/** Authenticated fetch — wraps fetch() and adds JWT Authorization header for Netlify function calls. */
export async function authFetch(url, opts) {
  const headers = await getAuthHeaders();
  const merged = { ...opts, headers: { ...headers, ...((opts && opts.headers) || {}) } };
  return fetch(apiUrl(url), merged);
}
globalThis.authFetch = authFetch;

/** Begin an OAuth connect flow. Mints a short-lived, session-bound `state`
 *  token from the authenticated oauth-state endpoint, then redirects to the
 *  given *-oauth-start function. Replaces passing the raw user id as state, so
 *  a forged state can't bind an attacker's mailbox/calendar to a victim (4.5). */
export async function beginOAuthConnect(startPath) {
  try {
    const resp = await authFetch('/.netlify/functions/oauth-state', { method: 'POST' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.state) throw new Error(data.error || 'Could not start connection');
    window.location.href = startPath + '?state=' + encodeURIComponent(data.state);
  } catch (e) {
    const msg = (e && e.message) || 'Could not start connection';
    if (typeof globalThis.showBanner === 'function') globalThis.showBanner('⚠ ' + msg, 'warn');
    else console.warn('[StayOps] beginOAuthConnect failed:', msg);
  }
}
globalThis.beginOAuthConnect = beginOAuthConnect;


// ── PROPERTIES ────────────────────────────────────────────────────────────────

export async function loadPropertyFromCloud() {
  try {
    const user = await getCurrentSupabaseUser();
    if (!user) {
      console.log('[StayOps] loadPropertyFromCloud: no user');
      return [];
    }

    const { data, error } = await window._sb
      .from('properties')
      .select('*')
      .eq('user_id', user.id)
      .order('updated_at', { ascending: false });

    if (error) {
      console.warn('[StayOps] loadPropertyFromCloud query error:', error);
      return [];
    }

    const rows = Array.isArray(data) ? data : [];
    console.log('[StayOps] loadPropertyFromCloud: found', rows.length, 'properties');
    return rows;
  } catch (e) {
    console.warn('[StayOps] loadPropertyFromCloud exception:', e);
    return [];
  }
}

export function _toLocalPatch(row, existing) {
  existing = existing || {};
  const exBrand = existing.branding || {};
  const exProp  = existing.property || {};
  const exOwner = existing.owner || {};
  const exInteg = existing.integrations || {};
  const exPrice = existing.pricing || {};
  const suburb  = row.suburb || existing.suburb || '';
  const state   = row.state || existing.state || '';
  return {
    supabaseId: row.id,
    name: row.name || existing.name || '',
    address: row.address || existing.address || '',
    suburb, state,
    region: row.region || existing.region || '',
    country: row.country || existing.country || 'Australia',
    platforms:          Array.isArray(row.platforms) ? row.platforms : (existing.platforms || []),
    airbnbListingId:    row.airbnb_listing_id    || existing.airbnbListingId    || '',
    airbnbListingUrl:   row.airbnb_listing_url   || existing.airbnbListingUrl   || '',
    airbnbListingTitle: row.airbnb_listing_title || existing.airbnbListingTitle || '',
    bookingComUrl:      row.booking_com_url      || existing.bookingComUrl      || '',
    stayzUrl:           row.stayz_url            || existing.stayzUrl           || '',
    vrboUrl:            row.vrbo_url             || existing.vrboUrl            || '',
    // Cleaner cheat sheet (lockbox / access / wifi / cleaner notes) — edited in
    // Property → Access & Rules, shown in the cleaner PWA on the day of the clean.
    checkInInfo: (row.check_in_info && typeof row.check_in_info === 'object') ? row.check_in_info : (existing.checkInInfo || {}),
    branding: {
      subtitle: [suburb, state].filter(Boolean).join(' · '),
      tagline: row.tagline || exBrand.tagline || [suburb, state].filter(Boolean).join(', ')
    },
    property: {
      bedrooms:  row.bedrooms   != null ? row.bedrooms   : (exProp.bedrooms  || 0),
      bathrooms: row.bathrooms  != null ? row.bathrooms  : (exProp.bathrooms || 0),
      maxGuests: row.max_guests != null ? row.max_guests : (exProp.maxGuests || 0),
      type:      row.property_type || exProp.type || 'house'
    },
    owner: {
      name:  row.owner_name  || exOwner.name  || '',
      email: row.owner_email || exOwner.email || '',
      phone: row.owner_phone || exOwner.phone || '',
      reportEmailSubject: row.report_email_subject != null ? row.report_email_subject : (exOwner.reportEmailSubject || ''),
      reportEmailBody:    row.report_email_body    != null ? row.report_email_body    : (exOwner.reportEmailBody || ''),
      autoSendReport:     row.auto_send_report     != null ? row.auto_send_report     : !!exOwner.autoSendReport,
      reportFrequency:    row.report_frequency || exOwner.reportFrequency || 'monthly',
      lastReportSentAt:   row.last_report_sent_at || exOwner.lastReportSentAt || null
    },
    // Phase 0 / Phase 6: distinguishes properties the host owns themselves
    // (true) from properties the host manages for someone else (false).
    // Drives the owner-statement view in _renderStatement.
    isSelfManaged: row.is_self_managed != null ? !!row.is_self_managed : (existing.isSelfManaged !== false),
    integrations: {
      sheetCsvUrl:    row.sheets_url || exInteg.sheetCsvUrl || '',
      syncUrl:        row.script_url || exInteg.syncUrl || '',
      vapidPublicKey: row.vapid_public_key || exInteg.vapidPublicKey || ''
    },
    pricing: {
      baseRate: row.base_rate != null ? row.base_rate : (exPrice.baseRate || 0)
    },
    updated_at: row.updated_at || existing.updated_at || new Date().toISOString()
  };
}

// seedLocalConfigFromCloud + savePropertyToCloud moved to supabase-properties.js.
// Re-exported here; both imported back (the barrel calls them: saveHostConfigToCloud
// + hydration/init). loadPropertyFromCloud / _toLocalPatch / getCloudPropertyId stay
// here as the property-resolution core every slice depends on.
import { seedLocalConfigFromCloud, savePropertyToCloud } from './supabase-properties.js';
export { seedLocalConfigFromCloud, savePropertyToCloud } from './supabase-properties.js';

export async function getCloudPropertyId() {
  window._cloudPropertyIds = window._cloudPropertyIds || {};

  const activeCfg = getActivePropertyConfig();
  const activePropertyId = (activeCfg && activeCfg.propertyId)
    || getActivePropertyId();

  if (!activePropertyId) return null;

  if (activeCfg && activeCfg.supabaseId) {
    window._cloudPropertyIds[activePropertyId] = activeCfg.supabaseId;
    return activeCfg.supabaseId;
  }

  if (window._cloudPropertyIds[activePropertyId]) return window._cloudPropertyIds[activePropertyId];

  const cloudProps = await loadPropertyFromCloud();
  if (!Array.isArray(cloudProps) || !cloudProps.length) return null;

  const normaliseLocalId = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const activeName = String((activeCfg && activeCfg.name) || '').trim().toLowerCase();

  const match =
    cloudProps.find(p => activeCfg && activeCfg.supabaseId && p.id === activeCfg.supabaseId) ||
    cloudProps.find(p => normaliseLocalId(p.name) === activePropertyId) ||
    cloudProps.find(p => String(p.name || '').trim().toLowerCase() === activeName) ||
    null;

  if (!match) return null;

  window._cloudPropertyIds[activePropertyId] = match.id;

  const prevHydrating = window._stayOpsHydrating;
  window._stayOpsHydrating = true;
  try {
    savePropertyConfig({ supabaseId: match.id, updated_at: (activeCfg && activeCfg.updated_at) || match.updated_at || new Date().toISOString() });
  } finally {
    window._stayOpsHydrating = prevHydrating;
  }

  return match.id;
}

// ── SHARED WRITE HELPER ─────────────────────────────────────────────────────
//
// supabase-js v2 returns { data, error } and does NOT throw on a failed write.
// Helpers that ignore `.error` make failed saves/deletes look successful while
// the UI shows "✓ Saved". sbWrite() awaits a supabase write builder, checks
// `.error`, surfaces a real failure to the user, and returns a clear ok/fail
// result so call sites can avoid showing a success banner or optimistically
// mutating local state. Modelled on the expenses retry-queue pattern above.
//
// Usage: const r = await sbWrite(sb.from('x').update(...).eq(...), { label: 'change' });
//        if (!r.ok) return;   // failure already bannered
export async function sbWrite(builder, opts = {}) {
  const label = opts.label || 'change';
  try {
    const { data, error } = await builder;
    if (error) {
      console.warn('[StayOps] sbWrite failed:', label, error);
      if (!opts.silent) _notifyWriteFailure(label);
      return { ok: false, data: null, error };
    }
    return { ok: true, data: data || null, error: null };
  } catch (error) {
    console.warn('[StayOps] sbWrite threw:', label, error);
    if (!opts.silent) _notifyWriteFailure(label);
    return { ok: false, data: null, error };
  }
}

export function _notifyWriteFailure(label) {
  try {
    if (typeof globalThis.showBanner === 'function') {
      globalThis.showBanner('⚠ Failed to save ' + label + ' — check your connection and try again', 'error');
    }
  } catch (_e) { /* banner UI not ready */ }
}

// ── HOST CONFIG ───────────────────────────────────────────────────────────────

export async function saveHostConfigToCloud(configData) {
  // Delegate to savePropertyToCloud — same data, one source of truth
  if (configData) await savePropertyToCloud(configData);
}


// ── CLEANERS ──────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-cleaners.js. Re-exported here (saveCleanersToCloud);
// loadCleanersFromCloud imported back for hydration.
import { loadCleanersFromCloud, loadCleanerDaysOffFromCloud } from './supabase-cleaners.js';
export { saveCleanersToCloud } from './supabase-cleaners.js';


// ── CLEANS ────────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-cleans.js. Re-exported here (incl. the
// saveCleaningJobToCloud alias); loadCleansFromCloud imported back for hydration.
import { loadCleansFromCloud } from './supabase-cleans.js';
export { loadCleansFromCloud, saveCleanToCloud, saveCleansToCloud, deleteCleanFromCloud, saveCleaningJobToCloud } from './supabase-cleans.js';


// ── NOTES ─────────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-notes.js (by-entity data-layer slice). Re-exported
// here (saveNotesToCloud) and imported back (loadNotesFromCloud for hydration).
import { loadNotesFromCloud } from './supabase-notes.js';
export { saveNotesToCloud } from './supabase-notes.js';


// ── EXPENSES ──────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-expenses.js. Re-exported here (normalizeDriveLinks,
// retryQueuedExpenses, saveExpenseToCloud, deleteExpenseFromCloud);
// loadExpensesFromCloud imported back for hydration.
import { loadExpensesFromCloud } from './supabase-expenses.js';
export { normalizeDriveLinks, retryQueuedExpenses, saveExpenseToCloud, deleteExpenseFromCloud } from './supabase-expenses.js';


// ── PLATFORM PAYOUTS ──────────────────────────────────────────────────────────
// Moved verbatim to supabase-payouts.js (first by-entity data-layer slice).
// Re-exported here so `import { … } from './supabase.js'` resolves unchanged.
export * from './supabase-payouts.js';
// Bank accounts + period reconciliations (the out-of-balance close).
export * from './supabase-bank-accounts.js';
// Bank lines: kinds, memory, import batches, locks (the Bank screen's data).
export * from './supabase-bank-lines.js';


// ── INVENTORY ─────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-inventory.js. Re-exported here (saveInventoryToCloud,
// deleteInventoryFromCloud); loadInventoryFromCloud imported back for hydration.
import { loadInventoryFromCloud } from './supabase-inventory.js';
export { saveInventoryToCloud, deleteInventoryFromCloud } from './supabase-inventory.js';


// ── MAINTENANCE ──────────────────────────────────────────────────────────────
// Moved verbatim to supabase-maintenance.js. Re-exported here (saveMaintenanceToCloud,
// deleteMaintenanceFromCloud); loadMaintenanceFromCloud imported back for hydration.
import { loadMaintenanceFromCloud } from './supabase-maintenance.js';
export { saveMaintenanceToCloud, deleteMaintenanceFromCloud } from './supabase-maintenance.js';


// ── FULL HYDRATION ────────────────────────────────────────────────────────────

/**
 * hydrateFromCloud — called after finishAppInit so the property/storage
 * keys are already established. Pulls all cloud data into localStorage
 * then triggers a re-render.
 */


// ── BOOKINGS ──────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-bookings.js. Re-exported here (public CRUD);
// loadBookingsFromCloud + validatePropertyIds imported back for hydration.
import { loadBookingsFromCloud, validatePropertyIds } from './supabase-bookings.js';
export { loadBookingsFromCloud, saveBookingToCloud, saveBookingsToCloud, deleteBookingFromCloud } from './supabase-bookings.js';


// ── RECEIPTS (Supabase Storage) ───────────────────────────────────────────────
// Moved verbatim to supabase-receipts.js. Re-exported here.
export { uploadReceiptToStorage, getReceiptViewUrl } from './supabase-receipts.js';


export async function hydrateFromCloud() {
  try {
    window._stayOpsHydrating = true;
    window._cloudPropertyIds = window._cloudPropertyIds || {};
    console.log('[StayOps] hydrateFromCloud starting...');

    // Phase 2: hydrate directly into in-memory arrays (no localStorage hop).
    const {
      bookings,
      cleans,
      notes,
      expenses,
      maintenance,
      inventory,
      replaceArrayInPlace,
    } = await import('./state.js');

    const normaliseLocalId = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

    // 0. Merge all cloud properties into local list
    const cloudProps = await loadPropertyFromCloud();
    const originalActiveId = getActivePropertyId();
    let preferredActiveId = null;

    if (Array.isArray(cloudProps) && cloudProps.length) {
      localStorage.setItem('gh-setup-complete', '1');

      for (const row of cloudProps) {
        const localList = getAllProperties();
        const byNameSlug = normaliseLocalId(row.name);
        let match = localList.find(p => p && p.supabaseId === row.id);
        if (!match && byNameSlug) match = localList.find(p => p && p.propertyId === byNameSlug);
        if (!match && row.name) {
          const lowerName = String(row.name).trim().toLowerCase();
          match = localList.find(p => String((p && p.name) || '').trim().toLowerCase() === lowerName);
        }

        if (match) {
          const localTs = match.updated_at ? new Date(match.updated_at).getTime() : 0;
          const cloudTs = row.updated_at   ? new Date(row.updated_at).getTime()   : 0;
          setActivePropertyId(match.propertyId);
          if (cloudTs >= localTs) {
            savePropertyConfig(_toLocalPatch(row, match));
          } else {
            savePropertyConfig({ supabaseId: row.id, updated_at: match.updated_at || row.updated_at || new Date().toISOString() });
          }
          window._cloudPropertyIds[match.propertyId] = row.id;
          if (!preferredActiveId) preferredActiveId = match.propertyId;
        } else {
          const created = addPropertyConfig(_toLocalPatch(row, {}));
          if (created && created.propertyId) {
            window._cloudPropertyIds[created.propertyId] = row.id;
            if (!preferredActiveId) preferredActiveId = created.propertyId;
          }
        }
      }

      // ── Pruning step — cloud is source of truth ───────────────────────────
      // After merging, remove any local property whose supabaseId is present
      // but not found in the cloud response for this user. This handles:
      //   • stale properties from a previously signed-in account on this device
      //   • properties the user deleted on another device
      // Properties with no supabaseId (locally-created, never synced to cloud)
      // are intentionally preserved so offline-created properties are not lost.
      const cloudIds = new Set(cloudProps.map(p => p.id));
      const listBeforePrune = getAllProperties();
      const listAfterPrune = listBeforePrune.filter(p => {
        if (!p.supabaseId) return true;          // no cloud link — keep (offline-created)
        return cloudIds.has(p.supabaseId);        // only keep if present in cloud response
      });
      if (listAfterPrune.length !== listBeforePrune.length) {
        const pruned = listBeforePrune.length - listAfterPrune.length;
        console.log('[StayOps] hydrateFromCloud: pruned', pruned, 'stale local propert' + (pruned === 1 ? 'y' : 'ies') + ' not in cloud');
        saveAllProperties(listAfterPrune);
      }
      // ─────────────────────────────────────────────────────────────────────

      const finalList = getAllProperties();
      if (originalActiveId && finalList.find(p => p.propertyId === originalActiveId)) {
        setActivePropertyId(originalActiveId);
      } else if (preferredActiveId) {
        setActivePropertyId(preferredActiveId);
      } else if (finalList[0]) {
        setActivePropertyId(finalList[0].propertyId);
      }

      const activeCfg = getActivePropertyConfig();
      const _activeCloud = activeCfg && activeCfg.supabaseId ? cloudProps.find(p => p.id === activeCfg.supabaseId) : null;
      // Note: api_key / mgmt_fee_rate are now routed through window._appConfig (below).

      console.log('[StayOps] Hydrated', cloudProps.length, 'properties from cloud');
    }

    // 1. Cleaners
    const cloudCleaners = await loadCleanersFromCloud();
    if (Array.isArray(cloudCleaners)) { window._cleaners = cloudCleaners; console.log('[StayOps] Hydrated', cloudCleaners.length, 'cleaners from cloud'); }

    // 1b. Cleaner days off (cleaner_unavailable) — assignment warnings + auto-assign skip (cleaning.js cleanerDayOff)
    window._cleanerDaysOff = await loadCleanerDaysOffFromCloud();

    // 2. Bookings
    const cloudBookings = await loadBookingsFromCloud();
    if (Array.isArray(cloudBookings)) { replaceArrayInPlace(bookings, cloudBookings); console.log('[StayOps] Hydrated', cloudBookings.length, 'bookings from cloud'); }

    // 3. Cleans
    const cloudCleans = await loadCleansFromCloud();
    if (Array.isArray(cloudCleans)) { replaceArrayInPlace(cleans, cloudCleans); console.log('[StayOps] Hydrated', cloudCleans.length, 'cleans from cloud'); }

    // 4. Notes
    const cloudNotes = await loadNotesFromCloud();
    if (Array.isArray(cloudNotes)) { replaceArrayInPlace(notes, cloudNotes); console.log('[StayOps] Hydrated', cloudNotes.length, 'notes from cloud'); }

    // 5. Expenses
    const cloudExpenses = await loadExpensesFromCloud();
    if (Array.isArray(cloudExpenses)) { replaceArrayInPlace(expenses, cloudExpenses); console.log('[StayOps] Hydrated', cloudExpenses.length, 'expenses from cloud'); }

    // 6. Inventory
    const cloudInventory = await loadInventoryFromCloud();
    if (Array.isArray(cloudInventory)) { replaceArrayInPlace(inventory, cloudInventory); console.log('[StayOps] Hydrated', cloudInventory.length, 'inventory items from cloud'); }

    // 7. Maintenance
    const cloudMaintenance = await loadMaintenanceFromCloud();
    if (Array.isArray(cloudMaintenance)) { replaceArrayInPlace(maintenance, cloudMaintenance); console.log('[StayOps] Hydrated', cloudMaintenance.length, 'maintenance items from cloud'); }

    // 8. App config
    const cloudAppConfig = await loadAppConfigFromCloud();
    if (cloudAppConfig) {
      const activeCfg = getActivePropertyConfig();
      const activeCloud = activeCfg && activeCfg.supabaseId ? (Array.isArray(cloudProps) ? cloudProps.find(p => p.id === activeCfg.supabaseId) : null) : null;

      window._appConfig = {
        sms_template: cloudAppConfig.sms_template || '',
        expense_cats: cloudAppConfig.expense_cats || [],
        email_templates: cloudAppConfig.email_templates || {},
        push_subs: cloudAppConfig.push_subs || {},
        gmail_email: '',
        outlook_email: '',
        ai_ignore: cloudAppConfig.ai_ignore || [],
        auto_assign_cleaner: cloudAppConfig.auto_assign_cleaner ?? true,
        // Cloud column: anthropic_api_key → local key: api_key
        api_key: cloudAppConfig.anthropic_api_key || (activeCloud && activeCloud.anthropic_api_key) || '',
        mgmt_fee_rate: cloudAppConfig.mgmt_fee_rate || (activeCloud && activeCloud.mgmt_fee_rate) || 0,
        notification_config: cloudAppConfig.notification_config || {},
        recurring_templates: cloudAppConfig.recurring_templates || [],
        depreciation_assets: cloudAppConfig.depreciation_assets || [],
        cleaner_automation: cloudAppConfig.cleaner_automation || {},
        cleaner_learning: cloudAppConfig.cleaner_learning || {},
        clients: cloudAppConfig.clients || [],
        bank_details: cloudAppConfig.bank_details || {},
        invoice_details: cloudAppConfig.invoice_details || {},
        invoice_logo: cloudAppConfig.invoice_logo || '',
        invoices: cloudAppConfig.invoices || [],
        ical_last_sync: cloudAppConfig.ical_last_sync || null,
        ical_last_error: cloudAppConfig.ical_last_error || null,
        cancellation_last_seen: cloudAppConfig.cancellation_last_seen || null,
        cancellation_window_days: cloudAppConfig.cancellation_window_days,
        cancellation_policy: cloudAppConfig.cancellation_policy || {},
      };
      console.log('[StayOps] Hydrated app config from cloud');

      // Populate email connection addresses from email_connections table
      try {
        const ecUser = await getCurrentSupabaseUser();
        if (ecUser && ecUser.id) {
          const { data: emailConns } = await window._sb
            .from('email_connections')
            .select('provider,email')
            .eq('user_id', ecUser.id);
          if (Array.isArray(emailConns)) {
            for (const conn of emailConns) {
              if (conn.provider === 'google' && conn.email) {
                window._appConfig.gmail_email = conn.email;
              } else if (conn.provider === 'microsoft' && conn.email) {
                window._appConfig.outlook_email = conn.email;
              } else if (conn.provider === 'google_calendar' && conn.email) {
                window._appConfig.gcal_email = conn.email;
              } else if (conn.provider === 'outlook_calendar' && conn.email) {
                window._appConfig.outlook_calendar_email = conn.email;
              }
            }
          }
          console.log('[StayOps] Hydrated email connections from cloud');
        }
      } catch (ecErr) {
        console.warn('[StayOps] Failed to load email_connections:', ecErr);
      }
    }

    // 9. Host profile
    const cloudHost = await loadHostConfigFromSupabase();
    if (cloudHost && cloudHost.hostId) {
      const existing = typeof getHostProfile === 'function' ? getHostProfile() : null;
      if (!existing || cloudHost.name) {
        if (typeof saveHostProfile === 'function') saveHostProfile(cloudHost);
        console.log('[StayOps] Hydrated host profile from cloud');
      }
    }

    // Monitoring only: log booking counts by property_id to spot anomalies early.
    try {
      const user = await getCurrentSupabaseUser();
      if (user && user.id) await validatePropertyIds(user.id);
    } catch (_e) { /* non-critical, ignore property ID validation failures */ }

    // Auto-generate recurring expenses (runs after both expenses and app config are loaded)
    if (typeof globalThis.processRecurringTemplates === 'function') {
      globalThis.processRecurringTemplates().catch(e => console.warn('[StayOps] recurring expense generation failed', e));
    }

    console.log('[StayOps] hydrateFromCloud complete');
  } catch (e) {
    console.warn('[StayOps] hydrateFromCloud error', e);
  } finally {
    window._stayOpsHydrating = false;
  }
}



// ── APP CONFIG ────────────────────────────────────────────────────────────────
// Moved verbatim to supabase-appconfig.js. Re-exported here (saveAppConfigToCloud);
// loadAppConfigFromCloud imported back for hydration.
import { loadAppConfigFromCloud } from './supabase-appconfig.js';
export { saveAppConfigToCloud } from './supabase-appconfig.js';


// ── HOST CONFIG (Supabase) ─────────────────────────────────────────────────────

export async function saveHostConfigToSupabase(profile) {
  try {
    const user = await getCurrentSupabaseUser();
    if (!user || !profile) return null;

    const payload = {
      user_id:    user.id,
      name:       profile.name     || null,
      company:    profile.company  || null,
      abn:        profile.abn      || null,
      acn:        profile.acn      || null,
      email:      profile.email    || null,
      phone:      profile.phone    || null,
      address:    profile.address  || null,
      host_id:    profile.hostId   || null,
      updated_at: new Date().toISOString(),
    };

    const clean = Object.fromEntries(
      Object.entries(payload).filter(([_, v]) => v !== null && v !== '')
    );
    clean.user_id    = user.id;
    clean.updated_at = payload.updated_at;

    const { data, error } = await window._sb
      .from('host_config')
      .upsert(clean, { onConflict: 'user_id' })
      .select()
      .single();

    if (error) { console.warn('[StayOps] saveHostConfigToSupabase error', error); return null; }
    return data;
  } catch (e) {
    console.warn('[StayOps] saveHostConfigToSupabase failed', e);
    return null;
  }
}

export async function loadHostConfigFromSupabase() {
  try {
    const user = await getCurrentSupabaseUser();
    if (!user) return null;
    const { data, error } = await window._sb
      .from('host_config')
      .select('*')
      .eq('user_id', user.id)
      .limit(1);
    if (error || !data || !data.length) return null;
    const row = data[0];
    return {
      hostId:   row.host_id   || null,
      name:     row.name      || '',
      company:  row.company   || '',
      abn:      row.abn       || '',
      acn:      row.acn       || '',
      email:    row.email     || '',
      phone:    row.phone     || '',
      address:  row.address   || '',
    };
  } catch (e) {
    console.warn('[StayOps] loadHostConfigFromSupabase failed', e);
    return null;
  }
}


// ── PRICING (Smart Pricing rules + suggestions) ───────────────────────────────
// Moved verbatim to supabase-pricing.js. Re-exported here. (The bookings slice
// imports schedulePricingRerun directly from supabase-pricing.js.)
export * from './supabase-pricing.js';


// ── LOADING / LOGIN SCREEN ────────────────────────────────────────────────────

export function showLoadingScreen(msg) {
  const el = document.getElementById('stayops-loading-screen');
  if (el) el.style.display = 'flex';
  if (msg) setLoadingStatus(msg);
}

export function hideLoadingScreen() {
  const el = document.getElementById('stayops-loading-screen');
  if (el) el.style.display = 'none';
}

export function setLoadingStatus(msg) {
  const el = document.getElementById('loading-status');
  if (el) el.textContent = msg || '';
}

export function showLoginScreen() {
  const login = document.getElementById('stayops-login-screen');
  const app   = document.getElementById('main-content');
  const nav   = document.querySelector('.nav');
  const hdr   = document.querySelector('.header');
  if (login) login.style.display = 'flex';
  if (app)   app.style.display   = 'none';
  if (nav)   nav.style.display   = 'none';
  if (hdr)   hdr.style.display   = 'none';
  // Default to welcome landing
  welcomeShowLanding();
  hideLoadingScreen();
}

// ── WELCOME / FORM SECTION TOGGLES ────────────────────────────────────────────
function _setLoginSection(section) {
  const welcome = document.getElementById('login-welcome-section');
  const wrap    = document.getElementById('login-form-wrapper');
  const signin  = document.getElementById('login-signin-section');
  const signup  = document.getElementById('login-signup-section');
  const verify  = document.getElementById('login-verify-section');
  const toggle  = document.getElementById('login-toggle-row');
  if (!wrap) return;
  if (section === 'welcome') {
    if (welcome) welcome.style.display = '';
    wrap.style.display = 'none';
    return;
  }
  if (welcome) welcome.style.display = 'none';
  wrap.style.display = '';
  if (signin) signin.style.display = section === 'signin' ? '' : 'none';
  if (signup) signup.style.display = section === 'signup' ? '' : 'none';
  if (verify) verify.style.display = section === 'verify' ? '' : 'none';
  // Hide the toggle row on verify step
  if (toggle) toggle.style.display = section === 'verify' ? 'none' : '';
  // Update toggle label so it always offers the *other* mode
  const toggleLink = document.getElementById('login-toggle-link');
  if (toggleLink) {
    if (section === 'signin') toggleLink.textContent = "Don't have an account? Create one";
    else if (section === 'signup') toggleLink.textContent = 'Already have an account? Sign in';
  }
}

export function welcomeShowLanding() { _setLoginSection('welcome'); }
export function welcomeShowSignIn()  { _setLoginSection('signin'); }
export function welcomeShowSignUp()  { _setLoginSection('signup'); }
export function welcomeShowVerify()  { _setLoginSection('verify'); }

// ── SUCCESS TOAST ─────────────────────────────────────────────────────────────
let _toastTimer = null;
export function showSuccessToast(text, duration) {
  let el = document.getElementById('so-success-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'so-success-toast';
    el.className = 'so-success-toast';
    document.body.appendChild(el);
  }
  el.textContent = text || '';
  // Force reflow then add 'show' for transition
  void el.offsetWidth;
  el.classList.add('show');
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { el.classList.remove('show'); }, duration || 4000);
}

export function showAppChrome() {
  const login = document.getElementById('stayops-login-screen');
  const app   = document.getElementById('main-content');
  const nav   = document.querySelector('.nav');
  const hdr   = document.querySelector('.header');
  if (login) login.style.display = 'none';
  if (app)   app.style.display   = '';
  if (nav)   nav.style.display   = '';
  if (hdr)   hdr.style.display   = '';

  // Safety net: header property name before the app becomes visible. On first
  // private-mode load, an earlier initPropertyUI() can run before config is resolved.
  try {
    initPropertyUI();
  } catch (_e) { /* non-critical */ }

  hideLoadingScreen();
}

export async function handleLoginSubmit() {
  const email    = (document.getElementById('login-email')    || {}).value || '';
  const password = (document.getElementById('login-password') || {}).value || '';
  const errEl    = document.getElementById('login-error');
  if (errEl) errEl.textContent = '';
  if (!email || !password) { if (errEl) errEl.textContent = 'Enter your email and password.'; return; }
  const btn = document.getElementById('login-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Signing in…'; }
  showLoadingScreen('Signing you in…');
  const { error } = await supabaseSignIn(email, password);
  if (error) {
    hideLoadingScreen();
    if (btn) { btn.disabled = false; btn.textContent = 'Sign In'; }
    if (errEl) errEl.textContent = (typeof error === 'object' ? error.message : error) || 'Sign in failed.';
    return;
  }
  const role = await detectUserRole();
  if (role === 'cleaner') {
    showCleanerApp();
    if (btn) { btn.disabled = false; btn.textContent = 'Sign In'; }
    return;
  }
  // Successful sign in — run the full boot sequence
  // Hide login screen immediately so boot-sequence modals are not blocked
  const loginEl = document.getElementById('stayops-login-screen');
  if (loginEl) loginEl.style.display = 'none';
  if (btn) { btn.disabled = false; btn.textContent = 'Sign In'; }
  try {
    if (typeof migrateConfigFromLegacySettings === 'function') migrateConfigFromLegacySettings();
    if (typeof setLoadingStatus === 'function') setLoadingStatus('Checking your account…');
    if (typeof seedLocalConfigFromCloud === 'function') await seedLocalConfigFromCloud();
    if (typeof ensureHostIdentityAndRestore === 'function') await ensureHostIdentityAndRestore();
    if (typeof setLoadingStatus === 'function') setLoadingStatus('Starting app…');
    if (typeof finishAppInit === 'function') await finishAppInit();
    if (typeof setLoadingStatus === 'function') setLoadingStatus('Loading your data…');
    if (typeof hydrateFromCloud === 'function') await hydrateFromCloud();
    if (typeof reloadInMemoryData === 'function') reloadInMemoryData();
    if (typeof normalizeBookingCleanState === 'function') normalizeBookingCleanState();
    if (typeof initPropertyUI === 'function') initPropertyUI();
    if (typeof window.applyPortfolioModeAfterHostHydrate === 'function') {
      await window.applyPortfolioModeAfterHostHydrate();
    }
    if (typeof isOnboardingComplete === 'function' && !isOnboardingComplete()) {
      if (typeof showOnboarding === 'function') showOnboarding();
      return;
    }
    if (typeof window.isPortfolioMode === 'function' && !window.isPortfolioMode() && typeof renderAll === 'function') {
      renderAll();
    }
    // Same post-boot tasks as the stored-session boot in main.js (report prompt,
    // mailbox scans, Host / Cleaner switch) — one list so the paths can't drift.
    if (typeof globalThis.runSharedPostBootTasks === 'function') globalThis.runSharedPostBootTasks();
  } catch (e) {
    console.error('[StayOps] Boot after login failed:', e);
  } finally {
    if (typeof showAppChrome === 'function') showAppChrome();
  }
}

export async function handleMagicLinkSubmit() {
  const email = (document.getElementById('login-email') || {}).value || '';
  const errEl = document.getElementById('login-error');
  if (errEl) {
    errEl.style.color = '#FF3B30';
    errEl.textContent = '';
  }
  if (!email) {
    if (errEl) errEl.textContent = 'Enter your email address.';
    return;
  }

  const btn = document.getElementById('magic-link-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }

  const { error } = await supabaseSignInWithMagicLink(email);

  if (btn) { btn.disabled = false; btn.textContent = 'Send Magic Link'; }

  if (error) {
    if (errEl) errEl.textContent = (typeof error === 'object' ? error.message : error) || 'Failed to send link.';
    return;
  }

  if (errEl) {
    errEl.style.color = '#34C759';
    errEl.textContent = 'Check your email — tap the link to sign in.';
  }
}

export function showCleanerApp() {
  // Hide everything host-related
  const mainContent = document.getElementById('main-content');
  const hostNav = document.querySelector('.nav:not(#cleaner-nav)');
  const header = document.querySelector('.header');
  const loginScreen = document.getElementById('stayops-login-screen');
  const legacyCleanerApp = document.getElementById('cleaner-app');

  if (mainContent) mainContent.style.display = 'none';
  if (hostNav) hostNav.style.display = 'none';
  if (header) header.style.display = 'none';
  if (loginScreen) loginScreen.style.display = 'none';
  if (legacyCleanerApp) legacyCleanerApp.style.display = 'none';

  // Remove old cleaner mode classes (CSS toggles #cleaner-app / PIN screen from these)
  document.body.classList.remove('cleaner-mode', 'cleaner-pin-active');

  // Hide any remaining node whose text reads as CLEANER VIEW (legacy header subtitle)
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.trim()) continue;
      if (!node.nodeValue.toUpperCase().includes('CLEANER VIEW')) continue;
      const el = node.parentElement;
      const block = el && el.closest ? el.closest('#cleaner-app, .cleaner-header') : null;
      if (block) block.style.display = 'none';
    }
  } catch (_) { /* ignore */ }

  // Show new cleaner UI
  const cleanerNav = document.getElementById('cleaner-nav');
  const cleanerContent = document.getElementById('cleaner-content');
  if (cleanerNav) cleanerNav.style.display = '';
  if (cleanerContent) cleanerContent.style.display = '';

  hideLoadingScreen();

  // Load cleaner data — falling back to the last cached plan when the live load
  // fails (no signal), and reloading the moment the connection comes back.
  const renderFromCache = async () => {
    const uid = await offlineUserId();
    const cached = uid ? readCleanerCache(uid) : null;
    if (!cached) return false;
    window._cleanerOffline = { at: cached.at };
    window._cleanerData = cached.data;
    if (typeof renderNewCleanerView === 'function') renderNewCleanerView(cached.data);
    return true;
  };
  const load = () => loadCleanerDashboard().then(async (data) => {
    if (data) {
      window._cleanerOffline = null;
      window._cleanerData = data;
      if (typeof renderNewCleanerView === 'function') renderNewCleanerView(data);
    } else if (!window._cleanerData) {
      await renderFromCache();
    }
  }).catch(async (e) => {
    console.warn('[StayOps] loadCleanerDashboard failed:', e && e.message);
    if (!window._cleanerData) await renderFromCache();
  });
  load();
  if (!window._cleanerOnlineHooked) {
    window._cleanerOnlineHooked = true;
    window.addEventListener('online', () => { if (window._cleanerOffline) load(); });
  }
}

export function toggleSignUp() {
  const signin = document.getElementById('login-signin-section');
  const signup = document.getElementById('login-signup-section');
  if (!signin || !signup) return;
  const isLogin = signin.style.display !== 'none';
  _setLoginSection(isLogin ? 'signup' : 'signin');
}

// Track the email being verified across steps
let _pendingVerifyEmail = '';
let _pendingVerifyName  = '';

export async function handleSignUpSubmit() {
  const name     = (document.getElementById('signup-name')     || {}).value?.trim() || '';
  const email    = (document.getElementById('signup-email')    || {}).value?.trim() || '';
  const password = (document.getElementById('signup-password') || {}).value || '';
  const errEl    = document.getElementById('signup-error');
  if (errEl) errEl.textContent = '';
  if (!name)     { if (errEl) errEl.textContent = 'Enter your name.'; return; }
  if (!email)    { if (errEl) errEl.textContent = 'Enter your email.'; return; }
  if (!password || password.length < 8) { if (errEl) errEl.textContent = 'Password must be at least 8 characters.'; return; }
  const btn = document.getElementById('signup-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Sending code…'; }
  // Pass display name into Supabase user metadata so we can read it later
  let result;
  try {
    result = await window._sb.auth.signUp({
      email, password,
      options: { data: { full_name: name } }
    });
  } catch (e) {
    result = { error: { message: e.message || String(e) } };
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Continue'; }
  if (result && result.error) {
    if (errEl) errEl.textContent = result.error.message || 'Sign up failed.';
    return;
  }
  // Stash for verify step
  _pendingVerifyEmail = email;
  _pendingVerifyName  = name;
  const display = document.getElementById('verify-email-display');
  if (display) display.textContent = email;
  // If Supabase auto-signed-in (email confirmation off), skip verify
  if (result && result.data && result.data.session) {
    if (typeof window._supabaseUser !== 'undefined') window._supabaseUser = result.data.user;
    await _postAuthBootstrap();
    return;
  }
  welcomeShowVerify();
  // Focus first digit input
  setTimeout(() => {
    const first = document.querySelector('.verify-digit[data-i="0"]');
    if (first) first.focus();
  }, 50);
}

export async function handleVerifySubmit() {
  const errEl = document.getElementById('verify-error');
  if (errEl) errEl.textContent = '';
  const digits = Array.from(document.querySelectorAll('.verify-digit'))
    .map(i => (i.value || '').replace(/\D/g, '').slice(0, 1))
    .join('');
  if (digits.length !== 6) { if (errEl) errEl.textContent = 'Enter the 6-digit code.'; return; }
  if (!_pendingVerifyEmail) { if (errEl) errEl.textContent = 'Session expired — please sign up again.'; return; }
  const btn = document.getElementById('verify-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
  let result;
  try {
    result = await window._sb.auth.verifyOtp({
      email: _pendingVerifyEmail,
      token: digits,
      type: 'signup'
    });
  } catch (e) {
    result = { error: { message: e.message || String(e) } };
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Verify'; }
  if (result && result.error) {
    if (errEl) errEl.textContent = result.error.message || 'That code didn’t work — try again.';
    return;
  }
  if (result && result.data && result.data.user) window._supabaseUser = result.data.user;
  await _postAuthBootstrap();
}

export async function handleResendCode() {
  const btn = document.getElementById('resend-code-btn');
  const errEl = document.getElementById('verify-error');
  if (!_pendingVerifyEmail) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  try {
    const { error } = await window._sb.auth.resend({
      type: 'signup',
      email: _pendingVerifyEmail
    });
    if (error) {
      if (errEl) errEl.textContent = error.message || 'Could not resend.';
    } else {
      if (errEl) { errEl.style.color = '#34C759'; errEl.textContent = 'Code resent.'; }
      setTimeout(() => { if (errEl) { errEl.textContent = ''; errEl.style.color = '#FF3B30'; } }, 2500);
    }
  } catch (e) {
    if (errEl) errEl.textContent = e.message || 'Could not resend.';
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Resend code'; }
}

// Verify-digit auto-advance / paste handling — wire once when DOM ready
function _initVerifyDigitInputs() {
  const inputs = document.querySelectorAll('.verify-digit');
  if (!inputs.length) return;
  inputs.forEach(inp => {
    inp.addEventListener('input', e => {
      const i = parseInt(inp.getAttribute('data-i'), 10);
      const v = (inp.value || '').replace(/\D/g, '').slice(0, 1);
      inp.value = v;
      if (v && i < 5) {
        const next = document.querySelector('.verify-digit[data-i="' + (i + 1) + '"]');
        if (next) next.focus();
      }
      // Auto-submit when last digit filled
      if (i === 5 && v) {
        const all = Array.from(inputs).every(x => x.value.length === 1);
        if (all) handleVerifySubmit();
      }
    });
    inp.addEventListener('keydown', e => {
      const i = parseInt(inp.getAttribute('data-i'), 10);
      if (e.key === 'Backspace' && !inp.value && i > 0) {
        const prev = document.querySelector('.verify-digit[data-i="' + (i - 1) + '"]');
        if (prev) { prev.focus(); prev.value = ''; }
      }
    });
    inp.addEventListener('paste', e => {
      const text = (e.clipboardData || window.clipboardData).getData('text') || '';
      const digits = text.replace(/\D/g, '').slice(0, 6);
      if (!digits) return;
      e.preventDefault();
      inputs.forEach((x, idx) => { x.value = digits[idx] || ''; });
      const lastFilled = Math.min(digits.length, 6) - 1;
      const target = document.querySelector('.verify-digit[data-i="' + lastFilled + '"]');
      if (target) target.focus();
      if (digits.length === 6) handleVerifySubmit();
    });
  });
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initVerifyDigitInputs);
  } else {
    _initVerifyDigitInputs();
  }
}

// Shared post-auth bootstrap — runs after either password sign-in OR successful verify
async function _postAuthBootstrap() {
  const loginEl = document.getElementById('stayops-login-screen');
  if (loginEl) loginEl.style.display = 'none';
  showLoadingScreen('Setting up your StayOps workspace…');
  try {
    if (typeof migrateConfigFromLegacySettings === 'function') migrateConfigFromLegacySettings();
    setLoadingStatus('Preparing your dashboard…');
    if (typeof seedLocalConfigFromCloud === 'function') await seedLocalConfigFromCloud();
    if (typeof ensureHostIdentityAndRestore === 'function') await ensureHostIdentityAndRestore();
    setLoadingStatus('Almost ready…');
    if (typeof finishAppInit === 'function') await finishAppInit();
    if (typeof hydrateFromCloud === 'function') await hydrateFromCloud();
    if (typeof reloadInMemoryData === 'function') reloadInMemoryData();
    if (typeof normalizeBookingCleanState === 'function') normalizeBookingCleanState();
    if (typeof initPropertyUI === 'function') initPropertyUI();
    if (typeof window.applyPortfolioModeAfterHostHydrate === 'function') {
      await window.applyPortfolioModeAfterHostHydrate();
    }
    if (typeof isOnboardingComplete === 'function' && !isOnboardingComplete()) {
      hideLoadingScreen();
      if (typeof showOnboarding === 'function') showOnboarding();
      return;
    }
    if (typeof window.isPortfolioMode === 'function' && !window.isPortfolioMode() && typeof renderAll === 'function') {
      renderAll();
    }
    if (typeof globalThis.runSharedPostBootTasks === 'function') globalThis.runSharedPostBootTasks();
  } catch (e) {
    console.error('[StayOps] Post-auth bootstrap failed:', e);
  } finally {
    if (typeof showAppChrome === 'function') showAppChrome();
  }
}


export async function hostSignOut() {
  await supabaseSignOut();
  window._cloudPropertyIds = {};
  window._cloudPropertyId = null;
  window._supabaseUser = null;
  showLoginScreen();
}
