/* studio-zip.js - Direct-to-Client Google CDN Downloader & Streaming ZIP Builder (0% Server Bandwidth) */
(function() {
  window.StudioZip = window.StudioZip || {};

  // Standard CRC32 table for zero-dependency native ZIP builder
  let crcTable = null;
  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[i] = c;
    }
    return crcTable;
  }

  function crc32(buf) {
    const table = getCrcTable();
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function getDosTime(date) {
    const d = date || new Date();
    const time = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
    const dt = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
    return { time, date: dt };
  }

  // Zero-dependency native ZIP builder (STORE mode, 0 compression for instant speed)
  async function buildNativeZipBlob(entries, onProgress) {
    const encoder = new TextEncoder();
    const dosTime = getDosTime();
    const localHeaders = [];
    const centralHeaders = [];
    let currentOffset = 0;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const nameBytes = encoder.encode(entry.name);
      const dataBytes = new Uint8Array(entry.data);
      const fileCrc = crc32(dataBytes);
      const size = dataBytes.length;

      const localHdr = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHdr.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, dosTime.time, true);
      lv.setUint16(12, dosTime.date, true);
      lv.setUint32(14, fileCrc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHdr.set(nameBytes, 30);

      const centralHdr = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHdr.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime.time, true);
      cv.setUint16(14, dosTime.date, true);
      cv.setUint32(16, fileCrc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, currentOffset, true);
      centralHdr.set(nameBytes, 46);

      localHeaders.push(localHdr, dataBytes);
      centralHeaders.push(centralHdr);
      currentOffset += localHdr.length + dataBytes.length;

      if (onProgress) {
        onProgress({ percent: Math.round(((i + 1) / entries.length) * 100) });
      }
    }

    const centralDirOffset = currentOffset;
    let centralDirSize = 0;
    centralHeaders.forEach(h => { centralDirSize += h.length; });

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralDirSize, true);
    ev.setUint32(16, centralDirOffset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localHeaders, ...centralHeaders, eocd], { type: 'application/zip' });
  }

  function isVideoItem(p) {
    if (!p) return false;
    return p.mediaType === 'video' ||
      (p.mime && p.mime.startsWith('video/')) ||
      /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(p.name || '');
  }

  function sanitizeFilename(name, fallbackIndex = 0, isVideo = false) {
    let clean = (name || '').trim().replace(/[\\/:*?"<>|]/g, '_');
    if (!clean) {
      clean = isVideo
        ? `video_${String(fallbackIndex + 1).padStart(3, '0')}.mp4`
        : `foto_${String(fallbackIndex + 1).padStart(3, '0')}.jpg`;
    }
    if (!/\.[a-zA-Z0-9]{2,5}$/.test(clean)) {
      clean += isVideo ? '.mp4' : '.jpg';
    }
    return clean;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1);
    return `${val} ${units[i]}`;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      if (a.parentNode) document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function triggerDirectUrlDownload(url, filename = '') {
    const a = document.createElement('a');
    a.href = url;
    if (filename) a.download = filename;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      if (a.parentNode) document.body.removeChild(a);
    }, 2000);
  }

  function triggerHiddenIframeDownload(url) {
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.src = url;
    document.body.appendChild(iframe);
    setTimeout(() => {
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
    }, 60000);
  }

  function canShareFiles() {
    try {
      if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function' || typeof File !== 'function') {
        return false;
      }
      const probe = new File(['x'], 'test.jpg', { type: 'image/jpeg' });
      return navigator.canShare({ files: [probe] });
    } catch {
      return false;
    }
  }

  // Google CDN candidates strictly targeting Google servers (0% app server load)
  function getDirectCdnUrls(photo) {
    const list = [];
    const pid = String(photo.id || '');
    if (pid.startsWith('demo')) {
      if (photo.downloadUrl) list.push(photo.downloadUrl);
      if (photo.srcLg) list.push(photo.srcLg);
      if (photo.src) list.push(photo.src);
      return [...new Set(list.filter(Boolean))];
    }
    if (photo.downloadUrl && !photo.downloadUrl.includes('drive.usercontent.google.com')) {
      list.push(photo.downloadUrl);
    }
    list.push(`https://lh3.googleusercontent.com/d/${encodeURIComponent(pid)}=s0`);
    list.push(`https://drive.google.com/thumbnail?id=${encodeURIComponent(pid)}&sz=w2500`);
    return [...new Set(list.filter(Boolean))];
  }

  function getDirectDownloadHref(photo) {
    if (!photo) return '#';
    if (photo.downloadFallbackUrl) return photo.downloadFallbackUrl;
    if (photo.downloadUrl && photo.downloadUrl.includes('drive.usercontent.google.com')) return photo.downloadUrl;
    const pid = String(photo.id || '');
    if (pid.startsWith('demo')) return photo.srcLg || photo.src || '#';
    return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(pid)}&export=download&confirm=t`;
  }

  async function fetchBufferWithProgress(url, signal, onChunk) {
    const resp = await fetch(url, {
      signal,
      referrerPolicy: 'no-referrer',
      mode: 'cors'
    });
    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }

    const contentType = resp.headers.get('content-type') || 'image/jpeg';
    const total = parseInt(resp.headers.get('content-length') || '0', 10) || 0;

    if (!resp.body || typeof resp.body.getReader !== 'function') {
      const buf = await resp.arrayBuffer();
      if (onChunk) onChunk(buf.byteLength, total || buf.byteLength, buf.byteLength);
      return { buffer: buf, contentType };
    }

    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        received += value.byteLength;
        if (onChunk) onChunk(value.byteLength, total, received);
      }
    }

    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { buffer: merged.buffer, contentType };
  }

  async function fetchWithRetry(url, signal, onChunk, maxRetries = 2) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal && signal.aborted) {
        throw new Error('Pengunduhan dibatalkan oleh pengguna.');
      }
      try {
        return await fetchBufferWithProgress(url, signal, onChunk);
      } catch (err) {
        lastErr = err;
        if (signal && signal.aborted) {
          throw new Error('Pengunduhan dibatalkan oleh pengguna.');
        }
        const retryable = !err.status || err.status === 429 || err.status >= 500;
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
        await new Promise(r => setTimeout(r, 500 * Math.pow(3, attempt)));
      }
    }
    throw lastErr || new Error('Gagal mengunduh dari Google CDN');
  }

  // ----------------------------------------------------
  // INSTANT SINGLE FILE DOWNLOAD (Photos via Blob / Videos via Direct Stream)
  // ----------------------------------------------------
  async function downloadSingleFile(item, options = {}) {
    if (!item) throw new Error('Berkas tidak ditemukan.');
    const {
      onProgress = () => {},
      signal = null,
      preferShare = false
    } = options;

    const isVideo = isVideoItem(item);
    const filename = sanitizeFilename(item.name, 0, isVideo);
    const isDemo = String(item.id || '').startsWith('demo');

    if (isVideo && !isDemo) {
      const videoUrl = item.downloadUrl || getDirectDownloadHref(item);
      onProgress({ percent: 100, statusText: 'Mengalirkan video dari Google Drive...' });
      const isIOS = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
      if (isIOS) {
        triggerDirectUrlDownload(videoUrl, filename);
      } else {
        triggerHiddenIframeDownload(videoUrl);
      }
      return { success: true, method: 'direct-video', filename };
    }

    const candidates = getDirectCdnUrls(item);
    for (const url of candidates) {
      if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan.');
      try {
        const { buffer, contentType } = await fetchWithRetry(url, signal, (_delta, total, received) => {
          const pct = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 50;
          onProgress({
            percent: pct,
            loadedBytes: received,
            totalBytes: total,
            statusText: total > 0 ? `Mengunduh ${pct}%...` : `Mengunduh (${formatBytes(received)})...`
          });
        }, 1);

        if (buffer && buffer.byteLength > 100) {
          const blob = new Blob([buffer], { type: contentType || item.mime || 'image/jpeg' });
          if (preferShare && canShareFiles()) {
            try {
              const fileObj = new File([blob], filename, { type: blob.type || 'image/jpeg' });
              if (navigator.canShare({ files: [fileObj] })) {
                await navigator.share({ files: [fileObj], title: filename });
                onProgress({ percent: 100, loadedBytes: buffer.byteLength, statusText: 'Tersimpan ✓' });
                return { success: true, method: 'web-share', filename };
              }
            } catch (shareErr) {
              if (shareErr && shareErr.name === 'AbortError') {
                return { success: false, cancelled: true, filename };
              }
            }
          }

          onProgress({ percent: 100, loadedBytes: buffer.byteLength, statusText: 'Tersimpan ✓' });
          triggerBlobDownload(blob, filename);
          return { success: true, method: 'blob', filename, bytes: buffer.byteLength };
        }
      } catch (err) {
        if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan.');
      }
    }

    // Fallback for CORS-restricted raw files (CR2/ARW/TIFF) directly to Google Drive download
    if (!isDemo) {
      const directHref = getDirectDownloadHref(item);
      triggerDirectUrlDownload(directHref, filename);
      onProgress({ percent: 100, statusText: 'Membuka unduhan langsung...' });
      return { success: true, method: 'direct-fallback', filename };
    }

    throw new Error(`Berkas "${filename}" tidak dapat diunduh dari Google Drive.`);
  }

  // Build ZIP archive helper (uses JSZip if loaded on Editor, or native STORE builder on Client)
  async function generateZipFromEntries(entries, onPackProgress) {
    if (typeof window.JSZip === 'function') {
      const zip = new window.JSZip();
      entries.forEach(entry => {
        zip.file(entry.name, entry.data, { binary: true });
      });
      return await zip.generateAsync({
        type: 'blob',
        compression: 'STORE'
      }, meta => {
        if (onPackProgress) onPackProgress(Math.round(meta.percent || 0));
      });
    }
    return await buildNativeZipBlob(entries, meta => {
      if (onPackProgress) onPackProgress(Math.round(meta.percent || 0));
    });
  }

  // ----------------------------------------------------
  // MAIN BATCH ZIP DOWNLOADER (0% Server RAM + Auto-Split Safe Memory)
  // ----------------------------------------------------
  async function downloadGalleryZip(options = {}) {
    const {
      title = 'Galeri',
      note = '',
      photos = [],
      onProgress = () => {},
      signal = null,
      concurrency = 3,
      role = 'editor',
      zipPrefix = role === 'client' ? 'Foto_' : 'Pilihan_'
    } = options;

    if (!photos || !photos.length) {
      throw new Error('Tidak ada berkas untuk diunduh.');
    }

    const photoList = photos.filter(p => !isVideoItem(p) && !p.fileMissing);
    const videoList = photos.filter(p => isVideoItem(p) && !p.fileMissing);
    const knownMissing = photos.filter(p => p.fileMissing).map(p => p.name || p.id);
    const total = photoList.length;

    let completedCount = 0;
    let totalLoadedBytes = 0;
    let currentPartBytes = 0;
    let currentPartEntries = [];
    let partIndex = 1;
    const emittedZipNames = [];
    const missingEntries = [...knownMissing];
    const usedNames = new Set();
    const startTime = Date.now();

    const isMobileScreen = typeof window !== 'undefined' && window.innerWidth < 768;
    const splitThresholdBytes = (options.maxPartMb || (isMobileScreen ? 350 : 750)) * 1024 * 1024;
    const cleanTitle = (title || 'Galeri').replace(/[^a-zA-Z0-9_\-\s]/g, '').trim().replace(/\s+/g, '_') || 'Galeri';

    const emitCurrentPartZip = async (isFinalPart) => {
      if (!currentPartEntries.length) return;
      const suffix = (isFinalPart && partIndex === 1) ? '' : `_Bagian_${partIndex}`;
      const zipName = `${zipPrefix}${cleanTitle}${suffix}.zip`;

      onProgress({
        phase: 'packing',
        percent: isFinalPart ? 96 : Math.min(94, Math.round((completedCount / Math.max(total, 1)) * 95)),
        current: completedCount,
        total,
        loadedBytes: totalLoadedBytes,
        partIndex,
        currentName: `Mengemas ${zipName}...`
      });

      const entriesToPack = currentPartEntries;
      currentPartEntries = [];
      currentPartBytes = 0;

      const zipBlob = await generateZipFromEntries(entriesToPack, pct => {
        onProgress({
          phase: 'packing',
          percent: isFinalPart ? (95 + Math.round((pct / 100) * 5)) : Math.min(94, Math.round((completedCount / Math.max(total, 1)) * 95)),
          current: completedCount,
          total,
          loadedBytes: totalLoadedBytes,
          partIndex,
          currentName: `Menyelesaikan ${zipName} (${pct}%)`
        });
      });

      triggerBlobDownload(zipBlob, zipName);
      emittedZipNames.push(zipName);
      partIndex++;
    };

    const preparedPhotos = photoList.map((p, idx) => {
      const baseName = sanitizeFilename(p.name, idx, false);
      let finalName = baseName;
      let dup = 1;
      while (usedNames.has(finalName.toLowerCase())) {
        const dotIdx = baseName.lastIndexOf('.');
        const namePart = dotIdx !== -1 ? baseName.slice(0, dotIdx) : baseName;
        const extPart = dotIdx !== -1 ? baseName.slice(dotIdx) : '.jpg';
        finalName = `${namePart} (${dup})${extPart}`;
        dup++;
      }
      usedNames.add(finalName.toLowerCase());
      return { ...p, cleanName: finalName, index: idx };
    });

    onProgress({
      phase: 'downloading',
      percent: 0,
      current: 0,
      total,
      loadedBytes: 0,
      speedBps: 0,
      currentName: total > 0 ? 'Menghubungkan ke server Google CDN...' : 'Menyiapkan arsip ZIP...'
    });

    let queueIndex = 0;
    let packChain = Promise.resolve();
    let totalPackedPhotos = 0;
    const allEntrySummaries = [];

    async function worker() {
      while (queueIndex < preparedPhotos.length) {
        if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan oleh pengguna.');
        const item = preparedPhotos[queueIndex++];
        const candidates = getDirectCdnUrls(item);
        let arrayBuffer = null;
        let lastErr = null;

        for (const url of candidates) {
          if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan oleh pengguna.');
          try {
            const { buffer } = await fetchWithRetry(url, signal, delta => {
              totalLoadedBytes += delta;
              const elapsedSec = Math.max(0.5, (Date.now() - startTime) / 1000);
              onProgress({
                phase: 'downloading',
                percent: Math.min(94, Math.round((completedCount / Math.max(total, 1)) * 95)),
                current: completedCount,
                total,
                loadedBytes: totalLoadedBytes,
                speedBps: Math.round(totalLoadedBytes / elapsedSec),
                currentName: item.cleanName
              });
            }, 2);
            if (buffer && buffer.byteLength > 100) {
              arrayBuffer = buffer;
              break;
            }
          } catch (err) {
            lastErr = err;
            if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan oleh pengguna.');
          }
        }

        if (!arrayBuffer) {
          console.warn(`[StudioZip] Berkas dilewati (terhapus/tidak tersedia): ${item.cleanName}`, lastErr?.message || '');
          missingEntries.push(item.cleanName);
          continue;
        }

        totalPackedPhotos++;
        completedCount++;
        allEntrySummaries.push({ name: item.cleanName, size: arrayBuffer.byteLength });

        await (packChain = packChain.then(async () => {
          currentPartEntries.push({ name: item.cleanName, data: arrayBuffer });
          currentPartBytes += arrayBuffer.byteLength;
          if (currentPartBytes >= splitThresholdBytes && queueIndex < preparedPhotos.length) {
            await emitCurrentPartZip(false);
          }
        }));

        const elapsedSec = Math.max(0.5, (Date.now() - startTime) / 1000);
        onProgress({
          phase: 'downloading',
          percent: Math.round((completedCount / Math.max(total, 1)) * 95),
          current: completedCount,
          total,
          loadedBytes: totalLoadedBytes,
          speedBps: Math.round(totalLoadedBytes / elapsedSec),
          currentName: item.cleanName
        });
      }
    }

    const poolSize = Math.max(1, Math.min(concurrency, Math.max(total, 1)));
    await Promise.all(Array.from({ length: total > 0 ? poolSize : 0 }, () => worker()));
    await packChain;

    if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan oleh pengguna.');

    if (totalPackedPhotos === 0 && photoList.length > 0) {
      throw new Error('Semua foto tidak dapat diunduh karena telah terhapus dari Google Drive atau aksesnya dibatasi.');
    }

    const encoder = new TextEncoder();

    if (missingEntries.length > 0) {
      const missingReportText = [
        '================================================================',
        'LAPORAN BERKAS TIDAK TERSEDIA / TERHAPUS DARI GOOGLE DRIVE',
        '================================================================',
        `Galeri        : ${title}`,
        `Waktu Unduh   : ${new Date().toLocaleString('id-ID')}`,
        `Total Berkas  : ${missingEntries.length} berkas tidak ditemukan di Google Drive`,
        '',
        'Berikut rincian berkas yang dilewati:',
        ...missingEntries.map((name, idx) => `${idx + 1}. ${name}`),
        '================================================================'
      ].join('\n');

      currentPartEntries.push({
        name: '_daftar_berkas_terhapus.txt',
        data: encoder.encode(missingReportText).buffer
      });
    }

    if (options.includeManifest !== false && (role === 'editor' || total === 0)) {
      const manifestText = [
        '========================================',
        'RINGKASAN BERKAS GALERI',
        '========================================',
        `Galeri        : ${title}`,
        `Tanggal Unduh : ${new Date().toLocaleString('id-ID')}`,
        `Total Foto    : ${totalPackedPhotos} dari ${photoList.length} foto berhasil dikemas`,
        videoList.length ? `Total Video   : ${videoList.length} video (unduh terpisah)` : '',
        (role === 'editor' && note) ? `Catatan Klien : ${note}\n` : '',
        '----------------------------------------',
        'Daftar Foto:',
        ...allEntrySummaries.map((e, idx) => `${idx + 1}. ${e.name} (${formatBytes(e.size)})`),
        ...(videoList.length ? [
          '----------------------------------------',
          'Tautan Unduh Langsung Video:',
          ...videoList.map((v, idx) => `${idx + 1}. ${v.name} -> ${getDirectDownloadHref(v)}`)
        ] : []),
        '========================================'
      ].filter(Boolean).join('\n');

      currentPartEntries.push({
        name: 'ringkasan_pilihan.txt',
        data: encoder.encode(manifestText).buffer
      });
    }

    if (currentPartEntries.length > 0) {
      await emitCurrentPartZip(true);
    }

    const primaryZipName = emittedZipNames[emittedZipNames.length - 1] || `${zipPrefix}${cleanTitle}.zip`;
    onProgress({
      phase: 'complete',
      percent: 100,
      current: completedCount,
      total,
      loadedBytes: totalLoadedBytes,
      currentName: emittedZipNames.length > 1
        ? `Selesai! ${emittedZipNames.length} arsip ZIP diunduh`
        : `Selesai! Mengunduh ${primaryZipName}`
    });

    return {
      success: true,
      count: totalPackedPhotos,
      missingCount: missingEntries.length,
      missingFiles: missingEntries,
      totalBytes: totalLoadedBytes,
      zipName: primaryZipName,
      zipNames: emittedZipNames
    };
  }

  // ----------------------------------------------------
  // SEQUENTIAL DIRECT VIDEO QUEUE (Hidden Iframe, Zero Popup Block)
  // ----------------------------------------------------
  async function downloadVideosQueue(options = {}) {
    const {
      videos = [],
      onProgress = () => {},
      signal = null,
      delayMs = 2000
    } = options;

    const validVideos = (videos || []).filter(v => !v.fileMissing && !String(v.id || '').startsWith('demo'));
    if (!validVideos.length) {
      throw new Error('Tidak ada berkas video aktif untuk diunduh.');
    }

    for (let i = 0; i < validVideos.length; i++) {
      if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan oleh pengguna.');
      const v = validVideos[i];
      const filename = sanitizeFilename(v.name, i, true);
      const url = v.downloadUrl || getDirectDownloadHref(v);

      onProgress({
        phase: 'downloading',
        percent: Math.round(((i + 1) / validVideos.length) * 100),
        current: i + 1,
        total: validVideos.length,
        currentName: filename
      });

      triggerHiddenIframeDownload(url);

      if (i < validVideos.length - 1) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          if (signal) {
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('Pengunduhan dibatalkan oleh pengguna.'));
            }, { once: true });
          }
        });
      }
    }

    onProgress({
      phase: 'complete',
      percent: 100,
      current: validVideos.length,
      total: validVideos.length,
      currentName: `${validVideos.length} video mulai diunduh dari Google Drive`
    });
    return { success: true, count: validVideos.length };
  }

  // Direct Multi-File Downloads
  async function downloadFilesDirect(options = {}) {
    const {
      photos = [],
      onProgress = () => {},
      signal = null,
      delayMs = 600
    } = options;

    const available = (photos || []).filter(p => !p.fileMissing);
    if (!available.length) throw new Error('Tidak ada berkas aktif untuk diunduh.');

    for (let i = 0; i < available.length; i++) {
      if (signal && signal.aborted) throw new Error('Pengunduhan dibatalkan.');
      const p = available[i];
      const isVid = isVideoItem(p);
      const filename = sanitizeFilename(p.name, i, isVid);

      onProgress({
        phase: 'downloading',
        percent: Math.round(((i + 1) / available.length) * 100),
        current: i + 1,
        total: available.length,
        currentName: filename
      });

      try {
        await downloadSingleFile(p, { signal });
      } catch {
        const directHref = getDirectDownloadHref(p);
        if (directHref && directHref !== '#') triggerHiddenIframeDownload(directHref);
      }

      if (i < available.length - 1) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, isVid ? Math.max(delayMs, 1800) : delayMs);
          if (signal) {
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('Pengunduhan dibatalkan.'));
            }, { once: true });
          }
        });
      }
    }
  }

  window.StudioZip.downloadGalleryZip = downloadGalleryZip;
  window.StudioZip.downloadFilesDirect = downloadFilesDirect;
  window.StudioZip.downloadSingleFile = downloadSingleFile;
  window.StudioZip.downloadVideosQueue = downloadVideosQueue;
  window.StudioZip.canShareFiles = canShareFiles;
  window.StudioZip.formatBytes = formatBytes;
  window.StudioZip.isVideoItem = isVideoItem;
  window.StudioZip.getDirectDownloadHref = getDirectDownloadHref;
})();
