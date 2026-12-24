import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy
} from 'firebase/firestore/lite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { decodeHeifIfNeeded, isHeifBuffer } from './imageHelper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.join(__dirname, '..', 'firebase-applet-config.json');

let db = null;
let isInitialized = false;

// --- Firestore Quota Circuit Breaker (Spark Plan 50,000 reads/day) ---
const QUOTA_STATE_FILE = path.join(__dirname, '..', 'data', 'quota_state.json');
let quotaExceededUntil = 0;
let lastQuotaMessage = '';

// Negative cache for media files not found in Firestore to prevent repeated RPC calls
const missingMediaCache = new Map();
const MISSING_MEDIA_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Короткий серверный кэш чтений Firestore: TTL + объединение параллельных запросов.
const firestoreReadCache = new Map();
async function cachedFirestoreRead(key, ttlMs, loader, fallback = []) {
  const now = Date.now();
  const current = firestoreReadCache.get(key);
  if (current && current.value !== undefined && now < current.expiresAt) return current.value;
  if (current?.promise) return current.promise;
  const promise = Promise.resolve().then(loader).then(value => {
    firestoreReadCache.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }).catch(err => {
    console.warn(`[Firestore cache] Read failed for ${key}:`, err?.message || err);
    return current && current.value !== undefined ? current.value : fallback;
  });
  firestoreReadCache.set(key, { ...(current || {}), promise });
  try { return await promise; }
  finally {
    const latest = firestoreReadCache.get(key);
    if (latest?.promise === promise) {
      firestoreReadCache.set(key, latest.value !== undefined ? { value: latest.value, expiresAt: latest.expiresAt } : {});
    }
  }
}
function invalidateFirestoreReadCache(...keys) {
  for (const key of keys) firestoreReadCache.delete(key);
}
const CATALOG_READ_CACHE_TTL_MS = 60 * 1000;


function computeQuotaResetTimestamp() {
  const now = new Date();
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric'
    });
    const parts = formatter.formatToParts(now);
    const year = parseInt(parts.find(p => p.type === 'year')?.value, 10);
    const month = parseInt(parts.find(p => p.type === 'month')?.value, 10);
    const day = parseInt(parts.find(p => p.type === 'day')?.value, 10);

    // Free daily quotas reset at midnight Pacific Time (08:00 UTC during PST).
    // Set next reset time to next midnight Pacific + 10 mins buffer
    const nextDate = new Date(Date.UTC(year, month - 1, day + 1, 8, 10, 0));
    const diff = nextDate.getTime() - now.getTime();
    if (diff > 0) return Date.now() + diff;
  } catch {}
  return Date.now() + 4 * 60 * 60 * 1000; // fallback: 4 hours
}

function loadPersistedQuotaState() {
  try {
    if (fs.existsSync(QUOTA_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(QUOTA_STATE_FILE, 'utf8'));
      if (parsed && typeof parsed.quotaExceededUntil === 'number') {
        if (Date.now() < parsed.quotaExceededUntil) {
          quotaExceededUntil = parsed.quotaExceededUntil;
          lastQuotaMessage = parsed.message || 'Quota limit exceeded';
          console.warn(`[Firestore Quota Circuit Breaker] Loaded active quota pause from disk. Cloud sync paused until ${new Date(quotaExceededUntil).toISOString()}.`);
          return;
        }
      }
    }
  } catch {}
}

function persistQuotaState(until, message) {
  try {
    fs.mkdirSync(path.dirname(QUOTA_STATE_FILE), { recursive: true });
    fs.writeFileSync(QUOTA_STATE_FILE, JSON.stringify({
      quotaExceededUntil: until,
      message,
      recordedAt: new Date().toISOString()
    }, null, 2), 'utf8');
  } catch (e) {
    console.warn('[Firestore Quota Circuit Breaker] Could not persist quota state to disk:', e.message);
  }
}

// Initialize quota state from disk on startup
loadPersistedQuotaState();

export function isFirestoreQuotaExceeded() {
  return Date.now() < quotaExceededUntil;
}

export function handlePossibleQuotaError(err, context = '') {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  const code = (err.code || '').toLowerCase();
  if (
    code === 'resource-exhausted' ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('free daily read units') ||
    msg.includes('free daily write units') ||
    msg.includes('exceed free quota limits')
  ) {
    const resetTime = computeQuotaResetTimestamp();
    quotaExceededUntil = resetTime;
    lastQuotaMessage = err.message || 'Quota limit exceeded';
    persistQuotaState(quotaExceededUntil, lastQuotaMessage);
    console.warn(`[Firestore Quota Circuit Breaker] ${context ? context + ': ' : ''}Spark daily quota reached. Pausing cloud sync until midnight Pacific (${new Date(quotaExceededUntil).toISOString()}). Catalog running seamlessly from local disk.`);
    if (typeof retryInterval !== 'undefined' && retryInterval) {
      clearInterval(retryInterval);
      retryInterval = null;
    }
    return true;
  }
  return false;
}

// Initialize Firebase safely
export function getDb() {
  if (db) return db;
  if (!fs.existsSync(CONFIG_PATH)) {
    console.warn('Firebase config not found at', CONFIG_PATH);
    return null;
  }
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const app = getApps().length === 0 ? initializeApp(config) : getApp();
    db = getFirestore(app, config.firestoreDatabaseId || undefined);
    isInitialized = true;
    return db;
  } catch (err) {
    console.error('Failed to initialize Firebase Firestore:', err);
    return null;
  }
}

// Рекурсивная очистка данных от undefined для безопасной записи в Firestore
export function sanitizeData(obj) {
  if (obj === undefined) return null;
  if (obj === null) return null;
  if (Array.isArray(obj)) {
    return obj.map(item => sanitizeData(item));
  }
  if (typeof obj === 'object') {
    const clean = {};
    for (const [key, val] of Object.entries(obj)) {
      if (val === undefined) {
        clean[key] = null;
      } else if (val !== null && typeof val === 'object') {
        clean[key] = sanitizeData(val);
      } else {
        clean[key] = val;
      }
    }
    return clean;
  }
  return obj;
}

// -------------------------------------------------------------
// ROOMS (Музейные залы и депозитарии)
// -------------------------------------------------------------
const INITIAL_ROOMS = [
  {
    id: 'room-modam-office',
    name: 'Modam Office',
    building: 'Thailand, Phuket',
    description: 'Офис Modam — коллекционная экспозиция',
    status: 'active',
    order: 1
  },
  {
    id: 'room-roman-room',
    name: 'Roman Room',
    building: 'Thailand, Phuket',
    description: 'Зал Roman Room — арт-пространство коллекции',
    status: 'active',
    order: 2
  },
  {
    id: 'room-bedroom',
    name: 'Bedroom',
    building: 'Thailand, Phuket',
    description: 'Спальня — приватная галерея экспонатов',
    status: 'active',
    order: 3
  },
  {
    id: 'room-shef-office',
    name: 'Shef Office',
    building: 'Thailand, Phuket',
    description: 'Офис Шефа — флагманские экспонаты фонда',
    status: 'active',
    order: 4
  },
  {
    id: 'room-main-hall',
    name: 'Main Hall',
    building: 'Thailand, Phuket',
    description: 'Главный зал — центральная витрина арт-винила',
    status: 'active',
    order: 5
  },
  {
    id: 'room-kitchen',
    name: 'Kitchen',
    building: 'Thailand, Phuket',
    description: 'Кухня — экспозиция предметов дизайнерского быта и фигурок',
    status: 'active',
    order: 6
  },
  {
    id: 'room-hall-first-floor',
    name: 'Hall First Floor',
    building: 'Thailand, Phuket',
    description: 'Холл 1-го этажа — приветственная галерея коллекции',
    status: 'active',
    order: 7
  },
  {
    id: 'room-dinning-room',
    name: 'Dinning Room',
    building: 'Thailand, Phuket',
    description: 'Столовая — экспозиционная зона скульптур и композиций',
    status: 'active',
    order: 8
  },
  {
    id: 'room-guest-room',
    name: 'Guest Room',
    building: 'Thailand, Phuket',
    description: 'Гостевая комната — тиражные серии и арт-объекты',
    status: 'active',
    order: 9
  },
  {
    id: 'room-gym',
    name: 'Gym',
    building: 'Thailand, Phuket',
    description: 'Спортзал (Gym) — зона динамической арт-коллекции и скульптур',
    status: 'active',
    order: 10
  },
  {
    id: 'room-moscow-gallery',
    name: 'Галерея Москва',
    building: 'Россия, Москва',
    description: 'Московская экспозиция коллекции — открытый выставочный зал',
    status: 'active',
    order: 11
  },
  {
    id: 'room-moscow-depository',
    name: 'Депозитарий Москва',
    building: 'Россия, Москва',
    description: 'Московское хранилище фонда — закрытый спецхран',
    status: 'depository',
    order: 12
  },
  {
    id: 'room-spb-gallery',
    name: 'Галерея Санкт-Петербург',
    building: 'Россия, Санкт-Петербург',
    description: 'Петербургская экспозиция авторской скульптуры и винила',
    status: 'active',
    order: 13
  },
  {
    id: 'room-spb-depository',
    name: 'Депозитарий Санкт-Петербург',
    building: 'Россия, Санкт-Петербург',
    description: 'Петербургский депозитарий и реставрационный фонд',
    status: 'depository',
    order: 14
  }
];

// Кэш комнат в оперативной памяти (TTL 30 минут)
let cachedRooms = null;
let lastRoomsFetchTime = 0;
const ROOMS_CACHE_TTL_MS = 30 * 60 * 1000;

export function invalidateRoomsCache() {
  cachedRooms = null;
  lastRoomsFetchTime = 0;
}

export async function getAllRooms(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedRooms && (now - lastRoomsFetchTime < ROOMS_CACHE_TTL_MS)) {
    return cachedRooms;
  }

  if (isFirestoreQuotaExceeded()) {
    return cachedRooms || INITIAL_ROOMS;
  }

  const firestore = getDb();
  if (!firestore) return cachedRooms || INITIAL_ROOMS;

  try {
    const snap = await getDocs(collection(firestore, 'rooms'));
    if (snap.empty) {
      await seedInitialRooms();
      cachedRooms = [...INITIAL_ROOMS];
      lastRoomsFetchTime = Date.now();
      return cachedRooms;
    }
    const list = [];
    snap.forEach(d => list.push({ id: d.id, ...d.data() }));

    // Ensure Gym is also provisioned into existing database
    const hasGym = list.some(r => (r.name && r.name.toLowerCase() === 'gym') || r.id === 'room-gym');
    if (!hasGym) {
      const gymRoom = INITIAL_ROOMS.find(r => r.id === 'room-gym');
      if (gymRoom) {
        try {
          await setDoc(doc(firestore, 'rooms', gymRoom.id), sanitizeData({
            name: gymRoom.name,
            building: gymRoom.building,
            description: gymRoom.description,
            status: gymRoom.status,
            order: gymRoom.order,
            created_at: new Date().toISOString()
          }), { merge: true });
          list.push(gymRoom);
        } catch (e) {
          list.push(gymRoom);
        }
      }
    }

    cachedRooms = list.sort((a, b) => (a.order || 99) - (b.order || 99));
    lastRoomsFetchTime = Date.now();
    return cachedRooms;
  } catch (err) {
    handlePossibleQuotaError(err, 'getAllRooms');
    console.warn('Error fetching rooms from Firestore, using memory fallback:', err.message);
    return cachedRooms || INITIAL_ROOMS;
  }
}

export async function seedInitialRooms() {
  const firestore = getDb();
  if (!firestore) return;
  for (const r of INITIAL_ROOMS) {
    try {
      await setDoc(doc(firestore, 'rooms', r.id), sanitizeData({
        name: r.name,
        building: r.building,
        description: r.description,
        status: r.status,
        order: r.order,
        created_at: new Date().toISOString()
      }), { merge: true });
    } catch (e) {
      console.warn('Error seeding room', r.id, e.message);
    }
  }
  invalidateRoomsCache();
}

export async function saveRoom(id, roomData) {
  const firestore = getDb();
  if (!firestore) return;
  const docRef = id ? doc(firestore, 'rooms', id) : doc(collection(firestore, 'rooms'));
  const payload = sanitizeData({
    ...roomData,
    updated_at: new Date().toISOString()
  });
  await setDoc(docRef, payload, { merge: true });
  invalidateRoomsCache();
  return docRef.id;
}

export async function getRoomById(id) {
  const rooms = await getAllRooms();
  return rooms.find(r => r.id === id || r.name === id) || null;
}

export async function deleteRoom(id) {
  const firestore = getDb();
  if (!firestore) return;
  try {
    await deleteDoc(doc(firestore, 'rooms', id));
  } catch (err) {
    console.warn('Error deleting room:', err.message);
  } finally {
    invalidateRoomsCache();
  }
}

export async function moveToyBetweenRooms(toyId, toRoomId, newSpot = {}, reason = 'Ротация экспозиции', curator = 'Хранитель фонда') {
  const rooms = await getAllRooms();
  const targetRoom = rooms.find(r => r.id === toRoomId || r.name === toRoomId);
  if (!targetRoom) throw new Error('Целевая комната не найдена');

  const updates = {
    room_id: targetRoom.id,
    hall: targetRoom.name,
    building: targetRoom.building || 'Главный павильон',
    rack: newSpot.rack !== undefined ? newSpot.rack : '',
    display_case: newSpot.display_case !== undefined ? newSpot.display_case : '',
    shelf: newSpot.shelf !== undefined ? newSpot.shelf : '',
    slot: newSpot.slot !== undefined ? newSpot.slot : '',
    location_detail: newSpot.location_detail || [targetRoom.building, targetRoom.name, newSpot.rack, newSpot.display_case, newSpot.shelf, newSpot.slot].filter(Boolean).join(', '),
    is_on_loan: false,
    status: 'in_collection'
  };

  await saveToyItem(toyId, updates);
  return { targetRoom, updates };
}

// -------------------------------------------------------------
// TOY MODELS & TOY ITEMS
// -------------------------------------------------------------

export async function getAllToyItems() {
  if (isFirestoreQuotaExceeded()) return firestoreReadCache.get('toy_items')?.value || [];
  return cachedFirestoreRead('toy_items', CATALOG_READ_CACHE_TTL_MS, async () => {
    const firestore = getDb();
    if (!firestore) return firestoreReadCache.get('toy_items')?.value || [];
    const snap = await getDocs(collection(firestore, 'toy_items'));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }, firestoreReadCache.get('toy_items')?.value || []);
}
export async function getToyItemById(id) {
  if (isFirestoreQuotaExceeded()) return null;
  const firestore = getDb();
  if (!firestore) return null;
  try {
    const docSnap = await getDoc(doc(firestore, 'toy_items', String(id)));
    if (!docSnap.exists()) return null;
    return { id: docSnap.id, ...docSnap.data() };
  } catch (err) {
    handlePossibleQuotaError(err, 'getToyItemById');
    console.warn('Error reading toy_item', id, err.message);
    return null;
  }
}

// =============================================================
// СИНХРОНИЗАЦИЯ КАТАЛОГА И СЛУЖЕБНЫЙ ДОКУМЕНТ system_meta/sync_state
// =============================================================
const SYNC_META_FILE = path.join(__dirname, '..', 'data', 'sync_meta.json');

let pendingSyncUpdate = null;
let retryInterval = null;

function readLocalSyncMeta() {
  try {
    if (fs.existsSync(SYNC_META_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SYNC_META_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.needs_cloud_sync_update && !pendingSyncUpdate && !isFirestoreQuotaExceeded()) {
          pendingSyncUpdate = {
            version: parsed.pending_version || parsed.version,
            items_count: parsed.pending_items_count ?? parsed.items_count,
            timestamp: parsed.pending_timestamp || parsed.updated_at,
            last_error: parsed.pending_error || 'Previous update failed'
          };
          schedulePendingSyncRetry();
        }
        return parsed;
      }
    }
  } catch (e) {
    console.warn('[Sync] Could not read local sync_meta.json:', e.message);
  }
  return null;
}

function writeLocalSyncMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(SYNC_META_FILE), { recursive: true });
    fs.writeFileSync(SYNC_META_FILE, JSON.stringify(meta, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[Sync] Could not write local sync_meta.json:', e.message);
  }
}

let syncRetryAttempts = 0;
const MAX_SYNC_RETRIES = 3;

function schedulePendingSyncRetry() {
  if (isFirestoreQuotaExceeded()) return;
  if (retryInterval) return;
  syncRetryAttempts = 0;
  retryInterval = setInterval(async () => {
    if (isFirestoreQuotaExceeded() || syncRetryAttempts >= MAX_SYNC_RETRIES) {
      clearInterval(retryInterval);
      retryInterval = null;
      return;
    }
    syncRetryAttempts++;
    const local = readLocalSyncMeta();
    if (!pendingSyncUpdate && (!local || !local.needs_cloud_sync_update)) {
      clearInterval(retryInterval);
      retryInterval = null;
      return;
    }
    try {
      const res = await flushPendingSyncState();
      if (res && res.success) {
        console.log('[Sync] Pending sync state update successfully flushed to Firestore.');
        clearInterval(retryInterval);
        retryInterval = null;
        syncRetryAttempts = 0;
      }
    } catch (e) {
      if (handlePossibleQuotaError(e, 'schedulePendingSyncRetry')) {
        clearInterval(retryInterval);
        retryInterval = null;
        return;
      }
      console.warn('[Sync] Background retry of sync state update failed:', e.message);
    }
  }, 5 * 60 * 1000); // 5 minutes instead of 15 seconds
  if (retryInterval && retryInterval.unref) retryInterval.unref();
}

export async function flushPendingSyncState(firestoreParam = null) {
  if (isFirestoreQuotaExceeded()) return { success: false, quotaExceeded: true };
  const firestore = firestoreParam || getDb();
  if (!firestore) return { success: false, reason: 'no_db' };

  const local = readLocalSyncMeta();
  if (!pendingSyncUpdate && (!local || !local.needs_cloud_sync_update)) {
    return { success: true, pending: false };
  }

  const itemsCount = pendingSyncUpdate?.items_count ?? local?.pending_items_count ?? null;
  console.log('[Sync] Retrying pending update to system_meta/sync_state in Firestore...');
  const res = await updateSyncState(firestore, itemsCount);
  return res;
}

let cachedCloudSyncState = null;
let lastCloudSyncStateFetchTime = 0;
const CLOUD_SYNC_STATE_TTL_MS = 15 * 60 * 1000; // 15 minutes

export async function getCloudSyncState(force = false) {
  const now = Date.now();
  if (!force && cachedCloudSyncState && (now - lastCloudSyncStateFetchTime < CLOUD_SYNC_STATE_TTL_MS)) {
    return cachedCloudSyncState;
  }
  if (isFirestoreQuotaExceeded()) return cachedCloudSyncState || null;
  const firestore = getDb();
  if (!firestore) return cachedCloudSyncState || null;
  try {
    const docSnap = await getDoc(doc(firestore, 'system_meta', 'sync_state'));
    if (docSnap.exists()) {
      cachedCloudSyncState = docSnap.data();
      lastCloudSyncStateFetchTime = now;
      return cachedCloudSyncState;
    }
  } catch (err) {
    if (handlePossibleQuotaError(err, 'getCloudSyncState')) {
      return cachedCloudSyncState || null;
    }
    console.warn('[Sync] Error reading system_meta/sync_state:', err.message);
  }
  return cachedCloudSyncState || null;
}

export async function updateSyncState(firestoreParam = null, itemsCount = null) {
  if (isFirestoreQuotaExceeded()) {
    return { success: false, quotaExceeded: true, error: 'quota_exceeded' };
  }
  const firestore = firestoreParam || getDb();
  if (!firestore) {
    console.warn('[Sync] Cannot update sync state: Firestore not initialized.');
    return { success: false, error: 'no_db' };
  }

  const newVersion = Date.now();
  const payload = {
    version: newVersion,
    updated_at: new Date().toISOString()
  };
  if (itemsCount !== null && itemsCount !== undefined) {
    payload.items_count = itemsCount;
  }

  // Попытка записи с повторами (до 3 попыток с задержкой)
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await setDoc(doc(firestore, 'system_meta', 'sync_state'), payload, { merge: true });
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (handlePossibleQuotaError(err, 'updateSyncState')) {
        return { success: false, quotaExceeded: true, error: err.message };
      }
      console.warn(`[Sync] Attempt ${attempt}/3 to update system_meta/sync_state failed:`, err.message);
      if (attempt < 3) {
        await new Promise(res => setTimeout(res, 200 * attempt));
      }
    }
  }

  if (lastError) {
    if (handlePossibleQuotaError(lastError, 'updateSyncState')) {
      return { success: false, quotaExceeded: true, error: lastError.message };
    }
    // Ошибка НЕ остаётся незамеченной: фиксируем её и ставим в очередь повторов
    console.error('[Sync CRITICAL] Failed to update system_meta/sync_state in Firestore after 3 retries:', lastError.message);
    pendingSyncUpdate = {
      version: newVersion,
      items_count: itemsCount,
      timestamp: payload.updated_at,
      last_error: lastError.message
    };
    const local = readLocalSyncMeta() || {};
    writeLocalSyncMeta({
      ...local,
      needs_cloud_sync_update: true,
      pending_version: newVersion,
      pending_items_count: itemsCount,
      pending_error: lastError.message,
      pending_timestamp: payload.updated_at
    });
    schedulePendingSyncRetry();
    return { success: false, error: lastError.message, pending: true, version: newVersion };
  }

  // Успешная запись: сбрасываем флаги ожидания и кэш диагностики
  healthCache = null;
  lastHealthCheckTime = 0;
  pendingSyncUpdate = null;
  const local = readLocalSyncMeta() || {};
  writeLocalSyncMeta({
    ...local,
    version: newVersion,
    updated_at: payload.updated_at,
    needs_cloud_sync_update: false,
    pending_error: null,
    pending_version: null,
    pending_items_count: null,
    ...(itemsCount !== null && itemsCount !== undefined ? { items_count: itemsCount } : {})
  });

  cachedCloudSyncState = payload;
  lastCloudSyncStateFetchTime = Date.now();

  return { success: true, version: newVersion, payload };
}

export async function saveToyItem(id, itemData, itemsCount = null, options = {}) {
  if (isFirestoreQuotaExceeded()) return String(id);
  const firestore = getDb();
  if (!firestore) return id;
  const docRef = doc(firestore, 'toy_items', String(id));
  const payload = sanitizeData({
    ...itemData,
    id: isNaN(Number(id)) ? id : Number(id),
    updated_at: new Date().toISOString()
  });
  try {
    await setDoc(docRef, payload, { merge: true });
    invalidateFirestoreReadCache('toy_items');
    // Прямое обновление кэша здоровья: успешная запись подтверждает работоспособность БД без лишних проверочных чтений
    healthCache = {
      ok: true,
      databaseId: 'ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0',
      message: 'Firebase Firestore подключен и работает стабильно'
    };
    lastHealthCheckTime = Date.now();

    if (!options.skipSyncUpdate) {
      const syncRes = await updateSyncState(firestore, itemsCount);
      if (syncRes && !syncRes.success && !syncRes.quotaExceeded) {
        console.warn(`[ToyItem] Exhibit #${id} saved to Firestore, but sync version update failed (${syncRes.error}). Flagged for retry.`);
      }
    }
  } catch (err) {
    if (handlePossibleQuotaError(err, 'saveToyItem')) {
      return String(id);
    }
    throw err;
  }
  return docRef.id;
}

export async function saveToyModel(modelId, modelData, options = {}) {
  if (isFirestoreQuotaExceeded()) return String(modelId);
  const firestore = getDb();
  if (!firestore) return modelId;
  const docRef = doc(firestore, 'toy_models', String(modelId));
  const payload = sanitizeData({
    ...modelData,
    updated_at: new Date().toISOString()
  });
  try {
    await setDoc(docRef, payload, { merge: true });
    invalidateFirestoreReadCache('toy_models');
    healthCache = {
      ok: true,
      databaseId: 'ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0',
      message: 'Firebase Firestore подключен и работает стабильно'
    };
    lastHealthCheckTime = Date.now();

    if (!options.skipSyncUpdate) {
      const syncRes = await updateSyncState(firestore);
      if (syncRes && !syncRes.success && !syncRes.quotaExceeded) {
        console.warn(`[ToyModel] Model ${modelId} saved, but sync version update failed (${syncRes.error}). Flagged for retry.`);
      }
    }
  } catch (err) {
    if (handlePossibleQuotaError(err, 'saveToyModel')) {
      return String(modelId);
    }
    throw err;
  }
  return docRef.id;
}

export async function getToyModel(modelId) {
  const firestore = getDb();
  if (!firestore) return null;
  try {
    const d = await getDoc(doc(firestore, 'toy_models', String(modelId)));
    return d.exists() ? { id: d.id, ...d.data() } : null;
  } catch {
    return null;
  }
}

export async function deleteToyItemFromFirestore(id, itemsCount = null) {
  const firestore = getDb();
  if (!firestore) return;
  try {
    await deleteDoc(doc(firestore, 'toy_items', String(id)));
    invalidateFirestoreReadCache('toy_items', 'packagings', 'packaging:item:' + String(id));
    // Delete any associated packaging document
    const q = query(
      collection(firestore, 'packagings'),
      where('item_id', '==', String(id))
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      await deleteDoc(d.ref);
    }
    const syncRes = await updateSyncState(firestore, itemsCount);
    if (syncRes && !syncRes.success) {
      console.warn(`[ToyItem] Exhibit #${id} deleted from Firestore, but sync version update failed. Flagged for retry.`);
    }
  } catch (err) {
    console.warn('Error deleting toy item from Firestore:', err.message);
  }
}

export async function getAllToyModels() {
  if (isFirestoreQuotaExceeded()) return firestoreReadCache.get('toy_models')?.value || [];
  return cachedFirestoreRead('toy_models', CATALOG_READ_CACHE_TTL_MS, async () => {
    const firestore = getDb();
    if (!firestore) return firestoreReadCache.get('toy_models')?.value || [];
    const snap = await getDocs(collection(firestore, 'toy_models'));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }, firestoreReadCache.get('toy_models')?.value || []);
}
export async function seedCatalogToFirestore(store, initialToys = []) {
  if (!initialToys || initialToys.length === 0) return;
  console.log('Explicitly seeding catalog to Firestore upon admin request...');
  for (const t of initialToys) {
    const itemId = String(t.id);
    const modelId = t.model_id || `model_${t.id}`;
    await saveToyModel(modelId, {
      name: t.name,
      brand: t.brand,
      author: t.author,
      series: t.series,
      material: t.material,
      release_year: t.release_year,
      height: t.height,
      description: t.description
    });
    await saveToyItem(itemId, { ...t });
    if (t.has_box !== undefined) {
      await savePackagingForItem(itemId, t.inventory_number, {
        has_box: t.has_box,
        box_condition: t.box_condition,
        storage_detail: t.box_storage_detail,
        notes: t.box_notes,
        storage_room_id: t.box_storage_room_id,
        photos: t.box_photos || []
      });
    }
  }
  store.toys = [...initialToys];
  store.save();
  console.log(`Seeded ${initialToys.length} exhibits to Firestore.`);
}

export async function syncAllToysWithFirestore(store, force = false) {
  if (force) {
    quotaExceededUntil = 0;
    healthCache = null;
  } else if (isFirestoreQuotaExceeded()) {
    console.log('[Sync] Firestore daily quota reached, serving catalogue from local store.');
    return { success: true, count: store ? store.getAll().length : 0, quotaExceeded: true };
  }
  const firestore = getDb();
  if (!firestore) {
    console.warn('Firestore not initialized, relying on in-memory store');
    return;
  }

  // 1. Проверка версии синхронизации перед полной выгрузкой
  if (!force) {
    try {
      const localMeta = readLocalSyncMeta();

      // Если зафиксирована необходимость повторного обновления версии в облаке - пробуем выполнить сейчас
      if (localMeta && localMeta.needs_cloud_sync_update) {
        console.warn('[Sync] Found pending cloud sync update in local state. Flushing...');
        await flushPendingSyncState(firestore);
      }

      const refreshedLocalMeta = readLocalSyncMeta();
      const cloudState = await getCloudSyncState();
      const localToys = store ? store.getAll() : [];

      const isLocalValid =
        Array.isArray(localToys) &&
        localToys.length > 0 &&
        localToys.every(t => t && (t.id !== undefined && t.id !== null));

      // Синхронизация считается подтверждённой только если нет незавершённого обновления
      const hasPendingUpdate = Boolean(refreshedLocalMeta?.needs_cloud_sync_update || pendingSyncUpdate);

      if (isLocalValid && !hasPendingUpdate) {
        if (
          cloudState &&
          cloudState.version &&
          refreshedLocalMeta &&
          refreshedLocalMeta.version &&
          String(cloudState.version) === String(refreshedLocalMeta.version) &&
          (cloudState.items_count === undefined || cloudState.items_count === localToys.length)
        ) {
          console.log(`[Sync] Local catalog is up to date with cloud version ${cloudState.version} (${localToys.length} items). Skipping full 3-collection download.`);
          return { success: true, skipped: true, count: localToys.length, version: cloudState.version };
        }

        // Если локальный каталог уже полностью сформирован и совпадает по количеству — синхронизируем версию без скачивания
        if (cloudState && cloudState.version && (cloudState.items_count === undefined || cloudState.items_count === localToys.length)) {
          writeLocalSyncMeta({
            ...(refreshedLocalMeta || {}),
            version: cloudState.version,
            updated_at: cloudState.updated_at || new Date().toISOString(),
            items_count: localToys.length,
            needs_cloud_sync_update: false,
            status: 'confirmed'
          });
          console.log(`[Sync] Local catalog populated (${localToys.length} items). Aligned to cloud version ${cloudState.version}. Skipping full 3-collection download.`);
          return { success: true, skipped: true, count: localToys.length, version: cloudState.version };
        }

        // Если облако недоступно или не вернуло состояние, надёжно используем готовый локальный каталог
        if (!cloudState) {
          console.log(`[Sync] Serving ready local catalog (${localToys.length} items). Skipping full 3-collection download.`);
          return { success: true, skipped: true, count: localToys.length };
        }
      }
    } catch (checkErr) {
      console.warn('[Sync] Version check failed, checking if local fallback is valid:', checkErr.message);
      if (store && store.getAll().length > 0) {
        return { success: true, skipped: true, count: store.getAll().length };
      }
    }
  }

  // 2. Полная синхронизация, если версии не совпадают, локальные данные неполные или force === true
  try {
    const [itemsSnap, packagingsSnap, modelsSnap] = await Promise.all([
      getDocs(collection(firestore, 'toy_items')),
      getDocs(collection(firestore, 'packagings')),
      getDocs(collection(firestore, 'toy_models'))
    ]);

    // Если база данных пуста — сохраняем её пустой (не перезаписываем дефолтным массивом)
    if (itemsSnap.empty) {
      const localToys = store.getAll();

      if (localToys.length > 0) {
        console.warn(
          `[Firestore] Cloud catalog is empty. Preserving ${localToys.length} local toys. No local data deleted.`
        );
      } else {
        console.log('[Firestore] Cloud and local catalogs are empty.');
      }

      return { success: true, count: 0 };
    }

    // Build packaging map by item_id
    const packagingsByItemId = {};
    packagingsSnap.forEach(d => {
      const data = d.data();
      if (data.item_id) {
        packagingsByItemId[String(data.item_id)] = data;
      }
    });

    // Build model map by model_id
    const modelsById = {};
    modelsSnap.forEach(d => {
      modelsById[d.id] = d.data();
    });

    const firestoreToys = [];
    itemsSnap.forEach(d => {
      const raw = d.data();
      const numId = Number(d.id);
      const item = {
        id: isNaN(numId) ? d.id : numId,
        ...raw
      };
      const strId = String(d.id);

      // Merge packaging data
      const pack = packagingsByItemId[strId];
      if (pack) {
        if (item.has_box === undefined || item.has_box === null) {
          item.has_box = pack.has_box;
        }
        item.box_condition = item.box_condition || pack.box_condition || '';
        item.box_storage_detail = item.box_storage_detail || pack.storage_detail || '';
        item.box_notes = item.box_notes || pack.notes || '';
        item.box_storage_room_id = item.box_storage_room_id || pack.storage_room_id || '';
        if (pack.photos && pack.photos.length) {
          item.box_photos = pack.photos;
        }
      }

      // Merge model data if not set on item
      const model = item.model_id ? modelsById[item.model_id] : null;
      if (model) {
        if (!item.name) item.name = model.name;
        if (!item.brand) item.brand = model.brand;
        if (!item.series) item.series = model.series;
        if (!item.author) item.author = model.author;
        if (!item.material) item.material = model.material;
        if (!item.description) item.description = model.description;
        if (item.release_year === undefined || item.release_year === null) {
          item.release_year = model.release_year;
        }
      }

      firestoreToys.push(item);
    });

    firestoreToys.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    store.toys = firestoreToys;
    store.save();

    // Обновляем метки версии синхронизации в облаке и локально
    let cloudState = await getCloudSyncState();
    let effectiveVersion = cloudState?.version;

    if (!effectiveVersion) {
      const updateRes = await updateSyncState(firestore, firestoreToys.length);
      if (updateRes && updateRes.success) {
        effectiveVersion = updateRes.version;
      }
    }

    if (!effectiveVersion) {
      // Требование: не считать синхронизацию успешной, если версия не обновлена
      console.error('[Sync ERROR] Cloud sync state version could not be confirmed in Firestore.');
      writeLocalSyncMeta({
        version: null,
        needs_cloud_sync_update: true,
        pending_items_count: firestoreToys.length,
        updated_at: new Date().toISOString(),
        items_count: firestoreToys.length,
        status: 'unconfirmed'
      });
      return {
        success: false,
        count: firestoreToys.length,
        warning: 'Версия синхронизации в облаке не подтверждена'
      };
    }

    writeLocalSyncMeta({
      version: effectiveVersion,
      updated_at: cloudState?.updated_at || new Date().toISOString(),
      items_count: firestoreToys.length,
      needs_cloud_sync_update: false,
      status: 'confirmed'
    });

    console.log(`Successfully synced ${firestoreToys.length} toy cards with Firestore (version: ${effectiveVersion}).`);
    return { success: true, count: firestoreToys.length, version: effectiveVersion };
  } catch (err) {
    if (handlePossibleQuotaError(err, 'syncAllToysWithFirestore')) {
      return { success: true, count: store ? store.getAll().length : 0, quotaExceeded: true };
    }
    console.error('Error syncing toys with Firestore:', err.message);
    return { success: false, error: err.message };
  }
}

// -------------------------------------------------------------
// ФОНОВАЯ СВЕРКА ВЕРСИИ ДЛЯ МУЛЬТИ-ЭКЗЕМПЛЯРОВ CLOUD RUN
// -------------------------------------------------------------
export async function checkAndSyncIfOutdated(store) {
  if (isFirestoreQuotaExceeded()) return;
  const firestore = getDb();
  if (!firestore) return;
  try {
    const localMeta = readLocalSyncMeta();
    if (localMeta && localMeta.needs_cloud_sync_update) {
      await flushPendingSyncState(firestore);
    }

    const cloudState = await getCloudSyncState();
    if (!cloudState || !cloudState.version) return;

    const currentLocal = readLocalSyncMeta();
    const localToys = store ? store.getAll() : [];

    const cloudVersion = Number(cloudState.version) || 0;
    const localVersion = Number(currentLocal?.version) || 0;

    // Сверяем версии: загружаем из облака ТОЛЬКО если в локальном хранилище пусто
    if (cloudVersion > localVersion && !currentLocal?.needs_cloud_sync_update) {
      if (localToys.length === 0) {
        console.log(`[Sync] Background check: local store is empty, syncing from cloud...`);
        await syncAllToysWithFirestore(store, false);
      } else {
        // Локальный каталог уже заполнен — обновляем локальный номер версии без повторного скачивания всей базы
        console.log(`[Sync] Local catalog already populated (${localToys.length} items). Aligning version to cloud ${cloudVersion} without full re-download.`);
        writeLocalSyncMeta({
          ...(currentLocal || {}),
          version: cloudVersion,
          updated_at: cloudState.updated_at || new Date().toISOString(),
          items_count: localToys.length,
          needs_cloud_sync_update: false,
          status: 'confirmed'
        });
      }
    }
  } catch (err) {
    if (handlePossibleQuotaError(err, 'checkAndSyncIfOutdated')) return;
    console.warn('[Sync] Background sync check warning:', err.message);
  }
}

// -------------------------------------------------------------
// ВРЕМЕННЫЙ ВЫВОЗ И ПЕРЕМЕЩЕНИЯ (ЧАСТЬ C)
// -------------------------------------------------------------
export async function updateItemLoanStatus(itemId, loanData, curator = 'Хранитель фонда', fallbackToy = null) {
  const item = fallbackToy || await getToyItemById(itemId);
  if (!item) throw new Error('Экспонат не найден');

  const now = new Date().toISOString();
  const updates = {};
  const isLoanOut = Boolean(loanData.is_on_loan);

  if (isLoanOut) {
    // Временный вывоз
    // Фиксируем базовое место, если ещё не было сохранено
    const baseRoom = item.base_room_id || item.room_id || '';
    const baseDetail = item.base_location_detail || item.location_detail || '';

    updates.is_on_loan = true;
    updates.status = 'temporarily_removed';
    updates.base_room_id = baseRoom;
    updates.base_location_detail = baseDetail;
    updates.loan_destination = loanData.loan_destination || '';
    updates.loan_reason = loanData.loan_reason || '';
    updates.loan_date_out = loanData.loan_date_out || now.split('T')[0];
    updates.loan_expected_return_date = loanData.loan_expected_return_date || '';
    updates.loan_responsible_person = loanData.loan_responsible_person || curator;

    // Запись в историю перемещений
    await recordMovement({
      item_id: String(itemId),
      inventory_number: item.inventory_number,
      timestamp: now,
      from_location: `${item.room_name || item.hall || 'Зал фонда'} (${item.location_detail || 'витрина'})`,
      to_location: `ВЫВЕЗЕН: ${loanData.loan_destination || 'Временная выставка'}`,
      reason: loanData.loan_reason || 'Временный вывоз экспоната',
      curator: loanData.loan_responsible_person || curator,
      comment: `Срок возврата: ${loanData.loan_expected_return_date || 'не указан'}`
    });

  } else {
    // Возврат в музей
    const returnRoom = loanData.room_id || item.base_room_id || item.room_id || 'hall-contemporary-design';
    const returnDetail = loanData.location_detail || item.base_location_detail || item.location_detail || '';

    updates.is_on_loan = false;
    updates.status = 'in_collection';
    updates.room_id = returnRoom;
    updates.location_detail = returnDetail;
    updates.loan_actual_return_date = now.split('T')[0];

    // Запись в историю перемещений
    await recordMovement({
      item_id: String(itemId),
      inventory_number: item.inventory_number,
      timestamp: now,
      from_location: `ВЫВЕЗЕН: ${item.loan_destination || 'Временная выставка'}`,
      to_location: `ВОЗВРАЩЕН: ${returnRoom} (${returnDetail})`,
      reason: 'Возврат экспоната в фонд',
      curator,
      comment: 'Экспонат возвращён и размещён на витрине'
    });
  }

  await saveToyItem(itemId, updates, null, { skipSyncUpdate: true });
  return { ...item, ...updates };
}

// -------------------------------------------------------------
// ИСТОРИЯ ПЕРЕМЕЩЕНИЙ (ЛОКАЛЬНАЯ + FIRESTORE)
// -------------------------------------------------------------
const MOVEMENTS_FILE = path.join(__dirname, '..', 'data', 'movements.json');
let localMovements = null;

function loadLocalMovements() {
  if (localMovements) return localMovements;
  try {
    if (fs.existsSync(MOVEMENTS_FILE)) {
      const raw = fs.readFileSync(MOVEMENTS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        localMovements = parsed;
        return localMovements;
      }
    }
  } catch (e) {
    console.warn('Error loading movements file:', e.message);
  }
  localMovements = [];
  return localMovements;
}

function saveLocalMovements() {
  try {
    if (!localMovements) return;
    fs.mkdirSync(path.dirname(MOVEMENTS_FILE), { recursive: true });
    fs.writeFileSync(MOVEMENTS_FILE, JSON.stringify(localMovements, null, 2), 'utf-8');
  } catch (e) {
    console.warn('Error saving movements file:', e.message);
  }
}

export async function recordMovement(movement) {
  const list = loadLocalMovements();
  const entry = {
    id: movement.id || `mov_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    ...movement,
    created_at: movement.created_at || new Date().toISOString()
  };
  list.unshift(entry);
  saveLocalMovements();

  if (isFirestoreQuotaExceeded()) return;
  const firestore = getDb();
  if (!firestore) return;
  try {
    await addDoc(collection(firestore, 'movement_history'), sanitizeData(entry));
  } catch (err) {
    handlePossibleQuotaError(err, 'recordMovement');
    console.warn('Error recording movement:', err.message);
  }
}

export async function getItemMovementHistory(itemId, fallbackToy = null) {
  const localList = loadLocalMovements();
  const matched = localList.filter(m => String(m.item_id) === String(itemId));
  if (matched.length > 0) {
    return matched.sort((a, b) => new Date(b.timestamp || b.created_at || 0) - new Date(a.timestamp || a.created_at || 0));
  }

  // Если локально пока нет, проверяем Firestore
  const firestore = getDb();
  let list = [];
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      const q = query(
        collection(firestore, 'movement_history'),
        where('item_id', '==', String(itemId))
      );
      const snap = await getDocs(q);
      snap.forEach(d => {
        const item = { id: d.id, ...d.data() };
        list.push(item);
        localList.push(item);
      });
      if (list.length > 0) saveLocalMovements();
    } catch (err) {
      handlePossibleQuotaError(err, 'getItemMovementHistory');
      console.warn('Error getting movement history:', err.message);
    }
  }

  // Если у экспоната нет истории перемещений, возвращаем первичное поступление
  if (list.length === 0 && fallbackToy) {
    const initialEntry = {
      id: `mov_init_${itemId}`,
      item_id: String(itemId),
      inventory_number: fallbackToy.inventory_number || `PM-TOY-${itemId}`,
      timestamp: fallbackToy.created_at || new Date().toISOString(),
      from_location: 'Поступление в музейный фонд',
      to_location: fallbackToy.is_on_loan
        ? `ВЫВЕЗЕН: ${fallbackToy.loan_destination || 'Временная выставка'}`
        : `${fallbackToy.hall || fallbackToy.building || 'Главный павильон'} (${[fallbackToy.rack, fallbackToy.display_case, fallbackToy.shelf, fallbackToy.slot].filter(Boolean).join(', ') || 'витрина фонда'})`,
      reason: 'Первичное поступление и постановка на инвентарный учет',
      curator: 'Хранитель фонда',
      comment: 'Экспонат первично атрибутирован, зарегистрирован в реестре фонда и размещен на хранение'
    };
    list.push(initialEntry);
    localList.push(initialEntry);
    saveLocalMovements();
  }

  return list.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
}

// -------------------------------------------------------------
// ХРАНЕНИЕ ФОТОГРАФИЙ И МЕДИА В FIREBASE FIRESTORE (MEDIA FILES)
// -------------------------------------------------------------
// -------------------------------------------------------------
// ХРАНЕНИЕ ФОТОГРАФИЙ И МЕДИА В FIREBASE FIRESTORE (MEDIA FILES)
// -------------------------------------------------------------
export function normalizeMediaPath(p) {
  if (!p) return '';
  let str = String(p).trim().replace(/\\/g, '/');
  // Отсекаем query-параметры (?v=... или ?t=...)
  const qIdx = str.indexOf('?');
  if (qIdx !== -1) str = str.substring(0, qIdx);
  // Циклически снимаем все ведущие слэши и префиксы "photos/"
  while (str.startsWith('/') || str.startsWith('photos/')) {
    if (str.startsWith('/')) {
      str = str.replace(/^\/+/, '');
    } else if (str.startsWith('photos/')) {
      str = str.substring('photos/'.length);
    }
  }
  return str.trim();
}

function getDocIdForPath(relPath) {
  const norm = normalizeMediaPath(relPath);
  return Buffer.from(norm).toString('hex');
}

const MEDIA_MANIFEST_FILE = path.join(__dirname, '..', 'data', 'media_backup_manifest.json');

function readMediaManifest() {
  try {
    if (fs.existsSync(MEDIA_MANIFEST_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MEDIA_MANIFEST_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.backedUp && typeof parsed.backedUp === 'object') {
        return parsed.backedUp;
      }
    }
  } catch {}
  return {};
}

export function isMediaBackedUp(relPath) {
  const clean = normalizeMediaPath(relPath);
  if (!clean) return false;
  const manifest = readMediaManifest();
  return Boolean(manifest[clean]);
}

function markMediaBackedUp(paths) {
  try {
    const manifest = readMediaManifest();
    let changed = false;
    for (const p of paths) {
      const clean = normalizeMediaPath(p);
      if (clean && !manifest[clean]) {
        manifest[clean] = true;
        changed = true;
      }
    }
    if (changed) {
      fs.mkdirSync(path.dirname(MEDIA_MANIFEST_FILE), { recursive: true });
      fs.writeFileSync(MEDIA_MANIFEST_FILE, JSON.stringify({ backedUp: manifest, updated_at: new Date().toISOString() }, null, 2), 'utf-8');
    }
  } catch {}
}

export async function saveMediaFileToFirebase(relPath, localFilePathOrBuffer, meta = {}) {
  if (isFirestoreQuotaExceeded()) return null;
  const firestore = getDb();
  if (!firestore || !relPath) return null;

  try {
    const cleanRelPath = normalizeMediaPath(relPath);
    if (!cleanRelPath) return null;

    // Защита от избыточных повторных записей: если файл уже в облачном манифесте и нет принудительного флага
    if (!meta.force && isMediaBackedUp(cleanRelPath)) {
      return getDocIdForPath(cleanRelPath);
    }

    let inputBuffer;
    if (Buffer.isBuffer(localFilePathOrBuffer)) {
      inputBuffer = localFilePathOrBuffer;
    } else if (typeof localFilePathOrBuffer === 'string') {
      if (!fs.existsSync(localFilePathOrBuffer)) {
        console.warn('saveMediaFileToFirebase: local file does not exist:', localFilePathOrBuffer);
        return null;
      }
      inputBuffer = fs.readFileSync(localFilePathOrBuffer);
    } else {
      return null;
    }

    let optimizedBuffer = inputBuffer;
    let mimeType = meta.mime_type || 'image/jpeg';
    const ext = path.extname(cleanRelPath).toLowerCase();
    const isImage = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif'].includes(ext) || !ext;

    // Гарантированная ступенчатая оптимизация изображения для жесткого лимита Firestore в 1 МБ на документ
    // Базовый лимит буфера: 450 КБ (в Base64 это ~600 КБ, что строго безопасно укладывается в документ Firestore)
    if (isImage) {
      mimeType = 'image/jpeg';
      let sharpSource = inputBuffer;
      const isHeifInput = isHeifBuffer(inputBuffer) || ext === '.heic' || ext === '.heif';
      if (isHeifInput) {
        try {
          sharpSource = await decodeHeifIfNeeded(inputBuffer, { ext, quality: 0.88 });
          optimizedBuffer = sharpSource;
        } catch (heicErr) {
          console.warn('HEIC conversion warning in saveMediaFileToFirebase:', heicErr.message);
          sharpSource = null;
        }
      }
      if (sharpSource) {
        try {
          // Шаг 1: Агрессивное масштабирование до 960px с качеством 72
          optimizedBuffer = await sharp(sharpSource, { failOnError: false })
            .rotate() // Учет EXIF-ориентации со смартфонов
            .flatten({ background: '#ffffff' })
            .resize(960, 960, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 72, progressive: true })
            .toBuffer();

          // Шаг 2: Если буфер > 320 КБ (~425 КБ в base64), сжимаем до 800px с качеством 62
          if (optimizedBuffer.length > 320 * 1024) {
            optimizedBuffer = await sharp(sharpSource, { failOnError: false })
              .rotate()
              .flatten({ background: '#ffffff' })
              .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 62 })
              .toBuffer();
          }

          // Шаг 3: Если буфер всё ещё > 320 КБ, снижаем до 640px с качеством 50
          if (optimizedBuffer.length > 320 * 1024) {
            optimizedBuffer = await sharp(sharpSource, { failOnError: false })
              .rotate()
              .flatten({ background: '#ffffff' })
              .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 50 })
              .toBuffer();
          }

          // Шаг 4: Финальный защитный порог до 500px с качеством 40
          if (optimizedBuffer.length > 320 * 1024) {
            optimizedBuffer = await sharp(sharpSource, { failOnError: false })
              .rotate()
              .flatten({ background: '#ffffff' })
              .resize(500, 500, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 40 })
              .toBuffer();
          }

          // Абсолютный защитный барьер: если даже после сжатия размер > 400 КБ
          if (optimizedBuffer.length > 400 * 1024) {
            optimizedBuffer = await sharp(optimizedBuffer, { failOnError: false })
              .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 30 })
              .toBuffer();
          }
        } catch (sharpErr) {
          console.warn('Sharp optimization error, compressing fallback:', sharpErr.message);
          try {
            optimizedBuffer = await sharp(sharpSource, { failOnError: false })
              .resize(500, 500, { fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 35 })
              .toBuffer();
          } catch (e) {
            // Если Sharp не смог обработать, используем декодированный JPEG или оригинал
            optimizedBuffer = sharpSource;
          }
        }
      }
    }

    const base64Data = optimizedBuffer.toString('base64');
    const docId = getDocIdForPath(cleanRelPath);
    const docRef = doc(firestore, 'media_files', docId);

    const payload = sanitizeData({
      path: cleanRelPath,
      mime_type: mimeType,
      data: base64Data,
      size: optimizedBuffer.length,
      toy_id: meta.toy_id ? String(meta.toy_id) : null,
      category: meta.category || (cleanRelPath.includes('box') ? 'box' : 'toy'),
      file_hash: meta.file_hash || null,
      upload_timestamp: meta.upload_timestamp || new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    try {
      await setDoc(docRef, payload, { merge: true });
      markMediaBackedUp([cleanRelPath]);
      console.log(`[Firestore] Successfully saved media file "${cleanRelPath}" (${optimizedBuffer.length} bytes, docId: ${docId})`);
    } catch (fbWriteErr) {
      console.warn(`[Firestore] Could not save media file "${cleanRelPath}" to Firestore (size: ${optimizedBuffer.length} bytes):`, fbWriteErr.message);
      // Если документ превысил 1МБ или ошибка сети, сжимаем еще сильнее и пробуем один раз
      try {
        const miniBuf = await sharp(optimizedBuffer, { failOnError: false })
          .resize(360, 360, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 25 })
          .toBuffer();
        const miniPayload = {
          ...payload,
          data: miniBuf.toString('base64'),
          size: miniBuf.length
        };
        await setDoc(docRef, miniPayload, { merge: true });
        markMediaBackedUp([cleanRelPath]);
        console.log(`[Firestore] Saved compressed fallback media file "${cleanRelPath}" (${miniBuf.length} bytes)`);
      } catch (retryErr) {
        console.warn(`[Firestore] Fallback media write also failed for "${cleanRelPath}". File remains available locally on disk.`);
      }
    }

    // Обновляем миниатюру photo_thumb и главное фото image_path ТОЛЬКО если это главное фото (is_main: true) и не указан skipToyItemUpdate
    if (meta.toy_id && meta.category !== 'box' && meta.is_main === true && !meta.skipToyItemUpdate) {
      try {
        const thumbBuf = await sharp(optimizedBuffer, { failOnError: false })
          .resize(280, 280, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 65 })
          .toBuffer();
        const thumbBase64 = `data:image/jpeg;base64,${thumbBuf.toString('base64')}`;
        await saveToyItem(meta.toy_id, {
          photo_thumb: thumbBase64,
          image_path: cleanRelPath
        }, null, { skipSyncUpdate: true });
      } catch (thumbErr) {
        // Ошибка превью не критична
      }
    }

    return docId;
  } catch (err) {
    handlePossibleQuotaError(err, 'saveMediaFileToFirebase');
    console.error('Error saving media to Firestore:', relPath, err.message);
    // Возвращаем docId даже при ошибке облака, чтобы локальное добавление игрушки не прерывалось!
    return getDocIdForPath(cleanRelPath);
  }
}

export async function getMediaFileFromFirebase(relPath) {
  if (!relPath) return null;
  const cleanRelPath = normalizeMediaPath(relPath);
  if (!cleanRelPath) return null;

  if (isFirestoreQuotaExceeded()) return null;

  const cachedMissingAt = missingMediaCache.get(cleanRelPath);
  if (cachedMissingAt && (Date.now() - cachedMissingAt < MISSING_MEDIA_TTL_MS)) {
    return null;
  }

  const firestore = getDb();
  if (!firestore) return null;

  try {
    const docId = getDocIdForPath(cleanRelPath);
    const docSnap = await getDoc(doc(firestore, 'media_files', docId));
    if (docSnap.exists()) {
      markMediaBackedUp([cleanRelPath]);
      return docSnap.data();
    }

    // Проверяем docId от исходного пути (если отличается)
    const rawDocId = Buffer.from(String(relPath).trim()).toString('hex');
    if (rawDocId !== docId) {
      const rawSnap = await getDoc(doc(firestore, 'media_files', rawDocId));
      if (rawSnap.exists()) {
        markMediaBackedUp([cleanRelPath]);
        return rawSnap.data();
      }
    }

    // Файл не найден в Firestore: кэшируем отсутствие, чтобы не тратить квоту
    missingMediaCache.set(cleanRelPath, Date.now());
    return null;
  } catch (err) {
    const isQuota = handlePossibleQuotaError(err, 'getMediaFileFromFirebase');
    missingMediaCache.set(cleanRelPath, Date.now());
    if (!isQuota) {
      console.warn('Error reading media from Firestore:', relPath, err.message);
    }
    return null;
  }
}

export async function deleteMediaFileFromFirebase(relPath) {
  const firestore = getDb();
  if (!firestore || !relPath) return;
  const cleanRelPath = normalizeMediaPath(relPath);
  if (!cleanRelPath) return;

  try {
    const docId = getDocIdForPath(cleanRelPath);
    await deleteDoc(doc(firestore, 'media_files', docId));
    const q = query(collection(firestore, 'media_files'), where('path', '==', cleanRelPath));
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      await deleteDoc(d.ref);
    }
    console.log(`[Firestore] Deleted media file "${cleanRelPath}" from cloud.`);
  } catch (err) {
    console.warn('Error deleting media from Firestore:', relPath, err.message);
  }
}

/**
 * Безопасная синхронизация всех медиа-файлов из Firestore на локальный диск.
 * НИКОГДА не удаляет пользовательские файлы из облака!
 */
export async function syncAllMediaFromFirestore(photosDir, store = null) {
  if (isFirestoreQuotaExceeded()) return;
  const firestore = getDb();
  if (!firestore) return;

  // Если передан store, проверяем, отсутствуют ли какие-либо фото каталога на локальном диске.
  // Если все файлы уже есть локально — пропускаем дорогую выгрузку всей коллекции media_files.
  if (store && typeof store.getAll === 'function') {
    const missingPaths = [];
    for (const toy of store.getAll()) {
      const pathsToCheck = [
        toy.image_path,
        ...(Array.isArray(toy.photos) ? toy.photos : []),
        ...(Array.isArray(toy.box_photos) ? toy.box_photos : [])
      ];
      for (const p of pathsToCheck) {
        const clean = normalizeMediaPath(p);
        if (!clean) continue;
        const full = path.join(photosDir, clean);
        if (!fs.existsSync(full) && !missingPaths.includes(clean)) {
          missingPaths.push(clean);
        }
      }
    }

    if (missingPaths.length === 0) {
      return;
    }

    // Если отсутствует небольшое число файлов, восстанавливаем точечно без скачивания всей коллекции
    if (missingPaths.length <= 15) {
      let restored = 0;
      for (const clean of missingPaths) {
        if (isFirestoreQuotaExceeded()) break;
        const media = await getMediaFileFromFirebase(clean);
        if (media && media.data) {
          const fullPath = path.join(photosDir, clean);
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, Buffer.from(media.data, 'base64'));
          restored++;
        }
      }
      if (restored > 0) {
        console.log(`[Firestore] Restored ${restored} missing media files to local disk cache.`);
      }
      return;
    }
  }

  try {
    const snap = await getDocs(collection(firestore, 'media_files'));
    if (snap.empty) {
      return;
    }

    let restoredCount = 0;
    const confirmedPaths = [];
    for (const d of snap.docs) {
      const item = d.data();
      if (item && item.path && item.data) {
        const cleanPath = normalizeMediaPath(item.path);
        if (!cleanPath) continue;
        confirmedPaths.push(cleanPath);

        const fullPath = path.join(photosDir, cleanPath);
        if (!fs.existsSync(fullPath)) {
          const dir = path.dirname(fullPath);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(fullPath, Buffer.from(item.data, 'base64'));
          restoredCount++;
        }
      }
    }
    markMediaBackedUp(confirmedPaths);
    if (restoredCount > 0) {
      console.log(`[Firestore] Synced media from Firestore: restored ${restoredCount} active files to local disk cache.`);
    }
  } catch (err) {
    handlePossibleQuotaError(err, 'syncAllMediaFromFirestore');
    console.warn('Error syncing media from Firestore:', err.message);
  }
}
export async function backupLocalCatalogPhotosToFirestore(store, photosDir) {
  if (isFirestoreQuotaExceeded()) {
    return { saved: 0, failed: 0, quotaExceeded: true };
  }
  if (!getDb()) {
    console.warn('[Firestore] Photo backup skipped: Firestore is not connected.');
    return { saved: 0, failed: 0 };
  }

  const manifest = readMediaManifest();
  const catalogPhotos = new Map();

  for (const toy of store.getAll()) {
    const toyId = toy.id ?? toy.item_id;
    const mainPath = normalizeMediaPath(toy.image_path);

    if (mainPath) {
      catalogPhotos.set(mainPath, {
        toy_id: toyId,
        category: 'toy',
        is_main: true
      });
    }

    for (const photo of Array.isArray(toy.photos) ? toy.photos : []) {
      const photoPath = normalizeMediaPath(photo);
      if (photoPath && !catalogPhotos.has(photoPath)) {
        catalogPhotos.set(photoPath, {
          toy_id: toyId,
          category: 'toy',
          is_main: photoPath === mainPath
        });
      }
    }

    for (const photo of Array.isArray(toy.box_photos) ? toy.box_photos : []) {
      const photoPath = normalizeMediaPath(photo);
      if (photoPath) {
        catalogPhotos.set(photoPath, {
          toy_id: toyId,
          category: 'box',
          is_main: false
        });
      }
    }
  }

  let saved = 0;
  let failed = 0;

  for (const [relativePath, metadata] of catalogPhotos) {
    if (isFirestoreQuotaExceeded()) break;
    if (manifest[relativePath]) continue;

    const localPath = path.join(photosDir, relativePath);
    if (!fs.existsSync(localPath)) continue;

    const existing = await getMediaFileFromFirebase(relativePath);
    if (isFirestoreQuotaExceeded()) break;
    if (existing?.data) continue;

    try {
      const docId = await saveMediaFileToFirebase(
        relativePath,
        localPath,
        metadata
      );

      if (docId) saved++;
      else failed++;
      if (isFirestoreQuotaExceeded()) break;
    } catch (err) {
      failed++;
      if (handlePossibleQuotaError(err, 'backupLocalCatalogPhotosToFirestore')) break;
      console.warn(
        `[Firestore] Could not back up local photo "${relativePath}":`,
        err.message
      );
    }
  }

  if (saved || failed) {
    console.log(
      `[Firestore] Startup photo backup: ${saved} uploaded, ${failed} failed.`
    );
  }

  return { saved, failed };
}

export async function clearAllToysDataFromFirebase() {
  const firestore = getDb();
  if (!firestore) return { success: true, deletedCount: 0 };
  const collections = ['toy_items', 'toy_models', 'packagings', 'movement_history', 'media_files'];
  let deletedCount = 0;
  for (const collName of collections) {
    try {
      const snap = await getDocs(collection(firestore, collName));
      for (const d of snap.docs) {
        await deleteDoc(d.ref);
        deletedCount++;
      }
    } catch (e) {
      console.warn(`Error clearing collection ${collName}:`, e.message);
    }
  }
  await updateSyncState(firestore, 0);
  return { success: true, deletedCount };
}

let healthCache = null;
let lastHealthCheckTime = 0;
const HEALTH_CACHE_TTL_MS = 60 * 1000;

export async function checkFirebaseHealth(force = false) {
  const now = Date.now();
  if (!force && healthCache && (now - lastHealthCheckTime < HEALTH_CACHE_TTL_MS)) {
    return healthCache;
  }

  const firestore = getDb();
  if (!firestore) {
    healthCache = { ok: false, message: 'Конфигурация Firebase не найдена или не инициализирована' };
    lastHealthCheckTime = now;
    return healthCache;
  }

  const upgradeUrl = 'https://console.firebase.google.com/project/united-lock-0n2tx/firestore/databases/ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0/data?openUpgradeDialog=true';

  if (isFirestoreQuotaExceeded()) {
    healthCache = {
      ok: false,
      quotaExceeded: true,
      databaseId: 'ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0',
      projectId: 'united-lock-0n2tx',
      upgradeUrl,
      message: 'Превышен бесплатный суточный лимит чтений Firestore (Spark Plan, 50 000 операций). База работает автономно из локального хранилища. Квота сбросится автоматически в полночь по тихоокеанскому времени.'
    };
    lastHealthCheckTime = now;
    return healthCache;
  }

  try {
    // Делаем легкую проверку 1 документа вместо выгрузки всех коллекций
    const docSnap = await getDoc(doc(firestore, 'system_meta', 'sync_state'));
    const meta = docSnap.exists() ? docSnap.data() : null;
    healthCache = {
      ok: true,
      databaseId: 'ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0',
      itemsCount: meta?.items_count !== undefined ? meta.items_count : undefined,
      message: 'Firebase Firestore подключен и работает стабильно'
    };
    lastHealthCheckTime = now;
    return healthCache;
  } catch (err) {
    if (handlePossibleQuotaError(err, 'checkFirebaseHealth')) {
      healthCache = {
        ok: false,
        quotaExceeded: true,
        databaseId: 'ai-studio-popovtoymuseum-c6d4bec6-d963-43af-8302-414999d326c0',
        projectId: 'united-lock-0n2tx',
        upgradeUrl,
        message: 'Превышен бесплатный суточный лимит чтений Firestore (Spark Plan, 50 000 операций). База работает автономно из локального хранилища. Квота сбросится автоматически в полночь по тихоокеанскому времени.'
      };
      lastHealthCheckTime = now;
      return healthCache;
    }
    healthCache = {
      ok: false,
      error: err.message,
      message: 'Ошибка связи с Firebase Firestore: ' + err.message
    };
    lastHealthCheckTime = now;
    return healthCache;
  }
}

// -------------------------------------------------------------
// УПАКОВКА (PACKAGING)
// -------------------------------------------------------------
export async function getPackagingForItem(itemId) {
  const cacheKey = 'packaging:item:' + String(itemId);
  if (isFirestoreQuotaExceeded()) return firestoreReadCache.get(cacheKey)?.value ?? null;
  return cachedFirestoreRead(cacheKey, CATALOG_READ_CACHE_TTL_MS, async () => {
    const firestore = getDb();
    if (!firestore) return null;
    const q = query(collection(firestore, 'packagings'), where('item_id', '==', String(itemId)));
    const snap = await getDocs(q);
    return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
  }, firestoreReadCache.get(cacheKey)?.value ?? null);
}
export async function getAllPackagings() {
  if (isFirestoreQuotaExceeded()) return firestoreReadCache.get('packagings')?.value || [];
  return cachedFirestoreRead('packagings', CATALOG_READ_CACHE_TTL_MS, async () => {
    const firestore = getDb();
    if (!firestore) return firestoreReadCache.get('packagings')?.value || [];
    const snap = await getDocs(collection(firestore, 'packagings'));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }, firestoreReadCache.get('packagings')?.value || []);
}
export async function savePackagingForItem(itemId, invNumberOrData, optionalData) {
  if (isFirestoreQuotaExceeded()) return null;
  const firestore = getDb();
  if (!firestore) return;

  let invNumber = '';
  let data = {};
  if (typeof invNumberOrData === 'object' && invNumberOrData !== null) {
    data = invNumberOrData;
    invNumber = data.inventory_number || '';
  } else {
    invNumber = invNumberOrData || '';
    data = optionalData || {};
  }

  try {
    const existing = await getPackagingForItem(itemId);
    const docRef = existing ? doc(firestore, 'packagings', existing.id) : doc(collection(firestore, 'packagings'));
    
    // Поддержка трех состояний: true (Да), false (Нет), null (Не установлено)
    let hasBox = null;
    if (data.has_box === true || data.has_box === 'true' || data.has_box === 1) {
      hasBox = true;
    } else if (data.has_box === false || data.has_box === 'false' || data.has_box === 0) {
      hasBox = false;
    }

    const payload = {
      item_id: String(itemId),
      // Игрушка и её упаковка используют один регистрационный номер (п. 6 Задания 5)
      inventory_number: String(invNumber || '').trim(),
      has_box: hasBox,
      box_condition: data.box_condition || '',
      storage_room_id: data.storage_room_id || data.box_storage_room_id || '',
      storage_detail: data.storage_detail || data.box_storage_detail || '',
      notes: data.notes || data.box_notes || '',
      photos: Array.isArray(data.photos) ? data.photos : (Array.isArray(data.box_photos) ? data.box_photos : []),
      updated_at: new Date().toISOString()
    };
    await setDoc(docRef, payload, { merge: true });
    invalidateFirestoreReadCache('packagings', 'packaging:item:' + String(itemId));
    const syncRes = await updateSyncState(firestore);
    if (syncRes && !syncRes.success) {
      console.warn(`[Packaging] Packaging for item #${itemId} saved, but sync version update failed (${syncRes.error}). Flagged for retry.`);
    }
    return docRef.id;
  } catch (err) {
    console.warn('Error saving packaging:', err.message);
  }
}

// -------------------------------------------------------------
// ЗАКУПКИ / СПИСОК ЖЕЛАЕМЫХ ИГРУШЕК (WISH_LIST)
// -------------------------------------------------------------
const WISH_LIST_COLLECTION = 'wish_list';
const WISHLIST_FILE = path.join(__dirname, '..', 'data', 'wishlist.json');
const memoryWishlist = new Map();

function loadLocalWishlist() {
  try {
    if (fs.existsSync(WISHLIST_FILE)) {
      const raw = fs.readFileSync(WISHLIST_FILE, 'utf-8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        list.forEach(item => {
          if (item && item.id) memoryWishlist.set(item.id, item);
        });
      }
    }
  } catch (err) {
    console.warn('Error reading wishlist file:', err.message);
  }
}

function saveLocalWishlist() {
  try {
    fs.mkdirSync(path.dirname(WISHLIST_FILE), { recursive: true });
    fs.writeFileSync(WISHLIST_FILE, JSON.stringify(Array.from(memoryWishlist.values()), null, 2), 'utf-8');
  } catch (err) {
    console.warn('Error saving wishlist file:', err.message);
  }
}

// Первоначальная загрузка из локального файла
loadLocalWishlist();

const PRIORITY_WEIGHTS = {
  high: 1,
  medium: 2,
  low: 3
};

let cachedWishlistItems = null;
let lastWishlistFetchTime = 0;
const WISHLIST_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

export async function getWishlistItems(filterStatus = null, force = false) {
  const now = Date.now();
  let list = [];
  if (!force && cachedWishlistItems && (now - lastWishlistFetchTime < WISHLIST_CACHE_TTL_MS)) {
    list = cachedWishlistItems;
  } else {
    const firestore = getDb();
    if (firestore && !isFirestoreQuotaExceeded()) {
      try {
        const snap = await getDocs(collection(firestore, WISH_LIST_COLLECTION));
        snap.forEach(d => {
          const item = { id: d.id, ...d.data() };
          list.push(item);
          memoryWishlist.set(d.id, item);
        });
        if (list.length > 0) {
          saveLocalWishlist();
        }
      } catch (err) {
        handlePossibleQuotaError(err, 'getWishlistItems');
        console.warn('Error reading wish_list from Firestore, using cache:', err.message);
        list = Array.from(memoryWishlist.values());
      }
    } else {
      list = Array.from(memoryWishlist.values());
    }

    if (list.length === 0 && memoryWishlist.size > 0) {
      list = Array.from(memoryWishlist.values());
    }
    cachedWishlistItems = list;
    lastWishlistFetchTime = now;
  }

  if (filterStatus) {
    list = list.filter(item => String(item.status || '').toLowerCase() === String(filterStatus).toLowerCase());
  }

  // Сортировка: сначала по priority (high > medium > low), затем по created_at (новые первыми)
  list.sort((a, b) => {
    const pA = PRIORITY_WEIGHTS[a.priority] || 99;
    const pB = PRIORITY_WEIGHTS[b.priority] || 99;
    if (pA !== pB) return pA - pB;
    const tA = a.created_at ? new Date(a.created_at).getTime() : 0;
    const tB = b.created_at ? new Date(b.created_at).getTime() : 0;
    return tB - tA;
  });

  return list;
}

export async function getWishlistItemById(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return null;

  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      const docRef = doc(firestore, WISH_LIST_COLLECTION, itemId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const data = { id: snap.id, ...snap.data() };
        memoryWishlist.set(itemId, data);
        return data;
      }
    } catch (err) {
      handlePossibleQuotaError(err, 'getWishlistItemById');
      console.warn('Error reading wish_list item from Firestore:', err.message);
    }
  }
  return memoryWishlist.get(itemId) || null;
}

export async function createWishlistItem(data = {}) {
  const firestore = getDb();
  const now = new Date().toISOString();
  const id = data.id || ('wish_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));

  const docData = sanitizeData({
    id,
    title: String(data.title || '').trim(),
    photo_path: data.photo_path ? String(data.photo_path).trim() : '',
    brand: data.brand ? String(data.brand).trim() : '',
    series: data.series ? String(data.series).trim() : '',
    price: data.price !== undefined && data.price !== null && data.price !== '' ? Number(data.price) || String(data.price).trim() : null,
    currency: String(data.currency || 'USD').trim().toUpperCase(),
    seller_url: data.seller_url ? String(data.seller_url).trim() : '',
    priority: String(data.priority || 'medium').trim().toLowerCase(),
    status: String(data.status || 'searching').trim().toLowerCase(),
    note: data.note ? String(data.note).trim() : '',
    created_at: data.created_at || now,
    updated_at: now
  });

  memoryWishlist.set(id, docData);
  saveLocalWishlist();
  cachedWishlistItems = null;

  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      const docRef = doc(firestore, WISH_LIST_COLLECTION, id);
      await setDoc(docRef, docData);
    } catch (err) {
      handlePossibleQuotaError(err, 'createWishlistItem');
      console.warn('Error writing wish_list item to Firestore:', err.message);
    }
  }

  return docData;
}

export async function updateWishlistItem(id, data = {}) {
  const itemId = String(id || '').trim();
  if (!itemId) throw new Error('Идентификатор записи не указан');

  const existing = await getWishlistItemById(itemId) || {};
  const now = new Date().toISOString();

  const updated = sanitizeData({
    ...existing,
    id: itemId,
    title: data.title !== undefined ? String(data.title).trim() : existing.title,
    photo_path: data.photo_path !== undefined ? String(data.photo_path).trim() : existing.photo_path,
    brand: data.brand !== undefined ? String(data.brand).trim() : existing.brand,
    series: data.series !== undefined ? String(data.series).trim() : existing.series,
    price: data.price !== undefined ? (data.price !== '' && data.price !== null ? (Number(data.price) || String(data.price).trim()) : null) : existing.price,
    currency: data.currency !== undefined ? String(data.currency).trim().toUpperCase() : existing.currency,
    seller_url: data.seller_url !== undefined ? String(data.seller_url).trim() : existing.seller_url,
    priority: data.priority !== undefined ? String(data.priority).trim().toLowerCase() : existing.priority,
    status: data.status !== undefined ? String(data.status).trim().toLowerCase() : existing.status,
    note: data.note !== undefined ? String(data.note).trim() : existing.note,
    created_at: existing.created_at || now,
    updated_at: now
  });

  memoryWishlist.set(itemId, updated);
  saveLocalWishlist();
  cachedWishlistItems = null;

  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      const docRef = doc(firestore, WISH_LIST_COLLECTION, itemId);
      await setDoc(docRef, updated, { merge: true });
    } catch (err) {
      handlePossibleQuotaError(err, 'updateWishlistItem');
      console.warn('Error updating wish_list item in Firestore:', err.message);
    }
  }

  return updated;
}

export async function deleteWishlistItem(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return false;

  memoryWishlist.delete(itemId);
  saveLocalWishlist();
  cachedWishlistItems = null;

  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      const docRef = doc(firestore, WISH_LIST_COLLECTION, itemId);
      await deleteDoc(docRef);
      return true;
    } catch (err) {
      handlePossibleQuotaError(err, 'deleteWishlistItem');
      console.warn('Error deleting wish_list item from Firestore:', err.message);
      return false;
    }
  }
  return true;
}

// -------------------------------------------------------------
// ВЫСТАВКИ (блок на главной, управляется в режиме хранителя)
// -------------------------------------------------------------
const EXHIBITIONS_COLLECTION = 'exhibitions';
// Локальная копия записывается сразу; ожидание облака ограничено, чтобы сохранение не «зависало» при плохой связи
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
}
const EXHIBITIONS_FILE = path.join(__dirname, '..', 'data', 'exhibitions.json');
const memoryExhibitions = new Map();

function loadLocalExhibitions() {
  try {
    if (fs.existsSync(EXHIBITIONS_FILE)) {
      const list = JSON.parse(fs.readFileSync(EXHIBITIONS_FILE, 'utf-8'));
      if (Array.isArray(list)) list.forEach(i => { if (i && i.id) memoryExhibitions.set(i.id, i); });
    }
  } catch (err) {
    console.warn('Error reading exhibitions file:', err.message);
  }
}

function saveLocalExhibitions() {
  try {
    fs.mkdirSync(path.dirname(EXHIBITIONS_FILE), { recursive: true });
    fs.writeFileSync(EXHIBITIONS_FILE, JSON.stringify(Array.from(memoryExhibitions.values()), null, 2), 'utf-8');
  } catch (err) {
    console.warn('Error saving exhibitions file:', err.message);
  }
}

loadLocalExhibitions();

let cachedExhibitions = null;
let lastExhibitionsFetch = 0;
const EXHIBITIONS_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getExhibitions(force = false) {
  const now = Date.now();
  let list;
  if (!force && cachedExhibitions && now - lastExhibitionsFetch < EXHIBITIONS_CACHE_TTL_MS) {
    list = cachedExhibitions;
  } else {
    list = [];
    const firestore = getDb();
    if (firestore && !isFirestoreQuotaExceeded()) {
      try {
        const snap = await getDocs(collection(firestore, EXHIBITIONS_COLLECTION));
        snap.forEach(d => {
          const item = { id: d.id, ...d.data() };
          list.push(item);
          memoryExhibitions.set(d.id, item);
        });
        if (list.length > 0) saveLocalExhibitions();
      } catch (err) {
        handlePossibleQuotaError(err, 'getExhibitions');
        console.warn('Error reading exhibitions from Firestore, using cache:', err.message);
        list = Array.from(memoryExhibitions.values());
      }
    } else {
      list = Array.from(memoryExhibitions.values());
    }
    if (list.length === 0 && memoryExhibitions.size > 0) list = Array.from(memoryExhibitions.values());
    cachedExhibitions = list;
    lastExhibitionsFetch = now;
  }
  // Новые события сверху
  return [...list].sort((a, b) => String(b.date_start || '').localeCompare(String(a.date_start || '')));
}

export async function getExhibitionById(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return null;
  return memoryExhibitions.get(itemId) || (await getExhibitions()).find(i => i.id === itemId) || null;
}

// id не указан — создаём, указан — обновляем (поля, которых нет в data, сохраняются)
export async function saveExhibition(id, data = {}) {
  const now = new Date().toISOString();
  const itemId = id || ('expo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
  const existing = id ? (await getExhibitionById(id)) || {} : {};
  const docData = sanitizeData({
    ...existing,
    ...data,
    id: itemId,
    created_at: existing.created_at || now,
    updated_at: now
  });

  memoryExhibitions.set(itemId, docData);
  saveLocalExhibitions();
  cachedExhibitions = null;

  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      await withTimeout(setDoc(doc(firestore, EXHIBITIONS_COLLECTION, itemId), docData), 8000);
    } catch (err) {
      handlePossibleQuotaError(err, 'saveExhibition');
      console.warn('Error writing exhibition to Firestore:', err.message);
    }
  }
  return docData;
}

export async function deleteExhibition(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return false;
  memoryExhibitions.delete(itemId);
  saveLocalExhibitions();
  cachedExhibitions = null;

  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      await withTimeout(deleteDoc(doc(firestore, EXHIBITIONS_COLLECTION, itemId)), 8000);
    } catch (err) {
      handlePossibleQuotaError(err, 'deleteExhibition');
      console.warn('Error deleting exhibition from Firestore:', err.message);
      return false;
    }
  }
  return true;
}

// -------------------------------------------------------------
// НОВЫЕ ПОСТУПЛЕНИЯ (блок на главной, управляется в режиме хранителя)
// -------------------------------------------------------------
const ARRIVALS_COLLECTION = 'arrivals';
const ARRIVALS_FILE = path.join(__dirname, '..', 'data', 'arrivals.json');
const memoryArrivals = new Map();
try {
  if (fs.existsSync(ARRIVALS_FILE)) {
    const list = JSON.parse(fs.readFileSync(ARRIVALS_FILE, 'utf-8'));
    if (Array.isArray(list)) list.forEach(i => { if (i && i.id) memoryArrivals.set(i.id, i); });
  }
} catch (err) {
  console.warn('Error reading arrivals file:', err.message);
}
function saveLocalArrivals() {
  try {
    fs.mkdirSync(path.dirname(ARRIVALS_FILE), { recursive: true });
    fs.writeFileSync(ARRIVALS_FILE, JSON.stringify(Array.from(memoryArrivals.values()), null, 2), 'utf-8');
  } catch (err) {
    console.warn('Error saving arrivals file:', err.message);
  }
}

let cachedArrivals = null;
let lastArrivalsFetch = 0;

export async function getArrivals(force = false) {
  const now = Date.now();
  let list;
  if (!force && cachedArrivals && now - lastArrivalsFetch < 5 * 60 * 1000) {
    list = cachedArrivals;
  } else {
    list = [];
    const firestore = getDb();
    if (firestore && !isFirestoreQuotaExceeded()) {
      try {
        const snap = await getDocs(collection(firestore, ARRIVALS_COLLECTION));
        snap.forEach(d => {
          const item = { id: d.id, ...d.data() };
          list.push(item);
          memoryArrivals.set(d.id, item);
        });
        if (list.length > 0) saveLocalArrivals();
      } catch (err) {
        handlePossibleQuotaError(err, 'getArrivals');
        console.warn('Error reading arrivals from Firestore, using cache:', err.message);
        list = Array.from(memoryArrivals.values());
      }
    } else {
      list = Array.from(memoryArrivals.values());
    }
    if (list.length === 0 && memoryArrivals.size > 0) list = Array.from(memoryArrivals.values());
    cachedArrivals = list;
    lastArrivalsFetch = now;
  }
  // Новые сверху
  return [...list].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

export async function getArrivalById(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return null;
  return memoryArrivals.get(itemId) || (await getArrivals()).find(i => i.id === itemId) || null;
}

export async function saveArrival(id, data = {}) {
  const now = new Date().toISOString();
  const itemId = id || ('arr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
  const existing = id ? (await getArrivalById(id)) || {} : {};
  const docData = sanitizeData({ ...existing, ...data, id: itemId, created_at: existing.created_at || now, updated_at: now });
  memoryArrivals.set(itemId, docData);
  saveLocalArrivals();
  cachedArrivals = null;
  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      await withTimeout(setDoc(doc(firestore, ARRIVALS_COLLECTION, itemId), docData), 8000);
    } catch (err) {
      handlePossibleQuotaError(err, 'saveArrival');
      console.warn('Error writing arrival to Firestore:', err.message);
    }
  }
  return docData;
}

export async function deleteArrival(id) {
  const itemId = String(id || '').trim();
  if (!itemId) return false;
  memoryArrivals.delete(itemId);
  saveLocalArrivals();
  cachedArrivals = null;
  const firestore = getDb();
  if (firestore && !isFirestoreQuotaExceeded()) {
    try {
      await withTimeout(deleteDoc(doc(firestore, ARRIVALS_COLLECTION, itemId)), 8000);
    } catch (err) {
      handlePossibleQuotaError(err, 'deleteArrival');
      console.warn('Error deleting arrival from Firestore:', err.message);
      return false;
    }
  }
  return true;
}
