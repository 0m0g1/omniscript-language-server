// client/debug.js
// OmniScript debugger. Builds the program natively with `Osengine -g --make -o <temp>.exe <entry>` and debugs that exe with the
// toolchain's lldb-dap (found next to Osengine.exe in toolchain/bin). "JIT" mode is NOT in-process JIT debugging: it debugs the
// same native build (plan B2), so behaviour that exists only under `--execute` (JIT shims, build cache, --watch) cannot be debugged.
// Activated from run.js: require('./debug').activate(context, helpers).
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const DAP_NAMES = IS_WIN ? ['lldb-dap.exe'] : ['lldb-dap'];
const TYPE = 'omniscript';
const BUILD_DIR = path.join(os.tmpdir(), 'omniscript-debug');
const cfg = () => vscode.workspace.getConfiguration('omniscript');

let H = null;                 // helpers from run.js
const sessions = new Map();   // built exe -> { dap }

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

function dapIn(dir) {
  for (const n of DAP_NAMES) {
    const p = path.join(dir, n);
    if (isFile(p)) return p;
  }
  return null;
}

// omniscript.debuggerPath -> <engine dir>/toolchain/bin -> omniscript.toolchain / $OMNISCRIPT_TOOLCHAIN -> <root>/dependencies/toolchain/llvm-mingw/bin -> PATH
function findLldbDap(eng, wsRoot) {
  const tried = [];
  const look = dir => { if (!dir) return null; tried.push(dir); return dapIn(dir); };
  const setting = cfg().get('debuggerPath', '');
  if (setting) {
    const p = path.isAbsolute(setting) ? setting : path.resolve(wsRoot, setting);
    if (isFile(p)) return { exe: p, tried };
    const q = look(p);
    if (q) return { exe: q, tried };
  }
  const dirs = [];
  if (path.isAbsolute(eng.exe)) {
    const d = path.dirname(eng.exe);
    dirs.push(path.join(d, 'toolchain', 'bin'), path.join(d, 'toolchain'));
  }
  for (const tc of [cfg().get('toolchain', ''), process.env.OMNISCRIPT_TOOLCHAIN]) {
    if (tc) dirs.push(path.join(path.resolve(wsRoot, tc), 'bin'), path.resolve(wsRoot, tc));
  }
  if (eng.root) dirs.push(path.join(eng.root, 'dependencies', 'toolchain', 'llvm-mingw', 'bin'));
  for (const d of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) if (d) dirs.push(d.replace(/^"|"$/g, ''));
  for (const d of dirs) {
    const q = look(d);
    if (q) return { exe: q, tried };
  }
  return { exe: null, tried };
}

function withPathPrefix(dir) {
  const env = { ...process.env };
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  env[key] = dir + path.delimiter + (env[key] || '');
  return env;
}

function cleanOld() {
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const n of fs.readdirSync(BUILD_DIR)) {
      const p = path.join(BUILD_DIR, n);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch (e) { /* in use */ }
    }
  } catch (e) { /* no folder yet */ }
}

// -> { ok, exe }. Output of the engine goes to the OmniScript output channel.
function buildExe(eng, cwd, entry, extra) {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const base = path.basename(entry).replace(/\.os$/i, '').replace(/[^\w.-]/g, '_');
  const exe = path.join(BUILD_DIR, `${base}.${Date.now()}${IS_WIN ? '.exe' : ''}`);
  const rel = path.relative(cwd, entry);
  const fileArg = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : entry;
  const tc = cfg().get('toolchain', '');
  const args = [
    ...(tc ? ['--toolchain', tc] : []),
    ...cfg().get('runArgs', []).filter(a => a !== '--debug' && a !== '-d'),
    '-g', '--make', '-o', exe,
    ...extra,
    fileArg
  ];
  const ch = H.channel;
  ch.appendLine(`> ${eng.exe} ${args.join(' ')}`);
  ch.show(true);
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Building ${path.basename(entry)} with debug info...` }, () =>
    new Promise(resolve => {
      const p = spawn(eng.exe, args, { cwd, windowsHide: true, env: { ...process.env, OMNISCRIPT_NO_ERROR_LOG: '1' } });
      const onData = d => ch.append(d.toString('utf8'));
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.on('error', e => { ch.appendLine(`Could not start the engine: ${e.message}`); resolve({ ok: false, exe }); });
      p.on('close', code => {
        const ok = code === 0 && isFile(exe);
        if (!ok) ch.appendLine(`Build failed (exit ${code}).`);
        resolve({ ok, exe });
      });
    }));
}

// lldb type summaries (no Python): Str.String shows its text, length and capacity in the Variables panel.
// The pattern also matches the unqualified LLVM name. Switch off with "summaries": false in the launch configuration.
const SUMMARIES = [
  'type summary add -x "^(Str\\.)?String$" -s "${var.data%s} (len=${var.len}, cap=${var.cap})"'
];

const provider = {
  provideDebugConfigurations() {
    return [{ type: TYPE, request: 'launch', name: 'OmniScript: Debug current file', program: '${file}', mode: 'aot', args: [], stopOnEntry: false }];
  },

  resolveDebugConfiguration(folder, config) {
    if (!config.type && !config.request && !config.name) {   // F5 without a launch.json
      const e = vscode.window.activeTextEditor;
      if (!e || e.document.languageId !== 'omniscript') {
        vscode.window.showInformationMessage('Open an OmniScript (.os) file to debug it.');
        return undefined;
      }
      config = { type: TYPE, request: 'launch', name: 'OmniScript: Debug', program: '${file}', mode: 'aot' };
    }
    if ((config.request || 'launch') !== 'launch') {
      vscode.window.showErrorMessage('OmniScript debugging supports only "launch" configurations.');
      return undefined;
    }
    config.request = 'launch';
    if (!config.program) config.program = '${file}';
    config.mode = config.mode === 'jit' ? 'jit' : 'aot';
    return config;
  },

  async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
    const src = config.program;
    const wsRoot = folder ? folder.uri.fsPath
      : ((vscode.workspace.workspaceFolders || [])[0] || {}).uri ? vscode.workspace.workspaceFolders[0].uri.fsPath : path.dirname(src);
    const cwd = cfg().get('engineRoot', '') || wsRoot;

    let eng = H.resolveEngine(wsRoot);
    if (!eng.found) {
      if (!(await H.engineNotFound(eng))) return undefined;
      eng = H.resolveEngine(wsRoot);
    }
    const dap = findLldbDap(eng, wsRoot);
    if (!dap.exe) {
      vscode.window.showErrorMessage('lldb-dap was not found. Looked in: ' + dap.tried.join('; ') +
        '. Set "omniscript.debuggerPath" to lldb-dap(.exe), or use an engine with toolchain/bin next to it.');
      return undefined;
    }

    let exe = src;
    if (/\.os$/i.test(src)) {   // source file: build it (anything else is taken as a ready-made executable)
      if (!isFile(src)) { vscode.window.showErrorMessage(`File not found: ${src}`); return undefined; }
      await vscode.workspace.saveAll(false);
      let text = '';
      try { text = fs.readFileSync(src, 'utf8'); } catch (e) { /* entryFor copes */ }
      const entry = H.entryFor(src, text, wsRoot);
      const b = await buildExe(eng, cwd, entry, Array.isArray(config.engineArgs) ? config.engineArgs : []);
      if (!b.ok) {
        vscode.window.showErrorMessage('Debug build failed. See the OmniScript output panel.');
        return undefined;
      }
      exe = b.exe;
    } else if (!isFile(exe)) {
      vscode.window.showErrorMessage(`Program not found: ${exe}`);
      return undefined;
    }
    sessions.set(exe, { dap: dap.exe, temp: exe !== src && exe.startsWith(BUILD_DIR) });

    const env = config.env && typeof config.env === 'object' ? Object.entries(config.env).map(([k, v]) => `${k}=${v}`) : undefined;
    const initCommands = [
      ...(config.summaries === false ? [] : SUMMARIES),
      ...(config.stopOnEntry ? ['breakpoint set --name main --one-shot true'] : []),
      ...(config.initCommands || [])
    ];
    const out = {
      type: TYPE,
      request: 'launch',
      name: config.name || 'OmniScript: Debug',
      program: exe,
      args: config.args || [],
      cwd: config.cwd || cwd,
      stopOnEntry: false,   // lldb-dap would stop in the CRT start-up code; stopOnEntry above breaks at main instead
      console: config.console || 'internalConsole',
      initCommands
    };
    if (env) out.env = env;
    if (config.sourceMap) out.sourceMap = config.sourceMap;
    return out;
  }
};

const factory = {
  createDebugAdapterDescriptor(session) {
    const info = sessions.get(session.configuration.program);
    let dap = info && info.dap;
    if (!dap) {
      const wsRoot = ((vscode.workspace.workspaceFolders || [])[0] || {}).uri ? vscode.workspace.workspaceFolders[0].uri.fsPath : process.cwd();
      dap = findLldbDap(H.resolveEngine(wsRoot), wsRoot).exe;
    }
    if (!dap) throw new Error('lldb-dap was not found (set omniscript.debuggerPath).');
    return new vscode.DebugAdapterExecutable(dap, [], { env: withPathPrefix(path.dirname(dap)) });
  }
};

async function startDebug(mode, uri) {
  let doc;
  if (uri) doc = await vscode.workspace.openTextDocument(uri);
  else {
    const e = vscode.window.activeTextEditor;
    doc = e && e.document;
  }
  if (!doc || doc.languageId !== 'omniscript') { vscode.window.showWarningMessage('Open an OmniScript (.os) file first.'); return; }
  if (doc.uri.scheme !== 'file') { vscode.window.showWarningMessage('Save the file to disk first.'); return; }
  if (uri) await vscode.window.showTextDocument(doc, { preserveFocus: false });
  await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(doc.uri), {
    type: TYPE, request: 'launch', name: mode === 'jit' ? 'OmniScript: Debug (JIT, native build)' : 'OmniScript: Debug (AOT)', program: doc.uri.fsPath, mode
  });
}

function activate(context, helpers) {
  H = helpers;
  cleanOld();
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(TYPE, provider),
    vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, factory),
    vscode.commands.registerCommand('omniscript.debugAot', uri => startDebug('aot', uri instanceof vscode.Uri ? uri : undefined)),
    vscode.commands.registerCommand('omniscript.debugJit', uri => startDebug('jit', uri instanceof vscode.Uri ? uri : undefined)),
    vscode.commands.registerCommand('omniscript.lensDebug', (uri, mode) => startDebug(mode === 'jit' ? 'jit' : 'aot', uri)),
    vscode.debug.onDidTerminateDebugSession(s => {
      const exe = s.configuration && s.configuration.program;
      const info = exe && sessions.get(exe);
      if (!info) return;
      sessions.delete(exe);
      if (info.temp) setTimeout(() => { try { fs.unlinkSync(exe); } catch (e) { /* cleanOld gets it later */ } }, 1500);
    })
  );
}

module.exports = { activate, findLldbDap };