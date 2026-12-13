// client/run.js
// Run / build / debug / UEFI commands, executed as VS Code tasks (output in the terminal panel).
// Engine rule (Engine.cpp): options go BEFORE the .os file; everything after the file is passed to the script.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const engineLib = require('../shared/engine');   // shared/engine.js: same lookup as the language server

const cfg = () => vscode.workspace.getConfiguration('omniscript');
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// ---------------------------------------------------------------- engine + working folder
function workspaceFolderFor(doc) {
  const f = vscode.workspace.getWorkspaceFolder(doc.uri) || (vscode.workspace.workspaceFolders || [])[0];
  return f ? f.uri.fsPath : path.dirname(doc.uri.fsPath);
}

// -> { exe, root, found, source, notes }. exe is the bare name 'Osengine' when nothing was found (a spawn then tries PATH).
function resolveEngine(wsRoot) {
  return engineLib.resolveEngine({ setting: cfg().get('enginePath', ''), workspaceRoot: wsRoot });
}

// Status text for the status bar; the version is read once per exe (cached in shared/engine.js).
async function engineStatus(wsRoot) {
  const res = resolveEngine(wsRoot);
  const info = res.found ? await engineLib.engineVersion(res.exe, wsRoot) : null;
  return { res, info, text: engineLib.statusText(res, info) };
}

// One place to fix a missing engine: pick the exe, store it in omniscript.enginePath.
async function selectEngine() {
  const r = await vscode.window.showOpenDialog({
    canSelectMany: false, openLabel: 'Use this engine',
    filters: process.platform === 'win32' ? { Engine: ['exe'] } : { Engine: ['*'] }
  });
  if (!r || !r[0]) return false;
  await cfg().update('enginePath', r[0].fsPath, vscode.ConfigurationTarget.Workspace);
  return true;
}

async function engineNotFound(res) {
  const pick = 'Select Osengine.exe...';
  const choice = await vscode.window.showWarningMessage('Osengine was not found. ' + engineLib.searchedMessage(res), pick);
  return choice === pick ? selectEngine() : false;
}

// ---------------------------------------------------------------- entry file (include fragments)
function directives(text) {
  let entry = null;
  let args = [];
  for (const l of text.split('\n', 40)) {
    let m;
    if ((m = /^\s*\/\/\s*@entry\s+(\S+)/.exec(l))) entry = m[1];
    else if ((m = /^\s*\/\/\s*@lint-args\s+(\S.*?)\s*$/.exec(l))) args = args.concat(m[1].split(/\s+/));
  }
  return { entry, args };
}

// Same search as the language server: this folder, then the folders above up to the workspace.
// An include path may be written from the launch folder (`root`) or from the including file's folder.
function includersOf(file, root) {
  let dir = path.dirname(file);
  for (let up = 0; up < 5; up++) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /\.os$/i.test(n)); } catch (e) { break; }
    const out = [];
    for (const n of names) {
      const other = path.join(dir, n);
      if (same(other, file)) continue;
      let t;
      try { t = fs.readFileSync(other, 'utf8'); } catch (e) { continue; }
      const re = /^\s*include\s*"([^"]+)"/gm;
      let m;
      while ((m = re.exec(t))) {
        if ([root, dir].some(base => { const p = path.resolve(base, m[1]); return same(p, file) || same(p + '.os', file); })) { out.push(other); break; }
      }
    }
    if (out.length) return out;
    const parent = path.dirname(dir);
    if (same(dir, root) || parent === dir) break;
    dir = parent;
  }
  return [];
}

// The file to hand to the engine: `// @entry x.os`, else the single sibling that includes this file (up to 4 levels).
function entryFor(file, text, wsRoot) {
  const d = directives(text);
  if (d.entry) {
    for (const base of [wsRoot, path.dirname(file)]) {
      const p = path.resolve(base, d.entry);
      if (fs.existsSync(p)) return p;
    }
  }
  if (cfg().get('autoEntry', true) === false) return file;
  let cur = file;
  const seen = [file];
  for (let i = 0; i < 4; i++) {
    const inc = includersOf(cur, cfg().get('engineRoot', '') || wsRoot);
    if (inc.length !== 1 || seen.some(s => same(s, inc[0]))) break;
    cur = inc[0];
    seen.push(cur);
  }
  return cur;
}


// The Debug build is the only one that writes --debug logs. Looks at: omniscript.debugEnginePath, the Debug-* sibling of
// the configured release engine, then bin/Debug-*/Osengine.exe above the workspace.
function resolveDebugEngine(wsRoot) {
  return engineLib.findDebugEngine({
    setting: cfg().get('debugEnginePath', ''),
    workspaceRoot: wsRoot,
    engineExe: resolveEngine(wsRoot).exe
  });
}

// --debug actions are only offered when a Debug build of the engine exists, so ordinary installs never see them.
function hasDebugEngine(doc) {
  const d = doc || (vscode.window.activeTextEditor || {}).document;
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  const wsRoot = d && d.uri.scheme === 'file' ? workspaceFolderFor(d) : folder && folder.uri.fsPath;
  return !!wsRoot && !!resolveDebugEngine(wsRoot);
}
function updateDebugContext() {
  vscode.commands.executeCommand('setContext', 'omniscript.hasDebugEngine', hasDebugEngine());
}

async function askForDebugEngine(wsRoot) {
  const pick = 'Select Debug Osengine.exe...';
  const rel = 'Run with the release engine (no debug logs)';
  const choice = await vscode.window.showWarningMessage(
    'No Debug build of the engine was found (bin/Debug-*/Osengine.exe). --debug logs are only produced by the Debug build.',
    pick, rel);
  if (choice === pick) {
    const r = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use this engine', filters: { Engine: ['exe', '*'] } });
    if (r && r[0]) {
      await cfg().update('debugEnginePath', r[0].fsPath, vscode.ConfigurationTarget.Workspace);
      return { exe: r[0].fsPath, debug: true };
    }
    return null;
  }
  if (choice === rel) return { exe: resolveEngine(wsRoot).exe, debug: false };
  return null;
}

// ---------------------------------------------------------------- debug logs
// --debug logging is done by the engine (Debug build): it writes <folder>/<entry>.<stamp>.debug.log, never overwrites or
// deletes anything, adds a .gitignore, and prints `[debug] log: <path>` in the terminal. The run stays a normal terminal task,
// so the script's own output and stdin work as usual. Default folder: <engine root>/.omniscript/logs. Override: omniscript.debugLogDir
// (passed to the engine as --log-dir).
const channel = vscode.window.createOutputChannel('OmniScript');   // also handed to debug.js

function logDirFor(cwd) {
  const custom = cfg().get('debugLogDir', '');
  return custom ? (path.isAbsolute(custom) ? custom : path.resolve(cwd, custom)) : path.join(cwd, '.omniscript', 'logs');
}

// Normal (non-debug) runs: the engine only appends errors to ./omniscript_errors.log, so point that at a per-run file in the logs folder.
function errorLogFor(cwd, entry) {
  const dir = logDirFor(cwd);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const root = path.dirname(dir) === path.join(cwd, '.omniscript') ? path.join(cwd, '.omniscript') : dir;
    const gi = path.join(root, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n');
  } catch (e) { /* the engine reports an unwritable folder */ }
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const base = path.basename(entry).replace(/[^\w.-]/g, '_').replace(/\.os$/i, '');
  return path.join(dir, `${base}.${stamp}.errors.log`);
}

// ---------------------------------------------------------------- modes
// Each mode returns engine options (before the file). `--target X` selects AOT in the engine, so --execute/--make come after it.
const MODES = {
  run:        { label: '$(play) Run (JIT)',                         opts: () => ['--execute'] },
  safety:     { label: '$(shield) Safety check (--safety-check)',     opts: () => ['--safety-check'] },
  runDebug:   { debug: true, label: '$(debug-alt) Run with --debug (Debug engine, log file in .omniscript/logs)', opts: () => ['--debug', '--execute'] },
  build:      { label: '$(package) Build executable (AOT)',         opts: () => ['--make'] },
  buildRun:   { thenRun: true, label: '$(run-all) Build and run (AOT)', opts: () => ['--make'] },
  buildDebug: { debug: true, label: '$(bug) Build executable with --debug (log to file)', opts: () => ['--debug', '--make'] },
  dry:        { label: '$(check) Compile only (--dry)',             opts: () => ['--dry', '-o', path.join(require('os').tmpdir(), 'omniscript-lint', 'check.out')] },
  uefi:       { label: '$(vm) Build UEFI + boot in QEMU',           opts: () => ['--target', 'uefi', '--make', '--run', ...uefiTools()] },
  androidBuild: { android: true, label: '$(device-mobile) Build Android APK', opts: () => ['--target', 'android', ...androidOpts()] },
  androidRun:   { android: true, label: '$(device-mobile) Run on Android phone', opts: () => ['--target', 'android', '--run', ...androidOpts()] },
  uefiBuild:  { label: '$(vm) Build UEFI only',                     opts: () => ['--target', 'uefi', '--make', ...uefiTools()] },
  watch:      { label: '$(sync) Run and restart on change (--watch)', opts: () => ['--watch'] }
};

// `--target android` builds a debug-signed APK (build/android/<name>.apk next to the source); `--run` also installs and starts it
// on a connected phone with USB debugging (adb) and prints the app's log. --package / --app-name are optional.
function androidOpts() {
  const c = cfg();
  const out = [];
  if (c.get('androidPackage')) out.push('--package', c.get('androidPackage'));
  if (c.get('androidAppName')) out.push('--app-name', c.get('androidAppName'));
  return out;
}

// Show the Android lenses only for programs that can be an Android app: a Canvas/App/GUI program, or an entry marked `@lint-args --target android`.
function looksAndroid(text) {
  if (/^\s*\/\/\s*@lint-args\b[^\n]*--target\s+android\b/m.test(text)) return true;
  return /standard\/1\/(?:Canvas|App|OpenGL|Ui)\.os|platform\/android/.test(text);
}

function uefiTools() {
  const c = cfg();
  const out = [];
  if (c.get('qemuPath')) out.push('--qemu', c.get('qemuPath'));
  if (c.get('ovmfPath')) out.push('--ovmf', c.get('ovmfPath'));
  return out;
}

// ---------------------------------------------------------------- targets / cross compilation
// Engine facts (Osengine --help / --list-targets): `--target <os>` picks the OS, `--target-arch <arch>` the architecture,
// `--target uefi` is its own freestanding build. Only UEFI can be run (--run boots QEMU); everything else is build-only.
const TARGET_OS = [
  { os: 'linux',   label: 'Linux',    detail: 'executable; build only' },
  { os: 'windows', label: 'Windows',  detail: 'executable' },
  { os: 'macos',   label: 'macOS',    detail: 'build only' },
  { os: 'freebsd', label: 'FreeBSD',  detail: 'build only' },
  { os: 'android', label: 'Android',  detail: 'debug-signed APK (build/android/<name>.apk); needs the Android tools (see "Set up target tools"); Run installs it on a connected phone', needsNdk: true },
  { os: 'ios',     label: 'iOS',      detail: 'build only' },
  { os: 'wasm',    label: 'WebAssembly', detail: '.wasm module; run it in a browser or runtime' },
  { os: 'uefi',    label: 'UEFI application', detail: 'needs lld-link (--toolchain); the only target that can boot (QEMU)' }
];
const TARGET_ARCH = ['x86_64', 'arm64', 'x86_32', 'arm32', 'riscv64', 'wasm32', 'wasm64'];
let extState = null;   // context.workspaceState, for "last target"

function presets() {
  const list = cfg().get('targets', []);
  return Array.isArray(list) ? list.filter(p => p && typeof p.name === 'string' && Array.isArray(p.args)) : [];
}

// A preset/args list becomes a build unless the user already chose what to do.
function withMake(args) {
  return args.some(a => ['--make', '--dry', '--execute', '--watch'].includes(a)) ? args.slice() : [...args, '--make'];
}

// spec: { preset } | { args } | { target, arch } -> engine options (before the source file), or null if unknown
function specOpts(spec) {
  if (spec.preset) {
    const p = presets().find(x => x.name === spec.preset);
    return p ? withMake(p.args) : null;
  }
  if (Array.isArray(spec.args)) return withMake(spec.args);
  if (spec.target === 'uefi') return ['--target', 'uefi', '--make', ...uefiTools()];
  if (spec.target) return ['--target', spec.target, ...(spec.arch ? ['--target-arch', spec.arch] : []), '--make'];
  return null;
}

function specLabel(spec) {
  if (spec.preset) return `Build: ${spec.preset}`;
  if (spec.args) return 'Build (custom args)';
  const t = TARGET_OS.find(x => x.os === spec.target);
  return `Build for ${t ? t.label : spec.target}${spec.arch ? ' ' + spec.arch : ''}`;
}

const isAndroidSpec = spec => spec.target === 'android' ||
  (spec.preset && (presets().find(p => p.name === spec.preset) || { args: [] }).args.some((a, i, all) => a === '--target' && all[i + 1] === 'android'));

// Android links with the NDK. If none of the places the engine looks is set, offer the fix before a failing build.
// (The engine's own bundled NDK from `--setup android` cannot be seen from here, so "Build anyway" stays available.)
async function ensureAndroidTools(eng, cwd, opts) {
  if (opts.includes('--toolchain') || cfg().get('toolchain', '')) return true;
  if (['ANDROID_NDK_HOME', 'ANDROID_NDK_ROOT', 'ANDROID_NDK', 'ANDROID_HOME', 'ANDROID_SDK_ROOT'].some(v => process.env[v])) return true;
  const setup = 'Run --setup android', pick = 'Select NDK folder...', anyway = 'Build anyway';
  const choice = await vscode.window.showWarningMessage(
    'No Android NDK was found (no omniscript.toolchain, no ANDROID_NDK_HOME). The engine may still have one installed by --setup android.',
    setup, pick, anyway);
  if (choice === anyway) return true;
  if (choice === setup) { await startTask('Set up android tools', eng.exe, ['--setup', 'android'], cwd); return false; }
  if (choice === pick) {
    const r = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Use as NDK root' });
    if (r && r[0]) {
      await cfg().update('toolchain', r[0].fsPath, vscode.ConfigurationTarget.Workspace);
      return true;
    }
  }
  return false;
}

async function pickTarget() {
  const last = extState && extState.get('omniscript.lastTarget');
  const items = [];
  const lastItem = last && (last.preset || last.target) ? { label: '$(history) ' + specLabel(last), description: 'last used', spec: last } : null;
  if (lastItem) items.push(lastItem);
  const ps = presets();
  if (ps.length) {
    items.push({ label: 'Presets', kind: vscode.QuickPickItemKind.Separator });
    for (const p of ps) items.push({ label: '$(star) ' + p.name, description: p.args.join(' '), spec: { preset: p.name } });
  }
  items.push({ label: 'Targets', kind: vscode.QuickPickItemKind.Separator });
  for (const t of TARGET_OS) items.push({ label: t.label, description: t.detail, spec: { target: t.os }, ask: t.os !== 'uefi' && t.os !== 'wasm' });
  const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Build the current file for which target?', matchOnDescription: true });
  if (!picked) return null;
  let spec = picked.spec;
  if (picked.ask) {
    const a = await vscode.window.showQuickPick(
      [{ label: 'Default for the target', arch: '' }, ...TARGET_ARCH.map(x => ({ label: x, arch: x }))],
      { placeHolder: `Architecture for ${picked.label} (--target-arch)` });
    if (!a) return null;
    spec = { target: spec.target, arch: a.arch };
  }
  if (extState) await extState.update('omniscript.lastTarget', spec);
  return spec;
}

async function buildSpec(spec) {
  if (!spec) return;
  const opts = specOpts(spec);
  if (!opts) { vscode.window.showWarningMessage(`No such build preset: ${spec.preset}`); return; }
  await runMode({ label: specLabel(spec), opts: () => opts, android: isAndroidSpec(spec) });
}

async function setupTools() {
  const t = await vscode.window.showQuickPick([
    { label: 'Android: install or find the NDK', args: ['--setup', 'android'] },
    { label: 'Android: show status', args: ['--setup', 'android', '--status'] },
    { label: 'Linux: install or find the tools', args: ['--setup', 'linux'] },
    { label: 'Linux: show status', args: ['--setup', 'linux', '--status'] }
  ], { placeHolder: 'Set up the tools a target needs (osengine --setup)' });
  if (!t) return;
  if (t.args.includes('--status') === false) {
    const ok = await vscode.window.showInformationMessage('This runs the engine\'s --setup and may download tools. Licence prompts appear in the terminal.', { modal: true }, 'Run');
    if (ok !== 'Run') return;
  }
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  const wsRoot = folder ? folder.uri.fsPath : process.cwd();
  await startTask('OmniScript ' + t.label, resolveEngine(wsRoot).exe, t.args, cfg().get('engineRoot', '') || wsRoot);
}

// Tasks: every preset is offered, and tasks.json may say { "type": "omniscript", "preset": "..." } or { "target": "android", "arch": "arm64" }.
function taskFor(def, fileArg) {
  const opts = specOpts(def);
  if (!opts) return undefined;
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  const wsRoot = folder ? folder.uri.fsPath : process.cwd();
  const cwd = cfg().get('engineRoot', '') || wsRoot;
  const tc = cfg().get('toolchain', '');
  const q = x => ({ value: x, quoting: vscode.ShellQuoting.Strong });
  const args = [...(tc && !opts.includes('--toolchain') ? ['--toolchain', tc] : []), ...cfg().get('runArgs', []), ...opts, def.file || fileArg || '${file}'];
  return new vscode.Task(def, folder || vscode.TaskScope.Workspace, specLabel(def), 'omniscript',
    new vscode.ShellExecution(q(resolveEngine(wsRoot).exe), args.map(q), { cwd }));
}

const taskProvider = {
  provideTasks() {
    const e = vscode.window.activeTextEditor;
    let fileArg;
    if (e && e.document.languageId === 'omniscript' && e.document.uri.scheme === 'file') {
      const wsRoot = workspaceFolderFor(e.document);
      fileArg = entryFor(e.document.uri.fsPath, e.document.getText(), wsRoot);
    }
    return presets().map(p => taskFor({ type: 'omniscript', preset: p.name }, fileArg)).filter(Boolean);
  },
  resolveTask(task) {
    const d = task.definition;
    if (!d.preset && !d.target && !d.args) return undefined;
    return taskFor(d);
  }
};

// ---------------------------------------------------------------- execution
function stopRunning() {
  for (const e of vscode.tasks.taskExecutions) if (e.task.source === 'omniscript') e.terminate();
}

// Start the built program once the build task succeeds. A failed or stopped build runs nothing.
function runWhenBuilt(build, exe, cwd) {
  const sub = vscode.tasks.onDidEndTaskProcess(async e => {
    if (e.execution !== build) return;
    sub.dispose();
    if (e.exitCode === 0) await startTask(`Run: ${path.basename(exe)}`, exe, [], cwd, undefined, false);
  });
}

function startTask(label, exe, args, cwd, env, clear = true) {
  const q = s => ({ value: s, quoting: vscode.ShellQuoting.Strong });
  const task = new vscode.Task({ type: 'omniscript' }, vscode.TaskScope.Workspace, label, 'omniscript',
    new vscode.ShellExecution(q(exe), args.map(q), { cwd, env }));
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Shared, clear, focus: false, showReuseMessage: false };
  return vscode.tasks.executeTask(task);
}

async function runMode(modeKey) {   // a MODES key, or a mode object { label, opts, android? }
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'omniscript') {
    vscode.window.showWarningMessage('Open an OmniScript (.os) file first.');
    return;
  }
  const doc = editor.document;
  if (doc.uri.scheme !== 'file') { vscode.window.showWarningMessage('Save the file to disk first.'); return; }
  await vscode.workspace.saveAll(false);

  const wsRoot = workspaceFolderFor(doc);
  const cwd = cfg().get('engineRoot', '') || wsRoot;
  const file = doc.uri.fsPath;
  const entry = entryFor(file, doc.getText(), wsRoot);
  let entryText = doc.getText();
  if (!same(entry, file)) { try { entryText = fs.readFileSync(entry, 'utf8'); } catch (e) { /* keep */ } }

  // "Run" on a file whose entry is marked `// @lint-args --target uefi` means: build and boot it.
  const eargs = directives(entryText).args;
  const ti = eargs.indexOf('--target');
  if ((modeKey === 'run' || modeKey === 'buildRun') && ti >= 0 && eargs[ti + 1] === 'uefi') modeKey = 'uefi';
  else if ((modeKey === 'run' || modeKey === 'buildRun') && ti >= 0 && eargs[ti + 1] === 'android') modeKey = 'androidRun';

  const mode = typeof modeKey === 'object' ? modeKey : MODES[modeKey];
  let eng = resolveEngine(wsRoot);
  let toFile = false;
  if (mode.debug) {
    const dbgExe = resolveDebugEngine(wsRoot);
    if (dbgExe) { eng = { exe: dbgExe, found: true }; toFile = true; }
    else {
      const alt = await askForDebugEngine(wsRoot);
      if (!alt) return;
      eng = { exe: alt.exe, found: true };
      toFile = alt.debug;   // release engine: --debug prints nothing extra, so run it in the terminal as a normal run
    }
  } else if (!eng.found) {
    if (!(await engineNotFound(eng))) return;
    eng = resolveEngine(wsRoot);
  }

  const rel = path.relative(cwd, entry);
  const fileArg = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : entry;
  const modeOpts = mode.opts();
  if (mode.android && !(await ensureAndroidTools(eng, cwd, modeOpts))) return;
  const tc = cfg().get('toolchain', '');
  // Build and run: name the output ourselves so we know which file to start (next to the source, like the engine's default).
  const outExe = mode.thenRun
    ? path.join(path.dirname(entry), path.parse(entry).name + (process.platform === 'win32' ? '.exe' : ''))
    : null;
  const args = [...(tc && !modeOpts.includes('--toolchain') ? ['--toolchain', tc] : []), ...cfg().get('runArgs', []), ...modeOpts,
    ...(outExe ? ['-o', outExe] : []), fileArg];

  stopRunning();
  const title = `${mode.label.replace(/^\$\([^)]*\)\s*/, '').replace(/ \(.*\)$/, '')}: ${path.basename(entry)}`;
  if (toFile) {
    // Debug engine: the engine writes the log and prints where it is. A custom folder is passed through.
    const dirArgs = cfg().get('debugLogDir', '') ? ['--log-dir', logDirFor(cwd)] : [];
    await startTask(title, eng.exe, [...dirArgs, ...args], cwd);
  } else {
    const execution = await startTask(title, eng.exe, args.filter(a => a !== '--debug'), cwd, { OMNISCRIPT_ERROR_LOG: errorLogFor(cwd, entry) });
    if (outExe) runWhenBuilt(execution, outExe, cwd);
  }
}

function activate(context) {
  extState = context.workspaceState;
  updateDebugContext();
  for (const key of Object.keys(MODES)) {
    context.subscriptions.push(vscode.commands.registerCommand('omniscript.' + key, () => runMode(key)));
  }
  context.subscriptions.push(vscode.commands.registerCommand('omniscript.stop', stopRunning));
  context.subscriptions.push(
    vscode.commands.registerCommand('omniscript.buildTarget', async () => buildSpec(await pickTarget())),
    vscode.commands.registerCommand('omniscript.buildLastTarget', async () => {
      const last = extState.get('omniscript.lastTarget');
      if (last) await buildSpec(last); else await buildSpec(await pickTarget());
    }),
    vscode.commands.registerCommand('omniscript.setup', setupTools),
    vscode.tasks.registerTaskProvider('omniscript', taskProvider)
  );
  context.subscriptions.push(vscode.commands.registerCommand('omniscript.openLogs', async () => {
    const e = vscode.window.activeTextEditor;
    const ws = e ? workspaceFolderFor(e.document) : ((vscode.workspace.workspaceFolders || [])[0] || {}).uri?.fsPath;
    if (!ws) return;
    const cwd = cfg().get('engineRoot', '') || ws;
    const dir = logDirFor(cwd);
    if (!fs.existsSync(dir)) { vscode.window.showInformationMessage('No logs yet: ' + dir); return; }
    vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('omniscript.pick', async () => {
    const picked = await vscode.window.showQuickPick(
      [...Object.entries(MODES).filter(([, m]) => !m.debug || hasDebugEngine()).map(([key, m]) => ({ label: m.label, key })), { label: '$(globe) Build for target...', key: '__target' }],
      { placeHolder: 'OmniScript: run or build the current file' });
    if (!picked) return;
    if (picked.key === '__target') buildSpec(await pickTarget()); else runMode(picked.key);
  }));

  // Code lens above `function main(` / `function efi_main(`: Run, Run with --debug (UEFI entry: Build and boot).
  const lensEmitter = new vscode.EventEmitter();
  context.subscriptions.push(
    vscode.commands.registerCommand('omniscript.toggleSafetyHints', () => cfg().update('safetyHints', !cfg().get('safetyHints', true),
      vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global)),
    vscode.commands.registerCommand('omniscript.lensRun', async (uri, key) => {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preserveFocus: false });
      runMode(key);
    }),
    vscode.workspace.onDidChangeConfiguration(e => { if (['codeLens', 'codeLensActions', 'safetyHints', 'enginePath', 'debugEnginePath'].some(k => e.affectsConfiguration('omniscript.' + k))) lensEmitter.fire(); }),
    // Re-check on editor switch, so a Debug build made while VS Code is open shows up.
    vscode.window.onDidChangeActiveTextEditor(() => { updateDebugContext(); lensEmitter.fire(); }),
    vscode.languages.registerCodeLensProvider({ language: 'omniscript', scheme: 'file' }, {
      onDidChangeCodeLenses: lensEmitter.event,
      provideCodeLenses(document) {
        if (!cfg().get('codeLens', true)) return [];
        const lenses = [];
        const re = /^\s*(?:(?:public|private|export|extern(?:\s+"[^"]*")?|safe|async|inline|noexcept)\s+)*function\s+(main|efi_main)\s*\(/;
        for (let i = 0; i < document.lineCount; i++) {
          const m = re.exec(document.lineAt(i).text);
          if (!m) continue;
          const range = new vscode.Range(i, 0, i, 0);
          const mk = (title, key) => new vscode.CodeLens(range, { title, command: 'omniscript.lensRun', arguments: [document.uri, key] });
          if (m[1] === 'efi_main') lenses.push(mk('$(vm) Build UEFI and boot', 'uefi'), mk('$(package) Build UEFI only', 'uefiBuild'));
          else {
            const hints = cfg().get('safetyHints', true);
            const all = {
              run: mk('$(play) Run (JIT)', 'run'),
              build: mk('$(package) Build', 'build'),
              buildRun: mk('$(run-all) Build and run', 'buildRun'),
              safety: mk('$(shield) Safety check', 'safety'),
              hints: new vscode.CodeLens(range, { title: `$(lightbulb) Hints: ${hints ? 'on' : 'off'}`, command: 'omniscript.toggleSafetyHints' }),
              runDebug: hasDebugEngine(document) ? mk('$(debug-alt) Run with --debug', 'runDebug') : null,
              androidRun: looksAndroid(document.getText()) ? mk('$(device-mobile) Run on Android', 'androidRun') : null,
              androidBuild: looksAndroid(document.getText()) ? mk('$(device-mobile) Build APK', 'androidBuild') : null,
              dry: mk('$(check) Check (--dry)', 'dry'),
              debug: new vscode.CodeLens(range, { title: '$(debug) Debug', command: 'omniscript.lensDebug', arguments: [document.uri, 'aot'] })
            };
            for (const key of cfg().get('codeLensActions', ['run', 'build', 'buildRun', 'runDebug', 'androidRun', 'safety', 'hints'])) if (all[key]) lenses.push(all[key]);
          }
        }
        return lenses;
      }
    })
  );

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  let seq = 0;
  const refresh = async () => {
    const e = vscode.window.activeTextEditor;
    if (!e || e.document.languageId !== 'omniscript') { item.hide(); return; }
    const mine = ++seq;
    const st = await engineStatus(workspaceFolderFor(e.document));
    if (mine !== seq) return;
    if (!st.res.found) {
      item.text = '$(warning) Osengine: not found';
      item.tooltip = engineLib.searchedMessage(st.res) + '\nClick to select Osengine.exe.';
      item.command = 'omniscript.selectEngine';
    } else {
      item.text = '$(play) ' + st.text;
      item.tooltip = st.res.exe + '\nfound via ' + st.res.source + '\nClick: run / build / debug / UEFI';
      item.command = 'omniscript.pick';
    }
    item.show();
  };
  context.subscriptions.push(
    item,
    vscode.commands.registerCommand('omniscript.selectEngine', async () => { if (await selectEngine()) refresh(); }),
    vscode.window.onDidChangeActiveTextEditor(refresh),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('omniscript.enginePath') || e.affectsConfiguration('omniscript.debugEnginePath')) refresh();
    })
  );
  refresh();

  // Debugger (client/debug.js): lldb-dap on a `-g` native build.
  require('./sidebar').activate(context, { resolveEngine, engineNotFound, startTask });
  require('./feedback').activate(context);
  require('./templates').activate(context);
  require('./lenses').activate(context, { entryFor, workspaceFolderFor });
  require('./debug').activate(context, { cfg, resolveEngine, engineNotFound, entryFor, workspaceFolderFor, channel });
}

module.exports = { activate };