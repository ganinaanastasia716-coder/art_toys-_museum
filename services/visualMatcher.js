import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { decodeHeifIfNeeded } from './imageHelper.js';

// Image processing runs inside Node.js via the Sharp library.
// No separately installed ImageMagick executable is required.

const SIGNATURES_CACHE_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'visual_signatures.json');

// Memory cache for toy image visual signatures: { dHash: Buffer, rgb: Buffer, mtime: number }
const signatureCache = new Map();
let isDirty = false;
let saveDebounceTimer = null;

// Загрузка сохранённого кэша сигнатур с диска при старте (мгновенно, без повторной обработки 250 фото)
function loadPersistedSignatures() {
  try {
    if (fs.existsSync(SIGNATURES_CACHE_FILE)) {
      const raw = fs.readFileSync(SIGNATURES_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, item] of Object.entries(parsed)) {
          if (item && item.dHash && item.rgb) {
            signatureCache.set(key, {
              dHash: Buffer.from(item.dHash, 'base64'),
              rgb: Buffer.from(item.rgb, 'base64'),
              mtime: item.mtime || 0
            });
          }
        }
      }
    }
  } catch (err) {
    console.warn('[visualMatcher] Could not load persisted signatures cache:', err.message);
  }
}

function scheduleSaveSignatures() {
  isDirty = true;
  if (saveDebounceTimer) return;
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    if (!isDirty) return;
    try {
      const obj = {};
      for (const [key, val] of signatureCache.entries()) {
        if (!key.startsWith('data:image') && val && val.dHash && val.rgb) {
          obj[key] = {
            dHash: val.dHash.toString('base64'),
            rgb: val.rgb.toString('base64'),
            mtime: val.mtime || 0
          };
        }
      }
      fs.mkdirSync(path.dirname(SIGNATURES_CACHE_FILE), { recursive: true });
      fs.writeFileSync(SIGNATURES_CACHE_FILE, JSON.stringify(obj), 'utf-8');
      isDirty = false;
    } catch (e) {
      console.warn('[visualMatcher] Could not persist signatures cache:', e.message);
    }
  }, 2000);
  if (saveDebounceTimer.unref) saveDebounceTimer.unref();
}

loadPersistedSignatures();

/**
 * Computes a lightweight deterministic signature from an image.
 * This is classical visual similarity (grayscale gradients + RGB pixels),
 * not semantic AI/object recognition. Uses Sharp, not an external executable.
 * Accepts a file path, Buffer, or data URI string.
 */
export async function computeImageSignature(imageInput) {
  if (!imageInput) return null;

  try {
    let sharpInput = null;
    let cacheKey = null;

    if (Buffer.isBuffer(imageInput)) {
      sharpInput = imageInput;
    } else if (typeof imageInput === 'string') {
      if (imageInput.startsWith('data:image')) {
        const commaIdx = imageInput.indexOf(',');
        if (commaIdx !== -1) {
          sharpInput = Buffer.from(imageInput.slice(commaIdx + 1), 'base64');
          cacheKey = imageInput.slice(0, 80);
        }
      } else if (fs.existsSync(imageInput)) {
        sharpInput = imageInput;
        const resolvedPath = path.resolve(imageInput);
        const stats = fs.statSync(imageInput);
        cacheKey = resolvedPath;
        const cached = signatureCache.get(cacheKey) || signatureCache.get(imageInput);
        if (cached && cached.mtime === stats.mtimeMs) return cached;
      }
    }

    if (!sharpInput) return null;

    if (cacheKey && signatureCache.has(cacheKey)) {
      const cached = signatureCache.get(cacheKey);
      if (cached && (!cached.mtime || cached.mtime === 0)) return cached;
    }

    sharpInput = await decodeHeifIfNeeded(sharpInput, { quality: 0.85 });

    const [gray, rgb] = await Promise.all([
      sharp(sharpInput, { failOn: 'none' })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(9, 8, { fit: 'fill' })
        .greyscale()
        .removeAlpha()
        .raw()
        .toBuffer(),
      sharp(sharpInput, { failOn: 'none' })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(16, 16, { fit: 'fill' })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer()
    ]);

    if (gray.length < 72 || rgb.length < 16 * 16 * 3) return null;

    const sig = {
      dHash: gray.subarray(0, 72),
      rgb: rgb.subarray(0, 768),
      mtime: (typeof imageInput === 'string' && fs.existsSync(imageInput)) ? fs.statSync(imageInput).mtimeMs : 0
    };
    if (cacheKey) {
      signatureCache.set(cacheKey, sig);
      scheduleSaveSignatures();
    }
    return sig;
  } catch (err) {
    console.warn(`[visualMatcher] Could not process image:`, err.message);
    return null;
  }
}

/**
 * Compares two visual signatures using dHash Hamming distance and RGB palette similarity
 */
export function compareVisualSignatures(targetSig, sampleSig) {
  if (!targetSig || !sampleSig) {
    return { score: 0, dHashScore: 0, colorScore: 0, reasons: [] };
  }

  // 1. dHash (Silhouette and edge gradient comparison)
  let dist = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const b1 = targetSig.dHash[r * 9 + c] > targetSig.dHash[r * 9 + c + 1];
      const b2 = sampleSig.dHash[r * 9 + c] > sampleSig.dHash[r * 9 + c + 1];
      if (b1 !== b2) dist++;
    }
  }
  // 64-bit gradient direction. 0 distance = 100%, 32 distance (random) = 50%, 64 distance = 0%
  const dHashScore = Math.max(0, Math.min(100, Math.round(((64 - dist) / 64) * 100)));

  // 2. Color palette similarity (16x16 RGB Euclidean distance)
  let colorDiff = 0;
  const len = Math.min(targetSig.rgb.length, sampleSig.rgb.length);
  for (let i = 0; i < len; i++) {
    colorDiff += Math.abs(targetSig.rgb[i] - sampleSig.rgb[i]);
  }
  const avgDiff = colorDiff / (len * 255);
  const colorScore = Math.max(0, Math.min(100, Math.round((1 - avgDiff) * 100)));

  // Weighted composite score (Silhouette 60%, Color 40%)
  const visualScore = Math.min(99, Math.round(0.6 * dHashScore + 0.4 * colorScore));

  const reasons = [
    `Silhouette & contour similarity (dHash): ${dHashScore}%`,
    `Color palette match (RGB): ${colorScore}%`
  ];

  return {
    score: visualScore,
    dHashScore,
    colorScore,
    reasons
  };
}

/**
 * Pre-warms visual signatures for all existing toys in catalog
 */
export async function prewarmCatalogSignatures(toys, photosDir) {
  let count = 0;
  for (const toy of toys) {
    if (toy.image_path) {
      const fullPath = path.resolve(photosDir, toy.image_path);
      if (fs.existsSync(fullPath)) {
        const stats = fs.statSync(fullPath);
        const cached = signatureCache.get(fullPath) || signatureCache.get(toy.image_path);
        if (cached && cached.mtime === stats.mtimeMs) {
          count++;
          continue;
        }
        const signature = await computeImageSignature(fullPath);
        if (signature) {
          count++;
        }
      }
    }
  }
  return count;
}
