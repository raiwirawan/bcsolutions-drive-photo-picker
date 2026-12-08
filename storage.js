// Automatically load .env file if available (Node 20+) so users don't need --env-file flag
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {}
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ==========================================
// 1. ENVIRONMENT & DIRECTORY CONFIGURATION
// ==========================================
export const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.NOW_REGION);
export const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'pilih-foto-data') : path.join(__dirname, 'data');
export const CACHE_DIR = IS_VERCEL ? path.join('/tmp', 'pilih-foto-cache') : path.join(__dirname, 'data', 'thumb-cache');

export const GALLERIES_FILE = path.join(DATA_DIR, 'galleries.json');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const FILES_CACHE_FILE = path.join(DATA_DIR, 'files_cache.json');

const DEFAULT_EDITOR_KEY = (process.env.EDITOR_KEY || 'admin').trim();
const DEFAULT_WA = (process.env.EDITOR_WA || '').trim();

// In-Memory State for sub-millisecond reads (< 1 ms)
const memoryState = {
  galleries: null,
  settings: null,
  filesCache: null,
  isInitialized: false,
  isCloudSynced: false,
  lastCloudSyncAt: 0
};

let initPromise = null;
const CLOUD_SYNC_TTL_MS = 2500;

// Micro-batching debounce timers for cloud uploads (used on non-serverless)
const cloudDebounceTimers = new Map();
const DEBOUNCE_DELAY_MS = 2000;

// Cached OAuth2 Access Token for Firebase & Google Cloud
let cachedOAuth = {
  token: null,
  expiresAt: 0
};

// ==========================================
// 2. HELPER FUNCTIONS
// ==========================================
// Normalizer to handle Firebase RTDB converting arrays to numeric keyed objects (e.g. {"0": {...}})
export function normalizeArray(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') return Object.values(data);
  return [];
}

// ==========================================
// 3. CREDENTIAL PARSER (MULTI-BACKEND FAIL-SAFE)
// ==========================================
export function getFirebaseConfig() {
  try {
    let rtdbUrl = (process.env.FIREBASE_DATABASE_URL || '').trim();
    if (rtdbUrl) {
      rtdbUrl = rtdbUrl.replace(/\/+$/, '');
    }

    const databaseSecret = (process.env.FIREBASE_DATABASE_SECRET || '').trim();

    let rawBucket = (process.env.FIREBASE_STORAGE_BUCKET || process.env.GCS_BUCKET || '').trim();
    if (rawBucket.startsWith('gs://')) {
      rawBucket = rawBucket.slice(5);
    }
    rawBucket = rawBucket.replace(/\/+$/, '');

    let clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
    let privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').trim();
    let projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
    let apiKey = (process.env.FIREBASE_API_KEY || '').trim();

    // Check if full service account JSON was provided
    const serviceAccountJson = (process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim();
    if (serviceAccountJson) {
      try {
        const parsed = JSON.parse(serviceAccountJson);
        if (parsed.client_email) clientEmail = parsed.client_email;
        if (parsed.private_key) privateKey = parsed.private_key;
        if (parsed.project_id) projectId = parsed.project_id;
        if (!rawBucket && parsed.project_id) {
          rawBucket = `${parsed.project_id}.firebasestorage.app`;
        }
      } catch (jsonErr) {
        console.warn('[Storage] Warning: Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY JSON:', jsonErr.message);
      }
    }

    if (privateKey) {
      // Clean up surrounding quotes from Vercel environment dashboard
      privateKey = privateKey.trim().replace(/^["']|["']$/g, '').trim();
      privateKey = privateKey.replace(/\\n/g, '\n');
    }

    if (!rawBucket && projectId) {
      rawBucket = `${projectId}.firebasestorage.app`;
    }

    const hasServiceAccount = Boolean(clientEmail && privateKey);
    const hasApiKey = Boolean(apiKey);
    const hasSecret = Boolean(databaseSecret);

    const isRtdb = Boolean(rtdbUrl);
    const isStorage = Boolean(rawBucket && (hasServiceAccount || hasApiKey));

    return {
      rtdbUrl,
      databaseSecret,
      bucket: rawBucket,
      clientEmail,
      privateKey,
      projectId,
      apiKey,
      hasServiceAccount,
      hasApiKey,
      hasSecret,
      isRtdb,
      isStorage
    };
  } catch (err) {
    console.warn('[Storage] Exception in getFirebaseConfig:', err.message);
    return null;
  }
}

export function isRtdbReady() {
  const cfg = getFirebaseConfig();
  return Boolean(cfg && cfg.isRtdb);
}

export function isFirebaseStorageReady() {
  const cfg = getFirebaseConfig();
  return Boolean(cfg && cfg.isStorage);
}

export function isFirebaseReady() {
  const cfg = getFirebaseConfig();
  return Boolean(cfg && (cfg.isRtdb || cfg.isStorage));
}

// ==========================================
// 4. ZERO-DEPENDENCY GOOGLE OAUTH2 TOKEN
// ==========================================
async function getGoogleAccessToken(cfg) {
  if (!cfg || !cfg.hasServiceAccount) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedOAuth.token && cachedOAuth.expiresAt > now + 60) {
    return cachedOAuth.token;
  }

  try {
    const header = { alg: 'RS256', typ: 'JWT' };
    const claimSet = {
      iss: cfg.clientEmail,
      scope: 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/devstorage.read_write',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    };

    const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
    const encodedClaimSet = Buffer.from(JSON.stringify(claimSet)).toString('base64url');
    const signatureInput = `${encodedHeader}.${encodedClaimSet}`;

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signatureInput);
    const signature = signer.sign(cfg.privateKey, 'base64url');
    const jwt = `${signatureInput}.${signature}`;

    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt
      }),
      signal: AbortSignal.timeout(5000)
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.warn(`[Storage] OAuth2 token request failed (HTTP ${resp.status}): ${errText}`);
      return null;
    }

    const data = await resp.json();
    if (data.access_token) {
      cachedOAuth = {
        token: data.access_token,
        expiresAt: now + (data.expires_in || 3600)
      };
      return data.access_token;
    }
    return null;
  } catch (err) {
    console.warn('[Storage] Failed to generate Google OAuth2 token:', err.message);
    return null;
  }
}

// ==========================================
// 5. FIREBASE REALTIME DATABASE REST CLIENT
// ==========================================
async function rtdbRequest(rtdbPath, method = 'GET', data = undefined, timeoutMs = 6000) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isRtdb) return { ok: false, data: null };

  const token = cfg.hasServiceAccount ? await getGoogleAccessToken(cfg) : null;
  const authQuery = (!token && cfg.hasSecret) ? `?auth=${encodeURIComponent(cfg.databaseSecret)}` : '';
  const headers = {
    ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { 'Authorization': `Bearer ${token}` } : {})
  };

  const cleanPath = String(rtdbPath || '').replace(/^\/+|\/+$/g, '');
  const encodedSegments = cleanPath.split('/').map(s => encodeURIComponent(s)).join('/');
  const url = `${cfg.rtdbUrl}/${encodedSegments}.json${authQuery}`;

  const resp = await fetch(url, {
    method,
    headers,
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    console.warn(`[Storage] RTDB ${method} /${cleanPath}.json returned HTTP ${resp.status}: ${errText}`);
    return { ok: false, status: resp.status, data: null };
  }

  if (method === 'GET') {
    const parsed = await resp.json().catch(() => null);
    return { ok: true, status: resp.status, data: parsed };
  }
  return { ok: true, status: resp.status, data: null };
}

async function fetchFromRtdb(key) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isRtdb) return null;

  try {
    const rootRes = await rtdbRequest(key, 'GET', undefined, 5000);
    if (rootRes.ok && rootRes.data !== null) return rootRes.data;

    // Fallback check for legacy nested /data/<key>.json
    const nestedRes = await rtdbRequest(`data/${key}`, 'GET', undefined, 5000);
    if (nestedRes.ok && nestedRes.data !== null) return nestedRes.data;

    return null;
  } catch (err) {
    console.warn(`[Storage] RTDB fetch for ${key} failed:`, err.message);
    return null;
  }
}

async function saveToRtdb(key, data) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isRtdb) return false;

  try {
    const res = await rtdbRequest(key, 'PUT', data, 6000);
    return res.ok;
  } catch (err) {
    console.warn(`[Storage] RTDB save for ${key} failed:`, err.message);
    return false;
  }
}

async function deleteFromRtdb(key) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isRtdb) return false;

  try {
    const res = await rtdbRequest(key, 'DELETE', undefined, 6000);
    return res.ok;
  } catch (err) {
    console.warn(`[Storage] RTDB delete for ${key} failed:`, err.message);
    return false;
  }
}

// ==========================================
// 6. CLOUD STORAGE REST CLIENT (FAIL-SAFE)
// ==========================================
async function downloadFromGcs(remotePath) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isStorage) return null;

  try {
    let url = '';
    const headers = {};

    if (cfg.hasServiceAccount) {
      const token = await getGoogleAccessToken(cfg);
      if (!token) return null;
      url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(remotePath)}?alt=media`;
      headers['Authorization'] = `Bearer ${token}`;
    } else if (cfg.hasApiKey) {
      url = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(cfg.bucket)}/o/${encodeURIComponent(remotePath)}?alt=media&key=${encodeURIComponent(cfg.apiKey)}`;
    } else {
      return null;
    }

    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(6000) });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      console.warn(`[Storage] GCS download for ${remotePath} returned HTTP ${resp.status}`);
      return null;
    }

    return await resp.text();
  } catch (err) {
    console.warn(`[Storage] GCS download for ${remotePath} failed:`, err.message);
    return null;
  }
}

async function uploadToGcs(remotePath, contentString) {
  const cfg = getFirebaseConfig();
  if (!cfg || !cfg.isStorage) return false;

  try {
    let url = '';
    const headers = { 'Content-Type': 'application/json' };

    if (cfg.hasServiceAccount) {
      const token = await getGoogleAccessToken(cfg);
      if (!token) return false;
      url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(cfg.bucket)}/o?uploadType=media&name=${encodeURIComponent(remotePath)}`;
      headers['Authorization'] = `Bearer ${token}`;
    } else if (cfg.hasApiKey) {
      url = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(cfg.bucket)}/o?name=${encodeURIComponent(remotePath)}&key=${encodeURIComponent(cfg.apiKey)}`;
    } else {
      return false;
    }

    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: contentString,
      signal: AbortSignal.timeout(8000)
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.warn(`[Storage] GCS upload for ${remotePath} returned HTTP ${resp.status}: ${errText}`);
      return false;
    }

    return true;
  } catch (err) {
    console.warn(`[Storage] GCS upload for ${remotePath} failed:`, err.message);
    return false;
  }
}

// ==========================================
// 7. MICRO-BATCHING DEBOUNCED SYNC QUEUE
// ==========================================
function queueCloudSync(filename, data) {
  if (!isFirebaseReady()) return;

  const timerKey = filename;
  if (cloudDebounceTimers.has(timerKey)) {
    clearTimeout(cloudDebounceTimers.get(timerKey));
  }

  const timer = setTimeout(async () => {
    cloudDebounceTimers.delete(timerKey);
    try {
      const key = filename.replace(/\.json$/, '');
      if (isRtdbReady()) {
        await saveToRtdb(key, data);
      } else if (isFirebaseStorageReady()) {
        const jsonStr = JSON.stringify(data, null, 2);
        const remotePath = `data/${filename}`;
        await uploadToGcs(remotePath, jsonStr);
      }
    } catch (e) {
      console.warn(`[Storage] Debounced upload for ${filename} caught exception:`, e.message);
    }
  }, DEBOUNCE_DELAY_MS);

  cloudDebounceTimers.set(timerKey, timer);
}

// ==========================================
// 8. LOCAL STORAGE & SEEDING HELPERS
// ==========================================
function readJsonFile(filePath, defaultValue) {
  try {
    if (!fs.existsSync(filePath)) return defaultValue;
    const content = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(content);
  } catch (err) {
    console.error(`[Storage] Error reading ${filePath}:`, err.message);
    return defaultValue;
  }
}

function writeJsonFile(filePath, data) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error(`[Storage] Error writing ${filePath}:`, err.message);
    return false;
  }
}

function seedFileIfMissing(targetPath, fallbackData) {
  if (fs.existsSync(targetPath)) return;
  const fileName = path.basename(targetPath);
  const seedCandidates = [
    path.join(process.cwd(), 'data', fileName),
    path.join(__dirname, 'data', fileName),
    path.join(__dirname, '..', 'data', fileName)
  ];
  const seedPath = seedCandidates.find(p => fs.existsSync(p));
  if (seedPath) {
    try {
      const dir = path.dirname(targetPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(seedPath, targetPath);
      return;
    } catch {}
  }
  writeJsonFile(targetPath, fallbackData);
}

// ==========================================
// 9. INITIALIZATION & COLD-START SYNC
// ==========================================
export function initStorage() {
  if (memoryState.isInitialized) return;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }

  // 1. Seed local files if not present
  seedFileIfMissing(GALLERIES_FILE, []);
  seedFileIfMissing(SETTINGS_FILE, {
    editor_key: DEFAULT_EDITOR_KEY,
    whatsapp: DEFAULT_WA,
    include_octet_stream: false
  });
  seedFileIfMissing(FILES_CACHE_FILE, {});

  // 2. Load into In-Memory State for instant sub-millisecond access
  memoryState.galleries = normalizeArray(readJsonFile(GALLERIES_FILE, []));
  memoryState.settings = readJsonFile(SETTINGS_FILE, {
    editor_key: DEFAULT_EDITOR_KEY,
    whatsapp: DEFAULT_WA,
    include_octet_stream: false
  });
  memoryState.filesCache = readJsonFile(FILES_CACHE_FILE, {});
  memoryState.isInitialized = true;

  // 3. Status Reporting & Cold Start
  if (isRtdbReady()) {
    const cfg = getFirebaseConfig();
    const authType = cfg.hasServiceAccount ? 'Service Account (Private Key)' : (cfg.hasSecret ? 'Database Secret' : 'Public/Test Mode');
    console.log(`[Storage] Firebase Realtime Database is READY (Auth: ${authType}, URL: ${cfg.rtdbUrl})`);
    if (!IS_VERCEL) {
      syncFromCloud().catch(err => {
        console.warn('[Storage] Background RTDB cold-start sync warning:', err.message);
      });
    }
  } else if (isFirebaseStorageReady()) {
    const cfg = getFirebaseConfig();
    console.log(`[Storage] Firebase Cloud Storage is READY (Bucket: ${cfg.bucket})`);
    if (!IS_VERCEL) {
      syncFromCloud().catch(err => {
        console.warn('[Storage] Background GCS cold-start sync warning:', err.message);
      });
    }
  } else {
    console.log(`[Storage] Cloud database not configured. Running in Local Storage (${IS_VERCEL ? '/tmp' : './data'}) Fallback mode.`);
  }
}

// Ensures storage is initialized and synced from cloud before serving requests (critical for Vercel cold starts & multi-instance consistency)
export async function ensureStorageReady(forceFresh = false) {
  const isStale = IS_VERCEL && isFirebaseReady() && (Date.now() - memoryState.lastCloudSyncAt > CLOUD_SYNC_TTL_MS);
  if (memoryState.isCloudSynced && !forceFresh && !isStale) return true;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    initStorage();
    if (isFirebaseReady()) {
      try {
        const ok = await syncFromCloud();
        if (ok) {
          memoryState.isCloudSynced = true;
          memoryState.lastCloudSyncAt = Date.now();
        }
      } catch (err) {
        console.warn('[Storage] ensureStorageReady sync error:', err.message);
      }
    } else {
      memoryState.isCloudSynced = true;
    }
    return true;
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

function galleriesListToMap(list) {
  const map = {};
  for (const g of normalizeArray(list)) {
    if (g && g.id !== undefined && g.id !== null) {
      map[`g_${g.id}`] = g;
    }
  }
  return map;
}

// Asynchronously sync from cloud backend
export async function syncFromCloud() {
  if (!isFirebaseReady()) return false;

  try {
    // --------------------------------------------------
    // Priority 1: Firebase Realtime Database (RTDB)
    // --------------------------------------------------
    if (isRtdbReady()) {
      // 1. Galleries Sync (prefer granular galleries_by_id, fallback to legacy galleries array)
      const rtdbMap = await fetchFromRtdb('galleries_by_id');
      if (rtdbMap !== null && typeof rtdbMap === 'object') {
        const parsed = normalizeArray(rtdbMap).filter(g => g && typeof g === 'object' && g.token);
        memoryState.galleries = parsed;
        writeJsonFile(GALLERIES_FILE, parsed);
      } else {
        const rtdbGalleries = await fetchFromRtdb('galleries');
        if (rtdbGalleries !== null) {
          const parsed = normalizeArray(rtdbGalleries).filter(g => g && typeof g === 'object' && g.token);
          memoryState.galleries = parsed;
          writeJsonFile(GALLERIES_FILE, parsed);
          if (parsed.length > 0) {
            await saveToRtdb('galleries_by_id', galleriesListToMap(parsed));
          }
          console.log(`[Storage] Migrated ${parsed.length} galleries from legacy RTDB path`);
        } else if (memoryState.galleries && memoryState.galleries.length > 0) {
          const map = galleriesListToMap(memoryState.galleries);
          if (IS_VERCEL) {
            await saveToRtdb('galleries_by_id', map);
          } else {
            queueCloudSync('galleries_by_id.json', map);
          }
        }
      }

      // 2. Settings Sync
      const rtdbSettings = await fetchFromRtdb('settings');
      if (rtdbSettings !== null && typeof rtdbSettings === 'object') {
        memoryState.settings = { ...(memoryState.settings || {}), ...rtdbSettings };
        writeJsonFile(SETTINGS_FILE, memoryState.settings);
      } else if (memoryState.settings) {
        if (IS_VERCEL) {
          await saveToRtdb('settings', memoryState.settings);
        } else {
          queueCloudSync('settings.json', memoryState.settings);
        }
      }

      // 3. Files Cache Sync (only on initial boot or empty cache to keep warm calls fast)
      if (!memoryState.isCloudSynced || !memoryState.filesCache || Object.keys(memoryState.filesCache).length === 0) {
        const rtdbCache = await fetchFromRtdb('files_cache');
        if (rtdbCache !== null && typeof rtdbCache === 'object') {
          memoryState.filesCache = { ...(memoryState.filesCache || {}), ...rtdbCache };
          writeJsonFile(FILES_CACHE_FILE, memoryState.filesCache);
        }
      }

      return true;
    }

    // --------------------------------------------------
    // Priority 2: Firebase Cloud Storage (GCS)
    // --------------------------------------------------
    if (isFirebaseStorageReady()) {
      // 1. Galleries Sync
      const cloudGalleriesText = await downloadFromGcs('data/galleries.json');
      if (cloudGalleriesText) {
        try {
          const parsed = JSON.parse(cloudGalleriesText);
          if (Array.isArray(parsed)) {
            memoryState.galleries = normalizeArray(parsed);
            writeJsonFile(GALLERIES_FILE, memoryState.galleries);
            console.log(`[Storage] Successfully synced ${memoryState.galleries.length} galleries from Firebase Cloud Storage`);
          }
        } catch (e) {
          console.warn('[Storage] Failed to parse cloud galleries JSON:', e.message);
        }
      } else {
        if (memoryState.galleries && memoryState.galleries.length > 0) {
          if (IS_VERCEL) {
            await uploadToGcs('data/galleries.json', JSON.stringify(memoryState.galleries, null, 2));
          } else {
            queueCloudSync('galleries.json', memoryState.galleries);
          }
        }
      }

      // 2. Settings Sync
      const cloudSettingsText = await downloadFromGcs('data/settings.json');
      if (cloudSettingsText) {
        try {
          const parsed = JSON.parse(cloudSettingsText);
          if (parsed && typeof parsed === 'object') {
            memoryState.settings = parsed;
            writeJsonFile(SETTINGS_FILE, parsed);
          }
        } catch (e) {
          console.warn('[Storage] Failed to parse cloud settings JSON:', e.message);
        }
      } else {
        if (memoryState.settings) {
          if (IS_VERCEL) {
            await uploadToGcs('data/settings.json', JSON.stringify(memoryState.settings, null, 2));
          } else {
            queueCloudSync('settings.json', memoryState.settings);
          }
        }
      }

      // 3. Files Cache Sync
      const cloudCacheText = await downloadFromGcs('data/files_cache.json');
      if (cloudCacheText) {
        try {
          const parsed = JSON.parse(cloudCacheText);
          if (parsed && typeof parsed === 'object') {
            memoryState.filesCache = parsed;
            writeJsonFile(FILES_CACHE_FILE, parsed);
          }
        } catch (e) {}
      }

      return true;
    }

    return false;
  } catch (err) {
    console.warn('[Storage] syncFromCloud error:', err.message);
    return false;
  }
}

// ==========================================
// 10. PUBLIC STORAGE METHODS (IN-MEMORY + CLOUD)
// ==========================================
export function getGalleries() {
  if (!memoryState.isInitialized) initStorage();
  return memoryState.galleries || [];
}

export async function saveSingleGallery(gallery) {
  if (!memoryState.isInitialized) initStorage();
  if (!gallery) return false;
  const list = [...(memoryState.galleries || [])];
  const idx = list.findIndex(x => String(x.id) === String(gallery.id));
  if (idx !== -1) list[idx] = gallery;
  else list.push(gallery);
  memoryState.galleries = list;
  writeJsonFile(GALLERIES_FILE, list);

  if (isRtdbReady()) {
    await saveToRtdb(`galleries_by_id/g_${gallery.id}`, gallery);
    memoryState.lastCloudSyncAt = Date.now();
  } else if (isFirebaseStorageReady()) {
    if (IS_VERCEL) {
      await uploadToGcs('data/galleries.json', JSON.stringify(list, null, 2));
    } else {
      queueCloudSync('galleries.json', list);
    }
  }
  return true;
}

export async function deleteGalleryById(galleryId) {
  if (!memoryState.isInitialized) initStorage();
  const list = (memoryState.galleries || []).filter(g => String(g.id) !== String(galleryId));
  memoryState.galleries = list;
  writeJsonFile(GALLERIES_FILE, list);

  if (isRtdbReady()) {
    await deleteFromRtdb(`galleries_by_id/g_${galleryId}`);
    memoryState.lastCloudSyncAt = Date.now();
  } else if (isFirebaseStorageReady()) {
    if (IS_VERCEL) {
      await uploadToGcs('data/galleries.json', JSON.stringify(list, null, 2));
    } else {
      queueCloudSync('galleries.json', list);
    }
  }
  return true;
}

export async function saveGalleries(galleries) {
  if (!memoryState.isInitialized) initStorage();
  const valid = normalizeArray(galleries);
  memoryState.galleries = valid;

  // 1. Write to local file /tmp immediately (< 1 ms response)
  writeJsonFile(GALLERIES_FILE, valid);

  // 2. Cloud sync
  if (IS_VERCEL) {
    if (isRtdbReady()) {
      await saveToRtdb('galleries_by_id', galleriesListToMap(valid));
      memoryState.lastCloudSyncAt = Date.now();
    } else if (isFirebaseStorageReady()) {
      await uploadToGcs('data/galleries.json', JSON.stringify(valid, null, 2));
    }
  } else {
    if (isRtdbReady()) {
      queueCloudSync('galleries_by_id.json', galleriesListToMap(valid));
    } else {
      queueCloudSync('galleries.json', valid);
    }
  }

  return true;
}

export function getSettings() {
  if (!memoryState.isInitialized) initStorage();
  const current = memoryState.settings || {};
  return {
    editor_key: (current.editor_key && current.editor_key.trim()) ? current.editor_key.trim() : DEFAULT_EDITOR_KEY,
    whatsapp: (current.whatsapp && current.whatsapp.trim()) ? current.whatsapp.trim() : DEFAULT_WA,
    include_octet_stream: Boolean(current.include_octet_stream)
  };
}

export async function saveSettings(settings) {
  if (!memoryState.isInitialized) initStorage();
  const updated = { ...(memoryState.settings || {}), ...settings };
  memoryState.settings = updated;

  writeJsonFile(SETTINGS_FILE, updated);

  if (IS_VERCEL) {
    if (isRtdbReady()) {
      await saveToRtdb('settings', updated);
    } else if (isFirebaseStorageReady()) {
      await uploadToGcs('data/settings.json', JSON.stringify(updated, null, 2));
    }
  } else {
    queueCloudSync('settings.json', updated);
  }

  return true;
}

export function getFilesCache() {
  if (!memoryState.isInitialized) initStorage();
  return memoryState.filesCache || {};
}

export async function saveSingleFolderCache(folderId, entry) {
  if (!memoryState.isInitialized) initStorage();
  if (!folderId || !entry) return false;
  const cache = memoryState.filesCache || {};
  cache[folderId] = entry;
  memoryState.filesCache = cache;

  writeJsonFile(FILES_CACHE_FILE, cache);

  if (isRtdbReady()) {
    await saveToRtdb(`files_cache/${folderId}`, entry);
  } else if (isFirebaseStorageReady()) {
    if (IS_VERCEL) {
      await uploadToGcs('data/files_cache.json', JSON.stringify(cache, null, 2));
    } else {
      queueCloudSync('files_cache.json', cache);
    }
  }
  return true;
}

export async function saveFilesCache(cache) {
  if (!memoryState.isInitialized) initStorage();
  const valid = (cache && typeof cache === 'object') ? cache : {};
  memoryState.filesCache = valid;

  writeJsonFile(FILES_CACHE_FILE, valid);

  if (IS_VERCEL) {
    if (isRtdbReady()) {
      await saveToRtdb('files_cache', valid);
    } else if (isFirebaseStorageReady()) {
      await uploadToGcs('data/files_cache.json', JSON.stringify(valid, null, 2));
    }
  } else {
    queueCloudSync('files_cache.json', valid);
  }

  return true;
}

export function getStorageStatus() {
  let backend = 'in_memory';
  if (isRtdbReady()) {
    backend = 'firebase_rtdb';
  } else if (isFirebaseStorageReady()) {
    backend = 'firebase_storage';
  }

  return {
    isDbConnected: isFirebaseReady(),
    isCloudSynced: memoryState.isCloudSynced,
    backend,
    isInitialized: memoryState.isInitialized,
    firebaseReady: isFirebaseReady(),
    connectionType: backend,
    galleryCount: (memoryState.galleries || []).length,
    isVercel: IS_VERCEL
  };
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function toFormattedDateTime(dt) {
  if (!dt) return null;
  const d = new Date(dt);
  if (isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ==========================================
// 11. EXPORT & IMPORT (JSON BACKUP / MIGRATION)
// ==========================================
export async function exportAllData() {
  await ensureStorageReady();
  const rawGalleries = getGalleries();
  const rawSettings = getSettings();

  return {
    app: 'bc-studio-app',
    version: 1,
    exported_at: new Date().toISOString(),
    source_backend: 'firebase',
    settings: {
      whatsapp: rawSettings.whatsapp || '',
      include_octet_stream: Boolean(rawSettings.include_octet_stream),
      editor_key: rawSettings.editor_key || 'admin'
    },
    galleries: normalizeArray(rawGalleries)
  };
}

export async function importAllData(payload, options = {}) {
  await ensureStorageReady();
  const mode = (options.mode === 'replace') ? 'replace' : 'upsert';
  const overwriteEditorKey = Boolean(options.overwriteEditorKey);

  let incomingGalleries = [];
  let incomingSettings = null;

  if (Array.isArray(payload)) {
    incomingGalleries = payload;
  } else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.galleries)) {
      incomingGalleries = payload.galleries;
    }
    if (payload.settings && typeof payload.settings === 'object') {
      incomingSettings = payload.settings;
    }
  } else {
    throw new Error('Format data JSON tidak valid: Harus berupa objek backup atau array galeri');
  }

  const now = toFormattedDateTime(new Date());
  const sanitizedIncoming = [];

  for (let i = 0; i < incomingGalleries.length; i++) {
    const item = incomingGalleries[i];
    if (!item || typeof item !== 'object') continue;

    const title = (item.title || '').trim();
    if (!title) continue;

    let token = (item.token || '').trim();
    if (!token) {
      token = crypto.randomBytes(16).toString('hex');
    }

    const rawCategory = (item.category || '').trim().toLowerCase();
    const category = rawCategory === 'wedding' ? 'wedding' : 'studio';
    const sourceFolderId = (item.source_folder_id || '').trim();
    const resultFolderId = (item.result_folder_id || '').trim();
    const maxSelect = category === 'wedding' ? 0 : Math.max(0, parseInt(item.max_select, 10) || 0);

    let selectedIds = item.selected_ids;
    if (typeof selectedIds === 'string') {
      selectedIds = safeJsonParse(selectedIds, []);
    }
    if (!Array.isArray(selectedIds)) selectedIds = [];

    let selectedMeta = item.selected_meta;
    if (typeof selectedMeta === 'string') {
      selectedMeta = safeJsonParse(selectedMeta, {});
    }
    if (!selectedMeta || typeof selectedMeta !== 'object' || Array.isArray(selectedMeta)) selectedMeta = {};

    const selectedCount = Number(item.selected_count !== undefined ? item.selected_count : selectedIds.length) || 0;
    const status = (item.status || 'unstarted').trim();
    const note = (item.note || '').trim();

    const createdAt = toFormattedDateTime(item.created_at) || now;
    const updatedAt = toFormattedDateTime(item.updated_at) || now;
    const submittedAt = toFormattedDateTime(item.submitted_at);
    const reopenedAt = toFormattedDateTime(item.reopened_at);

    sanitizedIncoming.push({
      id: Number(item.id) || null,
      category,
      token,
      title,
      source_folder_id: sourceFolderId,
      result_folder_id: resultFolderId,
      max_select: maxSelect,
      status,
      selected_ids: selectedIds,
      selected_meta: selectedMeta,
      selected_count: selectedCount,
      note,
      created_at: createdAt,
      updated_at: updatedAt,
      submitted_at: submittedAt,
      reopened_at: reopenedAt
    });
  }

  let finalGalleries = [];
  let insertedCount = 0;
  let updatedCount = 0;

  if (mode === 'replace') {
    let idCounter = 1;
    finalGalleries = sanitizedIncoming.map(g => ({
      ...g,
      id: idCounter++
    }));
    insertedCount = finalGalleries.length;
    updatedCount = 0;
  } else {
    const existing = [...getGalleries()];
    const tokenMap = new Map();
    existing.forEach((g, idx) => {
      if (g.token) tokenMap.set(g.token, idx);
    });

    let maxId = existing.reduce((acc, cur) => Math.max(acc, Number(cur.id) || 0), 0);

    for (const inc of sanitizedIncoming) {
      if (tokenMap.has(inc.token)) {
        const idx = tokenMap.get(inc.token);
        const current = existing[idx];
        existing[idx] = {
          ...inc,
          id: current.id
        };
        updatedCount++;
      } else {
        maxId++;
        const newGallery = {
          ...inc,
          id: maxId
        };
        existing.push(newGallery);
        tokenMap.set(inc.token, existing.length - 1);
        insertedCount++;
      }
    }
    finalGalleries = existing;
  }

  await saveGalleries(finalGalleries);

  let settingsUpdated = false;
  if (incomingSettings) {
    const currentSettings = getSettings();
    const newSettings = { ...currentSettings };

    if (incomingSettings.whatsapp !== undefined) {
      newSettings.whatsapp = String(incomingSettings.whatsapp || '').replace(/[^0-9]/g, '');
      settingsUpdated = true;
    }
    if (incomingSettings.include_octet_stream !== undefined) {
      newSettings.include_octet_stream = Boolean(incomingSettings.include_octet_stream);
      settingsUpdated = true;
    }
    if (overwriteEditorKey && incomingSettings.editor_key) {
      const trimmedKey = String(incomingSettings.editor_key).trim();
      if (trimmedKey) {
        newSettings.editor_key = trimmedKey;
        settingsUpdated = true;
      }
    }

    if (settingsUpdated) {
      await saveSettings(newSettings);
    }
  }

  return {
    success: true,
    mode,
    totalCount: finalGalleries.length,
    insertedCount,
    updatedCount,
    settingsUpdated
  };
}

// Auto-initialize storage on module load
initStorage();
