import fs from 'node:fs';
import path from 'node:path';
import heicConvert from 'heic-convert';

const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
  'avic',
  'avis'
]);

/**
 * Detects HEIC/HEIF containers by ISO-BMFF ftyp header bytes (works even if
 * the file was saved with a .jpg extension or without an extension).
 */
export function isHeifBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (buffer.toString('ascii', 4, 8) !== 'ftyp') return false;
  const majorBrand = buffer.toString('ascii', 8, 12).toLowerCase();
  if (HEIF_BRANDS.has(majorBrand)) return true;

  // Check compatible brands list within the ftyp box
  const boxSize = Math.min(buffer.readUInt32BE(0), Math.min(buffer.length, 64));
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    const compat = buffer.toString('ascii', offset, offset + 4).toLowerCase();
    if (HEIF_BRANDS.has(compat)) return true;
  }
  return false;
}

/**
 * Accepts a Buffer or filesystem path. If the image is HEIC/HEIF (by magic
 * bytes or file extension), converts it to a JPEG Buffer using heic-convert so
 * Sharp (which lacks libde265 on this Linux runtime) never fails on HEVC.
 */
export async function decodeHeifIfNeeded(inputBufferOrPath, options = {}) {
  const isPath = typeof inputBufferOrPath === 'string';
  const ext = isPath ? path.extname(inputBufferOrPath).toLowerCase() : '';
  const buffer = isPath ? fs.readFileSync(inputBufferOrPath) : inputBufferOrPath;
  if (!Buffer.isBuffer(buffer)) return buffer;

  const hintExt = (options.ext || ext || '').toLowerCase();
  const shouldConvert = isHeifBuffer(buffer) || hintExt === '.heic' || hintExt === '.heif';
  if (!shouldConvert) return buffer;

  const converted = await heicConvert({
    buffer,
    format: 'JPEG',
    quality: options.quality ?? 0.88
  });
  return Buffer.from(converted);
}

/**
 * Convenience check for HEIC/HEIF decode errors emitted by Sharp/libvips.
 */
export function isHeifDecodeError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('heif') || msg.includes('hevc') || msg.includes('libde265');
}
