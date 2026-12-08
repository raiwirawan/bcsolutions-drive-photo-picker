/* studio-core.js */
(function() {
  window.StudioApp = window.StudioApp || {};

  let toastTimer = null;
  const openDialogStack = [];
  const dialogHooks = new Map();

  const esc = (str) => {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, (s) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[s]));
  };

  const isTechnicalError = (msg) => {
    if (!msg || typeof msg !== 'string') return false;
    const s = msg.trim().toLowerCase();
    if (!s) return false;
    return (
      /is not defined|cannot read propert|is not a function|syntaxerror|referenceerror|typeerror|rangeerror/i.test(s) ||
      /unexpected token|object\.<anonymous>|\bat\s+\w+|\.js:\d+|uncaught\b/i.test(s) ||
      /econnrefused|etimedout|enotfound|eai_again|sqlstate|er_bad_table|er_no_such_table|mysql/i.test(s) ||
      /detail_error|export_error|import_error|resync_error|photos_error|internal_server_error/i.test(s)
    );
  };

  const getFriendlyError = (err, fallback = 'Terjadi kendala pada sistem. Silakan coba beberapa saat lagi.') => {
    if (!err) return fallback;

    const code = typeof err === 'object' ? String(err.code || '').toLowerCase() : '';
    const status = typeof err === 'object' ? Number(err.status || 0) : 0;
    const raw = typeof err === 'string' ? err : (err.rawMessage || err.message || '');

    if (code === 'network_offline') {
      return 'Perangkat Anda sedang tidak terhubung ke internet. Periksa koneksi Wi-Fi atau data seluler lalu coba lagi.';
    }
    if (code === 'folder_deleted' || status === 410) {
      return 'Folder Google Drive untuk galeri ini sudah terhapus atau tidak lagi tersedia.';
    }
    if (code === 'folder_private') {
      return 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".';
    }
    if (code === 'file_deleted') {
      return 'Foto atau berkas ini sudah terhapus atau dipindahkan dari Google Drive.';
    }
    if (code === 'rate_limited' || status === 429) {
      return raw || 'Terlalu banyak percobaan dalam waktu singkat. Silakan tunggu sebentar lalu coba lagi.';
    }
    if (code === 'unauthorized' || status === 401) {
      return raw || 'Sesi atau kunci akses tidak valid. Periksa kembali tautan atau kunci Anda.';
    }
    if (code === 'locked' || status === 409) {
      return raw || 'Pilihan galeri ini sudah dikirim dan dikunci.';
    }

    if (!raw || isTechnicalError(raw)) {
      return fallback;
    }
    if (/not found/i.test(raw)) {
      return 'Folder atau berkas Google Drive tidak ditemukan. Pastikan link atau ID sudah benar.';
    }
    if (/does not have permission|caller does not have/i.test(raw)) {
      return 'Folder Google Drive bersifat privat. Pastikan akses folder diatur ke "Siapa saja yang memiliki link".';
    }
    if (/quota|ratelimit/i.test(raw)) {
      return 'Batas kuota akses Google Drive sedang penuh sementara. Silakan coba beberapa saat lagi.';
    }
    return raw.replace(/^error:\s*/i, '').trim();
  };

  const detectToastType = (text, explicitType) => {
    if (explicitType && explicitType !== 'auto') return explicitType;
    const s = String(text || '').toLowerCase();
    if (/gagal|error|tidak valid|ditolak|kesalahan|tidak dapat|terputus/.test(s)) return 'error';
    if (/maksimal|batas|dikunci|perhatian|belum tersedia|dilewati|terhapus|hilang/.test(s)) return 'warning';
    if (/memuat|sinkronisasi|mengecek|menyiapkan|mencoba/.test(s)) return 'info';
    return 'success';
  };

  const ICONS = {
    success: '<svg viewBox="0 0 20 20" fill="none" width="20" height="20" aria-hidden="true"><path d="M16.667 5L7.5 14.167 3.333 10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    error: '<svg viewBox="0 0 20 20" fill="none" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2"/><path d="M10 6.5v4M10 13.5h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    warning: '<svg viewBox="0 0 20 20" fill="none" width="20" height="20" aria-hidden="true"><path d="M8.575 3.217L1.517 15a1.667 1.667 0 001.425 2.5h14.116a1.667 1.667 0 001.425-2.5L11.425 3.217a1.667 1.667 0 00-2.85 0z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 8v3.5M10 14.2h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    info: '<svg viewBox="0 0 20 20" fill="none" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="2"/><path d="M10 9.5v4M10 6.5h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
  };

  const toast = (text, type = 'auto') => {
    if (!text) return;
    let el = document.getElementById('st-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'st-toast';
      el.className = 'st-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }

    const resolvedType = detectToastType(text, type);
    let rawText = typeof text === 'object' && text ? (text.message || String(text)) : String(text);
    if (resolvedType === 'error' && isTechnicalError(rawText)) {
      rawText = 'Terjadi kendala pada sistem. Silakan muat ulang halaman atau coba beberapa saat lagi.';
    }
    const cleanText = rawText.replace(/^[✅❌⚠️⏳🔄✨🔒🎉]+\s*/, '');

    el.className = `st-toast st-toast--${resolvedType}`;
    el.innerHTML = `
      <span class="st-toast__icon">${ICONS[resolvedType] || ICONS.info}</span>
      <span class="st-toast__text">${esc(cleanText)}</span>
      <button type="button" class="st-toast__close" aria-label="Tutup notifikasi">✕</button>
    `;

    const closeBtn = el.querySelector('.st-toast__close');
    if (closeBtn) {
      closeBtn.onclick = () => {
        el.classList.remove('st-show');
        if (toastTimer) clearTimeout(toastTimer);
      };
    }

    void el.offsetWidth;
    el.classList.add('st-show');

    if (toastTimer) clearTimeout(toastTimer);
    const duration = resolvedType === 'error' ? 4800 : 3500;
    toastTimer = setTimeout(() => el.classList.remove('st-show'), duration);
  };

  const syncBodyScrollLock = () => {
    const hasCustomConfirm = Boolean(document.querySelector('#st-confirm-wrap .st-dialog.st-open'));
    const hasCustomAlert = Boolean(document.querySelector('#st-alert-wrap .st-dialog.st-open'));
    if (openDialogStack.length > 0 || hasCustomConfirm || hasCustomAlert) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
  };

  const confirmDialog = (opts) => {
    const options = typeof opts === 'string' ? { message: opts } : (opts || {});
    const title = options.title || 'Konfirmasi Tindakan';
    const message = options.message || 'Apakah Anda yakin ingin melanjutkan?';
    const confirmText = options.confirmText || 'Ya, Lanjutkan';
    const cancelText = options.cancelText || 'Batal';
    const variant = options.variant || (options.danger ? 'danger' : 'warning');
    const previousFocus = document.activeElement;

    return new Promise((resolve) => {
      let wrap = document.getElementById('st-confirm-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'st-confirm-wrap';
        document.body.appendChild(wrap);
      }

      const iconSvg = variant === 'danger' ? ICONS.error : ICONS.warning;

      wrap.innerHTML = `
        <div class="st-dialog-backdrop st-open" id="st-confirm-backdrop"></div>
        <div class="st-dialog st-confirm-dialog st-open" role="alertdialog" aria-modal="true" aria-labelledby="st-confirm-title" aria-describedby="st-confirm-desc">
          <div class="st-confirm-header">
            <div class="st-confirm-icon st-confirm-icon--${esc(variant)}">${iconSvg}</div>
            <div>
              <h3 id="st-confirm-title" class="st-confirm-title">${esc(title)}</h3>
              <p id="st-confirm-desc" class="st-confirm-message">${esc(message)}</p>
            </div>
          </div>
          <div class="st-confirm-actions">
            <button type="button" class="st-btn st-btn-outline" id="st-confirm-cancel">${esc(cancelText)}</button>
            <button type="button" class="st-btn ${variant === 'danger' ? 'st-btn-danger' : 'st-btn-primary'}" id="st-confirm-ok">${esc(confirmText)}</button>
          </div>
        </div>
      `;
      syncBodyScrollLock();

      const cleanup = (result) => {
        document.removeEventListener('keydown', onKey, true);
        wrap.innerHTML = '';
        syncBodyScrollLock();
        if (previousFocus && typeof previousFocus.focus === 'function') {
          try { previousFocus.focus(); } catch {}
        }
        resolve(result);
      };

      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cleanup(false);
        }
      };
      document.addEventListener('keydown', onKey, true);

      document.getElementById('st-confirm-cancel').onclick = () => cleanup(false);
      document.getElementById('st-confirm-backdrop').onclick = () => cleanup(false);
      const okBtn = document.getElementById('st-confirm-ok');
      okBtn.onclick = () => cleanup(true);
      setTimeout(() => okBtn.focus(), 20);
    });
  };

  /**
   * Production end-user alert modal for critical notices (e.g. missing Drive files, offline save errors).
   * Returns Promise<'primary' | 'secondary' | 'close'>
   */
  const alertModal = (opts = {}) => {
    const title = opts.title || 'Informasi';
    const message = opts.message || '';
    const hint = opts.hint || '';
    const items = Array.isArray(opts.items) ? opts.items.filter(Boolean) : [];
    const variant = opts.variant || 'warning'; // 'warning' | 'error' | 'info' | 'success'
    const primaryText = opts.primaryText || 'Mengerti';
    const secondaryText = opts.secondaryText || '';
    const secondaryHref = opts.secondaryHref || '';
    const closeable = opts.closeable !== false;
    const previousFocus = document.activeElement;

    return new Promise((resolve) => {
      let wrap = document.getElementById('st-alert-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'st-alert-wrap';
        document.body.appendChild(wrap);
      }

      const iconSvg = ICONS[variant] || ICONS.warning;
      const itemsHtml = items.length > 0
        ? `<ul class="st-alert-list">${items.map(it => `<li>${esc(it)}</li>`).join('')}</ul>`
        : '';
      const hintHtml = hint
        ? `<p class="st-alert-hint">${esc(hint)}</p>`
        : '';

      const secondaryBtnHtml = secondaryText
        ? (secondaryHref
          ? `<a href="${esc(secondaryHref)}" target="_blank" rel="noopener noreferrer" class="st-btn st-btn-outline" id="st-alert-secondary">${esc(secondaryText)}</a>`
          : `<button type="button" class="st-btn st-btn-outline" id="st-alert-secondary">${esc(secondaryText)}</button>`)
        : '';

      wrap.innerHTML = `
        <div class="st-dialog-backdrop st-open" id="st-alert-backdrop"></div>
        <div class="st-dialog st-alert-modal st-open" role="alertdialog" aria-modal="true" aria-labelledby="st-alert-title" aria-describedby="st-alert-desc">
          <div class="st-confirm-header">
            <div class="st-confirm-icon st-confirm-icon--${esc(variant)}">${iconSvg}</div>
            <div style="flex: 1; min-width: 0;">
              <h3 id="st-alert-title" class="st-confirm-title">${esc(title)}</h3>
              <p id="st-alert-desc" class="st-confirm-message">${esc(message)}</p>
            </div>
          </div>
          ${itemsHtml}
          ${hintHtml}
          <div class="st-confirm-actions" style="margin-top: 18px;">
            ${secondaryBtnHtml}
            <button type="button" class="st-btn st-btn-primary" id="st-alert-primary">${esc(primaryText)}</button>
          </div>
        </div>
      `;
      syncBodyScrollLock();

      const cleanup = (outcome) => {
        document.removeEventListener('keydown', onKey, true);
        wrap.innerHTML = '';
        syncBodyScrollLock();
        if (previousFocus && typeof previousFocus.focus === 'function') {
          try { previousFocus.focus(); } catch {}
        }
        resolve(outcome);
      };

      const onKey = (e) => {
        if (e.key === 'Escape' && closeable) {
          e.preventDefault();
          e.stopPropagation();
          cleanup('close');
        }
      };
      document.addEventListener('keydown', onKey, true);

      if (closeable) {
        document.getElementById('st-alert-backdrop').onclick = () => cleanup('close');
      }
      const secEl = document.getElementById('st-alert-secondary');
      if (secEl && !secondaryHref) {
        secEl.onclick = () => cleanup('secondary');
      }
      const priBtn = document.getElementById('st-alert-primary');
      priBtn.onclick = () => cleanup('primary');
      setTimeout(() => priBtn.focus(), 20);
    });
  };

  const toAbsoluteUrl = (url) => {
    if (!url || typeof url !== 'string') return '';
    try {
      return new URL(url, window.location.origin).href;
    } catch {
      return url;
    }
  };

  const copyText = async (text, msg = 'Disalin!') => {
    if (!text) return false;
    text = toAbsoluteUrl(text);
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        if (msg) toast(msg, 'success');
        return true;
      }
    } catch (e) {}

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      if (msg) toast(msg, 'success');
      return true;
    } catch (err) {
      toast('Gagal menyalin teks', 'error');
      return false;
    }
  };

  const extractFolderId = (input) => {
    if (!input) return null;
    input = input.trim();
    if (/^[A-Za-z0-9_-]{10,}$/.test(input)) return input;
    try {
      const url = new URL(input);
      if (url.hostname.includes('drive.google.com')) {
        const m = url.pathname.match(/\/folders\/([A-Za-z0-9_-]+)/);
        if (m) return m[1];
        const idParam = url.searchParams.get('id');
        if (idParam && /^[A-Za-z0-9_-]{10,}$/.test(idParam)) return idParam;
      }
    } catch (e) {}
    return null;
  };

  const parseJsonLoose = (rawText) => {
    const trimmed = (rawText || '').trim();
    if (!trimmed) return { ok: true, _empty: true };
    try {
      return JSON.parse(trimmed);
    } catch (firstErr) {
      const firstBrace = trimmed.indexOf('{');
      const firstBracket = trimmed.indexOf('[');
      let start = -1;
      if (firstBrace !== -1 && firstBracket !== -1) start = Math.min(firstBrace, firstBracket);
      else start = firstBrace !== -1 ? firstBrace : firstBracket;

      if (start !== -1) {
        const lastBrace = trimmed.lastIndexOf('}');
        const lastBracket = trimmed.lastIndexOf(']');
        const end = Math.max(lastBrace, lastBracket);
        if (end > start) {
          try {
            return JSON.parse(trimmed.slice(start, end + 1));
          } catch (secondErr) {}
        }
      }
      return null;
    }
  };

  const apiFetch = async (path, options = {}) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineErr = new Error(getFriendlyError({ code: 'network_offline' }));
      offlineErr.code = 'network_offline';
      offlineErr.status = 0;
      throw offlineErr;
    }

    const config = window.StudioConfig || {};
    let resolvedPath = path;
    const rawMethod = (options.method || 'GET').toUpperCase();
    let effectiveMethod = rawMethod;
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };

    if (config.role === 'client') {
      const token = sessionStorage.getItem('st_token') || localStorage.getItem('st_token');
      if (token) headers['X-Studio-Token'] = token;
    } else {
      let key = '';
      try { key = sessionStorage.getItem('st_editor_key') || localStorage.getItem('st_editor_key') || ''; } catch {}
      if (key) headers['X-Studio-Key'] = key;
    }

    if (rawMethod === 'DELETE' && /^\/editor\/galleries\/\d+$/.test(resolvedPath)) {
      resolvedPath = resolvedPath + '/delete';
      effectiveMethod = 'POST';
    } else if (rawMethod === 'PUT' || rawMethod === 'PATCH' || rawMethod === 'DELETE') {
      effectiveMethod = 'POST';
      headers['X-HTTP-Method-Override'] = rawMethod;
    }

    const url = (config.apiBase || '') + resolvedPath;
    const fetchOpts = {
      cache: 'no-store',
      ...options,
      method: effectiveMethod,
      headers: { ...headers, ...(options.headers || {}) }
    };

    let res;
    let rawText = '';
    const maxAttempts = rawMethod === 'GET' ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        res = await fetch(url, fetchOpts);
        rawText = await res.text();
        if (attempt < maxAttempts && (res.status === 502 || res.status === 503 || res.status === 504)) {
          await new Promise(r => setTimeout(r, 500));
          continue;
        }
        break;
      } catch (netErr) {
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 500));
          continue;
        }
        const err = new Error('Koneksi ke server terputus. Periksa jaringan internet Anda lalu coba lagi.');
        err.code = 'network_offline';
        err.status = 0;
        throw err;
      }
    }

    const data = parseJsonLoose(rawText);
    if (data === null) {
      if (res.status === 403 || res.status === 405) {
        throw new Error(`Permintaan ditolak oleh keamanan server (HTTP ${res.status}). Silakan muat ulang halaman.`);
      }
      if (res.status >= 500) {
        throw new Error(`Server sedang mengalami gangguan (HTTP ${res.status}). Silakan coba lagi sebentar.`);
      }
      throw new Error(`Respons server tidak dapat dibaca (HTTP ${res.status}). Silakan muat ulang halaman.`);
    }

    if (!res.ok) {
      const rawMsg = data.message || data.error || '';
      const friendly = getFriendlyError(
        { code: data.code || '', status: res.status, message: rawMsg },
        `Terjadi kesalahan (HTTP ${res.status})`
      );
      const err = new Error(friendly);
      err.status = res.status;
      err.code = data.code || '';
      err.rawMessage = rawMsg;
      throw err;
    }
    return data;
  };

  const requestCloseDialog = (id) => {
    const hook = dialogHooks.get(id);
    if (hook && typeof hook.onBeforeClose === 'function') {
      const allow = hook.onBeforeClose();
      if (allow === false) return;
    }
    closeDialog(id);
  };

  const openDialog = (id, opts = {}) => {
    const d = document.getElementById(id);
    const bd = document.getElementById(id + '-backdrop');
    if (!d) return;

    if (!d.hasAttribute('role')) d.setAttribute('role', 'dialog');
    d.setAttribute('aria-modal', 'true');

    const prevFocus = document.activeElement;
    dialogHooks.set(id, {
      onBeforeClose: opts.onBeforeClose || null,
      closeable: opts.closeable !== false,
      previousFocus: prevFocus
    });

    if (!openDialogStack.includes(id)) {
      openDialogStack.push(id);
    }

    d.classList.add('st-open');
    if (bd) {
      bd.classList.add('st-open');
      bd.onclick = () => {
        const hook = dialogHooks.get(id);
        if (hook && hook.closeable === false) return;
        requestCloseDialog(id);
      };
    }
    syncBodyScrollLock();

    setTimeout(() => {
      const focusTarget = d.querySelector('[autofocus], input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), button:not([disabled])');
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus(); } catch {}
      }
    }, 20);
  };

  const closeDialog = (id) => {
    const d = document.getElementById(id);
    const bd = document.getElementById(id + '-backdrop');
    if (d) d.classList.remove('st-open');
    if (bd) bd.classList.remove('st-open');

    const idx = openDialogStack.indexOf(id);
    if (idx !== -1) openDialogStack.splice(idx, 1);

    const hook = dialogHooks.get(id);
    dialogHooks.delete(id);
    syncBodyScrollLock();

    if (hook && hook.previousFocus && typeof hook.previousFocus.focus === 'function') {
      try { hook.previousFocus.focus(); } catch {}
    }
  };

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.querySelector('#st-confirm-wrap .st-dialog.st-open') || document.querySelector('#st-alert-wrap .st-dialog.st-open')) {
      return;
    }
    if (openDialogStack.length > 0) {
      const topId = openDialogStack[openDialogStack.length - 1];
      const hook = dialogHooks.get(topId);
      if (hook && hook.closeable === false) return;
      e.preventDefault();
      requestCloseDialog(topId);
    }
  });

  StudioApp.esc = esc;
  StudioApp.toast = toast;
  StudioApp.confirmDialog = confirmDialog;
  StudioApp.alertModal = alertModal;
  StudioApp.copyText = copyText;
  StudioApp.toAbsoluteUrl = toAbsoluteUrl;
  StudioApp.extractFolderId = extractFolderId;
  StudioApp.apiFetch = apiFetch;
  StudioApp.openDialog = openDialog;
  StudioApp.closeDialog = closeDialog;
  StudioApp.isTechnicalError = isTechnicalError;
  StudioApp.getFriendlyError = getFriendlyError;
})();
