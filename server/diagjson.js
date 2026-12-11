// server/diagjson.js
// Pure: reads the engine's `--diag-json` output (one JSON object per line) and converts it to the same
// shape analysis.engineToDiagnostics returns: { severity (LSP number), line, startCol, endCol, message }
// plus an optional `related` list. Lines that are not JSON are handed back so the text parser can read them.
const path = require('path');
const { pathToFileURL } = require('url');

const SEV = { error: 1, warning: 2, note: 3 };
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

// Splits engine output into diagnostic objects and everything else.
function split(text) {
  const objects = [];
  const rest = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('{') && l.endsWith('}')) {
      try {
        const o = JSON.parse(l);
        if (o && typeof o === 'object' && typeof o.severity === 'string') { objects.push(o); continue; }
      } catch (e) { /* not ours */ }
    }
    rest.push(raw);
  }
  return { objects, rest: rest.join('\n') };
}

// REPORT_ERROR macros append " (in <func> at <file>:<line>)"; strip it like the text parser does.
const stripOrigin = m => String(m).replace(/\s*\(in [^()\s]+ at [^()]+:\d+\)\s*$/, '');

// engine spans are 1-based, end column exclusive; a single point means one character
function toRange(loc) {
  const line = Math.max(0, loc.line - 1);
  const startCol = Math.max(0, loc.col - 1);
  const endLine = Math.max(0, (loc.endLine || loc.line) - 1);
  let endCol = Math.max(0, (loc.endCol || loc.col) - 1);
  if (endLine === line && endCol <= startCol) endCol = startCol + 1;
  return { line, startCol, endLine, endCol };
}

const absFile = (cwd, f) => path.resolve(cwd, f);

// opts: { docPath, cwd, onlyThisFile }
function toDiagnostics(objects, opts) {
  const out = [];
  const errorLines = new Set();   // the engine emits cascades: keep the first error per line
  for (const o of objects) {
    const severity = SEV[o.severity] || 1;
    let message = stripOrigin(o.message);
    if (o.help) message += '\nhelp: ' + o.help;
    const loc = o.location;
    let line = 0, startCol = 0, endLine = 0, endCol = 1;
    if (loc && loc.file) {
      if (!same(absFile(opts.cwd, loc.file), path.resolve(opts.docPath))) continue;   // another file: not shown here
      ({ line, startCol, endLine, endCol } = toRange(loc));
    } else if (opts.onlyThisFile || severity !== 1) {
      continue;   // no location and not the file being linted directly: nothing sensible to attach it to
    }
    if (severity === 1) {
      if (errorLines.has(line)) continue;
      errorLines.add(line);
    }
    const related = [];
    for (const r of o.related || []) {
      if (!r || !r.location || !r.location.file) continue;
      const rr = toRange(r.location);
      related.push({
        uri: pathToFileURL(absFile(opts.cwd, r.location.file)).toString(),
        range: { start: { line: rr.line, character: rr.startCol }, end: { line: rr.endLine, character: rr.endCol } },
        message: stripOrigin(r.message || '')
      });
    }
    // Optional `fixes`: [{ title, edits: [{ file, line, col, endLine, endCol, old, text }] }], positions like `location`.
    // Kept only when every edit is in this file.
    const fixes = (o.fixes || []).filter(f => f && f.title && Array.isArray(f.edits) && f.edits.length &&
      f.edits.every(e => e && e.file && typeof e.old === 'string' && typeof e.text === 'string' &&
        same(absFile(opts.cwd, e.file), path.resolve(opts.docPath))))
      .map(f => ({ title: f.title, isPreferred: f.isPreferred !== false, edits: f.edits.map(e => {
        const start = { line: e.line - 1, character: e.col - 1 };
        return { range: { start, end: { line: (e.endLine || e.line) - 1, character: e.endCol - 1 } }, old: e.old, newText: e.text };
      }) }));
    out.push({ severity, line, startCol, endLine, endCol, message, related, fixes });
  }
  return out;
}

module.exports = { split, toDiagnostics, stripOrigin };