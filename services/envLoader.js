import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Loads environment variables from platform config files (.dev.env.json or .env).
 * Replaces placeholder dummy values (e.g. 'MY_GEMINI_API_KEY') with valid keys.
 */
export function loadEnvironment() {
  const jsonCandidatePaths = [
    '/app/.dev.env.json',
    path.resolve(__dirname, '../../.dev.env.json'),
    path.resolve(__dirname, '../.dev.env.json'),
    path.resolve(process.cwd(), '.dev.env.json')
  ];

  for (const jsonPath of jsonCandidatePaths) {
    try {
      if (fs.existsSync(jsonPath)) {
        const raw = fs.readFileSync(jsonPath, 'utf8');
        const parsed = JSON.parse(raw);
        for (const [key, val] of Object.entries(parsed)) {
          if (val && typeof val === 'string' && val.trim().length > 0) {
            const current = process.env[key];
            const isPlaceholder = !current || current === 'MY_GEMINI_API_KEY' || current.startsWith('MY_');
            if (isPlaceholder) {
              process.env[key] = val.trim();
            }
          }
        }
        console.log(`[envLoader] Environment loaded from ${jsonPath}`);
        break;
      }
    } catch (err) {
      console.warn(`[envLoader] Failed to read ${jsonPath}:`, err.message);
    }
  }

  // Also parse local .env if present
  const envFiles = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '.env.local')
  ];
  for (const envPath of envFiles) {
    try {
      if (fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            const k = trimmed.substring(0, eqIdx).trim();
            const v = trimmed.substring(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
            if (v && (!process.env[k] || process.env[k] === 'MY_GEMINI_API_KEY' || process.env[k].startsWith('MY_'))) {
              process.env[k] = v;
            }
          }
        }
      }
    } catch {}
  }
}

// Execute immediately upon import
loadEnvironment();

/**
 * Returns current Gemini API key, reloading from disk if process.env does not have a valid key.
 */
export function getGeminiApiKey() {
  let key = process.env.GEMINI_API_KEY;
  if (!key || key === 'MY_GEMINI_API_KEY' || key.length < 15) {
    loadEnvironment();
    key = process.env.GEMINI_API_KEY;
  }
  return (key && key !== 'MY_GEMINI_API_KEY' && key.length >= 15) ? key : null;
}
