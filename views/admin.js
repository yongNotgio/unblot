// views/admin.js
// Admin Dashboard view for managing poems, comments, likes, users, and prompts
// Optimized for Supabase row limits (1,000-row PostgREST cap) and API rate limits:
// - Adaptive, deterministic paginated fetching (never truncated at 1,000 rows)
// - Concurrency-limited request scheduler with gentle pacing & exponential backoff on 429s
// - Minimal column projections for summaries + server-side pagination (15 rows/page) for heavy tables
// - In-memory caching & local state updates on mutations (no full re-fetches on every action)
// - Optional single-call SQL RPC fast path (see bottom of file) with automatic zero-SQL fallback
import { supabase } from '../utils/supabase.js';
import { currentUser } from '../auth.js';
import { utils } from '../utils.js';
import { navigate } from '../router.js';
import { ADMIN_USER_IDS } from '../env.js';
import { poemPath } from '../shared/site.js';

/**
 * Check if current user is an admin
 */
export function isAdmin() {
  if (!currentUser) return false;
  return ADMIN_USER_IDS.includes(currentUser.id);
}

// ─── Configuration ───────────────────────────────────────────

const ITEMS_PER_PAGE = 15;
const SUPABASE_PAGE_SIZE = 1000;   // Default PostgREST max_rows (auto-adapts if lower)
const EMAIL_RPC_BATCH_SIZE = 50;   // Safe batch size for get_user_emails RPC (avoids low max_rows truncation)
const MAX_OR_FILTER_IDS = 40;      // Keeps PostgREST GET URL well below URI length limits

const PERSIST_DB_NAME = 'unblot_admin_cache';
const PERSIST_STORE_NAME = 'snapshots';
const PERSIST_SCHEMA_VERSION = 2;
const PERSIST_LS_PREFIX = 'unblot_admin_snapshot_v2_';

const MAX_CONCURRENT_REQUESTS = 2; // Prevents burst spikes against Supabase rate limits
const BASE_REQUEST_GAP_MS = 80;    // Minimum gap between starting queued requests
const MAX_REQUEST_GAP_MS = 1200;   // Ceiling when adaptive backoff kicks in after a 429
const MAX_RETRIES = 4;

// Minimal column projections (avoids downloading unused image URLs / full poem bodies / etc.)
const POEM_SUMMARY_COLS = 'id,title,tags,user_id,views_count,created_at';
const POEM_TABLE_COLS = 'id,title,content,tags,user_id,views_count,created_at';
const COMMENT_SUMMARY_COLS = 'id,poem_id,user_id,created_at';
const COMMENT_TABLE_COLS = 'id,poem_id,user_id,comment_text,created_at';
const LIKE_COLS = 'id,poem_id,user_id,created_at';
const PROMPT_COLS = 'id,title,description,active_date,is_active';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUserId(id) {
  return typeof id === 'string' ? id.trim().toLowerCase() : '';
}

function getUserEmail(id) {
  const key = normalizeUserId(id);
  if (!key) return undefined;
  return userEmailMap[key] !== undefined ? userEmailMap[key] : userEmailMap[id];
}

function setUserEmail(id, email) {
  const key = normalizeUserId(id);
  if (!key) return;
  const val = typeof email === 'string' ? email.trim() : '';
  userEmailMap[key] = val;
  if (id && id !== key) userEmailMap[id] = val;
  missingAuthUserIds.delete(key);
  if (id && id !== key) missingAuthUserIds.delete(id);
}

// ─── Persistent View & Cache State ───────────────────────────

let poemMap = {};             // poem_id -> { id, title, user_id, views_count, ... }
let userEmailMap = {};        // normalized user_id -> email string
let missingAuthUserIds = new Set(); // UUIDs not returned by get_user_emails (reset on Full Refresh)

let _activeTab = 'overview';
let _searchFilters = { poems: '', comments: '', likes: '', users: '' };
let _currentPages = { poems: 1, comments: 1, likes: 1, users: 1 };
let _poemsUserFilter = '';

let _dashboardCache = null; // { userId, fetchedAt, state }
let _pageCache = {
  poems: new Map(),
  comments: new Map(),
  likes: new Map(),
};

// Track which optional SQL RPCs exist so missing ones are not re-probed repeatedly
const _rpcSupport = {
  dashboardSummary: null, // null = untested, true/false = known
  userStats: null,
  getAllUsers: null,
  getUserEmails: null,
};

function resetRpcSupport() {
  _rpcSupport.dashboardSummary = null;
  _rpcSupport.userStats = null;
  _rpcSupport.getAllUsers = null;
  _rpcSupport.getUserEmails = null;
}

// ─── Local Snapshot Persistence (IndexedDB + localStorage fallback) ──

function getSnapshotKey(userId = currentUser?.id) {
  return userId ? `v${PERSIST_SCHEMA_VERSION}:${userId}` : null;
}

function openSnapshotDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(PERSIST_DB_NAME, PERSIST_SCHEMA_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PERSIST_STORE_NAME)) {
        db.createObjectStore(PERSIST_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

async function readPersistedSnapshot(userId = currentUser?.id) {
  const key = getSnapshotKey(userId);
  if (!key) return null;

  try {
    const db = await openSnapshotDb();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(PERSIST_STORE_NAME, 'readonly');
      const req = tx.objectStore(PERSIST_STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (record && record.version === PERSIST_SCHEMA_VERSION && record.userId === userId) {
      return record;
    }
  } catch {
    // Fall through to localStorage fallback
  }

  try {
    const raw = localStorage.getItem(PERSIST_LS_PREFIX + key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === PERSIST_SCHEMA_VERSION && parsed.userId === userId) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage read failures
  }

  return null;
}

async function savePersistedSnapshot(state, userId = currentUser?.id) {
  const key = getSnapshotKey(userId);
  if (!key || !state) return;

  const snapshot = {
    version: PERSIST_SCHEMA_VERSION,
    userId,
    savedAt: Date.now(),
    lastFullSyncAt: state.lastFullSyncAt || Date.now(),
    lastDeltaSyncAt: state.lastDeltaSyncAt || Date.now(),
    mode: state.mode,
    stats: state.stats,
    overview: state.overview,
    summaryPoems: state.summaryPoems,
    summaryComments: state.summaryComments,
    summaryLikes: state.summaryLikes,
    recentComments: state.recentComments,
    prompts: state.prompts,
    registeredUsers: state.registeredUsers,
    userRows: state.userRows,
    poemMap,
    userEmailMap,
    missingAuthUserIds: [...missingAuthUserIds],
  };

  try {
    const db = await openSnapshotDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PERSIST_STORE_NAME, 'readwrite');
      tx.objectStore(PERSIST_STORE_NAME).put(snapshot, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return;
  } catch {
    // Fall through to localStorage fallback
  }

  try {
    localStorage.setItem(PERSIST_LS_PREFIX + key, JSON.stringify(snapshot));
  } catch {
    // Ignore quota errors if fallback storage is full
  }
}

async function clearPersistedSnapshot(userId = currentUser?.id) {
  const key = getSnapshotKey(userId);
  if (!key) return;

  try {
    const db = await openSnapshotDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PERSIST_STORE_NAME, 'readwrite');
      tx.objectStore(PERSIST_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }

  try {
    localStorage.removeItem(PERSIST_LS_PREFIX + key);
  } catch {
    // Ignore
  }
}

// Generation counters prevent stale in-flight requests from updating the DOM or burning quota
let _loadGeneration = 0;
let _tabRequestSeq = { poems: 0, comments: 0, likes: 0, users: 0 };

function createAbortedError() {
  const err = new Error('Request superseded');
  err.__aborted = true;
  return err;
}

function isAbortedError(err) {
  return Boolean(err && err.__aborted);
}

// ─── Rate-Limit-Safe Request Scheduler ───────────────────────

let _activeRequests = 0;
let _lastRequestStart = 0;
let _currentGapMs = BASE_REQUEST_GAP_MS;
const _requestQueue = [];
let _queueTimer = null;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _pumpQueue() {
  if (_queueTimer) {
    clearTimeout(_queueTimer);
    _queueTimer = null;
  }

  while (_activeRequests < MAX_CONCURRENT_REQUESTS && _requestQueue.length > 0) {
    const now = Date.now();
    const waitMs = Math.max(0, _lastRequestStart + _currentGapMs - now);
    if (waitMs > 0) {
      _queueTimer = setTimeout(_pumpQueue, waitMs);
      return;
    }

    const item = _requestQueue.shift();
    if (item.isStale && item.isStale()) {
      item.reject(createAbortedError());
      continue;
    }

    _activeRequests++;
    _lastRequestStart = Date.now();

    Promise.resolve()
      .then(item.fn)
      .then(item.resolve, item.reject)
      .finally(() => {
        _activeRequests--;
        _pumpQueue();
      });
  }
}

function scheduleRequest(fn, isStale = null) {
  return new Promise((resolve, reject) => {
    _requestQueue.push({ fn, resolve, reject, isStale });
    _pumpQueue();
  });
}

function isMissingRpcError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const status = Number(error.status || error.statusCode || 0);
  const msg = String(error.message || '').toLowerCase();
  return (
    status === 404 ||
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('could not find the function') ||
    msg.includes('function') && msg.includes('does not exist')
  );
}

function isRetryableError(error) {
  if (!error || isMissingRpcError(error)) return false;
  const status = Number(error.status || error.statusCode || error.code || 0);
  if (status === 429 || status === 408 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(error.message || error.details || error.hint || error).toLowerCase();
  return (
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('429') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('temporarily unavailable')
  );
}

/**
 * Execute a Supabase query through the concurrency-limited scheduler with
 * automatic exponential backoff + jitter on rate-limit / transient errors.
 */
async function executeQuery(queryFn, { generation = null, onRetry = null, isCancelled = null } = {}) {
  const isStale = () =>
    (generation !== null && generation !== _loadGeneration) ||
    Boolean(isCancelled && isCancelled());

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (isStale()) throw createAbortedError();

    let result;
    let thrown = null;
    try {
      result = await scheduleRequest(queryFn, isStale);
    } catch (err) {
      if (isAbortedError(err)) throw err;
      thrown = err;
    }

    const err = thrown || result?.error || null;
    if (!err) {
      // Gently relax adaptive gap back toward baseline on success
      _currentGapMs = Math.max(BASE_REQUEST_GAP_MS, Math.floor(_currentGapMs * 0.85));
      return result;
    }

    if (!isRetryableError(err) || attempt === MAX_RETRIES) {
      if (thrown) throw thrown;
      return result;
    }

    // Back off global pacing so subsequent requests do not keep tripping rate limits
    _currentGapMs = Math.min(MAX_REQUEST_GAP_MS, Math.max(_currentGapMs * 2, 250));
    const delayMs = Math.min(10000, 600 * (2 ** attempt) + Math.floor(Math.random() * 250));
    if (onRetry) onRetry(attempt + 1, delayMs, err);
    await sleep(delayMs);
  }
}

// ─── Adaptive Full-Table & RPC Paginators ────────────────────

/**
 * Fetch EVERY row of a table across Supabase's PostgREST max_rows cap.
 * - Reads exact total count on page 1 only (avoids separate HEAD count query).
 * - Adapts automatically if server max_rows is lower than 1,000.
 * - Uses deterministic secondary ordering by `id` + deduplication so rows are
 *   never skipped or duplicated across page boundaries.
 */
async function fetchAllRows(table, columns, {
  orderBy = 'created_at',
  ascending = false,
  idColumn = 'id',
  applyFilter = null,
  generation = null,
  isCancelled = null,
  onProgress = null,
  onRetry = null,
  onIncomplete = null,
} = {}) {
  const rows = [];
  const seenIds = new Set();
  let offset = 0;
  let totalCount = null;
  let pageSize = SUPABASE_PAGE_SIZE;
  let emptyRetries = 0;

  while (true) {
    const isFirstPage = offset === 0;
    const from = offset;
    const to = offset + pageSize - 1;

    const { data, error, count } = await executeQuery(
      () => {
        let q = supabase
          .from(table)
          .select(columns, isFirstPage ? { count: 'exact' } : undefined);
        if (applyFilter) q = applyFilter(q);
        q = q.order(orderBy, { ascending });
        if (idColumn && idColumn !== orderBy) {
          q = q.order(idColumn, { ascending });
        }
        return q.range(from, to);
      },
      { generation, isCancelled, onRetry }
    );

    if (error) throw error;
    const batch = Array.isArray(data) ? data : [];
    if (isFirstPage && typeof count === 'number') {
      totalCount = count;
    }

    for (const row of batch) {
      if (idColumn && row && row[idColumn] !== undefined) {
        if (seenIds.has(row[idColumn])) continue;
        seenIds.add(row[idColumn]);
      }
      rows.push(row);
    }

    offset += batch.length;
    if (onProgress) onProgress(rows.length, totalCount);

    if (batch.length === 0) {
      if (totalCount !== null && offset < totalCount) {
        if (emptyRetries < 1) {
          emptyRetries++;
          await sleep(300);
          continue;
        }
        if (onIncomplete) onIncomplete({ loaded: rows.length, expected: totalCount });
      }
      break;
    }
    emptyRetries = 0;

    if (totalCount !== null) {
      if (offset >= totalCount) break;
      // If PostgREST returned fewer rows than requested while more remain,
      // adapt to the server's actual max_rows setting.
      if (batch.length < pageSize) {
        pageSize = batch.length;
      }
    } else if (batch.length < pageSize) {
      break;
    }
  }

  return rows;
}

/**
 * Paginate a set-returning Supabase RPC across PostgREST's max_rows limit.
 * Returns null if the RPC does not exist.
 */
async function fetchAllRpcRows(fnName, params = {}, {
  idColumn = 'id',
  generation = null,
  isCancelled = null,
  onProgress = null,
  onRetry = null,
  onIncomplete = null,
} = {}) {
  const rows = [];
  const seenIds = new Set();
  let offset = 0;
  let totalCount = null;
  let pageSize = SUPABASE_PAGE_SIZE;
  let emptyRetries = 0;

  while (true) {
    const isFirstPage = offset === 0;
    const from = offset;
    const to = offset + pageSize - 1;

    const { data, error, count } = await executeQuery(
      () => supabase.rpc(fnName, params, isFirstPage ? { count: 'exact' } : undefined).range(from, to),
      { generation, isCancelled, onRetry }
    );

    if (error) {
      if (isMissingRpcError(error)) return null;
      throw error;
    }

    const batch = Array.isArray(data) ? data : [];
    if (isFirstPage && typeof count === 'number') {
      totalCount = count;
    }

    for (const row of batch) {
      if (!row) continue;
      if (idColumn && row[idColumn] !== undefined) {
        if (seenIds.has(row[idColumn])) continue;
        seenIds.add(row[idColumn]);
      }
      rows.push(row);
    }

    offset += batch.length;
    if (onProgress) onProgress(rows.length, totalCount);

    if (batch.length === 0) {
      if (totalCount !== null && offset < totalCount) {
        if (emptyRetries < 1) {
          emptyRetries++;
          await sleep(300);
          continue;
        }
        if (onIncomplete) onIncomplete({ loaded: rows.length, expected: totalCount });
      }
      break;
    }
    emptyRetries = 0;

    if (totalCount !== null) {
      if (offset >= totalCount) break;
      if (batch.length < pageSize) {
        pageSize = batch.length;
      }
    } else if (batch.length < pageSize) {
      break;
    }
  }

  return rows;
}

// ─── Data Fetching & Hydration Helpers ───────────────────────

/**
 * Fetch user emails via RPC in safe chunks so large user sets never exceed
 * payload limits or the 1,000-row PostgREST response cap.
 * - Filters to valid UUIDs so a malformed ID cannot fail an entire batch
 * - Bisects and continues past any failing batch instead of aborting early
 * - Tracks UUIDs confirmed absent from auth.users to avoid redundant re-queries
 */
async function fetchUserEmails(userIds, { generation = null, isCancelled = null, onRetry = null, onWarning = null } = {}) {
  const uniqueMissing = [
    ...new Set(
      (userIds || [])
        .map(normalizeUserId)
        .filter(
          id =>
            id &&
            UUID_REGEX.test(id) &&
            getUserEmail(id) === undefined &&
            !missingAuthUserIds.has(id)
        )
    ),
  ];
  if (!uniqueMissing.length || _rpcSupport.getUserEmails === false) return {};

  const map = {};
  let failedCount = 0;

  async function processChunk(chunk) {
    if (!chunk.length || _rpcSupport.getUserEmails === false) return;
    try {
      const { data, error, count } = await executeQuery(
        () => supabase.rpc('get_user_emails', { user_ids: chunk }, { count: 'exact' }),
        { generation, isCancelled, onRetry }
      );
      if (error) {
        if (isMissingRpcError(error)) {
          _rpcSupport.getUserEmails = false;
          console.warn('[Admin] get_user_emails RPC not available. User emails will not be shown. See admin.js for setup SQL.');
          return;
        }
        throw error;
      }
      _rpcSupport.getUserEmails = true;
      const rows = Array.isArray(data) ? data : (data ? [data] : []);
      const foundIds = new Set();
      rows.forEach(row => {
        if (!row) return;
        const uid = normalizeUserId(row.id || row.user_id);
        if (!uid) return;
        const email = row.email ?? row.user_email ?? '';
        foundIds.add(uid);
        map[uid] = email;
        setUserEmail(uid, email);
      });

      const unreturned = chunk.filter(id => !foundIds.has(id));
      // If PostgREST truncated the RPC response (max_rows < chunk size), split and fetch the rest
      if (unreturned.length > 0 && typeof count === 'number' && rows.length < count && chunk.length > 1) {
        const mid = Math.ceil(unreturned.length / 2);
        await processChunk(unreturned.slice(0, mid));
        await processChunk(unreturned.slice(mid));
        return;
      }

      // Mark UUIDs not returned by a complete auth.users lookup so pagination doesn't re-query them
      for (const id of unreturned) {
        missingAuthUserIds.add(id);
      }
    } catch (e) {
      if (isAbortedError(e)) throw e;
      if (chunk.length > 1) {
        // Isolate any problematic ID or oversized batch by splitting in half
        const mid = Math.ceil(chunk.length / 2);
        await processChunk(chunk.slice(0, mid));
        await processChunk(chunk.slice(mid));
        return;
      }
      failedCount++;
      console.warn('[Admin] Failed to fetch user email for ID:', chunk[0], e.message || e);
    }
  }

  for (let i = 0; i < uniqueMissing.length; i += EMAIL_RPC_BATCH_SIZE) {
    if (_rpcSupport.getUserEmails === false) break;
    await processChunk(uniqueMissing.slice(i, i + EMAIL_RPC_BATCH_SIZE));
  }

  if (failedCount > 0 && onWarning) {
    onWarning(`Could not load emails for ${failedCount} user${failedCount === 1 ? '' : 's'} — click Full Refresh to retry.`);
  }

  return map;
}

/**
 * Fetch ALL registered users (id + email) via paginated RPC.
 * Falls back gracefully if the function doesn't exist.
 */
async function fetchRegisteredUsers({ generation = null, isCancelled = null, onProgress = null, onRetry = null, onWarning = null } = {}) {
  if (_rpcSupport.getAllUsers === false) return [];
  try {
    const rows = await fetchAllRpcRows('get_all_users', {}, {
      idColumn: 'id',
      generation,
      isCancelled,
      onProgress,
      onRetry,
      onIncomplete: ({ loaded, expected }) => {
        if (onWarning) {
          onWarning(`Loaded ${loaded.toLocaleString()} of ${expected.toLocaleString()} registered users — click Full Refresh to retry.`);
        }
      },
    });
    if (rows === null) {
      _rpcSupport.getAllUsers = false;
      console.warn('[Admin] get_all_users RPC not available. Users tab will show only users with activity. See admin.js for setup SQL.');
      return [];
    }
    _rpcSupport.getAllUsers = true;
    return rows
      .map(u => {
        if (!u) return null;
        const id = normalizeUserId(u.id || u.user_id);
        if (!id) return null;
        return { ...u, id, email: u.email ?? u.user_email ?? '' };
      })
      .filter(Boolean);
  } catch (e) {
    if (isAbortedError(e)) throw e;
    console.warn('[Admin] get_all_users RPC failed:', e.message || e);
    if (onWarning) {
      onWarning('Could not load all registered users — some emails may be missing. Click Full Refresh to retry.');
    }
    return [];
  }
}

/**
 * Ensure poem titles exist in poemMap for a set of poem IDs (fetches only missing ones).
 */
async function ensurePoemTitles(poemIds, { generation = null, isCancelled = null } = {}) {
  const missing = [...new Set(poemIds.filter(id => id && !poemMap[id]))];
  if (!missing.length) return;

  for (let i = 0; i < missing.length; i += EMAIL_RPC_BATCH_SIZE) {
    const chunk = missing.slice(i, i + EMAIL_RPC_BATCH_SIZE);
    const { data, error } = await executeQuery(
      () => supabase.from('poems').select('id,title,user_id,views_count,created_at').in('id', chunk),
      { generation, isCancelled }
    );
    if (!error && Array.isArray(data)) {
      data.forEach(p => { if (p && p.id) poemMap[p.id] = p; });
    }
  }
}

/**
 * Try optional single-call SQL RPC for instant dashboard stats & leaderboards.
 * Returns null if the RPC has not been installed in Supabase yet.
 */
async function tryFetchDashboardSummaryRpc({ generation = null, isCancelled = null, onRetry = null } = {}) {
  if (_rpcSupport.dashboardSummary === false) return null;
  try {
    const { data, error } = await executeQuery(
      () => supabase.rpc('get_admin_dashboard_summary'),
      { generation, isCancelled, onRetry }
    );
    if (error) {
      if (isMissingRpcError(error)) {
        _rpcSupport.dashboardSummary = false;
        return null;
      }
      throw error;
    }
    if (!data || typeof data !== 'object') {
      return null;
    }
    _rpcSupport.dashboardSummary = true;
    return data;
  } catch (e) {
    if (isAbortedError(e)) throw e;
    // Leave _rpcSupport.dashboardSummary untouched on transient errors so Refresh can retry
    console.warn('[Admin] get_admin_dashboard_summary RPC failed, using paginated fallback:', e.message || e);
    return null;
  }
}

/**
 * Try optional SQL RPC for per-user aggregated activity counts (used in RPC mode).
 */
async function tryFetchUserStatsRpc({ generation = null, onRetry = null, onWarning = null } = {}) {
  if (_rpcSupport.userStats === false) return null;
  try {
    const rows = await fetchAllRpcRows('get_admin_user_stats', {}, {
      idColumn: 'user_id',
      generation,
      onRetry,
      onIncomplete: ({ loaded, expected }) => {
        if (onWarning) {
          onWarning(`Loaded ${loaded.toLocaleString()} of ${expected.toLocaleString()} user stats rows — click Refresh to retry.`);
        }
      },
    });
    if (rows === null) {
      _rpcSupport.userStats = false;
      return null;
    }
    _rpcSupport.userStats = true;
    return rows;
  } catch (e) {
    if (isAbortedError(e)) throw e;
    // Leave _rpcSupport.userStats untouched on transient errors so Refresh can retry
    console.warn('[Admin] get_admin_user_stats RPC failed, using fallback:', e.message || e);
    return null;
  }
}

async function fetchRecentActivityRows({ generation = null, isCancelled = null, onRetry = null } = {}) {
  const [poemsRes, commentsRes, likesRes] = await Promise.all([
    executeQuery(
      () => supabase
        .from('poems')
        .select('id,title,user_id,created_at')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(15),
      { generation, isCancelled, onRetry }
    ),
    executeQuery(
      () => supabase
        .from('comments')
        .select('id,poem_id,user_id,comment_text,created_at')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(15),
      { generation, isCancelled, onRetry }
    ),
    executeQuery(
      () => supabase
        .from('likes')
        .select('id,poem_id,user_id,created_at')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(15),
      { generation, isCancelled, onRetry }
    ),
  ]);

  if (poemsRes.error) throw poemsRes.error;
  if (commentsRes.error) throw commentsRes.error;
  if (likesRes.error) throw likesRes.error;

  return {
    recentPoems: poemsRes.data || [],
    recentComments: commentsRes.data || [],
    recentLikes: likesRes.data || [],
  };
}

async function fetchAllPrompts({ generation = null, isCancelled = null, onProgress = null, onRetry = null } = {}) {
  try {
    return await fetchAllRows('prompts', PROMPT_COLS, {
      orderBy: 'active_date',
      ascending: false,
      idColumn: 'id',
      generation,
      isCancelled,
      onProgress,
      onRetry,
    });
  } catch (err) {
    if (isAbortedError(err)) throw err;
    // Gracefully handle if prompts table doesn't exist
    return [];
  }
}

// ─── Dashboard Data Loader & Aggregators ─────────────────────

function computeOverviewFromSummary(state) {
  const { summaryPoems, summaryComments, summaryLikes, recentComments } = state;

  const topViewed = [...summaryPoems]
    .sort((a, b) => (b.views_count || 0) - (a.views_count || 0))
    .slice(0, 5)
    .map(p => ({ id: p.id, title: p.title, count: p.views_count || 0 }));

  const likeCounts = new Map();
  for (const l of summaryLikes) {
    likeCounts.set(l.poem_id, (likeCounts.get(l.poem_id) || 0) + 1);
  }
  const topLiked = [...summaryPoems]
    .sort((a, b) => (likeCounts.get(b.id) || 0) - (likeCounts.get(a.id) || 0))
    .slice(0, 5)
    .map(p => ({ id: p.id, title: p.title, count: likeCounts.get(p.id) || 0 }));

  const commentCounts = new Map();
  for (const c of summaryComments) {
    commentCounts.set(c.poem_id, (commentCounts.get(c.poem_id) || 0) + 1);
  }
  const topCommented = [...summaryPoems]
    .sort((a, b) => (commentCounts.get(b.id) || 0) - (commentCounts.get(a.id) || 0))
    .slice(0, 5)
    .map(p => ({ id: p.id, title: p.title, count: commentCounts.get(p.id) || 0 }));

  const activities = [
    ...summaryPoems.slice(0, 15).map(p => ({
      type: 'poem',
      title: p.title,
      user: p.user_id,
      time: p.created_at,
    })),
    ...recentComments.slice(0, 15).map(c => ({
      type: 'comment',
      title: poemMap[c.poem_id]?.title || 'Unknown poem',
      user: c.user_id,
      time: c.created_at,
      text: c.comment_text,
    })),
    ...summaryLikes.slice(0, 15).map(l => ({
      type: 'like',
      title: poemMap[l.poem_id]?.title || 'Unknown poem',
      user: l.user_id,
      time: l.created_at,
    })),
  ]
    .sort((a, b) => new Date(b.time) - new Date(a.time))
    .slice(0, 12);

  return { topViewed, topLiked, topCommented, activities };
}

function computeUserRowsFromSummary(state) {
  const { summaryPoems, summaryComments, summaryLikes, registeredUsers } = state;

  const userSet = new Set(registeredUsers.map(u => u.id).filter(Boolean));
  if (!userSet.size) {
    for (const p of summaryPoems) if (p.user_id) userSet.add(p.user_id);
    for (const c of summaryComments) if (c.user_id) userSet.add(c.user_id);
    for (const l of summaryLikes) if (l.user_id) userSet.add(l.user_id);
  }

  const statsMap = new Map();
  const ensure = (uid) => {
    let entry = statsMap.get(uid);
    if (!entry) {
      entry = { id: uid, poems: 0, comments: 0, likes: 0, lastActive: null, lastActiveMs: 0 };
      statsMap.set(uid, entry);
    }
    return entry;
  };

  for (const uid of userSet) ensure(uid);

  const bump = (uid, field, createdAt) => {
    if (!uid) return;
    const entry = ensure(uid);
    entry[field]++;
    if (createdAt) {
      const ms = Date.parse(createdAt);
      if (ms && ms > entry.lastActiveMs) {
        entry.lastActiveMs = ms;
        entry.lastActive = createdAt;
      }
    }
  };

  for (const p of summaryPoems) bump(p.user_id, 'poems', p.created_at);
  for (const c of summaryComments) bump(c.user_id, 'comments', c.created_at);
  for (const l of summaryLikes) bump(l.user_id, 'likes', l.created_at);

  return [...statsMap.values()].sort((a, b) => {
    const diff = (b.poems + b.comments + b.likes) - (a.poems + a.comments + a.likes);
    if (diff !== 0) return diff;
    return b.lastActiveMs - a.lastActiveMs;
  });
}

function invalidatePageCaches(tabs = ['poems', 'comments', 'likes']) {
  for (const tab of tabs) {
    if (_pageCache[tab]) _pageCache[tab].clear();
  }
}

function getLatestCreatedAt(rows) {
  let latest = null;
  let latestMs = -Infinity;
  for (const row of (rows || [])) {
    if (!row || !row.created_at) continue;
    const ms = Date.parse(row.created_at);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latest = row.created_at;
    }
  }
  return latest;
}

function mergeRowsDesc(existing, incoming) {
  const byId = new Map();
  let addedCount = 0;
  for (const row of (existing || [])) {
    if (row && row.id !== undefined) byId.set(row.id, row);
  }
  for (const row of (incoming || [])) {
    if (!row || row.id === undefined) continue;
    if (!byId.has(row.id)) addedCount++;
    byId.set(row.id, row);
  }
  const rows = [...byId.values()].sort((a, b) => {
    const diff = (Date.parse(b.created_at || 0) || 0) - (Date.parse(a.created_at || 0) || 0);
    if (diff !== 0) return diff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
  return { rows, addedCount };
}

function hydrateStateFromSnapshot(snapshot) {
  poemMap = { ...(snapshot.poemMap || {}) };
  userEmailMap = { ...(snapshot.userEmailMap || {}) };
  missingAuthUserIds = new Set(Array.isArray(snapshot.missingAuthUserIds) ? snapshot.missingAuthUserIds : []);

  return {
    mode: snapshot.mode || 'full-summary',
    warnings: [],
    lastFullSyncAt: snapshot.lastFullSyncAt || snapshot.savedAt || Date.now(),
    lastDeltaSyncAt: snapshot.lastDeltaSyncAt || snapshot.savedAt || Date.now(),
    lastDeltaAdded: 0,
    stats: { ...(snapshot.stats || {}) },
    overview: snapshot.overview || null,
    summaryPoems: Array.isArray(snapshot.summaryPoems) ? snapshot.summaryPoems : null,
    summaryComments: Array.isArray(snapshot.summaryComments) ? snapshot.summaryComments : null,
    summaryLikes: Array.isArray(snapshot.summaryLikes) ? snapshot.summaryLikes : null,
    recentComments: Array.isArray(snapshot.recentComments) ? snapshot.recentComments : [],
    prompts: Array.isArray(snapshot.prompts) ? snapshot.prompts : [],
    registeredUsers: Array.isArray(snapshot.registeredUsers) ? snapshot.registeredUsers : [],
    userRows: Array.isArray(snapshot.userRows) ? snapshot.userRows : null,
  };
}

/**
 * Check if new registered users signed up since our cached snapshot, and fetch
 * ONLY the newest delta rows (get_all_users is ordered created_at DESC).
 */
async function fetchIncrementalRegisteredUsers(existingUsers, { generation, isCancelled, onRetry } = {}) {
  if (_rpcSupport.getAllUsers === false) return { users: existingUsers, addedCount: 0 };
  const currentList = Array.isArray(existingUsers) ? existingUsers : [];

  try {
    const { data, error, count } = await executeQuery(
      () => supabase.rpc('get_all_users', {}, { count: 'exact' }).range(0, 0),
      { generation, isCancelled, onRetry }
    );
    if (error) {
      if (isMissingRpcError(error)) {
        _rpcSupport.getAllUsers = false;
        return { users: currentList, addedCount: 0 };
      }
      throw error;
    }
    _rpcSupport.getAllUsers = true;

    const total = typeof count === 'number' ? count : null;
    if (total === null || total <= currentList.length) {
      return { users: currentList, addedCount: 0 };
    }

    const diff = total - currentList.length;
    const fetched = [];
    if (diff === 1 && Array.isArray(data) && data.length === 1) {
      fetched.push(data[0]);
    } else {
      let offset = 0;
      let pageSize = Math.min(diff, SUPABASE_PAGE_SIZE);
      while (offset < diff) {
        const to = Math.min(diff - 1, offset + pageSize - 1);
        const pageRes = await executeQuery(
          () => supabase.rpc('get_all_users', {}).range(offset, to),
          { generation, isCancelled, onRetry }
        );
        if (pageRes.error) throw pageRes.error;
        const batch = Array.isArray(pageRes.data) ? pageRes.data : [];
        if (batch.length === 0) break;
        fetched.push(...batch);
        offset += batch.length;
        if (batch.length < pageSize) pageSize = batch.length;
      }
    }

    const byId = new Map(currentList.filter(u => u && u.id).map(u => [normalizeUserId(u.id), u]));
    let addedCount = 0;
    for (const raw of fetched) {
      if (!raw) continue;
      const id = normalizeUserId(raw.id || raw.user_id);
      if (!id) continue;
      const email = raw.email ?? raw.user_email ?? '';
      if (!byId.has(id)) addedCount++;
      byId.set(id, { ...raw, id, email });
      setUserEmail(id, email);
    }

    // If get_all_users() isn't sorted newest-first, range(0, diff - 1) may overlap existing rows;
    // fall back to full fetch so no new users are missed.
    if (addedCount < diff) {
      const allUsers = await fetchRegisteredUsers({ generation, isCancelled, onRetry });
      if (allUsers.length) {
        for (const u of allUsers) {
          if (u.id) setUserEmail(u.id, u.email || '');
        }
        return { users: allUsers, addedCount: Math.max(0, allUsers.length - currentList.length) };
      }
    }

    return { users: [...byId.values()], addedCount };
  } catch (e) {
    if (isAbortedError(e)) throw e;
    console.warn('[Admin] Incremental user check failed:', e.message || e);
    return { users: currentList, addedCount: 0 };
  }
}

/**
 * Lightweight incremental sync on top of a persisted snapshot:
 * fetches ONLY rows newer than our cached cursors + any missing user emails.
 */
async function syncIncrementalDashboard(state, { generation, isCancelled, setStatus, onRetry }) {
  const warnings = [];
  const addWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };

  setStatus('Checking for new activity…');

  try {
    if (state.mode === 'rpc') {
      const rpcSummary = await tryFetchDashboardSummaryRpc({ generation, isCancelled, onRetry });
      if (!rpcSummary) {
        state.warnings = ['Showing cached data — click Refresh for a full sync.'];
        return state;
      }

      const prevStats = state.stats || {};
      const nextStats = {
        totalPoems: Number(rpcSummary.total_poems) || 0,
        totalComments: Number(rpcSummary.total_comments) || 0,
        totalLikes: Number(rpcSummary.total_likes) || 0,
        totalViews: Number(rpcSummary.total_views) || 0,
        totalUsers: Number(rpcSummary.total_users) || state.registeredUsers.length || 0,
      };

      const countsChanged =
        prevStats.totalPoems !== nextStats.totalPoems ||
        prevStats.totalComments !== nextStats.totalComments ||
        prevStats.totalLikes !== nextStats.totalLikes ||
        prevStats.totalUsers !== nextStats.totalUsers;

      const userSyncPromise =
        nextStats.totalUsers > (state.registeredUsers?.length || 0)
          ? fetchIncrementalRegisteredUsers(state.registeredUsers, { generation, isCancelled, onRetry })
          : Promise.resolve({ users: state.registeredUsers || [], addedCount: 0 });

      const recentPromise = countsChanged
        ? fetchRecentActivityRows({ generation, isCancelled, onRetry })
        : Promise.resolve(null);

      const [userSync, recent] = await Promise.all([userSyncPromise, recentPromise]);
      state.registeredUsers = userSync.users;
      nextStats.totalUsers = state.registeredUsers.length || nextStats.totalUsers;

      for (const list of [rpcSummary.top_viewed, rpcSummary.top_liked, rpcSummary.top_commented, recent?.recentPoems]) {
        for (const p of (list || [])) {
          if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p };
        }
      }

      if (recent) {
        const neededPoemIds = [
          ...recent.recentComments.map(c => c.poem_id),
          ...recent.recentLikes.map(l => l.poem_id),
        ];
        const recentUserIds = [
          ...recent.recentPoems.map(p => p.user_id),
          ...recent.recentComments.map(c => c.user_id),
          ...recent.recentLikes.map(l => l.user_id),
        ];
        await Promise.all([
          ensurePoemTitles(neededPoemIds, { generation, isCancelled }),
          fetchUserEmails(recentUserIds, { generation, isCancelled, onRetry, onWarning: addWarning }),
        ]);

        state.recentComments = recent.recentComments;
        state.overview = {
          topViewed: (rpcSummary.top_viewed || []).map(p => ({ id: p.id, title: p.title, count: Number(p.views_count || p.count) || 0 })),
          topLiked: (rpcSummary.top_liked || []).map(p => ({ id: p.id, title: p.title, count: Number(p.like_count || p.count) || 0 })),
          topCommented: (rpcSummary.top_commented || []).map(p => ({ id: p.id, title: p.title, count: Number(p.comment_count || p.count) || 0 })),
          activities: [
            ...recent.recentPoems.map(p => ({ id: p.id, poemId: p.id, type: 'poem', title: p.title, user: p.user_id, time: p.created_at })),
            ...recent.recentComments.map(c => ({
              id: c.id,
              poemId: c.poem_id,
              type: 'comment',
              title: poemMap[c.poem_id]?.title || 'Unknown poem',
              user: c.user_id,
              time: c.created_at,
              text: c.comment_text,
            })),
            ...recent.recentLikes.map(l => ({
              id: l.id,
              poemId: l.poem_id,
              type: 'like',
              title: poemMap[l.poem_id]?.title || 'Unknown poem',
              user: l.user_id,
              time: l.created_at,
            })),
          ]
            .sort((a, b) => new Date(b.time) - new Date(a.time))
            .slice(0, 12),
        };
      } else if (state.overview) {
        state.overview = {
          ...state.overview,
          topViewed: (rpcSummary.top_viewed || []).map(p => ({ id: p.id, title: p.title, count: Number(p.views_count || p.count) || 0 })),
          topLiked: (rpcSummary.top_liked || []).map(p => ({ id: p.id, title: p.title, count: Number(p.like_count || p.count) || 0 })),
          topCommented: (rpcSummary.top_commented || []).map(p => ({ id: p.id, title: p.title, count: Number(p.comment_count || p.count) || 0 })),
        };
      }

      if (countsChanged) {
        invalidatePageCaches();
        state.userRows = null;
      }

      state.stats = nextStats;
      state.lastDeltaSyncAt = Date.now();
      state.warnings = warnings;
      savePersistedSnapshot(state);
      return state;
    }

    // Full-summary mode: fetch ONLY new rows created at/after each cached cursor
    const poemsCursor = getLatestCreatedAt(state.summaryPoems);
    const commentsCursor = getLatestCreatedAt(state.summaryComments);
    const likesCursor = getLatestCreatedAt(state.summaryLikes);

    const [newPoems, newComments, newLikes, userSync] = await Promise.all([
      fetchAllRows('poems', POEM_SUMMARY_COLS, {
        orderBy: 'created_at',
        ascending: false,
        idColumn: 'id',
        applyFilter: poemsCursor ? (q) => q.gte('created_at', poemsCursor) : null,
        generation,
        isCancelled,
        onRetry,
      }),
      fetchAllRows('comments', COMMENT_SUMMARY_COLS, {
        orderBy: 'created_at',
        ascending: false,
        idColumn: 'id',
        applyFilter: commentsCursor ? (q) => q.gte('created_at', commentsCursor) : null,
        generation,
        isCancelled,
        onRetry,
      }),
      fetchAllRows('likes', LIKE_COLS, {
        orderBy: 'created_at',
        ascending: false,
        idColumn: 'id',
        applyFilter: likesCursor ? (q) => q.gte('created_at', likesCursor) : null,
        generation,
        isCancelled,
        onRetry,
      }),
      fetchIncrementalRegisteredUsers(state.registeredUsers, { generation, isCancelled, onRetry }),
    ]);

    const poemsMerged = mergeRowsDesc(state.summaryPoems, newPoems);
    const commentsMerged = mergeRowsDesc(state.summaryComments, newComments);
    const likesMerged = mergeRowsDesc(state.summaryLikes, newLikes);

    state.summaryPoems = poemsMerged.rows;
    state.summaryComments = commentsMerged.rows;
    state.summaryLikes = likesMerged.rows;
    state.registeredUsers = userSync.users;

    for (const p of newPoems) {
      if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p };
    }

    // Fetch full comment_text ONLY for newly arrived comments (for Overview recent activity)
    if (commentsMerged.addedCount > 0) {
      const existingCommentIds = new Set((state.recentComments || []).map(c => c.id));
      const newCommentIds = newComments
        .filter(c => c && c.id && !existingCommentIds.has(c.id))
        .slice(0, 15)
        .map(c => c.id);
      if (newCommentIds.length) {
        const { data: fullComments } = await executeQuery(
          () => supabase.from('comments').select(COMMENT_TABLE_COLS).in('id', newCommentIds),
          { generation, isCancelled, onRetry }
        );
        if (Array.isArray(fullComments) && fullComments.length) {
          state.recentComments = mergeRowsDesc(state.recentComments, fullComments).rows.slice(0, 15);
        }
      }
    }

    // Hydrate emails ONLY for newly seen or previously unmapped user IDs
    const candidateUserIds = [];
    for (const p of newPoems) if (p.user_id) candidateUserIds.push(p.user_id);
    for (const c of newComments) if (c.user_id) candidateUserIds.push(c.user_id);
    for (const l of newLikes) if (l.user_id) candidateUserIds.push(l.user_id);
    for (const p of state.summaryPoems) if (p.user_id && getUserEmail(p.user_id) === undefined) candidateUserIds.push(p.user_id);
    for (const c of state.summaryComments) if (c.user_id && getUserEmail(c.user_id) === undefined) candidateUserIds.push(c.user_id);
    for (const l of state.summaryLikes) if (l.user_id && getUserEmail(l.user_id) === undefined) candidateUserIds.push(l.user_id);

    if (candidateUserIds.length && _rpcSupport.getUserEmails !== false) {
      await fetchUserEmails(candidateUserIds, { generation, isCancelled, onRetry, onWarning: addWarning });
    }

    const activeUserIds = new Set();
    for (const p of state.summaryPoems) if (p.user_id) activeUserIds.add(p.user_id);
    for (const c of state.summaryComments) if (c.user_id) activeUserIds.add(c.user_id);
    for (const l of state.summaryLikes) if (l.user_id) activeUserIds.add(l.user_id);

    const totalViews = state.summaryPoems.reduce((sum, p) => sum + (Number(p.views_count) || 0), 0);
    const totalAdded = poemsMerged.addedCount + commentsMerged.addedCount + likesMerged.addedCount + userSync.addedCount;

    state.stats = {
      totalPoems: state.summaryPoems.length,
      totalComments: state.summaryComments.length,
      totalLikes: state.summaryLikes.length,
      totalViews,
      totalUsers: state.registeredUsers.length || activeUserIds.size,
    };
    state.overview = computeOverviewFromSummary(state);
    state.userRows = computeUserRowsFromSummary(state);
    state.lastDeltaSyncAt = Date.now();
    state.lastDeltaAdded = totalAdded;
    state.warnings = warnings;

    if (poemsMerged.addedCount > 0) invalidatePageCaches(['poems']);
    if (commentsMerged.addedCount > 0) invalidatePageCaches(['comments']);
    if (likesMerged.addedCount > 0) invalidatePageCaches(['likes']);

    savePersistedSnapshot(state);
    return state;
  } catch (err) {
    if (isAbortedError(err)) throw err;
    console.warn('[Admin] Incremental sync failed, using cached snapshot:', err.message || err);
    state.warnings = ['Showing cached data — could not check for new items. Click Full Refresh to retry.'];
    return state;
  }
}

async function loadDashboardState({ forceRefresh = false, generation, isCancelled = null, setStatus }) {
  const uid = currentUser?.id;

  // 1) In-memory cache hit within the same tab -> 0 Supabase queries
  if (!forceRefresh && _dashboardCache && _dashboardCache.userId === uid) {
    return _dashboardCache.state;
  }

  const onRetry = (attempt, delayMs) => {
    setStatus(`Supabase rate limit reached — retrying (${attempt}/${MAX_RETRIES}) in ${(delayMs / 1000).toFixed(1)}s…`);
  };

  // 2) Reloaded/reopened tab with a saved local snapshot -> incremental delta sync only
  if (!forceRefresh) {
    const snapshot = await readPersistedSnapshot(uid);
    if (snapshot) {
      const hydrated = hydrateStateFromSnapshot(snapshot);
      const synced = await syncIncrementalDashboard(hydrated, { generation, isCancelled, setStatus, onRetry });
      _dashboardCache = { userId: uid, fetchedAt: Date.now(), state: synced };
      return synced;
    }
  }

  // 3) Full refresh (button click) or very first load on this browser
  if (forceRefresh) {
    _dashboardCache = null;
    resetRpcSupport();
    await clearPersistedSnapshot(uid);
  }
  missingAuthUserIds.clear();
  invalidatePageCaches();

  const warnings = [];
  const addWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };

  const progressText = (label, loaded, total) => {
    if (total && total > loaded) {
      return `Loading ${label} (${loaded.toLocaleString()} / ${total.toLocaleString()})…`;
    }
    return `Loading ${label} (${loaded.toLocaleString()})…`;
  };

  // Fast path: try single-call SQL aggregation RPC if installed
  setStatus('Loading dashboard summary…');
  const rpcSummary = await tryFetchDashboardSummaryRpc({ generation, isCancelled, onRetry });

  if (rpcSummary) {
    const [registeredUsers, prompts, recent] = await Promise.all([
      fetchRegisteredUsers({
        generation,
        isCancelled,
        onProgress: (n, t) => setStatus(progressText('users', n, t)),
        onRetry,
        onWarning: addWarning,
      }),
      fetchAllPrompts({ generation, isCancelled, onRetry }),
      fetchRecentActivityRows({ generation, isCancelled, onRetry }),
    ]);

    poemMap = {};
    for (const list of [rpcSummary.top_viewed, rpcSummary.top_liked, rpcSummary.top_commented, recent.recentPoems]) {
      for (const p of (list || [])) {
        if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p };
      }
    }

    const neededPoemIds = [
      ...recent.recentComments.map(c => c.poem_id),
      ...recent.recentLikes.map(l => l.poem_id),
    ];
    await ensurePoemTitles(neededPoemIds, { generation, isCancelled });

    userEmailMap = {};
    for (const u of registeredUsers) {
      if (u.id) setUserEmail(u.id, u.email || '');
    }
    const recentUserIds = [
      ...recent.recentPoems.map(p => p.user_id),
      ...recent.recentComments.map(c => c.user_id),
      ...recent.recentLikes.map(l => l.user_id),
    ];
    await fetchUserEmails(recentUserIds, { generation, isCancelled, onRetry, onWarning: addWarning });

    const activities = [
      ...recent.recentPoems.map(p => ({ id: p.id, poemId: p.id, type: 'poem', title: p.title, user: p.user_id, time: p.created_at })),
      ...recent.recentComments.map(c => ({
        id: c.id,
        poemId: c.poem_id,
        type: 'comment',
        title: poemMap[c.poem_id]?.title || 'Unknown poem',
        user: c.user_id,
        time: c.created_at,
        text: c.comment_text,
      })),
      ...recent.recentLikes.map(l => ({
        id: l.id,
        poemId: l.poem_id,
        type: 'like',
        title: poemMap[l.poem_id]?.title || 'Unknown poem',
        user: l.user_id,
        time: l.created_at,
      })),
    ]
      .sort((a, b) => new Date(b.time) - new Date(a.time))
      .slice(0, 12);

    const now = Date.now();
    const state = {
      mode: 'rpc',
      warnings,
      lastFullSyncAt: now,
      lastDeltaSyncAt: now,
      lastDeltaAdded: 0,
      stats: {
        totalPoems: Number(rpcSummary.total_poems) || 0,
        totalComments: Number(rpcSummary.total_comments) || 0,
        totalLikes: Number(rpcSummary.total_likes) || 0,
        totalViews: Number(rpcSummary.total_views) || 0,
        totalUsers: registeredUsers.length || Number(rpcSummary.total_users) || 0,
      },
      overview: {
        topViewed: (rpcSummary.top_viewed || []).map(p => ({ id: p.id, title: p.title, count: Number(p.views_count || p.count) || 0 })),
        topLiked: (rpcSummary.top_liked || []).map(p => ({ id: p.id, title: p.title, count: Number(p.like_count || p.count) || 0 })),
        topCommented: (rpcSummary.top_commented || []).map(p => ({ id: p.id, title: p.title, count: Number(p.comment_count || p.count) || 0 })),
        activities,
      },
      summaryPoems: null,
      summaryComments: null,
      summaryLikes: null,
      recentComments: recent.recentComments,
      prompts,
      registeredUsers,
      userRows: null, // Loaded lazily on Users tab
    };

    if (warnings.length === 0) {
      _dashboardCache = { userId: uid, fetchedAt: now, state };
      savePersistedSnapshot(state, uid);
    } else {
      _dashboardCache = null;
    }
    return state;
  }

  // Standard path (zero SQL setup required):
  // Fetch ALL rows across Supabase's 1,000-row limit with minimal column projections
  // through the concurrency-limited, rate-limit-safe scheduler.
  const warnIncomplete = (label) => ({ loaded, expected }) => {
    addWarning(`Loaded ${loaded.toLocaleString()} of ${expected.toLocaleString()} ${label} — click Full Refresh to retry.`);
  };

  const [summaryPoems, summaryComments, summaryLikes, recentCommentsRes, prompts, registeredUsers] = await Promise.all([
    fetchAllRows('poems', POEM_SUMMARY_COLS, {
      orderBy: 'created_at',
      ascending: false,
      idColumn: 'id',
      generation,
      isCancelled,
      onProgress: (n, t) => setStatus(progressText('poems', n, t)),
      onRetry,
      onIncomplete: warnIncomplete('poems'),
    }),
    fetchAllRows('comments', COMMENT_SUMMARY_COLS, {
      orderBy: 'created_at',
      ascending: false,
      idColumn: 'id',
      generation,
      isCancelled,
      onProgress: (n, t) => setStatus(progressText('comments', n, t)),
      onRetry,
      onIncomplete: warnIncomplete('comments'),
    }),
    fetchAllRows('likes', LIKE_COLS, {
      orderBy: 'created_at',
      ascending: false,
      idColumn: 'id',
      generation,
      isCancelled,
      onProgress: (n, t) => setStatus(progressText('likes', n, t)),
      onRetry,
      onIncomplete: warnIncomplete('likes'),
    }),
    executeQuery(
      () => supabase
        .from('comments')
        .select(COMMENT_TABLE_COLS)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(15),
      { generation, isCancelled, onRetry }
    ),
    fetchAllPrompts({
      generation,
      isCancelled,
      onProgress: (n, t) => setStatus(progressText('prompts', n, t)),
      onRetry,
    }),
    fetchRegisteredUsers({
      generation,
      isCancelled,
      onProgress: (n, t) => setStatus(progressText('users', n, t)),
      onRetry,
      onWarning: addWarning,
    }),
  ]);

  if (recentCommentsRes.error) throw recentCommentsRes.error;
  const recentComments = recentCommentsRes.data || [];

  // Rebuild lookup maps from complete datasets
  poemMap = {};
  for (const p of summaryPoems) {
    poemMap[p.id] = p;
  }

  userEmailMap = {};
  if (registeredUsers.length) {
    for (const u of registeredUsers) {
      if (u.id) setUserEmail(u.id, u.email || '');
    }
  }

  const activeUserIds = new Set();
  for (const p of summaryPoems) if (p.user_id) activeUserIds.add(p.user_id);
  for (const c of summaryComments) if (c.user_id) activeUserIds.add(c.user_id);
  for (const l of summaryLikes) if (l.user_id) activeUserIds.add(l.user_id);

  // Fetch emails in batches if get_all_users wasn't available (or for any unmapped IDs)
  const missingEmailIds = [...activeUserIds].filter(id => getUserEmail(id) === undefined);
  if (missingEmailIds.length && _rpcSupport.getUserEmails !== false) {
    setStatus(`Loading user emails (${missingEmailIds.length.toLocaleString()})…`);
    await fetchUserEmails(missingEmailIds, { generation, isCancelled, onRetry, onWarning: addWarning });
  }

  const totalViews = summaryPoems.reduce((sum, p) => sum + (Number(p.views_count) || 0), 0);
  const now = Date.now();

  const state = {
    mode: 'full-summary',
    warnings,
    lastFullSyncAt: now,
    lastDeltaSyncAt: now,
    lastDeltaAdded: 0,
    stats: {
      totalPoems: summaryPoems.length,
      totalComments: summaryComments.length,
      totalLikes: summaryLikes.length,
      totalViews,
      totalUsers: registeredUsers.length || activeUserIds.size,
    },
    summaryPoems,
    summaryComments,
    summaryLikes,
    recentComments,
    prompts,
    registeredUsers,
    overview: null,
    userRows: null,
  };

  state.overview = computeOverviewFromSummary(state);
  state.userRows = computeUserRowsFromSummary(state);

  if (warnings.length === 0) {
    _dashboardCache = { userId: uid, fetchedAt: now, state };
    savePersistedSnapshot(state, uid);
  } else {
    _dashboardCache = null;
  }
  return state;
}

// ─── Server-Side Paginated Table Fetchers ────────────────────

/**
 * Safely format a search value for PostgREST `.or()` ilike filters.
 */
function buildIlikePattern(raw) {
  const cleaned = String(raw || '').replace(/[*%]/g, '');
  if (!cleaned) return null;
  if (/[,()"\\]/.test(cleaned)) {
    const escaped = cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"*${escaped}*"`;
  }
  return `*${cleaned}*`;
}

function findMatchingUserIds(query) {
  const q = query.toLowerCase();
  const matched = [];
  for (const [uid, email] of Object.entries(userEmailMap)) {
    if ((email && email.toLowerCase().includes(q)) || uid.toLowerCase().includes(q)) {
      matched.push(uid);
    }
  }
  return matched;
}

function findMatchingPoemIdsFromMap(query) {
  const q = query.toLowerCase();
  const matched = [];
  for (const [pid, poem] of Object.entries(poemMap)) {
    if (poem && poem.title && poem.title.toLowerCase().includes(q)) {
      matched.push(pid);
    }
  }
  return matched;
}

function matchesPoemTags(tags, qLower) {
  if (!tags) return false;
  if (Array.isArray(tags)) return tags.some(t => t && String(t).toLowerCase().includes(qLower));
  if (typeof tags === 'string') return tags.toLowerCase().includes(qLower);
  return false;
}

/**
 * Fetch a single page (15 rows) of poems with server-side pagination & search.
 */
async function fetchPoemsPage(state, { page = 1, filter = '', userIdFilter = '', generation = null }) {
  const cleanFilter = (filter || '').trim();
  const cacheKey = `${page}|${userIdFilter}|${cleanFilter.toLowerCase()}`;
  if (_pageCache.poems.has(cacheKey)) {
    return _pageCache.poems.get(cacheKey);
  }

  const from = (page - 1) * ITEMS_PER_PAGE;
  const to = from + ITEMS_PER_PAGE - 1;

  // Unfiltered or user-filtered only: direct server-side range query (15 rows)
  if (!cleanFilter) {
    const { data, error, count } = await executeQuery(() => {
      let q = supabase
        .from('poems')
        .select(POEM_TABLE_COLS, { count: 'exact' })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to);
      if (userIdFilter) q = q.eq('user_id', userIdFilter);
      return q;
    }, { generation });
    if (error) throw error;
    const items = data || [];
    items.forEach(p => { if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p }; });
    await fetchUserEmails(items.map(p => p.user_id), { generation });

    const result = { items, total: typeof count === 'number' ? count : items.length };
    _pageCache.poems.set(cacheKey, result);
    return result;
  }

  // Search query: match title, content, tags, user email, and user ID
  const qLower = cleanFilter.toLowerCase();
  const matchedUserIds = userIdFilter ? [] : findMatchingUserIds(cleanFilter);
  const tagPoemIds = state.summaryPoems
    ? state.summaryPoems
        .filter(p => (!userIdFilter || p.user_id === userIdFilter) && matchesPoemTags(p.tags, qLower))
        .map(p => p.id)
    : [];

  // Broad search (e.g. searching "gmail.com" matching >40 users or a popular tag):
  // avoid HTTP 414 URI Too Long by merging summary matches + content matches cleanly
  if (state.summaryPoems && (matchedUserIds.length > MAX_OR_FILTER_IDS || tagPoemIds.length > MAX_OR_FILTER_IDS)) {
    const matchedUserSet = new Set(matchedUserIds);
    const localIds = new Set();

    for (const p of state.summaryPoems) {
      if (userIdFilter && p.user_id !== userIdFilter) continue;
      if (
        (p.title && p.title.toLowerCase().includes(qLower)) ||
        (p.user_id && p.user_id.toLowerCase().includes(qLower)) ||
        matchedUserSet.has(p.user_id) ||
        matchesPoemTags(p.tags, qLower)
      ) {
        localIds.add(p.id);
      }
    }

    // Also find content matches on the server (IDs only, adaptively paginated)
    const contentRows = await fetchAllRows('poems', 'id', {
      orderBy: 'created_at',
      ascending: false,
      idColumn: 'id',
      generation,
      applyFilter: (q) => {
        let fq = q.ilike('content', `%${cleanFilter}%`);
        if (userIdFilter) fq = fq.eq('user_id', userIdFilter);
        return fq;
      },
    });
    const contentIds = new Set(contentRows.map(r => r.id));

    const orderedMatchingIds = state.summaryPoems
      .filter(p => (!userIdFilter || p.user_id === userIdFilter) && (localIds.has(p.id) || contentIds.has(p.id)))
      .map(p => p.id);

    const total = orderedMatchingIds.length;
    const pageIds = orderedMatchingIds.slice(from, to + 1);
    let items = [];
    if (pageIds.length) {
      const { data, error } = await executeQuery(
        () => supabase.from('poems').select(POEM_TABLE_COLS).in('id', pageIds),
        { generation }
      );
      if (error) throw error;
      const byId = new Map((data || []).map(p => [p.id, p]));
      items = pageIds.map(id => byId.get(id)).filter(Boolean);
      items.forEach(p => { if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p }; });
      await fetchUserEmails(items.map(p => p.user_id), { generation });
    }

    const result = { items, total };
    _pageCache.poems.set(cacheKey, result);
    return result;
  }

  // Standard server-side OR filter (single 15-row query)
  const pattern = buildIlikePattern(cleanFilter);
  const orParts = [];
  if (pattern) {
    orParts.push(`title.ilike.${pattern}`);
    orParts.push(`content.ilike.${pattern}`);
  }
  if (matchedUserIds.length) {
    orParts.push(`user_id.in.(${matchedUserIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (tagPoemIds.length) {
    orParts.push(`id.in.(${tagPoemIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (!orParts.length) {
    const empty = { items: [], total: 0 };
    _pageCache.poems.set(cacheKey, empty);
    return empty;
  }

  const { data, error, count } = await executeQuery(() => {
    let q = supabase
      .from('poems')
      .select(POEM_TABLE_COLS, { count: 'exact' })
      .or(orParts.join(','))
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to);
    if (userIdFilter) q = q.eq('user_id', userIdFilter);
    return q;
  }, { generation });
  if (error) throw error;

  const items = data || [];
  items.forEach(p => { if (p && p.id) poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p }; });
  await fetchUserEmails(items.map(p => p.user_id), { generation });

  const result = { items, total: typeof count === 'number' ? count : items.length };
  _pageCache.poems.set(cacheKey, result);
  return result;
}

/**
 * Fetch a single page (15 rows) of comments with server-side pagination & search.
 */
async function fetchCommentsPage(state, { page = 1, filter = '', generation = null }) {
  const cleanFilter = (filter || '').trim();
  const cacheKey = `${page}|${cleanFilter.toLowerCase()}`;
  if (_pageCache.comments.has(cacheKey)) {
    return _pageCache.comments.get(cacheKey);
  }

  const from = (page - 1) * ITEMS_PER_PAGE;
  const to = from + ITEMS_PER_PAGE - 1;

  if (!cleanFilter) {
    const { data, error, count } = await executeQuery(() =>
      supabase
        .from('comments')
        .select(COMMENT_TABLE_COLS, { count: 'exact' })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
      { generation }
    );
    if (error) throw error;
    const items = data || [];
    await Promise.all([
      ensurePoemTitles(items.map(c => c.poem_id), { generation }),
      fetchUserEmails(items.map(c => c.user_id), { generation }),
    ]);

    const result = { items, total: typeof count === 'number' ? count : items.length };
    _pageCache.comments.set(cacheKey, result);
    return result;
  }

  const matchedUserIds = findMatchingUserIds(cleanFilter);
  let matchedPoemIds = state.summaryPoems
    ? findMatchingPoemIdsFromMap(cleanFilter)
    : [];

  // In RPC mode (where poemMap isn't full), look up matching poem IDs server-side
  if (!state.summaryPoems) {
    const { data: pRows } = await executeQuery(() =>
      supabase.from('poems').select('id,title').ilike('title', `%${cleanFilter}%`).limit(MAX_OR_FILTER_IDS),
      { generation }
    );
    (pRows || []).forEach(p => {
      if (p && p.id) {
        poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p };
        matchedPoemIds.push(p.id);
      }
    });
  }

  // Broad search guard against HTTP 414 when summaryComments is loaded
  if (state.summaryComments && (matchedUserIds.length > MAX_OR_FILTER_IDS || matchedPoemIds.length > MAX_OR_FILTER_IDS)) {
    const userSet = new Set(matchedUserIds);
    const poemSet = new Set(matchedPoemIds);
    const localIds = new Set();
    for (const c of state.summaryComments) {
      if (userSet.has(c.user_id) || poemSet.has(c.poem_id)) {
        localIds.add(c.id);
      }
    }

    const textRows = await fetchAllRows('comments', 'id', {
      orderBy: 'created_at',
      ascending: false,
      idColumn: 'id',
      generation,
      applyFilter: (q) => q.ilike('comment_text', `%${cleanFilter}%`),
    });
    const textIds = new Set(textRows.map(r => r.id));

    const orderedMatchingIds = state.summaryComments
      .filter(c => localIds.has(c.id) || textIds.has(c.id))
      .map(c => c.id);

    const total = orderedMatchingIds.length;
    const pageIds = orderedMatchingIds.slice(from, to + 1);
    let items = [];
    if (pageIds.length) {
      const { data, error } = await executeQuery(
        () => supabase.from('comments').select(COMMENT_TABLE_COLS).in('id', pageIds),
        { generation }
      );
      if (error) throw error;
      const byId = new Map((data || []).map(c => [c.id, c]));
      items = pageIds.map(id => byId.get(id)).filter(Boolean);
      await Promise.all([
        ensurePoemTitles(items.map(c => c.poem_id), { generation }),
        fetchUserEmails(items.map(c => c.user_id), { generation }),
      ]);
    }

    const result = { items, total };
    _pageCache.comments.set(cacheKey, result);
    return result;
  }

  const pattern = buildIlikePattern(cleanFilter);
  const orParts = [];
  if (pattern) {
    orParts.push(`comment_text.ilike.${pattern}`);
  }
  if (matchedUserIds.length) {
    orParts.push(`user_id.in.(${matchedUserIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (matchedPoemIds.length) {
    orParts.push(`poem_id.in.(${matchedPoemIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (!orParts.length) {
    const empty = { items: [], total: 0 };
    _pageCache.comments.set(cacheKey, empty);
    return empty;
  }

  const { data, error, count } = await executeQuery(() =>
    supabase
      .from('comments')
      .select(COMMENT_TABLE_COLS, { count: 'exact' })
      .or(orParts.join(','))
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
    { generation }
  );
  if (error) throw error;

  const items = data || [];
  await Promise.all([
    ensurePoemTitles(items.map(c => c.poem_id), { generation }),
    fetchUserEmails(items.map(c => c.user_id), { generation }),
  ]);

  const result = { items, total: typeof count === 'number' ? count : items.length };
  _pageCache.comments.set(cacheKey, result);
  return result;
}

/**
 * Fetch a single page (15 rows) of likes.
 * Uses in-memory summaryLikes (0 network calls) when loaded; falls back to
 * server-side pagination when running in RPC mode.
 */
async function fetchLikesPage(state, { page = 1, filter = '', generation = null }) {
  const cleanFilter = (filter || '').trim();

  // In full-summary mode, ALL likes are already in memory -> instant, 0 requests when emails are cached!
  if (state.summaryLikes) {
    let filtered = state.summaryLikes;
    if (cleanFilter) {
      const q = cleanFilter.toLowerCase();
      filtered = state.summaryLikes.filter(l =>
        (poemMap[l.poem_id]?.title || '').toLowerCase().includes(q) ||
        (userEmailMap[l.user_id] || '').toLowerCase().includes(q) ||
        (l.user_id || '').toLowerCase().includes(q)
      );
    }
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / ITEMS_PER_PAGE));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * ITEMS_PER_PAGE;
    const pageItems = filtered.slice(start, start + ITEMS_PER_PAGE);
    await fetchUserEmails(pageItems.map(l => l.user_id), { generation });
    return { items: pageItems, total, page: safePage };
  }

  // RPC mode: server-side paginated likes (15 rows per page)
  const cacheKey = `${page}|${cleanFilter.toLowerCase()}`;
  if (_pageCache.likes.has(cacheKey)) {
    return _pageCache.likes.get(cacheKey);
  }

  const from = (page - 1) * ITEMS_PER_PAGE;
  const to = from + ITEMS_PER_PAGE - 1;

  if (!cleanFilter) {
    const { data, error, count } = await executeQuery(() =>
      supabase
        .from('likes')
        .select(LIKE_COLS, { count: 'exact' })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
      { generation }
    );
    if (error) throw error;
    const items = data || [];
    await Promise.all([
      ensurePoemTitles(items.map(l => l.poem_id), { generation }),
      fetchUserEmails(items.map(l => l.user_id), { generation }),
    ]);

    const result = { items, total: typeof count === 'number' ? count : items.length };
    _pageCache.likes.set(cacheKey, result);
    return result;
  }

  const matchedUserIds = findMatchingUserIds(cleanFilter);
  const { data: pRows } = await executeQuery(() =>
    supabase.from('poems').select('id,title').ilike('title', `%${cleanFilter}%`).limit(MAX_OR_FILTER_IDS),
    { generation }
  );
  const matchedPoemIds = [];
  (pRows || []).forEach(p => {
    if (p && p.id) {
      poemMap[p.id] = { ...(poemMap[p.id] || {}), ...p };
      matchedPoemIds.push(p.id);
    }
  });

  const orParts = [];
  if (matchedUserIds.length) {
    orParts.push(`user_id.in.(${matchedUserIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (matchedPoemIds.length) {
    orParts.push(`poem_id.in.(${matchedPoemIds.slice(0, MAX_OR_FILTER_IDS).join(',')})`);
  }
  if (!orParts.length) {
    const empty = { items: [], total: 0 };
    _pageCache.likes.set(cacheKey, empty);
    return empty;
  }

  const { data, error, count } = await executeQuery(() =>
    supabase
      .from('likes')
      .select(LIKE_COLS, { count: 'exact' })
      .or(orParts.join(','))
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to),
    { generation }
  );
  if (error) throw error;

  const items = data || [];
  await Promise.all([
    ensurePoemTitles(items.map(l => l.poem_id), { generation }),
    fetchUserEmails(items.map(l => l.user_id), { generation }),
  ]);

  const result = { items, total: typeof count === 'number' ? count : items.length };
  _pageCache.likes.set(cacheKey, result);
  return result;
}

/**
 * Ensure userRows are populated (used lazily in RPC mode when opening the Users tab).
 */
async function ensureUserRows(state, { generation = null } = {}) {
  if (state.userRows) return state.userRows;

  // Try optional SQL RPC first
  const rpcRows = await tryFetchUserStatsRpc({ generation });
  if (rpcRows) {
    const statsByUser = new Map();
    for (const r of rpcRows) {
      if (!r || !r.user_id) continue;
      if (r.email && !userEmailMap[r.user_id]) userEmailMap[r.user_id] = r.email;
      statsByUser.set(r.user_id, {
        id: r.user_id,
        poems: Number(r.poem_count) || 0,
        comments: Number(r.comment_count) || 0,
        likes: Number(r.like_count) || 0,
        lastActive: r.last_active || null,
        lastActiveMs: r.last_active ? Date.parse(r.last_active) || 0 : 0,
      });
    }
    for (const u of (state.registeredUsers || [])) {
      if (u.id && !statsByUser.has(u.id)) {
        statsByUser.set(u.id, { id: u.id, poems: 0, comments: 0, likes: 0, lastActive: null, lastActiveMs: 0 });
      }
    }
    state.userRows = [...statsByUser.values()].sort((a, b) => {
      const diff = (b.poems + b.comments + b.likes) - (a.poems + a.comments + a.likes);
      return diff !== 0 ? diff : b.lastActiveMs - a.lastActiveMs;
    });
    savePersistedSnapshot(state);
    return state.userRows;
  }

  // Fallback in RPC mode without get_admin_user_stats: fetch lightweight activity columns
  const [summaryPoems, summaryComments, summaryLikes] = await Promise.all([
    fetchAllRows('poems', 'id,user_id,created_at', { generation }),
    fetchAllRows('comments', 'id,user_id,created_at', { generation }),
    fetchAllRows('likes', 'id,user_id,created_at', { generation }),
  ]);

  const tempState = {
    summaryPoems,
    summaryComments,
    summaryLikes,
    registeredUsers: state.registeredUsers || [],
  };
  state.userRows = computeUserRowsFromSummary(tempState);
  await fetchUserEmails(state.userRows.map(u => u.id), { generation });
  savePersistedSnapshot(state);
  return state.userRows;
}

// ─── Admin Mutations ─────────────────────────────────────────

async function adminDeletePoem(id) {
  const { error: cErr } = await executeQuery(() => supabase.from('comments').delete().eq('poem_id', id));
  if (cErr) throw cErr;
  const { error: lErr } = await executeQuery(() => supabase.from('likes').delete().eq('poem_id', id));
  if (lErr) throw lErr;
  const { error } = await executeQuery(() => supabase.from('poems').delete().eq('id', id));
  if (error) throw error;
}

async function adminDeleteComment(id) {
  const { error } = await executeQuery(() => supabase.from('comments').delete().eq('id', id));
  if (error) throw error;
}

async function adminDeleteLike(id) {
  const { error } = await executeQuery(() => supabase.from('likes').delete().eq('id', id));
  if (error) throw error;
}

async function adminCreatePrompt({ title, description, active_date }) {
  const { data, error } = await executeQuery(() =>
    supabase
      .from('prompts')
      .insert({
        title,
        description: description || null,
        active_date,
        created_by: currentUser.id,
        is_active: true,
      })
      .select(PROMPT_COLS)
      .single()
  );
  if (error) throw error;
  return data;
}

async function adminDeletePrompt(id) {
  const { error } = await executeQuery(() => supabase.from('prompts').delete().eq('id', id));
  if (error) throw error;
}

async function adminTogglePrompt(id, currentActive) {
  const { error } = await executeQuery(() =>
    supabase
      .from('prompts')
      .update({ is_active: !currentActive })
      .eq('id', id)
  );
  if (error) throw error;
}

// ─── Helpers ─────────────────────────────────────────────────

function userDisplay(userId) {
  if (!userId) {
    return '<span class="admin-user-id">Unknown user</span>';
  }

  const email = getUserEmail(userId);
  const escapedId = utils.escapeHTML(userId);
  const shortId = `${escapedId.substring(0, 8)}...`;

  return `
    <button type="button" class="admin-user-link" data-user-id="${escapedId}" title="Show poems by this user">
      <span class="admin-user-email">${utils.escapeHTML(email || 'No email')}</span><br>
      <span class="admin-user-id" title="${escapedId}">${shortId}</span>
    </button>`;
}

function poemTitleDisplay(poemId) {
  const poem = poemMap[poemId];
  if (poem && poem.title) return `<span class="admin-poem-link" title="${utils.escapeHTML(poemId)}">${utils.escapeHTML(poem.title)}</span>`;
  const safeId = utils.escapeHTML(String(poemId || ''));
  return `<span class="admin-user-id" title="${safeId}">${safeId.substring(0, 8)}…</span>`;
}

function truncate(str, len = 60) {
  if (!str) return '';
  const escaped = utils.escapeHTML(str.substring(0, len));
  return str.length > len ? escaped + '…' : escaped;
}

function buildPaginationControls(totalItems, currentPage, perPage) {
  const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
  if (totalPages <= 1) return '';

  const maxVisible = 5;
  let startPage = Math.max(1, currentPage - Math.floor(maxVisible / 2));
  let endPage = startPage + maxVisible - 1;
  if (endPage > totalPages) {
    endPage = totalPages;
    startPage = Math.max(1, endPage - maxVisible + 1);
  }

  let buttons = '';

  // Prev button
  buttons += `<button class="admin-page-btn admin-page-prev ${currentPage <= 1 ? 'disabled' : ''}" data-page="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''}>
    <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>
  </button>`;

  // First page + ellipsis
  if (startPage > 1) {
    buttons += `<button class="admin-page-btn" data-page="1">1</button>`;
    if (startPage > 2) buttons += `<span class="admin-page-ellipsis">…</span>`;
  }

  // Page numbers
  for (let i = startPage; i <= endPage; i++) {
    buttons += `<button class="admin-page-btn ${i === currentPage ? 'active' : ''}" data-page="${i}">${i}</button>`;
  }

  // Last page + ellipsis
  if (endPage < totalPages) {
    if (endPage < totalPages - 1) buttons += `<span class="admin-page-ellipsis">…</span>`;
    buttons += `<button class="admin-page-btn" data-page="${totalPages}">${totalPages}</button>`;
  }

  // Next button
  buttons += `<button class="admin-page-btn admin-page-next ${currentPage >= totalPages ? 'disabled' : ''}" data-page="${currentPage + 1}" ${currentPage >= totalPages ? 'disabled' : ''}>
    <svg width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>
  </button>`;

  const startItem = (currentPage - 1) * perPage + 1;
  const endItem = Math.min(currentPage * perPage, totalItems);

  return `
    <div class="admin-pagination">
      <span class="admin-pagination-info">Showing ${startItem.toLocaleString()}–${endItem.toLocaleString()} of ${totalItems.toLocaleString()}</span>
      <div class="admin-pagination-buttons">${buttons}</div>
    </div>`;
}

// ─── HTML Builders ───────────────────────────────────────────

function statCard(icon, label, value, color) {
  return `
    <div class="admin-stat-card" style="--stat-color: ${color};">
      <div class="admin-stat-icon">${icon}</div>
      <div class="admin-stat-info">
        <span class="admin-stat-value">${(Number(value) || 0).toLocaleString()}</span>
        <span class="admin-stat-label">${label}</span>
      </div>
    </div>`;
}

function buildStatsSection(stats) {
  return `
    <div class="admin-stats-grid">
      ${statCard(
        '<svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/></svg>',
        'Total Poems', stats.totalPoems, 'var(--primary)'
      )}
      ${statCard(
        '<svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
        'Total Comments', stats.totalComments, 'var(--success)'
      )}
      ${statCard(
        '<svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
        'Total Likes', stats.totalLikes, 'var(--accent)'
      )}
      ${statCard(
        '<svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
        'Total Views', stats.totalViews, '#8b5cf6'
      )}
      ${statCard(
        '<svg width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
        'Unique Authors', stats.totalUsers, 'var(--warning)'
      )}
    </div>`;
}

// ── Overview Tab ──

function buildOverviewTab(overview) {
  const { topViewed, topLiked, topCommented, activities } = overview;

  const activityIcons = {
    poem: '<svg width="14" height="14" fill="none" stroke="var(--primary)" stroke-width="2" viewBox="0 0 24 24"><path d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/></svg>',
    comment: '<svg width="14" height="14" fill="none" stroke="var(--success)" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    like: '<svg width="14" height="14" fill="none" stroke="var(--accent)" stroke-width="2" viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
  };
  const activityLabels = {
    poem: 'published',
    comment: 'commented on',
    like: 'liked',
  };

  function leaderboard(title, items, valueFn, icon) {
    if (!items.length) return '';
    return `
      <div class="admin-leaderboard">
        <h3 class="admin-leaderboard-title">${icon} ${title}</h3>
        <ol class="admin-leaderboard-list">
          ${items.map((p, i) => `
            <li class="admin-leaderboard-item">
              <span class="admin-lb-rank">${i + 1}</span>
              <span class="admin-lb-title">${utils.escapeHTML(p.title)}</span>
              <span class="admin-lb-value">${valueFn(p)}</span>
            </li>`).join('')}
        </ol>
      </div>`;
  }

  return `
    <div class="admin-overview-grid">
      <div class="admin-overview-left">
        ${leaderboard('Most Viewed', topViewed, p => `${(p.count || 0).toLocaleString()} views`,
          '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
        )}
        ${leaderboard('Most Liked', topLiked, p => `${(p.count || 0).toLocaleString()} likes`,
          '<svg width="16" height="16" fill="none" stroke="var(--accent)" stroke-width="2" viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>'
        )}
        ${leaderboard('Most Commented', topCommented, p => `${(p.count || 0).toLocaleString()} comments`,
          '<svg width="16" height="16" fill="none" stroke="var(--success)" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>'
        )}
      </div>
      <div class="admin-overview-right">
        <h3 class="admin-activity-title">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
          Recent Activity
        </h3>
        <div class="admin-activity-timeline">
          ${activities.length ? activities.map(a => `
            <div class="admin-activity-item">
              <div class="admin-activity-icon">${activityIcons[a.type]}</div>
              <div class="admin-activity-body">
                <span class="admin-activity-user">${userDisplay(a.user)}</span>
                <span class="admin-activity-action">${activityLabels[a.type]}</span>
                <span class="admin-activity-target">"${utils.escapeHTML((a.title || '').substring(0, 30))}"</span>
                ${a.text ? `<span class="admin-activity-preview">— "${utils.escapeHTML(a.text.substring(0, 40))}${a.text.length > 40 ? '…' : ''}"</span>` : ''}
              </div>
              <span class="admin-activity-time">${utils.formatDate(a.time)}</span>
            </div>`).join('') : '<p class="admin-empty">No recent activity.</p>'}
        </div>
      </div>
    </div>`;
}

// ── Poems Tab ──

function buildPoemsTable(pageItems, totalCount, filter = '', page = 1, userIdFilter = '') {
  const filteredUserLabel = userIdFilter ? utils.escapeHTML(userEmailMap[userIdFilter] || userIdFilter) : '';
  const userBanner = userIdFilter
    ? `<div class="admin-table-footer">Showing poems by ${filteredUserLabel} <button type="button" class="admin-action-btn" data-clear-poems-user-filter="1" title="Show all poems">Clear</button></div>`
    : '';

  if (!totalCount || !pageItems.length) {
    return `${userBanner}<p class="admin-empty">No poems ${filter ? 'matching "' + utils.escapeHTML(filter) + '"' : 'found'}.</p>`;
  }

  const rows = pageItems.map(p => `
    <tr>
      <td class="admin-td admin-td-title" title="${utils.escapeHTML(p.id)}">${utils.escapeHTML(p.title)}</td>
      <td class="admin-td admin-td-content">${truncate(p.content, 50)}</td>
      <td class="admin-td">${userDisplay(p.user_id)}</td>
      <td class="admin-td admin-td-tags">${Array.isArray(p.tags) ? p.tags.map(t => `<span class="admin-tag">${utils.escapeHTML(t)}</span>`).join(' ') : ''}</td>
      <td class="admin-td">${(p.views_count || 0).toLocaleString()}</td>
      <td class="admin-td">${utils.formatDate(p.created_at)}</td>
      <td class="admin-td admin-td-actions">
        <button class="admin-action-btn admin-view-btn" data-poem-id="${p.id}" title="View">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
        <button class="admin-action-btn admin-delete-btn" data-delete-poem="${p.id}" title="Delete">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </td>
    </tr>`).join('');

  return `
    ${userBanner}
    <div class="admin-table-wrap">
      <table class="admin-table">
        <thead>
          <tr>
            <th>Title</th>
            <th>Content</th>
            <th>Author</th>
            <th>Tags</th>
            <th>Views</th>
            <th>Created</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="admin-table-footer">${totalCount.toLocaleString()} poem${totalCount !== 1 ? 's' : ''}</div>
    ${buildPaginationControls(totalCount, page, ITEMS_PER_PAGE)}`;
}

// ── Comments Tab ──

function buildCommentsTable(pageItems, totalCount, filter = '', page = 1) {
  if (!totalCount || !pageItems.length) {
    return `<p class="admin-empty">No comments ${filter ? 'matching "' + utils.escapeHTML(filter) + '"' : 'found'}.</p>`;
  }

  const rows = pageItems.map(c => `
    <tr>
      <td class="admin-td admin-td-content">${truncate(c.comment_text, 70)}</td>
      <td class="admin-td">${poemTitleDisplay(c.poem_id)}</td>
      <td class="admin-td">${userDisplay(c.user_id)}</td>
      <td class="admin-td">${utils.formatDate(c.created_at)}</td>
      <td class="admin-td admin-td-actions">
        <button class="admin-action-btn admin-view-btn" data-poem-id="${c.poem_id}" title="View Poem">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
        <button class="admin-action-btn admin-delete-btn" data-delete-comment="${c.id}" title="Delete">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </td>
    </tr>`).join('');

  return `
    <div class="admin-table-wrap">
      <table class="admin-table">
        <thead>
          <tr>
            <th>Comment</th>
            <th>On Poem</th>
            <th>By User</th>
            <th>Created</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="admin-table-footer">${totalCount.toLocaleString()} comment${totalCount !== 1 ? 's' : ''}</div>
    ${buildPaginationControls(totalCount, page, ITEMS_PER_PAGE)}`;
}

// ── Likes Tab ──

function buildLikesTable(pageItems, totalCount, filter = '', page = 1) {
  if (!totalCount || !pageItems.length) {
    return `<p class="admin-empty">No likes ${filter ? 'matching "' + utils.escapeHTML(filter) + '"' : 'found'}.</p>`;
  }

  const rows = pageItems.map(l => `
    <tr>
      <td class="admin-td">${poemTitleDisplay(l.poem_id)}</td>
      <td class="admin-td">${userDisplay(l.user_id)}</td>
      <td class="admin-td">${utils.formatDate(l.created_at)}</td>
      <td class="admin-td admin-td-actions">
        <button class="admin-action-btn admin-view-btn" data-poem-id="${l.poem_id}" title="View Poem">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
        <button class="admin-action-btn admin-delete-btn" data-delete-like="${l.id}" title="Remove">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </td>
    </tr>`).join('');

  return `
    <div class="admin-table-wrap">
      <table class="admin-table">
        <thead>
          <tr>
            <th>Poem</th>
            <th>Liked By</th>
            <th>Created</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="admin-table-footer">${totalCount.toLocaleString()} like${totalCount !== 1 ? 's' : ''}</div>
    ${buildPaginationControls(totalCount, page, ITEMS_PER_PAGE)}`;
}

// ── Users Tab ──

function buildUsersTable(userRows, filter = '', page = 1) {
  let filtered = userRows || [];
  const cleanFilter = (filter || '').trim().toLowerCase();
  if (cleanFilter) {
    filtered = filtered.filter(u =>
      (userEmailMap[u.id] || '').toLowerCase().includes(cleanFilter) ||
      (u.id || '').toLowerCase().includes(cleanFilter)
    );
  }

  if (!filtered.length) {
    return `<p class="admin-empty">No users ${cleanFilter ? 'matching "' + utils.escapeHTML(filter) + '"' : 'found'}.</p>`;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
  const safePage = Math.min(page, totalPages);
  _currentPages.users = safePage;
  const start = (safePage - 1) * ITEMS_PER_PAGE;
  const pageUsers = filtered.slice(start, start + ITEMS_PER_PAGE);

  const rows = pageUsers.map(u => `
    <tr>
      <td class="admin-td">${userDisplay(u.id)}</td>
      <td class="admin-td admin-td-id" title="${utils.escapeHTML(u.id)}">${utils.escapeHTML(u.id)}</td>
      <td class="admin-td">${u.poems.toLocaleString()}</td>
      <td class="admin-td">${u.comments.toLocaleString()}</td>
      <td class="admin-td">${u.likes.toLocaleString()}</td>
      <td class="admin-td">${u.lastActive ? utils.formatDate(u.lastActive) : '—'}</td>
    </tr>`).join('');

  return `
    <div class="admin-table-wrap">
      <table class="admin-table">
        <thead>
          <tr>
            <th>User</th>
            <th>ID</th>
            <th>Poems</th>
            <th>Comments</th>
            <th>Likes</th>
            <th>Last Active</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="admin-table-footer">${filtered.length.toLocaleString()} user${filtered.length !== 1 ? 's' : ''}</div>
    ${buildPaginationControls(filtered.length, safePage, ITEMS_PER_PAGE)}`;
}

// ── Prompts Tab ──

function buildPromptsTab(prompts) {
  // Get today's date in Philippine time (Asia/Manila, UTC+8)
  const today = new Date().toLocaleString('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).split(',')[0];
  const todayPrompt = prompts.find(p => p.active_date === today && p.is_active);

  const rows = prompts.map(p => {
    const isToday = p.active_date === today;
    const isPast = p.active_date < today;
    const statusClass = !p.is_active ? 'admin-prompt-inactive' : isToday ? 'admin-prompt-today' : isPast ? 'admin-prompt-past' : 'admin-prompt-upcoming';
    const statusLabel = !p.is_active ? 'Disabled' : isToday ? 'Today' : isPast ? 'Past' : 'Upcoming';
    return `
      <tr class="${statusClass}">
        <td class="admin-td admin-td-title">${utils.escapeHTML(p.title)}</td>
        <td class="admin-td">${p.description ? truncate(p.description, 50) : '<span style="color:var(--text-muted)">—</span>'}</td>
        <td class="admin-td">${p.active_date}</td>
        <td class="admin-td"><span class="admin-prompt-status admin-prompt-status-${statusLabel.toLowerCase()}">${statusLabel}</span></td>
        <td class="admin-td admin-td-actions">
          <button class="admin-action-btn" data-toggle-prompt="${p.id}" data-prompt-active="${p.is_active}" title="${p.is_active ? 'Disable' : 'Enable'}">
            ${p.is_active
              ? '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>'
              : '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
            }
          </button>
          <button class="admin-action-btn admin-delete-btn" data-delete-prompt="${p.id}" data-prompt-title="${utils.escapeHTML(p.title)}" title="Delete">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>
        </td>
      </tr>`;
  }).join('');

  return `
    <div class="admin-prompts-header">
      <div>
        ${todayPrompt
          ? `<p class="admin-prompts-today-label">Today's prompt: <strong>${utils.escapeHTML(todayPrompt.title)}</strong></p>`
          : `<p class="admin-prompts-today-label" style="color:var(--text-muted)">No prompt set for today</p>`
        }
      </div>
      <button class="admin-add-prompt-btn" id="admin-add-prompt-toggle">
        <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        Add Prompt
      </button>
    </div>

    <div class="admin-add-prompt-form hidden" id="admin-add-prompt-form">
      <form id="admin-prompt-form">
        <div class="admin-prompt-form-grid">
          <div class="admin-prompt-field">
            <label>Prompt Title <span style="color:var(--error)">*</span></label>
            <input type="text" id="admin-prompt-title" class="modern-input" placeholder="e.g. Whispers of Dawn" required />
          </div>
          <div class="admin-prompt-field">
            <label>Active Date <span style="color:var(--error)">*</span></label>
            <input type="date" id="admin-prompt-date" class="modern-input" required />
          </div>
          <div class="admin-prompt-field admin-prompt-field-full">
            <label>Description <span style="color:var(--text-muted)">(optional)</span></label>
            <textarea id="admin-prompt-desc" class="modern-input" placeholder="A brief description or context for this prompt…" rows="2"></textarea>
          </div>
        </div>
        <div class="admin-prompt-form-actions">
          <button type="submit" class="action-btn action-btn-primary">Create Prompt</button>
          <button type="button" class="action-btn action-btn-secondary" id="admin-prompt-cancel">Cancel</button>
        </div>
      </form>
    </div>

    ${prompts.length ? `
      <div class="admin-table-wrap">
        <table class="admin-table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Description</th>
              <th>Active Date</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="admin-table-footer">${prompts.length.toLocaleString()} prompt${prompts.length !== 1 ? 's' : ''}</div>
    ` : '<p class="admin-empty">No prompts yet. Create one to get started!</p>'}
  `;
}

// ─── Dynamic Tab Rendering & Local State Updates ─────────────

function updateDashboardSummaryUI(dom, state) {
  const statsContainer = dom.app.querySelector('#admin-stats-container');
  if (statsContainer) {
    statsContainer.innerHTML = buildStatsSection(state.stats);
  }

  const badgeMap = {
    poems: state.stats.totalPoems,
    comments: state.stats.totalComments,
    likes: state.stats.totalLikes,
    users: state.stats.totalUsers,
    prompts: state.prompts.length,
  };
  for (const [tab, count] of Object.entries(badgeMap)) {
    const el = dom.app.querySelector(`.admin-tab[data-tab="${tab}"] .admin-tab-count`);
    if (el) el.textContent = (Number(count) || 0).toLocaleString();
  }

  const overviewContainer = dom.app.querySelector('#admin-tab-overview');
  if (overviewContainer && state.overview) {
    overviewContainer.innerHTML = buildOverviewTab(state.overview);
    attachActionHandlers(dom, state, overviewContainer);
  }
}

async function renderTabContent(dom, tab, state) {
  const container = dom.app.querySelector(`#admin-tab-${tab}`);
  if (!container) return;

  if (tab === 'overview') {
    container.innerHTML = buildOverviewTab(state.overview);
    attachActionHandlers(dom, state, container);
    return;
  }

  if (tab === 'prompts') {
    container.innerHTML = buildPromptsTab(state.prompts);
    attachPromptHandlers(dom, state);
    return;
  }

  if (tab === 'users') {
    if (!state.userRows) {
      const seq = ++_tabRequestSeq.users;
      container.innerHTML = '<div class="admin-loading"><div class="loader"></div><span>Loading user activity…</span></div>';
      try {
        await ensureUserRows(state, { generation: _loadGeneration });
        if (seq !== _tabRequestSeq.users) return;
      } catch (err) {
        if (isAbortedError(err)) return;
        container.innerHTML = `<p class="admin-empty">Failed to load users: ${utils.escapeHTML(err.message || String(err))}</p>`;
        return;
      }
    }
    container.innerHTML = buildUsersTable(state.userRows, _searchFilters.users, _currentPages.users);
    attachActionHandlers(dom, state, container);
    attachPaginationHandlers(dom, state, container, 'users');
    return;
  }

  // Server-side paginated tabs: poems, comments, likes
  const seq = ++_tabRequestSeq[tab];
  const filter = _searchFilters[tab] || '';
  let page = _currentPages[tab] || 1;

  // Show inline spinner only when a network request is needed (skip flash on cache hit)
  const isCached =
    (tab === 'poems' && _pageCache.poems.has(`${page}|${_poemsUserFilter}|${filter.trim().toLowerCase()}`)) ||
    (tab === 'comments' && _pageCache.comments.has(`${page}|${filter.trim().toLowerCase()}`)) ||
    (tab === 'likes' && (Boolean(state.summaryLikes) || _pageCache.likes.has(`${page}|${filter.trim().toLowerCase()}`)));

  if (!isCached) {
    container.innerHTML = `<div class="admin-loading"><div class="loader"></div><span>Loading ${tab}…</span></div>`;
  }

  try {
    const generation = _loadGeneration;
    let result;
    if (tab === 'poems') {
      result = await fetchPoemsPage(state, { page, filter, userIdFilter: _poemsUserFilter, generation });
    } else if (tab === 'comments') {
      result = await fetchCommentsPage(state, { page, filter, generation });
    } else if (tab === 'likes') {
      result = await fetchLikesPage(state, { page, filter, generation });
    }

    if (seq !== _tabRequestSeq[tab]) return;

    // If current page is now past the end (e.g. after deleting the last row on page N), clamp & reload
    const totalPages = Math.max(1, Math.ceil((result.total || 0) / ITEMS_PER_PAGE));
    if (page > totalPages) {
      _currentPages[tab] = totalPages;
      return renderTabContent(dom, tab, state);
    }

    const activePage = result.page || page;
    _currentPages[tab] = activePage;

    if (tab === 'poems') {
      container.innerHTML = buildPoemsTable(result.items, result.total, filter, activePage, _poemsUserFilter);
    } else if (tab === 'comments') {
      container.innerHTML = buildCommentsTable(result.items, result.total, filter, activePage);
    } else if (tab === 'likes') {
      container.innerHTML = buildLikesTable(result.items, result.total, filter, activePage);
    }

    attachActionHandlers(dom, state, container);
    attachPaginationHandlers(dom, state, container, tab);
  } catch (err) {
    if (isAbortedError(err) || seq !== _tabRequestSeq[tab]) return;
    container.innerHTML = `<p class="admin-empty">Failed to load ${tab}: ${utils.escapeHTML(err.message || String(err))}</p>`;
  }
}

function applyLocalDeletion(state, { type, id }) {
  if (type === 'poem') {
    const poem = poemMap[id];
    const views = Number(poem?.views_count) || 0;
    delete poemMap[id];
    state.stats.totalPoems = Math.max(0, state.stats.totalPoems - 1);
    state.stats.totalViews = Math.max(0, state.stats.totalViews - views);

    if (state.summaryPoems) {
      state.summaryPoems = state.summaryPoems.filter(p => p.id !== id);
    }
    if (state.summaryComments) {
      const before = state.summaryComments.length;
      state.summaryComments = state.summaryComments.filter(c => c.poem_id !== id);
      state.stats.totalComments = Math.max(0, state.stats.totalComments - (before - state.summaryComments.length));
    }
    if (state.summaryLikes) {
      const before = state.summaryLikes.length;
      state.summaryLikes = state.summaryLikes.filter(l => l.poem_id !== id);
      state.stats.totalLikes = Math.max(0, state.stats.totalLikes - (before - state.summaryLikes.length));
    }
    if (state.recentComments) {
      state.recentComments = state.recentComments.filter(c => c.poem_id !== id);
    }
    invalidatePageCaches(['poems', 'comments', 'likes']);
  } else if (type === 'comment') {
    state.stats.totalComments = Math.max(0, state.stats.totalComments - 1);
    if (state.summaryComments) {
      state.summaryComments = state.summaryComments.filter(c => c.id !== id);
    }
    if (state.recentComments) {
      state.recentComments = state.recentComments.filter(c => c.id !== id);
    }
    invalidatePageCaches(['comments']);
  } else if (type === 'like') {
    state.stats.totalLikes = Math.max(0, state.stats.totalLikes - 1);
    if (state.summaryLikes) {
      state.summaryLikes = state.summaryLikes.filter(l => l.id !== id);
    }
    invalidatePageCaches(['likes']);
  }

  if (state.mode === 'full-summary') {
    state.overview = computeOverviewFromSummary(state);
    state.userRows = computeUserRowsFromSummary(state);
  } else {
    // In RPC mode, clear cached userRows so Users tab reflects latest counts when opened
    state.userRows = null;
    if (state.overview) {
      if (type === 'poem') {
        state.overview.topViewed = state.overview.topViewed.filter(p => p.id !== id);
        state.overview.topLiked = state.overview.topLiked.filter(p => p.id !== id);
        state.overview.topCommented = state.overview.topCommented.filter(p => p.id !== id);
        state.overview.activities = state.overview.activities.filter(a => a.poemId !== id);
      } else {
        state.overview.activities = state.overview.activities.filter(a => !(a.type === type && a.id === id));
      }
    }
  }

  savePersistedSnapshot(state);
}

// ─── Main Render ─────────────────────────────────────────────

export async function renderAdmin(dom, { forceRefresh = false } = {}) {
  // Auth guard
  if (!currentUser) { navigate('/login'); return; }
  if (!isAdmin()) {
    dom.app.innerHTML = `
      <div class="admin-denied animate-fade-in">
        <svg width="48" height="48" fill="none" stroke="var(--error)" stroke-width="2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/>
        </svg>
        <h2>Access Denied</h2>
        <p>You don't have admin privileges.</p>
        <a class="action-btn action-btn-primary" href="/">Go Home</a>
      </div>`;
    return;
  }

  const generation = ++_loadGeneration;
  const hasWarmCache = !forceRefresh && _dashboardCache && _dashboardCache.userId === currentUser.id;

  if (!hasWarmCache) {
    dom.app.innerHTML = `
      <div class="admin-dashboard animate-fade-in" data-admin-gen="${generation}" style="width:100%;max-width:1200px;">
        <div class="admin-header">
          <h1 class="admin-title">
            <svg width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
            Admin Dashboard
          </h1>
        </div>
        <div class="admin-loading"><div class="loader"></div><span id="admin-loading-status">Loading dashboard data…</span></div>
      </div>`;
    utils.showLoading(dom, true);
  }

  const isCancelled = () =>
    !hasWarmCache &&
    typeof dom.app?.querySelector === 'function' &&
    !dom.app.querySelector(`[data-admin-gen="${generation}"]`);

  const setStatus = (msg) => {
    if (generation !== _loadGeneration || isCancelled()) return;
    const statusEl = dom.app.querySelector('#admin-loading-status');
    if (statusEl) statusEl.textContent = msg;
  };

  try {
    const state = await loadDashboardState({ forceRefresh, generation, isCancelled, setStatus });
    if (generation !== _loadGeneration || isCancelled()) return;

    const searchHidden = _activeTab === 'overview' || _activeTab === 'prompts';
    const fullSyncLabel = state.lastFullSyncAt ? utils.formatDate(new Date(state.lastFullSyncAt).toISOString()) : 'just now';
    const deltaSyncNote = state.lastDeltaAdded > 0
      ? ` · +${state.lastDeltaAdded.toLocaleString()} new synced`
      : '';

    // Render dashboard shell
    dom.app.innerHTML = `
      <div class="admin-dashboard animate-fade-in" style="width:100%;max-width:1200px;">
        <div class="admin-header">
          <div class="admin-header-top">
            <h1 class="admin-title">
              <svg width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
              Admin Dashboard
            </h1>
            <div class="admin-header-actions">
              <button class="admin-refresh-btn" id="admin-refresh" title="Clear local cache and run a full fetch from Supabase">
                <svg width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
                Full Refresh
              </button>
            </div>
          </div>
          <span class="admin-subtitle">Manage content and monitor platform activity · Full sync ${utils.escapeHTML(fullSyncLabel)}${deltaSyncNote}</span>
          ${Object.keys(userEmailMap).length === 0 ? '<span class="admin-notice">Tip: Run the SQL functions in Supabase to show all registered users and user emails. See admin.js for setup SQL.</span>' : ''}
          ${(state.warnings || []).map(w => `<span class="admin-notice">${utils.escapeHTML(w)}</span>`).join('')}
        </div>

        <div id="admin-stats-container">
          ${buildStatsSection(state.stats)}
        </div>

        <!-- Tabs -->
        <div class="admin-tabs">
          <button class="admin-tab ${_activeTab === 'overview' ? 'active' : ''}" data-tab="overview">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
            Overview
          </button>
          <button class="admin-tab ${_activeTab === 'poems' ? 'active' : ''}" data-tab="poems">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"/></svg>
            Poems <span class="admin-tab-count">${state.stats.totalPoems.toLocaleString()}</span>
          </button>
          <button class="admin-tab ${_activeTab === 'comments' ? 'active' : ''}" data-tab="comments">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            Comments <span class="admin-tab-count">${state.stats.totalComments.toLocaleString()}</span>
          </button>
          <button class="admin-tab ${_activeTab === 'likes' ? 'active' : ''}" data-tab="likes">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
            Likes <span class="admin-tab-count">${state.stats.totalLikes.toLocaleString()}</span>
          </button>
          <button class="admin-tab ${_activeTab === 'users' ? 'active' : ''}" data-tab="users">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            Users <span class="admin-tab-count">${state.stats.totalUsers.toLocaleString()}</span>
          </button>
          <button class="admin-tab ${_activeTab === 'prompts' ? 'active' : ''}" data-tab="prompts">
            <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2z"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/></svg>
            Prompts <span class="admin-tab-count">${state.prompts.length.toLocaleString()}</span>
          </button>
        </div>

        <!-- Search bar (shown for data tabs) -->
        <div class="admin-search-bar ${searchHidden ? 'hidden' : ''}" id="admin-search-bar">
          <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input type="text" id="admin-search-input" class="admin-search-input" placeholder="Search ${_activeTab}…" value="${utils.escapeHTML(_searchFilters[_activeTab] || '')}" />
          <button class="admin-search-clear ${_searchFilters[_activeTab] ? '' : 'hidden'}" id="admin-search-clear" title="Clear">&times;</button>
        </div>

        <!-- Tab Contents (populated lazily per active tab) -->
        <div class="admin-tab-content ${_activeTab === 'overview' ? '' : 'hidden'}" id="admin-tab-overview"></div>
        <div class="admin-tab-content ${_activeTab === 'poems' ? '' : 'hidden'}" id="admin-tab-poems"></div>
        <div class="admin-tab-content ${_activeTab === 'comments' ? '' : 'hidden'}" id="admin-tab-comments"></div>
        <div class="admin-tab-content ${_activeTab === 'likes' ? '' : 'hidden'}" id="admin-tab-likes"></div>
        <div class="admin-tab-content ${_activeTab === 'users' ? '' : 'hidden'}" id="admin-tab-users"></div>
        <div class="admin-tab-content ${_activeTab === 'prompts' ? '' : 'hidden'}" id="admin-tab-prompts"></div>
      </div>`;

    // Attach shell handlers
    attachTabHandlers(dom, state);
    attachSearchHandler(dom, state);
    attachRefreshHandler(dom);

    // Render only the active tab immediately (other tabs load lazily on click)
    await renderTabContent(dom, _activeTab, state);

  } catch (err) {
    if (isAbortedError(err) || generation !== _loadGeneration) return;
    dom.app.innerHTML = `
      <div class="admin-denied animate-fade-in">
        <svg width="48" height="48" fill="none" stroke="var(--error)" stroke-width="2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        <h2>Error Loading Dashboard</h2>
        <p>${utils.escapeHTML(err.message || 'Unknown error')}</p>
        <button class="action-btn action-btn-primary admin-retry-btn">Retry</button>
      </div>`;
    const retryBtn = dom.app.querySelector('.admin-retry-btn');
    if (retryBtn) retryBtn.onclick = () => renderAdmin(dom, { forceRefresh: true });
  } finally {
    if (generation === _loadGeneration) {
      utils.showLoading(dom, false);
    }
  }
}

// ─── Event Handlers ──────────────────────────────────────────

function attachTabHandlers(dom, state) {
  const tabs = dom.app.querySelectorAll('.admin-tab');
  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-tab');
      setActiveTab(dom, target, state);
    });
  });
}

function setActiveTab(dom, target, state) {
  const tabs = dom.app.querySelectorAll('.admin-tab');
  const searchBar = dom.app.querySelector('#admin-search-bar');
  const searchInput = dom.app.querySelector('#admin-search-input');
  const clearBtn = dom.app.querySelector('#admin-search-clear');

  tabs.forEach(t => {
    t.classList.toggle('active', t.getAttribute('data-tab') === target);
  });
  dom.app.querySelectorAll('.admin-tab-content').forEach(c => c.classList.add('hidden'));

  _activeTab = target;
  const content = dom.app.querySelector(`#admin-tab-${target}`);
  if (content) content.classList.remove('hidden');

  if (searchBar) {
    if (target === 'overview' || target === 'prompts') {
      searchBar.classList.add('hidden');
    } else {
      searchBar.classList.remove('hidden');
      const currentVal = _searchFilters[target] || '';
      if (searchInput) {
        searchInput.placeholder = `Search ${target}…`;
        searchInput.value = currentVal;
      }
      if (clearBtn) {
        clearBtn.classList.toggle('hidden', !currentVal);
      }
    }
  }

  renderTabContent(dom, target, state);
}

function attachSearchHandler(dom, state) {
  const searchInput = dom.app.querySelector('#admin-search-input');
  const clearBtn = dom.app.querySelector('#admin-search-clear');
  if (!searchInput) return;

  let debounceTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const val = searchInput.value.trim();
      _searchFilters[_activeTab] = val;
      _currentPages[_activeTab] = 1;
      if (clearBtn) clearBtn.classList.toggle('hidden', !val);
      renderTabContent(dom, _activeTab, state);
    }, 300);
  });

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      _searchFilters[_activeTab] = '';
      _currentPages[_activeTab] = 1;
      clearBtn.classList.add('hidden');
      renderTabContent(dom, _activeTab, state);
      searchInput.focus();
    });
  }
}

function attachPromptHandlers(dom, state) {
  const root = dom.app.querySelector('#admin-tab-prompts');
  if (!root) return;

  const toggleBtn = root.querySelector('#admin-add-prompt-toggle');
  const formWrap = root.querySelector('#admin-add-prompt-form');
  const cancelBtn = root.querySelector('#admin-prompt-cancel');
  const form = root.querySelector('#admin-prompt-form');

  if (toggleBtn && formWrap) {
    toggleBtn.addEventListener('click', () => {
      formWrap.classList.toggle('hidden');
      if (!formWrap.classList.contains('hidden')) {
        const dateInput = root.querySelector('#admin-prompt-date');
        if (dateInput && !dateInput.value) {
          dateInput.value = new Date().toISOString().split('T')[0];
        }
        root.querySelector('#admin-prompt-title')?.focus();
      }
    });
  }

  if (cancelBtn && formWrap) {
    cancelBtn.addEventListener('click', () => formWrap.classList.add('hidden'));
  }

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = root.querySelector('#admin-prompt-title').value.trim();
      const description = root.querySelector('#admin-prompt-desc').value.trim();
      const active_date = root.querySelector('#admin-prompt-date').value;
      if (!title || !active_date) return;

      const submitBtn = form.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating…';
      try {
        const created = await adminCreatePrompt({ title, description, active_date });
        state.prompts = [created, ...state.prompts].sort((a, b) =>
          String(b.active_date || '').localeCompare(String(a.active_date || ''))
        );
        savePersistedSnapshot(state);
        utils.showToast(dom, 'Prompt created!', 2500, 'success');
        updateDashboardSummaryUI(dom, state);
        renderTabContent(dom, 'prompts', state);
      } catch (err) {
        const msg = err.message || String(err);
        if (msg.includes('duplicate') || msg.includes('unique')) {
          utils.showToast(dom, 'A prompt already exists for that date.', 3000, 'error');
        } else {
          utils.showToast(dom, 'Failed to create prompt: ' + msg, 3000, 'error');
        }
        submitBtn.disabled = false;
        submitBtn.textContent = 'Create Prompt';
      }
    });
  }

  // Toggle active
  root.querySelectorAll('[data-toggle-prompt]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-toggle-prompt');
      const isActive = btn.getAttribute('data-prompt-active') === 'true';
      btn.disabled = true;
      try {
        await adminTogglePrompt(id, isActive);
        state.prompts = state.prompts.map(p => (String(p.id) === String(id) ? { ...p, is_active: !isActive } : p));
        savePersistedSnapshot(state);
        utils.showToast(dom, isActive ? 'Prompt disabled' : 'Prompt enabled', 2500, 'success');
        renderTabContent(dom, 'prompts', state);
      } catch (err) {
        utils.showToast(dom, 'Failed to update prompt: ' + err.message, 3000, 'error');
        btn.disabled = false;
      }
    });
  });

  // Delete prompt
  root.querySelectorAll('[data-delete-prompt]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-prompt');
      const title = btn.getAttribute('data-prompt-title');
      if (!confirm(`Delete prompt "${title}"? This cannot be undone.`)) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="admin-spinner"></span>';
      try {
        await adminDeletePrompt(id);
        state.prompts = state.prompts.filter(p => String(p.id) !== String(id));
        savePersistedSnapshot(state);
        utils.showToast(dom, 'Prompt deleted', 2500, 'success');
        updateDashboardSummaryUI(dom, state);
        renderTabContent(dom, 'prompts', state);
      } catch (err) {
        utils.showToast(dom, 'Failed to delete prompt: ' + err.message, 3000, 'error');
        btn.disabled = false;
      }
    });
  });
}

function attachRefreshHandler(dom) {
  const btn = dom.app.querySelector('#admin-refresh');
  if (btn) btn.addEventListener('click', () => renderAdmin(dom, { forceRefresh: true }));
}

function attachPaginationHandlers(dom, state, container, tab) {
  container.querySelectorAll('.admin-pagination-buttons .admin-page-btn:not(.disabled)').forEach(btn => {
    btn.addEventListener('click', () => {
      const page = parseInt(btn.getAttribute('data-page'), 10);
      if (isNaN(page) || page < 1) return;
      _currentPages[tab] = page;
      renderTabContent(dom, tab, state);
      container.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
}

function attachActionHandlers(dom, state, root = dom.app) {
  const trashIcon = '<svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

  // Filter poems by selected user
  root.querySelectorAll('.admin-user-link:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', () => {
      const userId = btn.getAttribute('data-user-id');
      if (!userId) return;
      _poemsUserFilter = userId;
      _searchFilters.poems = '';
      _currentPages.poems = 1;
      setActiveTab(dom, 'poems', state);
    });
  });

  // Clear selected user poem filter
  root.querySelectorAll('[data-clear-poems-user-filter]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', () => {
      _poemsUserFilter = '';
      _currentPages.poems = 1;
      renderTabContent(dom, 'poems', state);
    });
  });

  // View poem
  root.querySelectorAll('.admin-view-btn:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', () => {
      const poemId = btn.getAttribute('data-poem-id');
      if (poemId) navigate(poemPath(poemId));
    });
  });

  // Delete poem
  root.querySelectorAll('[data-delete-poem]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-poem');
      const poem = poemMap[id];
      if (!confirm(`Delete "${poem ? poem.title : id}" and all its comments/likes? This cannot be undone.`)) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="admin-spinner"></span>';
      try {
        await adminDeletePoem(id);
        applyLocalDeletion(state, { type: 'poem', id });
        utils.showToast(dom, 'Poem deleted successfully', 2500, 'success');
        updateDashboardSummaryUI(dom, state);
        await renderTabContent(dom, _activeTab, state);
      } catch (err) {
        utils.showToast(dom, 'Failed to delete poem: ' + err.message, 3000, 'error');
        btn.disabled = false;
        btn.innerHTML = trashIcon;
      }
    });
  });

  // Delete comment
  root.querySelectorAll('[data-delete-comment]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-comment');
      if (!confirm('Delete this comment? This cannot be undone.')) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="admin-spinner"></span>';
      try {
        await adminDeleteComment(id);
        applyLocalDeletion(state, { type: 'comment', id });
        utils.showToast(dom, 'Comment deleted successfully', 2500, 'success');
        updateDashboardSummaryUI(dom, state);
        await renderTabContent(dom, _activeTab, state);
      } catch (err) {
        utils.showToast(dom, 'Failed to delete comment: ' + err.message, 3000, 'error');
        btn.disabled = false;
        btn.innerHTML = trashIcon;
      }
    });
  });

  // Delete like
  root.querySelectorAll('[data-delete-like]:not([data-bound])').forEach(btn => {
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-delete-like');
      if (!confirm('Remove this like?')) return;
      btn.disabled = true;
      btn.innerHTML = '<span class="admin-spinner"></span>';
      try {
        await adminDeleteLike(id);
        applyLocalDeletion(state, { type: 'like', id });
        utils.showToast(dom, 'Like removed successfully', 2500, 'success');
        updateDashboardSummaryUI(dom, state);
        await renderTabContent(dom, _activeTab, state);
      } catch (err) {
        utils.showToast(dom, 'Failed to remove like: ' + err.message, 3000, 'error');
        btn.disabled = false;
        btn.innerHTML = trashIcon;
      }
    });
  });
}

/*
 * ─── SUPABASE SETUP FOR USER EMAILS & FAST AGGREGATION ───────
 *
 * 1) Show user email addresses in the admin dashboard:
 *
 * CREATE OR REPLACE FUNCTION public.get_user_emails(user_ids uuid[])
 * RETURNS TABLE(id uuid, email text)
 * LANGUAGE sql
 * SECURITY DEFINER
 * SET search_path = ''
 * AS $$
 *   SELECT au.id, coalesce(nullif(au.email, ''), au.raw_user_meta_data->>'email')::text AS email
 *   FROM auth.users au
 *   WHERE au.id = ANY(user_ids);
 * $$;
 *
 * GRANT EXECUTE ON FUNCTION public.get_user_emails(uuid[]) TO anon;
 * GRANT EXECUTE ON FUNCTION public.get_user_emails(uuid[]) TO authenticated;
 *
 * 2) Show all registered users (deterministic order for pagination past 1,000 rows):
 *
 * CREATE OR REPLACE FUNCTION public.get_all_users()
 * RETURNS TABLE(id uuid, email text)
 * LANGUAGE sql
 * SECURITY DEFINER
 * SET search_path = ''
 * AS $$
 *   SELECT au.id, coalesce(nullif(au.email, ''), au.raw_user_meta_data->>'email')::text AS email
 *   FROM auth.users au
 *   ORDER BY au.created_at DESC, au.id DESC;
 * $$;
 *
 * GRANT EXECUTE ON FUNCTION public.get_all_users() TO anon;
 * GRANT EXECUTE ON FUNCTION public.get_all_users() TO authenticated;
 *
 * 3) OPTIONAL — Single-query dashboard summary (eliminates all full-table scans
 *    as the database grows to tens/hundreds of thousands of rows):
 *
 * CREATE OR REPLACE FUNCTION public.get_admin_dashboard_summary()
 * RETURNS jsonb
 * LANGUAGE sql
 * SECURITY DEFINER
 * SET search_path = ''
 * AS $$
 *   SELECT jsonb_build_object(
 *     'total_poems', (SELECT count(*) FROM public.poems),
 *     'total_comments', (SELECT count(*) FROM public.comments),
 *     'total_likes', (SELECT count(*) FROM public.likes),
 *     'total_views', (SELECT coalesce(sum(views_count), 0) FROM public.poems),
 *     'total_users', (SELECT count(*) FROM auth.users),
 *     'top_viewed', coalesce((
 *       SELECT jsonb_agg(row_to_json(t))
 *       FROM (
 *         SELECT id, title, coalesce(views_count, 0) AS views_count
 *         FROM public.poems
 *         ORDER BY coalesce(views_count, 0) DESC, created_at DESC
 *         LIMIT 5
 *       ) t
 *     ), '[]'::jsonb),
 *     'top_liked', coalesce((
 *       SELECT jsonb_agg(row_to_json(t))
 *       FROM (
 *         SELECT p.id, p.title, count(l.id) AS like_count
 *         FROM public.poems p
 *         LEFT JOIN public.likes l ON l.poem_id = p.id
 *         GROUP BY p.id, p.title
 *         ORDER BY count(l.id) DESC, p.created_at DESC
 *         LIMIT 5
 *       ) t
 *     ), '[]'::jsonb),
 *     'top_commented', coalesce((
 *       SELECT jsonb_agg(row_to_json(t))
 *       FROM (
 *         SELECT p.id, p.title, count(c.id) AS comment_count
 *         FROM public.poems p
 *         LEFT JOIN public.comments c ON c.poem_id = p.id
 *         GROUP BY p.id, p.title
 *         ORDER BY count(c.id) DESC, p.created_at DESC
 *         LIMIT 5
 *       ) t
 *     ), '[]'::jsonb)
 *   );
 * $$;
 *
 * GRANT EXECUTE ON FUNCTION public.get_admin_dashboard_summary() TO authenticated;
 *
 * 4) OPTIONAL — Fast server-side user stats for the Users tab:
 *
 * CREATE OR REPLACE FUNCTION public.get_admin_user_stats()
 * RETURNS TABLE(
 *   user_id uuid,
 *   email text,
 *   poem_count bigint,
 *   comment_count bigint,
 *   like_count bigint,
 *   last_active timestamptz
 * )
 * LANGUAGE sql
 * SECURITY DEFINER
 * SET search_path = ''
 * AS $$
 *   WITH p AS (
 *     SELECT user_id, count(*) AS cnt, max(created_at) AS last_at
 *     FROM public.poems GROUP BY user_id
 *   ),
 *   c AS (
 *     SELECT user_id, count(*) AS cnt, max(created_at) AS last_at
 *     FROM public.comments GROUP BY user_id
 *   ),
 *   l AS (
 *     SELECT user_id, count(*) AS cnt, max(created_at) AS last_at
 *     FROM public.likes GROUP BY user_id
 *   )
 *   SELECT
 *     au.id AS user_id,
 *     au.email::text AS email,
 *     coalesce(p.cnt, 0) AS poem_count,
 *     coalesce(c.cnt, 0) AS comment_count,
 *     coalesce(l.cnt, 0) AS like_count,
 *     NULLIF(GREATEST(
 *       coalesce(p.last_at, '-infinity'::timestamptz),
 *       coalesce(c.last_at, '-infinity'::timestamptz),
 *       coalesce(l.last_at, '-infinity'::timestamptz)
 *     ), '-infinity'::timestamptz) AS last_active
 *   FROM auth.users au
 *   LEFT JOIN p ON p.user_id = au.id
 *   LEFT JOIN c ON c.user_id = au.id
 *   LEFT JOIN l ON l.user_id = au.id
 *   ORDER BY (coalesce(p.cnt, 0) + coalesce(c.cnt, 0) + coalesce(l.cnt, 0)) DESC, au.id DESC;
 * $$;
 *
 * GRANT EXECUTE ON FUNCTION public.get_admin_user_stats() TO authenticated;
 *
 */
