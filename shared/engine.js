// shared/engine.js
// Finds Osengine for the language server and the client (run commands, status bar, debugger). No vscode dependency.
//
// Lookup order (first hit wins):
//   1. the omniscript.enginePath setting (an exe, or a folder that holds one)
//   2. env OSENGINE_PATH / OSENGINE            (the executable, or a folder that holds it)
//   3. env OMNISCRIPT_HOME / OMNISCRIPT_ROOT / OMNISCRIPT_TOOLCHAIN   (the engine repo / toolchain folder)
//   4. bin/Release-*/Osengine(.exe) in the workspace folder or up to 5 folders above it
//   5. every folder on PATH
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';
const EXE_NAMES = IS_WIN ? ['Osengine.exe'] : ['Osengine.exe', 'Osengine'];
const PLATFORM_HINT = IS_WIN ? 'windows' : process.platform;
const ENV_EXE = ['OSENGINE_PATH', 'OSENGINE'];
const ENV_DIR = ['OMNISCRIPT_HOME', 'OMNISCRIPT_ROOT', 'OMNISCRIPT_TOOLCHAIN'];

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }

function exeIn(dir) {
  for (const name of EXE_NAMES) {
    const exe = path.join(dir, name);
    if (isFile(exe)) return exe;
  }
  return null;
}

// <dir>/bin/<Release-...|Debug-...>/Osengine(.exe). `prefer` ('release' | 'debug') sorts first; `strict` drops the others.
function findInBin(dir, prefer = 'release', strict = false) {
  const bin = path.join(dir, 'bin');
  let subs = [];
  try { subs = fs.readdirSync(bin); } catch (e) { return null; }
  const pref = new RegExp('^' + prefer, 'i');
  if (strict) subs = subs.filter(s => pref.test(s));
  const plat = s => s.toLowerCase().includes(PLATFORM_HINT);
  subs.sort((a, b) => (pref.test(b) - pref.test(a)) || (plat(b) - plat(a)));
  for (const sub of subs) {
    const exe = exeIn(path.join(bin, sub));
    if (exe) return exe;
  }
  return null;
}

function fromFolder(dir) {
  if (!isDir(dir)) return null;
  return exeIn(dir) || exeIn(path.join(dir, 'bin')) || findInBin(dir);
}

function fromPathEnv(env) {
  const parts = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of parts) {
    const exe = exeIn(dir.replace(/^"|"$/g, ''));
    if (exe) return exe;
  }
  return null;
}

// .../<root>/bin/<Release-...>/Osengine.exe  ->  <root>   (where standard/ lives)
function rootOf(exe, fallback) {
  const parts = path.dirname(exe).split(path.sep);
  return parts.length >= 2 && parts[parts.length - 2].toLowerCase() === 'bin'
    ? path.resolve(path.dirname(exe), '..', '..') : fallback;
}

// -> { exe, root, found, source, notes }. `source`: 'setting' | 'env:NAME' | 'workspace' | 'PATH' | 'none'.
// When nothing is found, exe is the bare name 'Osengine' (so a spawn still tries PATH) and found is false.
function resolveEngine(opts = {}) {
  const setting = opts.setting || '';
  const workspaceRoot = opts.workspaceRoot || process.cwd();
  const env = opts.env || process.env;
  const notes = [];
  const hit = (exe, source, rootHint) => ({ exe, root: rootHint || rootOf(exe, workspaceRoot), found: true, source, notes });

  if (setting) {
    const p = path.isAbsolute(setting) ? setting : path.resolve(workspaceRoot, setting);
    if (isFile(p)) return hit(p, 'setting');
    const q = fromFolder(p);
    if (q) return hit(q, 'setting', undefined);
    notes.push(`omniscript.enginePath "${setting}" does not exist`);
  }
  for (const name of ENV_EXE) {
    const v = env[name];
    if (!v) continue;
    const p = path.resolve(workspaceRoot, v);
    if (isFile(p)) return hit(p, 'env:' + name);
    const q = fromFolder(p);
    if (q) return hit(q, 'env:' + name);
    notes.push(`$${name} is set to "${v}" but no Osengine was found there`);
  }
  for (const name of ENV_DIR) {
    const v = env[name];
    if (!v) continue;
    const dir = path.resolve(workspaceRoot, v);
    const q = fromFolder(dir);
    if (q) return hit(q, 'env:' + name, rootOf(q, dir) === dir || q.startsWith(dir) ? dir : undefined);
    notes.push(`$${name} is set to "${v}" but no Osengine was found there`);
  }
  let dir = workspaceRoot;
  for (let i = 0; i < 6; i++) {
    const exe = findInBin(dir);
    if (exe) return hit(exe, 'workspace');
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const onPath = fromPathEnv(env);
  if (onPath) return hit(onPath, 'PATH');
  return { exe: 'Osengine', root: workspaceRoot, found: false, source: 'none', notes };
}

// The Debug build of the engine (only it writes debug logs): explicit setting, then the Debug-* sibling of the
// release exe, then bin/Debug-* in or above the workspace. Returns a path or null.
function findDebugEngine(opts = {}) {
  const workspaceRoot = opts.workspaceRoot || process.cwd();
  if (opts.setting) {
    const p = path.isAbsolute(opts.setting) ? opts.setting : path.resolve(workspaceRoot, opts.setting);
    if (isFile(p)) return p;
  }
  // The engine in use is already a Debug build (e.g. it is the default one): that is the debug engine.
  if (opts.engineExe && path.isAbsolute(opts.engineExe) && isDebugBuild(opts.engineExe) && isFile(opts.engineExe)) return opts.engineExe;
  if (opts.engineExe && path.isAbsolute(opts.engineExe)) {
    const relDir = path.dirname(opts.engineExe);
    const parent = path.dirname(relDir);
    const twin = exeIn(path.join(parent, path.basename(relDir).replace(/^release/i, 'Debug')));
    if (twin && twin !== opts.engineExe) return twin;
    const any = findInBin(path.dirname(parent), 'debug', true);
    if (any) return any;
  }
  let dir = workspaceRoot;
  for (let i = 0; i < 6; i++) {
    const exe = findInBin(dir, 'debug', true);
    if (exe) return exe;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

const isDebugBuild = exe => /(^|[\\/])debug[^\\/]*[\\/][^\\/]*$/i.test(String(exe));

// `Osengine --version` prints "Omniscript version X". -> { version, debug } (version '' if it could not be read).
const versionCache = new Map();
function engineVersion(exe, cwd) {
  let key = exe;
  try { key = exe + '|' + fs.statSync(exe).mtimeMs; } catch (e) { /* bare name: no cache key by mtime */ }
  if (versionCache.has(key)) return Promise.resolve(versionCache.get(key));
  return new Promise(resolve => {
    execFile(exe, ['--version'], { cwd, timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      const m = /version\s+(\S+)/i.exec(`${stdout}\n${stderr}`);
      const info = { version: err && !m ? '' : (m ? m[1] : ''), debug: isDebugBuild(exe) };
      if (info.version) versionCache.set(key, info);
      resolve(info);
    });
  });
}

// "Osengine 1.4.0 (Release)" for the status bar.
function statusText(res, info) {
  if (!res.found) return 'Osengine: not found';
  const v = info && info.version ? ' ' + info.version : '';
  return `Osengine${v} (${info && info.debug ? 'Debug' : 'Release'})`;
}

function searchedMessage(res) {
  const notes = res && res.notes && res.notes.length ? ' ' + res.notes.join('. ') + '.' : '';
  return 'Looked at: omniscript.enginePath, $OSENGINE_PATH / $OSENGINE, $OMNISCRIPT_HOME / $OMNISCRIPT_ROOT / $OMNISCRIPT_TOOLCHAIN, ' +
    `bin/Release-*/ above the workspace, then PATH.${notes} Set "omniscript.enginePath" to the full path of Osengine.exe.`;
}

module.exports = { resolveEngine, findDebugEngine, engineVersion, statusText, searchedMessage, isDebugBuild, findInBin, EXE_NAMES, ENV_EXE, ENV_DIR };