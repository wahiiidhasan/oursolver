import {
  parsePages,
  fitSize,
  combineDimensions,
  calculateSquareBounds,
  formatChange,
  bytes,
  acceptFiles,
  SVG_PRESETS,
  FAVICON_SIZES,
  faviconFileName,
  buildFaviconHtml,
  buildWebManifest,
  createIco,
  dataUrlToBlob,
  parseSvgInfo,
  resolveSvgDimensions,
  prepareSvgForRender,
  createZip
} from './core.js?v=20261128';

const $ = s => document.querySelector(s);
const search = $('#tool-search');

// Lightweight scroll-reveal animation (gracefully visible if reduced-motion or no JS)
(() => {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const targets = document.querySelectorAll('.tool-card, .guide-card, .dark, .trust, .workbench, .aside');
  if (!targets.length || !('IntersectionObserver' in window)) return;
  document.documentElement.classList.add('js-anim');
  const io = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('in-view');
        io.unobserve(entry.target);
      }
    });
  }, { rootMargin: '0px 0px -24px 0px', threshold: 0.04 });
  targets.forEach((el, idx) => {
    el.style.setProperty('--stagger', `${Math.min(idx % 6, 5) * 45}ms`);
    io.observe(el);
  });
})();

function filter() {
  const q = search?.value.toLowerCase().trim() || '';
  const cat = $('.chip.active')?.dataset.filter || 'All';
  let count = 0;
  document.querySelectorAll('.tool-card').forEach(c => {
    c.hidden = !(c.textContent.toLowerCase().includes(q) && (cat === 'All' || c.dataset.category === cat));
    if (!c.hidden) count++;
  });
  if ($('#empty')) $('#empty').hidden = !!count;
}

search?.addEventListener('input', filter);

document.querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.chip').forEach(x => {
    x.classList.remove('active');
    x.setAttribute('aria-pressed', 'false');
  });
  b.classList.add('active');
  b.setAttribute('aria-pressed', 'true');
  filter();
}));

const root = $('[data-tool]');
if (root) {
  const tool = root.dataset.tool;
  const input = $('#files');
  const list = $('#file-list');
  const status = $('#status');
  const results = $('#results');
  const run = $('#run');

  const liveStage = $('#live-stage');
  const liveCanvas = $('#live-canvas');
  const liveDims = $('#live-dims');
  const liveHint = $('#live-hint');

  let files = [];
  let urls = [];
  let busy = false;
  let generation = 0;

  // Track orientation/crop state for crop-rotate-image
  let rotateDegrees = 0;
  let flipHorizontal = false;

  const isSvgTool = tool === 'svg-converter';
  const isFaviconTool = tool === 'make-favicons';

  const imageMode = [
    'resize-image',
    'compress-image',
    'convert-image',
    'crop-rotate-image',
    'combine-images',
    'square-image',
    'photo-for-forms',
    'svg-converter',
    'make-favicons',
    'images-to-pdf'
  ].includes(tool);

  const multi = ['merge-pdf', 'images-to-pdf', 'combine-images'].includes(tool);

  // Tools that apply the same settings to every selected file and give one result per file.
  const batch = [
    'resize-image',
    'compress-image',
    'convert-image',
    'crop-rotate-image',
    'square-image',
    'photo-for-forms',
    'svg-converter'
  ].includes(tool);

  // source file -> { box, urls, failed, blob, name } for the result card made from it (batch tools)
  const resultByFile = new Map();
  let batchZipUrl = null;
  let batchBar = null;

  // Which file the live preview shows (batch tools). Falls back to the first file.
  let activeFile = null;
  const current = () => (activeFile && files.includes(activeFile)) ? activeFile : files[0];

  function isSvgFile(f) {
    return !!f && (/\.svg$/i.test(f.name) || f.type === 'image/svg+xml');
  }

  function clearBatchBar() {
    if (batchZipUrl) {
      URL.revokeObjectURL(batchZipUrl);
      batchZipUrl = null;
    }
    if (batchBar) {
      batchBar.remove();
      batchBar = null;
    }
  }

  async function updateBatchDownloadBar() {
    clearBatchBar();
    if (!batch) return;
    const ready = [...resultByFile.values()].filter(e => !e.failed && e.blob && e.name);
    if (ready.length < 2) return;

    const entries = await Promise.all(ready.map(async e => ({
      name: e.name,
      data: new Uint8Array(await e.blob.arrayBuffer())
    })));
    const zipBytes = createZip(entries);
    const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
    batchZipUrl = URL.createObjectURL(zipBlob);

    const totalSize = ready.reduce((sum, e) => sum + e.blob.size, 0);
    const bar = document.createElement('div');
    bar.className = 'batch-download-bar';
    const info = document.createElement('div');
    info.className = 'batch-download-info';
    const title = document.createElement('strong');
    title.textContent = `${ready.length} processed images ready`;
    const sub = document.createElement('span');
    sub.textContent = `${bytes(totalSize)} total · Download all ${ready.length} images together in one ZIP`;
    info.append(title, sub);

    const a = document.createElement('a');
    a.href = batchZipUrl;
    a.download = `oursolver-${tool}-all.zip`;
    a.className = 'button batch-download-btn';
    a.textContent = 'Download all images (.zip) ↗';

    bar.append(info, a);
    batchBar = bar;
    results.prepend(bar);
  }

  function clearResults() {
    clearBatchBar();
    urls.forEach(URL.revokeObjectURL);
    urls = [];
    resultByFile.clear();
    results.replaceChildren();
  }

  function removeResult(file) {
    const entry = resultByFile.get(file);
    if (!entry) return;
    entry.urls.forEach(u => {
      URL.revokeObjectURL(u);
      const i = urls.indexOf(u);
      if (i > -1) urls.splice(i, 1);
    });
    entry.box.remove();
    resultByFile.delete(file);
  }

  // Removes an uploaded file and its result card, leaving every other file and result alone.
  function removeFile(file) {
    if (busy) return;
    const i = files.indexOf(file);
    if (i < 0) return;
    files.splice(i, 1);
    removeResult(file);
    updateBatchDownloadBar();
    generation++;
    render();
    message(files.length
      ? `${files.length} file${files.length === 1 ? '' : 's'} left. Adjust settings and run.`
      : 'No files selected. Choose a file to start.');
  }

  function resultHead(file) {
    const head = document.createElement('div');
    head.className = 'result-head';
    const title = document.createElement('strong');
    title.textContent = file.name;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'result-remove';
    x.textContent = '✕';
    x.title = 'Remove this file and its result';
    x.setAttribute('aria-label', `Remove ${file.name} and its result`);
    x.disabled = busy;
    x.onclick = () => removeFile(file);
    head.append(title, x);
    return head;
  }

  function showFailure(file, text) {
    const box = document.createElement('div');
    box.className = 'result result-error';
    box.append(resultHead(file));
    const p = document.createElement('p');
    p.className = 'error';
    p.textContent = text;
    box.append(p);
    resultByFile.set(file, { box, urls: [], failed: true });
    results.append(box);
  }

  function message(t, error = false) {
    status.textContent = t;
    status.classList.toggle('error', error);
  }

  const previewUrls = new Map();
  const bitmapCache = new Map();
  const svgCache = new Map();

  async function getSvgData(file) {
    if (svgCache.has(file)) return svgCache.get(file);
    const text = await file.text();
    const info = parseSvgInfo(text);
    const data = { text, ...info };
    svgCache.set(file, data);
    return data;
  }

  function loadSvgElement(svgString) {
    return new Promise((resolve, reject) => {
      const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(Error('Cannot render this SVG file. Check that it is a valid SVG graphic.'));
      };
      img.src = url;
    });
  }

  async function getBitmap(file) {
    if (bitmapCache.has(file)) return bitmapCache.get(file);
    const bmp = await decode(file);
    bitmapCache.set(file, bmp);
    return bmp;
  }

  function clearBitmapCache() {
    // Batch tools only preview one image at a time, so don't hold 30 decoded bitmaps in memory.
    const keep = batch ? [current()] : files;
    for (const [file, bmp] of bitmapCache) {
      if (!keep.includes(file)) {
        try { bmp.close(); } catch (e) {}
        bitmapCache.delete(file);
      }
    }
    for (const file of svgCache.keys()) {
      if (!files.includes(file)) svgCache.delete(file);
    }
  }

  // Helper: draw rounded-rect clip path on 2D canvas
  function roundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  // Helper: render a single square favicon canvas from either SVG or raster bitmap
  async function drawFaviconCanvas(sourceFile, size, { bg = 'transparent', padPct = 0, radiusPct = 0, forceOpaqueBg = false } = {}) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const radiusPx = (size / 2) * (Math.max(0, Math.min(100, radiusPct)) / 100);
    if (radiusPx > 0) {
      roundedRectPath(ctx, 0, 0, size, size, radiusPx);
      ctx.clip();
    }

    const effectiveBg = bg === 'transparent' ? (forceOpaqueBg ? '#ffffff' : 'transparent') : bg;
    if (effectiveBg !== 'transparent') {
      ctx.fillStyle = effectiveBg;
      ctx.fillRect(0, 0, size, size);
    }

    const safePad = Math.max(0, Math.min(0.35, padPct));
    const usable = Math.max(1, size * (1 - safePad * 2));

    if (isSvgFile(sourceFile)) {
      const svgData = await getSvgData(sourceFile);
      const scale = Math.min(usable / svgData.width, usable / svgData.height);
      const drawW = Math.max(1, Math.round(svgData.width * scale));
      const drawH = Math.max(1, Math.round(svgData.height * scale));
      const x = Math.round((size - drawW) / 2);
      const y = Math.round((size - drawH) / 2);
      const prepared = prepareSvgForRender(svgData.text, drawW, drawH, 'xMidYMid meet');
      const img = await loadSvgElement(prepared);
      ctx.drawImage(img, x, y, drawW, drawH);
    } else {
      const bmp = await getBitmap(sourceFile);
      const scale = Math.min(usable / bmp.width, usable / bmp.height);
      const drawW = Math.max(1, Math.round(bmp.width * scale));
      const drawH = Math.max(1, Math.round(bmp.height * scale));
      const x = Math.round((size - drawW) / 2);
      const y = Math.round((size - drawH) / 2);
      ctx.drawImage(bmp, x, y, drawW, drawH);
    }
    return c;
  }

  function getFaviconBgValue() {
    const mode = $('#fav-bg')?.value || 'transparent';
    if (mode === 'custom') return $('#fav-bg-color')?.value || '#ffffff';
    return mode;
  }

  function getSelectedFaviconSizes() {
    const sizes = new Set();
    document.querySelectorAll('input[name="fav-size"]:checked').forEach(cb => {
      const n = Number(cb.value);
      if (Number.isFinite(n) && n >= 8 && n <= 2048) sizes.add(Math.round(n));
    });
    // Also honor any un-added valid number left sitting in the custom input box
    const pendingVal = Number($('#fav-custom-size')?.value || 0);
    if (Number.isFinite(pendingVal) && pendingVal >= 8 && pendingVal <= 2048) {
      sizes.add(Math.round(pendingVal));
    }
    return [...sizes].sort((a, b) => a - b);
  }

  function getSelectedFaviconFormats() {
    const hasSvg = isSvgFile(files[0]);
    const fmts = [];
    document.querySelectorAll('input[name="fav-format"]:checked').forEach(cb => {
      if (cb.value === 'svg' && !hasSvg) return;
      fmts.push(cb.value);
    });
    return fmts;
  }

  function addCustomFaviconSize() {
    const inputEl = $('#fav-custom-size');
    const grid = $('#fav-size-grid');
    if (!inputEl || !grid) return;
    const raw = inputEl.value.trim();
    if (!raw) return;
    const size = Math.round(Number(raw));
    if (!Number.isFinite(size) || size < 8 || size > 2048) {
      message('Enter a custom size between 8 and 2048 px.', true);
      inputEl.focus();
      return;
    }

    // If size already exists in grid, check it and pulse-highlight it
    const existing = grid.querySelector(`input[name="fav-size"][value="${size}"]`);
    if (existing) {
      existing.checked = true;
      const tile = existing.closest('.fav-check');
      tile?.classList.remove('tile-flash');
      void tile?.offsetWidth;
      tile?.classList.add('tile-flash');
      inputEl.value = '';
      message(`${size} × ${size} px is selected.`);
      scheduleLivePreview();
      return;
    }

    const label = document.createElement('label');
    label.className = 'fav-check fav-custom-tile tile-flash';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.name = 'fav-size';
    cb.value = String(size);
    cb.checked = true;

    const text = document.createElement('span');
    text.className = 'fav-check-text';
    const strong = document.createElement('strong');
    strong.textContent = `${size} × ${size}`;
    const sub = document.createElement('span');
    sub.textContent = 'Custom size';
    text.append(strong, sub);

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'fav-tile-remove';
    rm.textContent = '×';
    rm.title = `Remove custom size ${size}×${size}`;
    rm.setAttribute('aria-label', `Remove custom size ${size} by ${size}`);
    rm.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      label.remove();
      scheduleLivePreview();
    });

    label.append(cb, text, rm);
    grid.append(label);
    inputEl.value = '';
    message(`Added custom size ${size} × ${size} px.`);
    scheduleLivePreview();
  }

  function syncFaviconSvgCheckbox() {
    if (!isFaviconTool) return;
    const svgCb = $('#fav-fmt-svg');
    const svgNote = $('#fav-svg-note');
    if (!svgCb) return;
    const hasSvg = isSvgFile(files[0]);
    svgCb.disabled = !hasSvg;
    if (!hasSvg) svgCb.checked = false;
    else if (!svgCb.dataset.userTouched) svgCb.checked = true;
    if (svgNote) {
      svgNote.textContent = hasSvg
        ? 'Included (sanitized vector favicon.svg)'
        : 'Upload an SVG source to export SVG';
    }
  }

  const selection = document.createElement('div');
  selection.className = 'selection-summary';
  selection.hidden = true;
  selection.setAttribute('role', 'status');
  selection.setAttribute('aria-live', 'polite');
  list.before(selection);

  const dropTitle = $('#drop strong');
  const originalDropTitle = dropTitle.textContent;

  // Helper to sync SVG width/height inputs when preset changes or active file changes
  async function syncSvgPresetDimensions() {
    if (!isSvgTool) return;
    const presetVal = $('#svg-preset')?.value || 'custom';
    const quickBtns = document.querySelectorAll('#svg-quick-presets button[data-preset]');
    quickBtns.forEach(b => b.classList.toggle('active', b.dataset.preset === presetVal));

    const def = SVG_PRESETS[presetVal];
    if (!def) return;
    if (def.mode === 'scale') {
      const active = current();
      if (active) {
        try {
          const info = await getSvgData(active);
          $('#svg-w').value = Math.max(1, Math.round(info.width * def.scale));
          $('#svg-h').value = Math.max(1, Math.round(info.height * def.scale));
        } catch (e) {}
      }
    } else {
      $('#svg-w').value = def.w;
      $('#svg-h').value = def.h;
    }
  }

  // Live interactive preview engine
  let previewTicket = 0;
  function scheduleLivePreview() {
    if (!imageMode || tool === 'images-to-pdf' || !files.length || !liveCanvas) {
      if (liveStage) liveStage.hidden = true;
      return;
    }
    if (liveStage) liveStage.hidden = false;
    previewTicket++;
    const currentTicket = previewTicket;
    requestAnimationFrame(() => renderLivePreview(currentTicket));
  }

  async function renderLivePreview(ticket) {
    if (ticket !== previewTicket || !files.length || !liveCanvas) return;
    try {
      if (tool === 'make-favicons') {
        const src = files[0];
        const bg = getFaviconBgValue();
        const padPct = Number($('#pad')?.value || 0) / 100;
        const radiusPct = Number($('#radius')?.value || 0);
        const sizes = getSelectedFaviconSizes();
        const formats = getSelectedFaviconFormats();

        const previewC = await drawFaviconCanvas(src, 256, { bg, padPct, radiusPct });
        if (ticket !== previewTicket) return;

        liveCanvas.width = 256;
        liveCanvas.height = 256;
        const ctx = liveCanvas.getContext('2d');
        ctx.clearRect(0, 0, 256, 256);
        ctx.drawImage(previewC, 0, 0);

        // Update mock browser tab (light & dark) and mobile home screen icons
        const dataUrl = previewC.toDataURL('image/png');
        document.querySelectorAll('.fav-mock-icon').forEach(img => {
          img.src = dataUrl;
        });

        const fmtSummary = formats.length ? formats.map(f => f.toUpperCase()).join(', ') : 'No format selected';
        if (liveDims) liveDims.textContent = `${sizes.length} size${sizes.length === 1 ? '' : 's'} · ${fmtSummary}`;
        if (liveHint) liveHint.textContent = `Padding: ${Math.round(padPct * 100)}% · Corners: ${radiusPct}% · Background: ${bg === 'transparent' ? 'Transparent' : bg.toUpperCase()}`;
      } else if (tool === 'svg-converter') {
        const svgData = await getSvgData(current());
        if (ticket !== previewTicket) return;
        const presetVal = $('#svg-preset')?.value || 'custom';
        const reqW = Number($('#svg-w')?.value || 500);
        const reqH = Number($('#svg-h')?.value || 500);
        const fitMode = $('#svg-fit')?.value || 'contain-canvas';
        const bg = $('#svg-bg')?.value || 'transparent';
        const padPct = Number($('#pad')?.value || 0) / 100;
        const outType = $('#format')?.value || 'image/png';

        const dims = resolveSvgDimensions(svgData.width, svgData.height, {
          preset: presetVal,
          width: reqW,
          height: reqH,
          fitMode,
          padPct
        });

        // Cap live preview canvas size to keep real-time interaction silky smooth while showing exact output dimensions in badge
        const maxPreviewSide = 1600;
        const previewScale = Math.min(1, maxPreviewSide / Math.max(dims.canvasW, dims.canvasH));
        const pCanvasW = Math.max(1, Math.round(dims.canvasW * previewScale));
        const pCanvasH = Math.max(1, Math.round(dims.canvasH * previewScale));
        const pDrawW = Math.max(1, Math.round(dims.drawW * previewScale));
        const pDrawH = Math.max(1, Math.round(dims.drawH * previewScale));
        const pX = Math.round(dims.x * previewScale);
        const pY = Math.round(dims.y * previewScale);

        const preserve = fitMode === 'stretch' ? 'none' : 'xMidYMid meet';
        const prepared = prepareSvgForRender(svgData.text, pDrawW, pDrawH, preserve);
        const img = await loadSvgElement(prepared);
        if (ticket !== previewTicket) return;

        liveCanvas.width = pCanvasW;
        liveCanvas.height = pCanvasH;
        const ctx = liveCanvas.getContext('2d');
        ctx.clearRect(0, 0, pCanvasW, pCanvasH);

        if (bg !== 'transparent' || outType === 'image/jpeg') {
          ctx.fillStyle = bg === 'transparent' ? '#ffffff' : bg;
          ctx.fillRect(0, 0, pCanvasW, pCanvasH);
        }

        ctx.drawImage(img, pX, pY, pDrawW, pDrawH);

        const fmtLabel = outType.split('/')[1].replace('jpeg', 'jpg').toUpperCase();
        const presetLabel = SVG_PRESETS[presetVal]?.label || 'Custom Dimensions';
        if (liveDims) liveDims.textContent = `${dims.canvasW} × ${dims.canvasH} px · ${fmtLabel}`;
        if (liveHint) liveHint.textContent = `${presetLabel} · Native SVG: ${svgData.width} × ${svgData.height} px · Padding: ${Math.round(padPct * 100)}%`;
      } else if (tool === 'crop-rotate-image') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        const aspect = $('#aspect')?.value || 'original';
        const straightenDeg = Number($('#angle')?.value || 0);

        let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
        if (aspect === '1:1') {
          const side = Math.min(sw, sh);
          sx = Math.round((sw - side) / 2);
          sy = Math.round((sh - side) / 2);
          sw = side;
          sh = side;
        } else if (aspect === '4:3' || aspect === '16:9' || aspect === '3:2') {
          const ratio = aspect === '4:3' ? 4 / 3 : aspect === '16:9' ? 16 / 9 : 3 / 2;
          if (sw / sh > ratio) {
            const targetW = Math.round(sh * ratio);
            sx = Math.round((sw - targetW) / 2);
            sw = targetW;
          } else {
            const targetH = Math.round(sw / ratio);
            sy = Math.round((sh - targetH) / 2);
            sh = targetH;
          }
        }

        const rad = ((rotateDegrees + straightenDeg) * Math.PI) / 180;
        const sin = Math.abs(Math.sin(rad));
        const cos = Math.abs(Math.cos(rad));
        const outW = Math.round(sw * cos + sh * sin);
        const outH = Math.round(sw * sin + sh * cos);

        liveCanvas.width = outW;
        liveCanvas.height = outH;
        const ctx = liveCanvas.getContext('2d');
        ctx.clearRect(0, 0, outW, outH);
        ctx.save();
        ctx.translate(outW / 2, outH / 2);
        ctx.rotate(rad);
        if (flipHorizontal) ctx.scale(-1, 1);
        ctx.drawImage(bmp, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
        ctx.restore();

        if (liveDims) liveDims.textContent = `${outW} × ${outH} px · ${aspect === 'original' ? 'Original Ratio' : aspect}`;
        if (liveHint) liveHint.textContent = `Rotation: ${rotateDegrees}° · Tilt: ${straightenDeg}° · Flip: ${flipHorizontal ? 'Horizontal' : 'None'}`;
      } else if (tool === 'square-image') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        const bgStyle = $('#square-bg')?.value || 'blur';
        const padPct = Number($('#pad')?.value || 0) / 100;
        const bounds = calculateSquareBounds(bmp.width, bmp.height, padPct);

        liveCanvas.width = bounds.size;
        liveCanvas.height = bounds.size;
        const ctx = liveCanvas.getContext('2d');
        ctx.clearRect(0, 0, bounds.size, bounds.size);

        if (bgStyle === 'blur') {
          ctx.save();
          ctx.filter = 'blur(24px) brightness(0.85)';
          ctx.drawImage(bmp, 0, 0, bounds.size, bounds.size);
          ctx.restore();
        } else if (bgStyle === 'white') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, bounds.size, bounds.size);
        } else if (bgStyle === 'black') {
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, bounds.size, bounds.size);
        }

        ctx.drawImage(bmp, bounds.x, bounds.y, bounds.drawW, bounds.drawH);
        if (liveDims) liveDims.textContent = `${bounds.size} × ${bounds.size} px (1:1 Square Canvas)`;
        if (liveHint) liveHint.textContent = `Background: ${bgStyle} · Inner Padding: ${Math.round(padPct * 100)}%`;
      } else if (tool === 'combine-images') {
        const bitmaps = await Promise.all(files.map(f => getBitmap(f)));
        if (ticket !== previewTicket) return;
        const dir = $('#direction')?.value || 'vertical';
        const gap = Number($('#gap')?.value || 0);
        const bg = $('#bg-color')?.value || 'transparent';
        const match = $('#match-size') ? $('#match-size').value !== 'original' : true;

        const sizes = bitmaps.map(b => ({ w: b.width, h: b.height }));
        const [totW, totH, items] = combineDimensions(sizes, dir, gap, match);

        liveCanvas.width = totW;
        liveCanvas.height = totH;
        const ctx = liveCanvas.getContext('2d');
        ctx.clearRect(0, 0, totW, totH);

        if (bg !== 'transparent') {
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, totW, totH);
        }

        let curOffset = 0;
        bitmaps.forEach((b, idx) => {
          const item = items[idx];
          if (dir === 'vertical') {
            const x = Math.round((totW - item.w) / 2);
            ctx.drawImage(b, 0, 0, b.width, b.height, x, curOffset, item.w, item.h);
            curOffset += item.h + gap;
          } else {
            const y = Math.round((totH - item.h) / 2);
            ctx.drawImage(b, 0, 0, b.width, b.height, curOffset, y, item.w, item.h);
            curOffset += item.w + gap;
          }
        });

        if (liveDims) liveDims.textContent = `${totW} × ${totH} px · ${files.length} images (${match ? (dir === 'vertical' ? 'Uniform Width' : 'Uniform Height') : 'Original Sizes'})`;
        if (liveHint) liveHint.textContent = `Direction: ${dir} · ${match ? (dir === 'vertical' ? 'Images scaled to match width' : 'Images scaled to match height') : 'Original dimensions'} · Gap: ${gap}px`;
      } else if (tool === 'photo-for-forms') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        const reqW = Number($('#form-w')?.value || 600);
        const reqH = Number($('#form-h')?.value || 600);
        const targetRatio = reqW / reqH;
        const curRatio = bmp.width / bmp.height;

        let sw = bmp.width, sh = bmp.height, sx = 0, sy = 0;
        if (curRatio > targetRatio) {
          sw = Math.round(bmp.height * targetRatio);
          sx = Math.round((bmp.width - sw) / 2);
        } else {
          sh = Math.round(bmp.width / targetRatio);
          sy = Math.round((bmp.height - sh) / 2);
        }

        liveCanvas.width = reqW;
        liveCanvas.height = reqH;
        const ctx = liveCanvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, reqW, reqH);
        ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, reqW, reqH);

        if (liveDims) liveDims.textContent = `${reqW} × ${reqH} px · Form Passport/ID Frame`;
        if (liveHint) liveHint.textContent = `Max limit: ≤ ${$('#form-kb')?.value || 240} KB`;
      } else if (tool === 'resize-image') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        const [w, h] = fitSize(bmp.width, bmp.height, Number($('#width')?.value || 1200), Number($('#height')?.value || 1200), $('#proportions')?.checked);
        liveCanvas.width = w;
        liveCanvas.height = h;
        const ctx = liveCanvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0, w, h);
        if (liveDims) liveDims.textContent = `${w} × ${h} px (${$('#proportions')?.checked ? 'Proportional Fit' : 'Exact'})`;
        if (liveHint) liveHint.textContent = `Original: ${bmp.width} × ${bmp.height} px`;
      } else if (tool === 'compress-image') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        const s = Number($('#scale')?.value || 100) / 100;
        const w = Math.round(bmp.width * s);
        const h = Math.round(bmp.height * s);
        liveCanvas.width = w;
        liveCanvas.height = h;
        const ctx = liveCanvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0, w, h);
        if (liveDims) liveDims.textContent = `${w} × ${h} px · Scale: ${Math.round(s * 100)}%`;
        if (liveHint) liveHint.textContent = `Quality: ${$('#quality')?.value || 85}% · Source: ${bmp.width} × ${bmp.height} px`;
      } else if (tool === 'convert-image') {
        const bmp = await getBitmap(current());
        if (ticket !== previewTicket) return;
        liveCanvas.width = bmp.width;
        liveCanvas.height = bmp.height;
        const ctx = liveCanvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        if (liveDims) liveDims.textContent = `${bmp.width} × ${bmp.height} px`;
        if (liveHint) liveHint.textContent = `Target Format: ${$('#format')?.value?.split('/')[1]?.toUpperCase()}`;
      }
      if (batch && files.length > 1 && liveHint) {
        liveHint.textContent += ` · Previewing ${current().name} (${files.indexOf(current()) + 1} of ${files.length})`;
      }
    } catch (e) {
      console.warn('Live preview render error:', e);
    }
  }

  function render() {
    clearBitmapCache();
    for (const [file, url] of previewUrls) {
      if (!files.includes(file)) {
        URL.revokeObjectURL(url);
        previewUrls.delete(file);
      }
    }
    const count = files.length;
    root.classList.toggle('has-files', count > 0);
    selection.hidden = !count;
    selection.replaceChildren();

    if (count) {
      const check = document.createElement('span');
      check.className = 'selection-check';
      check.textContent = '✓';
      check.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('div');
      const heading = document.createElement('strong');
      const detail = document.createElement('p');
      heading.textContent = `${count} file${count === 1 ? '' : 's'} selected`;
      detail.textContent = `${bytes(files.reduce((n, f) => n + f.size, 0))} total · Files stay on your device. ${multi ? 'Arrange sequence below, then inspect live preview.' : batch && count > 1 ? 'Every file gets the same settings. Click a thumbnail to preview it.' : 'Adjust settings below and inspect live preview.'}`;
      copy.append(heading, detail);
      selection.append(check, copy);
    }

    dropTitle.textContent = count ? (multi || batch ? 'Add more files if you need them' : 'Choose another file to replace this one') : originalDropTitle;
    list.replaceChildren();

    files.forEach((f, i) => {
      const row = document.createElement('li');
      row.className = 'selected-file';
      if (batch && f === current()) row.classList.add('is-active');
      const visual = document.createElement('div');
      visual.className = 'file-preview';
      if (batch) {
        visual.classList.add('clickable');
        visual.tabIndex = 0;
        visual.setAttribute('role', 'button');
        visual.setAttribute('aria-label', `Preview ${f.name}`);
        visual.title = 'Show this image in the live preview';
        const pick = async () => {
          if (busy || current() === f) return;
          activeFile = f;
          list.querySelectorAll('.selected-file').forEach((r, idx) => r.classList.toggle('is-active', files[idx] === f));
          clearBitmapCache();
          if (isSvgTool) await syncSvgPresetDimensions();
          scheduleLivePreview();
        };
        visual.onclick = pick;
        visual.onkeydown = e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            pick();
          }
        };
      }
      const badge = document.createElement('span');
      badge.className = 'file-type';
      badge.textContent = isSvgFile(f) ? 'SVG' : imageMode ? 'IMG' : 'PDF';
      visual.append(badge);

      if (imageMode) {
        if (!previewUrls.has(f)) {
          const blob = isSvgFile(f) && f.type !== 'image/svg+xml' ? new Blob([f], { type: 'image/svg+xml' }) : f;
          previewUrls.set(f, URL.createObjectURL(blob));
        }
        const img = document.createElement('img');
        img.src = previewUrls.get(f);
        img.alt = '';
        img.loading = 'lazy';
        img.onerror = () => img.remove();
        visual.append(img);
      }

      const info = document.createElement('div');
      info.className = 'file-info';
      const name = document.createElement('strong');
      name.textContent = f.name;
      const detail = document.createElement('p');
      detail.textContent = `${bytes(f.size)} · ${f.name.split('.').pop().toUpperCase()}`;
      const order = document.createElement('span');
      order.className = 'file-order';
      const made = resultByFile.get(f);
      order.textContent = multi ? `File ${i + 1} of ${count}` : batch ? `File ${i + 1} of ${count}${made ? (made.failed ? ' · Failed' : ' · Done ✓') : ''}` : 'Selected file';
      info.append(order, name, detail);

      const actions = document.createElement('div');
      actions.className = 'file-actions';
      for (const [label, delta] of [...(multi ? [['↑', -1], ['↓', 1]] : []), ['Remove', 0]]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = batch && delta === 0 ? '✕' : label;
        b.title = delta < 0 ? 'Move up' : delta > 0 ? 'Move down' : 'Remove file';
        b.setAttribute('aria-label', `${delta < 0 ? 'Move up' : delta > 0 ? 'Move down' : 'Remove'} ${f.name}`);
        b.disabled = busy || (delta < 0 && i === 0) || (delta > 0 && i === count - 1);
        b.onclick = () => {
          if (busy) return;
          if (batch) {
            removeFile(f);
            return;
          }
          if (delta) [files[i], files[i + delta]] = [files[i + delta], files[i]];
          else files.splice(i, 1);
          generation++;
          clearResults();
          if (isFaviconTool) syncFaviconSvgCheckbox();
          render();
          message(files.length ? `${files.length} file${files.length === 1 ? '' : 's'} ready. Adjust settings and run.` : 'No files selected. Choose a file to start.');
          scheduleLivePreview();
        };
        actions.append(b);
      }
      row.append(visual, info, actions);
      list.append(row);
    });

    run.disabled = busy || !count;
    scheduleLivePreview();
  }

  async function select(incoming) {
    if (busy) return;
    generation++;
    const ticket = generation;
    if (!batch) clearResults();
    const a = Array.from(incoming);
    if (!a.length) return;

    if (batch) {
      // Add to the current list. Results already made for other files stay where they are.
      const validRe = isSvgTool ? /\.svg$/i : /\.(jpe?g|png|webp)$/i;
      const typeLabel = isSvgTool ? 'use SVG files' : 'use JPG, PNG, or WebP';
      const { accepted, skipped } = acceptFiles(files, a, { valid: validRe });
      const plural = n => `${n} file${n === 1 ? '' : 's'}`;
      const notes = [];
      if (skipped.type) notes.push(`${plural(skipped.type)} skipped (${typeLabel})`);
      if (skipped.size) notes.push(`${plural(skipped.size)} skipped (over 30 MB each)`);
      if (skipped.duplicate) notes.push(`${plural(skipped.duplicate)} skipped (already added)`);
      if (skipped.count) notes.push(`${plural(skipped.count)} skipped (30 files maximum)`);
      if (skipped.total) notes.push(`${plural(skipped.total)} skipped (100 MB total limit)`);
      if (!accepted.length) {
        message(`${notes.join('. ')}.`, true);
        return;
      }
      const wasEmpty = !files.length;
      files = [...files, ...accepted];
      render();
      message(`${plural(accepted.length)} added, ${files.length} ready. Live preview updated.${notes.length ? ' ' + notes.join('. ') + '.' : ''}`);

      // Auto-fill original dimensions from the first image only, so later additions don't overwrite edits
      if (tool === 'resize-image' && wasEmpty) {
        try {
          const bmp = await getBitmap(files[0]);
          if (ticket === generation) {
            $('#width').value = bmp.width;
            $('#height').value = bmp.height;
            message(`Loaded: ${bmp.width} × ${bmp.height} px. Live preview ready.`);
            scheduleLivePreview();
          }
        } catch (e) {}
      } else if (tool === 'svg-converter' && wasEmpty) {
        try {
          const info = await getSvgData(files[0]);
          if (ticket === generation) {
            await syncSvgPresetDimensions();
            message(`SVG loaded (native ${info.width} × ${info.height} px). Live preview ready.${notes.length ? ' ' + notes.join('. ') + '.' : ''}`);
            scheduleLivePreview();
          }
        } catch (e) {
          if (ticket === generation) {
            message(e.message || 'This file does not appear to be a valid SVG.', true);
          }
        }
      }
      return;
    }

    const valid = isFaviconTool
      ? /\.(svg|png|jpe?g|webp)$/i
      : imageMode
        ? /\.(jpe?g|png|webp)$/i
        : /\.pdf$/i;

    if (a.some(f => !valid.test(f.name))) {
      message(
        isFaviconTool
          ? 'Choose an SVG, PNG, JPG, or WebP icon file.'
          : imageMode
            ? 'Choose JPG, PNG, or WebP files.'
            : 'Choose PDF files.',
        true
      );
      return;
    }

    const next = multi ? [...files, ...a] : a.slice(0, 1);
    if (next.length > 30 || next.some(f => f.size > 30 * 1024 * 1024) || next.reduce((n, f) => n + f.size, 0) > 100 * 1024 * 1024) {
      message('Use up to 30 files, 30 MB per file, and 100 MB total.', true);
      return;
    }

    files = next;
    if (isFaviconTool) syncFaviconSvgCheckbox();
    render();
    message(`${files.length} file${files.length === 1 ? '' : 's'} ready. Live preview updated.`);

    if (isFaviconTool && files[0] && isSvgFile(files[0])) {
      try {
        const info = await getSvgData(files[0]);
        if (ticket === generation) {
          message(`SVG icon loaded (native ${info.width} × ${info.height} px). Select sizes & formats, then generate your favicon kit.`);
        }
      } catch (e) {
        if (ticket === generation) message(e.message || 'This file does not appear to be a valid SVG.', true);
      }
    }

    if (tool === 'organize-pdf' && files[0]) {
      try {
        const doc = await PDFLib.PDFDocument.load(await files[0].arrayBuffer());
        if (ticket !== generation) return;
        $('#pages').value = `1-${doc.getPageCount()}`;
        message(`${doc.getPageCount()} pages detected. Enter the page order you want.`);
      } catch (e) {
        if (ticket === generation) message('This PDF cannot be opened. It may be encrypted or damaged.', true);
      }
    }
  }

  input.addEventListener('change', () => {
    select(input.files);
    input.value = '';
  });

  // Global Ctrl+V clipboard paste support
  window.addEventListener('paste', e => {
    // Do not intercept paste inside text/number inputs
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName) && e.target.type !== 'file') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const pasted = [];
    for (let i = 0; i < items.length; i++) {
      if ((isSvgTool || isFaviconTool) && items[i].type === 'image/svg+xml') {
        const f = items[i].getAsFile();
        if (f) {
          pasted.push(new File([f], `pasted-${Date.now()}.svg`, { type: 'image/svg+xml' }));
        }
      } else if (!isSvgTool && items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) {
          const ext = f.type.split('/')[1] || 'png';
          const named = new File([f], `pasted-${Date.now()}.${ext}`, { type: f.type });
          pasted.push(named);
        }
      }
    }
    if (!pasted.length && (isSvgTool || isFaviconTool)) {
      const text = e.clipboardData?.getData('text/plain')?.trim() || '';
      if (/<svg[\s>]/i.test(text)) {
        pasted.push(new File([text], `pasted-${Date.now()}.svg`, { type: 'image/svg+xml' }));
      }
    }
    if (pasted.length && imageMode) {
      e.preventDefault();
      select(pasted);
      message(`${pasted.length} ${isSvgTool ? 'SVG' : 'image'} pasted from clipboard! Live preview ready.`);
    }
  });

  const drop = $('#drop');
  for (const event of ['dragenter', 'dragover']) drop.addEventListener(event, e => {
    e.preventDefault();
    drop.classList.add('drag');
  });
  for (const event of ['dragleave', 'drop']) drop.addEventListener(event, e => {
    e.preventDefault();
    drop.classList.remove('drag');
  });
  drop.addEventListener('drop', e => select(e.dataTransfer.files));

  $('#clear').onclick = () => {
    if (busy) return;
    generation++;
    files = [];
    activeFile = null;
    rotateDegrees = 0;
    flipHorizontal = false;
    clearResults();
    if (isFaviconTool) syncFaviconSvgCheckbox();
    render();
    if (liveStage) liveStage.hidden = true;
    message('Files cleared. Choose a file or paste from clipboard (Ctrl+V) to start.');
  };

  // Slider and input feedback listeners that trigger live preview updates
  const quality = $('#quality');
  quality?.addEventListener('input', () => {
    $('#quality-value').textContent = `${quality.value}%`;
    scheduleLivePreview();
  });

  const scale = $('#scale');
  scale?.addEventListener('input', () => {
    $('#scale-value').textContent = `${scale.value}%`;
    scheduleLivePreview();
  });

  const pad = $('#pad');
  pad?.addEventListener('input', () => {
    $('#pad-value').textContent = `${pad.value}%`;
    scheduleLivePreview();
  });

  const radius = $('#radius');
  radius?.addEventListener('input', () => {
    $('#radius-value').textContent = `${radius.value}%`;
    scheduleLivePreview();
  });

  const angle = $('#angle');
  angle?.addEventListener('input', () => {
    $('#angle-value').textContent = `${angle.value}°`;
    scheduleLivePreview();
  });

  // Watch all field changes for instant real-time live preview updates
  const fieldsContainer = $('.fields');
  fieldsContainer?.addEventListener('input', scheduleLivePreview);
  fieldsContainer?.addEventListener('change', scheduleLivePreview);

  // Favicon Maker specific controls
  if (isFaviconTool) {
    const favBg = $('#fav-bg');
    const favBgColorWrap = $('#fav-bg-color-wrap');
    favBg?.addEventListener('change', () => {
      if (favBgColorWrap) favBgColorWrap.hidden = favBg.value !== 'custom';
      scheduleLivePreview();
    });

    $('#fav-fmt-svg')?.addEventListener('change', e => {
      e.target.dataset.userTouched = '1';
    });

    $('#fav-add-size')?.addEventListener('click', addCustomFaviconSize);
    $('#fav-custom-size')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addCustomFaviconSize();
      }
    });

    const presets = {
      essential: [16, 32, 48, 180, 192, 512],
      browser: [16, 32, 48, 64],
      all: FAVICON_SIZES.map(x => x.size),
      none: []
    };

    document.querySelectorAll('#fav-quick-presets button[data-bundle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const listSizes = presets[btn.dataset.bundle] || [];
        document.querySelectorAll('input[name="fav-size"]').forEach(cb => {
          cb.checked = listSizes.includes(Number(cb.value));
        });
        document.querySelectorAll('#fav-quick-presets button[data-bundle]').forEach(b => b.classList.toggle('active', b === btn));
        scheduleLivePreview();
      });
    });

    syncFaviconSvgCheckbox();
  }

  // Crop & rotate live interaction buttons
  $('#btn-rot-left')?.addEventListener('click', () => {
    rotateDegrees = (rotateDegrees - 90 + 360) % 360;
    scheduleLivePreview();
    message(`Rotated left 90° (Total: ${rotateDegrees}°).`);
  });

  $('#btn-rot-right')?.addEventListener('click', () => {
    rotateDegrees = (rotateDegrees + 90) % 360;
    scheduleLivePreview();
    message(`Rotated right 90° (Total: ${rotateDegrees}°).`);
  });

  $('#btn-flip')?.addEventListener('click', () => {
    flipHorizontal = !flipHorizontal;
    scheduleLivePreview();
    message(`Horizontal flip: ${flipHorizontal ? 'ON' : 'OFF'}.`);
  });

  // Preset selector for photo-for-forms
  const preset = $('#preset');
  preset?.addEventListener('change', () => {
    const val = preset.value;
    if (val === 'us-visa') {
      $('#form-w').value = 600;
      $('#form-h').value = 600;
      $('#form-kb').value = 240;
    } else if (val === 'passport-2x2') {
      $('#form-w').value = 600;
      $('#form-h').value = 600;
      $('#form-kb').value = 200;
    } else if (val === 'id-card') {
      $('#form-w').value = 400;
      $('#form-h').value = 514;
      $('#form-kb').value = 100;
    } else if (val === 'avatar') {
      $('#form-w').value = 400;
      $('#form-h').value = 400;
      $('#form-kb').value = 50;
    }
    scheduleLivePreview();
  });

  // SVG Converter preset and manual width/height listeners
  const svgPreset = $('#svg-preset');
  const svgW = $('#svg-w');
  const svgH = $('#svg-h');

  svgPreset?.addEventListener('change', async () => {
    await syncSvgPresetDimensions();
    scheduleLivePreview();
  });

  document.querySelectorAll('#svg-quick-presets button[data-preset]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!svgPreset) return;
      svgPreset.value = btn.dataset.preset;
      await syncSvgPresetDimensions();
      scheduleLivePreview();
    });
  });

  const onManualSvgDim = () => {
    if (!svgPreset) return;
    svgPreset.value = 'custom';
    document.querySelectorAll('#svg-quick-presets button[data-preset]').forEach(b => b.classList.remove('active'));
    scheduleLivePreview();
  };
  svgW?.addEventListener('input', onManualSvgDim);
  svgH?.addEventListener('input', onManualSvgDim);

  async function decode(file) {
    const bitmap = await createImageBitmap(file);
    if (bitmap.width * bitmap.height > 40000000) {
      bitmap.close();
      throw Error('This image exceeds 40 megapixels. Choose a smaller image.');
    }
    return bitmap;
  }

  function canvasBlob(c, type, q) {
    return new Promise((resolve, reject) => c.toBlob(b => b && b.type === type ? resolve(b) : reject(Error('Your browser cannot export this format. Try PNG or JPG.')), type, q));
  }

  function download(blob, name, detail, { preview = false, origW = 0, origH = 0, origSize = 0, outW = 0, outH = 0, checklist = [], owner = null } = {}) {
    const url = URL.createObjectURL(blob);
    urls.push(url);
    const box = document.createElement('div');
    box.className = 'result';
    if (owner) {
      resultByFile.set(owner, { box, urls: [url], failed: false, blob, name });
      if (batch) box.append(resultHead(owner));
    }

    if (preview) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = 'Processed image preview';
      box.append(img);
    }

    if (origW && origH && origSize && outW && outH) {
      const comp = document.createElement('div');
      comp.className = 'comp-box';
      const changeText = formatChange(origSize, blob.size);
      comp.innerHTML = `
        <div class="comp-col">
          <span class="micro">${isSvgTool ? 'ORIGINAL SVG' : 'ORIGINAL'}</span>
          <strong>${origW} × ${origH} px</strong>
          <p>${bytes(origSize)}</p>
        </div>
        <div class="comp-arrow" aria-hidden="true">→</div>
        <div class="comp-col">
          <span class="micro">RESULT</span>
          <strong>${outW} × ${outH} px</strong>
          <p>${bytes(blob.size)} <span class="comp-badge">${changeText}</span></p>
        </div>
      `;
      box.append(comp);
    } else {
      const p = document.createElement('p');
      p.textContent = detail;
      box.append(p);
    }

    if (checklist && checklist.length) {
      const ul = document.createElement('ul');
      ul.className = 'checklist';
      checklist.forEach(item => {
        const li = document.createElement('li');
        li.className = `check-item ${item.pass ? 'check-pass' : 'check-fail'}`;
        li.innerHTML = `<span>${item.pass ? '✓' : '✗'}</span> <span>${item.label}</span>`;
        ul.append(li);
      });
      box.append(ul);
    }

    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.className = 'button';
    a.textContent = `Download ${name}`;
    box.append(a);

    // Inter-tool handoff: "Send to another tool"
    if (imageMode && tool !== 'images-to-pdf' && !isFaviconTool) {
      const transfer = document.createElement('div');
      transfer.className = 'transfer-card';
      const tTitle = document.createElement('span');
      tTitle.className = 'transfer-title';
      tTitle.textContent = 'Next step with this file:';
      transfer.append(tTitle);

      const btns = document.createElement('div');
      btns.className = 'transfer-btns';
      const targets = [
        { slug: 'compress-image', name: 'Send to Compress ↗' },
        { slug: 'resize-image', name: 'Send to Resize ↗' },
        { slug: 'crop-rotate-image', name: 'Send to Crop & Rotate ↗' },
        { slug: 'square-image', name: 'Make Square ↗' },
        { slug: 'make-favicons', name: 'Make Favicons ↗' },
        { slug: 'convert-image', name: 'Convert Format ↗' }
      ].filter(t => t.slug !== tool);

      targets.forEach(t => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'transfer-btn';
        btn.textContent = t.name;
        btn.onclick = () => {
          const reader = new FileReader();
          reader.onload = () => {
            try {
              sessionStorage.setItem('oursolver_transfer', JSON.stringify({
                data: reader.result,
                name: name,
                type: blob.type
              }));
              window.location.href = `/tools/${t.slug}/`;
            } catch (err) {
              message('This file is too large for automatic browser handoff (>3.5 MB). Download it above and open it in the next tool.', true);
            }
          };
          reader.readAsDataURL(blob);
        };
        btns.append(btn);
      });
      transfer.append(btns);
      box.append(transfer);
    }

    results.append(box);
  }

  // Check for incoming transferred file from previous tool (CSP-safe base64 decode)
  try {
    const pending = sessionStorage.getItem('oursolver_transfer');
    if (pending && imageMode && tool !== 'images-to-pdf' && !isSvgTool) {
      const { data, name, type } = JSON.parse(pending);
      sessionStorage.removeItem('oursolver_transfer');
      const b = dataUrlToBlob(data, type || 'image/png');
      const transferredFile = new File([b], name, { type: b.type || type });
      select([transferredFile]);
      message('Image loaded from previous tool. Adjust settings and run!');
    }
  } catch (e) {
    sessionStorage.removeItem('oursolver_transfer');
  }

  // Renders one image with the current settings and returns what download() needs.
  async function processImage(file) {
    if (tool === 'svg-converter') {
      const svgData = await getSvgData(file);
      const origW = svgData.width;
      const origH = svgData.height;
      const origSize = file.size;
      const presetVal = $('#svg-preset')?.value || 'custom';
      const reqW = Number($('#svg-w')?.value || 500);
      const reqH = Number($('#svg-h')?.value || 500);
      const fitMode = $('#svg-fit')?.value || 'contain-canvas';
      const bg = $('#svg-bg')?.value || 'transparent';
      const padPct = Number($('#pad')?.value || 0) / 100;
      const type = $('#format')?.value || 'image/png';
      const qVal = Number(quality?.value || 92) / 100;

      const dims = resolveSvgDimensions(origW, origH, {
        preset: presetVal,
        width: reqW,
        height: reqH,
        fitMode,
        padPct
      });

      const w = dims.canvasW;
      const h = dims.canvasH;
      if (w * h > 40000000 || w > 12000 || h > 12000) {
        throw Error('Output dimensions must be at most 40 megapixels and 12,000 pixels per side.');
      }

      const preserve = fitMode === 'stretch' ? 'none' : 'xMidYMid meet';
      const prepared = prepareSvgForRender(svgData.text, dims.drawW, dims.drawH, preserve);
      const svgImg = await loadSvgElement(prepared);

      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');

      if (bg !== 'transparent' || type === 'image/jpeg') {
        ctx.fillStyle = bg === 'transparent' ? '#ffffff' : bg;
        ctx.fillRect(0, 0, w, h);
      }

      ctx.drawImage(svgImg, dims.x, dims.y, dims.drawW, dims.drawH);

      const blob = await canvasBlob(c, type, qVal);
      const ext = type.split('/')[1].replace('jpeg', 'jpg');
      const baseName = file.name.replace(/\.[^.]+$/, '');
      const suffix = presetVal !== 'custom' && presetVal !== 'original' ? `-${w}x${h}` : '';
      return {
        blob,
        name: `${baseName}${suffix}-oursolver.${ext}`,
        detail: `${w} × ${h} px · ${bytes(origSize)} → ${bytes(blob.size)}.`,
        opts: {
          preview: true,
          origW,
          origH,
          origSize,
          outW: w,
          outH: h,
          checklist: []
        }
      };
    }

    const img = await decode(file);
    try {
      const origW = img.width;
      const origH = img.height;
      const origSize = file.size;
      let c = document.createElement('canvas');
      let w = img.width;
      let h = img.height;
      const type = $('#format')?.value || 'image/jpeg';
      const qVal = Number(quality?.value || 85) / 100;
      let note = '';
      let checklist = [];

      if (tool === 'resize-image') {
        [w, h] = fitSize(img.width, img.height, Number($('#width').value), Number($('#height').value), $('#proportions').checked);
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(img, 0, 0, w, h);
        img.close();
      } else if (tool === 'compress-image') {
        if ($('#scale')) {
          const s = Number($('#scale').value) / 100;
          w = Math.max(1, Math.round(w * s));
          h = Math.max(1, Math.round(h * s));
        }
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(img, 0, 0, w, h);
        img.close();
      } else if (tool === 'crop-rotate-image') {
        const aspect = $('#aspect')?.value || 'original';
        const straightenDeg = Number($('#angle')?.value || 0);

        let sx = 0, sy = 0, sw = img.width, sh = img.height;
        if (aspect === '1:1') {
          const side = Math.min(sw, sh);
          sx = Math.round((sw - side) / 2);
          sy = Math.round((sh - side) / 2);
          sw = side;
          sh = side;
        } else if (aspect === '4:3' || aspect === '16:9' || aspect === '3:2') {
          const ratio = aspect === '4:3' ? 4 / 3 : aspect === '16:9' ? 16 / 9 : 3 / 2;
          if (sw / sh > ratio) {
            const targetW = Math.round(sh * ratio);
            sx = Math.round((sw - targetW) / 2);
            sw = targetW;
          } else {
            const targetH = Math.round(sw / ratio);
            sy = Math.round((sh - targetH) / 2);
            sh = targetH;
          }
        }

        const rad = ((rotateDegrees + straightenDeg) * Math.PI) / 180;
        const sin = Math.abs(Math.sin(rad));
        const cos = Math.abs(Math.cos(rad));
        w = Math.round(sw * cos + sh * sin);
        h = Math.round(sw * sin + sh * cos);

        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.translate(w / 2, h / 2);
        ctx.rotate(rad);
        if (flipHorizontal) ctx.scale(-1, 1);
        ctx.drawImage(img, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
        img.close();
      } else if (tool === 'square-image') {
        const bgStyle = $('#square-bg')?.value || 'blur';
        const padPct = Number($('#pad')?.value || 0) / 100;
        const bounds = calculateSquareBounds(img.width, img.height, padPct);
        w = bounds.size;
        h = bounds.size;
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');

        if (bgStyle === 'blur') {
          ctx.save();
          ctx.filter = 'blur(28px) brightness(0.85)';
          ctx.drawImage(img, 0, 0, w, h);
          ctx.restore();
        } else if (bgStyle === 'black') {
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, w, h);
        } else if (bgStyle === 'white' || type === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
        }

        ctx.drawImage(img, bounds.x, bounds.y, bounds.drawW, bounds.drawH);
        img.close();
      } else if (tool === 'photo-for-forms') {
        const reqW = Number($('#form-w').value);
        const reqH = Number($('#form-h').value);

        const targetRatio = reqW / reqH;
        const curRatio = img.width / img.height;
        let sx = 0, sy = 0, sw = img.width, sh = img.height;

        if (curRatio > targetRatio) {
          sw = Math.round(img.height * targetRatio);
          sx = Math.round((img.width - sw) / 2);
        } else {
          sh = Math.round(img.width / targetRatio);
          sy = Math.round((img.height - sh) / 2);
        }

        w = reqW;
        h = reqH;
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
        img.close();
      } else if (tool === 'convert-image') {
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(img, 0, 0, w, h);
        img.close();
      }

      if (w * h > 40000000 || w > 12000 || h > 12000) {
        throw Error('Output dimensions must be at most 40 megapixels and 12,000 pixels per side.');
      }

      let blob = await canvasBlob(c, type, qVal);
      let targetBytes = 0;
      if (tool === 'compress-image') {
        targetBytes = Number($('#target')?.value || 0) * 1024;
      } else if (tool === 'photo-for-forms') {
        targetBytes = Number($('#form-kb')?.value || 0) * 1024;
      }

      // PNG ignores canvas quality parameter, so only run quality binary search for lossy formats
      if (targetBytes && blob.size > targetBytes && type !== 'image/png') {
        let low = 0.05, high = qVal;
        let best = await canvasBlob(c, type, low);
        for (let i = 0; i < 9; i++) {
          const mid = (low + high) / 2;
          const b = await canvasBlob(c, type, mid);
          if (b.size <= targetBytes) {
            best = b;
            low = mid;
          } else {
            high = mid;
          }
        }
        blob = best;
      }

      if (tool === 'photo-for-forms') {
        const reqW = Number($('#form-w').value);
        const reqH = Number($('#form-h').value);
        const maxKB = Number($('#form-kb').value);
        checklist = [
          { label: `Required Dimensions: ${reqW} × ${reqH} px`, pass: w === reqW && h === reqH },
          { label: `File Size: ${bytes(blob.size)} (Target: ≤ ${maxKB} KB)`, pass: blob.size <= maxKB * 1024 },
          { label: `Output Format: ${type.split('/')[1].replace('jpeg', 'jpg').toUpperCase()}`, pass: true }
        ];
      }

      if (targetBytes) {
        note = blob.size <= targetBytes
          ? ' Target reached.'
          : type === 'image/png'
            ? ' Target not reached; PNG is lossless—switch to JPG or WebP or scale down dimensions.'
            : ' Target not reached; scale down dimensions and try again.';
      }

      const ext = type.split('/')[1].replace('jpeg', 'jpg');
      return {
        blob,
        name: `${file.name.replace(/\.[^.]+$/, '')}-oursolver.${ext}`,
        detail: `${w} × ${h} px · ${bytes(origSize)} → ${bytes(blob.size)}.${note}`,
        opts: {
          preview: true,
          origW,
          origH,
          origSize,
          outW: w,
          outH: h,
          checklist
        }
      };
    } finally {
      try { img.close(); } catch (e) {}
    }
  }

  // Generate folder-sorted Favicon Kit + individual downloads + HTML snippet
  async function runFaviconGenerator(sizes, formats) {
    const src = files[0];
    if (!formats.length) throw Error('Select at least one output format (PNG, ICO, SVG, JPG, or WebP).');
    if (!sizes.length && !formats.includes('ico') && !formats.includes('svg')) {
      throw Error('Select at least one favicon size.');
    }

    const bg = getFaviconBgValue();
    const padPct = Number($('#pad')?.value || 0) / 100;
    const radiusPct = Number($('#radius')?.value || 0);
    const qVal = Number(quality?.value || 92) / 100;
    const hasSvg = isSvgFile(src);

    const zipEntries = [];
    const groupedItems = new Map();
    const addGrouped = (folder, item) => {
      if (!groupedItems.has(folder)) groupedItems.set(folder, []);
      groupedItems.get(folder).push(item);
    };

    const rasterFormats = formats.filter(f => ['png', 'jpg', 'webp'].includes(f));
    const pngBytesBySize = new Map();

    // Render all selected sizes for requested raster formats
    for (const size of sizes) {
      message(`Rendering ${size}×${size} px icons…`);
      await new Promise(r => setTimeout(r, 0));

      if (rasterFormats.includes('png') || (formats.includes('ico') && size <= 256)) {
        const cPng = await drawFaviconCanvas(src, size, { bg, padPct, radiusPct, forceOpaqueBg: false });
        const bPng = await canvasBlob(cPng, 'image/png', 1);
        const arr = new Uint8Array(await bPng.arrayBuffer());
        pngBytesBySize.set(size, arr);
        if (rasterFormats.includes('png')) {
          const fname = faviconFileName(size, 'png');
          zipEntries.push({ name: `png/${fname}`, data: arr });
          addGrouped('png/', { fileName: fname, label: `${size}×${size} PNG`, blob: bPng, preview: true });
        }
      }

      if (rasterFormats.includes('webp')) {
        const cWebp = await drawFaviconCanvas(src, size, { bg, padPct, radiusPct, forceOpaqueBg: false });
        const bWebp = await canvasBlob(cWebp, 'image/webp', qVal);
        const arr = new Uint8Array(await bWebp.arrayBuffer());
        const fname = faviconFileName(size, 'webp');
        zipEntries.push({ name: `webp/${fname}`, data: arr });
        addGrouped('webp/', { fileName: fname, label: `${size}×${size} WebP`, blob: bWebp, preview: true });
      }

      if (rasterFormats.includes('jpg')) {
        const cJpg = await drawFaviconCanvas(src, size, { bg, padPct, radiusPct, forceOpaqueBg: true });
        const bJpg = await canvasBlob(cJpg, 'image/jpeg', qVal);
        const arr = new Uint8Array(await bJpg.arrayBuffer());
        const fname = faviconFileName(size, 'jpg');
        zipEntries.push({ name: `jpg/${fname}`, data: arr });
        addGrouped('jpg/', { fileName: fname, label: `${size}×${size} JPG`, blob: bJpg, preview: true });
      }
    }

    // Multi-resolution ICO bundle (16, 32, 48 by default, or selected sizes <= 256)
    if (formats.includes('ico')) {
      message('Building multi-size favicon.ico…');
      const icoSizes = [16, 32, 48].filter(s => sizes.includes(s));
      const finalIcoSizes = icoSizes.length ? icoSizes : (sizes.filter(s => s <= 256).slice(0, 4).length ? sizes.filter(s => s <= 256).slice(0, 4) : [16, 32, 48]);
      const frames = [];
      for (const s of finalIcoSizes) {
        let data = pngBytesBySize.get(s);
        if (!data) {
          const c = await drawFaviconCanvas(src, s, { bg, padPct, radiusPct, forceOpaqueBg: false });
          const b = await canvasBlob(c, 'image/png', 1);
          data = new Uint8Array(await b.arrayBuffer());
        }
        frames.push({ size: s, data });
      }
      const icoBytes = createIco(frames);
      const icoBlob = new Blob([icoBytes], { type: 'image/x-icon' });
      zipEntries.push({ name: 'ico/favicon.ico', data: icoBytes });
      addGrouped('ico/', {
        fileName: 'favicon.ico',
        label: `Multi-size ICO (${finalIcoSizes.map(s => `${s}×${s}`).join(', ')})`,
        blob: icoBlob,
        preview: false
      });
    }

    // Sanitized vector SVG favicon (when SVG source + SVG format selected)
    if (formats.includes('svg') && hasSvg) {
      const svgData = await getSvgData(src);
      const cleanedSvg = prepareSvgForRender(svgData.text, svgData.width, svgData.height, 'xMidYMid meet');
      const svgBytes = new TextEncoder().encode(cleanedSvg);
      const svgBlob = new Blob([svgBytes], { type: 'image/svg+xml' });
      zipEntries.push({ name: 'svg/favicon.svg', data: svgBytes });
      addGrouped('svg/', { fileName: 'favicon.svg', label: 'Scalable Vector SVG', blob: svgBlob, preview: true });
    }

    // Add site.webmanifest & HTML snippet to root of ZIP
    const htmlSnippet = buildFaviconHtml({ sizes, formats, hasSvg });
    const manifestJson = buildWebManifest({ sizes, hasPng: formats.includes('png'), bgColor: bg });
    const enc = new TextEncoder();
    zipEntries.push({ name: 'site.webmanifest', data: enc.encode(manifestJson) });
    zipEntries.push({ name: 'favicon-html-tags.txt', data: enc.encode(htmlSnippet + '\n') });

    const zipBytes = createZip(zipEntries, { allowFolders: true });
    const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
    const zipUrl = URL.createObjectURL(zipBlob);
    urls.push(zipUrl);

    const folderNames = [...groupedItems.keys()];
    const totalIcons = [...groupedItems.values()].reduce((sum, arr) => sum + arr.length, 0);

    // 1. Top ZIP download bar
    const bar = document.createElement('div');
    bar.className = 'batch-download-bar';
    const info = document.createElement('div');
    info.className = 'batch-download-info';
    const title = document.createElement('strong');
    title.textContent = `${totalIcons} favicon file${totalIcons === 1 ? '' : 's'} sorted into ${folderNames.length} folder${folderNames.length === 1 ? '' : 's'}`;
    const sub = document.createElement('span');
    sub.textContent = `${bytes(zipBlob.size)} ZIP · Includes ${folderNames.join(', ')} + site.webmanifest & HTML tags`;
    info.append(title, sub);

    const dlZip = document.createElement('a');
    dlZip.href = zipUrl;
    dlZip.download = 'oursolver-favicons-kit.zip';
    dlZip.className = 'button batch-download-btn';
    dlZip.textContent = 'Download sorted ZIP ↗';
    bar.append(info, dlZip);
    results.append(bar);

    // 2. Copyable <head> HTML snippet
    const snippetBox = document.createElement('div');
    snippetBox.className = 'result fav-snippet-box';
    const snippetHead = document.createElement('div');
    snippetHead.className = 'result-head';
    const snippetTitle = document.createElement('strong');
    snippetTitle.textContent = 'HTML <head> tags (ready to paste)';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'transfer-btn';
    copyBtn.textContent = 'Copy HTML';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(htmlSnippet);
        copyBtn.textContent = 'Copied ✓';
        setTimeout(() => { copyBtn.textContent = 'Copy HTML'; }, 1800);
      } catch {
        copyBtn.textContent = 'Select & copy';
      }
    };
    snippetHead.append(snippetTitle, copyBtn);
    const pre = document.createElement('pre');
    pre.className = 'code-snippet';
    pre.textContent = htmlSnippet;
    snippetBox.append(snippetHead, pre);
    results.append(snippetBox);

    // 3. Individual folder-grouped download cards
    for (const [folder, items] of groupedItems.entries()) {
      const group = document.createElement('div');
      group.className = 'result fav-folder-group';
      const head = document.createElement('div');
      head.className = 'result-head';
      const hTitle = document.createElement('strong');
      hTitle.textContent = `Folder: ${folder} (${items.length} file${items.length === 1 ? '' : 's'})`;
      head.append(hTitle);
      group.append(head);

      const grid = document.createElement('div');
      grid.className = 'fav-result-grid';
      items.forEach(item => {
        const u = URL.createObjectURL(item.blob);
        urls.push(u);
        const card = document.createElement('div');
        card.className = 'fav-item-card';

        const thumb = document.createElement('div');
        thumb.className = 'fav-item-thumb';
        if (item.preview) {
          const im = document.createElement('img');
          im.src = u;
          im.alt = item.label;
          thumb.append(im);
        } else {
          const badge = document.createElement('span');
          badge.className = 'file-type';
          badge.textContent = 'ICO';
          thumb.append(badge);
        }

        const meta = document.createElement('div');
        meta.className = 'fav-item-meta';
        const nm = document.createElement('strong');
        nm.textContent = item.fileName;
        const dt = document.createElement('span');
        dt.textContent = `${item.label} · ${bytes(item.blob.size)}`;
        meta.append(nm, dt);

        const dl = document.createElement('a');
        dl.href = u;
        dl.download = item.fileName;
        dl.className = 'transfer-btn';
        dl.textContent = 'Download';

        card.append(thumb, meta, dl);
        grid.append(card);
      });
      group.append(grid);
      results.append(group);
    }

    return `Done. ${totalIcons} favicon files generated and sorted into ${folderNames.length} folder${folderNames.length === 1 ? '' : 's'}.`;
  }

  root.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy || !files.length) return;

    // Capture favicon selections BEFORE disabling form controls
    const favSizes = isFaviconTool ? getSelectedFaviconSizes() : null;
    const favFormats = isFaviconTool ? getSelectedFaviconFormats() : null;

    busy = true;
    clearResults();
    render();
    root.querySelectorAll('input,select,#clear,button[type=button]').forEach(el => el.disabled = true);
    message('Processing high-resolution output…');

    let doneMessage = 'Done. Your download is ready.';
    let doneError = false;

    try {
      if (isFaviconTool) {
        doneMessage = await runFaviconGenerator(favSizes, favFormats);
      } else if (batch) {
        const queue = [...files];
        let ok = 0;
        let failed = 0;
        for (let n = 0; n < queue.length; n++) {
          const file = queue[n];
          message(queue.length > 1 ? `Processing ${n + 1} of ${queue.length}: ${file.name}…` : 'Processing high-resolution output…');
          await new Promise(r => setTimeout(r, 0));
          try {
            const out = await processImage(file);
            download(out.blob, out.name, out.detail, { ...out.opts, owner: file });
            ok++;
          } catch (err) {
            if (queue.length === 1) throw err;
            failed++;
            showFailure(file, err.message || 'Processing failed. Try a smaller file.');
          }
        }
        await updateBatchDownloadBar();
        if (queue.length > 1) {
          doneMessage = failed
            ? `Done. ${ok} of ${queue.length} files are ready, ${failed} could not be processed. Download all as a ZIP at the top, or download and remove individual files with ✕.`
            : `Done. All ${ok} files are ready. Download all images as a ZIP at the top, or download individual files below.`;
          doneError = failed > 0 && ok === 0;
        }
      } else if (tool === 'combine-images') {
        const bitmaps = await Promise.all(files.map(f => decode(f)));
        const dir = $('#direction')?.value || 'vertical';
        const gap = Number($('#gap')?.value || 0);
        const bg = $('#bg-color')?.value || 'transparent';
        const match = $('#match-size') ? $('#match-size').value !== 'original' : true;
        const type = $('#format')?.value || 'image/png';
        const qVal = Number(quality?.value || 90) / 100;

        const sizes = bitmaps.map(b => ({ w: b.width, h: b.height }));
        const [totW, totH, items] = combineDimensions(sizes, dir, gap, match);

        if (totW * totH > 40000000 || totW > 16000 || totH > 16000) {
          bitmaps.forEach(b => b.close());
          throw Error('Combined image exceeds 40 megapixels or 16,000 pixels. Use fewer or smaller images.');
        }

        const c = document.createElement('canvas');
        c.width = totW;
        c.height = totH;
        const ctx = c.getContext('2d');

        if (bg !== 'transparent' || type === 'image/jpeg') {
          ctx.fillStyle = bg === 'transparent' ? '#ffffff' : bg;
          ctx.fillRect(0, 0, totW, totH);
        }

        let curOffset = 0;
        bitmaps.forEach((b, idx) => {
          const item = items[idx];
          if (dir === 'vertical') {
            const x = Math.round((totW - item.w) / 2);
            ctx.drawImage(b, 0, 0, b.width, b.height, x, curOffset, item.w, item.h);
            curOffset += item.h + gap;
          } else {
            const y = Math.round((totH - item.h) / 2);
            ctx.drawImage(b, 0, 0, b.width, b.height, curOffset, y, item.w, item.h);
            curOffset += item.w + gap;
          }
          b.close();
        });

        const blob = await canvasBlob(c, type, qVal);
        const ext = type.split('/')[1].replace('jpeg', 'jpg');
        const totOrigSize = files.reduce((sum, f) => sum + f.size, 0);

        download(blob, `combined-oursolver.${ext}`, `${totW} × ${totH} px · ${files.length} images joined · ${bytes(blob.size)}`, {
          preview: true,
          origW: 0,
          origH: 0,
          origSize: totOrigSize,
          outW: totW,
          outH: totH
        });
      } else {
        const out = await PDFLib.PDFDocument.create();

        if (tool === 'images-to-pdf') {
          for (const file of files) {
            const image = await decode(file);
            const c = document.createElement('canvas');
            c.width = image.width;
            c.height = image.height;
            const ctx = c.getContext('2d');
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(image, 0, 0);
            image.close();
            const b = await canvasBlob(c, 'image/jpeg', 0.92);
            const embedded = await out.embedJpg(await b.arrayBuffer());
            const size = $('#paper').value;
            const dims = size === 'a4' ? [595.28, 841.89] : size === 'letter' ? [612, 792] : [c.width * 0.75, c.height * 0.75];
            const margin = size === 'original' ? 0 : 24;
            const scale = Math.min((dims[0] - margin * 2) / embedded.width, (dims[1] - margin * 2) / embedded.height);
            const page = out.addPage(dims);
            page.drawImage(embedded, {
              x: (dims[0] - embedded.width * scale) / 2,
              y: (dims[1] - embedded.height * scale) / 2,
              width: embedded.width * scale,
              height: embedded.height * scale
            });
          }
        } else {
          if (tool === 'merge-pdf' && files.length < 2) throw Error('Choose at least two PDFs to merge.');
          for (const f of files) {
            let source;
            try {
              source = await PDFLib.PDFDocument.load(await f.arrayBuffer());
            } catch {
              throw Error(`Cannot open ${f.name}. Encrypted or damaged PDFs are not supported.`);
            }
            const indices = tool === 'organize-pdf' ? parsePages($('#pages').value, source.getPageCount()) : source.getPageIndices();
            if (out.getPageCount() + indices.length > 2000) throw Error('The output is limited to 2,000 pages.');
            const pages = await out.copyPages(source, indices);
            pages.forEach(p => out.addPage(p));
          }
        }

        if (!out.getPageCount()) throw Error('The output needs at least one page.');
        out.setProducer('OurSolver / pdf-lib');
        const blob = new Blob([await out.save()], { type: 'application/pdf' });
        download(blob, `oursolver-${tool}.pdf`, `${out.getPageCount()} pages · ${bytes(blob.size)}. Open the downloaded PDF to check it before sharing.`);
      }

      message(doneMessage, doneError);
    } catch (error) {
      message(error.message || 'Processing failed. Try a smaller file or a different browser.', true);
    } finally {
      busy = false;
      root.querySelectorAll('input,select,#clear,button[type=button]').forEach(el => el.disabled = false);
      if (isFaviconTool) syncFaviconSvgCheckbox();
      render();
    }
  });

  window.addEventListener('pagehide', () => {
    clearBatchBar();
    urls.forEach(URL.revokeObjectURL);
    previewUrls.forEach(URL.revokeObjectURL);
    previewUrls.clear();
    for (const bmp of bitmapCache.values()) {
      try { bmp.close(); } catch (e) {}
    }
    bitmapCache.clear();
    svgCache.clear();
  });

  window.addEventListener('pageshow', e => {
    if (e.persisted) {
      clearResults();
      render();
    }
  });
}

// Dynamic Multi-Tool Hero Showcase auto-cycler (Resize -> Compress -> Favicons -> Merge PDF)
(() => {
  const studio = document.querySelector('.hero-studio');
  if (!studio) return;
  const tabs = [...studio.querySelectorAll('.studio-tab')];
  const scenes = [...studio.querySelectorAll('.studio-scene')];
  if (!tabs.length || tabs.length !== scenes.length) return;

  let idx = 0;
  let paused = false;
  let timer = null;

  function show(nextIdx) {
    idx = (nextIdx + tabs.length) % tabs.length;
    tabs.forEach((t, i) => {
      const on = i === idx;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    scenes.forEach((s, i) => s.classList.toggle('active', i === idx));
  }

  function start() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    clearInterval(timer);
    timer = setInterval(() => {
      if (!paused) show(idx + 1);
    }, 3600);
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
      show(i);
      start();
    });
  });

  studio.addEventListener('mouseenter', () => {
    paused = true;
    studio.classList.add('is-paused');
  });
  studio.addEventListener('mouseleave', () => {
    paused = false;
    studio.classList.remove('is-paused');
  });

  start();
})();
