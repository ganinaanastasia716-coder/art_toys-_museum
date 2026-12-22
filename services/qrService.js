import QRCode from 'qrcode';

/**
 * Generate high-definition QR Code as Data URL (PNG base64)
 */
export async function generateQRCodeDataURL(text, options = {}) {
  const opts = {
    errorCorrectionLevel: 'H',
    type: 'image/png',
    margin: 2,
    width: options.width || 360,
    color: {
      dark: options.darkColor || '#0a0d14',
      light: options.lightColor || '#ffffff'
    }
  };
  return await QRCode.toDataURL(text, opts);
}

/**
 * Generate QR Code as Buffer (PNG binary)
 */
export async function generateQRCodeBuffer(text, options = {}) {
  const opts = {
    errorCorrectionLevel: 'H',
    type: 'png',
    margin: 2,
    width: options.width || 512,
    color: {
      dark: options.darkColor || '#0a0d14',
      light: options.lightColor || '#ffffff'
    }
  };
  return await QRCode.toBuffer(text, opts);
}

/**
 * Generate QR Code as clean SVG string
 */
export async function generateQRCodeSVG(text, options = {}) {
  const opts = {
    errorCorrectionLevel: 'H',
    type: 'svg',
    margin: 2,
    color: {
      dark: options.darkColor || '#0a0d14',
      light: options.lightColor || '#ffffff'
    }
  };
  return await QRCode.toString(text, opts);
}

/**
 * Build absolute canonical URL for a toy
 */
export function getToyPassportURL(toyId, req) {
  if (!req) return `/toy/${toyId}`;
  const proto = (req.headers && req.headers['x-forwarded-proto']) || req.protocol || 'https';
  const host = (req.headers && (req.headers['x-forwarded-host'] || req.get('host'))) || 'popov-toy-museum';
  return `${proto}://${host}/toy/${toyId}`;
}
