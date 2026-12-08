/* studio-client.js */
(function() {
  const { apiFetch, esc, openDialog, closeDialog, toast, confirmDialog, alertModal, getFriendlyError } = window.StudioApp;

  let gallery = null, photos = [], resultPhotos = [], sel = new Set(), cur = 0;
  let statusData = { status: 'unstarted', selectedIds: [], note: '' };
  let isLocked = false, inResultView = false;
  let currentMediaTypeFilter = 'all'; // 'all' | 'photo' | 'video'

  const cardMap = new Map();

  let idSaveTimer = null, noteSaveTimer = null, retryTimer = null;
  let dirtyIds = false, dirtyNote = false, isSaving = false, retryCount = 0;

  const $ = id => document.getElementById(id);

  const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  function sortByName(list) {
    if (!Array.isArray(list)) return [];
    return list.slice().sort((a, b) => naturalCollator.compare(a.name || a.id || '', b.name || b.id || ''));
  }

  function formatDuration(ms) {
    if (!ms || ms <= 0) return 'VIDEO';
    const totalSec = Math.floor(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function hashToken(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  function getUrlToken() {
    const params = new URLSearchParams(window.location.search);
    const k = params.get('k');
    try { localStorage.removeItem('st_token'); } catch (e) {}
    if (k) {
      sessionStorage.setItem('st_token', k);
      params.delete('k');
      const qs = params.toString();
      const newUrl = window.location.pathname + (qs ? '?' + qs : '') + window.location.hash;
      window.history.replaceState({}, document.title, newUrl);
    }
    return sessionStorage.getItem('st_token') || '';
  }

  function buildWaLink(customText) {
    if (!gallery || !gallery.editorWa) return '';
    const cleanWa = String(gallery.editorWa).replace(/[^0-9]/g, '');
    if (!cleanWa) return '';
    return `https://wa.me/${cleanWa}?text=${encodeURIComponent(customText)}`;
  }

  function buildWaUrl(noteText) {
    const token = sessionStorage.getItem('st_token') || '';
    const pagePath = (window.StudioConfig && window.StudioConfig.clientPageUrl) || window.location.pathname;
    const fullLink = token
      ? `${window.location.origin}${pagePath}?k=${encodeURIComponent(token)}`
      : window.location.href;
    const teksWa = `Halo, saya *${gallery.title}* sudah selesai memilih *${sel.size}* berkas.\n\nLink Galeri: ${fullLink}\nCatatan: ${noteText || '-'}`;
    return buildWaLink(teksWa);
  }

  function saveLocalDraft() {
    const token = sessionStorage.getItem('st_token');
    if (!token || isLocked) return;
    try {
      localStorage.setItem('st_draft_h_' + hashToken(token), JSON.stringify({
        ids: [...sel],
        note: statusData.note || '',
        updatedAt: Date.now()
      }));
    } catch (e) {}
  }

  async function init() {
    const token = getUrlToken();
    if (!token) return renderError('Link tidak valid. Pastikan Anda membuka link lengkap yang diberikan oleh studio.');

    try {
      gallery = await apiFetch('/client/gallery');
      statusData = {
        status: gallery.status || 'unstarted',
        note: gallery.note || '',
        selectedIds: Array.isArray(gallery.selectedIds) ? gallery.selectedIds : []
      };
      sel = new Set(statusData.selectedIds);
      isLocked = statusData.status === 'submitted';

      if (!isLocked && token) {
        try {
          const rawDraft = localStorage.getItem('st_draft_h_' + hashToken(token));
          if (rawDraft) {
            const draft = JSON.parse(rawDraft);
            if (draft && Array.isArray(draft.ids) && draft.ids.length > 0 && sel.size === 0) {
              draft.ids.forEach(id => sel.add(id));
              if (draft.note && !statusData.note) {
                statusData.note = draft.note;
              }
              dirtyIds = true;
              if (draft.note) dirtyNote = true;
              setTimeout(() => flushAutoSave(false), 800);
              toast('Draft pilihan berhasil dipulihkan dari perangkat Anda.', 'info');
            }
          }
        } catch (e) {}
      }

      renderApp();
      const isWedding = gallery.category === 'wedding';
      document.title = (isWedding ? 'Wedding: ' : '') + gallery.title + (isWedding ? ' | Galeri Pernikahan' : ' - Pilih Foto');
      await loadPhotos();
    } catch (err) {
      console.error('[Client] Init error:', err);
      const friendlyMsg = (getFriendlyError ? getFriendlyError(err) : null) || 'Gagal memuat galeri. Pastikan link yang Anda buka sudah benar.';
      renderError(friendlyMsg);
    }
  }

  async function reconcileMissingSelectedPhotos(activePhotos) {
    if (!sel || sel.size === 0 || !Array.isArray(activePhotos)) return;
    const activeIds = new Set(activePhotos.map(p => p.id));
    const missingIds = [...sel].filter(id => !activeIds.has(id));
    if (missingIds.length === 0) return;

    const meta = (gallery && gallery.selectedMeta) || {};
    const missingNames = missingIds.map((id, idx) => meta[id] || `Foto terpilih #${idx + 1}`);
    const waUrl = buildWaLink(`Halo, saya membuka galeri "${gallery?.title || ''}" dan mendapati ${missingIds.length} foto yang sebelumnya dipilih sudah tidak tersedia di Google Drive.`);

    if (!isLocked) {
      const choice = await alertModal({
        variant: 'warning',
        title: 'Beberapa Foto Tidak Lagi Tersedia',
        message: `Sebanyak ${missingIds.length} berkas yang sebelumnya Anda pilih sudah dihapus atau dipindahkan dari folder Google Drive oleh studio:`,
        items: missingNames,
        hint: 'Anda dapat menghapus foto tersebut dari daftar pilihan agar kuota pilihan Anda kembali tersedia untuk memilih foto pengganti.',
        primaryText: 'Perbarui Pilihan & Bebaskan Kuota',
        secondaryText: waUrl ? 'Hubungi Studio' : 'Biarkan Dulu',
        secondaryHref: waUrl || ''
      });

      if (choice === 'primary') {
        missingIds.forEach(id => {
          sel.delete(id);
          const el = cardMap.get(id);
          if (el) el.classList.remove('st-selected');
        });
        updateOpacity();
        checkStatus();
        scheduleSaveIds();
        toast(`${missingIds.length} berkas hilang dibersihkan. Silakan pilih foto pengganti.`, 'success');
      }
    } else {
      await alertModal({
        variant: 'info',
        title: 'Sebagian Berkas Tidak Tersedia di Drive',
        message: `Sebanyak ${missingIds.length} berkas dari pilihan Anda saat ini sudah tidak ditemukan di folder Google Drive studio:`,
        items: missingNames,
        hint: 'Jika ingin memilih foto pengganti, silakan hubungi studio melalui WhatsApp agar akses galeri dibuka kembali.',
        primaryText: 'Mengerti',
        secondaryText: waUrl ? 'Hubungi Studio via WhatsApp' : '',
        secondaryHref: waUrl || ''
      });
    }
  }

  async function loadPhotos() {
    const statusEl = $('st-status');
    if (statusEl) {
      statusEl.innerHTML = 'Memuat daftar berkas...';
    }
    try {
      photos = sortByName(await apiFetch('/client/photos'));
      const photoCount = photos.filter(p => p.mediaType !== 'video').length;
      const videoCount = photos.filter(p => p.mediaType === 'video').length;
      if (statusEl) {
        if (!photos.length) {
          statusEl.textContent = 'Belum ada foto atau video di folder ini.';
        } else if (videoCount > 0) {
          statusEl.textContent = `${photos.length} berkas ditemukan (${photoCount} foto, ${videoCount} video).`;
        } else {
          statusEl.textContent = `${photos.length} foto ditemukan.`;
        }
      }
      renderFilterTabs();
      renderSkeleton();
      await reconcileMissingSelectedPhotos(photos);
    } catch (err) {
      console.error('[Client] Load photos error:', err);
      if (err.code === 'folder_deleted' || err.status === 410 || /folder.*(terhapus|tidak lagi tersedia)/i.test(err.message || '')) {
        renderFolderMissing(err.message, 'deleted');
        return;
      }
      if (err.code === 'folder_private' || err.status === 403 || /privat/i.test(err.message || '')) {
        renderFolderMissing(err.message, 'private');
        return;
      }
      if (statusEl) {
        const friendlyMsg = (getFriendlyError ? getFriendlyError(err) : null) || 'Daftar berkas belum bisa dimuat saat ini. Silakan coba lagi.';
        statusEl.innerHTML = `
          <div class="st-banner" style="justify-content: space-between; flex-wrap: wrap; border-color: rgba(248, 113, 113, 0.5);">
            <span style="color: #fca5a5;">${esc(friendlyMsg)}</span>
            <button type="button" class="st-btn st-btn-outline" id="st-retryPhotosBtn" style="height: 36px; font-size: 14px; padding: 0 16px;">↻ Coba Lagi</button>
          </div>
        `;
        const retryBtn = $('st-retryPhotosBtn');
        if (retryBtn) retryBtn.onclick = () => loadPhotos();
      }
    }
  }

  function renderFolderMissing(msg, reason = 'deleted') {
    const isPrivate = reason === 'private';
    const waText = isPrivate
      ? `Halo, saya membuka link galeri "${gallery?.title || ''}" namun akses folder Google Drivenya masih privat.`
      : `Halo, saya membuka link galeri "${gallery?.title || ''}" namun foldernya sudah tidak tersedia lagi di Google Drive.`;
    const waUrl = buildWaLink(waText);
    const titleText = isPrivate ? 'Akses Folder Galeri Terbatas' : 'Berkas Galeri Tidak Tersedia';
    const iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/><path d="M12 11v3M12 17h.01" stroke-linecap="round"/></svg>';

    $('st-app').innerHTML = `
      <main class="st-container" style="padding: 64px 16px;">
        <div class="st-state-card st-state-card--warning">
          <div class="st-state-card__icon st-confirm-icon--warning">${iconSvg}</div>
          <h1 class="st-state-card__title" style="color: #fbbf24;">${esc(titleText)}</h1>
          <p class="st-state-card__desc">
            ${esc(msg || 'Folder Google Drive untuk sesi foto ini telah terhapus atau tidak lagi tersedia.')}
          </p>
          <div class="st-state-card__actions">
            <button type="button" class="st-btn st-btn-outline" id="st-folderRetryBtn">↻ Coba Muat Ulang</button>
            ${waUrl ? `<a href="${esc(waUrl)}" target="_blank" rel="noopener noreferrer" class="st-btn st-btn-primary" style="background:#25D366; border-color:#25D366; color:#052e16;">
              Hubungi Studio via WhatsApp
            </a>` : ''}
          </div>
        </div>
      </main>
    `;
    const retryBtn = $('st-folderRetryBtn');
    if (retryBtn) retryBtn.onclick = () => window.location.reload();
  }

  function renderError(msg) {
    const friendlyMsg = (getFriendlyError ? getFriendlyError(msg) : null) || msg || 'Galeri tidak dapat diakses saat ini.';
    const iconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01" stroke-linecap="round"/></svg>';
    $('st-app').innerHTML = `
      <main class="st-container" style="padding: 64px 16px;">
        <div class="st-state-card st-state-card--error">
          <div class="st-state-card__icon st-confirm-icon--error">${iconSvg}</div>
          <h1 class="st-state-card__title" style="color: #f87171;">Akses Galeri Gagal</h1>
          <p class="st-state-card__desc">${esc(friendlyMsg)}</p>
        </div>
      </main>
    `;
  }

  function renderFilterTabs() {
    const container = $('st-filterContainer');
    const tabs = $('st-filterTabs');
    if (!container || !tabs) return;

    const sourceList = inResultView ? resultPhotos : photos;
    const photoCount = sourceList.filter(p => p.mediaType !== 'video').length;
    const videoCount = sourceList.filter(p => p.mediaType === 'video').length;

    if (videoCount === 0) {
      container.style.display = 'none';
      return;
    }

    container.style.display = 'block';
    tabs.innerHTML = `
      <button type="button" class="st-filter-tab ${currentMediaTypeFilter === 'all' ? 'st-active' : ''}" data-filter="all">Semua (${sourceList.length})</button>
      <button type="button" class="st-filter-tab ${currentMediaTypeFilter === 'photo' ? 'st-active' : ''}" data-filter="photo">Foto (${photoCount})</button>
      <button type="button" class="st-filter-tab ${currentMediaTypeFilter === 'video' ? 'st-active' : ''}" data-filter="video">Video (${videoCount})</button>
    `;

    tabs.querySelectorAll('.st-filter-tab').forEach(b => {
      b.onclick = () => {
        currentMediaTypeFilter = b.dataset.filter;
        renderFilterTabs();
        renderSkeleton(inResultView ? resultPhotos : null);
      };
    });
  }

  function canClientDownloadCurrentView() {
    if (inResultView || isCurrentResultView) return true;
    return Boolean(gallery && gallery.allowDownload);
  }

  function renderApp() {
    const isWedding = gallery.category === 'wedding';
    const appEl = $('st-app');
    if (appEl) {
      if (isWedding) {
        appEl.classList.add('st-client--wedding');
      } else {
        appEl.classList.remove('st-client--wedding');
      }
    }

    const defaultSubtitle = isWedding
      ? 'Pilih foto & video kenangan pernikahan Anda (Tanpa batas kuota). Pilihan tersimpan otomatis.'
      : 'Ketuk foto yang ingin diedit. Pilihan tersimpan otomatis.';

    $('st-app').innerHTML = `
      <header class="st-header-section">
        <div class="st-container" style="display: flex; flex-direction: column; gap: var(--st-space-3);">
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <h1 id="st-title" style="margin: 0;">${esc(gallery.title)}</h1>
            ${isWedding ? '<span class="st-badge-wedding-title">Wedding Gallery</span>' : ''}
          </div>
          <p id="st-subtitle" class="st-text-muted" style="margin-bottom: 0;">${defaultSubtitle}</p>
        </div>
      </header>

      ${gallery.hasResult ? `
      <div class="st-container" id="st-resultBanner" style="margin-bottom: 16px;">
        <div style="background: rgba(37, 211, 102, 0.1); border: 1px solid rgba(37, 211, 102, 0.35); color: #86efac; padding: 16px; border-radius: 12px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;">
          <div style="display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px;">
            <span>Berkas hasil edit sudah tersedia!</span>
          </div>
          <button type="button" class="st-btn st-btn-primary" id="st-showResultBtn" style="background: #25D366; border-color: #25D366; color: #052e16; font-weight: 700;">Lihat Hasil Edit</button>
        </div>
      </div>
      ` : ''}

      <div class="st-container" id="st-bannerContainer" style="display: none;">
        <div class="st-banner" id="st-bannerContent"></div>
      </div>

      <div class="st-container st-client-status-row">
        <div id="st-status" class="st-text-muted" role="status">Memuat data berkas...</div>
        <div id="st-pickDlWrap" style="display: none;">
          <button type="button" class="st-btn st-btn-outline st-client-dl-trigger" id="st-pickDlBtn">⬇ Unduh Foto / Video</button>
        </div>
      </div>

      <div class="st-container" id="st-filterContainer" style="display: none; padding-top: 0;">
        <div class="st-filter-tabs" id="st-filterTabs"></div>
      </div>

      <main class="st-container st-photo-grid" id="st-grid"></main>

      <div class="st-bottom-bar" id="st-bottomBar">
        <div class="st-bottom-bar-title">
          <span id="st-count" aria-live="polite">0 item dipilih</span>
          <div class="st-bottom-bar-progress" id="st-progressWrap" style="display: none;"><div class="st-bottom-bar-progress-fill" id="st-progressFill"></div></div>
          <span id="st-saveStatus" class="st-save-status" aria-live="polite"></span>
        </div>
        <div class="st-bottom-bar-actions">
          <button type="button" class="st-btn st-btn-outline" id="st-allBtn">Pilih semua</button>
          <button type="button" class="st-btn st-btn-outline" id="st-resetBtn">Hapus pilihan</button>
          <button type="button" class="st-btn st-btn-primary" id="st-sendBtn" disabled>Kirim ke editor</button>
        </div>
      </div>

      <!-- Lightbox -->
      <div id="st-lb" class="st-lightbox" role="dialog" aria-modal="true" aria-label="Pratinjau foto">
        <div class="st-lightbox-header">
          <button type="button" class="st-lightbox-nav" style="position: static; transform: none; background: transparent;" id="st-closeBtn" aria-label="Tutup">✕</button>
        </div>
        <div class="st-lightbox-content" id="st-lbContent">
          <button type="button" class="st-lightbox-nav st-lightbox-prev" id="st-prevBtn" aria-label="Sebelumnya">‹</button>
          <img id="st-lbimg" class="st-lightbox-img" alt="">
          <iframe id="st-lbvideo" class="st-lightbox-video" style="display: none;" allow="autoplay; fullscreen" allowfullscreen title="Pemutar video"></iframe>
          <button type="button" class="st-lightbox-nav st-lightbox-next" id="st-nextBtn" aria-label="Berikutnya">›</button>
        </div>
        <div class="st-lightbox-footer">
          <span id="st-lbname" style="font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"></span>
          <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
            <button type="button" class="st-btn st-btn-primary" id="st-lbselBtn"></button>
            <button type="button" class="st-btn st-btn-outline" id="st-lbShareBtn" style="display: none;">Simpan ke Galeri</button>
            <button type="button" class="st-btn st-btn-outline" id="st-lbDownloadBtn" style="display: none;">⬇ Unduh</button>
          </div>
        </div>
      </div>

      <!-- Download Center Dialog -->
      <div id="st-clientDlDlg-backdrop" class="st-dialog-backdrop"></div>
      <div id="st-clientDlDlg" class="st-dialog" style="max-width: 540px;" role="dialog" aria-modal="true" aria-labelledby="st-clientDlTitle"></div>

      <!-- Dialog Submit -->
      <div id="st-dlg-backdrop" class="st-dialog-backdrop"></div>
      <div id="st-dlg" class="st-dialog" role="dialog" aria-modal="true" aria-labelledby="st-dlgTitle">
        <div id="st-dlgForm">
          <h2 id="st-dlgTitle">Kirim Pilihan ke Editor</h2>
          <p class="st-text-muted" style="font-size: 14px;">Kamu memilih <span id="st-dlgCount" style="font-weight:bold; color:var(--st-text);"></span>.</p>
          <label for="st-note" style="display:block; font-size:13px; font-weight:600; margin-bottom:6px;">Catatan Tambahan (Opsional)</label>
          <textarea id="st-note" placeholder="Catatan tambahan untuk editor (opsional)..."></textarea>
          <div style="display: flex; gap: var(--st-space-2); justify-content: flex-end; flex-wrap: wrap;">
            <button type="button" class="st-btn st-btn-outline" id="st-closeDlgBtn">Batal</button>
            <button type="button" class="st-btn st-btn-primary" id="st-confirmSubmitBtn">Kirim Sekarang</button>
          </div>
        </div>
        <div id="st-dlgSuccess" style="display: none; text-align: center;">
          <h2>Berhasil Terkirim!</h2>
          <p class="st-text-muted" style="margin-bottom: 24px;">Pilihan kamu sudah dikunci. Beri tahu editor agar pesanan segera diproses.</p>
          <a href="#" id="st-waBtn" target="_blank" rel="noopener noreferrer" class="st-btn st-btn-primary" style="background: #25D366; border-color: #25D366; color: #052e16; width: 100%; display: none; align-items: center; justify-content: center;">
            Hubungi Editor via WhatsApp
          </a>
          <button type="button" class="st-btn st-btn-outline" style="margin-top: 16px; width: 100%;" id="st-closeSuccessBtn">Tutup</button>
        </div>
      </div>
    `;

    $('st-note').value = statusData.note || '';
    bindEvents();
    checkStatus();
  }

  function setSaveStatus(text, stateClass = '') {
    const el = $('st-saveStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'st-save-status' + (stateClass ? ' ' + stateClass : '');
  }

  function checkStatus() {
    if (inResultView) return;
    isLocked = statusData.status === 'submitted';
    const bC = $('st-bannerContainer');
    const bText = $('st-bannerContent');
    const isWedding = gallery.category === 'wedding';
    const maxSelect = isWedding ? 0 : gallery.maxSelect;
    let overLimit = false;

    if (maxSelect && sel.size > maxSelect && !isLocked) {
      overLimit = true;
      bC.style.display = 'block';
      bText.className = 'st-banner st-locked';
      bText.innerHTML = `<span>Batas diubah menjadi ${maxSelect}. Kurangi ${sel.size - maxSelect} foto sebelum mengirim.</span>`;
    } else if (isLocked) {
      bC.style.display = 'block';
      bText.className = 'st-banner st-locked';
      const waUrl = buildWaUrl(statusData.note);
      bText.innerHTML = `
        <div style="display: flex; align-items: center; justify-content: space-between; width: 100%; flex-wrap: wrap; gap: 12px;">
          <span>Pilihan terkirim dan saat ini dikunci. Hubungi editor jika ingin mengubah pilihan.</span>
          ${waUrl ? `<a href="${esc(waUrl)}" target="_blank" rel="noopener noreferrer" class="st-btn st-btn-primary" style="background: #25D366; border-color: #25D366; color: #052e16; height: 36px; padding: 0 14px; font-size: 13px; font-weight: 700;">Hubungi Editor</a>` : ''}
        </div>
      `;
      $('st-note').value = statusData.note || '';
    } else if (statusData.status === 'reopened') {
      bC.style.display = 'block';
      bText.className = 'st-banner st-reopened';
      bText.innerHTML = `<span>Editor telah membuka kembali akses. Kamu bisa mengubah dan mengirim ulang pilihan foto.</span>`;
    } else {
      bC.style.display = 'none';
    }

    const selectablePhotos = photos.filter(p => !p.fileMissing);
    const hideAllBtn = (maxSelect && selectablePhotos.length > maxSelect) || selectablePhotos.length === 0;
    $('st-allBtn').style.display = hideAllBtn ? 'none' : 'inline-flex';
    $('st-allBtn').disabled = isLocked || overLimit;
    $('st-resetBtn').disabled = isLocked || sel.size === 0;
    $('st-sendBtn').disabled = isLocked || sel.size === 0 || overLimit;

    const hasVideos = photos.some(p => p.mediaType === 'video');
    const unitLabel = hasVideos ? 'berkas' : 'foto';

    const pickDlWrap = $('st-pickDlWrap');
    if (pickDlWrap) {
      const canShowPickDl = Boolean(gallery && gallery.allowDownload && selectablePhotos.length > 0);
      pickDlWrap.style.display = canShowPickDl ? 'block' : 'none';
    }

    if (maxSelect) {
      $('st-progressWrap').style.display = 'block';
      $('st-count').textContent = `${sel.size} / ${maxSelect} ${unitLabel} dipilih`;
      $('st-progressFill').style.width = Math.min((sel.size / maxSelect) * 100, 100) + '%';
      $('st-progressFill').style.background = sel.size > maxSelect ? '#D31510' : 'var(--st-accent-blue)';
    } else {
      $('st-progressWrap').style.display = 'none';
      $('st-count').textContent = `${sel.size} ${unitLabel} dipilih`;
    }
  }

  function scheduleSaveIds() {
    if (isLocked) return;
    statusData.selectedIds = [...sel];
    saveLocalDraft();
    dirtyIds = true;
    setSaveStatus('Menyimpan...', 'st-saving');
    if (idSaveTimer) clearTimeout(idSaveTimer);
    idSaveTimer = setTimeout(() => flushAutoSave(false), 400);
  }

  function scheduleSaveNote() {
    if (isLocked) return;
    saveLocalDraft();
    dirtyNote = true;
    setSaveStatus('Menyimpan...', 'st-saving');
    if (noteSaveTimer) clearTimeout(noteSaveTimer);
    noteSaveTimer = setTimeout(() => flushAutoSave(false), 1500);
  }

  async function flushAutoSave(useKeepalive = false) {
    if (isLocked || (!dirtyIds && !dirtyNote)) return;
    if (idSaveTimer) { clearTimeout(idSaveTimer); idSaveTimer = null; }
    if (noteSaveTimer) { clearTimeout(noteSaveTimer); noteSaveTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }

    const payload = {};
    const sendingIds = dirtyIds;
    const sendingNote = dirtyNote;

    if (sendingIds) payload.ids = [...sel];
    if (sendingNote) payload.note = statusData.note;

    dirtyIds = false;
    dirtyNote = false;

    if (useKeepalive) {
      const config = window.StudioConfig || {};
      const token = sessionStorage.getItem('st_token') || '';
      try {
        fetch((config.apiBase || '') + '/client/selection', {
          method: 'POST',
          keepalive: true,
          headers: {
            'Content-Type': 'application/json',
            'X-HTTP-Method-Override': 'PUT',
            'X-Studio-Token': token
          },
          body: JSON.stringify(payload)
        });
      } catch (e) {}
      return;
    }

    if (isSaving) {
      if (sendingIds) dirtyIds = true;
      if (sendingNote) dirtyNote = true;
      return;
    }

    isSaving = true;
    setSaveStatus('Menyimpan...', 'st-saving');

    try {
      await apiFetch('/client/selection', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      retryCount = 0;
      isSaving = false;
      if (dirtyIds || dirtyNote) {
        flushAutoSave(false);
      } else {
        setSaveStatus('Tersimpan ✓', 'st-saved');
      }
    } catch (err) {
      isSaving = false;
      if (sendingIds) dirtyIds = true;
      if (sendingNote) dirtyNote = true;
      retryCount = Math.min(retryCount + 1, 4);
      const delay = Math.min(1000 * Math.pow(2, retryCount - 1), 8000);
      setSaveStatus('Gagal menyimpan ke server, mencoba lagi...', 'st-save-err');
      retryTimer = setTimeout(() => flushAutoSave(false), delay);
    }
  }

  function getImageCandidates(pItem, isLg = false) {
    const list = [];
    const isDesktopWedding = gallery && gallery.category === 'wedding' && typeof window !== 'undefined' && window.innerWidth >= 768;
    const defaultSz = isDesktopWedding ? 800 : 400;
    const sz = isLg ? 1600 : defaultSz;

    const main = isLg ? (pItem.srcLg || pItem.src) : pItem.src;
    const fallback = isLg ? (pItem.fallbackSrcLg || pItem.fallbackSrc) : pItem.fallbackSrc;
    const fallbacksList = isLg ? (pItem.fallbacksLg || pItem.fallbacks) : pItem.fallbacks;

    if (main && !list.includes(main)) list.push(main);

    if (!String(pItem.id).startsWith('demo')) {
      const lhThumb = `https://lh3.googleusercontent.com/d/${encodeURIComponent(pItem.id)}=w${sz}`;
      const gThumb = `https://drive.google.com/thumbnail?id=${encodeURIComponent(pItem.id)}&sz=w${sz}`;
      if (!list.includes(lhThumb)) list.push(lhThumb);
      if (!list.includes(gThumb)) list.push(gThumb);
    }

    if (Array.isArray(fallbacksList)) {
      fallbacksList.forEach(u => {
        if (u && !list.includes(u)) list.push(u);
      });
    }
    if (fallback && !list.includes(fallback)) list.push(fallback);

    return list;
  }

  async function checkProxyFileDeleted(pItem) {
    if (!pItem || String(pItem.id).startsWith('demo')) {
      return false;
    }
    const proxyUrl = pItem.proxyThumbUrl || [pItem.src, ...(Array.isArray(pItem.fallbacks) ? pItem.fallbacks : [])].find(u => u && u.includes('/api/thumb')) || '';
    if (!proxyUrl) return false;
    try {
      const resp = await fetch(proxyUrl, { method: 'HEAD', cache: 'no-store' });
      return resp.status === 410 || resp.headers.get('X-Studio-File-Status') === 'deleted';
    } catch {
      return false;
    }
  }

  function markCardAsDeleted(card, pItem) {
    pItem.fileMissing = true;
    card.classList.add('st-img-error', 'st-img-missing');
    const retryWrap = card.querySelector('.st-img-retry-wrap');
    if (retryWrap) {
      retryWrap.innerHTML = `
        <span style="color:#fbbf24; font-weight:700; font-size:13px; line-height:1.3;">Berkas Tidak Tersedia</span>
        <span style="font-size:11.5px; color:#d4d4d8; margin-top:3px; text-align:center; line-height:1.35; padding:0 8px;">File telah terhapus atau tidak lagi tersedia di Google Drive</span>
      `;
    }
  }

  function attachCardImage(card, pItem, i, forceBust = false) {
    let img = card.querySelector('img');
    if (img) img.remove();

    if (pItem.fileMissing) {
      markCardAsDeleted(card, pItem);
      return;
    }

    const candidates = getImageCandidates(pItem, false);
    if (!candidates.length) {
      markCardAsDeleted(card, pItem);
      return;
    }

    img = document.createElement('img');
    const isWedding = gallery && gallery.category === 'wedding';
    if (!isWedding) {
      img.width = 400;
      img.height = 400;
    }
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.alt = pItem.name || '';
    if (i < 12) {
      img.loading = 'eager';
      img.fetchPriority = 'high';
    } else {
      img.loading = 'lazy';
      img.fetchPriority = 'low';
    }

    let attempt = 0;
    img.onload = () => {
      card.classList.remove('st-img-error', 'st-img-missing');
      card.classList.add('st-img-loaded');
    };
    img.onerror = async () => {
      attempt++;
      if (attempt < candidates.length) {
        const nextUrl = candidates[attempt];
        img.src = forceBust ? (nextUrl + (nextUrl.includes('?') ? '&' : '?') + '_t=' + Date.now()) : nextUrl;
      } else {
        const isDeleted = await checkProxyFileDeleted(pItem);
        if (isDeleted) {
          markCardAsDeleted(card, pItem);
        } else {
          card.classList.add('st-img-error');
          const retryWrap = card.querySelector('.st-img-retry-wrap');
          if (retryWrap) {
            retryWrap.innerHTML = `
              <span style="color:#e5e5e5; font-weight:600; font-size:12.5px;">Gagal memuat pratinjau</span>
              <button type="button" class="st-retry-img-btn" data-i="${i}">↻ Muat ulang</button>
            `;
          }
        }
      }
    };

    const firstUrl = candidates[0];
    img.src = forceBust ? (firstUrl + (firstUrl.includes('?') ? '&' : '?') + '_t=' + Date.now()) : firstUrl;
    card.prepend(img);
  }

  const CHUNK_SIZE = 40;
  let renderedCount = 0;
  let activeRenderList = [];
  let isCurrentResultView = false;
  let gridObserver = null;

  let weddingColElements = [];
  let currentWeddingCols = 0;

  function getWeddingColumnCount() {
    const w = window.innerWidth;
    if (w >= 768) return 3;
    return 2;
  }

  function renderNextChunk() {
    if (!activeRenderList || renderedCount >= activeRenderList.length) {
      removeSentinel();
      return;
    }

    const grid = $('st-grid');
    if (!grid) return;

    const isWedding = gallery && gallery.category === 'wedding' && weddingColElements.length > 0;
    const colCount = isWedding ? weddingColElements.length : 1;

    const nextBatch = activeRenderList.slice(renderedCount, renderedCount + CHUNK_SIZE);
    const frag = document.createDocumentFragment();
    const allowDownloadCard = isCurrentResultView || Boolean(gallery && gallery.allowDownload);

    nextBatch.forEach((p, idx) => {
      const overallIndex = renderedCount + idx;
      const isVideo = p.mediaType === 'video';
      const durLabel = isVideo ? (p.durationMs ? `▶ ${formatDuration(p.durationMs)}` : 'VIDEO') : '';
      const showDlBtn = allowDownloadCard && !p.fileMissing;
      const dlClass = (isVideo ? 'st-dl-card-btn st-dl-card-btn--corner' : 'st-dl-card-btn st-dl-card-btn--next')
        + (isCurrentResultView ? ' st-dl-card-btn--always' : '');
      const nameRightStyle = isVideo
        ? (showDlBtn ? 'style="right: 48px;"' : 'style="right: 10px;"')
        : (showDlBtn ? 'style="right: 86px;"' : '');
      const dlSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" width="16" height="16" aria-hidden="true"><path d="M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" stroke-linecap="round"/></svg>';

      const c = document.createElement('div');
      c.className = 'st-photo-card' + (isVideo ? ' st-photo-card--video' : '') + (!isCurrentResultView && sel.has(p.id) ? ' st-selected' : '');
      c.dataset.i = overallIndex;
      c.dataset.id = p.id;
      c.tabIndex = 0;
      c.innerHTML = `
        <div class="st-img-retry-wrap">
          <span>Memuat pratinjau...</span>
        </div>
        <div class="st-photo-card__overlay"></div>
        ${isVideo ? `<div class="st-badge-video">${durLabel}</div><button class="st-play-center-btn" type="button" aria-label="Putar video ${esc(p.name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6,4 20,12 6,20"/></svg></button>` : ''}
        ${isCurrentResultView ? '' : '<div class="st-badge-check" aria-hidden="true">✓</div>'}
        <div class="st-badge-name" ${nameRightStyle} title="${esc(p.name)}">${esc(p.name)}</div>
        ${showDlBtn ? `<button class="${dlClass}" type="button" aria-label="Unduh ${esc(p.name)}" title="Unduh berkas asli">${dlSvg}</button>` : ''}
        ${isVideo ? '' : '<button class="st-zoom-btn" type="button" aria-label="Perbesar foto">⤢</button>'}
      `;
      attachCardImage(c, p, overallIndex);
      if (!isCurrentResultView) {
        cardMap.set(p.id, c);
      }
      if (isWedding) {
        weddingColElements[overallIndex % colCount].appendChild(c);
      } else {
        frag.appendChild(c);
      }
    });

    renderedCount += nextBatch.length;

    if (!isWedding) {
      const sentinel = $('st-grid-sentinel');
      if (sentinel) {
        grid.insertBefore(frag, sentinel);
      } else {
        grid.appendChild(frag);
      }
    }

    if (renderedCount >= activeRenderList.length) {
      removeSentinel();
    }
  }

  function setupSentinel() {
    removeSentinel();
    if (renderedCount >= activeRenderList.length) return;

    const grid = $('st-grid');
    if (!grid) return;

    const sentinel = document.createElement('div');
    sentinel.id = 'st-grid-sentinel';
    sentinel.style.width = '100%';
    sentinel.style.height = '60px';
    sentinel.style.gridColumn = '1 / -1';
    sentinel.style.display = 'flex';
    sentinel.style.alignItems = 'center';
    sentinel.style.justifyContent = 'center';
    sentinel.style.color = 'var(--st-text-muted)';
    sentinel.style.fontSize = '14px';
    sentinel.textContent = 'Memuat berkas lainnya...';
    grid.appendChild(sentinel);

    if ('IntersectionObserver' in window) {
      gridObserver = new IntersectionObserver((entries) => {
        if (entries[0] && entries[0].isIntersecting) {
          renderNextChunk();
        }
      }, { rootMargin: '400px' });
      gridObserver.observe(sentinel);
    } else {
      while (renderedCount < activeRenderList.length) {
        renderNextChunk();
      }
    }
  }

  function removeSentinel() {
    if (gridObserver) {
      gridObserver.disconnect();
      gridObserver = null;
    }
    const sentinel = $('st-grid-sentinel');
    if (sentinel) sentinel.remove();
  }

  function renderSkeleton(forceResultPhotos = null) {
    isCurrentResultView = Array.isArray(forceResultPhotos);
    const source = isCurrentResultView ? forceResultPhotos : photos;
    if (currentMediaTypeFilter === 'photo') {
      activeRenderList = source.filter(p => p.mediaType !== 'video');
    } else if (currentMediaTypeFilter === 'video') {
      activeRenderList = source.filter(p => p.mediaType === 'video');
    } else {
      activeRenderList = source;
    }

    const grid = $('st-grid');
    grid.innerHTML = '';
    cardMap.clear();
    renderedCount = 0;
    weddingColElements = [];

    const isWedding = gallery && gallery.category === 'wedding';
    if (isWedding) {
      const colCount = getWeddingColumnCount();
      currentWeddingCols = colCount;
      const masonryWrap = document.createElement('div');
      masonryWrap.className = 'st-wedding-masonry';
      masonryWrap.id = 'st-wedding-masonry';
      for (let i = 0; i < colCount; i++) {
        const col = document.createElement('div');
        col.className = 'st-wedding-col';
        masonryWrap.appendChild(col);
        weddingColElements.push(col);
      }
      grid.appendChild(masonryWrap);
    }

    renderNextChunk();

    if (renderedCount < activeRenderList.length) {
      setupSentinel();
    }

    if (!isCurrentResultView) {
      checkStatus();
    }
    updateOpacity();
  }

  function updateOpacity() {
    const grid = $('st-grid');
    if (!grid) return;
    const limitReached = !inResultView && Boolean(gallery && gallery.maxSelect && sel.size >= gallery.maxSelect);
    grid.classList.toggle('st-limit-reached', limitReached);
    grid.classList.toggle('st-grid-locked', !inResultView && isLocked);
  }

  function toggle(id) {
    if (isLocked) {
      toast('Pilihan sudah dikunci. Hubungi editor jika ingin mengubah pilihan.', 'warning');
      return;
    }
    const targetItem = photos.find(p => p.id === id) || (activeRenderList && activeRenderList.find(p => p.id === id));
    if (targetItem && targetItem.fileMissing && !sel.has(id)) {
      alertModal({
        variant: 'warning',
        title: 'Foto Tidak Lagi Tersedia',
        message: `Berkas "${targetItem.name || 'ini'}" sudah dihapus atau dipindahkan dari Google Drive oleh studio sehingga tidak dapat dipilih.`,
        hint: 'Silakan pilih foto atau video lain yang masih tersedia di galeri.',
        primaryText: 'Mengerti'
      });
      return;
    }
    if (!sel.has(id) && gallery.maxSelect && sel.size >= gallery.maxSelect) {
      toast(`Maksimal pilihan adalah ${gallery.maxSelect} foto`, 'warning');
      return;
    }
    const willSelect = !sel.has(id);
    if (willSelect) sel.add(id);
    else sel.delete(id);

    const cardEl = cardMap.get(id);
    if (cardEl) cardEl.classList.toggle('st-selected', willSelect);

    updateOpacity();
    scheduleSaveIds();
    checkStatus();
    if ($('st-lb').classList.contains('st-open')) updateLbBtn();
  }

  let currentLbList = [];
  let currentLbResultMode = false;

  function openLb(i, list, isResult = false) {
    if (!list || !list.length) return;
    cur = i;
    currentLbList = list;
    currentLbResultMode = isResult;
    $('st-lb').classList.add('st-open');
    document.body.style.overflow = 'hidden';
    showLb();
  }

  function closeLb() {
    $('st-lb').classList.remove('st-open');
    $('st-lbimg').src = '';
    if ($('st-lbvideo')) $('st-lbvideo').src = '';
    document.body.style.overflow = '';
  }

  function prefetchLbNeighbors() {
    if (!currentLbList || currentLbList.length <= 1) return;
    const len = currentLbList.length;
    [(cur + 1) % len, (cur - 1 + len) % len].forEach(idx => {
      const item = currentLbList[idx];
      if (item && !item.fileMissing && item.mediaType !== 'video' && (item.srcLg || item.src)) {
        const pre = new Image();
        pre.referrerPolicy = 'no-referrer';
        pre.src = item.srcLg || item.src;
      }
    });
  }

  function showLb() {
    const p = currentLbList[cur];
    if (!p) return;
    const lbImg = $('st-lbimg');
    const lbVideo = $('st-lbvideo');
    const isVideo = p.mediaType === 'video';

    let missingNotice = $('st-lbMissingNotice');
    if (!missingNotice && $('st-lbContent')) {
      missingNotice = document.createElement('div');
      missingNotice.id = 'st-lbMissingNotice';
      missingNotice.style.cssText = 'color:#fbbf24; text-align:center; padding:32px 16px; font-size:16px; font-weight:600; display:none; flex-direction:column; align-items:center; gap:10px; max-width:420px;';
      missingNotice.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="48" height="48" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01" stroke-linecap="round"/></svg>
        <span style="font-size:18px;">Berkas Tidak Tersedia</span>
        <span style="font-size:13.5px; color:#d4d4d8; font-weight:normal; line-height:1.5;">File telah terhapus atau tidak tersedia lagi di Google Drive studio.</span>
      `;
      $('st-lbContent').appendChild(missingNotice);
    }
    if (missingNotice) missingNotice.style.display = 'none';

    if (p.fileMissing) {
      if (lbVideo) { lbVideo.style.display = 'none'; lbVideo.src = ''; }
      lbImg.style.display = 'none';
      lbImg.src = '';
      if (missingNotice) missingNotice.style.display = 'flex';
      $('st-lbname').textContent = `${p.name || '(berkas)'} (Tidak Tersedia)`;
      const dlBtn = $('st-lbDownloadBtn');
      if (dlBtn) dlBtn.style.display = 'none';
      if (!currentLbResultMode) {
        $('st-lbselBtn').style.display = 'inline-flex';
        updateLbBtn();
      } else {
        $('st-lbselBtn').style.display = 'none';
      }
      return;
    }

    if (isVideo) {
      lbImg.style.display = 'none';
      lbImg.src = '';
      if (lbVideo) {
        lbVideo.style.display = 'block';
        const prevUrl = p.previewUrl || `https://drive.google.com/file/d/${encodeURIComponent(p.id)}/preview`;
        lbVideo.src = prevUrl;
      }
    } else {
      if (lbVideo) {
        lbVideo.style.display = 'none';
        lbVideo.src = '';
      }
      lbImg.style.display = 'block';
      lbImg.referrerPolicy = 'no-referrer';
      const candidates = getImageCandidates(p, true);
      let attempt = 0;
      lbImg.onload = () => {
        if (missingNotice) missingNotice.style.display = 'none';
        lbImg.style.display = 'block';
      };
      lbImg.onerror = async () => {
        attempt++;
        if (attempt < candidates.length) {
          lbImg.src = candidates[attempt];
        } else {
          lbImg.style.display = 'none';
          const isDel = await checkProxyFileDeleted(p);
          if (isDel) p.fileMissing = true;
          if (missingNotice) missingNotice.style.display = 'flex';
        }
      };
      lbImg.src = candidates[0] || p.srcLg || p.src;
    }

    $('st-lbname').textContent = p.name;
    if (!isVideo) prefetchLbNeighbors();

    const allowDownloadLb = (currentLbResultMode || Boolean(gallery && gallery.allowDownload)) && !p.fileMissing;
    const dlBtn = $('st-lbDownloadBtn');
    const shareBtn = $('st-lbShareBtn');
    if (dlBtn) {
      if (allowDownloadLb) {
        dlBtn.style.display = 'inline-flex';
        dlBtn.disabled = false;
        dlBtn.textContent = isVideo ? '⬇ Unduh Video' : '⬇ Unduh Asli';
        dlBtn.onclick = async () => {
          if (!window.StudioZip) return;
          dlBtn.disabled = true;
          try {
            await window.StudioZip.downloadSingleFile(p, {
              onProgress: (prog) => {
                if (prog && prog.statusText) dlBtn.textContent = prog.statusText;
              }
            });
            toast(`Mengunduh ${p.name || 'berkas'}...`, 'success');
          } catch (err) {
            toast(err.message || 'Gagal mengunduh berkas', 'error');
            dlBtn.textContent = isVideo ? '⬇ Unduh Video' : '⬇ Unduh Asli';
          } finally {
            setTimeout(() => {
              dlBtn.disabled = false;
              dlBtn.textContent = isVideo ? '⬇ Unduh Video' : '⬇ Unduh Asli';
            }, 1400);
          }
        };
      } else {
        dlBtn.style.display = 'none';
        dlBtn.onclick = null;
      }
    }

    if (shareBtn) {
      const showShare = allowDownloadLb && !isVideo && window.StudioZip && window.StudioZip.canShareFiles();
      if (showShare) {
        shareBtn.style.display = 'inline-flex';
        shareBtn.disabled = false;
        shareBtn.textContent = 'Simpan ke Galeri';
        shareBtn.onclick = async () => {
          shareBtn.disabled = true;
          try {
            await window.StudioZip.downloadSingleFile(p, {
              preferShare: true,
              onProgress: (prog) => {
                if (prog && prog.statusText) shareBtn.textContent = prog.statusText;
              }
            });
          } catch (err) {
            toast(err.message || 'Gagal menyimpan berkas', 'error');
          } finally {
            setTimeout(() => {
              shareBtn.disabled = false;
              shareBtn.textContent = 'Simpan ke Galeri';
            }, 1400);
          }
        };
      } else {
        shareBtn.style.display = 'none';
        shareBtn.onclick = null;
      }
    }

    if (currentLbResultMode) {
      $('st-lbselBtn').style.display = 'none';
    } else {
      $('st-lbselBtn').style.display = 'inline-flex';
      updateLbBtn();
    }
  }

  function updateLbBtn() {
    const p = currentLbList[cur];
    if (!p) return;
    const isSelected = sel.has(p.id);
    const isVideo = p.mediaType === 'video';
    const itemLabel = isVideo ? 'video' : 'foto';
    const atLimit = !isSelected && gallery.maxSelect && sel.size >= gallery.maxSelect;
    const isUnavailable = Boolean(p.fileMissing && !isSelected);
    $('st-lbselBtn').textContent = isSelected
      ? `Batal pilih ${itemLabel}`
      : (isUnavailable ? 'Tidak Tersedia di Drive' : (atLimit ? `Batas penuh (${gallery.maxSelect})` : `Pilih ${itemLabel} ini`));
    $('st-lbselBtn').disabled = isLocked || atLimit || isUnavailable;
  }

  function exitResultView() {
    inResultView = false;
    currentMediaTypeFilter = 'all';
    $('st-title').textContent = gallery.title;
    const isWedding = gallery.category === 'wedding';
    $('st-subtitle').textContent = isWedding
      ? 'Pilih foto & video kenangan pernikahan Anda (Tanpa batas kuota). Pilihan tersimpan otomatis.'
      : 'Ketuk foto yang ingin diedit. Pilihan tersimpan otomatis.';
    if ($('st-resultBanner')) $('st-resultBanner').style.display = 'block';
    $('st-bottomBar').style.display = 'flex';
    const photoCount = photos.filter(p => p.mediaType !== 'video').length;
    const videoCount = photos.filter(p => p.mediaType === 'video').length;
    if ($('st-status')) {
      $('st-status').textContent = videoCount > 0
        ? `${photos.length} berkas ditemukan (${photoCount} foto, ${videoCount} video).`
        : `${photos.length} foto ditemukan.`;
    }
    renderFilterTabs();
    renderSkeleton();
  }

  let clientDlAbortCtrl = null;

  async function handleCardQuickDownload(btn, item) {
    if (!item || item.fileMissing || !window.StudioZip) return;
    if (btn.classList.contains('st-dl-card-btn--loading')) return;
    const origHtml = btn.innerHTML;
    btn.classList.add('st-dl-card-btn--loading');
    btn.disabled = true;
    try {
      await window.StudioZip.downloadSingleFile(item, {});
      btn.classList.remove('st-dl-card-btn--loading');
      btn.classList.add('st-dl-card-btn--done');
      btn.innerHTML = '✓';
      toast(`Mengunduh ${item.name || 'berkas'}...`, 'success');
      setTimeout(() => {
        btn.classList.remove('st-dl-card-btn--done');
        btn.innerHTML = origHtml;
        btn.disabled = false;
      }, 1600);
    } catch (err) {
      btn.classList.remove('st-dl-card-btn--loading');
      btn.innerHTML = origHtml;
      btn.disabled = false;
      toast(err.message || 'Gagal mengunduh berkas', 'error');
    }
  }

  function openClientDownloadModal(mode = 'result') {
    const dlg = $('st-clientDlDlg');
    if (!dlg || !window.StudioZip) return;

    const allSource = mode === 'result' ? resultPhotos : photos;
    const availableAll = allSource.filter(p => !p.fileMissing);
    const availableSelected = mode === 'result' ? [] : availableAll.filter(p => sel.has(p.id));
    let activeScope = (mode !== 'result' && availableSelected.length > 0) ? 'selected' : 'all';

    const getScopedItems = () => (activeScope === 'selected' ? availableSelected : availableAll);

    const renderModalBody = () => {
      const items = getScopedItems();
      const photoItems = items.filter(p => !window.StudioZip.isVideoItem(p));
      const videoItems = items.filter(p => window.StudioZip.isVideoItem(p));
      const isResultMode = mode === 'result';

      dlg.innerHTML = `
        <h2 id="st-clientDlTitle" style="margin-bottom: 6px;">${isResultMode ? 'Unduh Hasil Edit' : 'Pusat Unduhan Berkas'}</h2>
        <p class="st-text-muted" style="font-size: 13.5px; margin-bottom: 14px;">
          Semua berkas diunduh langsung dari server <strong>Google CDN</strong> dengan resolusi asli.
        </p>

        ${(!isResultMode && availableSelected.length > 0) ? `
          <div class="st-filter-tabs" id="st-clientDlScopeTabs" style="margin-bottom: 14px;">
            <button type="button" class="st-filter-tab ${activeScope === 'selected' ? 'st-active' : ''}" data-scope="selected">Pilihan Saya (${availableSelected.length})</button>
            <button type="button" class="st-filter-tab ${activeScope === 'all' ? 'st-active' : ''}" data-scope="all">Semua Berkas (${availableAll.length})</button>
          </div>
        ` : ''}

        <div class="st-download-stat-grid">
          <div class="st-download-stat-card">
            <span class="st-download-stat-label">Foto Siap Unduh</span>
            <span class="st-download-stat-val">${photoItems.length} Foto</span>
          </div>
          <div class="st-download-stat-card">
            <span class="st-download-stat-label">Video Siap Unduh</span>
            <span class="st-download-stat-val">${videoItems.length} Video</span>
          </div>
          <div class="st-download-stat-card">
            <span class="st-download-stat-label">Jalur Unduh</span>
            <span class="st-download-stat-val" style="color: #4ade80;">Google Direct</span>
          </div>
        </div>

        ${videoItems.length > 0 ? `
          <div class="st-client-dl-video-box">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 10px;">
              <div>
                <strong style="font-size: 13.5px;">Berkas Video (${videoItems.length})</strong>
                <div class="st-text-muted" style="font-size: 12px;">Video ukuran besar dialirkan langsung tanpa membebani RAM browser.</div>
              </div>
              <button type="button" class="st-btn st-btn-outline" id="st-cdlAllVideosBtn" style="height: 34px; font-size: 12.5px; padding: 0 12px;">⬇ Unduh Semua Video</button>
            </div>
            <div class="st-client-dl-video-list">
              ${videoItems.map((v, idx) => `
                <div class="st-client-dl-video-row">
                  <span class="st-client-dl-video-name" title="${esc(v.name)}">${esc(v.name)}</span>
                  <button type="button" class="st-btn st-btn-outline st-cdl-single-vid" data-vidx="${idx}" style="height: 30px; font-size: 12px; padding: 0 10px;">⬇ Unduh</button>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div id="st-cdlProgressSection" class="st-progress-wrap" style="display: none; margin-top: 14px;">
          <div class="st-progress-status-line">
            <span id="st-cdlStatusMain">Menyiapkan...</span>
            <span id="st-cdlStatusPercent" style="font-weight: 700;">0%</span>
          </div>
          <div class="st-progress-bar">
            <div class="st-progress-fill st-progress-fill--active" id="st-cdlProgressFill"></div>
          </div>
          <div class="st-progress-subline" id="st-cdlStatusSub">Menghubungkan ke Google CDN...</div>
        </div>

        <div id="st-cdlActions" style="display: flex; gap: 8px; justify-content: flex-end; margin-top: 18px; flex-wrap: wrap;">
          <button type="button" class="st-btn st-btn-outline" id="st-cdlCloseBtn">Tutup</button>
          ${photoItems.length > 0 ? `<button type="button" class="st-btn st-btn-outline" id="st-cdlDirectBtn">Unduh Foto Satu per Satu</button>` : ''}
          ${photoItems.length > 0 ? `<button type="button" class="st-btn st-btn-primary" id="st-cdlZipBtn">Unduh Paket ZIP (${photoItems.length} Foto)</button>` : ''}
        </div>
      `;

      let isDownloading = false;
      const scopeTabs = $('st-clientDlScopeTabs');
      if (scopeTabs) {
        scopeTabs.querySelectorAll('.st-filter-tab').forEach(tb => {
          tb.onclick = () => {
            if (isDownloading) return;
            activeScope = tb.dataset.scope;
            renderModalBody();
          };
        });
      }

      const closeBtn = $('st-cdlCloseBtn');
      const zipBtn = $('st-cdlZipBtn');
      const directBtn = $('st-cdlDirectBtn');
      const allVidBtn = $('st-cdlAllVideosBtn');
      const progressSection = $('st-cdlProgressSection');
      const progressFill = $('st-cdlProgressFill');
      const statusMain = $('st-cdlStatusMain');
      const statusPercent = $('st-cdlStatusPercent');
      const statusSub = $('st-cdlStatusSub');

      const cancelOrClose = () => {
        if (isDownloading && clientDlAbortCtrl) {
          clientDlAbortCtrl.abort();
          toast('Pengunduhan dibatalkan');
        }
        closeDialog('st-clientDlDlg');
      };

      if (closeBtn) closeBtn.onclick = cancelOrClose;

      openDialog('st-clientDlDlg', {
        onBeforeClose: () => {
          if (isDownloading && clientDlAbortCtrl) {
            clientDlAbortCtrl.abort();
            toast('Pengunduhan dibatalkan');
          }
          return true;
        }
      });

      dlg.querySelectorAll('.st-cdl-single-vid').forEach(btn => {
        btn.onclick = async () => {
          const v = videoItems[parseInt(btn.dataset.vidx, 10)];
          if (!v) return;
          btn.disabled = true;
          try {
            await window.StudioZip.downloadSingleFile(v, {});
            toast(`Mengunduh video ${v.name || ''}...`, 'success');
          } catch (err) {
            toast(err.message || 'Gagal mengunduh video', 'error');
          } finally {
            setTimeout(() => { btn.disabled = false; }, 1200);
          }
        };
      });

      const runTask = async (taskType) => {
        isDownloading = true;
        clientDlAbortCtrl = new AbortController();
        progressSection.style.display = 'flex';
        if (zipBtn) zipBtn.disabled = true;
        if (directBtn) directBtn.disabled = true;
        if (allVidBtn) allVidBtn.disabled = true;
        closeBtn.textContent = 'Batalkan';

        try {
          if (taskType === 'zip') {
            const res = await window.StudioZip.downloadGalleryZip({
              title: gallery?.title || 'Galeri',
              photos: photoItems,
              role: 'client',
              zipPrefix: isResultMode ? 'Hasil_Edit_' : 'Foto_',
              includeManifest: false,
              signal: clientDlAbortCtrl.signal,
              concurrency: 3,
              onProgress: (p) => {
                progressFill.style.width = `${p.percent}%`;
                statusPercent.textContent = `${p.percent}%`;
                if (p.phase === 'downloading') {
                  statusMain.textContent = `Mengunduh foto ${p.current} dari ${p.total}`;
                  const sizeStr = p.loadedBytes ? ` (${window.StudioZip.formatBytes(p.loadedBytes)})` : '';
                  const speedStr = p.speedBps ? ` · ${window.StudioZip.formatBytes(p.speedBps)}/dtk` : '';
                  statusSub.textContent = `Berkas: ${p.currentName}${sizeStr}${speedStr}`;
                } else if (p.phase === 'packing') {
                  statusMain.textContent = 'Mengemas arsip ZIP di browser...';
                  statusSub.textContent = p.currentName || 'Hampir selesai';
                } else if (p.phase === 'complete') {
                  statusMain.textContent = 'Pengunduhan Selesai!';
                  statusSub.textContent = p.currentName;
                  progressFill.classList.remove('st-progress-fill--active');
                }
              }
            });
            if (res && res.missingCount > 0) {
              toast(`${res.count} foto diunduh (${res.missingCount} berkas tidak tersedia dilewati).`, 'warning');
            } else if (res && res.zipNames && res.zipNames.length > 1) {
              toast(`Selesai! ${res.zipNames.length} bagian arsip ZIP berhasil diunduh.`, 'success');
            } else {
              toast('Paket ZIP berhasil diunduh!', 'success');
            }
          } else if (taskType === 'direct') {
            await window.StudioZip.downloadFilesDirect({
              photos: photoItems,
              signal: clientDlAbortCtrl.signal,
              delayMs: 550,
              onProgress: (p) => {
                progressFill.style.width = `${p.percent}%`;
                statusPercent.textContent = `${p.percent}%`;
                statusMain.textContent = `Mengunduh foto ${p.current} dari ${p.total}`;
                statusSub.textContent = p.currentName;
              }
            });
            statusMain.textContent = 'Pengunduhan Selesai!';
            progressFill.classList.remove('st-progress-fill--active');
            toast('Semua foto berhasil diunduh!', 'success');
          } else if (taskType === 'videos') {
            await window.StudioZip.downloadVideosQueue({
              videos: videoItems,
              signal: clientDlAbortCtrl.signal,
              onProgress: (p) => {
                progressFill.style.width = `${p.percent}%`;
                statusPercent.textContent = `${p.percent}%`;
                statusMain.textContent = p.phase === 'complete'
                  ? 'Semua Video Mulai Diunduh!'
                  : `Mengunduh video ${p.current} dari ${p.total}`;
                statusSub.textContent = p.currentName;
              }
            });
            progressFill.classList.remove('st-progress-fill--active');
            toast(`${videoItems.length} video mulai diunduh dari Google Drive.`, 'success');
          }
        } catch (err) {
          if (err.name === 'AbortError' || (err.message && err.message.includes('dibatalkan'))) {
            statusMain.textContent = 'Pengunduhan Dibatalkan';
            statusSub.textContent = 'Proses dihentikan.';
          } else {
            statusMain.textContent = 'Terjadi Kesalahan';
            statusSub.textContent = err.message || 'Gagal mengunduh dari Google Drive.';
            toast(err.message || 'Gagal mengunduh', 'error');
          }
          progressFill.style.backgroundColor = '#ef4444';
          progressFill.classList.remove('st-progress-fill--active');
        } finally {
          isDownloading = false;
          closeBtn.textContent = 'Tutup';
          if (zipBtn) zipBtn.disabled = false;
          if (directBtn) directBtn.disabled = false;
          if (allVidBtn) allVidBtn.disabled = false;
          closeBtn.onclick = () => closeDialog('st-clientDlDlg');
        }
      };

      if (zipBtn) zipBtn.onclick = () => runTask('zip');
      if (directBtn) directBtn.onclick = () => runTask('direct');
      if (allVidBtn) allVidBtn.onclick = () => runTask('videos');
    };

    renderModalBody();
  }

  function bindEvents() {
    if ($('st-pickDlBtn')) {
      $('st-pickDlBtn').onclick = () => openClientDownloadModal('selection');
    }

    $('st-grid').addEventListener('contextmenu', (e) => {
      if (!canClientDownloadCurrentView() && e.target.closest('.st-photo-card')) {
        e.preventDefault();
      }
    });

    $('st-lb').addEventListener('contextmenu', (e) => {
      if (!canClientDownloadCurrentView() && (e.target.id === 'st-lbimg' || e.target.closest('#st-lbContent'))) {
        e.preventDefault();
      }
    });

    $('st-grid').addEventListener('click', (e) => {
      const dlCardBtn = e.target.closest('.st-dl-card-btn');
      if (dlCardBtn) {
        e.stopPropagation();
        const card = dlCardBtn.closest('.st-photo-card');
        if (!card) return;
        const idx = parseInt(card.dataset.i, 10);
        const list = activeRenderList;
        if (list[idx]) handleCardQuickDownload(dlCardBtn, list[idx]);
        return;
      }

      const retryBtn = e.target.closest('.st-retry-img-btn');
      if (retryBtn) {
        e.stopPropagation();
        const card = retryBtn.closest('.st-photo-card');
        if (!card) return;
        const idx = parseInt(card.dataset.i, 10);
        const list = activeRenderList;
        if (list[idx]) {
          card.classList.remove('st-img-error', 'st-img-missing');
          attachCardImage(card, list[idx], idx, true);
        }
        return;
      }

      const card = e.target.closest('.st-photo-card');
      if (!card) return;
      const idx = parseInt(card.dataset.i, 10);
      const list = activeRenderList;
      if (!list[idx]) return;

      if (e.target.closest('.st-zoom-btn') || e.target.closest('.st-play-center-btn') || inResultView) {
        openLb(idx, list, inResultView);
      } else {
        toggle(list[idx].id);
      }
    });

    $('st-grid').addEventListener('keydown', (e) => {
      const card = e.target.closest('.st-photo-card');
      if (!card) return;
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const idx = parseInt(card.dataset.i, 10);
        const list = activeRenderList;
        if (!list[idx]) return;
        if (inResultView) openLb(idx, list, true);
        else toggle(list[idx].id);
      }
    });

    $('st-allBtn').onclick = () => {
      if (isLocked) return;
      const selectable = photos.filter(p => !p.fileMissing);
      if (gallery.maxSelect && selectable.length > gallery.maxSelect) {
        toast(`Maksimal pilihan adalah ${gallery.maxSelect} foto`, 'warning');
        return;
      }
      let added = 0;
      selectable.forEach(p => {
        if (!sel.has(p.id)) {
          sel.add(p.id);
          added++;
          const el = cardMap.get(p.id);
          if (el) el.classList.add('st-selected');
        }
      });
      updateOpacity();
      scheduleSaveIds();
      checkStatus();
      toast(`Semua ${selectable.length} berkas yang tersedia berhasil dipilih`, 'success');
    };

    $('st-resetBtn').onclick = async () => {
      if (isLocked || !sel.size) return;
      const ok = await confirmDialog({
        title: 'Hapus Semua Pilihan?',
        message: `Sebanyak ${sel.size} berkas yang sudah Anda pilih akan dibatalkan pilihannya.`,
        confirmText: 'Ya, Hapus Pilihan',
        cancelText: 'Batal',
        variant: 'danger'
      });
      if (ok) {
        sel.forEach(id => {
          const el = cardMap.get(id);
          if (el) el.classList.remove('st-selected');
        });
        sel.clear();
        updateOpacity();
        scheduleSaveIds();
        checkStatus();
        toast('Semua pilihan foto telah dihapus', 'info');
      }
    };

    const step = d => {
      if (!currentLbList.length) return;
      if ($('st-lbvideo')) $('st-lbvideo').src = '';
      cur = (cur + d + currentLbList.length) % currentLbList.length;
      showLb();
    };
    $('st-prevBtn').onclick = () => step(-1);
    $('st-nextBtn').onclick = () => step(1);
    $('st-closeBtn').onclick = closeLb;
    $('st-lbselBtn').onclick = () => {
      if (currentLbList[cur]) toggle(currentLbList[cur].id);
    };

    let touchStartX = 0;
    $('st-lbContent').addEventListener('touchstart', e => {
      if (e.changedTouches && e.changedTouches[0]) {
        touchStartX = e.changedTouches[0].screenX;
      }
    }, { passive: true });
    $('st-lbContent').addEventListener('touchend', e => {
      if (e.changedTouches && e.changedTouches[0]) {
        const dx = e.changedTouches[0].screenX - touchStartX;
        if (Math.abs(dx) > 40) step(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    document.addEventListener('keydown', e => {
      if (!$('st-lb').classList.contains('st-open')) return;
      if (e.key === 'ArrowLeft') step(-1);
      if (e.key === 'ArrowRight') step(1);
      if (e.key === 'Escape') closeLb();
    });

    $('st-note').addEventListener('input', () => {
      statusData.note = $('st-note').value;
      scheduleSaveNote();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushAutoSave(true);
      }
    });
    window.addEventListener('pagehide', () => {
      flushAutoSave(true);
    });

    $('st-sendBtn').onclick = () => {
      const hasVideos = photos.some(p => p.mediaType === 'video');
      const unitLabel = hasVideos ? 'berkas' : 'foto';
      $('st-dlgCount').textContent = sel.size + ' ' + unitLabel;
      $('st-note').value = statusData.note || '';
      $('st-dlgForm').style.display = 'block';
      $('st-dlgSuccess').style.display = 'none';
      openDialog('st-dlg');
    };

    $('st-closeDlgBtn').onclick = () => closeDialog('st-dlg');
    $('st-closeSuccessBtn').onclick = () => closeDialog('st-dlg');

    $('st-confirmSubmitBtn').onclick = async () => {
      if (idSaveTimer) { clearTimeout(idSaveTimer); idSaveTimer = null; }
      if (noteSaveTimer) { clearTimeout(noteSaveTimer); noteSaveTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      dirtyIds = false;
      dirtyNote = false;

      $('st-confirmSubmitBtn').disabled = true;
      try {
        const note = $('st-note').value;
        await apiFetch('/client/submit', {
          method: 'POST',
          body: JSON.stringify({ ids: [...sel], note })
        });
        statusData.status = 'submitted';
        statusData.note = note;
        isLocked = true;
        const curToken = sessionStorage.getItem('st_token');
        if (curToken) {
          try { localStorage.removeItem('st_draft_h_' + hashToken(curToken)); } catch (e) {}
        }
        setSaveStatus('Terkirim ✓', 'st-saved');
        checkStatus();
        updateOpacity();
        toast('Pilihan berkas berhasil dikirim & dikunci!', 'success');

        $('st-dlgForm').style.display = 'none';
        $('st-dlgSuccess').style.display = 'block';

        const waUrl = buildWaUrl(note);
        if (waUrl) {
          $('st-waBtn').href = waUrl;
          $('st-waBtn').style.display = 'flex';
        }
      } catch (e) {
        alertModal({
          variant: 'error',
          title: 'Gagal Mengirim Pilihan',
          message: e.message || 'Pilihan Anda belum berhasil dikirim ke server.',
          hint: 'Tenang, seluruh foto pilihan Anda tetap tersimpan aman di perangkat ini. Periksa koneksi internet Anda lalu tekan "Kirim Sekarang" kembali.',
          primaryText: 'Mengerti'
        });
      } finally {
        $('st-confirmSubmitBtn').disabled = false;
      }
    };

    if ($('st-showResultBtn')) {
      $('st-showResultBtn').onclick = async () => {
        const btn = $('st-showResultBtn');
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Memuat...';
        try {
          const res = await apiFetch('/client/result');
          inResultView = true;
          currentMediaTypeFilter = 'all';
          resultPhotos = sortByName(Array.isArray(res.files) ? res.files : []);
          const isWedding = gallery.category === 'wedding';
          $('st-title').textContent = 'Hasil Edit: ' + gallery.title;
          $('st-subtitle').textContent = isWedding
            ? 'Ketuk foto atau video untuk melihat atau mengunduh hasil edit pernikahan Anda.'
            : 'Ketuk foto untuk memperbesar atau mengunduh hasil edit.';
          const filesCount = resultPhotos.length;
          const photoCount = resultPhotos.filter(p => p.mediaType !== 'video').length;
          const videoCount = resultPhotos.filter(p => p.mediaType === 'video').length;

          if ($('st-pickDlWrap')) $('st-pickDlWrap').style.display = 'none';
          $('st-status').innerHTML = `
            <div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 8px;">
              <button type="button" class="st-btn st-btn-outline" id="st-backToSelectBtn">← Kembali ke Pilihan Berkas</button>
              ${filesCount > 0 ? `<button type="button" class="st-btn st-btn-primary" id="st-resultDlCenterBtn">⬇ Unduh Semua / Paket ZIP</button>` : ''}
            </div>
            <div class="st-text-muted">${filesCount ? (videoCount > 0 ? `${filesCount} berkas hasil edit (${photoCount} foto, ${videoCount} video).` : `${filesCount} foto hasil edit tersedia.`) : 'Belum ada berkas di folder hasil edit ini.'}</div>
          `;
          if ($('st-backToSelectBtn')) {
            $('st-backToSelectBtn').onclick = exitResultView;
          }
          if ($('st-resultDlCenterBtn')) {
            $('st-resultDlCenterBtn').onclick = () => openClientDownloadModal('result');
          }
          $('st-bottomBar').style.display = 'none';
          $('st-bannerContainer').style.display = 'none';
          if ($('st-resultBanner')) $('st-resultBanner').style.display = 'none';
          renderFilterTabs();
          renderSkeleton(resultPhotos);
        } catch (e) {
          const waUrl = buildWaLink(`Halo, saya tidak dapat membuka folder hasil edit untuk galeri "${gallery?.title || ''}".`);
          alertModal({
            variant: 'warning',
            title: 'Hasil Edit Belum Dapat Dimuat',
            message: e.message || 'Folder hasil edit tidak ditemukan atau belum dapat diakses.',
            hint: 'Silakan hubungi studio via WhatsApp jika Anda membutuhkan tautan hasil edit yang baru.',
            primaryText: 'Mengerti',
            secondaryText: waUrl ? 'Hubungi Studio' : '',
            secondaryHref: waUrl || ''
          });
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
      };
    }
  }

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!gallery || gallery.category !== 'wedding') return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const newColCount = getWeddingColumnCount();
      if (newColCount !== currentWeddingCols && photos.length > 0) {
        renderSkeleton(inResultView ? resultPhotos : null);
      }
    }, 150);
  });

  init();
})();
