// Automatically load .env file if available (Node 20+)
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {}
}

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  IS_VERCEL,
  DATA_DIR,
  CACHE_DIR,
  GALLERIES_FILE,
  SETTINGS_FILE,
  FILES_CACHE_FILE,
  initStorage,
  ensureStorageReady,
  getGalleries,
  saveGalleries,
  saveSingleGallery,
  deleteGalleryById,
  getSettings,
  saveSettings,
  getFilesCache,
  saveFilesCache,
  saveSingleFolderCache,
  isFirebaseReady,
  getStorageStatus,
  exportAllData,
  importAllData
} from './storage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ==========================================
// 1. CONFIGURATION & ENVIRONMENT
// ==========================================
const PORT = parseInt(process.env.PORT || '3000', 10);
const GOOGLE_API_KEY = (process.env.GOOGLE_API_KEY || '').trim();
const DEFAULT_EDITOR_KEY = (process.env.EDITOR_KEY || 'admin').trim();
const DEFAULT_WA = (process.env.EDITOR_WA || '').trim();

const PUBLIC_DIR = [
  path.join(__dirname, 'public'),
  path.join(process.cwd(), 'public')
].find(p => fs.existsSync(p)) || path.join(__dirname, 'public');

const PRIVATE_EDITOR_DIR = [
  path.join(__dirname, 'private-editor'),
  path.join(process.cwd(), 'private-editor')
].find(p => fs.existsSync(p)) || path.join(__dirname, 'private-editor');

// In-memory memory-lock for thumbnail fetching to prevent stampedes
const thumbnailLocks = new Map();

// In-memory rate limiting buckets
const authFailRateMap = new Map();
const clientFailRateMap = new Map();
const resolveRateMap = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(map, key, maxHits, windowMs) {
  const now = Date.now();
  if (map.size > 2000) {
    for (const [k, v] of map.entries()) {
      if (now - v.start > windowMs) map.delete(k);
    }
  }
  const entry = map.get(key);
  if (!entry || now - entry.start > windowMs) {
    return { allowed: true, count: 0 };
  }
  return { allowed: entry.count < maxHits, count: entry.count };
}

function recordRateHit(map, key, windowMs) {
  const now = Date.now();
  const entry = map.get(key);
  if (!entry || now - entry.start > windowMs) {
    map.set(key, { count: 1, start: now });
  } else {
    entry.count++;
  }
}

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Per-gallery download policy stored safely inside existing selected_meta JSON (0 schema change)
function resolveAllowClientDownload(gallery) {
  const meta = (gallery && typeof gallery.selected_meta === 'object' && gallery.selected_meta && !Array.isArray(gallery.selected_meta))
    ? gallery.selected_meta
    : {};
  if (typeof meta.__allow_dl === 'boolean') return meta.__allow_dl;
  return gallery?.category === 'wedding';
}

function setGalleryAllowDownloadMeta(gallery, allowFlag) {
  if (!gallery) return;
  const meta = (gallery.selected_meta && typeof gallery.selected_meta === 'object' && !Array.isArray(gallery.selected_meta))
    ? { ...gallery.selected_meta }
    : {};
  meta.__allow_dl = Boolean(allowFlag);
  gallery.selected_meta = meta;
}

function sanitizeClientSelectedMeta(metaObj) {
  const out = {};
  if (metaObj && typeof metaObj === 'object') {
    for (const [k, v] of Object.entries(metaObj)) {
      if (!k.startsWith('__')) out[k] = v;
    }
  }
  return out;
}

// Scoped HMAC-SHA256 signature for /api/thumb fallback proxy
function getThumbSecret() {
  return `st-thumb-v1:${process.env.THUMB_SECRET || process.env.EDITOR_KEY || DEFAULT_EDITOR_KEY}:${GOOGLE_API_KEY}`;
}

function signThumbUrl(fileId, scope = 'ed') {
  return crypto.createHmac('sha256', getThumbSecret())
    .update(`${scope}:${fileId}`)
    .digest('hex')
    .slice(0, 20);
}

// Stateless HMAC HttpOnly admin session cookie helpers
function parseCookies(req) {
  const out = {};
  const raw = req && req.headers && req.headers.cookie;
  if (!raw || typeof raw !== 'string') return out;
  raw.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx <= 0) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k) {
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  });
  return out;
}

function createAdminSessionToken(validKey, ttlMs = 12 * 60 * 60 * 1000) {
  const exp = Date.now() + ttlMs;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', `st-sess:${validKey}`).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyAdminSessionToken(token, validKey) {
  if (!token || !validKey || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp || !/^[a-f0-9]{24}$/.test(nonce)) return false;
  const expectedSig = crypto.createHmac('sha256', `st-sess:${validKey}`).update(`${expStr}.${nonce}`).digest('hex');
  return safeCompare(sig, expectedSig);
}

function buildAdminCookieHeader(req, tokenValue, maxAgeSec = 43200) {
  const fwdProto = req.headers['x-forwarded-proto'];
  const isHttps = Boolean(req.socket?.encrypted || (fwdProto && fwdProto.split(',')[0].trim().toLowerCase() === 'https'));
  const parts = [
    `st_admin_sess=${encodeURIComponent(tokenValue)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

// Allowed thumbnail widths
const ALLOWED_WIDTHS = [200, 400, 800, 1600];
function snapWidth(rawW) {
  const w = parseInt(rawW, 10) || 400;
  let best = 400;
  let minDiff = Infinity;
  for (const aw of ALLOWED_WIDTHS) {
    const diff = Math.abs(w - aw);
    if (diff < minDiff) {
      minDiff = diff;
      best = aw;
    }
  }
  return best;
}

// Check if image byte header is valid
function isValidImageBytes(buffer) {
  if (!buffer || buffer.length < 16) return false;
  // JPEG
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return true;
  // PNG
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return true;
  // WebP: RIFF....WEBP
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true;
  // GIF: GIF87a or GIF89a
  if (buffer.toString('ascii', 0, 3) === 'GIF') return true;
  return false;
}

function generateRandomToken(len = 32) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

function getCurrentTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

// Alphanumeric natural sort for photography filenames (e.g. IMG_1, IMG_2, IMG_10)
const naturalNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function sortFilesByName(list) {
  if (!Array.isArray(list)) return [];
  return list.slice().sort((a, b) => {
    const nameA = a?.name || a?.id || '';
    const nameB = b?.name || b?.id || '';
    return naturalNameCollator.compare(nameA, nameB);
  });
}

// Generate demo photo SVG when no Google Drive API Key or for testing
function makeDemoPhoto(i, folderId) {
  const name = `IMG_${String(1200 + i * 7).padStart(4, '0')}.jpg`;
  const h = (i * 37) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h},55%,62%)"/><stop offset="1" stop-color="hsl(${h + 50},60%,38%)"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/><text x="300" y="316" font-size="40" text-anchor="middle" fill="#fff" font-family="sans-serif">${name}</text></svg>`;
  return {
    id: `demo${i}${folderId}`,
    name,
    mime: 'image/svg+xml',
    thumbnailLink: `data:image/svg+xml,${encodeURIComponent(svg)}`
  };
}

function makeDemoVideo(i, folderId) {
  const name = `VID_WEDDING_${String(200 + i * 3)}.mp4`;
  const h = (i * 47) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${h},65%,35%)"/><stop offset="1" stop-color="hsl(${h + 60},70%,18%)"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/><circle cx="300" cy="270" r="56" fill="rgba(255,255,255,0.2)" stroke="#fff" stroke-width="4"/><polygon points="284,242 330,270 284,298" fill="#fff"/><text x="300" y="380" font-size="34" text-anchor="middle" fill="#fff" font-family="sans-serif" font-weight="bold">${name}</text><text x="300" y="420" font-size="22" text-anchor="middle" fill="rgba(255,255,255,0.7)" font-family="sans-serif">VIDEO CLIP</text></svg>`;
  return {
    id: `demovid${i}${folderId}`,
    name,
    mime: 'video/mp4',
    media_type: 'video',
    duration_ms: (60 + (i % 5) * 45) * 1000,
    thumbnailLink: `data:image/svg+xml,${encodeURIComponent(svg)}`
  };
}

// Multi-tier thumbnail URL builder (Google CDN primary -> 0% server load, signed /api/thumb fallback)
function buildThumbUrls(fileId, thumbLink = '', scope = 'ed', allowHighRes = true) {
  if (String(fileId).startsWith('demo')) {
    const link = thumbLink || '';
    return {
      src: link,
      srcLg: link,
      fallbackSrc: link,
      fallbackSrcLg: link,
      proxyThumbUrl: '',
      fallbacks: [],
      fallbacksLg: []
    };
  }

  const safeScope = String(scope || 'ed');
  const sig = signThumbUrl(fileId, safeScope);
  const lgWidth = allowHighRes ? 1600 : 1200;

  const signedProxy400 = `/api/thumb?id=${encodeURIComponent(fileId)}&w=400&g=${encodeURIComponent(safeScope)}&sig=${sig}`;
  const signedProxyLg = `/api/thumb?id=${encodeURIComponent(fileId)}&w=${allowHighRes ? 1600 : 800}&g=${encodeURIComponent(safeScope)}&sig=${sig}`;

  let cdn400 = '';
  let cdnLg = '';
  if (thumbLink) {
    if (thumbLink.includes('drive.google.com/thumbnail')) {
      const sep = thumbLink.includes('?') ? '&' : '?';
      cdn400 = `${thumbLink}${sep}sz=w400`;
      cdnLg = `${thumbLink}${sep}sz=w${lgWidth}`;
    } else if (!thumbLink.includes('drive-storage')) {
      const base = thumbLink.replace(/=[sw]\d+.*$/, '');
      cdn400 = `${base}=s400`;
      cdnLg = `${base}=s${lgWidth}`;
    }
  }

  const lh3_400 = `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w400`;
  const lh3_lg = `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w${lgWidth}`;
  const driveThumb400 = `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w400`;
  const driveThumbLg = `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${lgWidth}`;

  // Candidates for w=400: Google CDN direct first (0% server load), signed proxy last fallback + 410 probe
  const c400 = [lh3_400];
  if (cdn400) c400.push(cdn400);
  c400.push(driveThumb400, signedProxy400);
  const candidates400 = [...new Set(c400.filter(Boolean))];

  // Candidates for lightbox: Google CDN direct first, signed proxy last fallback
  const cLg = [lh3_lg];
  if (cdnLg) cLg.push(cdnLg);
  cLg.push(driveThumbLg, signedProxyLg);
  const candidatesLg = [...new Set(cLg.filter(Boolean))];

  return {
    src: candidates400[0],
    srcLg: candidatesLg[0],
    fallbackSrc: candidates400[1] || signedProxy400,
    fallbackSrcLg: candidatesLg[1] || signedProxyLg,
    proxyThumbUrl: signedProxy400,
    fallbacks: candidates400.slice(1),
    fallbacksLg: candidatesLg.slice(1)
  };
}

// Format client/editor photo/video item
function formatClientPhotoItem(p, isMissing = false, scope = 'ed', canDownload = true) {
  const isVideo = p.media_type === 'video' || (p.mime && p.mime.startsWith('video/')) || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(p.name || '');
  const isDemo = String(p.id || '').startsWith('demo');
  const thumbUrls = buildThumbUrls(p.id, p.thumb_link || '', scope, canDownload);

  let downloadUrl = null;
  let downloadFallbackUrl = null;
  if (canDownload) {
    if (isDemo) {
      downloadUrl = thumbUrls.srcLg || thumbUrls.src;
    } else if (isVideo) {
      downloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(p.id)}&export=download&confirm=t`;
      downloadFallbackUrl = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(p.id)}`;
    } else {
      downloadUrl = `https://lh3.googleusercontent.com/d/${encodeURIComponent(p.id)}=s0`;
      downloadFallbackUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(p.id)}&export=download&confirm=t`;
    }
  }

  return {
    id: p.id,
    name: p.name,
    fileMissing: Boolean(isMissing || p.fileMissing),
    mime: p.mime || (isVideo ? 'video/mp4' : 'image/jpeg'),
    mediaType: isVideo ? 'video' : 'photo',
    durationMs: p.duration_ms || null,
    previewUrl: isVideo ? `https://drive.google.com/file/d/${encodeURIComponent(p.id)}/preview` : null,
    downloadUrl,
    downloadFallbackUrl,
    ...thumbUrls
  };
}

// ==========================================
// 3. GOOGLE DRIVE SYNC & CACHE
// ==========================================
async function syncFolder(folderId) {
  if (!folderId) throw new Error('ID folder kosong.');

  const syncTime = getCurrentTimestamp();
  const cache = getFilesCache();

  // If no GOOGLE_API_KEY or folderId starts with 'demo', use demo mode (includes photos and sample videos)
  if (!GOOGLE_API_KEY || String(folderId).startsWith('demo')) {
    const demoFiles = [];
    for (let i = 0; i < 24; i++) {
      const isVideoDemo = (i === 3 || i === 7 || i === 15);
      if (isVideoDemo) {
        const v = makeDemoVideo(i, folderId);
        demoFiles.push({
          id: v.id,
          name: v.name,
          mime: v.mime,
          media_type: 'video',
          duration_ms: v.duration_ms,
          thumb_link: v.thumbnailLink,
          position: i,
          synced_at: syncTime
        });
      } else {
        const d = makeDemoPhoto(i, folderId);
        demoFiles.push({
          id: d.id,
          name: d.name,
          mime: d.mime,
          media_type: 'photo',
          duration_ms: null,
          thumb_link: d.thumbnailLink,
          position: i,
          synced_at: syncTime
        });
      }
    }
    const sortedDemo = sortFilesByName(demoFiles);
    cache[folderId] = {
      time: Date.now(),
      synced_at: syncTime,
      count: sortedDemo.length,
      files: sortedDemo
    };
    await saveFilesCache(cache);
    return sortedDemo;
  }

  const rawFiles = [];
  let pageToken = '';
  const settings = getSettings();
  const mimeClause = settings.include_octet_stream
    ? "(mimeType contains 'image/' or mimeType contains 'video/' or mimeType = 'application/octet-stream')"
    : "(mimeType contains 'image/' or mimeType contains 'video/')";

  do {
    const q = `'${folderId}' in parents and ${mimeClause} and trashed=false`;
    const params = new URLSearchParams({
      q,
      pageSize: '1000',
      orderBy: 'name',
      fields: 'nextPageToken,files(id,name,mimeType,thumbnailLink,videoMediaMetadata)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      key: GOOGLE_API_KEY
    });
    if (pageToken) params.set('pageToken', pageToken);

    const url = `https://www.googleapis.com/drive/v3/files?${params.toString()}`;
    let resp;
    try {
      resp = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          'Accept': 'application/json'
        }
      });
    } catch (netErr) {
      const err = new Error(`Gagal menghubungi Google Drive (${netErr.message})`);
      err.status = 503;
      throw err;
    }

    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      const reason = errBody?.error?.errors?.[0]?.reason || errBody?.error?.status || `HTTP ${resp.status}`;
      const msg = errBody?.error?.message || `Gagal memuat file dari Google Drive (${reason})`;
      const isNotFound = resp.status === 404 || reason === 'notFound' || /not\s*found/i.test(msg);
      const isForbidden = resp.status === 403 && (/permission|forbidden|cannot.*read/i.test(msg) || reason === 'insufficientFilePermissions' || reason === 'forbidden');
      const err = new Error(
        isNotFound
          ? 'Folder Google Drive untuk sesi foto ini telah terhapus atau tidak lagi tersedia di Google Drive.'
          : (isForbidden ? 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".' : msg)
      );
      err.status = isNotFound ? 410 : (isForbidden ? 403 : 503);
      err.code = isNotFound ? 'folder_deleted' : (isForbidden ? 'folder_private' : 'drive_error');
      throw err;
    }

    const data = await resp.json();
    for (const f of data.files || []) {
      if (!f.id || !f.name) continue;
      const isVideo = (f.mimeType && f.mimeType.startsWith('video/')) || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(f.name || '');
      const mediaType = isVideo ? 'video' : 'photo';
      const durationMs = f.videoMediaMetadata?.durationMillis ? parseInt(f.videoMediaMetadata.durationMillis, 10) : null;
      const tUrl = f.thumbnailLink
        ? f.thumbnailLink.replace(/=s\d+.*$/, '')
        : `https://drive.google.com/thumbnail?id=${encodeURIComponent(f.id)}`;
      rawFiles.push({
        id: String(f.id),
        name: String(f.name),
        mime: String(f.mimeType || (isVideo ? 'video/mp4' : 'image/jpeg')),
        media_type: mediaType,
        duration_ms: durationMs,
        thumb_link: tUrl
      });
    }

    pageToken = data.nextPageToken || '';
  } while (pageToken);

  const sortedRaw = sortFilesByName(rawFiles);
  const formattedFiles = sortedRaw.map((item, idx) => ({
    id: item.id,
    name: item.name,
    mime: item.mime,
    media_type: item.media_type,
    duration_ms: item.duration_ms,
    thumb_link: item.thumb_link,
    position: idx,
    synced_at: syncTime
  }));

  // Anti-cache-wipe protection: If Google Drive returns 0 files, check if folder still exists or is trashed
  if (formattedFiles.length === 0 && cache[folderId] && Array.isArray(cache[folderId].files) && cache[folderId].files.length > 0) {
    if (GOOGLE_API_KEY && !folderId.startsWith('demo')) {
      try {
        const chkUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,trashed&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
        const chkResp = await fetch(chkUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (chkResp.status === 404) {
          const err = new Error('Folder Google Drive untuk sesi foto ini telah terhapus atau tidak lagi tersedia di Google Drive.');
          err.status = 410;
          err.code = 'folder_deleted';
          throw err;
        }
        if (chkResp.status === 403) {
          const err = new Error('Folder Google Drive bersifat privat. Ubah akses folder ke "Siapa saja yang memiliki link".');
          err.status = 403;
          err.code = 'folder_private';
          throw err;
        }
        if (chkResp.ok) {
          const chkBody = await chkResp.json();
          if (chkBody.trashed) {
            const err = new Error('Folder Google Drive untuk sesi foto ini telah terhapus atau berada di tempat sampah.');
            err.status = 410;
            err.code = 'folder_deleted';
            throw err;
          }
        }
      } catch (chkErr) {
        if (chkErr.code === 'folder_deleted' || chkErr.code === 'folder_private') throw chkErr;
      }
    }
    console.warn(`[Drive Sync] Google Drive returned 0 files for ${folderId}. Retaining ${cache[folderId].files.length} existing cached files.`);
    return sortFilesByName(cache[folderId].files);
  }

  const folderCacheEntry = {
    time: Date.now(),
    synced_at: syncTime,
    count: formattedFiles.length,
    files: formattedFiles
  };
  await saveSingleFolderCache(folderId, folderCacheEntry);

  // Update selected_meta in any gallery using this folder
  const galleries = getGalleries();
  for (const g of galleries) {
    let sIds = Array.isArray(g.selected_ids) ? g.selected_ids : [];
    if (typeof sIds === 'string') {
      try { sIds = JSON.parse(sIds); } catch { sIds = []; }
    }
    if (g.source_folder_id === folderId && sIds.length > 0) {
      const meta = g.selected_meta || {};
      let changed = false;
      for (const sid of sIds) {
        const found = formattedFiles.find(f => f.id === sid);
        if (found && meta[sid] !== found.name) {
          meta[sid] = found.name;
          changed = true;
        }
      }
      if (changed || !g.selected_meta) {
        g.selected_meta = meta;
        g.selected_ids = sIds;
        g.selected_count = sIds.length;
        await saveSingleGallery(g);
      }
    }
  }

  return formattedFiles;
}

async function getFileIndex(folderId, forceRefresh = false) {
  if (!folderId) return [];
  const cache = getFilesCache();
  const entry = cache[folderId];

  if (!forceRefresh && entry && entry.folderDeleted && (Date.now() - (entry.time || 0) < 60 * 1000)) {
    const err = new Error('Folder Google Drive untuk sesi foto ini telah terhapus atau tidak lagi tersedia di Google Drive.');
    err.status = 410;
    err.code = 'folder_deleted';
    throw err;
  }

  if (!forceRefresh && entry && Array.isArray(entry.files) && entry.files.length > 0) {
    if (Date.now() - (entry.time || 0) > 5 * 60 * 1000) {
      syncFolder(folderId).catch(err => {
        if (err.code === 'folder_deleted') {
          saveSingleFolderCache(folderId, { time: Date.now(), folderDeleted: true, count: 0, files: [] }).catch(() => {});
        } else {
          console.error('[Background Sync Err]', err.message);
        }
      });
    }
    return sortFilesByName(entry.files);
  }

  try {
    const freshFiles = await syncFolder(folderId);
    return sortFilesByName(freshFiles);
  } catch (err) {
    if (err.code === 'folder_deleted' || err.status === 410) {
      await saveSingleFolderCache(folderId, { time: Date.now(), folderDeleted: true, count: 0, files: [] });
      throw err;
    }
    if (err.code === 'folder_private' || err.status === 403) {
      throw err;
    }
    if (entry && Array.isArray(entry.files) && entry.files.length > 0) {
      console.warn(`[Drive Sync Error] Fallback to existing cached files for ${folderId}: ${err.message}`);
      return sortFilesByName(entry.files);
    }
    throw err;
  }
}

// Prefetch thumbnails into cache (bounded concurrency)
async function prefetchThumbs(folderId, count = 48) {
  try {
    const files = await getFileIndex(folderId);
    const toWarm = files.slice(0, count).filter(f => f.id && !f.id.startsWith('demo'));
    const pending = [];
    for (const f of toWarm) {
      const cached = getCachedThumbPath(f.id, 400);
      if (fs.existsSync(cached) && fs.statSync(cached).size > 100) continue;
      pending.push({ file: f, cached });
    }

    if (pending.length > 0) {
      let idx = 0;
      const runWorker = async () => {
        while (idx < pending.length) {
          const item = pending[idx++];
          try {
            const buf = await fetchImageTier(item.file.id, 400, item.file.thumb_link);
            if (Buffer.isBuffer(buf)) {
              fs.writeFileSync(item.cached, buf);
            }
          } catch {}
        }
      };
      const workers = Array.from({ length: Math.min(4, pending.length) }, () => runWorker());
      Promise.all(workers).catch(() => {});
    }

    return {
      ok: true,
      prefetchCount: pending.length,
      cached: Math.max(0, toWarm.length - pending.length),
      total: files.length,
      remaining: Math.max(0, files.length - count)
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Resolve Drive folder URL or ID
async function resolveDriveFolder(input) {
  let folderId = (input || '').trim();
  if (folderId.includes('drive.google.com')) {
    const m = folderId.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (m) folderId = m[1];
    else {
      try {
        const u = new URL(folderId);
        const idParam = u.searchParams.get('id');
        if (idParam) folderId = idParam;
      } catch {}
    }
  }

  if (!/^[A-Za-z0-9_-]{10,}$/.test(folderId)) {
    const err = new Error('Format Link / ID Folder tidak valid');
    err.status = 400;
    throw err;
  }

  if (!GOOGLE_API_KEY || folderId.startsWith('demo')) {
    const files = await syncFolder(folderId);
    const photoCount = files.filter(f => f.media_type !== 'video' && (!f.mime || !f.mime.startsWith('video/'))).length;
    const videoCount = files.filter(f => f.media_type === 'video' || (f.mime && f.mime.startsWith('video/'))).length;
    return {
      folderId,
      name: `Mode Demo (${folderId.slice(0, 8)}...)`,
      photoCount,
      videoCount,
      totalCount: files.length,
      isDemo: true
    };
  }

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
  });

  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    const rawMsg = body?.error?.message || '';
    let friendly = 'Gagal mengakses folder Google Drive. Pastikan folder publik dan dapat diakses.';
    if (resp.status === 404 || /not found/i.test(rawMsg)) {
      friendly = 'Folder Google Drive tidak ditemukan. Pastikan link/ID sudah benar dan tidak di tempat sampah.';
    } else if (resp.status === 403 || /permission/i.test(rawMsg)) {
      friendly = 'Folder Google Drive bersifat privat. Ubah akses folder ke "Siapa saja yang memiliki link" (Public).';
    }
    const err = new Error(friendly);
    err.status = resp.status;
    throw err;
  }

  const body = await resp.json();
  if (body.trashed) {
    const err = new Error('Folder Google Drive ini berada di tempat sampah (telah dihapus)');
    err.status = 410;
    throw err;
  }
  if (body.mimeType !== 'application/vnd.google-apps.folder') {
    const err = new Error('ID tersebut bukan sebuah folder Google Drive');
    err.status = 400;
    throw err;
  }

  const files = await syncFolder(folderId);
  const photoCount = files.filter(f => f.media_type !== 'video' && (!f.mime || !f.mime.startsWith('video/'))).length;
  const videoCount = files.filter(f => f.media_type === 'video' || (f.mime && f.mime.startsWith('video/'))).length;
  return {
    folderId,
    name: body.name || folderId,
    photoCount,
    videoCount,
    totalCount: files.length
  };
}

// Build detailed gallery view for Editor
async function buildEditorGalleryDetail(g, forceRefresh = false, baseUrl = '') {
  let selectedIds = Array.isArray(g.selected_ids) ? g.selected_ids : [];
  if (typeof selectedIds === 'string') {
    try { selectedIds = JSON.parse(selectedIds); } catch { selectedIds = []; }
  }

  let files = [];
  let folderDeleted = false;
  let folderPrivate = false;
  let syncedOk = false;
  try {
    files = await getFileIndex(g.source_folder_id, forceRefresh);
    syncedOk = true;
  } catch (err) {
    if (err.code === 'folder_deleted' || err.status === 410) {
      folderDeleted = true;
    } else if (err.code === 'folder_private' || err.status === 403) {
      folderPrivate = true;
    } else {
      throw err;
    }
  }

  const fileMap = new Map();
  for (const f of files) {
    fileMap.set(f.id, f);
  }

  const meta = g.selected_meta || {};
  const selectedPhotos = [];
  let missingCount = 0;
  let metaUpdated = false;

  for (const sid of selectedIds) {
    if (String(sid).startsWith('demo')) {
      const isDemoVid = String(sid).startsWith('demovid');
      const demo = isDemoVid ? makeDemoVideo(0, g.source_folder_id) : makeDemoPhoto(0, g.source_folder_id);
      selectedPhotos.push({
        id: sid,
        name: demo.name,
        nameMissing: false,
        mime: demo.mime,
        mediaType: isDemoVid ? 'video' : 'photo',
        durationMs: demo.duration_ms || null,
        previewUrl: isDemoVid ? `https://drive.google.com/file/d/${encodeURIComponent(sid)}/preview` : null,
        src: demo.thumbnailLink,
        srcLg: demo.thumbnailLink,
        fallbackSrc: demo.thumbnailLink,
        fallbackSrcLg: demo.thumbnailLink,
        fallbacks: [],
        fallbacksLg: []
      });
      continue;
    }

    let name = meta[sid] && meta[sid] !== sid ? meta[sid] : null;
    const dbFile = fileMap.get(sid);
    const fileMissing = Boolean(syncedOk && !folderDeleted && !folderPrivate && !dbFile);
    if (!name && dbFile && dbFile.name && dbFile.name !== sid) {
      name = dbFile.name;
      meta[sid] = name;
      metaUpdated = true;
    }

    const nameMissing = (name === null);
    if (nameMissing) missingCount++;

    const dbThumb = dbFile ? dbFile.thumb_link : '';
    const thumbUrls = buildThumbUrls(sid, dbThumb, 'ed', true);
    const isVideo = dbFile?.media_type === 'video' || (dbFile?.mime && dbFile.mime.startsWith('video/')) || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(name || sid);

    selectedPhotos.push({
      id: sid,
      name: name || (fileMissing ? '(berkas telah dihapus dari Drive)' : null),
      nameMissing,
      fileMissing,
      mime: dbFile?.mime || (isVideo ? 'video/mp4' : 'image/jpeg'),
      mediaType: isVideo ? 'video' : 'photo',
      durationMs: dbFile?.duration_ms || null,
      previewUrl: isVideo ? `https://drive.google.com/file/d/${encodeURIComponent(sid)}/preview` : null,
      downloadUrl: isVideo
        ? `https://drive.usercontent.google.com/download?id=${encodeURIComponent(sid)}&export=download&confirm=t`
        : `https://lh3.googleusercontent.com/d/${encodeURIComponent(sid)}=s0`,
      downloadFallbackUrl: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(sid)}&export=download&confirm=t`,
      ...thumbUrls
    });
  }

  if (metaUpdated) {
    g.selected_meta = meta;
    g.selected_count = selectedIds.length;
    await saveSingleGallery(g);
  }

  const cache = getFilesCache();
  const syncInfo = cache[g.source_folder_id];
  const syncedAt = syncInfo?.synced_at || null;
  const category = g.category === 'wedding' ? 'wedding' : 'studio';
  const clientPath = `/${category}/client?k=${encodeURIComponent(g.token)}`;

  const missingFileCount = selectedPhotos.filter(p => p.fileMissing).length;
  return {
    id: Number(g.id),
    category,
    title: g.title,
    status: g.status,
    maxSelect: category === 'wedding' ? 0 : Number(g.max_select || 0),
    allow_client_download: resolveAllowClientDownload(g),
    note: g.note || '',
    syncedAt,
    folderDeleted,
    folderPrivate,
    missingNameCount: missingCount,
    missingFileCount,
    photos: sortFilesByName(selectedPhotos),
    link: baseUrl ? `${baseUrl}${clientPath}` : clientPath
  };
}

// ==========================================
// 4. THUMBNAIL CACHE & PROXY
// ==========================================
function getCachedThumbPath(fileId, w) {
  const hash = crypto.createHash('md5').update(`${fileId}_${w}`).digest('hex');
  return path.join(CACHE_DIR, `${hash}.jpg`);
}

function detectImageMime(buffer) {
  if (!buffer || buffer.length < 4) return 'image/jpeg';
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'image/png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return 'image/jpeg';
}

async function fetchImageTier(fileId, w, dbThumbLink = '') {
  const allowedWidth = snapWidth(w);
  const tryFetch = async (targetUrl) => {
    if (!targetUrl) return null;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      const resp = await fetch(targetUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
        }
      });
      clearTimeout(timeout);
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (isValidImageBytes(buf) && buf.length > 100) return buf;
    } catch {}
    return null;
  };

  // Tier 1: dbThumbLink with =s{w} (skip ephemeral drive-storage URLs)
  if (dbThumbLink && !dbThumbLink.includes('drive-storage')) {
    let tUrl = dbThumbLink;
    if (tUrl.includes('drive.google.com/thumbnail')) {
      const sep = tUrl.includes('?') ? '&' : '?';
      tUrl = `${tUrl}${sep}sz=w${allowedWidth}`;
    } else {
      tUrl = `${tUrl.replace(/=[sw]\d+.*$/, '')}=s${allowedWidth}`;
    }
    const buf = await tryFetch(tUrl);
    if (buf) return buf;
  }

  // Tier 2: Google thumbnail endpoint
  const driveThumbUrl = `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${allowedWidth}`;
  let buf = await tryFetch(driveThumbUrl);
  if (buf) return buf;

  let isMissingFromDrive = false;

  // Tier 3: Drive files.get to refresh thumbnailLink if API Key is present
  if (GOOGLE_API_KEY) {
    try {
      const metaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,thumbnailLink,trashed&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
      const metaResp = await fetch(metaUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (metaResp.status === 404) {
        isMissingFromDrive = true;
      } else if (metaResp.ok) {
        const metaBody = await metaResp.json();
        if (metaBody.trashed) {
          isMissingFromDrive = true;
        } else if (metaBody.thumbnailLink) {
          const freshBase = metaBody.thumbnailLink.replace(/=s\d+.*$/, '');
          const freshBuf = await tryFetch(`${freshBase}=s${allowedWidth}`);
          if (freshBuf) return freshBuf;
        }
      }
    } catch {}
  }

  // Tier 4: LH3 fallback
  if (!isMissingFromDrive) {
    const lh3Url = `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w${allowedWidth}`;
    buf = await tryFetch(lh3Url);
    if (buf) return buf;
  }

  // Tier 5: Direct media download if API Key is available
  if (GOOGLE_API_KEY && !isMissingFromDrive) {
    try {
      const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      const mediaResp = await fetch(mediaUrl, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      clearTimeout(timeout);
      if (mediaResp.status === 404) {
        isMissingFromDrive = true;
      } else if (mediaResp.ok) {
        buf = Buffer.from(await mediaResp.arrayBuffer());
        if (isValidImageBytes(buf) && buf.length > 100) return buf;
      }
    } catch {}
  }

  if (isMissingFromDrive) {
    return { isDeleted: true };
  }
  return null;
}

async function handleThumbRequest(req, res, url) {
  const fileId = url.searchParams.get('id') || url.searchParams.get('studio_thumb');
  const rawW = url.searchParams.get('w') || '400';
  const w = snapWidth(rawW);
  const isForceReload = url.searchParams.has('force') || url.searchParams.has('_t');
  const isHead = req.method.toUpperCase() === 'HEAD';

  if (!fileId || !/^[A-Za-z0-9_-]{5,}$/.test(fileId)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(isHead ? undefined : 'Invalid file ID');
  }

  const scope = (url.searchParams.get('g') || '').trim();
  const sig = (url.searchParams.get('sig') || '').trim();
  if (!scope || !/^[A-Za-z0-9_-]{1,32}$/.test(scope) || !sig || !safeCompare(sig, signThumbUrl(fileId, scope))) {
    res.writeHead(403, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    return res.end(isHead ? undefined : 'Akses thumbnail ditolak');
  }

  const cachedPath = getCachedThumbPath(fileId, w);
  const etag = `"${crypto.createHash('md5').update(`${fileId}_${w}`).digest('hex')}"`;
  const edgeCacheControl = 'public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400, immutable';

  // Check 304 Not Modified
  if (!isForceReload && req.headers['if-none-match'] === etag && fs.existsSync(cachedPath)) {
    res.writeHead(304, {
      'ETag': etag,
      'Cache-Control': edgeCacheControl
    });
    return res.end();
  }

  // Check local cache
  if (!isForceReload && fs.existsSync(cachedPath)) {
    try {
      const stat = fs.statSync(cachedPath);
      if (stat.size > 100) {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': stat.size,
          'ETag': etag,
          'Cache-Control': edgeCacheControl
        });
        if (isHead) return res.end();
        const stream = fs.createReadStream(cachedPath);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(404);
          res.end();
        });
        return stream.pipe(res);
      }
    } catch {}
  }

  const sendThumbResult = (result) => {
    if (result && result.isDeleted) {
      res.writeHead(410, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Studio-File-Status': 'deleted',
        'Cache-Control': 'public, max-age=3600, s-maxage=3600'
      });
      return res.end(isHead ? undefined : 'File telah terhapus atau tidak tersedia lagi di Google Drive');
    }

    if (Buffer.isBuffer(result)) {
      const mime = detectImageMime(result);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': result.length,
        'ETag': etag,
        'Cache-Control': edgeCacheControl
      });
      return res.end(isHead ? undefined : result);
    }
    return false;
  };

  // Check if someone else is already fetching this image
  const lockKey = `${fileId}_${w}`;
  if (thumbnailLocks.has(lockKey)) {
    try {
      const sharedResult = await thumbnailLocks.get(lockKey);
      const handled = sendThumbResult(sharedResult);
      if (handled !== false) return;
    } catch {}
  }

  // Fetch image
  const fetchPromise = (async () => {
    let dbThumb = '';
    const folderId = url.searchParams.get('f');
    if (folderId) {
      const cache = getFilesCache();
      const folderEntry = cache[folderId];
      if (folderEntry && Array.isArray(folderEntry.files)) {
        const found = folderEntry.files.find(x => x.id === fileId);
        if (found) dbThumb = found.thumb_link;
      }
    }
    return await fetchImageTier(fileId, w, dbThumb);
  })();

  thumbnailLocks.set(lockKey, fetchPromise);
  try {
    const result = await fetchPromise;
    thumbnailLocks.delete(lockKey);

    if (Buffer.isBuffer(result)) {
      try {
        fs.writeFileSync(cachedPath, result);
      } catch {}
    }

    const handled = sendThumbResult(result);
    if (handled !== false) return;
  } catch {
    thumbnailLocks.delete(lockKey);
  }

  // Fallback: 404 rather than 302 to prevent ORB blocking in Chrome/Safari
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0'
  });
  return res.end(isHead ? undefined : 'Image thumbnail unavailable');
}

// ==========================================
// 5. AUTHENTICATION & REQUEST HELPERS
// ==========================================
function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.end(body);
}

function sendError(res, statusCode, code, message) {
  sendJson(res, statusCode, {
    code,
    message,
    data: { status: statusCode }
  });
}

async function readJsonBody(req) {
  // If Vercel Node runtime pre-parsed req.body
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string' && req.body.trim()) {
      try { return JSON.parse(req.body); } catch {}
    }
  }

  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 15 * 1024 * 1024) { // 15MB limit
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function verifyEditor(req, url, isApiMutation = false, baseUrl = '') {
  const ip = getClientIp(req);
  const rl = checkRateLimit(authFailRateMap, ip, 10, 60000);
  if (!rl.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      error: 'Terlalu banyak percobaan masuk yang gagal. Silakan tunggu 1 menit lalu coba lagi.'
    };
  }

  const authHeader = req.headers['authorization'];
  const bearerKey = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const headerKey = req.headers['x-studio-key'] || bearerKey;
  const queryKey = url.searchParams.get('key') || url.searchParams.get('editor_key');
  const passedKey = (headerKey || queryKey || '').trim();
  const settings = getSettings();
  const validKey = (settings.editor_key || DEFAULT_EDITOR_KEY || '').trim();

  if (passedKey && validKey && safeCompare(passedKey, validKey)) {
    return { ok: true, authMethod: 'key', validKey };
  }

  if (passedKey) {
    recordRateHit(authFailRateMap, ip, 60000);
    return {
      ok: false,
      status: 401,
      code: 'unauthorized',
      error: 'Kunci editor tidak valid atau sudah diganti.'
    };
  }

  const cookies = parseCookies(req);
  if (cookies.st_admin_sess && verifyAdminSessionToken(cookies.st_admin_sess, validKey)) {
    if (isApiMutation) {
      const hasCsrfHeader = req.headers['x-studio-req'] === '1';
      const reqOrigin = req.headers.origin;
      const configuredOrigin = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : '';
      const validOrigin = !reqOrigin || reqOrigin === baseUrl || (configuredOrigin && reqOrigin === configuredOrigin);
      if (!hasCsrfHeader || !validOrigin) {
        return {
          ok: false,
          status: 403,
          code: 'csrf_blocked',
          error: 'Permintaan ditolak oleh validasi keamanan (CSRF).'
        };
      }
    }
    return { ok: true, authMethod: 'cookie', validKey };
  }

  recordRateHit(authFailRateMap, ip, 60000);
  return {
    ok: false,
    status: 401,
    code: 'unauthorized',
    error: 'Kunci editor tidak valid atau sudah diganti.'
  };
}

function hasValidAdminCookie(req) {
  const cookies = parseCookies(req);
  if (!cookies.st_admin_sess) return false;
  const settings = getSettings();
  const validKey = (settings.editor_key || DEFAULT_EDITOR_KEY || '').trim();
  return verifyAdminSessionToken(cookies.st_admin_sess, validKey);
}

function renderEditorGateHtml(errorMsg = '') {
  const escHtml = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>Akses Editor Terproteksi</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f0f10; color: #f5f5f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 20px; }
    .gate-card { width: 100%; max-width: 420px; background: #1a1a1c; border: 1px solid #2e2e32; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }
    .gate-title { margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #ffffff; }
    .gate-sub { margin: 0 0 20px 0; font-size: 14px; line-height: 1.5; color: #b5b5bd; }
    .gate-label { display: block; font-size: 13px; font-weight: 600; color: #e2e2e8; margin-bottom: 8px; }
    .gate-input-wrap { display: flex; gap: 8px; align-items: center; margin-bottom: 14px; }
    .gate-input { flex: 1; height: 42px; padding: 0 14px; border-radius: 10px; border: 1px solid #35353a; background: #111113; color: #ffffff; font-size: 14px; outline: none; }
    .gate-input:focus { border-color: #ef4444; box-shadow: 0 0 0 3px rgba(239,68,68,0.2); }
    .gate-toggle { height: 42px; padding: 0 12px; border-radius: 10px; border: 1px solid #35353a; background: #232327; color: #e5e5e5; font-size: 13px; font-weight: 600; cursor: pointer; }
    .gate-toggle:hover { background: #2d2d33; }
    .gate-btn { width: 100%; height: 44px; border: 0; border-radius: 10px; background: #d31510; color: #ffffff; font-size: 15px; font-weight: 700; cursor: pointer; transition: background 0.15s ease; }
    .gate-btn:hover:not(:disabled) { background: #b5110d; }
    .gate-btn:disabled { opacity: 0.65; cursor: not-allowed; }
    .gate-err { display: ${errorMsg ? 'block' : 'none'}; margin-bottom: 14px; padding: 11px 14px; border-radius: 10px; border: 1px solid rgba(248,113,113,0.45); background: rgba(248,113,113,0.1); color: #fca5a5; font-size: 13.5px; line-height: 1.45; }
  </style>
</head>
<body>
  <main class="gate-card" role="region" aria-labelledby="gateTitle">
    <h1 class="gate-title" id="gateTitle">Masuk Dashboard Editor</h1>
    <p class="gate-sub">Area khusus pengelola studio. Masukkan kunci akses editor untuk melanjutkan.</p>
    <div id="gateErr" class="gate-err" role="alert">${escHtml(errorMsg)}</div>
    <form id="gateForm" autocomplete="off">
      <label class="gate-label" for="gateKey">Kunci Akses Editor</label>
      <div class="gate-input-wrap">
        <input id="gateKey" class="gate-input" type="password" required placeholder="Masukkan kunci editor..." autofocus>
        <button id="gateVis" class="gate-toggle" type="button" aria-label="Tampilkan atau sembunyikan kunci">Lihat</button>
      </div>
      <button id="gateSubmit" class="gate-btn" type="submit">Masuk ke Dashboard</button>
    </form>
  </main>
  <script>
    (function() {
      var input = document.getElementById('gateKey');
      var toggle = document.getElementById('gateVis');
      var form = document.getElementById('gateForm');
      var submit = document.getElementById('gateSubmit');
      var errEl = document.getElementById('gateErr');
      if (toggle && input) {
        toggle.onclick = function() {
          var isPwd = input.type === 'password';
          input.type = isPwd ? 'text' : 'password';
          toggle.textContent = isPwd ? 'Sembunyi' : 'Lihat';
        };
      }
      if (form) {
        form.onsubmit = async function(e) {
          e.preventDefault();
          var val = (input.value || '').trim();
          if (!val) return;
          submit.disabled = true;
          submit.textContent = 'Memverifikasi...';
          errEl.style.display = 'none';
          try {
            var res = await fetch('/api/editor/login', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', 'X-Studio-Req': '1' },
              body: JSON.stringify({ key: val })
            });
            var data = await res.json().catch(function() { return {}; });
            if (!res.ok) {
              throw new Error(data.message || 'Kunci editor tidak valid atau sudah diganti.');
            }
            window.location.reload();
          } catch (err) {
            errEl.textContent = err.message || 'Gagal memverifikasi kunci.';
            errEl.style.display = 'block';
            submit.disabled = false;
            submit.textContent = 'Masuk ke Dashboard';
          }
        };
      }
    })();
  </script>
</body>
</html>`;
}

function serveStaticFile(res, resolvedPath, method, isPrivate = false) {
  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon'
  };
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  const stat = fs.statSync(resolvedPath);
  const etag = `"st-${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  const isCodeAsset = ext === '.js' || ext === '.css';
  const cacheHeader = isPrivate
    ? 'private, no-store, no-cache, must-revalidate'
    : (ext === '.html' ? 'no-cache, no-store, must-revalidate' : (isCodeAsset ? 'public, no-cache, must-revalidate' : 'public, max-age=86400'));

  if (!isPrivate && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'ETag': etag, 'Cache-Control': cacheHeader });
    return res.end();
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'ETag': etag,
    'Cache-Control': cacheHeader
  });
  if (method === 'HEAD') return res.end();
  const stream = fs.createReadStream(resolvedPath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(404);
    res.end();
  });
  return stream.pipe(res);
}

function verifyClient(req, url) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(clientFailRateMap, ip, 20, 60000);
  if (!rl.allowed) {
    return {
      ok: false,
      error: 'Terlalu banyak percobaan tautan yang tidak valid. Silakan tunggu 1 menit lalu coba lagi.',
      status: 429
    };
  }

  const headerToken = req.headers['x-studio-token'];
  const queryToken = url.searchParams.get('k') || url.searchParams.get('token');
  const token = (headerToken || queryToken || '').trim();

  if (!token) {
    recordRateHit(clientFailRateMap, ip, 60000);
    return { ok: false, error: 'Token tidak disertakan.', status: 401 };
  }

  const galleries = getGalleries();
  const gallery = galleries.find(g => typeof g.token === 'string' && safeCompare(g.token, token));
  if (!gallery) {
    recordRateHit(clientFailRateMap, ip, 60000);
    return { ok: false, error: 'Token galeri tidak valid atau galeri tidak ditemukan.', status: 401 };
  }

  return { ok: true, gallery };
}

// Sanitize selection ids array
function sanitizeSelectedIds(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = [];
  for (const item of raw) {
    if (typeof item === 'string' && /^[A-Za-z0-9_-]{5,}$/.test(item.trim())) {
      valid.push(item.trim());
    }
  }
  return [...new Set(valid)];
}

// ==========================================
// 6. MAIN REQUEST DISPATCHER
// ==========================================
export function getBaseUrl(req) {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  if (process.env.BASE_URL) {
    return process.env.BASE_URL.replace(/\/+$/, '');
  }
  const fwdProto = req.headers['x-forwarded-proto'];
  const rawProto = (fwdProto ? fwdProto.split(',')[0].trim() : (req.socket?.encrypted ? 'https' : 'http')).toLowerCase();
  const proto = (rawProto === 'https' || rawProto === 'http') ? rawProto : 'http';

  const fwdHost = req.headers['x-forwarded-host'];
  const rawHost = (fwdHost ? fwdHost.split(',')[0].trim() : req.headers.host) || `localhost:${PORT}`;
  const validHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : (req.headers.host && /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(req.headers.host) ? req.headers.host : `localhost:${PORT}`);
  return `${proto}://${validHost}`;
}

function setSecurityHeaders(req, res, baseUrl) {
  const origin = req.headers.origin;
  const configuredOrigin = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : '';
  if (origin && (origin === baseUrl || (configuredOrigin && origin === configuredOrigin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, X-Studio-Token, X-Studio-Key, X-Studio-Req, X-WP-Nonce, X-HTTP-Method-Override');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://*.googleusercontent.com https://drive.google.com https://*.google.com; frame-src 'self' https://drive.google.com https://drive.usercontent.google.com; connect-src 'self' https://*.googleusercontent.com https://drive.google.com https://drive.usercontent.google.com https://*.google.com; object-src 'none'; base-uri 'self'"
  );
}

export async function handleRequest(req, res) {
  try {
    // Ensure storage exists (especially in Vercel serverless /tmp)
    initStorage();

    const baseUrl = getBaseUrl(req);
    setSecurityHeaders(req, res, baseUrl);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    let url;
    try {
      url = new URL(req.url, baseUrl);
    } catch {
      return sendError(res, 400, 'invalid_url', 'Format URL permintaan tidak valid.');
    }

    let isGateRewrite = false;
    let pathname = url.pathname;
    if (url.searchParams.has('__path')) {
      const sub = url.searchParams.get('__path').replace(/^\/+/, '');
      if (sub === '_gate' || sub.startsWith('_gate/')) {
        isGateRewrite = true;
        const stripped = sub.slice(5);
        pathname = stripped.startsWith('/') ? stripped : ('/' + stripped);
      } else {
        pathname = sub ? '/' + sub : '/';
      }
    } else if (req.headers['x-matched-path'] && !req.headers['x-matched-path'].includes('index')) {
      pathname = req.headers['x-matched-path'];
    }

    let method = req.method.toUpperCase();
    if (method === 'POST' && req.headers['x-http-method-override']) {
      method = req.headers['x-http-method-override'].toUpperCase();
    }

    // ----------------------------------------------------
    // 1. PRIVATE EDITOR GATE & STATIC ASSETS INTERCEPTOR
    // ----------------------------------------------------
    const isApiRoutePath = pathname === '/api' || pathname.startsWith('/api/');
    if ((method === 'GET' || method === 'HEAD') && !isApiRoutePath && (!url.searchParams.has('__path') || isGateRewrite)) {
      const pageParam = (url.searchParams.get('page') || '').toLowerCase();
      if (pathname === '/admin' || pathname.startsWith('/admin/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(method === 'HEAD' ? undefined : 'Not Found');
      }

      const lowerPath = pathname.toLowerCase();
      const isPrivateJs = lowerPath.endsWith('/js/studio-editor.js');
      const isPrivateCss = lowerPath.endsWith('/css/studio-editor.css');
      const isDirectEditorHtml = lowerPath === '/editor.html' || lowerPath.endsWith('/editor.html');

      if (isPrivateJs || isPrivateCss || isDirectEditorHtml) {
        if (!hasValidAdminCookie(req)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(method === 'HEAD' ? undefined : 'Not Found');
        }
        const targetName = isPrivateJs ? 'studio-editor.js' : (isPrivateCss ? 'studio-editor.css' : 'editor.html');
        const privPath = path.resolve(path.join(PRIVATE_EDITOR_DIR, targetName));
        if (fs.existsSync(privPath) && fs.statSync(privPath).isFile()) {
          return serveStaticFile(res, privPath, method, true);
        }
      }

      const isEditorRoute = (
        pathname === '/editor' ||
        pathname === '/studio/editor' ||
        pathname === '/wedding/editor' ||
        pageParam === 'editor' ||
        pageParam === 'studio-editor' ||
        pageParam === 'wedding-editor'
      );

      if (isEditorRoute) {
        const hasQueryKey = url.searchParams.has('key') || url.searchParams.has('editor_key');
        if (hasQueryKey) {
          const auth = verifyEditor(req, url, false, baseUrl);
          if (auth.ok) {
            const sessToken = createAdminSessionToken(auth.validKey);
            const cleanUrl = new URL(url.href);
            cleanUrl.searchParams.delete('key');
            cleanUrl.searchParams.delete('editor_key');
            cleanUrl.searchParams.delete('__path');
            res.writeHead(302, {
              'Location': cleanUrl.pathname + (cleanUrl.search || ''),
              'Set-Cookie': buildAdminCookieHeader(req, sessToken, 43200),
              'Cache-Control': 'no-store'
            });
            return res.end();
          }
          const gateHtml = renderEditorGateHtml(auth.error || 'Kunci editor tidak valid.');
          const buf = Buffer.from(gateHtml, 'utf8');
          res.writeHead(auth.status === 429 ? 429 : 401, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store',
            'X-Robots-Tag': 'noindex, nofollow'
          });
          return res.end(method === 'HEAD' ? undefined : buf);
        }

        if (hasValidAdminCookie(req)) {
          const editorHtmlPath = path.resolve(path.join(PRIVATE_EDITOR_DIR, 'editor.html'));
          if (fs.existsSync(editorHtmlPath) && fs.statSync(editorHtmlPath).isFile()) {
            return serveStaticFile(res, editorHtmlPath, method, true);
          }
        }

        const gateHtml = renderEditorGateHtml('');
        const buf = Buffer.from(gateHtml, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Robots-Tag': 'noindex, nofollow'
        });
        return res.end(method === 'HEAD' ? undefined : buf);
      }

      if (!isGateRewrite) {
        let relativeAssetPath = null;
        const cssIdx = pathname.indexOf('/css/');
        const jsIdx = pathname.indexOf('/js/');
        if (cssIdx !== -1) {
          relativeAssetPath = pathname.slice(cssIdx + 1);
        } else if (jsIdx !== -1) {
          relativeAssetPath = pathname.slice(jsIdx + 1);
        }

        let filePath = '';
        if (relativeAssetPath) {
          filePath = path.join(PUBLIC_DIR, relativeAssetPath);
        } else if (pathname === '/' || pathname === '/client' || pathname === '/studio/client' || pathname === '/wedding/client' || pageParam === 'client' || pageParam === 'wedding-client') {
          filePath = path.join(PUBLIC_DIR, 'client.html');
        } else {
          filePath = path.join(PUBLIC_DIR, pathname.replace(/^\/+/, ''));
        }

        const publicRoot = path.resolve(PUBLIC_DIR);
        const resolvedPath = path.resolve(filePath);
        if ((resolvedPath === publicRoot || resolvedPath.startsWith(publicRoot + path.sep)) && fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
          return serveStaticFile(res, resolvedPath, method, false);
        }
      }
    }

    // Standardize /api prefix
    let apiPath = pathname;
    if (apiPath.startsWith('/api')) {
      apiPath = apiPath.slice(4);
    }
    if (!apiPath.startsWith('/')) {
      apiPath = '/' + apiPath;
    }

    // Force fresh cloud read before mutations on serverless
    const isMutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    await ensureStorageReady(IS_VERCEL && isMutating);

    // ----------------------------------------------------
    // HEALTH & DIAGNOSTICS PUBLIC ENDPOINT
    // ----------------------------------------------------
    if (apiPath === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        appName: 'bcsolutions-drive-photo-picker',
        nodeVersion: process.version,
        isVercel: IS_VERCEL,
        storage: getStorageStatus(),
        timestamp: getCurrentTimestamp()
      });
    }

    // ----------------------------------------------------
    // ROUTE: Thumbnail Proxy (/api/thumb or /thumb or ?studio_thumb=)
    // ----------------------------------------------------
    if (apiPath === '/thumb' || url.searchParams.has('studio_thumb')) {
      return handleThumbRequest(req, res, url);
    }

  // ----------------------------------------------------
  // CLIENT API ROUTES
  // ----------------------------------------------------

  // GET /api/client/gallery
  if (apiPath === '/client/gallery' && method === 'GET') {
    const auth = verifyClient(req, url);
    if (!auth.ok) return sendError(res, auth.status, 'unauthorized', auth.error);

    const g = auth.gallery;
    const settings = getSettings();
    const ids = sanitizeSelectedIds(g.selected_ids || []);
    const category = g.category === 'wedding' ? 'wedding' : 'studio';

    return sendJson(res, 200, {
      title: g.title,
      category,
      maxSelect: category === 'wedding' ? 0 : Number(g.max_select || 0),
      allowDownload: resolveAllowClientDownload(g),
      status: g.status,
      selectedIds: ids,
      selectedMeta: sanitizeClientSelectedMeta(g.selected_meta),
      note: g.note || '',
      submittedAt: g.submitted_at || null,
      hasResult: Boolean(g.result_folder_id),
      editorWa: settings.whatsapp || ''
    });
  }

  // GET /api/client/photos
  if (apiPath === '/client/photos' && method === 'GET') {
    const auth = verifyClient(req, url);
    if (!auth.ok) return sendError(res, auth.status, 'unauthorized', auth.error);

    const g = auth.gallery;
    const canDownload = resolveAllowClientDownload(g);
    try {
      const files = await getFileIndex(g.source_folder_id, false);
      const cache = getFilesCache();
      const syncMeta = cache[g.source_folder_id] || {};
      const syncedAt = syncMeta.synced_at || '';
      const etag = `W/"st-p-${crypto.createHash('md5').update(`${g.id}|${g.source_folder_id}|${files.length}|${syncedAt}|${canDownload ? 1 : 0}`).digest('hex')}"`;

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'ETag': etag });
        return res.end();
      }

      const formatted = files.map(p => formatClientPhotoItem(p, false, String(g.id), canDownload));
      res.setHeader('ETag', etag);
      return sendJson(res, 200, formatted);
    } catch (err) {
      if (err.code === 'folder_deleted' || err.status === 410) {
        return sendError(res, 410, 'folder_deleted', 'Folder Google Drive untuk sesi foto ini telah terhapus atau tidak lagi tersedia di Google Drive.');
      }
      if (err.code === 'folder_private' || err.status === 403) {
        return sendError(res, 403, 'folder_private', 'Folder Google Drive untuk sesi foto ini bersifat privat. Hubungi studio untuk membuka akses folder.');
      }
      return sendError(res, 503, 'drive_unavailable', err.message || 'Daftar foto belum bisa dimuat dari Google Drive.');
    }
  }

  // GET /api/client/result
  if (apiPath === '/client/result' && method === 'GET') {
    const auth = verifyClient(req, url);
    if (!auth.ok) return sendError(res, auth.status, 'unauthorized', auth.error);

    const g = auth.gallery;
    if (!g.result_folder_id) {
      return sendError(res, 404, 'no_result', 'Folder hasil edit belum tersedia');
    }

    try {
      const files = await getFileIndex(g.result_folder_id, false);
      const cache = getFilesCache();
      const syncMeta = cache[g.result_folder_id] || {};
      const syncedAt = syncMeta.synced_at || '';
      const etag = `W/"st-r-${crypto.createHash('md5').update(`${g.id}|${g.result_folder_id}|${files.length}|${syncedAt}`).digest('hex')}"`;

      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'ETag': etag });
        return res.end();
      }

      const formatted = files.map(p => formatClientPhotoItem(p, false, String(g.id), true));
      res.setHeader('ETag', etag);
      return sendJson(res, 200, {
        files: formatted
      });
    } catch (err) {
      if (err.code === 'folder_deleted' || err.status === 410) {
        return sendError(res, 410, 'folder_deleted', 'Folder hasil edit di Google Drive telah terhapus atau tidak lagi tersedia.');
      }
      if (err.code === 'folder_private' || err.status === 403) {
        return sendError(res, 403, 'folder_private', 'Folder hasil edit di Google Drive bersifat privat. Hubungi studio untuk membuka akses folder.');
      }
      return sendError(res, 503, 'drive_unavailable', err.message || 'Daftar foto hasil edit belum bisa dimuat.');
    }
  }

  // POST / PUT /api/client/selection
  if (apiPath === '/client/selection' && (method === 'POST' || method === 'PUT')) {
    const auth = verifyClient(req, url);
    if (!auth.ok) return sendError(res, auth.status, 'unauthorized', auth.error);

    const g = auth.gallery;
    if (g.status === 'submitted') {
      return sendError(res, 409, 'locked', 'Pilihan sudah dikunci');
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      return sendError(res, 400, 'invalid_json', 'Format request body tidak valid');
    }

    const galleries = getGalleries();
    const target = galleries.find(x => x.id === g.id);
    if (!target) return sendError(res, 404, 'not_found', 'Galeri tidak ditemukan');

    const newStatus = target.status === 'reopened' ? 'reopened' : 'draft';
    target.status = newStatus;
    target.updated_at = getCurrentTimestamp();

    let finalIds = Array.isArray(target.selected_ids) ? target.selected_ids : [];

    if (body.ids !== undefined) {
      const rawIds = sanitizeSelectedIds(body.ids);
      const isWedding = target.category === 'wedding';
      const maxSelect = isWedding ? 0 : Number(target.max_select || 0);
      if (maxSelect > 0 && rawIds.length > maxSelect) {
        return sendError(res, 422, 'limit', `Maksimal pilihan adalah ${maxSelect} foto.`);
      }

      // Snapshot names
      let files = [];
      try {
        files = await getFileIndex(target.source_folder_id);
      } catch {}
      const oldMeta = (target.selected_meta && typeof target.selected_meta === 'object' && !Array.isArray(target.selected_meta)) ? target.selected_meta : {};
      const meta = { ...oldMeta };
      for (const sid of rawIds) {
        const file = files.find(f => f.id === sid);
        if (file && file.name) {
          meta[sid] = file.name;
        }
      }

      finalIds = rawIds;
      target.selected_ids = finalIds;
      target.selected_meta = meta;
      target.selected_count = finalIds.length;
    }

    if (body.note !== undefined) {
      target.note = String(body.note).slice(0, 5000);
    }

    await saveSingleGallery(target);
    return sendJson(res, 200, {
      ok: true,
      selectedIds: finalIds,
      status: newStatus
    });
  }

  // POST /api/client/submit
  if (apiPath === '/client/submit' && method === 'POST') {
    const auth = verifyClient(req, url);
    if (!auth.ok) return sendError(res, auth.status, 'unauthorized', auth.error);

    const g = auth.gallery;
    if (g.status === 'submitted') {
      return sendError(res, 409, 'locked', 'Pilihan sudah dikunci');
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      body = {};
    }

    const galleries = getGalleries();
    const target = galleries.find(x => String(x.id) === String(g.id));
    if (!target) return sendError(res, 404, 'not_found', 'Galeri tidak ditemukan');

    const rawIds = body.ids !== undefined
      ? sanitizeSelectedIds(body.ids)
      : sanitizeSelectedIds(target.selected_ids || []);

    if (rawIds.length === 0) {
      return sendError(res, 422, 'empty_selection', 'Pilih minimal 1 foto sebelum mengirim.');
    }

    const isWedding = target.category === 'wedding';
    const maxSelect = isWedding ? 0 : Number(target.max_select || 0);
    if (maxSelect > 0 && rawIds.length > maxSelect) {
      return sendError(res, 422, 'limit', `Maksimal pilihan adalah ${maxSelect} foto.`);
    }

    let files = [];
    try {
      files = await getFileIndex(target.source_folder_id);
    } catch {}
    const oldMeta = (target.selected_meta && typeof target.selected_meta === 'object' && !Array.isArray(target.selected_meta)) ? target.selected_meta : {};
    const meta = { ...oldMeta };
    for (const sid of rawIds) {
      const file = files.find(f => f.id === sid);
      if (file && file.name) {
        meta[sid] = file.name;
      }
    }

    if (body.note !== undefined) {
      target.note = String(body.note).slice(0, 5000);
    }

    const submittedAt = getCurrentTimestamp();
    target.selected_ids = rawIds;
    target.selected_meta = meta;
    target.selected_count = rawIds.length;
    target.status = 'submitted';
    target.submitted_at = submittedAt;
    target.updated_at = submittedAt;

    await saveSingleGallery(target);
    return sendJson(res, 200, {
      ok: true,
      submittedAt,
      selectedIds: rawIds
    });
  }

  // POST /api/editor/login (Issues HttpOnly Admin Session Cookie)
  if (apiPath === '/editor/login' && method === 'POST') {
    const ip = getClientIp(req);
    const rl = checkRateLimit(authFailRateMap, ip, 10, 60000);
    if (!rl.allowed) {
      return sendError(res, 429, 'rate_limited', 'Terlalu banyak percobaan masuk yang gagal. Silakan tunggu 1 menit lalu coba lagi.');
    }

    let body = {};
    try { body = await readJsonBody(req); } catch {}
    const passedKey = String(body.key || '').trim();
    const settings = getSettings();
    const validKey = (settings.editor_key || DEFAULT_EDITOR_KEY || '').trim();

    if (passedKey && validKey && safeCompare(passedKey, validKey)) {
      const sessToken = createAdminSessionToken(validKey);
      res.setHeader('Set-Cookie', buildAdminCookieHeader(req, sessToken, 43200));
      return sendJson(res, 200, { ok: true });
    }

    recordRateHit(authFailRateMap, ip, 60000);
    return sendError(res, 401, 'unauthorized', 'Kunci editor tidak valid atau sudah diganti.');
  }

  // POST /api/editor/logout (Clears HttpOnly Admin Session Cookie)
  if (apiPath === '/editor/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', buildAdminCookieHeader(req, '', 0));
    return sendJson(res, 200, { ok: true });
  }

  // ----------------------------------------------------
  // EDITOR API ROUTES (ALL REQUIRE AUTHENTICATION)
  // ----------------------------------------------------
  if (apiPath.startsWith('/editor/') || apiPath === '/editor') {
    const isMutation = method !== 'GET' && method !== 'HEAD';
    const auth = verifyEditor(req, url, isMutation, baseUrl);
    if (!auth.ok) {
      return sendError(res, auth.status || 401, auth.code || 'unauthorized', auth.error);
    }
  }

  // GET /api/editor/session (Verify Editor Key / Session)
  if (apiPath === '/editor/session' && method === 'GET') {
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/editor/key
  if (apiPath === '/editor/key' && method === 'GET') {
    const settings = getSettings();
    const key = settings.editor_key || DEFAULT_EDITOR_KEY;
    return sendJson(res, 200, {
      key,
      url: `${baseUrl}/editor?key=${encodeURIComponent(key)}`
    });
  }

  // POST /api/editor/key/rotate
  if (apiPath === '/editor/key/rotate' && method === 'POST') {
    const newKey = generateRandomToken(40);
    const settings = getSettings();
    settings.editor_key = newKey;
    await saveSettings(settings);

    const newSessToken = createAdminSessionToken(newKey);
    res.setHeader('Set-Cookie', buildAdminCookieHeader(req, newSessToken, 43200));

    return sendJson(res, 200, {
      key: newKey,
      url: `${baseUrl}/editor?key=${encodeURIComponent(newKey)}`
    });
  }

  // GET /api/editor/diagnostics
  if (apiPath === '/editor/diagnostics' && method === 'GET') {
    const folderId = (url.searchParams.get('folder_id') || '').trim();
    const galleries = getGalleries();
    const targetFolder = folderId || (galleries[0]?.source_folder_id || '');
    let listTest = null;
    let getTest = null;

    if (GOOGLE_API_KEY && targetFolder) {
      const t0 = Date.now();
      try {
        const testUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${targetFolder}' in parents and mimeType contains 'image/' and trashed=false`)}&pageSize=10&fields=nextPageToken,files(id,name,mimeType)&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
        const testResp = await fetch(testUrl);
        const dur = Date.now() - t0;
        const testBody = await testResp.json();
        listTest = {
          httpStatus: testResp.status,
          errorStatus: testBody?.error?.status || null,
          errorReason: testBody?.error?.errors?.[0]?.reason || null,
          errorMessage: testBody?.error?.message || null,
          durationMs: dur,
          fileCount: (testBody.files || []).length,
          hasMorePages: Boolean(testBody.nextPageToken)
        };

        if (testBody.files && testBody.files.length > 0) {
          const sampleFile = testBody.files[0];
          const tg0 = Date.now();
          try {
            const getUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sampleFile.id)}?fields=id,name,mimeType,thumbnailLink&supportsAllDrives=true&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
            const getResp = await fetch(getUrl);
            const getDur = Date.now() - tg0;
            const getBody = await getResp.json();
            getTest = {
              fileId: sampleFile.id,
              name: getBody?.name || sampleFile.name,
              mimeType: getBody?.mimeType || sampleFile.mimeType,
              httpStatus: getResp.status,
              errorStatus: getBody?.error?.status || null,
              errorReason: getBody?.error?.errors?.[0]?.reason || null,
              errorMessage: getBody?.error?.message || null,
              durationMs: getDur
            };
          } catch (getErr) {
            getTest = {
              fileId: sampleFile.id,
              name: sampleFile.name,
              mimeType: sampleFile.mimeType,
              httpStatus: 0,
              errorStatus: 'NETWORK_ERROR',
              errorMessage: getErr.message,
              durationMs: Date.now() - tg0
            };
          }
        }
      } catch (err) {
        listTest = {
          httpStatus: 0,
          errorStatus: 'NETWORK_ERROR',
          errorMessage: err.message,
          durationMs: Date.now() - t0,
          fileCount: 0
        };
      }
    }

    let cacheFiles = 0;
    let cacheBytes = 0;
    try {
      if (fs.existsSync(CACHE_DIR)) {
        const files = fs.readdirSync(CACHE_DIR);
        for (const f of files) {
          if (f.endsWith('.jpg')) {
            cacheFiles++;
            cacheBytes += fs.statSync(path.join(CACHE_DIR, f)).size;
          }
        }
      }
    } catch {}

    return sendJson(res, 200, {
      keyDefined: Boolean(GOOGLE_API_KEY),
      testedFolderId: targetFolder,
      filesListTest: listTest,
      filesGetTest: getTest,
      storage: getStorageStatus(),
      environment: {
        nodeVersion: process.version,
        isVercel: IS_VERCEL,
        cacheFileCount: cacheFiles,
        cacheSizeMb: Number((cacheBytes / (1024 * 1024)).toFixed(2))
      }
    });
  }

  // GET /api/editor/settings
  if (apiPath === '/editor/settings' && method === 'GET') {
    const settings = getSettings();
    return sendJson(res, 200, { whatsapp: settings.whatsapp || '' });
  }

  // PATCH / POST /api/editor/settings
  if (apiPath === '/editor/settings' && (method === 'PATCH' || method === 'POST')) {
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    const wa = String(body.whatsapp || '').replace(/[^0-9]/g, '');
    const settings = getSettings();
    settings.whatsapp = wa;
    await saveSettings(settings);
    return sendJson(res, 200, { ok: true, whatsapp: wa });
  }

  // GET /api/editor/data/export (Unduh backup JSON)
  if (apiPath === '/editor/data/export' && method === 'GET') {
    try {
      const data = await exportAllData();
      const filename = `bc-studio-backup-${new Date().toISOString().slice(0, 10)}.json`;
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return sendJson(res, 200, data);
    } catch (err) {
      return sendError(res, 500, 'export_error', err.message);
    }
  }

  // POST /api/editor/data/import (Impor data JSON: Upsert atau Replace All)
  if (apiPath === '/editor/data/import' && method === 'POST') {
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendError(res, 400, 'invalid_body', err.message || 'Payload JSON tidak valid');
    }

    const payloadData = body.data !== undefined ? body.data : body;
    const options = {
      mode: body.mode || 'upsert',
      overwriteEditorKey: Boolean(body.overwrite_editor_key || body.overwriteEditorKey)
    };

    try {
      const result = await importAllData(payloadData, options);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendError(res, 400, 'import_error', err.message || 'Gagal memproses impor data');
    }
  }

  // POST /api/editor/drive/resolve
  if (apiPath === '/editor/drive/resolve' && method === 'POST') {
    const ip = getClientIp(req);
    const rl = checkRateLimit(resolveRateMap, ip, 30, 60000);
    if (!rl.allowed) {
      return sendError(res, 429, 'rate_limited', 'Terlalu banyak permintaan pengecekan folder. Silakan tunggu sebentar.');
    }
    recordRateHit(resolveRateMap, ip, 60000);

    let body = {};
    try { body = await readJsonBody(req); } catch {}
    const input = body.input || body.folder_id || url.searchParams.get('input');
    try {
      const resolved = await resolveDriveFolder(input);
      return sendJson(res, 200, resolved);
    } catch (err) {
      return sendError(res, err.status || 400, 'resolve_error', err.message);
    }
  }

  // GET /api/editor/galleries
  if (apiPath === '/editor/galleries' && method === 'GET') {
    const requestedCategory = (url.searchParams.get('category') || '').trim().toLowerCase();
    const galleries = getGalleries();
    const filtered = requestedCategory
      ? galleries.filter(g => (g.category || 'studio') === requestedCategory)
      : galleries;

    const result = filtered.map(g => {
      const category = g.category === 'wedding' ? 'wedding' : 'studio';
      return {
        id: Number(g.id),
        category,
        title: g.title,
        token: g.token,
        source_folder_id: g.source_folder_id,
        result_folder_id: g.result_folder_id || '',
        max_select: category === 'wedding' ? 0 : Number(g.max_select || 0),
        allow_client_download: resolveAllowClientDownload(g),
        status: g.status,
        selected_count: Number(g.selected_count || (Array.isArray(g.selected_ids) ? g.selected_ids.length : 0)),
        updated_at: g.updated_at || g.created_at,
        link: `${baseUrl}/${category}/client?k=${g.token}`
      };
    }).sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());

    return sendJson(res, 200, result);
  }

  // POST /api/editor/galleries
  if (apiPath === '/editor/galleries' && method === 'POST') {
    let body = {};
    try { body = await readJsonBody(req); } catch {}

    const title = (body.title || '').trim();
    const folderId = (body.folder_id || body.source_folder_id || '').trim();
    const resultFolderId = (body.result_folder_id || '').trim();
    const rawCategory = (body.category || '').trim().toLowerCase();
    const category = rawCategory === 'wedding' ? 'wedding' : 'studio';
    const maxSelect = category === 'wedding' ? 0 : Math.max(0, parseInt(body.max_select, 10) || 0);
    const allowDownload = typeof body.allow_client_download === 'boolean'
      ? body.allow_client_download
      : (category === 'wedding');

    if (!title) return sendError(res, 400, 'invalid_title', 'Nama klien/galeri wajib diisi');
    if (!/^[A-Za-z0-9_-]{10,}$/.test(folderId)) {
      return sendError(res, 400, 'invalid_folder', 'ID Folder sumber tidak valid');
    }
    if (resultFolderId && !/^[A-Za-z0-9_-]{10,}$/.test(resultFolderId)) {
      return sendError(res, 400, 'invalid_result_folder', 'ID Folder hasil edit tidak valid');
    }

    const galleries = getGalleries();
    if (!body.allow_duplicate_folder && !String(folderId).startsWith('demo')) {
      const conflict = galleries.find(g =>
        g.source_folder_id === folderId ||
        g.result_folder_id === folderId ||
        (resultFolderId && (g.source_folder_id === resultFolderId || g.result_folder_id === resultFolderId))
      );
      if (conflict) {
        return sendError(
          res,
          409,
          'folder_in_use',
          `Folder Google Drive ini sudah digunakan oleh galeri "${conflict.title}". Gunakan folder terpisah agar berkas antar klien tidak bercampur.`
        );
      }
    }

    const maxId = galleries.reduce((acc, cur) => Math.max(acc, Number(cur.id) || 0), 0);
    const newId = maxId + 1;
    const token = generateRandomToken(32);
    const now = getCurrentTimestamp();

    const newGallery = {
      id: newId,
      category,
      token,
      title,
      source_folder_id: folderId,
      result_folder_id: resultFolderId,
      max_select: maxSelect,
      status: 'unstarted',
      selected_ids: [],
      selected_meta: { __allow_dl: allowDownload },
      selected_count: 0,
      note: '',
      created_at: now,
      updated_at: now,
      submitted_at: null,
      reopened_at: null
    };

    galleries.push(newGallery);
    await saveSingleGallery(newGallery);

    // Warm-up cache in background
    getFileIndex(folderId).catch(() => {});
    prefetchThumbs(folderId).catch(() => {});
    if (resultFolderId) {
      getFileIndex(resultFolderId).catch(() => {});
      prefetchThumbs(resultFolderId).catch(() => {});
    }

    return sendJson(res, 200, { ok: true, id: newId, category, allow_client_download: allowDownload, link: `${baseUrl}/${category}/client?k=${token}` });
  }

  // Dynamic /api/editor/galleries/:id routes
  const galleryMatch = apiPath.match(/^\/editor\/galleries\/(\d+)(?:\/(.*))?$/);
  if (galleryMatch) {
    const galleryId = parseInt(galleryMatch[1], 10);
    const subAction = galleryMatch[2] || '';

    const galleries = getGalleries();
    const gallery = galleries.find(g => g.id === galleryId);
    if (!gallery) {
      return sendError(res, 404, 'not_found', 'Galeri tidak ditemukan');
    }

    // POST /api/editor/galleries/:id/reopen
    if (subAction === 'reopen' && method === 'POST') {
      if (gallery.status !== 'submitted') {
        return sendError(res, 409, 'invalid_status', 'Hanya galeri berstatus Terkirim yang dapat dibuka kembali.');
      }
      const now = getCurrentTimestamp();
      gallery.status = 'reopened';
      gallery.reopened_at = now;
      gallery.updated_at = now;
      await saveSingleGallery(gallery);
      return sendJson(res, 200, { ok: true });
    }

    // POST /api/editor/galleries/:id/regenerate-token
    if (subAction === 'regenerate-token' && method === 'POST') {
      const newToken = generateRandomToken(32);
      gallery.token = newToken;
      gallery.updated_at = getCurrentTimestamp();
      await saveSingleGallery(gallery);
      const cat = gallery.category === 'wedding' ? 'wedding' : 'studio';
      return sendJson(res, 200, { link: `${baseUrl}/${cat}/client?k=${newToken}` });
    }

    // POST /api/editor/galleries/:id/resync
    if (subAction === 'resync' && method === 'POST') {
      try {
        const detail = await buildEditorGalleryDetail(gallery, true, baseUrl);
        return sendJson(res, 200, detail);
      } catch (err) {
        if (err.code === 'folder_deleted' || err.status === 410) {
          return sendError(res, 410, 'folder_deleted', 'Folder Google Drive untuk galeri ini telah terhapus atau tidak lagi tersedia di Google Drive.');
        }
        if (err.code === 'folder_private' || err.status === 403) {
          return sendError(res, 403, 'folder_private', 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".');
        }
        return sendError(res, 500, 'resync_error', err.message);
      }
    }

    // POST /api/editor/galleries/:id/warm-thumbs
    if (subAction === 'warm-thumbs' && method === 'POST') {
      const stats = await prefetchThumbs(gallery.source_folder_id, 48);
      return sendJson(res, 200, stats);
    }

    // GET /api/editor/galleries/:id/all-photos
    if (subAction === 'all-photos' && method === 'GET') {
      try {
        const files = await getFileIndex(gallery.source_folder_id, false);
        const formatted = files.map(p => formatClientPhotoItem(p, false, 'ed', true));
        const selectedIds = Array.isArray(gallery.selected_ids) ? gallery.selected_ids : [];
        const category = gallery.category === 'wedding' ? 'wedding' : 'studio';
        return sendJson(res, 200, {
          id: gallery.id,
          category,
          title: gallery.title,
          maxSelect: category === 'wedding' ? 0 : Number(gallery.max_select || 0),
          allow_client_download: resolveAllowClientDownload(gallery),
          status: gallery.status,
          selectedIds,
          photos: formatted
        });
      } catch (err) {
        if (err.code === 'folder_deleted' || err.status === 410) {
          return sendError(res, 410, 'folder_deleted', 'Folder Google Drive untuk galeri ini telah terhapus atau tidak lagi tersedia di Google Drive.');
        }
        if (err.code === 'folder_private' || err.status === 403) {
          return sendError(res, 403, 'folder_private', 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".');
        }
        return sendError(res, 500, 'photos_error', err.message || 'Gagal memuat foto dari Google Drive.');
      }
    }

    // POST /api/editor/galleries/:id/select (Editor Manual Selection)
    if (subAction === 'select' && method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch {}

      const rawIds = sanitizeSelectedIds(body.ids || []);
      const isWedding = gallery.category === 'wedding';
      const maxSelect = isWedding ? 0 : Number(gallery.max_select || 0);

      if (maxSelect > 0 && rawIds.length > maxSelect) {
        return sendError(res, 422, 'limit', `Maksimal pilihan adalah ${maxSelect} foto.`);
      }

      let files = [];
      try {
        files = await getFileIndex(gallery.source_folder_id, false);
      } catch {}

      const oldMeta = (gallery.selected_meta && typeof gallery.selected_meta === 'object' && !Array.isArray(gallery.selected_meta)) ? gallery.selected_meta : {};
      const meta = {};
      if (typeof oldMeta.__allow_dl === 'boolean') meta.__allow_dl = oldMeta.__allow_dl;
      for (const sid of rawIds) {
        const file = files.find(f => f.id === sid);
        if (file && file.name) {
          meta[sid] = file.name;
        } else if (oldMeta[sid]) {
          meta[sid] = oldMeta[sid];
        }
      }

      const now = getCurrentTimestamp();
      gallery.selected_ids = rawIds;
      gallery.selected_meta = meta;
      gallery.selected_count = rawIds.length;
      gallery.status = 'submitted';
      gallery.submitted_at = gallery.submitted_at || now;
      gallery.updated_at = now;

      await saveSingleGallery(gallery);
      return sendJson(res, 200, {
        ok: true,
        count: rawIds.length,
        status: gallery.status
      });
    }

    // POST /api/editor/galleries/:id/clean-missing
    if (subAction === 'clean-missing' && method === 'POST') {
      let files = [];
      try {
        files = await getFileIndex(gallery.source_folder_id, true);
      } catch (err) {
        if (err.code === 'folder_deleted' || err.status === 410) {
          return sendError(res, 410, 'folder_deleted', 'Folder Google Drive telah terhapus sehingga daftar berkas tidak bisa diverifikasi.');
        }
        return sendError(res, 503, 'drive_unavailable', 'Gagal memverifikasi berkas dari Google Drive. Coba lagi sebentar.');
      }
      const fileMap = new Set(files.map(f => f.id));
      let currentIds = Array.isArray(gallery.selected_ids) ? gallery.selected_ids : [];
      if (typeof currentIds === 'string') {
        try { currentIds = JSON.parse(currentIds); } catch { currentIds = []; }
      }
      const survivingIds = currentIds.filter(id => fileMap.has(id));
      const removedCount = currentIds.length - survivingIds.length;

      const meta = (gallery.selected_meta && typeof gallery.selected_meta === 'object' && !Array.isArray(gallery.selected_meta))
        ? { ...gallery.selected_meta }
        : {};
      for (const id of currentIds) {
        if (!fileMap.has(id)) {
          delete meta[id];
        }
      }

      gallery.selected_ids = survivingIds;
      gallery.selected_meta = meta;
      gallery.selected_count = survivingIds.length;
      gallery.updated_at = getCurrentTimestamp();
      await saveSingleGallery(gallery);

      return sendJson(res, 200, {
        ok: true,
        removedCount,
        remainingCount: survivingIds.length
      });
    }

    // DELETE /api/editor/galleries/:id or POST .../delete
    if ((method === 'DELETE' && !subAction) || subAction === 'delete') {
      await deleteGalleryById(galleryId);
      return sendJson(res, 200, { ok: true });
    }

    // GET /api/editor/galleries/:id
    if (!subAction && method === 'GET') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      try {
        const detail = await buildEditorGalleryDetail(gallery, forceRefresh, baseUrl);
        return sendJson(res, 200, detail);
      } catch (err) {
        console.error(`[Error GET /editor/galleries/${galleryId}]:`, err);
        if (err.code === 'folder_deleted' || err.status === 410) {
          return sendError(res, 410, 'folder_deleted', 'Folder Google Drive untuk galeri ini telah terhapus atau tidak lagi tersedia di Google Drive.');
        }
        if (err.code === 'folder_private' || err.status === 403) {
          return sendError(res, 403, 'folder_private', 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".');
        }
        return sendError(res, 500, 'detail_error', 'Gagal memuat berkas galeri dari Google Drive. Silakan coba lagi.');
      }
    }

    // PATCH / POST /api/editor/galleries/:id (Update Gallery)
    if (!subAction && (method === 'PATCH' || method === 'POST')) {
      let body = {};
      try { body = await readJsonBody(req); } catch {}

      const nextSourceFolder = body.source_folder_id !== undefined ? (body.source_folder_id || '').trim() : gallery.source_folder_id;
      const nextResultFolder = body.result_folder_id !== undefined ? (body.result_folder_id || '').trim() : (gallery.result_folder_id || '');

      if (body.source_folder_id !== undefined && !/^[A-Za-z0-9_-]{10,}$/.test(nextSourceFolder)) {
        return sendError(res, 400, 'invalid_folder', 'ID Folder sumber tidak valid');
      }
      if (body.result_folder_id !== undefined && nextResultFolder && !/^[A-Za-z0-9_-]{10,}$/.test(nextResultFolder)) {
        return sendError(res, 400, 'invalid_result_folder', 'ID Folder hasil edit tidak valid');
      }

      if (!body.allow_duplicate_folder && !String(nextSourceFolder).startsWith('demo')) {
        const conflict = galleries.find(g => g.id !== galleryId && (
          g.source_folder_id === nextSourceFolder ||
          g.result_folder_id === nextSourceFolder ||
          (nextResultFolder && (g.source_folder_id === nextResultFolder || g.result_folder_id === nextResultFolder))
        ));
        if (conflict) {
          return sendError(
            res,
            409,
            'folder_in_use',
            `Folder Google Drive ini sudah digunakan oleh galeri "${conflict.title}". Gunakan folder terpisah agar berkas antar klien tidak bercampur.`
          );
        }
      }

      if (body.title !== undefined) {
        gallery.title = (body.title || '').trim();
      }
      if (body.category !== undefined) {
        const cat = (body.category || '').trim().toLowerCase();
        gallery.category = cat === 'wedding' ? 'wedding' : 'studio';
        if (gallery.category === 'wedding') {
          gallery.max_select = 0;
        }
      }
      if (body.max_select !== undefined) {
        gallery.max_select = gallery.category === 'wedding' ? 0 : Math.max(0, parseInt(body.max_select, 10) || 0);
      }
      if (body.result_folder_id !== undefined) {
        gallery.result_folder_id = nextResultFolder;
      }
      if (body.source_folder_id !== undefined && nextSourceFolder !== gallery.source_folder_id) {
        const hadAllowDl = gallery.selected_meta && typeof gallery.selected_meta.__allow_dl === 'boolean'
          ? gallery.selected_meta.__allow_dl
          : undefined;
        gallery.source_folder_id = nextSourceFolder;
        gallery.selected_ids = [];
        gallery.selected_meta = hadAllowDl !== undefined ? { __allow_dl: hadAllowDl } : {};
        gallery.selected_count = 0;
        gallery.status = 'draft';
        getFileIndex(nextSourceFolder, true).catch(() => {});
      }
      if (typeof body.allow_client_download === 'boolean') {
        setGalleryAllowDownloadMeta(gallery, body.allow_client_download);
      }

      gallery.updated_at = getCurrentTimestamp();
      await saveSingleGallery(gallery);
      return sendJson(res, 200, { ok: true, allow_client_download: resolveAllowClientDownload(gallery) });
    }
  }

  // Not found
  return sendError(res, 404, 'not_found', 'Halaman atau endpoint tidak ditemukan');
  } catch (err) {
    console.error('[Server Error]:', err);
    if (!res.headersSent) {
      return sendError(res, 500, 'internal_server_error', 'Terjadi kesalahan pada server. Silakan coba beberapa saat lagi.');
    }
    try { res.end(); } catch {}
  }
}

// ==========================================
// 7. BOOTSTRAP & EXPORTS
// ==========================================
if (!IS_VERCEL && process.argv[1] && process.argv[1].endsWith('server.js')) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, () => {
    console.log(`[Studio] Server running at http://localhost:${PORT}`);
    console.log(`[Studio] Client: http://localhost:${PORT}/client`);
    console.log(`[Studio] Editor: http://localhost:${PORT}/editor`);
    console.log(`[Studio] Google Drive API Key: ${GOOGLE_API_KEY ? 'Configured ✓' : 'Demo Mode (Not Set)'}`);
  });
}

export default async function handler(req, res) {
  try {
    return await handleRequest(req, res);
  } catch (err) {
    console.error('[Vercel Server Error]:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'internal_server_error', message: err.message || 'Internal Server Error' }));
    }
  }
}

