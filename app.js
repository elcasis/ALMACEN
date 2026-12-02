'use strict';

/* ==========================================================================
   CONSTANTES Y UTILIDADES
   ========================================================================== */
const DB_NAME = 'DulceStockDB';
const DB_VERSION = 1;
const STORE_NAME = 'productos';
const LS_BACKUP_KEY = 'dulcestock_catalog_mirror_v1';
const LS_META_KEY = 'dulcestock_meta_v1';

const VALID_GLUTEN = new Set(['con_gluten', 'sin_gluten', 'desconocido']);

const GLUTEN_META = {
  sin_gluten: { label: 'Sin gluten', short: '✓ Sin gluten', cls: 'badge-sin_gluten' },
  con_gluten: { label: 'Con gluten', short: '⚠ Con gluten', cls: 'badge-con_gluten' },
  desconocido: { label: 'Gluten sin confirmar', short: '? Sin confirmar', cls: 'badge-desconocido' }
};

const EUR_FORMATTER = new Intl.NumberFormat('es-ES', {
  style: 'currency',
  currency: 'EUR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

const DATE_FORMATTER = new Intl.DateTimeFormat('es-ES', {
  dateStyle: 'medium',
  timeStyle: 'short'
});

function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parsePrice(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw * 100) / 100;
  }
  const cleaned = String(raw || '')
    .replace(/€/g, '')
    .replace(/\s+/g, '')
    .replace(',', '.');
  if (!/^\d+(\.\d{1,4})?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100) / 100;
}

function formatPrice(num) {
  return EUR_FORMATTER.format(Number.isFinite(num) ? num : 0);
}

function formatPriceInput(num) {
  return (Number.isFinite(num) ? num : 0).toFixed(2).replace('.', ',');
}

function sanitizeProduct(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const nombre = String(raw.nombre || '').trim();
  if (!nombre) return null;

  const precio = parsePrice(raw.precio);
  if (precio === null) return null;

  const rawCode = raw.codigoBarras === null || raw.codigoBarras === undefined
    ? ''
    : String(raw.codigoBarras).trim();
  const codigoBarras = rawCode.length > 0 ? rawCode : null;

  const gluten = VALID_GLUTEN.has(raw.gluten) ? raw.gluten : 'desconocido';

  let fechaActualizacion = new Date().toISOString();
  if (typeof raw.fechaActualizacion === 'string' && !Number.isNaN(Date.parse(raw.fechaActualizacion))) {
    fechaActualizacion = new Date(raw.fechaActualizacion).toISOString();
  }

  const id = typeof raw.id === 'string' && raw.id.trim().length > 0
    ? raw.id.trim()
    : generateUUID();

  return {
    id,
    nombre,
    precio,
    codigoBarras,
    gluten,
    fechaActualizacion
  };
}

/* ==========================================================================
   CAPA DE ALMACENAMIENTO: IndexedDB + Respaldo automático en localStorage
   ========================================================================== */
class InventoryStorage {
  constructor() {
    this.db = null;
    this.mode = 'initializing';
  }

  async init() {
    if (!('indexedDB' in window)) {
      this.mode = 'localStorage';
      return this.readMirror();
    }

    try {
      this.db = await this.openDB();
      this.mode = 'IndexedDB + localStorage';
      const records = await this.getAllFromIDB();

      // Si Safari limpió IDB pero persiste el espejo en localStorage, restauramos
      if (records.length === 0) {
        const mirror = this.readMirror();
        if (mirror.length > 0) {
          await this.replaceAllInIDB(mirror);
          return mirror;
        }
      } else {
        this.writeMirror(records);
      }

      return records;
    } catch (err) {
      console.warn('IndexedDB no disponible, usando respaldo localStorage:', err);
      this.db = null;
      this.mode = 'localStorage (respaldo)';
      return this.readMirror();
    }
  }

  openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('idx_nombre', 'nombre', { unique: false });
          store.createIndex('idx_codigoBarras', 'codigoBarras', { unique: false });
          store.createIndex('idx_fechaActualizacion', 'fechaActualizacion', { unique: false });
        }
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  getAllFromIDB() {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async saveProduct(product, fullListSnapshot) {
    if (this.db) {
      await new Promise((resolve, reject) => {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(product);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
    this.writeMirror(fullListSnapshot);
  }

  async deleteProduct(id, fullListSnapshot) {
    if (this.db) {
      await new Promise((resolve, reject) => {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
    this.writeMirror(fullListSnapshot);
  }

  async replaceAll(products) {
    if (this.db) {
      await this.replaceAllInIDB(products);
    }
    this.writeMirror(products);
  }

  replaceAllInIDB(products) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const item of products) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  readMirror() {
    try {
      const raw = localStorage.getItem(LS_BACKUP_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(sanitizeProduct).filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  }

  writeMirror(products) {
    try {
      localStorage.setItem(LS_BACKUP_KEY, JSON.stringify(products));
    } catch (_) {
      // Modo privado estricto o cuota llena: IndexedDB sigue siendo la fuente primaria
    }
  }
}

/* ==========================================================================
   FEEDBACK SONORO (Web Audio API sin dependencias externas)
   ========================================================================== */
class BeepPlayer {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  unlock() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  playSuccess() {
    if (!this.enabled) return;
    try {
      this.unlock();
      if (!this.ctx) return;
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046, now);
      osc.frequency.setValueAtTime(1318, now + 0.055);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    } catch (_) {
      // Ignorar si iOS bloquea audio en modo silencio
    }
  }
}

/* ==========================================================================
   CONTROLADOR DEL ESCÁNER (html5-qrcode + configuración iOS Safari WebKit)
   ========================================================================== */
class BarcodeScannerController {
  constructor({ onDecode, onStatusChange }) {
    this.onDecode = onDecode;
    this.onStatusChange = onStatusChange;
    this.scanner = null;
    this.isRunning = false;
    this.isPaused = false;
    this.torchOn = false;
    this.lastCode = '';
    this.lastTimestamp = 0;
    this.videoObserver = null;
  }

  isLibraryReady() {
    return typeof window.Html5Qrcode !== 'undefined' && typeof window.Html5QrcodeSupportedFormats !== 'undefined';
  }

  /**
   * Garantiza en iOS Safari / WebKit que ningún <video> abra el reproductor
   * nativo a pantalla completa inyectando playsinline y webkit-playsinline.
   */
  enforceIOSVideoAttributes(container) {
    const patchVideo = (video) => {
      if (!video || video.tagName !== 'VIDEO') return;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('autoplay', '');
      video.playsInline = true;
      video.muted = true;
    };

    container.querySelectorAll('video').forEach(patchVideo);

    if (this.videoObserver) this.videoObserver.disconnect();
    this.videoObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach((node) => {
          if (node.nodeType !== 1) return;
          if (node.tagName === 'VIDEO') patchVideo(node);
          else node.querySelectorAll?.('video').forEach(patchVideo);
        });
      }
    });
    this.videoObserver.observe(container, { childList: true, subtree: true });
  }

  /**
   * Comprobación previa explícita con navigator.mediaDevices.getUserMedia
   * forzando cámara trasera (facingMode: "environment") y vídeo playsinline.
   */
  async preflightRearCamera() {
    if (!window.isSecureContext) {
      throw new Error('iOS Safari requiere HTTPS para usar la cámara (GitHub Pages lo activa automáticamente).');
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('Este navegador no soporta acceso a cámara (getUserMedia).');
    }

    const preflightVideo = document.getElementById('ios-preflight-video');
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } }
      });

      if (preflightVideo) {
        preflightVideo.playsInline = true;
        preflightVideo.setAttribute('playsinline', '');
        preflightVideo.setAttribute('webkit-playsinline', '');
        preflightVideo.muted = true;
        preflightVideo.srcObject = stream;
      }
    } finally {
      // Liberar inmediatamente el stream antes de que html5-qrcode tome la cámara (crítico en iOS)
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      if (preflightVideo) {
        preflightVideo.srcObject = null;
      }
    }
  }

  async start() {
    if (this.isRunning) return;
    if (!this.isLibraryReady()) {
      throw new Error('La librería html5-qrcode aún no ha cargado. Comprueba tu conexión a internet la primera vez.');
    }

    const readerEl = document.getElementById('qr-reader');
    this.enforceIOSVideoAttributes(readerEl);
    this.onStatusChange('starting');

    try {
      await this.preflightRearCamera();

      const formatsToSupport = [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.UPC_E,
        Html5QrcodeSupportedFormats.CODE_128
      ];

      if (!this.scanner) {
        this.scanner = new Html5Qrcode('qr-reader', {
          formatsToSupport,
          verbose: false,
          experimentalFeatures: { useBarCodeDetectorIfSupported: true }
        });
      }

      const config = {
        fps: 12,
        qrbox: (viewfinderWidth, viewfinderHeight) => ({
          width: Math.min(Math.floor(viewfinderWidth * 0.85), 320),
          height: Math.min(Math.floor(viewfinderHeight * 0.44), 150)
        }),
        aspectRatio: 1.333,
        disableFlip: false
      };

      await this.scanner.start(
        { facingMode: 'environment' },
        config,
        (decodedText) => this.handleDecode(decodedText),
        () => {} // Ignorar errores por fotograma sin código
      );

      this.isRunning = true;
      this.isPaused = false;
      this.torchOn = false;
      this.onStatusChange('running');
      this.updateTorchButtonVisibility();
    } catch (err) {
      this.isRunning = false;
      this.onStatusChange('stopped');
      throw err;
    }
  }

  handleDecode(decodedText) {
    const code = String(decodedText || '').trim();
    if (!code) return;

    const now = Date.now();
    if (code === this.lastCode && now - this.lastTimestamp < 1800) {
      return;
    }
    this.lastCode = code;
    this.lastTimestamp = now;

    this.pause();
    this.onDecode(code);
  }

  pause() {
    if (!this.isRunning || this.isPaused || !this.scanner) return;
    try {
      this.scanner.pause(true);
      this.isPaused = true;
    } catch (_) {}
  }

  resume() {
    if (!this.isRunning || !this.isPaused || !this.scanner) return;
    try {
      this.scanner.resume();
      this.isPaused = false;
      this.lastCode = '';
    } catch (_) {}
  }

  async stop() {
    if (this.videoObserver) {
      this.videoObserver.disconnect();
      this.videoObserver = null;
    }

    if (this.scanner && this.isRunning) {
      try {
        await this.scanner.stop();
      } catch (_) {}
    }

    this.isRunning = false;
    this.isPaused = false;
    this.torchOn = false;
    this.onStatusChange('stopped');

    const torchBtn = document.getElementById('btn-toggle-torch');
    if (torchBtn) {
      torchBtn.hidden = true;
      torchBtn.textContent = 'Linterna: Off';
    }
  }

  updateTorchButtonVisibility() {
    const torchBtn = document.getElementById('btn-toggle-torch');
    if (!torchBtn || !this.scanner) return;
    try {
      const capabilities = this.scanner.getRunningTrackCapabilities?.();
      if (capabilities && capabilities.torch) {
        torchBtn.hidden = false;
        torchBtn.textContent = `Linterna: ${this.torchOn ? 'On' : 'Off'}`;
      } else {
        torchBtn.hidden = true;
      }
    } catch (_) {
      torchBtn.hidden = true;
    }
  }

  async toggleTorch() {
    if (!this.isRunning || !this.scanner) return;
    try {
      const next = !this.torchOn;
      await this.scanner.applyVideoConstraints({
        advanced: [{ torch: next }]
      });
      this.torchOn = next;
      const torchBtn = document.getElementById('btn-toggle-torch');
      if (torchBtn) torchBtn.textContent = `Linterna: ${this.torchOn ? 'On' : 'Off'}`;
    } catch (_) {
      showToast('La linterna no está disponible en este dispositivo.', true);
    }
  }
}

/* ==========================================================================
   ESTADO GLOBAL DE LA APLICACIÓN
   ========================================================================== */
const state = {
  products: [],
  activeView: 'catalog',
  searchQuery: '',
  filter: 'todos',
  sort: 'nombre_asc',
  selectedProductId: null,
  scannerMode: 'lookup', // 'lookup' | 'capture'
  meta: {
    lastBackupAt: null,
    dirtySinceBackup: false
  }
};

const storage = new InventoryStorage();
const beep = new BeepPlayer();
let scannerCtrl = null;

/* ==========================================================================
   DATOS DE EJEMPLO (CATÁLOGO DE CARAMELOS)
   ========================================================================== */
const DEMO_PRODUCTS = [
  { nombre: 'Besitos de fresa (100g)', precio: 1.20, codigoBarras: null, gluten: 'sin_gluten' },
  { nombre: 'Chupa Chups Fresa Crema', precio: 0.45, codigoBarras: '8410031965111', gluten: 'sin_gluten' },
  { nombre: 'Cocacola ácida gominola (100g)', precio: 1.30, codigoBarras: null, gluten: 'sin_gluten' },
  { nombre: 'Dedos pica-pica (100g)', precio: 1.25, codigoBarras: null, gluten: 'con_gluten' },
  { nombre: 'Kinder Bueno Barritas', precio: 1.55, codigoBarras: '8000500037560', gluten: 'con_gluten' },
  { nombre: 'Lacasitos Tubo 20g', precio: 0.95, codigoBarras: '8410740900114', gluten: 'sin_gluten' },
  { nombre: 'Lenguas ácidas fresa (100g)', precio: 1.35, codigoBarras: null, gluten: 'con_gluten' },
  { nombre: 'Nubes marshmallow bicolor (100g)', precio: 1.15, codigoBarras: null, gluten: 'sin_gluten' },
  { nombre: 'Piruleta Corazón Fiesta', precio: 0.35, codigoBarras: '8410164100010', gluten: 'sin_gluten' },
  { nombre: 'Regaliz rojo relleno gigante', precio: 0.60, codigoBarras: '8412465001122', gluten: 'con_gluten' }
];

/* ==========================================================================
   GESTIÓN DE METADATOS DE BACKUP Y NOTIFICACIONES
   ========================================================================== */
function loadMeta() {
  try {
    const raw = localStorage.getItem(LS_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state.meta.lastBackupAt = parsed.lastBackupAt || null;
      state.meta.dirtySinceBackup = Boolean(parsed.dirtySinceBackup);
    }
  } catch (_) {}
}

function saveMeta() {
  try {
    localStorage.setItem(LS_META_KEY, JSON.stringify(state.meta));
  } catch (_) {}
}

function markDirty() {
  state.meta.dirtySinceBackup = true;
  saveMeta();
  renderSettingsStats();
}

function showToast(message, isError = false) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast${isError ? ' toast-error' : ''}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.remove();
  }, 2800);
}

/* ==========================================================================
   RENDERIZADO DE CATÁLOGO Y ESTADÍSTICAS
   ========================================================================== */
function getFilteredSortedProducts() {
  const q = normalizeText(state.searchQuery);

  let list = state.products.filter((p) => {
    if (state.filter === 'sin_gluten' && p.gluten !== 'sin_gluten') return false;
    if (state.filter === 'con_gluten' && p.gluten !== 'con_gluten') return false;
    if (state.filter === 'desconocido' && p.gluten !== 'desconocido') return false;
    if (state.filter === 'granel' && p.codigoBarras !== null) return false;

    if (q) {
      const inName = normalizeText(p.nombre).includes(q);
      const inCode = p.codigoBarras ? p.codigoBarras.toLowerCase().includes(q) : false;
      return inName || inCode;
    }
    return true;
  });

  const collator = new Intl.Collator('es', { sensitivity: 'base', numeric: true });
  list.sort((a, b) => {
    switch (state.sort) {
      case 'nombre_desc':
        return collator.compare(b.nombre, a.nombre);
      case 'precio_asc':
        return a.precio - b.precio || collator.compare(a.nombre, b.nombre);
      case 'precio_desc':
        return b.precio - a.precio || collator.compare(a.nombre, b.nombre);
      case 'recientes':
        return Date.parse(b.fechaActualizacion) - Date.parse(a.fechaActualizacion);
      case 'nombre_asc':
      default:
        return collator.compare(a.nombre, b.nombre);
    }
  });

  return list;
}

function renderCatalog() {
  const listEl = document.getElementById('catalog-list');
  const emptyEl = document.getElementById('catalog-empty');
  const summaryEl = document.getElementById('results-summary');
  const headerCountEl = document.getElementById('header-count');

  const total = state.products.length;
  headerCountEl.textContent = `${total} ${total === 1 ? 'producto' : 'productos'}`;

  const filtered = getFilteredSortedProducts();
  summaryEl.textContent = `Mostrando ${filtered.length} de ${total}`;

  if (filtered.length === 0) {
    listEl.innerHTML = '';
    emptyEl.hidden = false;
    const isFiltering = total > 0;
    document.getElementById('empty-title').textContent = isFiltering
      ? 'Sin coincidencias'
      : 'Tu catálogo está vacío';
    document.getElementById('empty-desc').textContent = isFiltering
      ? 'Prueba con otro nombre, código de barras o cambia el filtro activo.'
      : 'Registra tus caramelos y golosinas o carga unos ejemplos para probar el escáner y la búsqueda.';
    document.getElementById('btn-empty-demo').hidden = isFiltering;
    return;
  }

  emptyEl.hidden = true;
  const groupAlphabetically = state.sort === 'nombre_asc' || state.sort === 'nombre_desc';
  let currentLetter = '';
  const chunks = [];

  for (const product of filtered) {
    if (groupAlphabetically) {
      const firstChar = normalizeText(product.nombre).charAt(0).toUpperCase();
      const letter = /[A-Z]/.test(firstChar) ? firstChar : '#';
      if (letter !== currentLetter) {
        currentLetter = letter;
        chunks.push(`<div class="alpha-header">${letter}</div>`);
      }
    }

    const gluten = GLUTEN_META[product.gluten] || GLUTEN_META.desconocido;
    const codeBadge = product.codigoBarras
      ? `<span class="badge badge-code">${escapeHtml(product.codigoBarras)}</span>`
      : `<span class="badge badge-code">A granel</span>`;

    chunks.push(`
      <button type="button" class="product-card" data-product-id="${escapeHtml(product.id)}">
        <div class="product-info">
          <h3 class="product-name">${escapeHtml(product.nombre)}</h3>
          <div class="product-tags">
            <span class="badge ${gluten.cls}">${gluten.short}</span>
            ${codeBadge}
          </div>
        </div>
        <div class="product-price">${formatPrice(product.precio)}</div>
      </button>
    `);
  }

  listEl.innerHTML = chunks.join('');
}

function renderSettingsStats() {
  const total = state.products.length;
  const sinGluten = state.products.filter((p) => p.gluten === 'sin_gluten').length;
  const conGluten = state.products.filter((p) => p.gluten === 'con_gluten').length;
  const granel = state.products.filter((p) => p.codigoBarras === null).length;

  document.getElementById('stat-total').textContent = total;
  document.getElementById('stat-sin-gluten').textContent = sinGluten;
  document.getElementById('stat-con-gluten').textContent = conGluten;
  document.getElementById('stat-granel').textContent = granel;

  const backupLabel = document.getElementById('last-backup-label');
  backupLabel.textContent = state.meta.lastBackupAt
    ? DATE_FORMATTER.format(new Date(state.meta.lastBackupAt))
    : 'Nunca';

  const dirtyPill = document.getElementById('unsaved-backup-pill');
  dirtyPill.hidden = !(state.meta.dirtySinceBackup && total > 0);

  document.getElementById('diag-storage').textContent = storage.mode;
  document.getElementById('diag-https').textContent = window.isSecureContext ? 'Sí (OK cámara)' : 'No (cámara bloqueada)';
  document.getElementById('diag-scanner').textContent = scannerCtrl?.isLibraryReady() ? 'html5-qrcode listo' : 'No cargado';
}

/* ==========================================================================
   NAVEGACIÓN SPA
   ========================================================================== */
async function switchView(viewName, options = {}) {
  if (state.activeView === 'scanner' && viewName !== 'scanner') {
    await scannerCtrl.stop();
  }

  state.activeView = viewName;

  document.querySelectorAll('.view').forEach((el) => {
    const active = el.id === `view-${viewName}`;
    el.hidden = !active;
    el.classList.toggle('is-active', active);
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle('is-active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  if (viewName === 'settings') {
    renderSettingsStats();
  }

  if (viewName === 'scanner') {
    setScannerMode(options.mode || 'lookup');
    if (options.autoStart) {
      startScannerSafe();
    }
  }
}

function setScannerMode(mode) {
  state.scannerMode = mode;
  const badge = document.getElementById('scanner-mode-badge');
  const cancelBtn = document.getElementById('btn-cancel-capture');
  const resultCard = document.getElementById('scan-result-card');

  resultCard.hidden = true;
  if (mode === 'capture') {
    badge.textContent = 'Capturar código para el formulario';
    cancelBtn.hidden = false;
  } else {
    badge.textContent = 'Consulta rápida de precio';
    cancelBtn.hidden = true;
  }
}

/* ==========================================================================
   MODALES: DETALLE Y FORMULARIO CRUD
   ========================================================================== */
function openDetailModal(productId) {
  const product = state.products.find((p) => p.id === productId);
  if (!product) return;

  state.selectedProductId = product.id;
  const gluten = GLUTEN_META[product.gluten] || GLUTEN_META.desconocido;

  const badge = document.getElementById('detail-gluten-badge');
  badge.className = `gluten-banner ${gluten.cls}`;
  badge.textContent = gluten.short;

  document.getElementById('detail-name').textContent = product.nombre;
  document.getElementById('detail-price').textContent = formatPrice(product.precio);
  document.getElementById('detail-barcode').textContent = product.codigoBarras || 'A granel (sin código)';
  document.getElementById('detail-updated').textContent = DATE_FORMATTER.format(new Date(product.fechaActualizacion));

  document.getElementById('modal-detail').hidden = false;
}

function openProductForm({ product = null, prefillBarcode = null } = {}) {
  const form = document.getElementById('product-form');
  form.reset();

  const titleEl = document.getElementById('form-modal-title');
  const idEl = document.getElementById('field-id');
  const nameEl = document.getElementById('field-nombre');
  const priceEl = document.getElementById('field-precio');
  const codeEl = document.getElementById('field-codigo');

  if (product) {
    titleEl.textContent = 'Editar producto';
    idEl.value = product.id;
    nameEl.value = product.nombre;
    priceEl.value = formatPriceInput(product.precio);
    codeEl.value = product.codigoBarras || '';
    const radio = form.querySelector(`input[name="gluten"][value="${product.gluten}"]`);
    if (radio) radio.checked = true;
  } else {
    titleEl.textContent = 'Nuevo producto';
    idEl.value = '';
    codeEl.value = prefillBarcode || '';
    const defaultRadio = form.querySelector('input[name="gluten"][value="desconocido"]');
    if (defaultRadio) defaultRadio.checked = true;
  }

  checkDuplicateBarcodeWarning();
  document.getElementById('modal-form').hidden = false;
  setTimeout(() => nameEl.focus(), 60);
}

function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (modal) modal.hidden = true;
}

function checkDuplicateBarcodeWarning() {
  const warningEl = document.getElementById('barcode-duplicate-warning');
  const code = document.getElementById('field-codigo').value.trim();
  const currentId = document.getElementById('field-id').value.trim();

  if (!code) {
    warningEl.hidden = true;
    return null;
  }

  const existing = state.products.find(
    (p) => p.codigoBarras === code && p.id !== currentId
  );

  if (existing) {
    warningEl.textContent = `Aviso: este código ya pertenece a "${existing.nombre}" (${formatPrice(existing.precio)}).`;
    warningEl.hidden = false;
    return existing;
  }

  warningEl.hidden = true;
  return null;
}

async function handleFormSubmit(event) {
  event.preventDefault();

  const id = document.getElementById('field-id').value.trim() || generateUUID();
  const nombre = document.getElementById('field-nombre').value.trim();
  const precioRaw = document.getElementById('field-precio').value.trim();
  const codigoRaw = document.getElementById('field-codigo').value.trim();
  const glutenInput = document.querySelector('#product-form input[name="gluten"]:checked');
  const gluten = glutenInput ? glutenInput.value : 'desconocido';

  if (!nombre) {
    showToast('Introduce el nombre del producto.', true);
    document.getElementById('field-nombre').focus();
    return;
  }

  const precio = parsePrice(precioRaw);
  if (precio === null) {
    showToast('Introduce un precio válido en euros (ej. 1,25).', true);
    document.getElementById('field-precio').focus();
    return;
  }

  const duplicate = checkDuplicateBarcodeWarning();
  if (duplicate) {
    const proceed = window.confirm(
      `El código ${codigoRaw} ya está asignado a "${duplicate.nombre}". ¿Quieres guardarlo igualmente?`
    );
    if (!proceed) return;
  }

  const record = {
    id,
    nombre,
    precio,
    codigoBarras: codigoRaw.length > 0 ? codigoRaw : null,
    gluten: VALID_GLUTEN.has(gluten) ? gluten : 'desconocido',
    fechaActualizacion: new Date().toISOString()
  };

  const idx = state.products.findIndex((p) => p.id === id);
  if (idx >= 0) {
    state.products[idx] = record;
  } else {
    state.products.push(record);
  }

  try {
    await storage.saveProduct(record, state.products);
    markDirty();
    closeModal('modal-form');
    renderCatalog();
    showToast(idx >= 0 ? 'Producto actualizado.' : 'Producto guardado.');
  } catch (err) {
    console.error(err);
    showToast('Error al guardar en el dispositivo.', true);
  }
}

async function deleteSelectedProduct() {
  const product = state.products.find((p) => p.id === state.selectedProductId);
  if (!product) return;

  const ok = window.confirm(`¿Eliminar "${product.nombre}" del inventario?`);
  if (!ok) return;

  state.products = state.products.filter((p) => p.id !== product.id);
  try {
    await storage.deleteProduct(product.id, state.products);
    markDirty();
    closeModal('modal-detail');
    renderCatalog();
    showToast('Producto eliminado.');
  } catch (err) {
    console.error(err);
    showToast('No se pudo eliminar el producto.', true);
  }
}

/* ==========================================================================
   FLUJOS DEL ESCÁNER
   ========================================================================== */
async function startScannerSafe() {
  beep.unlock();
  try {
    await scannerCtrl.start();
  } catch (err) {
    const msg = err?.message || 'No se pudo iniciar la cámara trasera. Revisa los permisos en Ajustes > Safari.';
    document.getElementById('scanner-status-text').textContent = msg;
    showToast(msg, true);
  }
}

function handleScannedCode(code) {
  beep.playSuccess();

  if (state.scannerMode === 'capture') {
    scannerCtrl.stop().then(() => {
      switchView('catalog');
      document.getElementById('field-codigo').value = code;
      checkDuplicateBarcodeWarning();
      document.getElementById('modal-form').hidden = false;
      showToast(`Código ${code} capturado.`);
    });
    return;
  }

  renderScanLookupResult(code);
}

function renderScanLookupResult(code) {
  const card = document.getElementById('scan-result-card');
  const match = state.products.find((p) => p.codigoBarras === code);

  if (match) {
    const gluten = GLUTEN_META[match.gluten] || GLUTEN_META.desconocido;
    card.innerHTML = `
      <span class="gluten-banner ${gluten.cls}">${gluten.short}</span>
      <h3 style="margin:10px 0 2px;font-size:1.2rem;">${escapeHtml(match.nombre)}</h3>
      <div class="scan-result-price">${formatPrice(match.precio)}</div>
      <div style="font-size:0.84rem;color:var(--text-muted);">Código: <strong>${escapeHtml(match.codigoBarras)}</strong></div>
      <div class="scan-result-actions">
        <button type="button" class="btn btn-secondary" id="btn-scan-edit">Editar</button>
        <button type="button" class="btn btn-primary" id="btn-scan-next">Escanear otro</button>
      </div>
    `;
    card.hidden = false;

    document.getElementById('btn-scan-edit').addEventListener('click', () => {
      openProductForm({ product: match });
    });
    document.getElementById('btn-scan-next').addEventListener('click', () => {
      card.hidden = true;
      scannerCtrl.resume();
    });
  } else {
    card.innerHTML = `
      <span class="badge badge-desconocido">Código no encontrado</span>
      <h3 style="margin:10px 0 4px;font-size:1.1rem;">${escapeHtml(code)}</h3>
      <p style="margin:0;font-size:0.88rem;color:var(--text-muted);">Este producto aún no está en tu inventario.</p>
      <div class="scan-result-actions">
        <button type="button" class="btn btn-primary" id="btn-scan-register">+ Registrar ahora</button>
        <button type="button" class="btn btn-secondary" id="btn-scan-next">Escanear otro</button>
      </div>
    `;
    card.hidden = false;

    document.getElementById('btn-scan-register').addEventListener('click', () => {
      card.hidden = true;
      openProductForm({ prefillBarcode: code });
    });
    document.getElementById('btn-scan-next').addEventListener('click', () => {
      card.hidden = true;
      scannerCtrl.resume();
    });
  }
}

/* ==========================================================================
   EXPORTACIÓN E IMPORTACIÓN JSON (PORTABILIDAD iOS)
   ========================================================================== */
function buildBackupPayload() {
  return {
    app: 'DulceStock',
    version: 1,
    exportedAt: new Date().toISOString(),
    total: state.products.length,
    productos: state.products
  };
}

function getBackupFilename() {
  const date = new Date().toISOString().slice(0, 10);
  return `dulcestock-inventario-${date}.json`;
}

function exportCatalogJSON() {
  const json = JSON.stringify(buildBackupPayload(), null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.download = getBackupFilename();
  document.body.appendChild(link);
  link.click();
  link.remove();

  setTimeout(() => URL.revokeObjectURL(url), 4000);

  state.meta.lastBackupAt = new Date().toISOString();
  state.meta.dirtySinceBackup = false;
  saveMeta();
  renderSettingsStats();
  showToast('Copia JSON descargada.');
}

async function shareCatalogJSON() {
  try {
    const json = JSON.stringify(buildBackupPayload(), null, 2);
    const file = new File([json], getBackupFilename(), { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({
        title: 'Copia de seguridad DulceStock',
        text: `Catálogo con ${state.products.length} productos.`,
        files: [file]
      });
      state.meta.lastBackupAt = new Date().toISOString();
      state.meta.dirtySinceBackup = false;
      saveMeta();
      renderSettingsStats();
    } else {
      exportCatalogJSON();
    }
  } catch (err) {
    if (err?.name !== 'AbortError') {
      exportCatalogJSON();
    }
  }
}

async function importCatalogJSON(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const rawItems = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.productos) ? parsed.productos : null);

    if (!rawItems) {
      showToast('Formato JSON inválido. Debe contener una lista de productos.', true);
      return;
    }

    const validItems = rawItems.map(sanitizeProduct).filter(Boolean);
    const skipped = rawItems.length - validItems.length;

    if (validItems.length === 0) {
      showToast('No se encontraron productos válidos en el archivo.', true);
      return;
    }

    const mode = document.getElementById('import-mode').value;
    if (mode === 'replace') {
      const ok = window.confirm(
        `Se reemplazará todo tu inventario actual por ${validItems.length} productos. ¿Continuar?`
      );
      if (!ok) return;
      state.products = validItems;
    } else {
      const byId = new Map(state.products.map((p) => [p.id, p]));
      const byCode = new Map(
        state.products.filter((p) => p.codigoBarras).map((p) => [p.codigoBarras, p.id])
      );

      for (const item of validItems) {
        if (byId.has(item.id)) {
          byId.set(item.id, item);
        } else if (item.codigoBarras && byCode.has(item.codigoBarras)) {
          const existingId = byCode.get(item.codigoBarras);
          byId.set(existingId, { ...item, id: existingId });
        } else {
          byId.set(item.id, item);
          if (item.codigoBarras) byCode.set(item.codigoBarras, item.id);
        }
      }
      state.products = Array.from(byId.values());
    }

    await storage.replaceAll(state.products);
    markDirty();
    renderCatalog();
    renderSettingsStats();

    const suffix = skipped > 0 ? ` (${skipped} omitidos por formato)` : '';
    showToast(`Importados ${validItems.length} productos${suffix}.`);
  } catch (err) {
    console.error(err);
    showToast('Error al leer el archivo JSON.', true);
  }
}

async function loadDemoCatalog() {
  const existingNames = new Set(state.products.map((p) => normalizeText(p.nombre)));
  const now = new Date().toISOString();
  let added = 0;

  for (const item of DEMO_PRODUCTS) {
    if (existingNames.has(normalizeText(item.nombre))) continue;
    state.products.push({
      id: generateUUID(),
      nombre: item.nombre,
      precio: item.precio,
      codigoBarras: item.codigoBarras,
      gluten: item.gluten,
      fechaActualizacion: now
    });
    added++;
  }

  if (added === 0) {
    showToast('Los productos de ejemplo ya están en tu catálogo.');
    return;
  }

  await storage.replaceAll(state.products);
  markDirty();
  renderCatalog();
  renderSettingsStats();
  showToast(`Añadidos ${added} productos de ejemplo.`);
}

async function wipeCatalog() {
  if (state.products.length === 0) {
    showToast('El catálogo ya está vacío.');
    return;
  }
  const ok = window.confirm(
    `¿Seguro que quieres borrar los ${state.products.length} productos? Exporta una copia JSON antes si deseas conservarlos.`
  );
  if (!ok) return;

  state.products = [];
  await storage.replaceAll([]);
  markDirty();
  renderCatalog();
  renderSettingsStats();
  showToast('Catálogo vaciado.');
}

/* ==========================================================================
   REGISTRO DEL SERVICE WORKER Y PERSISTENCIA
   ========================================================================== */
async function registerPWAFeatures() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
    } catch (err) {
      console.warn('No se pudo registrar el Service Worker:', err);
    }
  }

  const persistEl = document.getElementById('diag-persist');
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    try {
      const granted = await navigator.storage.persist();
      persistEl.textContent = granted ? 'Persistente (concedido)' : 'Estándar (exportar JSON)';
    } catch (_) {
      persistEl.textContent = 'Estándar';
    }
  } else {
    persistEl.textContent = 'No soportado por Safari';
  }

  // Mostrar botón Compartir nativo si el navegador soporta compartir archivos (iOS 15+)
  try {
    const probe = new File(['{}'], 'test.json', { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [probe] })) {
      document.getElementById('btn-share-json').hidden = false;
    }
  } catch (_) {}
}

/* ==========================================================================
   ENLACE DE EVENTOS E INICIALIZACIÓN
   ========================================================================== */
function bindEvents() {
  // Navegación inferior
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view;
      switchView(target, { mode: 'lookup', autoStart: target === 'scanner' });
    });
  });

  // Botones de nuevo producto y ejemplos
  document.getElementById('btn-new-product').addEventListener('click', () => openProductForm());
  document.getElementById('btn-empty-add').addEventListener('click', () => openProductForm());
  document.getElementById('btn-empty-demo').addEventListener('click', loadDemoCatalog);
  document.getElementById('btn-load-demo').addEventListener('click', loadDemoCatalog);
  document.getElementById('btn-wipe-catalog').addEventListener('click', wipeCatalog);

  // Búsqueda instantánea
  const searchInput = document.getElementById('search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    clearSearchBtn.hidden = !state.searchQuery;
    renderCatalog();
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearSearchBtn.hidden = true;
    renderCatalog();
    searchInput.focus();
  });

  // Filtros rápidos
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-selected', c === chip));
      renderCatalog();
    });
  });

  // Ordenación
  document.getElementById('sort-select').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderCatalog();
  });

  // Click en tarjetas del catálogo (delegación)
  document.getElementById('catalog-list').addEventListener('click', (e) => {
    const card = e.target.closest('.product-card');
    if (card) openDetailModal(card.dataset.productId);
  });

  // Acciones modal detalle
  document.getElementById('btn-detail-edit').addEventListener('click', () => {
    const product = state.products.find((p) => p.id === state.selectedProductId);
    closeModal('modal-detail');
    if (product) openProductForm({ product });
  });
  document.getElementById('btn-detail-delete').addEventListener('click', deleteSelectedProduct);

  // Formulario producto
  document.getElementById('product-form').addEventListener('submit', handleFormSubmit);
  document.getElementById('field-codigo').addEventListener('input', checkDuplicateBarcodeWarning);

  // Escanear código directamente hacia el formulario
  document.getElementById('btn-scan-to-form').addEventListener('click', () => {
    closeModal('modal-form');
    switchView('scanner', { mode: 'capture', autoStart: true });
  });

  document.getElementById('btn-cancel-capture').addEventListener('click', async () => {
    await scannerCtrl.stop();
    await switchView('catalog');
    document.getElementById('modal-form').hidden = false;
  });

  // Controles de cámara
  document.getElementById('btn-start-camera').addEventListener('click', startScannerSafe);
  document.getElementById('btn-toggle-camera').addEventListener('click', () => {
    if (scannerCtrl.isRunning) scannerCtrl.stop();
    else startScannerSafe();
  });
  document.getElementById('btn-toggle-torch').addEventListener('click', () => scannerCtrl.toggleTorch());
  document.getElementById('btn-toggle-sound').addEventListener('click', (e) => {
    beep.enabled = !beep.enabled;
    e.currentTarget.textContent = `Sonido: ${beep.enabled ? 'On' : 'Off'}`;
    e.currentTarget.setAttribute('aria-pressed', String(beep.enabled));
  });

  // Consulta manual de código
  document.getElementById('manual-code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('manual-code-input');
    const code = input.value.trim();
    if (!code) return;
    handleScannedCode(code);
    input.value = '';
  });

  // Exportación e importación JSON
  document.getElementById('btn-export-json').addEventListener('click', exportCatalogJSON);
  document.getElementById('btn-share-json').addEventListener('click', shareCatalogJSON);

  const importInput = document.getElementById('import-file-input');
  document.getElementById('btn-import-json').addEventListener('click', () => {
    importInput.value = '';
    importInput.click();
  });
  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (file) importCatalogJSON(file);
  });

  // Cierre de modales (botón X, fondo oscuro y Escape)
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal('modal-detail');
      closeModal('modal-form');
    }
  });

  // Crítico en iOS Safari: liberar la cámara al bloquear el iPhone o cambiar de app
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && scannerCtrl?.isRunning) {
      scannerCtrl.stop();
    }
  });
  window.addEventListener('pagehide', () => {
    if (scannerCtrl?.isRunning) scannerCtrl.stop();
  });
}

async function bootstrap() {
  loadMeta();

  scannerCtrl = new BarcodeScannerController({
    onDecode: handleScannedCode,
    onStatusChange: (status) => {
      const stage = document.getElementById('scanner-stage');
      const toggleBtn = document.getElementById('btn-toggle-camera');
      const statusText = document.getElementById('scanner-status-text');

      if (status === 'starting') {
        statusText.textContent = 'Solicitando cámara trasera...';
        toggleBtn.disabled = true;
      } else if (status === 'running') {
        stage.classList.add('is-running');
        toggleBtn.disabled = false;
        toggleBtn.textContent = 'Detener cámara';
      } else {
        stage.classList.remove('is-running');
        toggleBtn.disabled = false;
        toggleBtn.textContent = 'Iniciar cámara';
        statusText.textContent = 'Pulsa para activar la cámara trasera';
      }
    }
  });

  bindEvents();
  state.products = await storage.init();
  renderCatalog();
  renderSettingsStats();
  await registerPWAFeatures();
}

document.addEventListener('DOMContentLoaded', bootstrap);
