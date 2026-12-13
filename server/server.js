// server/server.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');
const {
  createConnection,
  TextDocuments,
  TextDocumentSyncKind,
  ProposedFeatures,
  ResponseError,
  SemanticTokensBuilder,
  TextEdit,
  Range
} = require('vscode-languageserver/node');
const { TextDocument } = require('vscode-languageserver-textdocument');
const analysis = require('./analysis');
const diagjson = require('./diagjson');
const stdlib = require('./stdlib');
const engineLib = require('../shared/engine');   // shared/engine.js: one engine lookup for server + client

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

const SEM_TYPES = ['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'function', 'method'];
const SEM_MODS = ['declaration', 'readonly'];
let workspaceRoot = process.cwd();
let hasConfigCapability = false;
const defaults = {
  enginePath: '',          // '' = auto-detect (bin/Release-*/Osengine.exe above the workspace, then PATH)
  engineRoot: '',          // working dir for the engine; '' = workspace folder
  lint: 'onSave',          // 'onSave' | 'off'
  stdlibRoot: 'standard/1/std.os',
  autoEntry: true,         // lint a fragment through the single sibling file that includes it
  engineArgs: [],          // extra args for every --dry run, e.g. ["--target", "uefi"]
  engineTimeoutMs: 15000,
  autoImportOnType: true,  // typing `Console.log(` adds the import by itself
  semanticTokens: true,    // colour identifiers by what they resolve to (fixes regex misfires)
  safetyHints: true,       // safety warnings and suggestions outside `safe` (engine: --safety-warnings)
  diagJson: true,          // read compiler diagnostics from `--diag-json` (falls back to the text parser)
  formatGenerics: 'keep',  // `Osengine --format --generics`: 'keep' | 'leading' | 'trailing'
  formatSemicolons: 'keep', // `--semicolons`: 'keep' | 'add' (appends a missing `;` to simple statements)
  formatUseParser: true,   // false = pass --no-parser (layout-only formatting)
  autoImport: true         // completing `Console.` / `Console` adds `module Console = import "...";` when missing
};
let settings = { ...defaults };

// Per-document state: local (instant) and engine (on save) diagnostics are merged.
const localDiags = new Map();
const engineDiags = new Map();
const runTokens = new Map();
let warnedMissingEngine = false;
let hintsUnsupported = false;  // the engine predates --safety-warnings
let jsonUnsupported = false;   // the engine on disk predates --diag-json: use the text parser

// ------------------------------------------------------------ init / config
connection.onInitialize(params => {
  hasConfigCapability = !!(params.capabilities.workspace && params.capabilities.workspace.configuration);
  const folder = params.workspaceFolders && params.workspaceFolders[0];
  if (folder) workspaceRoot = fileURLToPath(folder.uri);
  else if (params.rootUri) workspaceRoot = fileURLToPath(params.rootUri);
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      hoverProvider: true,
      documentFormattingProvider: true,
      documentSymbolProvider: true,
      definitionProvider: true,
      implementationProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      renameProvider: { prepareProvider: true },
      workspaceSymbolProvider: true,
      semanticTokensProvider: { legend: { tokenTypes: SEM_TYPES, tokenModifiers: SEM_MODS }, full: true },
      signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [','] },
      codeActionProvider: { codeActionKinds: ['quickfix'] },
      documentLinkProvider: { resolveProvider: false },
      completionProvider: { resolveProvider: false, triggerCharacters: ['.'] }
    }
  };
});

async function refreshSettings() {
  if (!hasConfigCapability) return;
  try {
    const cfg = await connection.workspace.getConfiguration('omniscript');
    settings = { ...defaults, ...(cfg || {}) };
  } catch (e) { /* keep defaults */ }
}
connection.onDidChangeConfiguration(async () => {
  warnedMissingEngine = false;
  jsonUnsupported = false;
  hintsUnsupported = false;
  await refreshSettings();
  documents.all().forEach(runLocal);
  documents.all().forEach(runEngine);
  loadStdlib();
});

// ------------------------------------------------------------ locating the engine
// All lookup logic lives in shared/engine.js (setting -> $OSENGINE_PATH -> $OMNISCRIPT_HOME... -> bin/Release-* -> PATH).
// Returns { exe, root, found, source, notes }; root is the engine's repo folder (where standard/ lives).
let engineCache = null;   // found results are cached briefly; a miss is retried every call so installing the engine just works
function resolveEngine() {
  const key = settings.enginePath + '|' + workspaceRoot;
  const now = Date.now();
  if (engineCache && engineCache.key === key && now - engineCache.at < 10000) {
    try { if (fs.statSync(engineCache.res.exe).isFile()) return engineCache.res; } catch (e) { /* moved: look again */ }
  }
  const res = engineLib.resolveEngine({ setting: settings.enginePath, workspaceRoot });
  engineCache = res.found ? { key, at: now, res } : null;
  logEngineOnce(res);
  return res;
}

// Logs "engine: <exe> (<source>) <version>" whenever the resolved engine changes; also what `omniscript/engineInfo` returns.
let lastLogged = '';
async function engineInfo() {
  const res = resolveEngine();
  const info = res.found ? await engineLib.engineVersion(res.exe, settings.engineRoot || res.root) : { version: '', debug: false };
  return {
    exe: res.exe, root: res.root, found: res.found, source: res.source, notes: res.notes,
    version: info.version, debug: info.debug,
    status: engineLib.statusText(res, info), searched: res.found ? '' : engineLib.searchedMessage(res)
  };
}
function logEngineOnce(res) {
  const sig = res.found ? res.exe : 'none';
  if (sig === lastLogged) return;
  lastLogged = sig;
  if (!res.found) { connection.console.warn('engine: not found. ' + engineLib.searchedMessage(res)); return; }
  connection.console.log(`engine: ${res.exe} (${res.source}), root ${res.root}`);
  engineLib.engineVersion(res.exe, settings.engineRoot || res.root).then(i => {
    connection.console.log(`engine: ${engineLib.statusText(res, i)}`);
    connection.sendNotification('omniscript/engineChanged', { exe: res.exe, source: res.source, version: i.version, debug: i.debug, status: engineLib.statusText(res, i) });
  });
}
connection.onRequest('omniscript/engineInfo', () => engineInfo());

// ------------------------------------------------------------ entry files (include fragments)
// A file like uefi.os is only meaningful as part of main.os (textual include, order matters),
// so compile the entry file and show only the errors that belong to the open file.
const sameFile = (a, b) => {
  const n = x => (process.platform === 'win32' ? path.resolve(x).toLowerCase() : path.resolve(x));
  return n(a) === n(b);
};
const fileInfo = new Map(); // path -> { mtime, text, includes }

function readInfo(file) {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = fileInfo.get(file);
    if (hit && hit.mtime === mtime) return hit;
    const text = fs.readFileSync(file, 'utf8');
    const info = { mtime, text, includes: analysis.includePaths(text) };
    fileInfo.set(file, info);
    return info;
  } catch (e) { return null; }
}

// Mirrors the engine (ModuleResolver.cpp PathSource + ModuleAndImportStatements.cpp resolveSourcePath):
//   1. cwd-relative  2. importer's dir, then each ancestor  3. std/ and standard/ under the toolchain root
// and "x" also tries "x.os" (extension-less imports).
function latestEdition(root) {
  try {
    const ds = fs.readdirSync(path.join(root, 'standard')).filter(n => /^\d+$/.test(n));
    ds.sort((a, b) => b - a);
    return ds[0] || '1';
  } catch (e) { return '1'; }
}

function resolveFile(p, fromFile) {
  const exts = path.extname(p) ? [''] : ['', '.os'];
  const cands = [];
  if (path.isAbsolute(p)) {
    cands.push(p);
  } else {
    const cwd = settings.engineRoot || workspaceRoot;
    cands.push(path.resolve(cwd, p));
    if (workspaceRoot !== cwd) cands.push(path.resolve(workspaceRoot, p));
    let dir = path.dirname(fromFile);
    for (let i = 0; i < 12; i++) {
      cands.push(path.resolve(dir, p));
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    const m = /^(std|standard)[\\/](.*)$/.exec(p);
    if (m) {
      const root = resolveEngine().root;
      if (m[1] === 'standard') cands.push(path.join(root, 'standard', m[2]));
      cands.push(path.join(root, 'standard', latestEdition(root), m[2]));
    }
  }
  for (const c of cands) {
    for (const e of exts) {
      try { if (fs.statSync(c + e).isFile()) return c + e; } catch (_) { /* next */ }
    }
  }
  return null;
}

// Files that `include` this one: in its own folder, else the nearest folder above that has one
// (emu.os includes emu/core_gb.os), no higher than the workspace.
function findIncluders(file) {
  let dir = path.dirname(file);
  for (let up = 0; up < 5; up++) {
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /\.os$/i.test(n)); } catch (e) { break; }
    const out = [];
    for (const n of names) {
      const other = path.join(dir, n);
      if (sameFile(other, file)) continue;
      const info = readInfo(other);
      if (!info) continue;
      if (info.includes.some(inc => { const r = resolveFile(inc, other); return r && sameFile(r, file); })) out.push(other);
    }
    if (out.length) return out;
    if (workspaceRoot && sameFile(dir, workspaceRoot)) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

// Returns { entry, via } where entry is the file to hand to the engine.
function findEntry(docPath, docText) {
  const d = analysis.directives(docText);
  if (d.entry) {
    const r = resolveFile(d.entry, docPath);
    if (r) return { entry: r, via: 'directive' };
  }
  if (settings.autoEntry === false) return { entry: docPath, via: 'self' };
  let cur = docPath;
  const seen = [docPath];
  for (let depth = 0; depth < 4; depth++) {
    const inc = findIncluders(cur);   // exactly one includer = unambiguous parent
    if (inc.length !== 1 || seen.some(s => sameFile(s, inc[0]))) break;
    cur = inc[0];
    seen.push(cur);
  }
  return { entry: cur, via: sameFile(cur, docPath) ? 'self' : 'auto' };
}

// ------------------------------------------------------------ stdlib index
let stdIndex = null;

function loadStdlib() {
  const eng = resolveEngine();
  const engine = eng.exe;
  const run = args => new Promise(resolve => {
    execFile(engine, args, { cwd: settings.engineRoot || eng.root, timeout: 60000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, out: `${stdout}\n${stderr}` }));
  });
  // `-o -` should print to stdout; fall back to the default output if that yields nothing.
  return (async () => {
    let r = await run(['--doc-list', settings.stdlibRoot, '-o', '-']);
    let idx = r.err && r.err.code === 'ENOENT' ? null : stdlib.parseDocList(r.out);
    if (!idx || !idx.count) {
      if (r.err && r.err.code === 'ENOENT') return;
      r = await run(['--doc-list', settings.stdlibRoot]);
      idx = stdlib.parseDocList(r.out);
    }
    if (idx && idx.count) {
      stdIndex = idx;
      connection.console.log(`OmniScript stdlib index: ${idx.count} items in ${idx.sections.length} modules (engine: ${engine})`);
    } else {
      connection.console.warn(`OmniScript stdlib index is empty (engine: ${engine}, cwd: ${settings.engineRoot || eng.root}). Output was:\n` + r.out.slice(0, 500));
    }
  })();
}

connection.onInitialized(async () => {
  await refreshSettings();
  loadStdlib();
});

// ------------------------------------------------------------ diagnostics
function publish(doc) {
  const eng = engineDiags.get(doc.uri) || [];
  const engLines = new Set(eng.map(d => d.range.start.line));
  // The compiler is authoritative: drop a local finding when it reported on the same line.
  const local = (localDiags.get(doc.uri) || []).filter(d => !engLines.has(d.range.start.line));
  const merged = [...local, ...eng];
  connection.sendDiagnostics({ uri: doc.uri, diagnostics: merged });
}

function runLocal(doc) {
  const text = doc.getText();
  const diags = analysis.localDiagnostics(text).filter(p => settings.safetyHints !== false || !p.hint).map(p => ({
    severity: p.severity,
    range: { start: doc.positionAt(p.start), end: doc.positionAt(p.end) },
    message: p.message,
    code: p.code,
    source: 'omniscript'
  }));
  localDiags.set(doc.uri, diags);
  publish(doc);
}

function runEngine(doc) {
  if (settings.lint === 'off' || !doc.uri.startsWith('file:')) return;
  const token = (runTokens.get(doc.uri) || 0) + 1;
  runTokens.set(doc.uri, token);

  const docPath = fileURLToPath(doc.uri);
  const eng = resolveEngine();
  const engine = eng.exe;
  // Paths in the engine resolve from the launch dir, so run from the same folder you'd run it from.
  const cwd = settings.engineRoot || workspaceRoot;
  const { entry, via } = findEntry(docPath, doc.getText());
  const viaEntry = !sameFile(entry, docPath);
  const rel = path.relative(cwd, entry);
  const arg = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : entry;
  // @lint-args come from the file being compiled (the entry, or this file itself)
  const entryText = viaEntry ? (readInfo(entry) || { text: '' }).text : doc.getText();
  const extraArgs = [...(settings.engineArgs || []), ...analysis.directives(entryText).args];
  if (viaEntry) connection.console.log(`lint ${path.basename(docPath)} via ${path.relative(cwd, entry)} (${via}) ${extraArgs.join(' ')}`);

  // --dry prints "Output written to ..." and --target uefi defaults the output to
  // <folder>/esp/EFI/BOOT/BOOTX64.EFI. Send it to a temp file so linting can never
  // overwrite a real build. Options must precede the source file (everything after it goes to the script), and --dry goes last so
  // a `--target uefi` in extraArgs (which selects AOT) cannot override it. An explicit -o in extraArgs still wins.
  const lintOut = path.join(os.tmpdir(), 'omniscript-lint', path.basename(entry).replace(/[^\w.-]/g, '_') + '.out');
  try { fs.mkdirSync(path.dirname(lintOut), { recursive: true }); } catch (e) { /* ignore */ }

  const useJson = settings.diagJson !== false && !jsonUnsupported;
  const useHints = useJson && settings.safetyHints !== false && !hintsUnsupported;
  execFile(engine, ['-o', lintOut, ...extraArgs, ...(useHints ? ['--safety-warnings'] : []), ...(useJson ? ['--diag-json'] : []), '--dry', arg],
    { cwd, timeout: settings.engineTimeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, OMNISCRIPT_NO_ERROR_LOG: '1' } },   // lint must not append to omniscript_errors.log on every save
    (err, stdout, stderr) => {
      if (runTokens.get(doc.uri) !== token) return; // stale run
      if (err && err.code === 'ENOENT') {
        if (!warnedMissingEngine) {
          warnedMissingEngine = true;
          connection.window.showWarningMessage(
            `OmniScript engine not found${eng.found ? ' at ' + engine : ''}. ` +
            (eng.found ? 'Check "omniscript.enginePath".' : engineLib.searchedMessage(eng)));
        }
        return;
      }
      const output = `${stdout}\n${stderr}`;
      if (useHints && /Unknown option '--safety-warnings'/.test(output)) {   // older engine build: plain check
        hintsUnsupported = true;
        connection.console.log('engine has no --safety-warnings yet; showing normal diagnostics only');
        runEngine(doc);
        return;
      }
      if (useJson && /Unknown option '--diag-json'/.test(output)) {   // older engine build: retry with the text parser
        jsonUnsupported = true;
        connection.console.log('engine has no --diag-json yet; using the text parser');
        runEngine(doc);
        return;
      }
      const textOpts = {
        docPath, cwd, onlyThisFile: viaEntry, lineAt: n => doc.getText({ start: { line: n, character: 0 }, end: { line: n + 1, character: 0 } }).replace(/\r?\n$/, '')
      };
      let converted;
      if (useJson) {
        // JSON lines carry every span; whatever is not JSON (argument errors, crashes) still goes through the text parser.
        const sp = diagjson.split(output);
        const fromJson = diagjson.toDiagnostics(sp.objects, { docPath, cwd, onlyThisFile: viaEntry });
        const fromText = sp.rest.trim() ? analysis.engineToDiagnostics(analysis.parseEngineOutput(sp.rest), textOpts) : [];
        converted = [...fromJson, ...fromText];
      } else {
        converted = analysis.engineToDiagnostics(analysis.parseEngineOutput(output), textOpts);
      }
      // PROVISIONAL (`safe` design not committed): inside a `safe` region, narrowing / literal-wrap warnings are errors.
      const safeAt = analysis.safeRegions(doc.getText());
      const inSafe = d => safeAt.some(r => { const o = doc.offsetAt({ line: d.line, character: d.startCol }); return o >= r.start && o < r.end; });
      engineDiags.set(doc.uri, converted.map(d => {
        const upgrade = d.severity === 2 && safeAt.length && /does not fit|Implicit narrowing|Constant expression evaluates/.test(d.message) && inSafe(d);
        const diag = {
          severity: upgrade ? 1 : d.severity,
          range: { start: { line: d.line, character: d.startCol }, end: { line: d.endLine != null ? d.endLine : d.line, character: d.endCol } },
          message: d.message,
          source: 'omniscript (engine)'
        };
        if (d.related && d.related.length) diag.relatedInformation = d.related.map(r => ({ location: { uri: r.uri, range: r.range }, message: r.message }));
        if (d.fixes && d.fixes.length) diag.data = { fixes: d.fixes };
        return diag;
      }));
      publish(doc);
    });
}

documents.onDidOpen(e => { prevText.set(e.document.uri, e.document.getText()); runLocal(e.document); runEngine(e.document); });
// Auto-import on typing: when `(` is typed right after `Alias.member` and Alias is an unimported library module.
const prevText = new Map();
function autoImportOnType(doc) {
  const text = doc.getText();
  const prev = prevText.get(doc.uri);
  prevText.set(doc.uri, text);
  if (settings.autoImport === false || settings.autoImportOnType === false) return;
  if (!stdIndex || prev == null || text.length !== prev.length + 1 || !doc.uri.startsWith('file:')) return;
  let i = 0;
  while (i < prev.length && prev[i] === text[i]) i++;
  if (text[i] !== '(') return;
  const m = /([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(text.slice(Math.max(0, i - 80), i));
  if (!m) return;
  const docPath = fileURLToPath(doc.uri);
  if (analysis.analyze(text).decls.some(d => d.name === m[1])) return; // a local/param/type of that name wins
  const cand = stdlib.importCandidates(stdIndex, knownImports(docPath, text)).find(c => c.alias === m[1]);
  if (!cand) return;
  const members = stdlib.freeItems(stdlib.sectionsForPath(stdIndex, cand.path, cand.alias));
  if (!members.some(it => it.name === m[2])) return;
  const edit = importEdit(doc, docPath, cand); // null for fragments: use the quick-fix there
  if (!edit) return;
  connection.workspace.applyEdit({
    label: `Import ${cand.alias}`,
    edit: { documentChanges: [{ textDocument: { uri: doc.uri, version: doc.version }, edits: [edit] }] }
  }).catch(() => { /* stale version: the user kept typing; the quick-fix is still there */ });
}

documents.onDidChangeContent(e => {
  runLocal(e.document);
  autoImportOnType(e.document);
  // Engine diagnostics refer to the saved text; drop them once the buffer changes
  // so stale squiggles don't sit on the wrong lines.
  if (engineDiags.get(e.document.uri)?.length) { engineDiags.set(e.document.uri, []); publish(e.document); }
});
documents.onDidSave(e => {
  runEngine(e.document);
  // Saving an entry file (e.g. main.os) can change the errors of fragments open in other tabs.
  const saved = fileURLToPath(e.document.uri);
  for (const d of documents.all()) {
    if (d.uri === e.document.uri || !d.uri.startsWith('file:')) continue;
    const dp = fileURLToPath(d.uri);
    const ent = findEntry(dp, d.getText()).entry;
    if (!sameFile(ent, dp) && sameFile(ent, saved)) runEngine(d);
  }
});
documents.onDidClose(e => {
  prevText.delete(e.document.uri);
  for (const m of [localDiags, engineDiags, runTokens]) m.delete(e.document.uri);
  connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

// ------------------------------------------------------------ symbols
const SK = { function: 12, struct: 23, class: 5, enum: 10, module: 2, variable: 13, constant: 14 };

function symbolsOf(doc) {
  return analysis.findSymbols(doc.getText());
}

connection.onDocumentSymbol(({ textDocument }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return [];
  return symbolsOf(doc).map(s => {
    const range = { start: doc.positionAt(s.start), end: doc.positionAt(s.end) };
    return { name: s.name, kind: SK[s.kind], range, selectionRange: range };
  });
});

function wordAt(doc, position) {
  const text = doc.getText();
  const off = doc.offsetAt(position);
  let s = off, e = off;
  while (s > 0 && /[A-Za-z0-9_]/.test(text[s - 1])) s--;
  while (e < text.length && /[A-Za-z0-9_]/.test(text[e])) e++;
  return s === e ? null : text.slice(s, e);
}

// ------------------------------------------------------------ go to definition
function rangeIn(text, start, end) {
  const d = TextDocument.create('file:///x', 'omniscript', 0, text);
  return { start: d.positionAt(start), end: d.positionAt(end) };
}
function textOf(file) {
  const open = documents.all().find(d => d.uri.startsWith('file:') && sameFile(fileURLToPath(d.uri), file));
  if (open) return open.getText();
  const info = readInfo(file);
  return info ? info.text : null;
}
function locOf(file, text, d) {
  return { uri: pathToFileURL(file).toString(), range: rangeIn(text, d.start, d.end) };
}
// Files whose declarations are visible from `docPath`: itself, its includes (transitively),
// and, for a fragment, its entry file and that file's includes (a fragment sees what main.os included before it).
function visibleFiles(docPath, docText) {
  const out = [];
  const seen = new Set();
  const walk = (file, depth) => {
    const key = path.resolve(file).toLowerCase();
    if (seen.has(key) || depth > 6) return;
    seen.add(key);
    out.push(file);
    const text = sameFile(file, docPath) ? docText : textOf(file);
    if (text == null) return;
    for (const inc of analysis.includePaths(text)) {
      const r = resolveFile(inc, file);
      if (r) walk(r, depth + 1);
    }
  };
  walk(docPath, 0);
  const entry = findEntry(docPath, docText).entry;
  if (!sameFile(entry, docPath)) walk(entry, 0);
  return out;
}

// Declarations a resolved token refers to: [{ file, text, d }] (d = null means "the file itself").
// Order: imports/externals -> declarations in this file -> the include graph of this file and its entry.
function declsFor(docPath, text, res) {
  const out = [];
  for (const ex of res.externals) {
    const file = resolveFile(ex.path, docPath);
    if (!file) continue;
    const t = textOf(file);
    if (t == null) continue;
    if (!ex.name) { out.push({ file, text: t, d: null }); continue; }
    const hits = analysis.globalDecls(t, ex.name);
    if (hits.length) hits.forEach(d => out.push({ file, text: t, d }));
    else out.push({ file, text: t, d: null });
  }
  if (out.length) return out;
  if (res.targets.length) return res.targets.map(d => ({ file: docPath, text, d }));
  // 3. not in this file: the include graph. With a known receiver type only members of that type count;
  //    if nothing matches, fall back to any member of that name (also in this file).
  const files = visibleFiles(docPath, text);
  // Members of a type from an imported module (`module R = import ...`; `r.range()`): follow imports two levels deep.
  if (res.member) {
    let layer = files.slice();
    for (let depth = 0; depth < 2; depth++) {
      const next = [];
      for (const f of layer) {
        const ft = sameFile(f, docPath) ? text : textOf(f);
        if (ft == null || !ft.includes('import')) continue;
        const imp = stdlib.documentImports(ft);
        for (const p of [...imp.aliases.values(), ...imp.flat]) {
          const r = resolveFile(p, f);
          if (r && !files.some(x => sameFile(x, r)) && !next.some(x => sameFile(x, r))) next.push(r);
        }
      }
      files.push(...next);
      layer = next;
    }
  }
  const scan = strict => {
    const found = [];
    for (const file of files) {
      const self = sameFile(file, docPath);
      if (self && strict) continue;
      const t = self ? text : textOf(file);
      if (t == null) continue;
      let hits = analysis.globalDecls(t, res.name).filter(h => res.member ? h.member : !h.member);
      if (strict && res.types && res.types.length) hits = hits.filter(h => res.types.includes(h.container));
      if (res.hookTarget) hits = hits.filter(h => h.hook && h.hookTarget === res.hookTarget);
      if (res.arity != null && hits.some(h => h.arity === res.arity)) hits = hits.filter(h => h.arity === res.arity);
      hits.forEach(d => found.push({ file, text: t, d }));
      if (found.length && !res.member) break;
    }
    return found;
  };
  let found = scan(true);
  if (!found.length && res.types && res.types.length) found = scan(false);
  return found;
}

const TOP = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

connection.onDefinition(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc || !doc.uri.startsWith('file:')) return null;
  const docPath = fileURLToPath(doc.uri);
  const text = doc.getText();
  const res = analysis.definitionAt(text, doc.offsetAt(position));
  if (!res) return null;
  const out = declsFor(docPath, text, res).map(f => {
    const uri = sameFile(f.file, docPath) ? doc.uri : pathToFileURL(f.file).toString();
    if (!f.d) return { uri, range: TOP };
    if (uri === doc.uri) return { uri, range: { start: doc.positionAt(f.d.start), end: doc.positionAt(f.d.end) } };
    return locOf(f.file, f.text, f.d);
  });
  return out.length ? out : null;
});

// ------------------------------------------------------------ ctrl+click on paths
// Any string literal that looks like an OmniScript file path (import/include/from "x.os")
// becomes a link. The engine resolves paths from its launch dir, so try that first,
// then the workspace, then the folder of the current file.
connection.onDocumentLinks(({ textDocument }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc || !doc.uri.startsWith('file:')) return [];
  const docPath = fileURLToPath(doc.uri);
  const code = analysis.lex(doc.getText()).tokens.filter(t => t.kind !== 'comment');
  const links = [];
  for (let k = 1; k < code.length; k++) {
    const t = code[k];
    const prev = code[k - 1];
    if (t.kind !== 'string' || prev.kind !== 'ident' || !['import', 'include', 'from'].includes(prev.text)) continue;
    const raw = t.text.startsWith('r"') ? t.text.slice(2, -1) : t.text.slice(1, -1);
    if (!raw || /[\r\n]/.test(raw)) continue;
    const target = resolveFile(raw, docPath);
    if (!target) continue;
    const qLen = t.text.startsWith('r"') ? 2 : 1;
    links.push({
      range: { start: doc.positionAt(t.start + qLen), end: doc.positionAt(t.end - 1) },
      target: pathToFileURL(target).toString(),
      tooltip: target
    });
  }
  return links;
});

// ------------------------------------------------------------ hover
const KEYWORD_HELP = Object.assign(Object.create(null), {
  defer: '`defer stmt;` runs at scope exit, LIFO.',
  arena: '`arena a { ... }` frees everything allocated in `a` at block end.',
  nullptr: 'Null for any pointer, reference or function pointer. `null` is only for `T?`.',
  null: 'Only for optional types `T?`. Use `nullptr` for pointers.',
  can: 'Operator overload `can + (o: T*) => T { }`. Conversion hook inside a type: `can as T { }`, `can as T () => T { }`, `can implicit as T { }` (free form: `Type can as T { }`). Interface promise: `class C : Base can A, B { }`, `struct S can I { }` or `C can I;`.',
  as: 'Cast `x as T`. For a value whose type declares `can as T` or `can implicit as T`, the cast calls that hook.',
  implicit: '`can implicit as T { }`: a conversion hook the compiler may also apply by itself. A plain `can as T` is explicit only.',
  interface: '`interface I { name(params) => R; }`: a set of method signatures. A type promises it with `can I`; use it through `I*`.',
  fn: 'Function pointer type: `fn(int) => int`.',
  closure: 'Callable type `closure(T) => R`: code address plus captured frame. Locals are captured by reference (no heap), so a closure cannot escape the function that created it: no returning it, no closure struct field, no closure global. A plain `fn` converts to `closure`, the reverse is a compile error. A lambda or nested function that uses enclosing locals becomes a closure automatically.',
  try: '`try { ... } catch (e: T) { ... } catch { ... }`. A clause matches the thrown value\'s type or one of its base classes (put the derived clause first); `catch { }` catches anything and must be last.',
  catch: '`catch (e: T) { }` handles a thrown value of type `T` or, for a class, a derived class (the copy is sliced). Use `char*` for string literals; `catch (e: string)` does not match them. `catch { }` catches anything and must be the last clause.',
  finally: 'Runs after the `try` block and its `catch` clauses.',
  throw: '`throw <expr>;` throws any value that fits in 64 bytes. Caught by the nearest enclosing `try` with a matching clause (same type or a base class).',
  match: '`match (x) { 1 => stmt, 2, 3 => stmt, 4...9 => { }, 10..<20 => stmt, _ => stmt }`. Works as a statement, or as an expression: `let m = match (v) { 1 => 10, _ => 0 };`. `_` is the default and must be last; `...` is an inclusive range, `..<` exclusive.',
  async: 'Marks an asynchronous function.',
  safe: 'PROVISIONAL (design not final). `safe { }`, `safe function f() { }` or `safe;` (rest of the block or file) marks code that is checked more strictly: no `asm`, `volatile`, `packed`, raw `malloc`/`free`, pointer arithmetic or pointer casts, and narrowing is an error.',
  abstract: '`abstract class X { }` cannot be instantiated; `abstract area() => int;` is a bodyless method that every non-abstract subclass must implement.',
  virtual: '`virtual` method: a call through `this`, a base pointer or a base reference runs the override of the real class. Write `this.m()` inside methods (a bare `m()` is not dispatched virtually).',
  override: '`override` replaces a `virtual` (or abstract) base method. It needs a base method with the same name and parameter count.',
  final: '`final` method: a subclass cannot redeclare it.',
  static: '`static` member of a class: one shared global. Call or read it as `Class.member` (a static method has no `this`).',
  class: '`class` has inheritance (`class D : Base`, single only), access modifiers (members are private by default), virtual dispatch and static members. A `struct` has none of these.',
  protected: 'Visible in the class and its subclasses. Not enforced through a base pointer.',
  in: '`for (i in a...b)` inclusive, `for (i in a..<b)` exclusive, `for (x in collection)`.',
  intrinsic: 'Declares a compiler intrinsic, e.g. `intrinsic fn volatile_load_u32(p: u32*) => u32;`.',
  include: 'Textual paste of another file. No dedup; order matters.',
  import: 'Namespaced import. `;` required.'
});

function hoverBlock(docPath, f, capturedBy, docText) {
  const sig = analysis.declSignature(f.text, f.d);
  const noDocs = f.d.kind === 'parameter' || f.d.kind === 'typeparam';
  const docs = noDocs ? '' : analysis.docCommentFor(f.text, f.d.declStart);
  const where = sameFile(f.file, docPath) ? '' : '\n\n_' + path.basename(f.file) + '_';
  let note = '';
  if (f.d.lambda) {
    const L = f.d.lambda;
    note = L.captures.length
      ? `\n\n_${L.kind}${f.d.annotText ? '' : ' (inferred)'}: captures ${L.captures.map(n => '`' + n + '`').join(', ')} by reference_`
      : `\n\n_${L.kind}${f.d.annotText ? '' : ' (inferred)'}: captures nothing_`;
  }
  if (capturedBy && sameFile(f.file, docPath)) note += '\n\n_captured by reference in a closure_';
  if ((f.d.kind === 'function' || f.d.kind === 'method') && (f.d.mods || []).includes('extern')) note += '\n\n_`extern "C"`: C linkage, the symbol is exported as `' + f.d.name + '` (not mangled)_';
  if (f.d.hook === 'op') note += '\n\n_operator overload: used by `' + (f.d.hookTarget === '[]' || f.d.hookTarget === '[]=' ? 'a[i]' : f.d.arity === 0 ? f.d.hookTarget + 'a' : 'a ' + f.d.hookTarget + ' b') + '`_';
  else if (f.d.hook) note += f.d.hook === 'implicit-as'
    ? '\n\n_implicit conversion hook: used by `x as ' + f.d.hookTarget + '` and where the compiler converts implicitly_'
    : '\n\n_explicit conversion hook: used by `x as ' + f.d.hookTarget + '`_';
  else if (docText != null) note += implementsNote(docPath, docText, f.d);
  return '```omniscript\n' + sig + '\n```' + note + (docs ? '\n\n' + docs : '') + where;
}

connection.onHover(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const word = wordAt(doc, position);
  if (!word) return null;
  const text = doc.getText();
  const off = doc.offsetAt(position);

  // 1. scope-aware: what this exact token refers to
  if (doc.uri.startsWith('file:')) {
    const docPath = fileURLToPath(doc.uri);
    const res = analysis.definitionAt(text, off);
    if (res) {
      let found = declsFor(docPath, text, res).filter(f => f.d);
      if (!found.length) found = res.targets.map(d => ({ file: docPath, text, d }));
      if (found.length) {
        const blocks = [];
        const seen = new Set();
        for (const f of found) {
          const b = hoverBlock(docPath, f, !!res.capturedBy, text);
          if (!seen.has(b)) { seen.add(b); blocks.push(b); }
          if (blocks.length >= 3) break;
        }
        return { contents: { kind: 'markdown', value: blocks.join('\n\n---\n\n') } };
      }
    }
  }
  // 2. name-only fallback for the file's own symbols
  const sym = symbolsOf(doc).find(s => s.name === word);
  if (sym) {
    const line = doc.getText({ start: doc.positionAt(sym.declStart), end: { line: doc.positionAt(sym.declStart).line + 1, character: 0 } }).trim();
    const docs = analysis.docCommentFor(text, sym.declStart);
    return { contents: { kind: 'markdown', value: '```omniscript\n' + line + '\n```' + (docs ? '\n\n' + docs : '') } };
  }
  // 3. standard-library index
  if (stdIndex) {
    let wStart = off;
    while (wStart > 0 && /[A-Za-z0-9_]/.test(text[wStart - 1])) wStart--;
    const q = /([A-Za-z_]\w*)\.$/.exec(text.slice(Math.max(0, wStart - 64), wStart));
    const hit = stdlib.findForHover(stdIndex, text, off, word, q ? q[1] : null);
    if (hit) {
      const where = hit.section ? `\n\n_${hit.section.name}_` : '';
      return { contents: { kind: 'markdown', value: '```omniscript\n' + hit.sig + '\n```\n\n' + (hit.summary || '_No doc comment._') + where } };
    }
  }
  if (KEYWORD_HELP[word]) return { contents: { kind: 'markdown', value: KEYWORD_HELP[word] } };
  return null;
});

// ------------------------------------------------------------ signature help
connection.onSignatureHelp(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const text = doc.getText();
  const call = analysis.callAt(text, doc.offsetAt(position));
  if (!call) return null;
  const sigs = [];
  const add = (label, doc2) => {
    const sp = analysis.splitSignature(label);
    if (!sp || sigs.some(x => x.label === sp.label)) return;
    sigs.push({
      label: sp.label,
      documentation: doc2 ? { kind: 'markdown', value: doc2 } : undefined,
      parameters: sp.params.map(r => ({ label: r }))
    });
  };

  if (doc.uri.startsWith('file:')) {
    const docPath = fileURLToPath(doc.uri);
    const res = analysis.definitionAt(text, call.nameStart);
    if (res) {
      let found = declsFor(docPath, text, res).filter(f => f.d);
      if (!found.length) found = res.targets.map(d => ({ file: docPath, text, d }));
      for (const f of found) {
        const k = f.d.kind;
        if (k === 'function' || k === 'method') add(analysis.declSignature(f.text, f.d), analysis.docCommentFor(f.text, f.d.declStart));
        else if (k === 'variable' || k === 'constant' || k === 'parameter' || k === 'field') {
          const cs = analysis.callableSignature(f.text, f.d);   // lambda, `fn(..)` or `closure(..)` value
          if (cs) add(cs.label, cs.captures.length ? `${cs.kind}, captures ${cs.captures.join(', ')}` : cs.kind);
        } else if (k === 'struct' || k === 'class') {
          for (const c of analysis.constructorsOf(f.text, f.d.name)) add(f.d.name + analysis.declSignature(f.text, c).replace(/^constructor/, ''), analysis.docCommentFor(f.text, c.declStart));
        }
      }
    }
  }
  if (!sigs.length && stdIndex) {
    const hit = stdlib.findForHover(stdIndex, text, call.nameStart, call.name, call.qualifier);
    if (hit && (hit.kind === 'function' || hit.kind === 'method')) add(hit.sig.replace(/^(?:public|private|protected)\s+/, '').replace(/^(?:function|fn)\s+/, ''), hit.summary);
  }
  if (!sigs.length) return null;
  const nParams = sigs.map(x => x.parameters.length);
  let best = 0;
  nParams.forEach((n, i) => { if (n > call.active && nParams[best] <= call.active) best = i; });
  return { signatures: sigs, activeSignature: best, activeParameter: call.active };
});

// ------------------------------------------------------------ interfaces (navigation only: the compiler checks conformance)
// Files to scan for interface promises: what the document sees, and with `wide` the whole workspace too.
function fileInfos(docPath, text, wide) {
  const files = visibleFiles(docPath, text).slice();
  if (wide) for (const f of workspaceOsFiles()) if (files.length < 400 && !files.some(x => sameFile(x, f))) files.push(f);
  const out = [];
  for (const f of files) {
    const t = sameFile(f, docPath) ? text : textOf(f);
    if (t != null) out.push({ file: f, text: t, a: analyzedFile(f, t) });
  }
  return out;
}
function toLocation(doc, docPath, file, text, start, end) {
  if (sameFile(file, docPath)) return { uri: doc.uri, range: { start: doc.positionAt(start), end: doc.positionAt(end) } };
  return locOf(file, text, { start, end });
}
// type names that promise one of `ifaces`, plus the bases they inherit methods from
function implementerTypes(infos, ifaces) {
  const impl = new Set();
  for (const inf of infos) for (const p of inf.a.promises) if (p.ifaces.some(i => ifaces.has(i.name))) impl.add(p.type);
  let queue = [...impl];
  for (let r = 0; r < 5 && queue.length; r++) {
    const next = [];
    for (const inf of infos) for (const x of inf.a.decls) if (queue.includes(x.name) && x.base && !impl.has(x.base)) { impl.add(x.base); next.push(x.base); }
    queue = next;
  }
  return impl;
}
function isPlainMethod(d) { return d.kind === 'method' && d.member && !d.hook && d.name !== 'constructor' && d.name !== 'destructor'; }
// Interfaces (declaring `d.name`) that the type owning method `d` promises.
function interfacesOfMethod(infos, d) {
  const out = new Set();
  if (d.ifaceMember) { out.add(d.container); return out; }
  for (const inf of infos) for (const p of inf.a.promises) {
    if (p.type !== d.container) continue;
    for (const i of p.ifaces) if (infos.some(i2 => i2.a.decls.some(x => x.ifaceMember && x.container === i.name && x.name === d.name))) out.add(i.name);
  }
  return out;
}
// For references / rename: an interface method and the methods implementing it are one symbol.
function linkedMethodTargets(docPath, text, targets) {
  const infos = fileInfos(docPath, text, true);
  const have = new Set(targets.map(t => path.resolve(t.file).toLowerCase() + ':' + t.d.start));
  const extra = [];
  for (const tg of targets) {
    const d = tg.d;
    if (!isPlainMethod(d)) continue;
    const ifaces = interfacesOfMethod(infos, d);
    if (!ifaces.size) continue;
    const impl = implementerTypes(infos, ifaces);
    for (const inf of infos) for (const x of inf.a.decls) {
      if (!isPlainMethod(x) || x.name !== d.name) continue;
      if (!(impl.has(x.container) || (x.ifaceMember && ifaces.has(x.container)))) continue;
      const key = path.resolve(inf.file).toLowerCase() + ':' + x.start;
      if (have.has(key)) continue;
      have.add(key);
      extra.push({ file: inf.file, text: inf.text, d: x });
    }
  }
  return extra;
}
function implementsNote(docPath, text, d) {
  if (!isPlainMethod(d) || d.ifaceMember) return '';
  const infos = fileInfos(docPath, text, false);
  const names = [...interfacesOfMethod(infos, d)].map(i => '`' + i + '.' + d.name + '`');
  return names.length ? '\n\n_implements ' + names.join(', ') + '_' : '';
}

// Go to implementation: interface -> the types that promise it; interface method -> the methods implementing it.
connection.onImplementation(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc || !doc.uri.startsWith('file:')) return null;
  const docPath = fileURLToPath(doc.uri);
  const text = doc.getText();
  const res = analysis.definitionAt(text, doc.offsetAt(position));
  if (!res) return null;
  let targets = declsFor(docPath, text, res).filter(f => f.d);
  if (!targets.length) targets = res.targets.map(d => ({ file: docPath, text, d }));
  const infos = fileInfos(docPath, text, true);
  const out = [], seen = new Set();
  const push = (inf, s, e) => {
    const key = path.resolve(inf.file).toLowerCase() + ':' + s;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(toLocation(doc, docPath, inf.file, inf.text, s, e));
  };
  for (const tg of targets) {
    const d = tg.d;
    if (d.kind === 'interface') {
      for (const inf of infos) for (const p of inf.a.promises) if (p.ifaces.some(i => i.name === d.name)) push(inf, p.typeStart, p.typeEnd);
    } else if (d.ifaceMember && isPlainMethod(d)) {
      const impl = implementerTypes(infos, new Set([d.container]));
      for (const inf of infos) for (const x of inf.a.decls) if (isPlainMethod(x) && !x.ifaceMember && x.name === d.name && impl.has(x.container)) push(inf, x.start, x.end);
    }
  }
  return out.length ? out : null;
});

// ------------------------------------------------------------ references / highlight / rename
function lspDoc(file, text) {
  return TextDocument.create(pathToFileURL(file).toString(), 'omniscript', 0, text);
}

// -> { name, tok, targets: [{file,text,d}], items: [{file,text,start,end,isDecl}] } or null
// Workspace files that `import` this file: [{ file, alias }] (alias null for `import * from` / `import { } from`).
function importersOf(target) {
  const out = [];
  for (const f of workspaceOsFiles()) {
    const t = textOf(f);
    if (t == null || !t.includes('import')) continue;
    const imp = stdlib.documentImports(t);
    const hits = [...imp.aliases, ...imp.flat.map(p => [null, p])];
    for (const [alias, p] of hits) {
      const r = resolveFile(p, f);
      if (r && sameFile(r, target)) out.push({ file: f, alias });
    }
  }
  return out;
}

function collectRefs(doc, offset, onlyThisFile) {
  if (!doc.uri.startsWith('file:')) return null;
  const docPath = fileURLToPath(doc.uri);
  const text = doc.getText();
  const res = analysis.definitionAt(text, offset);
  if (!res) return null;
  let targets = declsFor(docPath, text, res).filter(f => f.d);
  if (!targets.length) targets = res.targets.map(d => ({ file: docPath, text, d }));
  if (!targets.length) return null;
  if (!onlyThisFile) targets = targets.concat(linkedMethodTargets(docPath, text, targets));

  const files = onlyThisFile ? [docPath] : visibleFiles(docPath, text).slice();
  if (!onlyThisFile) for (const t of targets) if (!files.some(f => sameFile(f, t.file))) files.push(t.file);

  // Files that import the declaring file, with everything they include, use it too.
  const aliasesIn = new Map();   // lower-case path -> aliases to match as `Alias.name`
  if (!onlyThisFile) for (const tg of targets) {
    if (!(tg.d.global || tg.d.member)) continue;
    for (const imp of importersOf(tg.file)) {
      for (const f of visibleFiles(imp.file, textOf(imp.file) || '')) {
        if (!files.some(x => sameFile(x, f))) files.push(f);
        if (!imp.alias || !tg.d.global) continue;
        const key = path.resolve(f).toLowerCase();
        if (!aliasesIn.has(key)) aliasesIn.set(key, new Set());
        aliasesIn.get(key).add(imp.alias);
      }
    }
  }

  const items = [];
  for (const file of files) {
    const t = sameFile(file, docPath) ? text : textOf(file);
    if (t == null) continue;
    const aliases = aliasesIn.get(path.resolve(file).toLowerCase());
    const qualified = aliases ? analysis.aliasRefs(t, res.name, aliases) : [];
    const own = targets.filter(x => sameFile(x.file, file)).map(x => x.d);
    const others = targets.filter(x => !sameFile(x.file, file)).map(x => x.d);
    const found = analysis.refsInText(t, res.name, own, others);
    for (const r of qualified) if (!found.some(x => x.start === r.start)) found.push(r);
    for (const r of found) items.push({ file, text: t, ...r });
  }
  return { name: res.name, tok: res.tok, targets, items };
}

function itemLocation(doc, docPath, it, cache) {
  if (sameFile(it.file, docPath)) {
    return { uri: doc.uri, range: { start: doc.positionAt(it.start), end: doc.positionAt(it.end) } };
  }
  const key = path.resolve(it.file).toLowerCase();
  let d = cache.get(key);
  if (!d) { d = lspDoc(it.file, it.text); cache.set(key, d); }
  return { uri: d.uri, range: { start: d.positionAt(it.start), end: d.positionAt(it.end) } };
}

connection.onReferences(({ textDocument, position, context }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const r = collectRefs(doc, doc.offsetAt(position), false);
  if (!r) return null;
  const docPath = fileURLToPath(doc.uri);
  const cache = new Map();
  return r.items.filter(it => context.includeDeclaration || !it.isDecl).map(it => itemLocation(doc, docPath, it, cache));
});

connection.onDocumentHighlight(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const r = collectRefs(doc, doc.offsetAt(position), true);
  if (!r) return null;
  return r.items.map(it => ({ range: { start: doc.positionAt(it.start), end: doc.positionAt(it.end) }, kind: it.isDecl ? 3 : 2 }));
});

function renamable(r) {
  if (!r || !r.items.length) return false;
  for (const t of r.targets) {
    if (t.d.hook) return false;                  // `can as T` has no name to rename
    if (t.d.kind === 'import') return false; // renaming an unresolved import would break the link to its source
    const rel = path.relative(workspaceRoot, t.file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false; // outside the workspace
    if (/^(standard|std)[\\/]/i.test(rel)) return false;          // the standard library is not ours to edit
  }
  return true;
}

connection.onPrepareRename(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  const r = collectRefs(doc, doc.offsetAt(position), false);
  if (!renamable(r)) return null;
  return { range: { start: doc.positionAt(r.tok.start), end: doc.positionAt(r.tok.end) }, placeholder: r.name };
});

connection.onRenameRequest(({ textDocument, position, newName }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return null;
  if (!/^[A-Za-z_]\w*$/.test(newName)) throw new ResponseError(1, `"${newName}" is not a valid identifier`);
  const r = collectRefs(doc, doc.offsetAt(position), false);
  if (!renamable(r)) throw new ResponseError(1, 'This symbol cannot be renamed (not found, imported, or outside the workspace).');
  for (const file of new Set(r.items.map(it => path.resolve(it.file)))) {
    const t = r.items.find(it => path.resolve(it.file) === file).text;
    for (const tg of r.targets) {
      const same = sameFile(tg.file, file);
      if (!same && !(tg.d.global || tg.d.member)) continue;
      const clash = analysis.renameClashes(t, same ? tg.d : { ...tg.d, start: -1 }, newName)[0];
      if (clash) throw new ResponseError(1, `"${newName}" is already declared in ${path.basename(file)} (line ${t.slice(0, clash.start).split('\n').length}).`);
    }
  }
  const docPath = fileURLToPath(doc.uri);
  const cache = new Map();
  const changes = {};
  for (const it of r.items) {
    const loc = itemLocation(doc, docPath, it, cache);
    (changes[loc.uri] = changes[loc.uri] || []).push({ range: loc.range, newText: newName });
  }
  return { changes };
});

// ------------------------------------------------------------ auto-import
// Aliases/paths already available to the file: its own and its included files' imports,
// the entry file's, plus anything declared at top level (a user `Console` struct wins).
function knownImports(docPath, text) {
  const aliases = new Set(), paths = new Set();
  for (const file of visibleFiles(docPath, text)) {
    const t = sameFile(file, docPath) ? text : textOf(file);
    if (t == null) continue;
    const imp = stdlib.documentImports(t);
    for (const [a, p] of imp.aliases) { aliases.add(a); paths.add(String(p).replace(/\\/g, '/').toLowerCase()); }
    for (const p of imp.flat) paths.add(String(p).replace(/\\/g, '/').toLowerCase());
    for (const d of analysis.analyze(t).decls) if (d.global) aliases.add(d.name);
  }
  return { aliases, paths };
}

// Line (0-based) where a new import goes. 'last': after the last top-level import/include (normal files).
// 'first': before the first one (entry file of a fragment: the include order must not change what the fragment sees).
// Neither present: after the leading comment/blank lines.
function importInsertLine(text, mode) {
  const lines = text.split(/\r?\n/);
  const re = /^\s*(?:public\s+)?(?:module\s+\w+\s*=\s*)?(?:import|include)\b/;
  if (mode === 'first') {
    const i = lines.findIndex(l => re.test(l));
    if (i >= 0) return i;
  } else {
    let last = -1;
    lines.forEach((l, i) => { if (re.test(l)) last = i; });
    if (last >= 0) {
      let e = last;
      while (e < lines.length - 1 && !/;\s*(\/\/.*)?$/.test(lines[e]) && e - last < 20) e++;
      return e + 1;
    }
  }
  let i = 0;
  while (i < lines.length && (/^\s*$/.test(lines[i]) || /^\s*\/\//.test(lines[i]))) i++;
  return i;
}

// TextEdit adding `module X = import "p";` to `text`. When the new import lands directly above a
// non-import statement, a blank line is added after it so imports and code stay visually apart.
function importEditFor(text, cand, mode) {
  const d = TextDocument.create('file:///x', 'omniscript', 0, text);
  const lines = text.split(/\r?\n/);
  const line = importInsertLine(text, mode);
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const atEnd = line >= lines.length || (line === lines.length - 1 && lines[line] === '' && text.endsWith('\n'));
  const pos = atEnd ? d.positionAt(text.length) : { line, character: 0 };
  const stmt = `module ${cand.alias} = import "${cand.path}";`;
  const next = atEnd ? undefined : lines[line];
  const isImportLine = l => /^\s*(?:public\s+)?(?:module\s+\w+\s*=\s*)?(?:import|include)\b/.test(l);
  const blank = next !== undefined && next.trim() !== '' && !isImportLine(next) ? nl : '';
  return { range: { start: pos, end: pos }, newText: atEnd ? (!text || text.endsWith('\n') ? '' : nl) + stmt + nl : stmt + nl + blank };
}

// Completion edit for the open file, or null (disabled / include fragment: use the quick-fix instead).
function importEdit(doc, docPath, cand) {
  if (settings.autoImport === false) return null;
  if (!sameFile(findEntry(docPath, doc.getText()).entry, docPath)) return null;
  return importEditFor(doc.getText(), cand, 'last');
}

// Quick-fix on an unresolved library module name (e.g. `Console could not be resolved`).
// In a fragment the import goes into the entry file, before its first include/import.
function importActions({ textDocument, range, context }) {
  const doc = documents.get(textDocument.uri);
  if (!doc || !stdIndex || settings.autoImport === false || !doc.uri.startsWith('file:')) return [];
  const docPath = fileURLToPath(doc.uri);
  const text = doc.getText();
  const known = knownImports(docPath, text);
  const cands = stdlib.importCandidates(stdIndex, known);
  if (!cands.length) return [];
  const { entry } = findEntry(docPath, text);
  const viaEntry = !sameFile(entry, docPath);
  const entryText = viaEntry ? textOf(entry) : text;
  if (entryText == null) return [];
  const entryUri = viaEntry ? pathToFileURL(entry).toString() : doc.uri;

  const spots = context.diagnostics.map(d => ({ diag: d, pos: d.range.start }));
  if (!spots.length) spots.push({ diag: null, pos: range.start });
  const out = [];
  const done = new Set();
  for (const { diag, pos } of spots) {
    const word = wordAt(doc, pos);
    const cand = word && cands.find(m => m.alias === word);
    if (!cand || done.has(cand.alias)) continue;
    done.add(cand.alias);
    out.push({
      title: `Import ${cand.alias} (${cand.path})` + (viaEntry ? ` in ${path.basename(entry)}` : ''),
      kind: 'quickfix',
      diagnostics: diag ? [diag] : undefined,
      isPreferred: true,
      edit: { changes: { [entryUri]: [importEditFor(entryText, cand, viaEntry ? 'first' : 'last')] } }
    });
  }
  return out;
}


// ------------------------------------------------------------ quick fixes for the editor's own diagnostics
// The compiler's checks stay the compiler's: these only repair shapes the editor already reports.
function lineIndent(text, off) {
  const ls = text.lastIndexOf('\n', off - 1) + 1;
  return /^[ \t]*/.exec(text.slice(ls))[0];
}
function indentUnit(text) { return /^\t/m.test(text) ? '\t' : '  '; }
function fixActions({ textDocument, range, context }) {
  const doc = documents.get(textDocument.uri);
  if (!doc) return [];
  const text = doc.getText();
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const out = [];
  const edit = (title, diag, edits, preferred) => out.push({
    title, kind: 'quickfix', diagnostics: diag ? [diag] : undefined, isPreferred: !!preferred,
    edit: { changes: { [doc.uri]: edits } }
  });
  const ins = (off, newText) => ({ range: { start: doc.positionAt(off), end: doc.positionAt(off) }, newText });
  const repl = (a, b, newText) => ({ range: { start: doc.positionAt(a), end: doc.positionAt(b) }, newText });
  const locals = context.diagnostics.some(d => d.code) ? analysis.localDiagnostics(text) : [];
  // Fixes the engine sends with a diagnostic. Skipped if the text they replace has changed since.
  for (const d of context.diagnostics) {
    for (const f of (d.data && d.data.fixes) || []) {
      // The engine counts columns in UTF-8 bytes, the editor in UTF-16 units: they differ after non-ASCII text.
      const at = p => {
        const line = doc.getText({ start: { line: p.line, character: 0 }, end: { line: p.line + 1, character: 0 } });
        return { line: p.line, character: Buffer.from(line, 'utf8').subarray(0, p.character).toString('utf8').length };
      };
      const edits = f.edits.map(e => ({ range: { start: at(e.range.start), end: at(e.range.end) }, old: e.old, newText: e.newText }));
      if (edits.every(e => doc.getText(e.range) === e.old)) {
        edit(f.title, d, edits.map(e => ({ range: e.range, newText: e.newText })), f.isPreferred);
      }
    }
  }
  // The engine's help rewrites a `"text" + number` line as a template string: offer to apply it.
  for (const d of context.diagnostics) {
    if (d.data && d.data.fixes) continue;   // already offered above
    const m = /Use a template string: (`(?:[^`\\\n]|\\.)*`)/.exec(d.message);
    if (!m || d.range.start.line !== d.range.end.line) continue;
    const from = doc.offsetAt({ line: d.range.start.line, character: 0 });
    const line = text.slice(from, doc.offsetAt({ line: d.range.start.line + 1, character: 0 }));
    const hit = analysis.concatMatching(line, m[1]);
    if (hit) edit('Use a template string: ' + m[1], d, [repl(from + hit.start, from + hit.end, m[1])], true);
  }
  for (const d of context.diagnostics) {
    if (!d.code) continue;
    const pd = locals.find(p => p.code === d.code && p.start === doc.offsetAt(d.range.start));
    if (!pd) continue;
    const ind = lineIndent(text, pd.start);
    const unit = indentUnit(text);
    if (pd.code === 'struct-base') {
      edit('Change `struct` to `class`', d, [repl(pd.kwStart, pd.kwEnd, 'class')], true);
    } else if (pd.code === 'catch-type') {
      const word = text.slice(pd.start, pd.end);
      if (pd.empty) edit('Add a type: `catch (e: char*)`', d, [ins(pd.end, 'e: char*')], true);
      else edit('Add a type: `' + word + ': char*`', d, [ins(pd.end, ': char*')], true);
    } else if (pd.code === 'try-no-catch') {
      edit('Add `catch (e: char*) { }`', d, [ins(pd.insertAt, ' catch (e: char*) {' + eol + ind + unit + eol + ind + '}')], true);
      edit('Add `catch { }` (catch anything)', d, [ins(pd.insertAt, ' catch {' + eol + ind + unit + eol + ind + '}')]);
    } else if (pd.code === 'match-default' || pd.code === 'match-exhaustive') {
      const armInd = pd.multiline ? lineIndent(text, pd.insertAt) : '';
      const mk = arms => {
        const lead = pd.comma ? '' : ',';
        if (pd.multiline) return lead + arms.map(a => eol + armInd + a + ',').join('');
        return lead + ' ' + arms.join(', ');
      };
      if (pd.code === 'match-default') {
        edit('Add the default arm `_ => 0`', d, [ins(pd.insertAt, mk(['_ => 0']))], true);
      } else {
        const body = pd.isExpr ? '0' : '{ }';
        edit('Add the missing arms (' + pd.missing.join(', ') + ')', d, [ins(pd.insertAt, mk(pd.missing.map(m => pd.enumName + '.' + m + ' => ' + body)))], true);
        edit('Add a default arm `_`', d, [ins(pd.insertAt, mk(['_ => ' + body]))]);
      }
    }
  }
  // Implement the members an interface asks for, offered on a `can I` clause.
  if (doc.uri.startsWith('file:')) {
    const docPath = fileURLToPath(doc.uri);
    const a = analyzedFile(docPath, text);
    const a0 = doc.offsetAt(range.start), a1 = doc.offsetAt(range.end);
    const hit = a.promises.filter(p => {
      const last = p.ifaces.length ? p.ifaces[p.ifaces.length - 1].end : p.typeEnd;
      return a1 >= p.typeStart && a0 <= last + 0 && (p.free || (a0 >= p.typeStart));
    });
    if (hit.length) {
      const infos = fileInfos(docPath, text, false);
      for (const p of hit) {
        const home = infos.find(inf => inf.a.decls.some(x => (x.kind === 'class' || x.kind === 'struct') && x.name === p.type));
        if (!home) continue;
        const tdecl = home.a.decls.find(x => (x.kind === 'class' || x.kind === 'struct') && x.name === p.type);
        const bi = home.a.code.findIndex(x => x.start >= tdecl.start && x.text === '{');
        const ci = bi >= 0 ? home.a.close.get(bi) : undefined;
        if (ci === undefined) continue;
        // names the type already has, through its bases
        const have = new Set();
        let cur = p.type, guard = 0;
        while (cur && guard++ < 8) {
          for (const inf of infos) for (const x of inf.a.decls) if (isPlainMethod(x) && x.container === cur) have.add(x.name);
          let nb = null;
          for (const inf of infos) for (const x of inf.a.decls) if ((x.kind === 'class' || x.kind === 'struct') && x.name === cur && x.base) nb = x.base;
          cur = nb;
        }
        const stubs = [];
        for (const i of p.ifaces) for (const inf of infos) for (const m of inf.a.decls) {
          if (!m.ifaceMember || m.container !== i.name || m.kind !== 'method' || have.has(m.name)) continue;
          have.add(m.name);
          stubs.push(analysis.declSignature(inf.text, m).replace(/\s*;\s*$/, ''));
        }
        if (!stubs.length) continue;
        const ht = home.text;
        const close = home.a.code[ci].start;
        if (ht[close] !== '}') continue;
        const tu = indentUnit(ht), eolH = ht.includes('\r\n') ? '\r\n' : '\n';
        const base = lineIndent(ht, tdecl.declStart) + tu;
        const body = stubs.map(sg => base + sg + ' {' + eolH + base + tu + '// TODO: implement' + eolH + base + '}' + eolH).join(eolH);
        const ls = ht.lastIndexOf('\n', close - 1) + 1;
        const alone = /^[ \t]*$/.test(ht.slice(ls, close));
        const at = alone ? ls : close;
        const text2 = alone ? body : eolH + body + lineIndent(ht, tdecl.declStart);
        const uri = sameFile(home.file, docPath) ? doc.uri : pathToFileURL(home.file).toString();
        const dd = sameFile(home.file, docPath) ? doc : null;
        const pos = o => dd ? dd.positionAt(o) : lineCol(ht, o);
        out.push({
          title: 'Implement ' + p.ifaces.map(i => i.name).join(', ') + ' members in ' + p.type + ' (' + stubs.length + ')',
          kind: 'quickfix',
          edit: { changes: { [uri]: [{ range: { start: pos(at), end: pos(at) }, newText: text2 }] } }
        });
      }
    }
  }
  return out;
}
function lineCol(t, o) {
  const pre = t.slice(0, o).split('\n');
  return { line: pre.length - 1, character: pre[pre.length - 1].replace(/\r$/, '').length };
}
connection.onCodeAction(p => {
  let a = [], b = [];
  try { a = fixActions(p); } catch (e) { /* a fix bug must not hide the import fix */ }
  try { b = importActions(p); } catch (e) { }
  return [...a, ...(b || [])];
});

// ------------------------------------------------------------ completion
const KEYWORDS = ['let', 'const', 'function', 'if', 'else', 'while', 'for', 'do', 'return', 'break', 'continue',
  'switch', 'case', 'default', 'struct', 'class', 'enum', 'module', 'import', 'include', 'extern', 'defer', 'arena',
  'new', 'delete', 'as', 'sizeof', 'offsetof', 'static_assert', 'constructor', 'destructor', 'intrinsic', 'public',
  'private', 'protected', 'packed', 'volatile', 'align', 'asm', 'interrupt', 'naked', 'can', 'fn', 'this',
  'true', 'false', 'null', 'nullptr', 'try', 'catch', 'finally', 'throw', 'async', 'await', 'match', 'closure',
  'abstract', 'virtual', 'override', 'final', 'static', 'in', 'safe', 'implicit', 'interface'];
const TYPES = ['int', 'uint', 'i8', 'i16', 'i32', 'i64', 'i128', 'i256', 'i512', 'i1024', 'bigint',
  'u8', 'u16', 'u32', 'u64', 'u128', 'u256', 'u512', 'u1024', 'usize', 'half', 'f16', 'float', 'f32',
  'double', 'f64', 'f80', 'f128', 'bool', 'void', 'char', 'char16', 'char32'];
// Snippets live in snippets/omniscript.code-snippets (VS Code offers them itself), so none are duplicated here.

const STD_KIND = { function: 3, method: 2, field: 5, struct: 22, class: 7, enum: 13, module: 9, constant: 21, variable: 6 };

function stdItem(it, extra) {
  return {
    label: it.name,
    kind: STD_KIND[it.kind] || 1,
    detail: it.sig,
    documentation: it.summary ? { kind: 'markdown', value: it.summary } : undefined,
    ...extra
  };
}

connection.onCompletion(({ textDocument, position }) => {
  const doc = documents.get(textDocument.uri);
  const items = [];
  // `value.` / `this.` / `a.b().` -> members of the receiver's type, from source (this file, includes, bases)
  const text = doc && doc.getText();
  const off = doc && doc.offsetAt(position);
  const mc = doc && doc.uri.startsWith('file:') ? analysis.memberContextAt(text, off) : null;
  if (mc && mc.types.length) {
    const docPath = fileURLToPath(doc.uri);
    const all = new Set(mc.types);
    const picked = mc.decls.map(d => ({ d, t: text }));
    let bases = new Set();
    for (let round = 0; round < 4; round++) {
      let grew = false;
      for (const file of visibleFiles(docPath, text)) {
        if (sameFile(file, docPath)) continue;
        const t = textOf(file);
        if (t == null) continue;
        const m = analysis.membersOfTypes(t, [...all]);
        for (const d of m.decls) if (!picked.some(x => x.d.name === d.name && x.d.container === d.container && x.d.kind === d.kind)) picked.push({ d, t });
        for (const b of m.bases) if (!all.has(b)) { all.add(b); grew = true; }
      }
      if (!grew) break;
    }
    const seen = new Set();
    const out = [];
    for (const { d, t } of picked) {
      const key = d.kind + ':' + d.name;
      if (seen.has(key)) continue;
      seen.add(key);
      const docs = analysis.docCommentFor(t, d.declStart);
      out.push({ label: d.name, kind: { method: 2, field: 5, enumMember: 20, function: 3, constant: 21, variable: 6 }[d.kind] || 5,
        detail: analysis.declSignature(t, d), documentation: docs ? { kind: 'markdown', value: docs } : undefined });
    }
    // `T?` has `.value` and `.valueOr(d)` (and T's own members, listed above)
    if (mc.optional) {
      const T = mc.optional;
      out.unshift({ label: 'value', kind: 10, detail: `value: ${T}`, sortText: '!1',
        documentation: 'The value inside. Reads as 0 when empty, so check `!= null` first.' },
      { label: 'valueOr', kind: 2, detail: `valueOr(fallback: ${T}) => ${T}`, sortText: '!2',
        documentation: 'The value, or `fallback` when empty. Same as `??`.' });
    }
    if (out.length) return out;
  }

  // after `can`: `as`, `implicit as`, or the interface names a type promises (`class C : Base can A, B`)
  if (doc && doc.uri.startsWith('file:')) {
    const lp = text.slice(text.lastIndexOf('\n', off - 1) + 1, off);
    if (/\bcan\s+implicit\s+\w*$/.test(lp)) return [{ label: 'as', kind: 14 }];
    const c = /\bcan\s+((?:[A-Za-z_][\w.]*\s*,\s*)*)(\w*)$/.exec(lp);
    if (c) {
      const out = [];
      if (!c[1]) { out.push({ label: 'as', kind: 14 }, { label: 'implicit', kind: 14 }); }
      const docPath = fileURLToPath(doc.uri);
      const seenI = new Set();
      for (const inf of fileInfos(docPath, text, false)) for (const d of inf.a.decls) {
        if (d.kind !== 'interface' || !d.global || seenI.has(d.name)) continue;
        seenI.add(d.name);
        out.push({ label: d.name, kind: 8, detail: 'interface' });
      }
      if (out.length) return out;
    }
  }

  if (doc && stdIndex) {
    const text = doc.getText();
    const off = doc.offsetAt(position);
    const linePrefix = text.slice(text.lastIndexOf('\n', off - 1) + 1, off);

    // import "..." / include "..." : offer library paths
    const ip = /\b(?:import|include)\b[^;\n]*"([^"]*)$/.exec(linePrefix);
    if (ip) {
      const start = { line: position.line, character: position.character - ip[1].length };
      return stdlib.importPaths(stdIndex).map(p => ({
        label: p, kind: 17,
        textEdit: { range: { start, end: position }, newText: p }
      }));
    }

    // `module Ran|`: complete the library module in place. Adding an import line above as well
    // would leave two copies, one of them the half-typed statement.
    const md = /^(\s*(?:public\s+)?module\s+)(\w*)$/.exec(linePrefix);
    if (md) {
      const known = doc.uri.startsWith('file:') ? knownImports(fileURLToPath(doc.uri), text) : { aliases: new Set(), paths: new Set() };
      const eol = text.indexOf('\n', off);
      const restOfLine = text.slice(off, eol === -1 ? text.length : eol);
      const whole = !/\S/.test(restOfLine);   // nothing after the cursor: write the whole statement
      const start = { line: position.line, character: position.character - md[2].length };
      return stdlib.importCandidates(stdIndex, known).map(cand => ({
        label: cand.alias, kind: 9, detail: `module ${cand.alias} = import "${cand.path}"`,
        documentation: cand.summary ? { kind: 'markdown', value: cand.summary } : undefined,
        filterText: cand.alias,
        textEdit: { range: { start, end: position }, newText: whole ? `${cand.alias} = import "${cand.path}";` : cand.alias }
      }));
    }

    // qualifier.  -> module contents or type members
    const q = /([A-Za-z_]\w*)\.(\w*)$/.exec(linePrefix);
    if (q) {
      const r = stdlib.resolveQualifier(stdIndex, text, off - q[2].length - 1, q[1]);
      if (r) return r.items.map(it => stdItem(it));
      // Not imported yet: offer the library module's members and add the import on accept.
      if (doc.uri.startsWith('file:') && settings.autoImport !== false) {
        const docPath = fileURLToPath(doc.uri);
        const cand = stdlib.importCandidates(stdIndex, knownImports(docPath, text)).find(m => m.alias === q[1]);
        const edit = cand && importEdit(doc, docPath, cand);
        if (edit) {
          const secs = stdlib.sectionsForPath(stdIndex, cand.path, cand.alias);
          return stdlib.freeItems(secs).map(it => stdItem(it, { additionalTextEdits: [edit] }));
        }
      }
      return [];
    }
  }
  KEYWORDS.forEach(k => items.push({ label: k, kind: 14 }));
  TYPES.forEach(t => items.push({ label: t, kind: 7, detail: 'type' }));
  if (doc && stdIndex) {
    const text = doc.getText();
    for (const alias of stdlib.documentImports(text).aliases.keys()) items.push({ label: alias, kind: 9, detail: 'module' });
    for (const it of stdlib.unqualifiedItems(stdIndex, text)) items.push(stdItem(it));
    const lineBefore = text.slice(text.lastIndexOf('\n', doc.offsetAt(position) - 1) + 1, doc.offsetAt(position));
    if (doc.uri.startsWith('file:') && settings.autoImport !== false && !/^\s*(?:public\s+)?module\b/.test(lineBefore)) {
      const docPath = fileURLToPath(doc.uri);
      for (const cand of stdlib.importCandidates(stdIndex, knownImports(docPath, text))) {
        const edit = importEdit(doc, docPath, cand);
        if (!edit) break; // fragment / disabled: same answer for every candidate
        items.push({ label: cand.alias, kind: 9, detail: `module (auto-import ${cand.path})`,
          documentation: cand.summary ? { kind: 'markdown', value: cand.summary } : undefined,
          additionalTextEdits: [edit], sortText: '~~' + cand.alias });
      }
    }
  }
  if (doc) {
    const seen = new Set();
    for (const s of symbolsOf(doc)) {
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      items.push({ label: s.name, kind: { function: 3, struct: 22, class: 7, enum: 13, module: 9, variable: 6, constant: 21 }[s.kind], detail: s.kind });
    }
  }
  return items;
});

// ------------------------------------------------------------ workspace symbols
const WS_SKIP = new Set(['node_modules', '.git', '.vscode', '.omniscript', 'bin', 'obj', 'out', 'dist', 'build']);
let wsFiles = { at: 0, list: [] };
function workspaceOsFiles() {
  if (Date.now() - wsFiles.at < 20000) return wsFiles.list;
  const list = [];
  const walk = (dir, depth) => {
    if (depth > 10 || list.length > 3000) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!WS_SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1); }
      else if (e.name.endsWith('.os')) list.push(path.join(dir, e.name));
    }
  };
  walk(workspaceRoot, 0);
  wsFiles = { at: Date.now(), list };
  return list;
}
const WS_KIND = { function: 12, method: 6, struct: 23, class: 5, interface: 11, mixin: 11, enum: 10, module: 2, variable: 13, constant: 14, field: 8, enumMember: 22, type: 5 };

connection.onWorkspaceSymbol(({ query }) => {
  const q = (query || '').toLowerCase();
  const files = workspaceOsFiles().slice();
  for (const d of documents.all()) if (d.uri.startsWith('file:')) { const f = fileURLToPath(d.uri); if (!files.some(x => sameFile(x, f))) files.push(f); }
  const out = [];
  for (const file of files) {
    const t = textOf(file);
    if (t == null) continue;
    let dd = null;
    for (const d of analysis.symbolDecls(t)) {
      if (q && !(d.displayName || d.name).toLowerCase().includes(q)) continue;
      dd = dd || lspDoc(file, t);
      out.push({
        name: d.displayName || d.name, kind: WS_KIND[d.kind] || 13, containerName: d.container || path.basename(file),
        location: { uri: dd.uri, range: { start: dd.positionAt(d.start), end: dd.positionAt(d.end) } }
      });
      if (out.length >= 300) return out;
    }
  }
  return out;
});

// ------------------------------------------------------------ semantic tokens
const SEM_KIND = { module: 'namespace', type: 'type', class: 'class', enum: 'enum', interface: 'interface', mixin: 'interface', struct: 'struct',
  typeparam: 'typeParameter', parameter: 'parameter', variable: 'variable', constant: 'variable', field: 'property',
  enumMember: 'enumMember', function: 'function', method: 'method' };
const analyzeCache = new Map(); // file -> { text, a }
function analyzedFile(file, text) {
  const hit = analyzeCache.get(file);
  if (hit && hit.text === text) return hit.a;
  const a = analysis.analyze(text);
  analyzeCache.set(file, { text, a });
  if (analyzeCache.size > 400) analyzeCache.delete(analyzeCache.keys().next().value);
  return a;
}

connection.languages.semanticTokens.on(({ textDocument }) => {
  const builder = new SemanticTokensBuilder();
  const doc = documents.get(textDocument.uri);
  if (!doc || settings.semanticTokens === false) return builder.build();
  const text = doc.getText();
  if (text.length > 400000) return builder.build();
  const a = analysis.analyze(text);
  // kinds of globals declared in files this one can see (so `Vec` from an included file is still a struct)
  const globals = new Map();
  if (doc.uri.startsWith('file:')) {
    const docPath = fileURLToPath(doc.uri);
    for (const file of visibleFiles(docPath, text)) {
      if (sameFile(file, docPath)) continue;
      const t = textOf(file);
      if (t == null) continue;
      for (const d of analyzedFile(file, t).decls) if (d.global && d.kind !== 'import' && !globals.has(d.name)) globals.set(d.name, d.kind);
    }
  }
  const declStarts = new Set(a.decls.map(d => d.start));
  a.code.forEach((tok, idx) => {
    if (tok.kind !== 'ident') return;
    const r = analysis.resolveToken(a, idx, tok.start);
    const d = r.targets[0];
    if (d && d.hook) return;   // `as` stays a keyword
    let kind = d ? d.kind : (!r.member && !r.types ? globals.get(tok.text) : null);
    const type = SEM_KIND[kind];
    if (!type) return;
    let mods = 0;
    if (declStarts.has(tok.start)) mods |= 1;
    if (kind === 'constant') mods |= 2;
    const p = doc.positionAt(tok.start);
    builder.push(p.line, p.character, tok.end - tok.start, SEM_TYPES.indexOf(type), mods);
  });
  return builder.build();
});

// ------------------------------------------------------------ formatting
// `Osengine --format -` reads the text from stdin and prints the formatted text to stdout, so unsaved edits
// format too and the file on disk is never touched.
function runFormatter(text) {
  return new Promise(resolve => {
    const eng = resolveEngine();
    const args = ['--format', '-', '--generics', settings.formatGenerics || 'keep'];
    if (settings.formatSemicolons === 'add') args.push('--semicolons', 'add');
    if (settings.formatUseParser === false) args.push('--no-parser');
    let child;
    try {
      child = spawn(eng.exe, args, {
        cwd: settings.engineRoot || eng.root, windowsHide: true,
        env: { ...process.env, OMNISCRIPT_NO_ERROR_LOG: '1' }
      });
    } catch (e) { resolve({ err: String(e.message || e) }); return; }
    const out = [], errs = [];
    let done = false;
    const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* gone */ } finish({ err: 'timed out' }); },
      settings.engineTimeoutMs || 15000);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => errs.push(d));
    child.on('error', e => finish({ err: String(e.message || e) }));
    child.on('close', code => finish(code === 0
      ? { text: Buffer.concat(out).toString('utf8') }
      : { err: Buffer.concat(errs).toString('utf8').trim() || `exit code ${code}` }));
    child.stdin.on('error', () => { /* the engine exited early: reported by 'close' */ });
    child.stdin.end(text, 'utf8');
  });
}

connection.onDocumentFormatting(async ({ textDocument }) => {
  const doc = documents.get(textDocument.uri);
  if (!doc) return [];
  const text = doc.getText();
  const r = await runFormatter(text);
  if (typeof r.text !== 'string') {
    connection.console.warn(`OmniScript formatter failed: ${r.err}`);
    if (/ENOENT/.test(String(r.err))) {
      connection.window.showWarningMessage('OmniScript: Osengine was not found, so the document was not formatted. Set omniscript.enginePath.');
    } else {
      connection.window.showWarningMessage('OmniScript: formatting failed (see the OmniScript output panel). An engine built before --format existed cannot format.');
    }
    return [];
  }
  let out = r.text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (text.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  if (out === text) return [];
  if (!out.trim() && text.trim()) return [];   // never replace a document with nothing
  return [TextEdit.replace(Range.create(doc.positionAt(0), doc.positionAt(text.length)), out)];
});

documents.listen(connection);
connection.listen();