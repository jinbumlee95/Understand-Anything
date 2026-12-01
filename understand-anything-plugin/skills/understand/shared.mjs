/**
 * Helpers shared by the /understand pipeline scripts. These used to be
 * copy-pasted into each script and had drifted apart (one collapsed "//",
 * one returned "" for "./", some verified writes and some didn't), so the
 * same file could get different keys in different stages.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * @understand-anything/core, resolved through the plugin's package.json, with
 * a direct dist/ fallback for installed plugin-cache layouts where the
 * workspace link is missing.
 */
export const core = await (async () => {
  // An explicit $PLUGIN_ROOT (set by SKILL.md for some steps) wins over the
  // script's own location.
  const envRoot = process.env.PLUGIN_ROOT;
  const roots = envRoot && existsSync(resolve(envRoot, 'package.json')) ? [envRoot, PLUGIN_ROOT] : [PLUGIN_ROOT];
  for (const root of roots) {
    try {
      const require = createRequire(resolve(root, 'package.json'));
      return await import(pathToFileURL(require.resolve('@understand-anything/core')).href);
    } catch {
      // fall through to the next root / the dist fallback
    }
  }
  return import(pathToFileURL(resolve(roots[0], 'packages/core/dist/index.js')).href);
})();

/**
 * Canonical project-relative POSIX path, or null when the value is not a
 * safe relative path. Drops "." and empty segments (so "./a", "././a",
 * "a//b" and "a/./b" all agree), rejects ".." anywhere and absolute paths.
 * On Windows, backslashes are separators; on POSIX they are literal name
 * characters (3189170).
 */
export function normalizeRelativePath(value) {
  if (typeof value !== 'string' || !value || isAbsolute(value)) return null;
  const platformPath = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
  if (platformPath.startsWith('/')) return null;
  const parts = [];
  for (const part of platformPath.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * Read a JSON file. With a `fallback`, a missing file returns it; without
 * one, a missing file throws like readFileSync. Parse errors name the file.
 */
export function readJson(path, fallback) {
  if (fallback !== undefined && !existsSync(path)) return fallback;
  const text = readFileSync(path, 'utf-8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not parse ${path}: ${error.message}`);
  }
}

/** Write JSON via a temp file + rename, then re-read the target to verify it. */
export function atomicWriteJson(path, value) {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
  renameSync(tempPath, path);
  JSON.parse(readFileSync(path, 'utf-8'));
}
