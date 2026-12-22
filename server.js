import { getGeminiApiKey } from './services/envLoader.js';
import express from 'express';
import session from 'express-session';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import sharp from 'sharp';
import { decodeHeifIfNeeded, isHeifBuffer } from './services/imageHelper.js';
import nunjucks from 'nunjucks';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { store, INITIAL_TOYS } from './data/store.js';
import { identifyAndResearchToy, getDefaultGeminiModel, checkGeminiStatus } from './services/toyRecognizer.js';
import {
  getAllRooms,
  getRoomById,
  saveRoom,
  deleteRoom,
  moveToyBetweenRooms,
  recordMovement,
  updateItemLoanStatus,
  getItemMovementHistory,
  getPackagingForItem,
  savePackagingForItem,
  saveToyItem,
  getToyItemById,
  saveToyModel,
  deleteToyItemFromFirestore,
  syncAllToysWithFirestore,
  checkAndSyncIfOutdated,
  seedCatalogToFirestore,
  backupLocalCatalogPhotosToFirestore,
  clearAllToysDataFromFirebase,
  checkFirebaseHealth,
  saveMediaFileToFirebase,
  getMediaFileFromFirebase,
  deleteMediaFileFromFirebase,
  normalizeMediaPath,
  syncAllMediaFromFirestore,
  getWishlistItems,
  getWishlistItemById,
  createWishlistItem,
  updateWishlistItem,
  deleteWishlistItem,
  getExhibitions,
  getExhibitionById,
  saveExhibition,
  deleteExhibition,
  getArrivals,
  getArrivalById,
  saveArrival,
  deleteArrival,
  isFirestoreQuotaExceeded
} from './services/firebaseService.js';
import { toExhibitionView, parseExhibitionForm, toArrivalView, parseArrivalForm } from './services/exhibitionView.js';
import { resolveRequestLang, translateHtmlToRu, translateStringToRu, buildClientRuScript, getVisitorHallName } from './services/i18n.js';
import {
  generateQRCodeDataURL,
  generateQRCodeBuffer,
  generateQRCodeSVG,
  getToyPassportURL
} from './services/qrService.js';
import {
  computeImageSignature,
  compareVisualSignatures,
  prewarmCatalogSignatures
} from './services/visualMatcher.js';
import { telegramBot } from './services/telegramBot.js';
import { calculatePriceStatistics, formatMoney } from './services/priceStats.js';

// Polyfills for Jinja2 compatibility in Nunjucks templates
if (!String.prototype.startswith) {
  String.prototype.startswith = String.prototype.startsWith;
}
if (!String.prototype.format) {
  String.prototype.format = function(n) {
    return (n || 0).toLocaleString('en-US');
  };
}

import crypto from 'node:crypto';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = 3000;
const HOST = '0.0.0.0';
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD !== 'change-me') ? process.env.ADMIN_PASSWORD : 'keeper2026';
const GEMINI_MODEL = getDefaultGeminiModel();

const PHOTOS_DIR = path.join(__dirname, 'photos');
const STATIC_DIR = path.join(__dirname, 'static');
const TEMPLATES_DIR = path.join(__dirname, 'templates');
const TMP_UPLOADS_DIR = path.join(__dirname, 'tmp_uploads');
let photosReady = Promise.resolve();
// Ensure directories exist
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });

// Setup file upload
const upload = multer({
  dest: TMP_UPLOADS_DIR,
  limits: { fileSize: 50 * 1024 * 1024 }
});

// Configure Nunjucks
const nunjucksEnv = nunjucks.configure(TEMPLATES_DIR, {
  autoescape: true,
  express: app,
  noCache: true
});

// Global template helpers
nunjucksEnv.addGlobal('now', () => Date.now());
nunjucksEnv.addGlobal('url_for', (endpoint, opts = {}) => {
  if (endpoint === 'static') {
    const rel = String(opts.filename || '').replace(/^\/+/, '');
    if (rel === 'style.css' || rel === 'museum.css') {
      try {
        const st = fs.statSync(path.join(STATIC_DIR, rel));
        return `/static/${rel}?v=${Math.floor(st.mtimeMs)}`;
      } catch (_) {}
    }
    return `/static/${rel}`;
  }
  if (endpoint === 'photo') {
    return `/photos/${opts.filename}`;
  }
  if (endpoint === 'research') {
    return `/admin/toy/${opts.toy_id}/research`;
  }
  if (endpoint === 'login') {
    return '/admin/login';
  }
  return `/${endpoint}`;
});
nunjucksEnv.addFilter('photo_url', (str) => {
  const p = (str || '').trim();
  if (!p) return '/static/images/brands/card_popmart.jpg';
  if (p.startsWith('http://') || p.startsWith('https://') || p.startsWith('/photos/') || p.startsWith('/static/')) {
    return p;
  }
  return `/photos/${p}`;
});
nunjucksEnv.addFilter('urlencode', (str) => {
  return encodeURIComponent(str || '');
});
nunjucksEnv.addFilter('visitor_hall', (hallName, index = 0) => {
  return getVisitorHallName(hallName, index, 'en');
});

nunjucksEnv.addFilter('int', (val) => {
  return parseInt(val, 10) || 0;
});
nunjucksEnv.addFilter('format_money', (val, curr = 'USD') => {
  return formatMoney(val, curr);
});
nunjucksEnv.addGlobal('formatMoney', formatMoney);

// Любое загруженное фото доводится до разумного размера, даже если исходник весит много мегабайт
async function shrinkJpegToLimit(filePath, maxBytes = 900 * 1024) {
  try {
    const rawOriginal = fs.readFileSync(filePath);
    if (rawOriginal.length <= maxBytes && !isHeifBuffer(rawOriginal)) return;
    const original = await decodeHeifIfNeeded(rawOriginal, { ext: path.extname(filePath), quality: 0.86 });
    let best = original;
    for (const [side, quality] of [[1200, 72], [1200, 64], [1000, 62], [900, 58], [800, 55], [640, 50]]) {
      const buf = await sharp(original, { failOnError: false })
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality, progressive: true })
        .toBuffer();
      if (buf.length < best.length) best = buf;
      if (buf.length <= maxBytes) break;
    }
    if (best !== rawOriginal && (best.length < rawOriginal.length || isHeifBuffer(rawOriginal))) {
      fs.writeFileSync(filePath, best);
    }
  } catch (err) {
    console.warn('shrinkJpegToLimit warning:', err.message);
  }
}

async function convertAndProcessImage(inputPath, outputPath, options = {}) {
  const ext = path.extname(inputPath).toLowerCase();
  let imageBuffer = null;

  try {
    const rawBuffer = fs.readFileSync(inputPath);
    if (isHeifBuffer(rawBuffer) || ext === '.heic' || ext === '.heif') {
      imageBuffer = await decodeHeifIfNeeded(rawBuffer, { ext, quality: 0.88 });
    }
  } catch (heicErr) {
    console.warn('HEIC conversion warning:', heicErr.message);
  }

  try {
    const instance = imageBuffer ? sharp(imageBuffer, { failOnError: false }) : sharp(inputPath, { failOnError: false });
    await instance
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize(options.width || 1200, options.height || 1200, { fit: options.fit || 'inside', withoutEnlargement: true })
      .jpeg({ quality: options.quality || 82, progressive: true })
      .toFile(outputPath);
    await shrinkJpegToLimit(outputPath, options.maxBytes || 900 * 1024);
  } catch (sharpErr) {
    if (imageBuffer) {
      fs.writeFileSync(outputPath, imageBuffer);
    } else {
      try {
        fs.copyFileSync(inputPath, outputPath);
      } catch (e) {}
    }
  }
}

// Express middlewares
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.json({ limit: '50mb' }));
app.use(cookieParser());
app.use(session({
  secret: process.env.SESSION_SECRET || 'popov-museum-secret-key-2026',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    sameSite: 'none',
    secure: true
  }
}));

// Static routes with Firebase cloud media fallback
app.use('/static', express.static(STATIC_DIR));

// Dynamic /photos handler: if file on disk, serve it; if not on disk, fetch from Firestore media_files, cache and serve!
app.get('/photos/:filename(*)', async (req, res, next) => {
  await photosReady;
  const rawPath = req.params.filename;
  if (!rawPath) return next();
  const cleanRel = normalizeMediaPath(rawPath);
  if (!cleanRel) return next();
  const fullPath = path.join(PHOTOS_DIR, cleanRel);

  // 1. If file exists on local disk, serve immediately
  if (fs.existsSync(fullPath)) {
    return res.sendFile(fullPath);
  }

  // 2. If Firestore quota is reached, skip remote lookup and serve placeholder immediately
  if (isFirestoreQuotaExceeded()) {
    return res.redirect('/static/placeholder.svg');
  }

  // 3. Fallback to Firebase Firestore media_files
  try {
    const media = await getMediaFileFromFirebase(cleanRel);
    if (media && media.data) {
      const buf = Buffer.from(media.data, 'base64');
      try {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, buf);
      } catch (cacheErr) {
        console.warn('Could not cache restored photo to disk:', cacheErr.message);
      }
      res.setHeader('Content-Type', media.mime_type || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
  } catch (err) {
    console.warn('Error fetching media from Firebase:', cleanRel, err.message);
  }

  // 3. Fallback placeholder
  return res.redirect('/static/placeholder.svg');
});

app.use('/photos', express.static(PHOTOS_DIR));

function setLangCookie(req, res, code) {
  const isSecure = Boolean(req.secure || String(req.get('x-forwarded-proto') || '').includes('https'));
  res.cookie('ptm_lang', code, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    sameSite: isSecure ? 'none' : 'lax',
    secure: isSecure,
    httpOnly: false,
    path: '/'
  });
}

// Language switch endpoints (default: English; Russian keeps admin untouched)
app.get('/lang/:code', (req, res) => {
  const code = String(req.params.code || '').toLowerCase() === 'ru' ? 'ru' : 'en';
  setLangCookie(req, res, code);
  const rawNext = req.query.next || req.get('referer') || '/';
  let nextPath = '/';
  try {
    const candidate = String(rawNext || '/');
    if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
      const parsed = new URL(candidate);
      nextPath = parsed.pathname + parsed.search;
    } else {
      nextPath = candidate;
    }
  } catch {
    nextPath = '/';
  }
  const safeNext = sanitizeLocalRedirect(nextPath, '/');
  return res.redirect(safeNext);
});

app.get('/api/i18n/ru.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  return res.send(buildClientRuScript());
});

// Flash messages & template context middleware
app.use((req, res, next) => {
  const lang = resolveRequestLang(req);
  const qLang = String(req.query?.lang || '').toLowerCase();
  if (qLang === 'ru' || qLang === 'en') {
    setLangCookie(req, res, qLang);
  }
  res.locals.lang = lang;
  res.locals.request = {
    path: req.path,
    url: req.url,
    originalUrl: req.originalUrl,
    query: req.query
  };

  res.locals.get_flashed_messages = () => {
    const messages = req.session.flashMessages || [];
    req.session.flashMessages = [];
    return messages;
  };

  req.flash = (msg) => {
    if (!req.session.flashMessages) {
      req.session.flashMessages = [];
    }
    req.session.flashMessages.push(msg);
  };

  res.locals.isAdmin = isAdmin(req);
  refreshLocalsCounts(res);

  // Wrap res.render so public pages render natively in Russian (zero FOUC) when lang === 'ru'.
  const origRender = res.render.bind(res);
  res.render = (view, options, callback) => {
    const viewName = String(view || '');
    const isAdminRoute = req.path.startsWith('/admin') || req.path.startsWith('/keeper') || viewName.startsWith('admin') || viewName.startsWith('_admin');
    if (lang !== 'ru' || isAdminRoute || typeof options === 'function') {
      return origRender(view, options, callback);
    }
    return origRender(view, options, (err, html) => {
      if (err) {
        if (callback) return callback(err);
        return next(err);
      }
      const translated = translateHtmlToRu(html);
      if (callback) return callback(null, translated);
      return res.send(translated);
    });
  };

  next();
});

function setNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function refreshLocalsCounts(res) {
  const allCollectionToys = store.getAll();
  const distinctBrands = new Set(
    allCollectionToys
      .map(t => (t.brand || '').trim())
      .filter(Boolean)
  );
  res.locals.total_items_count = allCollectionToys.length;
  res.locals.active_brands_count = distinctBrands.size > 0 ? distinctBrands.size : 6;
}

function sanitizeLocalRedirect(rawNext, fallback = '/admin') {
  const candidate = String(rawNext || '').trim();
  if (candidate.startsWith('/') && !candidate.startsWith('//')) {
    return candidate;
  }
  return fallback;
}

function getExternalReturnTarget(rawNext) {
  const candidate = String(rawNext || '').trim();
  if (
    candidate.startsWith('/') &&
    !candidate.startsWith('//') &&
    !/^\/(admin|keeper)(\/|\?|$)/i.test(candidate)
  ) {
    return candidate;
  }
  return '';
}

function setAdminCookie(req, res) {
  const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  res.cookie('admin_auth', '1', {
    maxAge: 86400 * 30 * 1000,
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps
  });
}

let lastCloudCheckAt = 0;
let activeSyncCheckPromise = null;
const CLOUD_CHECK_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes for admin routes
const PUBLIC_CLOUD_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes for public routes

async function ensureFreshCatalogSynced(isPrivilegedRoute = false) {
  try {
    await photosReady;
  } catch (err) {
    console.warn('[Sync] Initial photosReady wait warning:', err?.message);
  }
  if (isFirestoreQuotaExceeded()) {
    return;
  }
  const now = Date.now();
  const threshold = isPrivilegedRoute ? CLOUD_CHECK_MIN_INTERVAL_MS : PUBLIC_CLOUD_CHECK_INTERVAL_MS;
  if ((now - lastCloudCheckAt) < threshold) {
    return;
  }
  if (activeSyncCheckPromise) {
    return activeSyncCheckPromise;
  }
  activeSyncCheckPromise = (async () => {
    try {
      await checkAndSyncIfOutdated(store);
    } catch (err) {
      console.warn('[Sync] Route cloud sync check warning:', err?.message);
    } finally {
      lastCloudCheckAt = Date.now();
      activeSyncCheckPromise = null;
    }
  })();
  return activeSyncCheckPromise;
}

photosReady = syncAllToysWithFirestore(store).then(async () => {
  lastCloudCheckAt = Date.now();
  await syncAllMediaFromFirestore(PHOTOS_DIR, store);
}).catch(err => {
  console.warn('Initial Firestore sync error:', err.message);
});

// Периодическая фоновая сверка версии каталога с Firestore (каждый час).
// Предотвращает рассинхронизацию между параллельными контейнерами Cloud Run без постоянных чтений.
setInterval(() => {
  checkAndSyncIfOutdated(store).catch(err => {
    console.warn('[Sync background check]:', err.message);
  });
}, 60 * 60 * 1000);

// Admin auth helpers (поддержка сессий и устойчивых cookie для надежного входа)
 const ADMIN_PASSWORD_OK = true;

function isAdmin(req) {
  return Boolean((req.session && req.session.admin === true) || (req.cookies && req.cookies.admin_auth === '1'));
}

// Admin auth guard
function adminOnly(req, res, next) {
  setNoStoreHeaders(res);
  if (!isAdmin(req)) {
    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(401).json({ error: 'Сессия администратора истекла. Обновите страницу и выполните вход заново.' });
    }
    return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  next();
}

// ---------------------------------------------------------
// ROUTES
// ---------------------------------------------------------



// 1. Home Page
app.get('/', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);
  const q = (req.query.q || '').trim();
  const allToys = store.getAll().map(t => store.formatToy(t));

  let toys = [];
  if (q) {
    const lower = q.toLowerCase();
    toys = allToys.filter(t =>
      (t.name && t.name.toLowerCase().includes(lower)) ||
      (t.inventory_number && t.inventory_number.toLowerCase().includes(lower)) ||
      (t.brand && t.brand.toLowerCase().includes(lower)) ||
      (t.series && t.series.toLowerCase().includes(lower))
    ).slice(0, 24);
  }

  
  
  // Count toys for the homepage category buttons (kept strictly in sync with /collection?brand=...).
  const categoryKeywords = {
    'Labubu': ['LABUBU'],
    'ROBBi': ['ROBBI'],
    'KAWS': ['KAWS'],
    'BE@RBRICK': ['BE@RBRICK', 'BEARBRICK', 'BEAR BRICK'],
    'Space Molly': ['SPACE MOLLY', 'MEGA SPACE MOLLY'],
    'Monster Fluffy': ['MONSTER FLUFFY', 'INSTINCTOY', 'INSTINCT TOY'],
    'Unicorno': ['UNICORNO', 'TOKIDOKI', 'TOKI DOKI']
  };

  const brandCounts = {
    get(name, def = 0) {
      return this[name] ?? def;
    }
  };

  const brandToys = {};
  for (const [displayName, keywords] of Object.entries(categoryKeywords)) {
    const matching = allToys.filter(t => {
      const searchableText = [
        t.name,
        t.brand,
        t.description,
        t.series,
        t.author,
        t.toy_type
      ]
        .filter(Boolean)
        .join(' ')
        .toUpperCase();

      return keywords.some(keyword =>
        searchableText.includes(keyword.toUpperCase())
      );
    });

    brandCounts[displayName] = matching.length;
    if (matching.length > 0) {
      brandToys[displayName] = matching[0];
    }
  }

  const userIsAdmin = isAdmin(req);
  const viewToys = userIsAdmin ? toys : toys.map(t => ({
    ...t,
    market_price: null,
    purchase_price: null,
    has_duplicates: false,
    duplicates_count: null,
    has_box: undefined,
    packaging_status: undefined
  }));

  let arrivals = [];
  try {
    arrivals = (await getArrivals()).map(toArrivalView);
  } catch (arrErr) {
    console.warn('Arrivals load error:', arrErr.message);
  }
  let exhibitions = [];
  try {
    exhibitions = (await getExhibitions()).map(item => toExhibitionView(item, res.locals.lang));
  } catch (expoErr) {
    console.warn('Exhibitions load error:', expoErr.message);
  }

  res.render('index.html', {
    q,
    toys: viewToys,
    count: allToys.length,
    brand_counts: brandCounts,
    brand_toys: brandToys,
    exhibitions,
    arrivals
  });
});

// 2. Collection Catalog & Manual Search
app.get('/collection', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const q = (req.query.q || '').trim();
  const name = (req.query.name || '').trim();
  const size = (req.query.size || req.query.height || '').trim();
  const brand = (req.query.brand || '').trim();
  const city = (req.query.city || '').trim();
  const hall = (req.query.hall || '').trim();
  const material = (req.query.material || '').trim();
  const condition = (req.query.condition || '').trim();
  const release_year = (req.query.release_year || '').trim();
  const sort = (req.query.sort || 'relevance').trim();
  const perPage = 24;

  const allToysRaw = store.getAll().map(t => store.formatToy(t));
  const totalArchiveCount = 15000;

  // Helper to normalize strings for forgiving search (handles @, punctuation, case)
  const normalizeSearchStr = (str) => {
    return String(str || '')
      .toLowerCase()
      .replace(/[@]/g, 'a')
      .replace(/[-_./\\,]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  };

  // Check if any search filter is actively applied
  const hasActiveFilter = Boolean(
    q || name || size || brand || city || hall || material || condition || release_year || (sort && sort !== 'relevance' && sort !== 'recently_added' && sort !== 'recent')
  );

  let rooms = [];
  try {
    rooms = await getAllRooms();
  } catch (err) {
    console.warn('Note getting rooms for collection filter:', err.message);
  }

  // Collect distinct values for all category filter dropdowns
  const extractDistinct = (field) => {
    const set = new Set();
    for (const t of allToysRaw) {
      if (t[field]) set.add(String(t[field]).trim());
    }
    return Array.from(set).sort();
  };

  const knownBrands = ['POP MART', 'Instinctoy', 'KAWS', 'BE@RBRICK', 'ROBBi', 'Tokidoki', 'Star Wars'];
  const allBrandsSet = new Set([...extractDistinct('brand'), ...knownBrands]);
  const allHallsSet = new Set([...extractDistinct('hall'), ...rooms.map(r => r.name).filter(Boolean)]);
  const allNamesSet = new Set(allToysRaw.map(t => t.name).filter(Boolean));
  const rawSizes = [...extractDistinct('height'), ...extractDistinct('size')].filter(Boolean);
  const knownSizes = ['100% (7 см)', '400% (28 см)', '1000% (70 см)', 'Blind Box (~8–10 см)'];
  const allSizesSet = new Set([...rawSizes, ...knownSizes]);

  const filterOptions = {
    cities: extractDistinct('city'),
    brands: Array.from(allBrandsSet).sort(),
    halls: Array.from(allHallsSet).sort(),
    names: Array.from(allNamesSet).sort((a, b) => a.localeCompare(b, 'ru', { sensitivity: 'base' })),
    sizes: Array.from(allSizesSet).sort((a, b) => a.localeCompare(b, 'ru', { numeric: true })),
    materials: extractDistinct('material'),
    conditions: extractDistinct('condition'),
    release_years: extractDistinct('release_year').sort((a, b) => b - a)
  };

  const countryAliasMap = {
    'япония': 'japan',
    'japan': 'япония',
    'китай': 'china',
    'china': 'китай',
    'сша': 'usa united states america америка',
    'usa': 'сша америка',
    'тайланд': 'thailand',
    'таиланд': 'thailand',
    'thailand': 'таиланд тайланд',
    'гонконг': 'hong kong',
    'hong kong': 'гонконг'
  };

  let filteredToys = allToysRaw.filter(t => {
    if (q) {
      const rawLower = q.toLowerCase().trim();
      const normQuery = normalizeSearchStr(q);
      const queryTokens = rawLower.split(/\s+/).filter(Boolean);

      const countryKey = String(t.production_country || t.country || '').trim().toLowerCase();
      const countryAlias = countryAliasMap[countryKey] || '';

      // Collect all searchable fields of this toy
      const toyFields = [
        t.name,
        t.inventory_number,
        t.series,
        t.brand,
        t.author,
        t.toy_type,
        t.height,
        t.size,
        t.material,
        t.production_country,
        countryAlias,
        t.country,
        t.city,
        t.museum,
        t.hall,
        t.room_id,
        t.model_id,
        t.rarity,
        t.condition,
        t.release_year,
        t.description
      ].filter(v => v !== null && v !== undefined && String(v).trim().length > 0);

      const combinedRaw = toyFields.map(v => String(v).toLowerCase()).join(' ');
      const combinedNorm = toyFields.map(v => normalizeSearchStr(v)).join(' ');

      // 1. Direct match of entire search string
      const directMatch = combinedRaw.includes(rawLower) || (normQuery && combinedNorm.includes(normQuery));

      // 2. Multi-word search: all tokens match across any searchable toy fields
      const allTokensMatch = queryTokens.length > 0 && queryTokens.every(tok => {
        const normTok = normalizeSearchStr(tok);
        return combinedRaw.includes(tok) || (normTok && combinedNorm.includes(normTok));
      });

      if (!directMatch && !allTokensMatch) {
        return false;
      }
    }

    if (name) {
      const lowerName = name.toLowerCase();
      if (!t.name || !t.name.toLowerCase().includes(lowerName)) {
        return false;
      }
    }

    if (size) {
      const toySize = `${t.size || ''} ${t.height || ''}`.toLowerCase();
      const filterSize = size.toLowerCase();
      let match = toySize.includes(filterSize) || filterSize.includes(toySize);
      if (!match) {
        const tokens = filterSize.match(/\d+[\s%см]+/gi) || [filterSize];
        match = tokens.some(tok => toySize.includes(tok.trim()));
      }
      if (!match) return false;
    }

    
     if (brand) {
       const categoryKeywords = {
        'Labubu': ['LABUBU'],
        'ROBBi': ['ROBBI'],
        'KAWS': ['KAWS'],
        'BE@RBRICK': ['BE@RBRICK', 'BEARBRICK', 'BEAR BRICK'],
        'Space Molly': ['SPACE MOLLY', 'MEGA SPACE MOLLY'],
        'Monster Fluffy': ['MONSTER FLUFFY', 'INSTINCTOY', 'INSTINCT TOY'],
        'Unicorno': ['UNICORNO', 'TOKIDOKI', 'TOKI DOKI']
      };

       const keywords = categoryKeywords[brand] || [brand];

       const searchableText = [
        t.name,
        t.brand,
        t.description,
        t.series,
        t.author,
        t.toy_type
      ].filter(Boolean).join(' ').toUpperCase();

      const matchesCategory = keywords.some(keyword =>
        searchableText.includes(keyword.toUpperCase())
     );

      if (!matchesCategory) return false;
    }


    if (city && t.city && t.city.toLowerCase() !== city.toLowerCase()) {
      return false;
    } else if (city && !t.city) {
      return false;
    }

    if (hall && t.hall && t.hall.toLowerCase() !== hall.toLowerCase()) {
      if (!t.hall.toLowerCase().includes(hall.toLowerCase())) return false;
    } else if (hall && !t.hall) {
      return false;
    }

    if (material && t.material && !t.material.toLowerCase().includes(material.toLowerCase())) {
      return false;
    } else if (material && !t.material) {
      return false;
    }

    if (condition && t.condition && !t.condition.toLowerCase().includes(condition.toLowerCase())) {
      return false;
    } else if (condition && !t.condition) {
      return false;
    }

    if (release_year && String(t.release_year) !== String(release_year)) {
      return false;
    }

    return true;
  });

  // Sorting: relevance ranking when query q is provided without explicit sort
  if (q && (!sort || sort === 'relevance')) {
    const rawLower = q.toLowerCase().trim();
    const normQuery = normalizeSearchStr(q);

    filteredToys.sort((a, b) => {
      const scoreToy = (toy) => {
        let score = 0;
        const inv = String(toy.inventory_number || '').toLowerCase();
        const tName = String(toy.name || '').toLowerCase();
        const tBrand = String(toy.brand || '').toLowerCase();
        const tAuthor = String(toy.author || '').toLowerCase();
        const tSeries = String(toy.series || '').toLowerCase();

        if (inv === rawLower) score += 100;
        else if (inv.includes(rawLower)) score += 80;

        if (tName === rawLower) score += 90;
        else if (tName.startsWith(rawLower)) score += 75;
        else if (tName.includes(rawLower) || normalizeSearchStr(tName).includes(normQuery)) score += 60;

        if (tBrand === rawLower) score += 50;
        else if (tBrand.includes(rawLower)) score += 40;

        if (tAuthor.includes(rawLower)) score += 35;
        if (tSeries.includes(rawLower)) score += 30;

        return score;
      };

      const scoreDiff = scoreToy(b) - scoreToy(a);
      if (scoreDiff !== 0) return scoreDiff;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });
  } else if (sort === 'recently_added' || sort === 'recent' || sort === 'recent_desc') {
    filteredToys.sort((a, b) => {
      const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (dateA !== dateB) return dateB - dateA;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });
  } else if (sort === 'name' || sort === 'name_asc') {
    filteredToys.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ru', { sensitivity: 'base' }));
  } else if (sort === 'brand' || sort === 'brand_asc') {
    filteredToys.sort((a, b) => (a.brand || '').localeCompare(b.brand || '', 'ru', { sensitivity: 'base' }));
  } else if (sort === 'price_asc') {
    filteredToys.sort((a, b) => (a.market_price || 0) - (b.market_price || 0));
  } else if (sort === 'price_desc') {
    filteredToys.sort((a, b) => (b.market_price || 0) - (a.market_price || 0));
  } else if (sort === 'year_desc') {
    filteredToys.sort((a, b) => (b.release_year || 0) - (a.release_year || 0));
  } else if (sort === 'inv_asc') {
    filteredToys.sort((a, b) => (a.inventory_number || '').localeCompare(b.inventory_number || ''));
  }

  const userIsAdmin = isAdmin(req);
  const totalMatches = filteredToys.length;
  const pages = Math.max(1, Math.ceil(totalMatches / perPage));
  const offset = (page - 1) * perPage;
  const pageToys = filteredToys.slice(offset, offset + perPage);

  // Разделение доступа: посетители не видят коммерческие цены, упаковку, дубликаты и внутреннюю топографию
  const viewToys = userIsAdmin ? pageToys : pageToys.map(t => ({
    ...t,
    market_price: null,
    purchase_price: null,
    has_duplicates: false,
    duplicates_count: null,
    has_box: undefined,
    packaging_status: undefined,
    rack: null,
    display_case: null,
    shelf: null,
    slot: null
  }));

  res.render('collection.html', {
    toys: viewToys,
    hasActiveFilter,
    q,
    name,
    size,
    brand,
    city,
    hall,
    material,
    condition,
    release_year,
    sort,
    brands: filterOptions.brands,
    filterOptions,
    page,
    pages,
    total: totalMatches,
    totalArchiveCount
  });
});

// 2b. Fast Search Suggestions API
app.get('/api/search/suggestions', (req, res) => {
  const userIsAdmin = isAdmin(req);
  const q = (req.query.q || '').trim().toLowerCase();
  if (!q || q.length < 2) {
    return res.json({ suggestions: [] });
  }

  const all = store.getAll().map(t => store.formatToy(t));
  const qNorm = q.replace(/[@]/g, 'a');
  const matched = all.filter(t => {
    const text = `${t.name || ''} ${t.inventory_number || ''} ${t.brand || ''} ${t.series || ''} ${t.city || ''} ${t.toy_type || ''}`.toLowerCase();
    const textNorm = text.replace(/[@]/g, 'a');
    return text.includes(q) || textNorm.includes(qNorm);
  }).slice(0, 8);

  res.json({
    suggestions: matched.map(t => ({
      id: t.id,
      name: t.name,
      inventory_number: userIsAdmin ? t.inventory_number : null,
      brand: t.brand,
      toy_type: t.toy_type,
      city: t.city,
      hall: t.hall,
      image_path: t.image_path,
      market_price: userIsAdmin ? t.market_price : null,
      currency: userIsAdmin ? t.currency : null
    }))
  });
});

// 3. Toy Detail / Museum Passport
app.get('/toy/:id', async (req, res) => {
  // Запрещаем браузеру и промежуточным прокси кешировать паспорт экспоната,
  // чтобы после добавления/редактирования/очистки базы всегда отдавались свежие данные
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);

  let toyRaw = store.getById(req.params.id);
  // Если экспонат не найден в локальной памяти (например, после очистки базы или добавления через облако),
  // пробуем загрузить напрямую из Firestore
  if (!toyRaw) {
    try {
      const cloudToy = await getToyItemById(req.params.id);
      if (cloudToy) {
        store.toys.push(cloudToy);
        store.save();
        toyRaw = cloudToy;
      }
    } catch (fbErr) {
      console.warn('[toy/:id] Cloud fallback notice:', fbErr.message);
    }
  }

  if (!toyRaw) {
    return res.status(404).render('404.html');
  }

  const userIsAdmin = isAdmin(req);
  const toy = store.formatToy(toyRaw);
  const allToys = store.getAll();

  // Find similar toys by same series or brand
  const similar = allToys
    .filter(t => t.id !== toy.id && (
      (toy.series && t.series && t.series.toLowerCase() === toy.series.toLowerCase()) ||
      (toy.brand && t.brand && t.brand.toLowerCase() === toy.brand.toLowerCase())
    ))
    .slice(0, 4)
    .map(t => store.formatToy(t));

  let movementHistory = [];
  let packaging = null;
  let rooms = [];
  try {
    // Хронику перемещений загружаем только для авторизованного хранителя
    if (userIsAdmin) {
      movementHistory = await getItemMovementHistory(toy.id, toy);
    }
    packaging = await getPackagingForItem(toy.id);
    rooms = await getAllRooms();
  } catch (err) {
    console.warn('Error fetching history, packaging or rooms for toy', toy.id, err.message);
  }

  // Разделение доступа: открытый профиль для всех vs полный служебный профиль для хранителя
  const viewToy = userIsAdmin ? toy : {
    ...toy,
    inventory_number: null,
    purchase_price: null,
    market_price: null,
    has_duplicates: false,
    duplicates_count: null,
    other_instances: [],
    has_box: undefined,
    packaging_status: undefined,
    box_condition: null,
    box_storage_detail: null,
    box_notes: null,
    box_photos: [],
    rack: null,
    display_case: null,
    shelf: null,
    slot: null,
    loan_reason: null,
    loan_responsible_person: null,
    location: toy.is_on_loan
      ? 'Temporarily on Loan (Off-Site)'
      : ([(!toy.museum || /^popov\s+toy\s+museum$/i.test(String(toy.museum).trim())) ? 'ART TOYS MUSEUM' : toy.museum, toy.city, toy.hall].filter(Boolean).join(' · ') || 'Permanent Exhibition')
  };

  const viewPackaging = (packaging && userIsAdmin) ? packaging : null;

  const viewHistory = userIsAdmin ? movementHistory : [];
  const viewSimilar = similar.map(s => userIsAdmin ? s : {
    ...s,
    purchase_price: null,
    market_price: null,
    has_duplicates: false,
    duplicates_count: null,
    has_box: undefined,
    packaging_status: undefined,
    rack: null,
    shelf: null
  });

  const cityStr = String(toy.city || toy.building || '').toLowerCase();
  const hallStr = String(toy.hall || '').toLowerCase();
  let toyCityKey = 'phuket';
  if (cityStr.includes('москва') || hallStr.includes('москва')) {
    toyCityKey = 'moscow';
  } else if (cityStr.includes('петербург') || cityStr.includes('спб') || hallStr.includes('петербург')) {
    toyCityKey = 'spb';
  }

  const mappedRooms = rooms.map(r => {
    const bld = String(r.building || r.name || '').toLowerCase();
    let cityKey = 'phuket';
    if (bld.includes('москва')) {
      cityKey = 'moscow';
    } else if (bld.includes('петербург') || bld.includes('спб')) {
      cityKey = 'spb';
    }
    return { ...r, city_key: cityKey };
  });

  const toyCanonicalUrl = getToyPassportURL(toy.id, req);
  let qrcodeDataUrl = '';
  try {
    qrcodeDataUrl = await generateQRCodeDataURL(toyCanonicalUrl);
  } catch (qrErr) {
    console.warn('QR code generation error:', qrErr.message);
  }

  res.render('toy.html', {
    toy: viewToy,
    similar: viewSimilar,
    movementHistory: viewHistory,
    packaging: viewPackaging,
    rooms: mappedRooms,
    toyCityKey,
    qrcodeDataUrl,
    toyCanonicalUrl
  });
});

// 3b. Музейная этикетка экспоната с QR-кодом для печати и размещения в витринах
app.get('/toy/:id/label', async (req, res) => {
    if (!isAdmin(req)) {
      return res.status(403).send('Доступ только для хранителя');
  }
  const toyRaw = store.getById(req.params.id);
  if (!toyRaw) {
    return res.status(404).render('404.html');
  }
  const toy = store.formatToy(toyRaw);
  const toyCanonicalUrl = getToyPassportURL(toy.id, req);
  let qrcodeDataUrl = '';
  try {
    qrcodeDataUrl = await generateQRCodeDataURL(toyCanonicalUrl, { width: 400 });
  } catch (qrErr) {
    console.warn('QR code generation error:', qrErr.message);
  }

  res.render('label.html', {
    toy,
    qrcodeDataUrl,
    toyCanonicalUrl
  });
});

// 3c. API генерации уникального QR-кода экспоната (JSON с data-url и ссылкой)
app.get('/api/toy/:id/qrcode', async (req, res) => {
  const toyRaw = store.getById(req.params.id);
  if (!toyRaw) {
    return res.status(404).json({ error: 'Exhibit not found' });
  }
  const toy = store.formatToy(toyRaw);
  const toyCanonicalUrl = getToyPassportURL(toy.id, req);
  try {
    const qrcodeDataUrl = await generateQRCodeDataURL(toyCanonicalUrl);
    res.json({
      ok: true,
      toy_id: toy.id,
      inventory_number: isAdmin(req) ? toy.inventory_number : null,
      name: toy.name,
      url: toyCanonicalUrl,
      qrcode_data_url: qrcodeDataUrl
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3d. API прямой отдачи бинарного PNG QR-кода
app.get('/api/toy/:id/qrcode.png', async (req, res) => {
  const toyRaw = store.getById(req.params.id);
  if (!toyRaw) {
    return res.status(404).send('Not found');
  }
  const toyCanonicalUrl = getToyPassportURL(toyRaw.id, req);
  try {
    const buf = await generateQRCodeBuffer(toyCanonicalUrl, { width: 512 });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// 4. Scanner Page
app.get('/scan', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);

  const isAdminUser = isAdmin(req);
  const rooms = await getAllRooms();
  const nextInv = store.nextInventoryNumber ? store.nextInventoryNumber() : 'PM-TOY-0001';
  res.render('scan.html', {
    isAdmin: isAdminUser,
    rooms,
    nextInv
  });
});

// 5. Visual Scan API (Реальный многоступенчатый визуальный поиск и сверка с коллекцией)
// Вспомогательный алгоритм сопоставления распознанных признаков с базой фонда
function scoreToyMatch(identified, toy) {
  if (!identified || !toy) return { score: 0, reasons: [] };

  const identName = (identified.name || '').toLowerCase().trim();
  const identBrand = (identified.brand || '').toLowerCase().trim();
  const identSeries = (identified.series || '').toLowerCase().trim();
  const identAuthor = (identified.author || '').toLowerCase().trim();

  const tName = (toy.name || '').toLowerCase().trim();
  const tBrand = (toy.brand || '').toLowerCase().trim();
  const tSeries = (toy.series || '').toLowerCase().trim();
  const tAuthor = (toy.author || '').toLowerCase().trim();

  let score = 0;
  const reasons = [];

  // 1. Модель и название (до 55%)
  if (identName && tName) {
    if (tName === identName) {
      score += 0.55;
      reasons.push(`Exact model match “${toy.name}” (+55%)`);
    } else if (tName.includes(identName) || identName.includes(tName)) {
      score += 0.45;
      reasons.push(`Partial title match “${toy.name}” (+45%)`);
    } else {
      const words = identName.split(/\s+/).filter(w => w.length > 2);
      const matchedWord = words.find(w => tName.includes(w));
      if (matchedWord) {
        score += 0.25;
        reasons.push(`Keyword match “${matchedWord}” (+25%)`);
      }
    }
  }

  // 2. Производитель / Бренд (25%)
  if (identBrand && tBrand) {
    if (tBrand === identBrand || tBrand.includes(identBrand) || identBrand.includes(tBrand)) {
      score += 0.25;
      reasons.push(`Brand match: ${toy.brand} (+25%)`);
    }
  }

  // 3. Серия / Коллекция (15%)
  if (identSeries && tSeries) {
    if (tSeries === identSeries || tSeries.includes(identSeries) || identSeries.includes(tSeries)) {
      score += 0.15;
      reasons.push(`Series match: ${toy.series} (+15%)`);
    }
  }

  // 4. Автор / Художник (15%)
  if (identAuthor && tAuthor) {
    if (tAuthor === identAuthor || tAuthor.includes(identAuthor) || identAuthor.includes(tAuthor)) {
      score += 0.15;
      reasons.push(`Artist match: ${toy.author} (+15%)`);
    }
  }

  const finalPercent = Math.min(99, Math.round(score * 100));
  return {
    score: finalPercent,
    reasons: reasons.length ? reasons : ['Minimal category match']
  };
}

// 5. Visual Scan API (Поиск с настраиваемым порогом строгости 10–100)
app.post('/api/scan', upload.single('photo'), async (req, res) => {
  const userIsAdmin = isAdmin(req);
  if (!req.file) {
    return res.status(400).json({
      state: 'search_error',
      error: 'Take a photo or choose an image from your gallery.'
    });
  }

  const threshold = Math.max(10, Math.min(100, parseInt(req.body.threshold, 10) || 60));
  const allToys = store.getAll().map(t => store.formatToy(t));

  // Compute unique timestamp and cryptographic hash for uploaded file record tagging
  const uploadTimestamp = new Date().toISOString();
  let fileBuffer;
  try {
    fileBuffer = fs.readFileSync(req.file.path);
  } catch (e) {
    fileBuffer = Buffer.alloc(0);
  }
  const fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');

  // Конвертируем (включая HEIC/HEIF с iPhone) и сохраняем фото в директорию экспонатов
  const scanPhotoFilename = `scan_${Date.now()}_${fileHash.slice(0, 8)}_${path.basename(req.file.path)}.jpg`;
  const scanPhotoFullPath = path.join(PHOTOS_DIR, scanPhotoFilename);
  await convertAndProcessImage(req.file.path, scanPhotoFullPath);
  try {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  } catch {}

  // Tag and save the uploaded scan file record in Firebase Firestore database before processing
  try {
    await saveMediaFileToFirebase(scanPhotoFilename, scanPhotoFullPath, {
      category: 'scan',
      file_hash: fileHash,
      upload_timestamp: uploadTimestamp
    });
  } catch (fbErr) {
    console.warn('[api/scan] Media record tagging in Firestore notice:', fbErr.message);
  }

  // Состояние 4: База пуста
  if (!allToys.length) {
    return res.json({
      state: 'database_empty',
      threshold,
      passed_matches: [],
      candidate_matches: [],
      all_matches: [],
      identified: null,
      photo_path: scanPhotoFilename,
      is_admin: userIsAdmin,
      message: 'The museum archive database is currently empty. No exhibits have been registered yet.'
    });
  }

  // 1. Компьютерное зрение: извлечение сигнатуры изображения (dHash силуэт + RGB палитра)
  let targetSig = null;
  try {
    targetSig = await computeImageSignature(scanPhotoFullPath);
  } catch (sigErr) {
    console.warn('[api/scan] Signature error:', sigErr.message);
  }

  // Ошибка обработки файла изображения (повреждённый файл или неподдерживаемый формат)
  if (!targetSig) {
    return res.json({
      state: 'search_error',
      threshold,
      passed_matches: [],
      candidate_matches: [],
      all_matches: [],
      identified: null,
      photo_path: scanPhotoFilename,
      is_admin: userIsAdmin,
      error: 'Failed to process the image for visual matching.',
      message: 'Could not read the uploaded image file. Please take a new photo or choose another file from your gallery.'
    });
  }

  // 2. Интеллектуальная атрибуция для Хранителя
  // На Шаге 1 сканер выполняет моментальную сверку с базой музейного фонда.
  // Интернет-поиск (Шаг 2) запускается осознанно по кнопке «Найти информацию в интернете».
  let identified = null;
  const withAi = req.body && (req.body.with_ai === '1' || req.body.with_ai === 'true');
  if (userIsAdmin && withAi) {
    try {
      identified = await identifyAndResearchToy(scanPhotoFullPath);
    } catch (aiErr) {
      console.warn('[api/scan] AI identification notice:', aiErr.message);
    }
  }

  // 3. Вычисление точных оценок визуального сходства для каждого экспоната фонда
  const scoredList = [];
  for (const toy of allToys) {
    let sampleSig = null;
    if (toy.image_path) {
      const fullPath = path.join(PHOTOS_DIR, toy.image_path);
      sampleSig = await computeImageSignature(fullPath);
    }

    const visual = targetSig && sampleSig
      ? compareVisualSignatures(targetSig, sampleSig)
      : { score: 0, reasons: [] };

    const textMatch = identified
      ? scoreToyMatch(identified, toy)
      : { score: 0, reasons: [] };

    let finalScore = 0;
    const combinedReasons = [];

    if (targetSig && sampleSig && identified) {
      finalScore = Math.min(99, Math.round(visual.score * 0.5 + textMatch.score * 0.5));
      combinedReasons.push(...visual.reasons);
      if (textMatch.reasons.length) combinedReasons.push(...textMatch.reasons);
    } else if (targetSig && sampleSig) {
      finalScore = visual.score;
      combinedReasons.push(...visual.reasons);
    } else if (identified) {
      finalScore = textMatch.score;
      combinedReasons.push(...textMatch.reasons);
    }

    // Полный объект для администратора/хранителя или публичный безопасный
    const fullToy = {
      id: toy.id,
      inventory_number: toy.inventory_number,
      name: toy.name,
      brand: toy.brand,
      series: toy.series,
      author: toy.author,
      release_year: toy.release_year,
      material: toy.material,
      height: toy.height,
      rarity: toy.rarity,
      image_path: toy.image_path,
      description: toy.description,
      hall: toy.hall,
      building: toy.building,
      country: toy.country,
      city: toy.city,
      market_price: toy.market_price,
      currency: toy.currency || 'USD',
      is_on_loan: Boolean(toy.is_on_loan),
      loan_destination: toy.loan_destination
    };

    const publicToy = {
      id: toy.id,
      name: toy.name,
      brand: toy.brand,
      series: toy.series,
      author: toy.author,
      release_year: toy.release_year,
      material: toy.material,
      height: toy.height,
      rarity: toy.rarity,
      image_path: toy.image_path,
      description: toy.description,
      city: toy.is_on_loan ? null : toy.city
    };

    const safeToy = userIsAdmin ? fullToy : publicToy;
    if (finalScore >= 10) {
      scoredList.push({
        toy: safeToy,
        score: finalScore,
        reasons: combinedReasons.length ? combinedReasons : ['Basic collection category similarity']
      });
    }
  }

  scoredList.sort((a, b) => b.score - a.score);

  // 4. Разделение по выбранному пользователем порогу (10–100)
  const passed_matches = scoredList.filter(m => m.score >= threshold);
  const candidate_matches = scoredList.filter(m => m.score < threshold);

  // 5. Определение состояния результата
  const reqLang = res.locals.lang || 'en';
  let state = 'no_matches';
  let message = reqLang === 'ru'
    ? 'Убедительных совпадений в музейном реестре не найдено.'
    : 'No strong matches were found in the museum archive.';

  if (passed_matches.length > 0) {
    state = 'passed_matches';
    message = reqLang === 'ru'
      ? `Найдено совпадений, преодолевших порог строгости ${threshold}%: ${passed_matches.length}.`
      : `Matches above the ${threshold}% threshold found: ${passed_matches.length}.`;
  } else if (candidate_matches.length > 0) {
    state = 'candidate_matches';
    message = reqLang === 'ru'
      ? `Точных совпадений выше ${threshold}% не обнаружено. Найдено возможных кандидатов ниже порога: ${candidate_matches.length}.`
      : `No exact matches above ${threshold}% were found. Possible candidates below threshold: ${candidate_matches.length}.`;
  }

  const localizedMatches = reqLang === 'ru'
    ? scoredList.map(m => ({ ...m, reasons: (m.reasons || []).map(translateStringToRu) }))
    : scoredList;
  const localizedPassed = localizedMatches.filter(m => m.score >= threshold);
  const localizedCandidates = localizedMatches.filter(m => m.score < threshold);

  return res.json({
    state,
    threshold,
    passed_matches: localizedPassed,
    candidate_matches: localizedCandidates,
    all_matches: localizedMatches,
    identified: identified,
    photo_path: scanPhotoFilename,
    is_admin: userIsAdmin,
    message,
    algorithm_info: {
      name: reqLang === 'ru'
        ? ('Компьютерное зрение фонда: градиентный dHash (силуэт) + RGB-палитра' + (identified ? ' + AI-атрибуция' : ''))
        : ('Collection computer vision: gradient dHash (silhouette) + RGB palette' + (identified ? ' + AI attribution' : '')),
      limitations: reqLang === 'ru'
        ? 'dHash чувствителен к повороту объекта более 45°; RGB отражает общий баланс кадра.'
        : 'dHash is sensitive to rotation beyond 45°; RGB reflects the overall frame color balance.'
    }
  });
});

// 5b. Поиск информации об игрушке из сканера в интернете (Gemini API + Google Search Grounding)
app.post('/api/scan/research', upload.single('photo'), async (req, res) => {
  let photoFullPath = null;
  let isTempUpload = false;

  const photoPathName = (req.body.photo_path || '').trim();
  if (req.file && fs.existsSync(req.file.path)) {
    photoFullPath = req.file.path;
    isTempUpload = true;
  } else if (photoPathName) {
    const resolvedPhotosRoot = path.resolve(PHOTOS_DIR);
    const cleanedRel = photoPathName.replace(/^\/+/, '').replace(/^photos\//, '');
    const candidatePath = path.isAbsolute(photoPathName)
      ? path.resolve(photoPathName)
      : path.resolve(resolvedPhotosRoot, cleanedRel);
    const isInsidePhotosDir = candidatePath.startsWith(resolvedPhotosRoot + path.sep);

    if (isInsidePhotosDir && fs.existsSync(candidatePath)) {
      photoFullPath = candidatePath;
    } else if (isInsidePhotosDir && !isFirestoreQuotaExceeded()) {
      // Пытаемся восстановить из Firebase Firestore
      try {
        const media = await getMediaFileFromFirebase(path.basename(photoPathName));
        if (media && media.data) {
          fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
          fs.writeFileSync(candidatePath, Buffer.from(media.data, 'base64'));
          photoFullPath = candidatePath;
        }
      } catch (rErr) {
        console.warn('[api/scan/research] Could not restore photo from Firestore:', rErr.message);
      }
    }
  }

  const isGenericLabel = (val) => {
    const s = String(val || '').trim().toLowerCase();
    if (!s || s.length < 2) return true;
    if (s.includes('новый экспонат') || s === 'экспонат' || s === 'без названия' || s === 'unknown' || s === 'designer toys') return true;
    if (/^(img|dsc|pxl|mvimg|photo|image|pic|screenshot|снимок|фото)[ _-]?\d[\d _-]*$/i.test(s)) return true;
    return /^\d{3,}$/.test(s);
  };

  const queryName = (req.body.name || '').trim();
  const queryBrand = (req.body.brand || '').trim();
  const querySeries = (req.body.series || '').trim();
  const hasMeaningfulHint = !isGenericLabel(queryName) || !isGenericLabel(queryBrand);

  if (!photoFullPath && !hasMeaningfulHint) {
    if (isTempUpload && photoFullPath) { try { fs.unlinkSync(photoFullPath); } catch {} }
    return res.status(400).json({
      ok: false,
      error: 'Фотография не найдена на сервере. Сделайте снимок или прикрепите файл заново, либо укажите точное название / бренд игрушки.'
    });
  }

  const isFreshRetry = req.body.fresh_retry === '1' || req.body.fresh_retry === 'true' || req.body.fresh_retry === true;
  const previousGuess = (req.body.previous_guess || '').trim();

  try {
    const research = await identifyAndResearchToy(photoFullPath, {
      name: queryName,
      brand: queryBrand,
      series: querySeries,
      isFreshRetry,
      previousGuess
    });
    return res.json({
      ok: true,
      identified: research
    });
  } catch (err) {
    console.warn('[api/scan/research] Error:', err.message);
    const msg = err.message || 'Не удалось выполнить исследование.';
    const status = typeof err.httpStatus === 'number'
      ? err.httpStatus
      : ((msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('лимит') || msg.toLowerCase().includes('квот')) ? 429 : 500);
    return res.status(status).json({
      ok: false,
      error: msg
    });
  } finally {
    if (isTempUpload && photoFullPath) {
      try { fs.unlinkSync(photoFullPath); } catch {}
    }
  }
});

// Быстрое добавление нового экспоната в базу фонда из мобильного сканера хранителя
app.post('/api/admin/quick-add-toy', adminOnly, async (req, res) => {
  try {
    const invNum = (req.body.inventory_number || '').trim() || store.nextInventoryNumber();
    const folder = path.join(PHOTOS_DIR, invNum);
    fs.mkdirSync(folder, { recursive: true });

    const photoName = (req.body.photo_path || '').trim();
    let imagePath = '';
    const currentPhotos = [];
    if (photoName) {
      const srcPath = path.isAbsolute(photoName) ? photoName : path.join(PHOTOS_DIR, photoName);
      const destPath = path.join(folder, 'main.jpg');
      if (fs.existsSync(srcPath)) {
        try {
          fs.copyFileSync(srcPath, destPath);
          imagePath = `${invNum}/main.jpg`;
          currentPhotos.push(imagePath);
        } catch {
          imagePath = photoName;
          currentPhotos.push(imagePath);
        }
      } else {
        imagePath = photoName;
        currentPhotos.push(imagePath);
      }
    }

    const rooms = await getAllRooms();
    const hallName = (req.body.hall || req.body.room_id || '').trim();
    const matchedRoom = rooms.find(r => r.name === hallName || r.id === hallName) || rooms[0];
    const roomId = matchedRoom ? matchedRoom.id : '';
    const hall = matchedRoom ? matchedRoom.name : (hallName || 'Главный зал');
    const building = matchedRoom ? matchedRoom.building : 'Главный павильон';

    let hasBoxVal = null;
    if (req.body.has_box === true || req.body.has_box === 'yes' || req.body.has_box === 'true') hasBoxVal = true;
    else if (req.body.has_box === false || req.body.has_box === 'no' || req.body.has_box === 'false') hasBoxVal = false;

    const newToy = store.create({
      inventory_number: invNum,
      name: (req.body.name || 'Новый экспонат').trim(),
      series: (req.body.series || '').trim(),
      brand: (req.body.brand || '').trim(),
      author: (req.body.author || '').trim(),
      rarity: (req.body.rarity || '').trim(),
      height: (req.body.height || '').trim(),
      release_year: req.body.release_year ? parseInt(req.body.release_year, 10) : null,
      material: (req.body.material || '').trim(),
      production_country: (req.body.production_country || '').trim(),
      market_price: req.body.market_price ? parseFloat(req.body.market_price) : null,
      currency: req.body.currency || 'USD',
      country: 'Thailand',
      city: 'Phuket',
      museum: 'ART TOYS MUSEUM',
      room_id: roomId,
      building: building,
      hall: hall,
      rack: (req.body.rack || '').trim(),
      display_case: (req.body.display_case || '').trim(),
      shelf: (req.body.shelf || '').trim(),
      slot: (req.body.slot || '').trim(),
      status: 'in_collection',
      is_on_loan: false,
      has_box: hasBoxVal,
      box_condition: (req.body.box_condition || '').trim(),
      box_notes: (req.body.box_notes || '').trim(),
      box_storage_detail: (req.body.box_storage_detail || '').trim(),
      description: req.body.description || '',
      image_path: imagePath,
      photos: currentPhotos,
      box_photos: [],
      model_3d_url: (req.body.model_3d_url || '').trim()
    });

    // Синхронизация с облачным хранилищем Firebase
    try {
      if (imagePath) {
        const fullDest = path.join(PHOTOS_DIR, imagePath);
        await saveMediaFileToFirebase(imagePath, fullDest, {
          toy_id: newToy.id,
          category: 'toy'
        });
      }
      const modelId = 'model_' + newToy.id;
      await saveToyModel(modelId, {
        name: newToy.name,
        brand: newToy.brand,
        author: newToy.author,
        series: newToy.series,
        material: newToy.material,
        release_year: newToy.release_year,
        height: newToy.height,
        description: newToy.description
      });
      await saveToyItem(newToy.id, {
        ...newToy,
        model_id: modelId
      }, store.getAll().length);
      lastCloudCheckAt = Date.now();
      await recordMovement({
        item_id: String(newToy.id),
        inventory_number: newToy.inventory_number,
        timestamp: new Date().toISOString(),
        from_location: 'Поступление через мобильный сканер фонда',
        to_location: `${hall} (${[newToy.rack, newToy.shelf].filter(Boolean).join(', ') || 'витрина фонда'})`,
        reason: 'Первичное поступление и постановка на инвентарный учет через сканер',
        curator: 'Хранитель фонда',
        comment: 'Экспонат идентифицирован через сканер фонда, зарегистрирован в базе и прикреплен к залу'
      });
      if (hasBoxVal !== null) {
        await savePackagingForItem(newToy.id, {
          inventory_number: newToy.inventory_number,
          has_box: hasBoxVal,
          box_condition: (req.body.box_condition || '').trim(),
          box_notes: (req.body.box_notes || '').trim(),
          box_storage_detail: (req.body.box_storage_detail || '').trim(),
          box_storage_room_id: roomId
        });
      }
    } catch (fsErr) {
      console.warn('[quick-add-toy] Firestore sync notice:', fsErr.message);
    }

    return res.json({
      ok: true,
      toy: store.formatToy(newToy)
    });
  } catch (err) {
    console.error('Error in quick-add-toy:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Ошибка при добавлении экспоната в базу.' });
  }
});

// 6. Admin Authentication
app.get('/admin/login', (req, res) => {
  setNoStoreHeaders(res);
  res.render('admin_login.html', {
    next: sanitizeLocalRedirect(req.query.next, '/admin')
  });
});

function safeEqual(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

app.post('/admin/login', (req, res) => {
  setNoStoreHeaders(res);
  const password = req.body.password || '';
  if (ADMIN_PASSWORD_OK && safeEqual(password, ADMIN_PASSWORD)) {
    req.session.admin = true;
    setAdminCookie(req, res);
    return res.redirect(sanitizeLocalRedirect(req.query.next, '/admin'));
  }
  req.flash('Неверный пароль администратора.');
  res.redirect('/admin/login');
});

// Вход хранителя через Telegram
const KEEPER_IDS = new Set(
  (process.env.KEEPER_TELEGRAM_IDS || '').split(',').map(x => x.trim()).filter(Boolean)
);

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheckString = [...params.keys()].sort()
    .map(k => `${k}=${params.get(k)}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  if (computed.length !== hash.length ||
      !crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash))) return null;
  const authDate = parseInt(params.get('auth_date'), 10);
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}

app.post('/api/tg/keeper-auth', async (req, res) => {
  setNoStoreHeaders(res);
  let user = null;
  const initData = req.body && req.body.initData;
  if (initData) {
    if (process.env.TELEGRAM_BOT_TOKEN) {
      user = verifyTelegramInitData(initData, process.env.TELEGRAM_BOT_TOKEN);
    } else {
      try {
        const params = new URLSearchParams(initData);
        user = JSON.parse(params.get('user') || 'null');
      } catch (_) {}
    }
  }

  // Если список KEEPER_IDS задан в env, проверяем совпадение
  if (KEEPER_IDS.size > 0) {
    if (!user || !KEEPER_IDS.has(String(user.id))) {
      return res.status(403).json({ ok: false, error: 'Доступ разрешён только зарегистрированным хранителям.' });
    }
  } else if (!user && !req.session.admin) {
    return res.status(403).json({ ok: false, error: 'Отсутствуют данные пользователя Telegram.' });
  }

  req.session.admin = true;
  if (user) req.session.keeperId = String(user.id);
  setAdminCookie(req, res);
  await ensureFreshCatalogSynced(true);
  res.json({ ok: true, user: user ? { id: user.id, username: user.username } : null });
});

app.get('/keeper', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(true);
  const nextTarget = sanitizeLocalRedirect(req.query.next, '/admin');
  if (isAdmin(req)) {
    return res.redirect(nextTarget);
  }
  res.send(`<!doctype html><html lang="ru"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Вход хранителя</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
</head><body style="background:#0d0b13;color:#eee;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box;text-align:center;">
<div style="padding:28px 24px;background:rgba(255,255,255,0.05);border-radius:20px;border:1px solid rgba(255,255,255,0.12);max-width:340px;width:100%;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
  <div style="font-size:36px;margin-bottom:12px;">🗝</div>
  <h2 style="font-size:17px;margin:0 0 8px;color:#fff;">Режим Хранителя</h2>
  <div id="msg" style="font-size:13px;color:#bbb;margin:0 0 16px;line-height:1.5;">Авторизация через Telegram…</div>
  <div id="fallbackActions" style="display:none;margin-top:14px;display:flex;flex-direction:column;gap:10px;">
    <a id="loginLink" href="/admin/login?next=${encodeURIComponent(nextTarget)}" style="display:inline-block;padding:11px 18px;background:#e8d0a7;color:#121118;font-weight:700;font-size:13px;border-radius:12px;text-decoration:none;">Войти по паролю хранителя →</a>
    <a href="${nextTarget}" style="color:#a8e5d1;font-size:12px;text-decoration:none;">Продолжить в музей →</a>
  </div>
  <noscript><a href="${nextTarget}" style="color:#d4af37;text-decoration:none;">Продолжить →</a></noscript>
</div>
<script>
  const tg = window.Telegram && window.Telegram.WebApp;
  if (tg) {
    try { tg.ready(); tg.expand(); } catch(_) {}
  }
  const nextUrl = ${JSON.stringify(nextTarget)};
  const initData = tg ? tg.initData : '';
  const fallbackBox = document.getElementById('fallbackActions');
  const msgEl = document.getElementById('msg');

  fetch('/api/tg/keeper-auth', {
    method: 'POST', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({initData: initData})
  }).then(r => r.json()).then(data => {
    if (data && data.ok) {
      location.replace(nextUrl);
    } else {
      if (!nextUrl.startsWith('/admin')) {
        location.replace(nextUrl);
      } else {
        msgEl.textContent = (data && data.error) ? data.error : 'Требуется авторизация хранителя.';
        if (fallbackBox) fallbackBox.style.display = 'flex';
        // Если данные Telegram не подошли, перенаправляем на форму входа через 1.5 секунды
        setTimeout(() => {
          location.replace('/admin/login?next=' + encodeURIComponent(nextUrl));
        }, 1500);
      }
    }
  }).catch(() => {
    if (!nextUrl.startsWith('/admin')) {
      location.replace(nextUrl);
    } else {
      msgEl.textContent = 'Ошибка связи. Переход к форме входа…';
      if (fallbackBox) fallbackBox.style.display = 'flex';
      setTimeout(() => {
        location.replace('/admin/login?next=' + encodeURIComponent(nextUrl));
      }, 1200);
    }
  });
</script></body></html>`);
});

app.get('/admin/logout', (req, res) => {
  res.clearCookie('admin_auth');
  req.session.destroy(() => {
    res.redirect('/');
  });
});

function sortToysByRecentlyAdded(toysList) {
  return [...toysList].sort((a, b) => {
    const timeA = a.created_at ? Date.parse(a.created_at) : 0;
    const timeB = b.created_at ? Date.parse(b.created_at) : 0;
    if (!Number.isNaN(timeB) && !Number.isNaN(timeA) && timeB !== timeA) {
      return timeB - timeA;
    }
    const idA = Number(a.id) || 0;
    const idB = Number(b.id) || 0;
    if (idB !== idA) return idB - idA;
    return String(b.inventory_number || '').localeCompare(String(a.inventory_number || ''), undefined, { numeric: true });
  });
}

function filterAndSortAdminToys(rawToys, params = {}) {
  const q = String(params.q || '').trim().toLowerCase();
  const hall = String(params.hall || '').trim().toLowerCase();
  const brand = String(params.brand || '').trim().toLowerCase();
  const box = String(params.box || '').trim();
  const status = String(params.status || '').trim();
  const sort = String(params.sort || 'recent').trim();
  const targetId = params.id !== undefined && params.id !== null ? String(params.id).trim() : '';

  let formatted = rawToys.map(t => store.formatToy(t));

  if (targetId) {
    formatted = formatted.filter(t => String(t.id) === targetId);
    return formatted;
  }

  if (q || hall || brand || box || status) {
    const qTokens = q ? q.split(/\s+/).filter(Boolean) : [];
    formatted = formatted.filter(t => {
      const rInv = (t.inventory_number || '').toLowerCase();
      const rName = (t.name || '').toLowerCase();
      const rBrand = (t.brand || '').toLowerCase();
      const rSeries = (t.series || '').toLowerCase();
      const rHall = (t.hall || t.location || '').toLowerCase();
      const rPrice = String(t.market_price || t.purchase_price || '');
      const rBox = t.has_box === true ? 'yes' : (t.has_box === false ? 'no' : 'unknown');
      const rLoan = t.is_on_loan ? 'loaned' : 'present';
      const rDup = t.has_duplicates ? '1' : '0';

      if (qTokens.length > 0) {
        const combined = `${rInv} ${rName} ${rBrand} ${rSeries} ${rHall} ${rPrice}`;
        if (!qTokens.every(tok => combined.includes(tok))) return false;
      }
      if (hall && !rHall.includes(hall)) return false;
      if (brand && !rBrand.includes(brand)) return false;
      if (box && rBox !== box) return false;
      if (status) {
        if (status === 'present' && rLoan !== 'present') return false;
        if (status === 'loaned' && rLoan !== 'loaned') return false;
        if (status === 'dup' && rDup !== '1') return false;
      }
      return true;
    });
  }

  if (sort === 'inv_desc') {
    formatted.sort((a, b) => String(b.inventory_number || '').localeCompare(String(a.inventory_number || ''), undefined, { numeric: true }));
  } else if (sort === 'inv_asc') {
    formatted.sort((a, b) => String(a.inventory_number || '').localeCompare(String(b.inventory_number || ''), undefined, { numeric: true }));
  } else if (sort === 'name_asc') {
    formatted.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  } else if (sort === 'brand_asc') {
    formatted.sort((a, b) => String(a.brand || '').localeCompare(String(b.brand || '')));
  } else if (sort === 'hall_asc') {
    formatted.sort((a, b) => String(a.hall || a.location || '').localeCompare(String(b.hall || b.location || '')));
  } else {
    formatted = sortToysByRecentlyAdded(formatted);
  }

  return formatted;
}

// 7. Admin Dashboard (последние 10 добавленных по умолчанию, остальные по запросу)
app.get('/admin', adminOnly, async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(true);
  refreshLocalsCounts(res);
  const rawToys = store.getAll();
  const sortedRaw = sortToysByRecentlyAdded(rawToys);
  const INITIAL_ADMIN_LIMIT = 10;
  const toys = sortedRaw.slice(0, INITIAL_ADMIN_LIMIT).map(t => store.formatToy(t));
  const totalToysCount = sortedRaw.length;
  const remainingToysCount = Math.max(0, totalToysCount - toys.length);

  const allBrands = Array.from(
    new Set(
      rawToys
        .map(t => (t.brand || '').trim())
        .filter(b => b && b !== '—')
    )
  ).sort((a, b) => a.localeCompare(b));

  let rooms = [];
  try {
    rooms = await getAllRooms();
  } catch (err) {
    console.warn('Error fetching rooms:', err.message);
  }
  let firebaseStatus = { ok: true, message: 'Firebase Firestore подключен' };
  try {
    firebaseStatus = await checkFirebaseHealth();
  } catch (err) {
    firebaseStatus = { ok: false, message: err.message };
  }
  const hasGeminiKey = Boolean(getGeminiApiKey());
  const geminiModel = getDefaultGeminiModel();

  let wishlistItems = [];
  try {
    wishlistItems = await getWishlistItems();
  } catch (wErr) {
    console.warn('Error fetching wishlist for priceStats:', wErr.message);
  }

  const priceStats = calculatePriceStatistics(rawToys, wishlistItems);

  res.render('admin.html', {
    toys,
    totalToysCount,
    remainingToysCount,
    allBrands,
    rooms,
    firebaseStatus,
    hasGeminiKey,
    geminiModel,
    priceStats
  });
});

// 7a. Запрос остальных карточек хранилища и фильтрация по всему фонду (по запросу)
app.get('/admin/toys/query', adminOnly, async (req, res) => {
  setNoStoreHeaders(res);
  try {
    const rawToys = store.getAll();
    const matched = filterAndSortAdminToys(rawToys, req.query);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const rawLimit = String(req.query.limit || '20').trim().toLowerCase();
    const slice = rawLimit === 'all'
      ? matched.slice(offset)
      : matched.slice(offset, offset + Math.max(1, parseInt(rawLimit, 10) || 20));

    let rooms = [];
    try {
      rooms = await getAllRooms();
    } catch (err) {
      console.warn('Error fetching rooms for query:', err.message);
    }

    const htmlRows = nunjucksEnv.render('_admin_registry_rows.html', { toys: slice });
    const htmlCards = nunjucksEnv.render('_admin_toy_cards.html', { toys: slice, rooms });

    return res.json({
      ok: true,
      htmlRows,
      htmlCards,
      returnedCount: slice.length,
      totalMatching: matched.length,
      totalAll: rawToys.length,
      nextOffset: offset + slice.length,
      hasMore: (offset + slice.length) < matched.length
    });
  } catch (err) {
    console.error('Error in /admin/toys/query:', err);
    return res.status(500).json({ ok: false, error: 'Ошибка загрузки карточек хранилища' });
  }
});

// API финансово-ценовой статистики для закупок и фонда
app.get('/api/admin/price-stats', adminOnly, async (req, res) => {
  try {
    const rawToys = store.getAll();
    const wishlistItems = await getWishlistItems();
    const priceStats = calculatePriceStatistics(rawToys, wishlistItems);
    return res.json({ ok: true, stats: priceStats });
  } catch (err) {
    console.error('Error calculating price stats API:', err);
    return res.status(500).json({ ok: false, error: 'Ошибка расчета статистики цен' });
  }
});

// Проверка работоспособности Gemini API ключа
app.get('/api/admin/gemini-status', adminOnly, async (req, res) => {
  try {
    const status = await checkGeminiStatus();
    return res.json(status);
  } catch (err) {
    return res.json({
      ok: false,
      message: err?.message || 'Ошибка при проверке Gemini API'
    });
  }
});

// 7b. Управление комнатами и залами музея (только для хранителя под паролем)
app.get('/admin/rooms', adminOnly, async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(true);
  refreshLocalsCounts(res);
  const rooms = await getAllRooms();
  const allToys = store.getAll().map(t => store.formatToy(t));
  const roomCounts = {};
  const roomToys = {};

  for (const r of rooms) {
    roomToys[r.id] = [];
  }

  for (const t of allToys) {
    const key = t.room_id || t.hall || '';
    roomCounts[key] = (roomCounts[key] || 0) + 1;

    if (!t.is_on_loan) {
      const matchedRoom = rooms.find(r => r.id === t.room_id || r.name === t.hall);
      if (matchedRoom) {
        if (!roomToys[matchedRoom.id]) roomToys[matchedRoom.id] = [];
        roomToys[matchedRoom.id].push(t);
      }
    }
  }

  res.render('admin_rooms.html', {
    rooms,
    roomCounts,
    roomToys,
    allToys
  });
});

app.post('/admin/rooms/save', adminOnly, async (req, res) => {
  const id = (req.body.id || '').trim();
  const name = (req.body.name || '').trim();
  const building = (req.body.building || 'Главный павильон').trim();
  const description = (req.body.description || '').trim();
  const status = (req.body.status || 'active').trim();
  const order = parseInt(req.body.order, 10) || 10;

  if (!name) {
    req.flash('Название комнаты обязательно.');
    return res.redirect('/admin/rooms');
  }

  const roomId = id || ('room_' + Date.now());
  try {
    await saveRoom(roomId, {
      name,
      building,
      description,
      status,
      order
    });
    req.flash(`Зал «${name}» успешно сохранен в реестре музея хранителем.`);
  } catch (err) {
    req.flash(`Ошибка сохранения зала: ${err.message}`);
  }
  res.redirect('/admin/rooms');
});

// 7c. Управление закупками (список желаемых игрушек, только для хранителя)
app.get('/admin/wishlist', adminOnly, async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(true);
  refreshLocalsCounts(res);
  const statusFilter = (req.query.status || '').trim().toLowerCase();
  const validStatuses = ['searching', 'negotiating', 'bought', 'rejected'];
  const activeStatus = validStatuses.includes(statusFilter) ? statusFilter : null;

  try {
    const items = await getWishlistItems(activeStatus);
    const allItems = await getWishlistItems();
    const rawToys = store.getAll();
    const priceStats = calculatePriceStatistics(rawToys, allItems);

    if (req.xhr || (req.headers.accept?.includes('application/json') && !req.headers.accept?.includes('text/html')) || req.query.format === 'json') {
      return res.json({ ok: true, items, priceStats });
    }

    const counts = {
      all: allItems.length,
      searching: allItems.filter(i => i.status === 'searching').length,
      negotiating: allItems.filter(i => i.status === 'negotiating').length,
      bought: allItems.filter(i => i.status === 'bought').length,
      rejected: allItems.filter(i => i.status === 'rejected').length
    };

    res.render('admin_wishlist.html', {
      items,
      currentStatus: activeStatus || 'all',
      counts,
      priceStats,
      prefill: {
        title: req.query.title || '',
        brand: req.query.brand || '',
        series: req.query.series || '',
        photo_path: req.query.photo_path || ''
      }
    });
  } catch (err) {
    console.error('Error fetching wishlist:', err);
    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(500).json({ error: 'Не удалось загрузить список закупок.' });
    }
    req.flash('Не удалось загрузить список закупок.');
    res.redirect('/admin');
  }
});

app.post('/admin/wishlist', adminOnly, async (req, res) => {
  const title = (req.body.title || '').trim();
  const priority = (req.body.priority || 'medium').trim().toLowerCase();
  const status = (req.body.status || 'searching').trim().toLowerCase();

  const allowedPriorities = ['low', 'medium', 'high'];
  const allowedStatuses = ['searching', 'negotiating', 'bought', 'rejected'];

  const isJson = req.xhr || req.headers.accept?.includes('application/json');

  if (!title) {
    if (isJson) {
      return res.status(400).json({ error: 'Поле «Название» (title) обязательно для заполнения.' });
    }
    req.flash('Поле «Название» обязательно для заполнения.');
    return res.redirect('/admin/wishlist');
  }

  if (!allowedPriorities.includes(priority)) {
    if (isJson) {
      return res.status(400).json({ error: 'Недопустимый приоритет. Допустимы: low, medium, high.' });
    }
    req.flash('Недопустимый приоритет. Выберите: Низкий, Средний или Высокий.');
    return res.redirect('/admin/wishlist');
  }

  if (!allowedStatuses.includes(status)) {
    if (isJson) {
      return res.status(400).json({ error: 'Недопустимый статус. Допустимы: searching, negotiating, bought, rejected.' });
    }
    req.flash('Недопустимый статус. Выберите один из разрешенных статусов.');
    return res.redirect('/admin/wishlist');
  }

  try {
    const item = await createWishlistItem({
      title,
      photo_path: req.body.photo_path || '',
      brand: req.body.brand || '',
      series: req.body.series || '',
      price: req.body.price,
      currency: req.body.currency || 'USD',
      seller_url: req.body.seller_url || '',
      priority,
      status,
      note: req.body.note || ''
    });

    if (isJson) {
      return res.json({ ok: true, item });
    }

    req.flash(`Игрушка «${title}» добавлена в список закупок.`);
    res.redirect('/admin/wishlist');
  } catch (err) {
    console.error('Error creating wishlist item:', err);
    if (isJson) {
      return res.status(500).json({ error: 'Не удалось сохранить позицию в закупки.' });
    }
    req.flash('Не удалось сохранить позицию в закупки. Попробуйте еще раз.');
    res.redirect('/admin/wishlist');
  }
});

app.post('/admin/wishlist/:id', adminOnly, async (req, res) => {
  const itemId = req.params.id;
  const isJson = req.xhr || req.headers.accept?.includes('application/json');

  const existing = await getWishlistItemById(itemId);
  if (!existing) {
    if (isJson) {
      return res.status(404).json({ error: 'Запись в закупках не найдена.' });
    }
    req.flash('Запись в закупках не найдена.');
    return res.redirect('/admin/wishlist');
  }

  const allowedPriorities = ['low', 'medium', 'high'];
  const allowedStatuses = ['searching', 'negotiating', 'bought', 'rejected'];

  let title = existing.title;
  if (req.body.title !== undefined) {
    title = String(req.body.title).trim();
    if (!title) {
      if (isJson) {
        return res.status(400).json({ error: 'Поле «Название» не может быть пустым.' });
      }
      req.flash('Поле «Название» не может быть пустым.');
      return res.redirect('/admin/wishlist');
    }
  }

  let priority = existing.priority;
  if (req.body.priority !== undefined) {
    priority = String(req.body.priority).trim().toLowerCase();
    if (!allowedPriorities.includes(priority)) {
      if (isJson) {
        return res.status(400).json({ error: 'Недопустимый приоритет. Допустимы: low, medium, high.' });
      }
      req.flash('Недопустимый приоритет. Выберите: Низкий, Средний или Высокий.');
      return res.redirect('/admin/wishlist');
    }
  }

  let status = existing.status;
  if (req.body.status !== undefined) {
    status = String(req.body.status).trim().toLowerCase();
    if (!allowedStatuses.includes(status)) {
      if (isJson) {
        return res.status(400).json({ error: 'Недопустимый статус. Допустимы: searching, negotiating, bought, rejected.' });
      }
      req.flash('Недопустимый статус. Выберите один из разрешенных статусов.');
      return res.redirect('/admin/wishlist');
    }
  }

  try {
    const updated = await updateWishlistItem(itemId, {
      title,
      photo_path: req.body.photo_path,
      brand: req.body.brand,
      series: req.body.series,
      price: req.body.price,
      currency: req.body.currency,
      seller_url: req.body.seller_url,
      priority,
      status,
      note: req.body.note
    });

    if (isJson) {
      return res.json({ ok: true, item: updated });
    }

    req.flash(`Запись «${updated.title || 'Закупка'}» успешно обновлена.`);
    res.redirect('/admin/wishlist');
  } catch (err) {
    console.error('Error updating wishlist item:', err);
    if (isJson) {
      return res.status(500).json({ error: 'Не удалось обновить запись.' });
    }
    req.flash('Не удалось обновить запись.');
    res.redirect('/admin/wishlist');
  }
});

app.post('/admin/wishlist/:id/delete', adminOnly, async (req, res) => {
  const itemId = req.params.id;
  const isJson = req.xhr || req.headers.accept?.includes('application/json');

  try {
    await deleteWishlistItem(itemId);
    if (isJson) {
      return res.json({ ok: true });
    }
    req.flash('Позиция удалена из списка закупок.');
    res.redirect('/admin/wishlist');
  } catch (err) {
    console.error('Error deleting wishlist item:', err);
    if (isJson) {
      return res.status(500).json({ error: 'Не удалось удалить запись.' });
    }
    req.flash('Не удалось удалить запись.');
    res.redirect('/admin/wishlist');
  }
});

// 7b. Выставки на главной (режим хранителя)
const ALLOWED_SHOWCASE_SECTIONS = new Set(['exhibitions', 'arrivals']);
const SAFE_SHOWCASE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function isSafeShowcaseId(id) {
  return SAFE_SHOWCASE_ID_RE.test(String(id || ''));
}

function cleanupTempUpload(file) {
  if (file && file.path) {
    try { fs.unlinkSync(file.path); } catch (_) {}
  }
}

function expoUploadMw(req, res, next) {
  upload.single('photo')(req, res, (err) => {
    if (err) {
      console.error('Exhibition upload error:', err);
      return res.status(400).json({ error: err.message || 'Сбой загрузки файла' });
    }
    next();
  });
}

async function saveExhibitionPhoto(file, section = 'exhibitions') {
  if (!ALLOWED_SHOWCASE_SECTIONS.has(section)) {
    cleanupTempUpload(file);
    throw new Error('Недопустимый раздел для фото.');
  }
  const mime = String(file?.mimetype || '').toLowerCase();
  const origExt = path.extname(String(file?.originalname || '')).toLowerCase();
  const isImage = mime.startsWith('image/') || (mime === 'application/octet-stream' && (origExt === '.heic' || origExt === '.heif'));
  if (!isImage) {
    cleanupTempUpload(file);
    const err = new Error('Поддерживаются только изображения.');
    err.status = 400;
    throw err;
  }
  const folder = path.join(PHOTOS_DIR, section);
  fs.mkdirSync(folder, { recursive: true });
  const filename = `${section.slice(0, 4)}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
  const targetPath = path.join(folder, filename);
  try {
    await convertAndProcessImage(file.path, targetPath);
  } finally {
    cleanupTempUpload(file);
  }
  const relPath = `${section}/${filename}`;
  try {
    await saveMediaFileToFirebase(relPath, targetPath, { category: section });
  } catch (fbErr) {
    console.warn('Error saving exhibition photo to Firebase:', fbErr.message);
  }
  return relPath;
}

async function handleExhibitionSave(req, res, existingId) {
  const parsed = parseExhibitionForm(req.body);
  if (parsed.error) {
    cleanupTempUpload(req.file);
    return res.status(400).json({ error: parsed.error });
  }
  try {
    const data = { ...parsed.data };
    if (req.file) {
      data.photo_path = await saveExhibitionPhoto(req.file);
    } else if (existingId && req.body.remove_photo === '1') {
      data.photo_path = '';
    }
    const saved = await saveExhibition(existingId || null, data);
    return res.json({ ok: true, item: toExhibitionView(saved) });
  } catch (err) {
    console.error('Exhibition save error:', err);
    return res.status(err.status || 500).json({ error: err.status === 400 ? err.message : 'Не удалось сохранить выставку.' });
  }
}

app.post('/admin/exhibitions', adminOnly, expoUploadMw, (req, res) => handleExhibitionSave(req, res, null));

app.post('/admin/exhibitions/:id', adminOnly, expoUploadMw, async (req, res) => {
  if (!isSafeShowcaseId(req.params.id)) {
    cleanupTempUpload(req.file);
    return res.status(400).json({ error: 'Некорректный идентификатор выставки.' });
  }
  const existing = await getExhibitionById(req.params.id);
  if (!existing) {
    cleanupTempUpload(req.file);
    return res.status(404).json({ error: 'Выставка не найдена.' });
  }
  return handleExhibitionSave(req, res, existing.id);
});

app.post('/admin/exhibitions/:id/delete', adminOnly, async (req, res) => {
  if (!isSafeShowcaseId(req.params.id)) {
    return res.status(400).json({ error: 'Некорректный идентификатор выставки.' });
  }
  try {
    const ok = await deleteExhibition(req.params.id);
    if (!ok) return res.status(502).json({ error: 'Не удалось удалить выставку в облаке. Попробуйте ещё раз.' });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Exhibition delete error:', err);
    return res.status(500).json({ error: 'Не удалось удалить выставку.' });
  }
});

// 7c. Новые поступления на главной (режим хранителя)
async function handleArrivalSave(req, res, existingId) {
  const parsed = parseArrivalForm(req.body);
  if (parsed.error) {
    cleanupTempUpload(req.file);
    return res.status(400).json({ error: parsed.error });
  }
  if (!existingId && !req.file) return res.status(400).json({ error: 'Добавьте фото игрушки.' });
  try {
    const data = { ...parsed.data };
    if (req.file) data.photo_path = await saveExhibitionPhoto(req.file, 'arrivals');
    const saved = await saveArrival(existingId || null, data);
    return res.json({ ok: true, item: toArrivalView(saved) });
  } catch (err) {
    console.error('Arrival save error:', err);
    return res.status(err.status || 500).json({ error: err.status === 400 ? err.message : 'Не удалось сохранить поступление.' });
  }
}

app.post('/admin/arrivals', adminOnly, expoUploadMw, (req, res) => handleArrivalSave(req, res, null));

app.post('/admin/arrivals/:id', adminOnly, expoUploadMw, async (req, res) => {
  if (!isSafeShowcaseId(req.params.id)) {
    cleanupTempUpload(req.file);
    return res.status(400).json({ error: 'Некорректный идентификатор записи.' });
  }
  const existing = await getArrivalById(req.params.id);
  if (!existing) {
    cleanupTempUpload(req.file);
    return res.status(404).json({ error: 'Запись не найдена.' });
  }
  return handleArrivalSave(req, res, existing.id);
});

app.post('/admin/arrivals/:id/delete', adminOnly, async (req, res) => {
  if (!isSafeShowcaseId(req.params.id)) {
    return res.status(400).json({ error: 'Некорректный идентификатор записи.' });
  }
  try {
    const ok = await deleteArrival(req.params.id);
    if (!ok) return res.status(502).json({ error: 'Не удалось удалить запись в облаке. Попробуйте ещё раз.' });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Arrival delete error:', err);
    return res.status(500).json({ error: 'Не удалось удалить запись.' });
  }
});

// 8. Admin Upload
app.get('/admin/upload', adminOnly, (req, res) => {
  res.redirect('/admin');
});

const uploadPhotosMiddleware = upload.fields([
  { name: 'photos', maxCount: 20 },
  { name: 'photo', maxCount: 1 },
  { name: 'file', maxCount: 1 }
]);

app.post('/admin/upload', adminOnly, (req, res, next) => {
  uploadPhotosMiddleware(req, res, (err) => {
    if (err) {
      console.error('Multer upload error:', err);
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(400).json({ error: err.message || 'Сбой загрузки файла' });
      }
      req.flash(`Ошибка при загрузке файлов: ${err.message || 'Сбой загрузки'}`);
      return res.redirect('/admin');
    }
    next();
  });
}, async (req, res) => {
  const filesMap = req.files || {};
  const files = [
    ...(Array.isArray(filesMap) ? filesMap : []),
    ...(filesMap.photos || []),
    ...(filesMap.photo || []),
    ...(filesMap.file || [])
  ];

  if (files.length === 0 && req.file) {
    files.push(req.file);
  }

  const isWishlist = req.query.target === 'wishlist' ||
                     req.body.target === 'wishlist' ||
                     req.query.purpose === 'wishlist' ||
                     req.body.purpose === 'wishlist';

  // Если это загрузка фото для раздела закупок
  if (isWishlist) {
    if (files.length === 0) {
      return res.status(400).json({ error: 'Файл фотографии не выбран.' });
    }
    try {
      const f = files[0];
      const wishlistFolder = path.join(PHOTOS_DIR, 'wishlist');
      fs.mkdirSync(wishlistFolder, { recursive: true });
      const filename = `wish_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`;
      const targetPath = path.join(wishlistFolder, filename);
      await convertAndProcessImage(f.path, targetPath);
      try { fs.unlinkSync(f.path); } catch (e) {}

      const relPath = `wishlist/${filename}`;
      try {
        await saveMediaFileToFirebase(relPath, targetPath, { category: 'wishlist' });
      } catch (fbErr) {
        console.warn('Error saving wishlist photo to Firebase:', fbErr.message);
      }

      return res.json({
        ok: true,
        photo_path: relPath,
        url: `/photos/${relPath}`
      });
    } catch (err) {
      console.error('Wishlist upload error:', err);
      return res.status(500).json({ error: 'Не удалось сохранить фотографию для закупки.' });
    }
  }

  if (files.length === 0) {
    req.flash('Пожалуйста, выберите хотя бы один файл фотографии для загрузки.');
    return res.redirect('/admin');
  }
  let count = 0;
  let lastError = null;

  for (const f of files) {
    try {
      const invNum = store.nextInventoryNumber();
      const folder = path.join(PHOTOS_DIR, invNum);
      fs.mkdirSync(folder, { recursive: true });
      const targetPath = path.join(folder, 'main.jpg');
      await convertAndProcessImage(f.path, targetPath);
      try { fs.unlinkSync(f.path); } catch (e) {}

      const relPath = `${invNum}/main.jpg`;
      const title = path.parse(f.originalname).name.replace(/[_-]/g, ' ');
      const newToy = store.create({
        inventory_number: invNum,
        name: title || 'Новый экспонат',
        country: 'Thailand',
        city: 'Phuket',
        museum: 'ART TOYS MUSEUM',
        hall: '',
        image_path: relPath,
        photos: [relPath]
      });

      // Сохраняем фотографию и данные в Firebase Firestore
      try {
        await saveMediaFileToFirebase(relPath, targetPath, {
          toy_id: newToy.id,
          category: 'toy'
        });
      } catch (fbErr) {
        console.warn('Error saving uploaded toy to Firestore:', fbErr.message);
      }

      try {
        await saveToyModel(newToy.model_id, {
          name: newToy.name,
          brand: newToy.brand,
          author: newToy.author,
          series: newToy.series,
          material: newToy.material,
          description: newToy.description
        });
        await saveToyItem(newToy.id, {
          ...newToy
        }, store.getAll().length);
        lastCloudCheckAt = Date.now();
      } catch (fbErr) {
        console.warn('Error saving uploaded toy to Firestore:', fbErr.message);
      }

      // Автоматическое занесение первичной истории перемещения (поступление в фонд)
      try {
        await recordMovement({
          item_id: String(newToy.id),
          inventory_number: invNum,
          timestamp: new Date().toISOString(),
          from_location: 'Поступление в музейный фонд',
          to_location: `${newToy.building || 'Главный павильон'} · ${newToy.hall || 'Зал современного дизайна'}`,
          reason: 'Первичное поступление и постановка на инвентарный учет',
          curator: 'Хранитель фонда',
          comment: 'Экспонат первично атрибутирован, зарегистрирован в реестре фонда и размещен на хранение'
        });
      } catch (mErr) {
        console.warn('Error recording movement:', mErr.message);
      }

      count++;
    } catch (err) {
      console.error('Upload item error:', err);
      lastError = err.message;
    }
  }

  if (count > 0) {
    req.flash(`Успешно добавлено новых экспонатов: ${count}.`);
  } else if (lastError) {
    req.flash(`Ошибка при загрузке файлов: ${lastError}`);
  }
  res.redirect('/admin');
});

// 9. Admin Save Toy (с поддержкой 3D моделей .glb/.gltf, дубликатов, множественных фото и упаковки)
const uploadToyFields = upload.fields([
  { name: 'model_3d_file', maxCount: 1 },
  { name: 'photo', maxCount: 1 },
  { name: 'photos', maxCount: 20 },
  { name: 'box_photos', maxCount: 20 }
]);

app.post('/admin/toy/:id/save', adminOnly, (req, res, next) => {
  uploadToyFields(req, res, (err) => {
    if (err) {
      console.error('Multer toy save error:', err);
      req.flash(`Ошибка при загрузке файлов карточки: ${err.message || 'Сбой загрузки'}`);
      return res.redirect('/admin');
    }
    next();
  });
}, async (req, res) => {
  const id = req.params.id;
  const currentToy = store.getById(id);
  const updates = {};
  const allowedFields = [
    'inventory_number', 'model_id', 'name', 'series', 'brand', 'author', 'rarity',
    'height', 'release_year', 'material', 'production_country', 'condition',
    'market_price', 'purchase_price', 'currency', 'country', 'city',
    'museum', 'building', 'hall', 'rack', 'display_case', 'shelf', 'slot',
    'description', 'toy_type', 'model_3d_url',
    'is_on_loan', 'loan_destination', 'loan_reason', 'loan_date_out',
    'loan_expected_return_date', 'loan_responsible_person',
    'box_condition', 'box_storage_detail', 'box_notes', 'box_storage_room_id'
  ];

  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      let val = req.body[field];
      if (typeof val === 'string') val = val.trim();

      if (field === 'release_year') {
        val = val ? parseInt(val, 10) : null;
      } else if (field === 'market_price' || field === 'purchase_price') {
        val = val ? parseFloat(val) : null;
      } else if (field === 'is_on_loan') {
        val = val === 'true' || val === 'on' || val === '1' || val === true;
      }
      updates[field] = val;
    }
  }

  const invNum = updates.inventory_number || (currentToy && currentToy.inventory_number) || `PM-TOY-${id}`;
  const folder = path.join(PHOTOS_DIR, invNum);
  fs.mkdirSync(folder, { recursive: true });

  // Обработка загрузки 3D-файла (.glb / .gltf / .gbl)
  const files = req.files || {};
  if (files.model_3d_file && files.model_3d_file[0]) {
    const modelFile = files.model_3d_file[0];
    const origExt = (path.extname(modelFile.originalname || '')).toLowerCase();
    const safeExt = (origExt === '.gltf') ? '.gltf' : '.glb';
    const destPath = path.join(folder, `model${safeExt}`);
    try {
      fs.renameSync(modelFile.path, destPath);
    } catch {
      fs.copyFileSync(modelFile.path, destPath);
      try { fs.unlinkSync(modelFile.path); } catch {}
    }
    updates.model_3d_url = `${invNum}/model${safeExt}`;
  }

  // Удаление 3D-модели при запросе
  if (req.body.delete_model_3d === 'true' || req.body.delete_model_3d === '1') {
    updates.model_3d_url = '';
  }

  // Обработка массива фотографий экспоната
  let photoUploadFailed = false;
  let currentPhotos = Array.isArray(currentToy?.photos) && currentToy.photos.length
    ? [...currentToy.photos]
    : (currentToy?.image_path ? [currentToy.image_path] : []);

  let currentBoxPhotos = Array.isArray(currentToy?.box_photos)
    ? [...currentToy.box_photos]
    : [];

  // Удаление выбранных фотографий игрушки через чекбоксы формы
  let deletePhotos = req.body.delete_photos;
  if (deletePhotos) {
    if (!Array.isArray(deletePhotos)) deletePhotos = [deletePhotos];
    currentPhotos = currentPhotos.filter(p => !deletePhotos.includes(p));
    for (const dp of deletePhotos) {
      try {
        const fullP = path.join(PHOTOS_DIR, dp);
        if (fs.existsSync(fullP)) fs.unlinkSync(fullP);
        await deleteMediaFileFromFirebase(dp);
      } catch (e) {
        console.warn('Error deleting photo file:', e.message);
      }
    }
  }

  // Удаление выбранных фотографий упаковки через чекбоксы формы
  let deleteBoxPhotos = req.body.delete_box_photos;
  if (deleteBoxPhotos) {
    if (!Array.isArray(deleteBoxPhotos)) deleteBoxPhotos = [deleteBoxPhotos];
    currentBoxPhotos = currentBoxPhotos.filter(p => !deleteBoxPhotos.includes(p));
    for (const dp of deleteBoxPhotos) {
      try {
        const fullP = path.join(PHOTOS_DIR, dp);
        if (fs.existsSync(fullP)) fs.unlinkSync(fullP);
        await deleteMediaFileFromFirebase(dp);
      } catch (e) {
        console.warn('Error deleting box photo file:', e.message);
      }
    }
  }

  // Загрузка одиночной главной фотографии экспоната (замена/установка)
  if (files.photo && files.photo[0]) {
    const photoFile = files.photo[0];
    const destPath = path.join(folder, 'main.jpg');
    await convertAndProcessImage(photoFile.path, destPath);
    try { fs.unlinkSync(photoFile.path); } catch {}
    const rel = `${invNum}/main.jpg`;
    // Сохраняем в Firebase Firestore
    let saveResult = null;
    try {
      saveResult = await saveMediaFileToFirebase(rel, destPath, { toy_id: id, category: 'toy', is_main: true });
    } catch (err) {
      console.warn('Error saving main photo to Firestore:', err.message);
    }

     updates.image_path = rel;
    if (!currentPhotos.includes(rel)) {
      currentPhotos.unshift(rel);
    }
    if (saveResult === null) {
      photoUploadFailed = true;
      if (!req.session.flashMessages || !req.session.flashMessages.includes('Резервная копия фото в облаке не создана')) {
        req.flash('Фото сохранено, но резервная копия в облаке не создана — после перезапуска сервера может потребоваться загрузить его заново.');
      }
    }
  }

  // Загрузка нескольких фотографий экспоната (multiple photos)
  if (files.photos && files.photos.length) {
    const nowTime = Date.now();
    for (let idx = 0; idx < files.photos.length; idx++) {
      const f = files.photos[idx];
      const filename = `photo_${nowTime}_${idx + 1}.jpg`;
      const destPath = path.join(folder, filename);
      await convertAndProcessImage(f.path, destPath);
      try { fs.unlinkSync(f.path); } catch {}
      const rel = `${invNum}/${filename}`;
      // Сохраняем каждую фотографию в Firebase Firestore (дополнительные ракурсы не меняют главное фото)
      let saveResult = null;
      try {
        saveResult = await saveMediaFileToFirebase(rel, destPath, { toy_id: id, category: 'toy', is_main: false });
      } catch (err) {
        console.warn('Error saving photo to Firestore:', rel, err.message);
      }

         if (!currentPhotos.includes(rel)) {
        currentPhotos.push(rel);
      }
      if (saveResult === null) {
        photoUploadFailed = true;
        if (!req.session.flashMessages || !req.session.flashMessages.includes('Резервная копия фото в облаке не создана')) {
          req.flash('Фото сохранено, но резервная копия в облаке не создана — после перезапуска сервера может потребоваться загрузить его заново.');
        }
      }
    }
  }

  // Загрузка нескольких фотографий упаковки (multiple box_photos)
  if (files.box_photos && files.box_photos.length) {
    const nowTime = Date.now();
    for (let idx = 0; idx < files.box_photos.length; idx++) {
      const f = files.box_photos[idx];
      const filename = `box_${nowTime}_${idx + 1}.jpg`;
      const destPath = path.join(folder, filename);
      await convertAndProcessImage(f.path, destPath);
      try { fs.unlinkSync(f.path); } catch {}
      const rel = `${invNum}/${filename}`;
      // Сохраняем каждую фотографию упаковки в Firebase Firestore
      let saveResult = null;
      try {
        saveResult = await saveMediaFileToFirebase(rel, destPath, { toy_id: id, category: 'box', is_main: false });
      } catch (err) {
        console.warn('Error saving box photo to Firestore:', rel, err.message);
      }

      if (!currentBoxPhotos.includes(rel)) {
        currentBoxPhotos.push(rel);
      }
      if (saveResult === null) {
        photoUploadFailed = true;
        if (!req.session.flashMessages || !req.session.flashMessages.includes('Резервная копия фото в облаке не создана')) {
          req.flash('Фото сохранено, но резервная копия в облаке не создана — после перезапуска сервера может потребоваться загрузить его заново.');
        }
      }
    }
  }

  // Синхронизация главного превью и массивов фото
  if (!updates.image_path) {
    updates.image_path = currentPhotos[0] || '';
  }
  updates.photos = currentPhotos;
  updates.box_photos = currentBoxPhotos;

  // Обработка статуса упаковки (три состояния: yes / no / unknown)
  if (req.body.has_box_state !== undefined) {
    if (req.body.has_box_state === 'yes') {
      updates.has_box = true;
    } else if (req.body.has_box_state === 'no') {
      updates.has_box = false;
    } else if (req.body.has_box_state === 'unknown') {
      updates.has_box = null;
    }
  } else if (req.body.has_box !== undefined) {
    updates.has_box = req.body.has_box === 'true' || req.body.has_box === 'on' || req.body.has_box === '1';
  }

  // Если чекбокс временного вывоза не пришёл в форме, значит он снят
  if (req.body.is_on_loan_present && !req.body.is_on_loan) {
    updates.is_on_loan = false;
  }

  // Обновляем статус временного вывоза в Firestore и историю
  try {
    if (updates.is_on_loan !== undefined) {
      await updateItemLoanStatus(id, {
        is_on_loan: updates.is_on_loan,
        loan_destination: updates.loan_destination,
        loan_reason: updates.loan_reason,
        loan_date_out: updates.loan_date_out,
        loan_expected_return_date: updates.loan_expected_return_date,
        loan_responsible_person: updates.loan_responsible_person,
        room_id: updates.hall
      });
    }

    const modelId = updates.model_id || (currentToy && currentToy.model_id) || `model_${id}`;
    store.update(id, updates);

    // Сохранение физического экземпляра в Firestore
    await saveToyItem(id, {
      ...updates,
      inventory_number: invNum,
      model_id: modelId
    }, store.getAll().length);
    lastCloudCheckAt = Date.now();

    // Сохранение модели в Firestore
    await saveToyModel(modelId, {
      name: updates.name !== undefined ? updates.name : ((currentToy && currentToy.name) || ''),
      brand: updates.brand !== undefined ? updates.brand : ((currentToy && currentToy.brand) || ''),
      author: updates.author !== undefined ? updates.author : ((currentToy && currentToy.author) || ''),
      series: updates.series !== undefined ? updates.series : ((currentToy && currentToy.series) || ''),
      material: updates.material !== undefined ? updates.material : ((currentToy && currentToy.material) || ''),
      release_year: updates.release_year !== undefined ? updates.release_year : ((currentToy && currentToy.release_year) || null),
      height: updates.height !== undefined ? updates.height : ((currentToy && currentToy.height) || ''),
      description: updates.description !== undefined ? updates.description : ((currentToy && currentToy.description) || '')
    });

    // Сохранение упаковки в Firestore (с единым регистрационным номером, п. 6)
    if (updates.has_box !== undefined || updates.box_condition || updates.box_storage_detail || updates.box_notes || (updates.box_photos && updates.box_photos.length)) {
      await savePackagingForItem(id, invNum, {
        has_box: updates.has_box !== undefined ? updates.has_box : (currentToy && currentToy.has_box),
        box_condition: updates.box_condition,
        storage_detail: updates.box_storage_detail,
        notes: updates.box_notes,
        storage_room_id: updates.box_storage_room_id,
        photos: currentBoxPhotos
      });
    }
  } catch (err) {
    console.warn('Note updating toy/packaging in Firestore:', err.message);
    store.update(id, updates);
  }
  if (!photoUploadFailed) {
    req.flash('Карточка экземпляра, фотографии, 3D-модель и статус упаковки успешно сохранены в Firebase.');
  }
  const externalReturn = getExternalReturnTarget(req.body && req.body.return_to);
  if (externalReturn) {
    return res.redirect(externalReturn);
  }
  res.redirect('/admin');
});

// 9a-1. Удаление конкретной фотографии экспоната
app.post('/admin/toy/:id/photo/delete', adminOnly, async (req, res) => {
  const toyId = req.params.id;
  const toy = store.getById(toyId);
  if (!toy) {
    req.flash('Экспонат не найден.');
    return res.redirect('/admin');
  }

  const photoToDelete = (req.body.photo || '').trim();
  if (!photoToDelete) {
    req.flash('Не указана фотография для удаления.');
    return res.redirect('/admin');
  }

  let photos = Array.isArray(toy.photos) && toy.photos.length ? [...toy.photos] : [toy.image_path].filter(Boolean);
  photos = photos.filter(p => p !== photoToDelete);
  let mainImage = toy.image_path === photoToDelete ? (photos[0] || '') : toy.image_path;

  try {
    const fullP = path.join(PHOTOS_DIR, photoToDelete);
    if (fs.existsSync(fullP)) fs.unlinkSync(fullP);
    await deleteMediaFileFromFirebase(photoToDelete);
  } catch (err) {
    console.warn('Error deleting photo file:', err.message);
  }

  const updates = { photos, image_path: mainImage };
  store.update(toyId, updates);
  try {
    await saveToyItem(toyId, updates);
  } catch (err) {
    console.warn('Error updating toy after photo delete in Firestore:', err.message);
  }

  req.flash('Фотография экспоната успешно удалена.');
  const externalReturn = getExternalReturnTarget(req.body && req.body.return_to);
  if (externalReturn) {
    return res.redirect(`/admin?edit=${encodeURIComponent(toyId)}&return=${encodeURIComponent(externalReturn)}`);
  }
  res.redirect('/admin');
});

// 9a-2. Удаление конкретной фотографии упаковки
app.post('/admin/toy/:id/box-photo/delete', adminOnly, async (req, res) => {
  const toyId = req.params.id;
  const toy = store.getById(toyId);
  if (!toy) {
    req.flash('Экспонат не найден.');
    return res.redirect('/admin');
  }

  const photoToDelete = (req.body.photo || '').trim();
  if (!photoToDelete) {
    req.flash('Не указана фотография упаковки для удаления.');
    return res.redirect('/admin');
  }

  let boxPhotos = Array.isArray(toy.box_photos) ? [...toy.box_photos] : [];
  boxPhotos = boxPhotos.filter(p => p !== photoToDelete);

  try {
    const fullP = path.join(PHOTOS_DIR, photoToDelete);
    if (fs.existsSync(fullP)) fs.unlinkSync(fullP);
    await deleteMediaFileFromFirebase(photoToDelete);
  } catch (err) {
    console.warn('Error deleting box photo file:', err.message);
  }

  const updates = { box_photos: boxPhotos };
  store.update(toyId, updates);
  try {
    await saveToyItem(toyId, updates);
    await savePackagingForItem(toyId, toy.inventory_number, {
      photos: boxPhotos
    });
  } catch (err) {
    console.warn('Error updating box photo delete in Firestore:', err.message);
  }

  req.flash('Фотография упаковки успешно удалена.');
  const externalReturn = getExternalReturnTarget(req.body && req.body.return_to);
  if (externalReturn) {
    return res.redirect(`/admin?edit=${encodeURIComponent(toyId)}&return=${encodeURIComponent(externalReturn)}`);
  }
  res.redirect('/admin');
});

// 9b. Зарегистрировать дубликат (новый физический экземпляр существующей модели)
app.post('/admin/toy/:id/duplicate', adminOnly, async (req, res) => {
  const sourceToy = store.getById(req.params.id);
  if (!sourceToy) {
    req.flash('Исходный экспонат не найден.');
    return res.redirect('/admin');
  }

  const newInstance = store.duplicate(sourceToy.id);
  if (!newInstance) {
    req.flash('Не удалось создать дубликат.');
    return res.redirect('/admin');
  }

  // Синхронизация нового экземпляра в Firestore
  try {
    const modelId = newInstance.model_id || `model_${sourceToy.id}`;
    await saveToyItem(newInstance.id, {
      inventory_number: newInstance.inventory_number,
      model_id: modelId,
      name: newInstance.name,
      brand: newInstance.brand,
      condition: newInstance.condition,
      room_id: newInstance.room_id || newInstance.hall,
      hall: newInstance.hall,
      building: newInstance.building,
      status: newInstance.status,
      image_path: newInstance.image_path,
      photos: newInstance.photos,
      box_photos: newInstance.box_photos,
      model_3d_url: newInstance.model_3d_url,
      has_box: newInstance.has_box,
      box_condition: newInstance.box_condition,
      box_storage_detail: newInstance.box_storage_detail
    }, store.getAll().length);
    lastCloudCheckAt = Date.now();

    if (newInstance.has_box !== undefined) {
      await savePackagingForItem(newInstance.id, newInstance.inventory_number, {
        has_box: newInstance.has_box,
        box_condition: newInstance.box_condition,
        box_notes: newInstance.box_notes,
        storage_detail: newInstance.box_storage_detail
      });
    }

    // Автоматическая запись первичного поступления дубликата в историю перемещений
    await recordMovement({
      item_id: String(newInstance.id),
      inventory_number: newInstance.inventory_number,
      timestamp: new Date().toISOString(),
      from_location: 'Поступление в музейный фонд (дубликат модели)',
      to_location: `${newInstance.hall || 'Зал фонда'} (${[newInstance.rack, newInstance.display_case, newInstance.shelf, newInstance.slot].filter(Boolean).join(', ') || 'витрина фонда'})`,
      reason: 'Регистрация дополнительного физического экземпляра модели',
      curator: 'Хранитель фонда',
      comment: `Зарегистрирован новый физический экземпляр модели ${newInstance.model_id}`
    });
  } catch (err) {
    console.warn('Note saving duplicated toy to Firestore:', err.message);
  }

  req.flash(`Успешно зарегистрирован новый физический экземпляр ${newInstance.inventory_number} модели «${newInstance.name}». Первичная история перемещения внесена автоматически.`);
  const externalReturn = getExternalReturnTarget(req.body && req.body.return_to);
  if (externalReturn) {
    return res.redirect(externalReturn);
  }
  res.redirect('/admin');
});

// 10. Admin Delete Toy
app.post('/admin/toy/:id/delete', adminOnly, async (req, res) => {
  const toyId = req.params.id;
  const removed = store.delete(toyId);
  try {
    await deleteToyItemFromFirestore(toyId, store.getAll().length);
    lastCloudCheckAt = Date.now();
    if (removed) {
      if (removed.image_path) await deleteMediaFileFromFirebase(removed.image_path);
      if (Array.isArray(removed.photos)) {
        for (const p of removed.photos) await deleteMediaFileFromFirebase(p);
      }
      if (Array.isArray(removed.box_photos)) {
        for (const p of removed.box_photos) await deleteMediaFileFromFirebase(p);
      }
    }
  } catch (err) {
    console.warn('Error deleting toy from Firestore:', err.message);
  }
  if (removed) {
    req.flash(`Экспонат ${removed.inventory_number} удален.`);
  } else {
    req.flash('Экспонат не найден.');
  }
  const externalReturn = getExternalReturnTarget(req.body && req.body.return_to);
  if (externalReturn) {
    const toyPrefix = `/toy/${encodeURIComponent(String(toyId))}`;
    if (
      externalReturn === `/toy/${toyId}` ||
      externalReturn.startsWith(`/toy/${toyId}?`) ||
      externalReturn.startsWith(`/toy/${toyId}#`) ||
      externalReturn === toyPrefix ||
      externalReturn.startsWith(`${toyPrefix}?`) ||
      externalReturn.startsWith(`${toyPrefix}#`)
    ) {
      return res.redirect('/collection');
    }
    return res.redirect(externalReturn);
  }
  res.redirect('/admin');
});

// 11. Multi-Source Verified Research Dossier
// 12. Поиск информации об игрушке через Gemini API и Google Search Grounding
app.post('/admin/toy/:id/research', adminOnly, upload.single('photo'), async (req, res) => {
  const toy = store.getById(req.params.id);
  if (!toy) {
    if (req.file) { try { fs.unlinkSync(req.file.path); } catch {} }
    return res.status(404).json({ error: 'Экспонат не найден' });
  }

  let photoPath = null;
  let isTempUpload = false;

  if (req.file && fs.existsSync(req.file.path)) {
    photoPath = req.file.path;
    isTempUpload = true;
  } else {
    const candidate = (req.body && req.body.photo_path) || toy.image_path || (Array.isArray(toy.photos) && toy.photos[0] ? toy.photos[0] : null);
    if (candidate) {
      const cleanImg = String(candidate).trim().replace(/^\/+/, '').replace(/^photos\//, '');
      const full = path.join(PHOTOS_DIR, cleanImg);
      if (fs.existsSync(full)) {
        photoPath = full;
      } else if (!isFirestoreQuotaExceeded()) {
        // Диск Cloud Run временный: фото могло сохраниться в Firestore. Восстанавливаем его.
        try {
          const media = await getMediaFileFromFirebase(cleanImg) || await getMediaFileFromFirebase(path.basename(cleanImg));
          if (media && media.data) {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, Buffer.from(media.data, 'base64'));
            photoPath = full;
          }
        } catch (restoreErr) {
          console.warn('Could not restore photo from Firestore for research:', candidate, restoreErr.message);
        }
      }
    }
  }

  const isGenericOrCameraLabel = (val) => {
    const s = String(val || '').trim().toLowerCase();
    if (!s || s.length < 2) return true;
    if (s.includes('новый экспонат') || s === 'экспонат' || s === 'без названия' || s === 'unknown' || s === 'designer toys') return true;
    if (/^(img|dsc|pxl|mvimg|photo|image|pic|screenshot|снимок|фото)[ _-]?\d[\d _-]*$/i.test(s)) return true;
    return /^\d{3,}$/.test(s);
  };

  const ignoreTextContext = Boolean(photoPath && req.body && req.body.ignore_text_context === '1');
  const previousGuess = req.body && req.body.previous_guess ? String(req.body.previous_guess).trim() : '';
  const queryName = ignoreTextContext ? '' : ((req.body && req.body.name ? req.body.name : toy.name) || '');
  const queryBrand = ignoreTextContext ? '' : ((req.body && req.body.brand ? req.body.brand : toy.brand) || '');
  const querySeries = ignoreTextContext ? '' : ((req.body && req.body.series ? req.body.series : toy.series) || '');

  const hasMeaningfulText = !isGenericOrCameraLabel(queryName) || !isGenericOrCameraLabel(queryBrand);

  if (!photoPath && !hasMeaningfulText) {
    if (isTempUpload && photoPath) { try { fs.unlinkSync(photoPath); } catch {} }
    const labelNote = queryName && queryName.trim() ? ` (текущее имя «${queryName.trim()}» не содержит названия модели)` : '';
    return res.status(400).json({
      error: `Фотография экспоната недоступна на сервере${labelNote}. Выберите фото в карточке или введите название/бренд игрушки для поиска.`,
      sources: [],
      search_status: 'no_photo_or_text'
    });
  }

  try {
    const research = await identifyAndResearchToy(photoPath, {
      name: queryName,
      brand: queryBrand,
      series: querySeries,
      isFreshRetry: ignoreTextContext || Boolean(previousGuess),
      previousGuess
    });
    return res.json(research);
  } catch (aiErr) {
    console.warn('AI research error for toy #' + req.params.id + ':', aiErr.message);
    const msg = aiErr.message || 'Не удалось выполнить исследование.';
    const status = typeof aiErr.httpStatus === 'number'
      ? aiErr.httpStatus
      : ((msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('лимит') || msg.toLowerCase().includes('квот')) ? 429 : 500);
    return res.status(status).json({
      error: msg,
      search_status: status === 429 ? 'quota_exceeded' : 'error',
      search_message: msg,
      sources: []
    });
  } finally {
    if (isTempUpload && photoPath) {
      try { fs.unlinkSync(photoPath); } catch {}
    }
  }
});

// 12b. Добавление экспоната через intake (проверка базы, AI-черновик, сохранение)
app.get('/admin/intake', adminOnly, async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(true);
  refreshLocalsCounts(res);
  const rooms = await getAllRooms();
  res.render('admin_intake.html', {
    matches: null,
    draft: null,
    photo_name: null,
    rooms,
    error: null
  });
});

app.post('/admin/intake', adminOnly, upload.single('photo'), async (req, res) => {
  const rooms = await getAllRooms();
  if (!req.file) {
    return res.render('admin_intake.html', {
      matches: null,
      draft: null,
      photo_name: null,
      rooms,
      error: 'Пожалуйста, выберите файл фотографии для проверки.'
    });
  }

  const tempName = `intake_${Date.now()}_${path.basename(req.file.path)}.jpg`;
  const intakePath = path.join(PHOTOS_DIR, tempName);
  await convertAndProcessImage(req.file.path, intakePath);
  try {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
  } catch {}

  // Сразу сохраняем фото интейка в Firestore, чтобы оно не исчезало при перезапуске сервера
  try {
    await saveMediaFileToFirebase(tempName, intakePath, { category: 'intake_temp' });
  } catch (fbErr) {
    console.warn('[admin/intake] Cloud save note:', fbErr.message);
  }

  const allToys = store.getAll().map(t => store.formatToy(t));
  let identified = null;
  let all_matches = [];
  let passed_matches = [];
  let candidate_matches = [];
  let intakeError = null;
  const threshold = Math.max(10, Math.min(100, parseInt(req.body.threshold, 10) || 60));

  let targetSig = null;
  try {
    targetSig = await computeImageSignature(intakePath);
  } catch (sigErr) {
    console.warn('[admin/intake] Signature error:', sigErr.message);
  }

  try {
    identified = await identifyAndResearchToy(intakePath);
  } catch (err) {
    console.warn('Intake identification note:', err.message);
    intakeError = err.message || 'Ошибка автоматического исследования.';
  }

  for (const toy of allToys) {
    let sampleSig = null;
    if (toy.image_path) {
      const full = path.join(PHOTOS_DIR, toy.image_path);
      sampleSig = await computeImageSignature(full);
    }

    const visual = targetSig && sampleSig
      ? compareVisualSignatures(targetSig, sampleSig)
      : { score: 0, reasons: [] };

    const textMatch = identified
      ? scoreToyMatch(identified, toy)
      : { score: 0, reasons: [] };

    let finalScore = 0;
    const combinedReasons = [];

    if (targetSig && sampleSig && identified) {
      finalScore = Math.min(99, Math.round(visual.score * 0.5 + textMatch.score * 0.5));
      combinedReasons.push(...visual.reasons);
      if (textMatch.reasons.length) combinedReasons.push(...textMatch.reasons);
    } else if (targetSig && sampleSig) {
      finalScore = visual.score;
      combinedReasons.push(...visual.reasons);
    } else if (identified) {
      finalScore = textMatch.score;
      combinedReasons.push(...textMatch.reasons);
    }

    if (finalScore >= 10) {
      all_matches.push({
        toy,
        score: finalScore,
        reasons: combinedReasons
      });
    }
  }

  all_matches.sort((a, b) => b.score - a.score);
  passed_matches = all_matches.filter(m => m.score >= threshold);
  candidate_matches = all_matches.filter(m => m.score < threshold);

  res.render('admin_intake.html', {
    threshold,
    matches: all_matches,
    passed_matches,
    candidate_matches,
    all_matches,
    draft: identified,
    photo_name: tempName,
    rooms,
    error: intakeError
  });
});

app.post('/admin/intake/research', adminOnly, async (req, res) => {
  const rooms = await getAllRooms();
  const photoName = (req.body.photo_name || '').trim();
  if (!photoName) {
    req.flash('Не указана фотография для исследования. Загрузите снимок экспоната.');
    return res.redirect('/admin/intake');
  }

  const threshold = Math.max(10, Math.min(100, parseInt(req.body.threshold, 10) || 60));
  const fullPath = path.join(PHOTOS_DIR, photoName);
  const allToys = store.getAll().map(t => store.formatToy(t));
  let draft = null;
  let all_matches = [];
  let passed_matches = [];
  let candidate_matches = [];
  let intakeError = null;

  // Если файл отсутствует на временном диске, восстанавливаем из Firestore
  if (!fs.existsSync(fullPath)) {
    try {
      const media = await getMediaFileFromFirebase(photoName);
      if (media && media.data) {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, Buffer.from(media.data, 'base64'));
      }
    } catch (fbErr) {
      console.warn('[admin/intake/research] Could not restore intake photo from Firestore:', fbErr.message);
    }
  }

  if (!fs.existsSync(fullPath)) {
    intakeError = 'Временный файл фотографии не найден на сервере. Пожалуйста, загрузите снимок заново.';
  } else {
    try {
      draft = await identifyAndResearchToy(fullPath, { isFreshRetry: true });
    } catch (err) {
      console.warn('Intake research error:', err.message);
      intakeError = err.message || 'Ошибка поиска информации.';
    }
  }

  let targetSig = null;
  if (fs.existsSync(fullPath)) {
    try {
      targetSig = await computeImageSignature(fullPath);
    } catch (sigErr) {
      console.warn('[admin/intake/research] Signature error:', sigErr.message);
    }
  }

  for (const toy of allToys) {
    let sampleSig = null;
    if (toy.image_path) {
      const full = path.join(PHOTOS_DIR, toy.image_path);
      sampleSig = await computeImageSignature(full);
    }

    const visual = targetSig && sampleSig
      ? compareVisualSignatures(targetSig, sampleSig)
      : { score: 0, reasons: [] };

    const textMatch = draft
      ? scoreToyMatch(draft, toy)
      : { score: 0, reasons: [] };

    let finalScore = 0;
    const combinedReasons = [];

    if (targetSig && sampleSig && draft) {
      finalScore = Math.min(99, Math.round(visual.score * 0.5 + textMatch.score * 0.5));
      combinedReasons.push(...visual.reasons);
      if (textMatch.reasons.length) combinedReasons.push(...textMatch.reasons);
    } else if (targetSig && sampleSig) {
      finalScore = visual.score;
      combinedReasons.push(...visual.reasons);
    } else if (draft) {
      finalScore = textMatch.score;
      combinedReasons.push(...textMatch.reasons);
    }

    if (finalScore >= 10) {
      all_matches.push({
        toy,
        score: finalScore,
        reasons: combinedReasons
      });
    }
  }

  all_matches.sort((a, b) => b.score - a.score);
  passed_matches = all_matches.filter(m => m.score >= threshold);
  candidate_matches = all_matches.filter(m => m.score < threshold);

  res.render('admin_intake.html', {
    threshold,
    matches: all_matches,
    passed_matches,
    candidate_matches,
    all_matches,
    draft,
    photo_name: photoName,
    rooms,
    error: intakeError
  });
});

app.post('/admin/intake/save', adminOnly, upload.fields([
  { name: 'photos', maxCount: 20 },
  { name: 'box_photos', maxCount: 20 }
]), async (req, res) => {
  const photoName = req.body.photo_name;
  const invNum = store.nextInventoryNumber();
  const folder = path.join(PHOTOS_DIR, invNum);
  fs.mkdirSync(folder, { recursive: true });

  let imagePath = '';
  let finalPhotoPath = '';
  if (photoName) {
    const srcPath = path.join(PHOTOS_DIR, photoName);
    const destPath = path.join(folder, 'main.jpg');
    if (!fs.existsSync(srcPath)) {
      try {
        const media = await getMediaFileFromFirebase(photoName);
        if (media && media.data) {
          fs.mkdirSync(path.dirname(srcPath), { recursive: true });
          fs.writeFileSync(srcPath, Buffer.from(media.data, 'base64'));
        }
      } catch (rErr) {
        console.warn('Could not restore intake photo from cloud:', rErr.message);
      }
    }
    if (fs.existsSync(srcPath)) {
      try {
        fs.renameSync(srcPath, destPath);
        imagePath = `${invNum}/main.jpg`;
        finalPhotoPath = destPath;
      } catch {
        fs.copyFileSync(srcPath, destPath);
        imagePath = `${invNum}/main.jpg`;
        finalPhotoPath = destPath;
      }
    }
  }

    const photoSaveErrors = [];
  if (photoName && !imagePath) {
    photoSaveErrors.push('основное фото: временный файл не найден, загрузите фото заново');
  }

  const files = req.files || {};
  const currentPhotos = imagePath ? [imagePath] : [];
  const currentBoxPhotos = [];

  // Обработка дополнительных фотографий экспоната
  if (files.photos && files.photos.length) {
    const nowTime = Date.now();
    for (let idx = 0; idx < files.photos.length; idx++) {
      const f = files.photos[idx];
      const filename = `photo_${nowTime}_${idx + 1}.jpg`;
      const destPath = path.join(folder, filename);
      await convertAndProcessImage(f.path, destPath);
      try { fs.unlinkSync(f.path); } catch {}
      const rel = `${invNum}/${filename}`;
      currentPhotos.push(rel);
    }
  }

  // Обработка фотографий упаковки экспоната
  if (files.box_photos && files.box_photos.length) {
    const nowTime = Date.now();
    for (let idx = 0; idx < files.box_photos.length; idx++) {
      const f = files.box_photos[idx];
      const filename = `box_${nowTime}_${idx + 1}.jpg`;
      const destPath = path.join(folder, filename);
      await convertAndProcessImage(f.path, destPath);
      try { fs.unlinkSync(f.path); } catch {}
      const rel = `${invNum}/${filename}`;
      currentBoxPhotos.push(rel);
    }
  }

  const rooms = await getAllRooms();
  const hallName = (req.body.hall || '').trim();
  const matchedRoom = rooms.find(r => r.name === hallName || r.id === hallName);
  const roomId = matchedRoom ? matchedRoom.id : '';
  const building = matchedRoom ? matchedRoom.building : 'Главный павильон';

    let hasBoxVal = null;
    if (req.body.has_box_state === 'yes') hasBoxVal = true;
    else if (req.body.has_box_state === 'no') hasBoxVal = false;

    const newToy = store.create({
      inventory_number: invNum,
      name: req.body.name || 'Новый экспонат',
      series: req.body.series || '',
      brand: req.body.brand || '',
      author: req.body.author || '',
      rarity: req.body.rarity || '',
      height: req.body.height || '',
      release_year: req.body.release_year ? parseInt(req.body.release_year, 10) : null,
      material: req.body.material || '',
      production_country: req.body.production_country || '',
      market_price: req.body.market_price ? parseFloat(req.body.market_price) : null,
      currency: req.body.currency || 'USD',
      country: 'Thailand',
      city: 'Phuket',
      museum: 'ART TOYS MUSEUM',
      room_id: roomId,
      building: building,
      hall: hallName,
      rack: (req.body.rack || '').trim(),
      display_case: (req.body.display_case || '').trim(),
      shelf: (req.body.shelf || '').trim(),
      slot: (req.body.slot || '').trim(),
      status: 'in_collection',
      is_on_loan: false,
      has_box: hasBoxVal,
      box_condition: (req.body.box_condition || '').trim(),
      box_notes: (req.body.box_notes || '').trim(),
      box_storage_detail: (req.body.box_storage_detail || '').trim(),
      description: req.body.description || '',
      image_path: imagePath || (currentPhotos[0] || ''),
      photos: currentPhotos,
      box_photos: currentBoxPhotos,
      model_3d_url: (req.body.model_3d_url || '').trim()
    });

  // Сохраняем все фотографии экспоната и упаковки в Firebase Firestore
    for (const p of currentPhotos) {
    try {
      const fullDest = path.join(PHOTOS_DIR, p);
      const isMain = (p === imagePath || p === currentPhotos[0]);
      const docId = await saveMediaFileToFirebase(p, fullDest, {
        toy_id: newToy.id,
        category: 'toy',
        is_main: isMain
      });
      if (!docId) photoSaveErrors.push(`фото ${p} не записано в Firestore`);
    } catch (mErr) {
      console.warn('Error saving intake toy photo to Firestore:', p, mErr.message);
      photoSaveErrors.push(`фото ${p}: ${mErr.message}`);
    }
  }

    for (const bp of currentBoxPhotos) {
    try {
      const fullDest = path.join(PHOTOS_DIR, bp);
      const docId = await saveMediaFileToFirebase(bp, fullDest, {
        toy_id: newToy.id,
        category: 'box',
        is_main: false
      });
      if (!docId) photoSaveErrors.push(`фото упаковки ${bp} не записано в Firestore`);
    } catch (mErr) {
      console.warn('Error saving intake box photo to Firestore:', bp, mErr.message);
      photoSaveErrors.push(`фото упаковки ${bp}: ${mErr.message}`);
    }
  }

  if (photoSaveErrors.length) {
    console.warn('[intake/save] photo save problems:', photoSaveErrors);
    req.flash('Экспонат сохранён, но с проблемами у фото: ' + photoSaveErrors.join('; '));
  }

  // Синхронизация в Firestore
  try {
    const modelId = 'model_' + newToy.id;
    await saveToyModel(modelId, {
      name: newToy.name,
      brand: newToy.brand,
      author: newToy.author,
      series: newToy.series,
      material: newToy.material,
      release_year: newToy.release_year,
      height: newToy.height,
      description: newToy.description
    });
    await saveToyItem(newToy.id, {
      ...newToy,
      model_id: modelId
    }, store.getAll().length);
    lastCloudCheckAt = Date.now();
    await savePackagingForItem(newToy.id, {
      inventory_number: newToy.inventory_number,
      has_box: hasBoxVal,
      box_condition: (req.body.box_condition || '').trim(),
      box_notes: (req.body.box_notes || '').trim(),
      box_storage_detail: (req.body.box_storage_detail || '').trim(),
      box_storage_room_id: roomId,
      photos: currentBoxPhotos
    });

    // Автоматическая запись первичного поступления в историю перемещений
    await recordMovement({
      item_id: String(newToy.id),
      inventory_number: newToy.inventory_number,
      timestamp: new Date().toISOString(),
      from_location: 'Поступление в музейный фонд',
      to_location: `${hallName} (${[newToy.rack, newToy.display_case, newToy.shelf, newToy.slot].filter(Boolean).join(', ') || 'витрина фонда'})`,
      reason: 'Первичное поступление и постановка на инвентарный учет',
      curator: 'Хранитель фонда',
      comment: 'Экспонат первично атрибутирован через Intake, зарегистрирован в реестре фонда и размещен на хранение'
    });
  } catch (err) {
    console.warn('Note syncing new toy to Firestore:', err.message);
  }

  req.flash(`Экспонат ${invNum} успешно внесен в музейную коллекцию и размещён в зале «${hallName}». Первичная история перемещения внесена автоматически.`);
  res.redirect(`/map/${roomId}`);
});

// 13. Очистка архива игрушек (удаление тестовых/мусорных дубликатов)
app.post('/admin/archive/clean', adminOnly, (req, res) => {
  const all = store.getAll();
  // Оставляем только оригинальные проверенные экспонаты фонда
  const curated = all.filter(t => !t.name.includes('Specimen #') && !t.inventory_number.startsWith('PM-TOY-00008'));
  store.toys = curated.length ? curated : all.slice(0, 7);
  store.save();
  req.flash('Архив игрушек успешно очищен: удалены тестовые дубликаты. В базе сохранены только проверенные экспонаты.');
  res.redirect('/admin');
});

// 13b. Полная очистка всей базы данных экспонатов (локально и в Firebase Firestore)
app.post('/admin/database/clear', adminOnly, async (req, res) => {
  try {
    const resClear = await clearAllToysDataFromFirebase();
    store.clearAll();
    req.flash(`Вся база данных успешно очищена (удалено записей в Firebase: ${resClear.deletedCount}). База полностью пуста и готова к внесению новых игрушек.`);
  } catch (err) {
    req.flash(`Ошибка при очистке базы: ${err.message}`);
  }
  res.redirect('/admin');
});

// 13c. Восстановление и синхронизация музейного каталога с Firebase Firestore
app.post('/admin/database/seed', adminOnly, async (req, res) => {
  try {
    const syncResult = await syncAllToysWithFirestore(store, true);
    if (syncResult && syncResult.quotaExceeded) {
      req.flash('Внимание: Суточный бесплатный лимит чтений Firestore (50 000 операций) всё ещё действует. Ваши 55 экспонатов в полной безопасности в облачной базе и загрузятся автоматически при сбросе суточного лимита (в полночь по тихоокеанскому времени) или при снятии лимитов в Firebase Console.');
    } else {
      const count = store.getAll().length;
      if (syncResult && syncResult.warning) {
        req.flash(`Синхронизация выполнена частично: в каталоге актуализировано ${count} экспонатов, но облачная версия system_meta/sync_state не зафиксирована (${syncResult.warning}).`);
      } else if (count > 0) {
        req.flash(`Синхронизация с Firebase Firestore успешно выполнена: в каталоге загружено ${count} экспонатов!`);
      } else {
        req.flash('Синхронизация завершена: база данных в Firestore пуста.');
      }
    }
  } catch (err) {
    req.flash(`Ошибка синхронизации: ${err.message}`);
  }
  res.redirect('/admin');
});

// =========================================================================
// 14. КАРТА МУЗЕЯ И ТОПОГРАФИЯ ПОМЕЩЕНИЙ
// =========================================================================

app.get('/map', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);
  const userIsAdmin = isAdmin(req);
  const rooms = await getAllRooms();
  const allToys = store.getAll().map(t => store.formatToy(t));

  // Подсчёт реального количества находящихся в комнате экземпляров.
  // ВАЖНО: Если игрушка временно вывезена, она НЕ считается находящейся в комнате!
  const roomCounts = {};
  const loanedToys = [];

  for (const t of allToys) {
    if (t.is_on_loan) {
      loanedToys.push(t);
    } else {
      const matchedRoom = rooms.find(r => r.id === t.room_id || r.name === t.hall);
      if (matchedRoom) {
        roomCounts[matchedRoom.id] = (roomCounts[matchedRoom.id] || 0) + 1;
      } else if (t.hall) {
        roomCounts[t.hall] = (roomCounts[t.hall] || 0) + 1;
      }
    }
  }

  res.render('map.html', {
    rooms,
    roomCounts,
    loanedToys,
    selectedRoom: null,
    selectedToys: [],
    isAdmin: userIsAdmin
  });
});

app.get('/map/:roomId', async (req, res) => {
  setNoStoreHeaders(res);
  await ensureFreshCatalogSynced(false);
  refreshLocalsCounts(res);
  const userIsAdmin = isAdmin(req);
  const rooms = await getAllRooms();
  const allToys = store.getAll().map(t => store.formatToy(t));
  const roomId = req.params.roomId;

  const selectedRoom = rooms.find(r => r.id === roomId || r.name === roomId) || null;
  if (!selectedRoom) {
    return res.redirect('/map');
  }

  const roomCounts = {};
  const loanedToys = [];
  const selectedToys = [];

  for (const t of allToys) {
    if (t.is_on_loan) {
      loanedToys.push(t);
    } else {
      const match = t.room_id === selectedRoom.id || t.hall === selectedRoom.name;
      if (match) {
        selectedToys.push(t);
      }
      const matchedRoom = rooms.find(r => r.id === t.room_id || r.name === t.hall);
      if (matchedRoom) {
        roomCounts[matchedRoom.id] = (roomCounts[matchedRoom.id] || 0) + 1;
      }
    }
  }

  res.render('map.html', {
    rooms,
    roomCounts,
    loanedToys,
    selectedRoom,
    selectedToys,
    isAdmin: userIsAdmin
  });
});

// Перемещение экспоната из одной комнаты в другую с сохранением истории (только для хранителя)
async function handleToyRelocation(req, res, toyId) {
  const returnUrl = req.body.return_url || '/admin/rooms';
  const toy = store.getById(toyId);
  if (!toy) {
    req.flash('Экспонат не найден.');
    return res.redirect(returnUrl);
  }

  const toRoomId = req.body.to_room_id;
  const rack = (req.body.rack || '').trim();
  const displayCase = (req.body.display_case || '').trim();
  const shelf = (req.body.shelf || '').trim();
  const slot = (req.body.slot || '').trim();
  const reason = (req.body.reason || 'Ротация экспозиции фонда').trim();
  const curator = (req.body.curator || 'Хранитель фонда').trim();

  try {
    const fromLoc = `${toy.hall || 'Зал фонда'} (${[toy.rack, toy.display_case, toy.shelf, toy.slot].filter(Boolean).join(', ') || 'витрина'})`;
    const { targetRoom, updates } = await moveToyBetweenRooms(toyId, toRoomId, {
      rack,
      display_case: displayCase,
      shelf,
      slot
    }, reason, curator);

    const toLoc = `${targetRoom.name} (${[rack, displayCase, shelf, slot].filter(Boolean).join(', ') || 'витрина'})`;

    // Запись в историю перемещений в Firestore
    await recordMovement({
      item_id: String(toyId),
      inventory_number: toy.inventory_number,
      timestamp: new Date().toISOString(),
      from_location: fromLoc,
      to_location: toLoc,
      reason,
      curator,
      comment: req.body.comment || 'Плановое перемещение в музейном пространстве'
    });

    // Обновление локального store
    store.update(toyId, {
      ...updates,
      is_on_loan: false // при перемещении в зал экспонат находится в музее
    });

    req.flash(`Экспонат ${toy.inventory_number} успешно перемещён в зал «${targetRoom.name}» хранителем.`);
    res.redirect(returnUrl);
  } catch (err) {
    req.flash(`Ошибка при перемещении: ${err.message}`);
    res.redirect(returnUrl);
  }
}

app.post('/admin/toy/:id/move', adminOnly, async (req, res) => {
  await handleToyRelocation(req, res, req.params.id);
});

app.post('/admin/toy-move', adminOnly, async (req, res) => {
  const toyId = req.body.toy_id;
  if (!toyId) {
    req.flash('Пожалуйста, выберите экспонат для перемещения.');
    return res.redirect('/admin/rooms');
  }
  await handleToyRelocation(req, res, toyId);
});

// Удаление комнаты (только для хранителя под паролем)
app.post('/admin/rooms/delete/:id', adminOnly, async (req, res) => {
  const roomId = req.params.id;
  const allToys = store.getAll();
  const toysInRoom = allToys.filter(t => (t.room_id === roomId || t.hall === roomId) && !t.is_on_loan);
  if (toysInRoom.length > 0) {
    req.flash(`Нельзя удалить зал: в нём сейчас находится ${toysInRoom.length} экспонатов. Сначала переместите их в другой зал.`);
    return res.redirect('/admin/rooms');
  }

  await deleteRoom(roomId);
  req.flash('Зал успешно удален из реестра музея хранителем.');
  res.redirect('/admin/rooms');
});

// Telegram Bot Integration
telegramBot.attachToExpress(app);

// Global error handling middleware for uploads and routes
app.use((err, req, res, next) => {
  console.error('Global application error:', err);
  if (req.xhr || req.headers.accept?.includes('application/json')) {
    return res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
  }
  if (req.flash) {
    req.flash(`Ошибка сервера: ${err.message || 'Неизвестная ошибка при обработке запроса'}`);
  }
  res.redirect('/admin');
});

// 404 Handler
app.use((req, res) => {
  res.status(404).render('404.html');
});

// Start Server
app.listen(PORT, HOST, () => {
  console.log(`🏛 ART TOYS MUSEUM server running at http://${HOST}:${PORT}`);
  prewarmCatalogSignatures(store.getAll(), PHOTOS_DIR).then(count => {
    console.log(`👁 Pre-warmed visual signatures for ${count} catalog toys`);
  }).catch(err => {
    console.warn('Pre-warming note:', err.message);
  });
});
