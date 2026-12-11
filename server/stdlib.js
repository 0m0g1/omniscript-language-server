// server/stdlib.js
// Pure logic (no vscode imports). Parses the markdown printed by
//   Osengine.exe --doc-list standard/1/std.os
// Layout (from DocGen.cpp, listLibraryDocs):
//   ## std/Audio
//   <optional one-line module summary>
//   - `struct Engine` — summary | _(no doc comment)_
//   - `Engine.init() => bool` — ...        (method:  Owner.name(...))
//   - `Engine.mem: void* = nullptr` — ...  (field:   Owner.name: type)
//   - `function nowNs() => i64` — ...      (free function, signature as written)
//   - `public module CMem = import "standard/1/c/mem.os"` — ...

const ANSI = /\x1b\[[0-9;]*m/g;
const NO_DOC = '(no doc comment)';

function stemOf(p) {
  const base = String(p).replace(/\\/g, '/').split('/').pop() || '';
  return base.replace(/\.[^.]+$/, '');
}

function parseItem(sigRaw, summaryRaw) {
  let sig = sigRaw.trim();
  const summary = summaryRaw && !summaryRaw.includes(NO_DOC) ? summaryRaw.trim() : '';
  const stripped = sig.replace(/^(?:public|private|protected)\s+/, '');
  let m;

  if ((m = /^module\s+(\w+)\s*=\s*import\s*"([^"]*)"/.exec(stripped))) {
    return { kind: 'module', name: m[1], owner: '', sig, summary, path: m[2] };
  }
  if ((m = /^(?:abstract\s+|final\s+)?(struct|class|enum)(?:\s+class)?\s+(\w+)/.exec(stripped))) {
    return { kind: m[1], name: m[2], owner: '', sig, summary };
  }
  if ((m = /^(?:function|fn)\s+(\w+)/.exec(stripped))) {
    return { kind: 'function', name: m[1], owner: '', sig, summary };
  }
  if ((m = /^(const|let)\s+(\w+)/.exec(stripped))) {
    return { kind: m[1] === 'const' ? 'constant' : 'variable', name: m[2], owner: '', sig, summary };
  }
  // Owner.member  (owner may carry generics: List<T>.push(...))
  if ((m = /^([A-Za-z_]\w*)(?:<[^>]*>)?\.(\w+)(.*)$/.exec(stripped))) {
    const rest = m[3].trimStart();
    const callable = rest.startsWith('(') || rest.startsWith('<');
    return { kind: callable ? 'method' : 'field', name: m[2], owner: m[1], sig, summary };
  }
  // Bare callable without a keyword
  if ((m = /^(\w+)\s*[(<]/.exec(stripped))) {
    return { kind: 'function', name: m[1], owner: '', sig, summary };
  }
  return null;
}

function parseDocList(raw) {
  const lines = raw.replace(ANSI, '').split(/\r?\n/);
  const sections = [];
  let cur = null;
  const itemRe = /^- `(.+)`(?:\s+—\s+(.*))?\s*$/;

  for (const line of lines) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      const name = h[1];
      cur = { name, last: name.split('/').pop(), summary: '', items: [] };
      sections.push(cur);
      continue;
    }
    if (!cur) continue;
    const it = itemRe.exec(line);
    if (it) {
      const item = parseItem(it[1], it[2] || '');
      if (item) { item.section = cur; cur.items.push(item); }
    } else if (line.trim() && !cur.items.length && !line.startsWith('#')) {
      cur.summary = line.trim();
    }
  }
  return buildIndex(sections);
}

function buildIndex(sections) {
  const byLast = new Map();   // lower(last segment) -> [section]
  const owners = new Map();   // owner type name -> [item]
  const moduleAliasByPath = new Map(); // normalized path -> alias (from the root `public module X = import "..."`)
  const modules = new Map();           // alias -> { alias, path (as written), summary }
  let count = 0;
  for (const s of sections) {
    const k = s.last.toLowerCase();
    if (!byLast.has(k)) byLast.set(k, []);
    byLast.get(k).push(s);
    for (const it of s.items) {
      count++;
      if (it.owner) {
        if (!owners.has(it.owner)) owners.set(it.owner, []);
        owners.get(it.owner).push(it);
      } else if (it.kind === 'module' && it.path) {
        moduleAliasByPath.set(it.path.replace(/\\/g, '/').toLowerCase(), it.name);
        if (!modules.has(it.name)) modules.set(it.name, { alias: it.name, path: it.path, summary: it.summary });
      }
    }
  }
  return { sections, byLast, owners, moduleAliasByPath, modules, count };
}

// ---------------------------------------------------------------- document context
// What the current document imports. Unaliased `import "p"` is namespaced under the
// file stem; `include` and `import *` flatten into the global namespace.
function documentImports(text) {
  const aliases = new Map(); // alias -> path
  const flat = [];           // paths
  let m;
  const a = /\bmodule\s+(\w+)\s*=\s*import\s*"([^"]+)"/g;
  while ((m = a.exec(text))) aliases.set(m[1], m[2]);
  const b = /\bimport\s*"([^"]+)"\s*as\s+(\w+)/g;
  while ((m = b.exec(text))) aliases.set(m[2], m[1]);
  const c = /\bimport\s*(?:\{[^}]*\}|\*)\s*from\s*"([^"]+)"/g;
  while ((m = c.exec(text))) flat.push(m[1]);
  const d = /\binclude\s*"([^"]+)"/g;
  while ((m = d.exec(text))) flat.push(m[1]);
  const e = /\bimport\s*"([^"]+)"\s*(?!as\b)(?=;)/g; // plain import with no alias
  while ((m = e.exec(text))) aliases.set(stemOf(m[1]), m[1]);
  return { aliases, flat };
}

// Sections that correspond to an imported path.
function sectionsForPath(index, p, aliasHint) {
  const stem = stemOf(p).toLowerCase();
  const wanted = new Set([stem]);
  const rootAlias = index.moduleAliasByPath.get(String(p).replace(/\\/g, '/').toLowerCase());
  if (rootAlias) wanted.add(rootAlias.toLowerCase());
  if (aliasHint) wanted.add(aliasHint.toLowerCase());
  const out = [];
  for (const w of wanted) for (const s of index.byLast.get(w) || []) if (!out.includes(s)) out.push(s);
  return out;
}

// Free (ownerless) items of the given sections.
function freeItems(sections) {
  const out = [];
  for (const s of sections) for (const it of s.items) if (!it.owner && it.kind !== 'module') out.push(it);
  return out;
}

// Members of a type, optionally restricted to the sections a qualifier points at.
function membersOf(index, typeName, sections) {
  const all = index.owners.get(typeName) || [];
  let picked = sections && sections.length ? all.filter(it => sections.includes(it.section)) : all;
  if (!picked.length) picked = all;
  const seen = new Set();
  return picked.filter(it => { const k = it.kind + ':' + it.name; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Find the declared/inferred type of variable `name` in text before `offset`.
// Handles:  name: T   name: Mod.T   name: T*   let name = T(...)   let name = new T(..)
function receiverType(text, offset, name) {
  const before = text.slice(0, offset);
  const re = new RegExp(
    '\\b' + name + '\\s*(?::\\s*(?:volatile\\s+)?(?:(\\w+)\\.)?([A-Za-z_]\\w*)|=\\s*(?:new\\s+)?(?:(\\w+)\\.)?([A-Z]\\w*)\\s*[({])', 'g');
  let m, last = null;
  while ((m = re.exec(before))) last = m;
  if (!last) return null;
  return { qualifier: last[1] || last[3] || null, type: last[2] || last[4] };
}

// Resolve `name.` to a list of items (module contents or type members).
function resolveQualifier(index, text, offset, name) {
  const imp = documentImports(text);
  // `Alias.Type.` (e.g. `Random.Random.`): members of that type, even when Type has the same name as a module
  const outer = new RegExp('([A-Za-z_]\\w*)\\.' + name + '$').exec(text.slice(Math.max(0, offset - 128), offset));
  if (outer && imp.aliases.has(outer[1])) {
    const secs = sectionsForPath(index, imp.aliases.get(outer[1]), outer[1]);
    if (freeItems(secs).some(it => it.name === name && /^(struct|class|enum)$/.test(it.kind))) {
      return { items: membersOf(index, name, secs), via: 'type', type: name };
    }
  }
  if (imp.aliases.has(name)) {
    const secs = sectionsForPath(index, imp.aliases.get(name), name);
    // A module with a type of its own name (Random, String, ...) also lists that type's members.
    const free = freeItems(secs);
    const own = free.some(it => it.name === name && /^(struct|class|enum)$/.test(it.kind))
      ? membersOf(index, name, secs) : [];
    if (secs.length) return { items: free.concat(own), via: 'module' };
  }
  const rt = receiverType(text, offset, name);
  if (rt) {
    let secs = null;
    if (rt.qualifier && imp.aliases.has(rt.qualifier)) secs = sectionsForPath(index, imp.aliases.get(rt.qualifier), rt.qualifier);
    const items = membersOf(index, rt.type, secs);
    if (items.length) return { items, via: 'type', type: rt.type };
  }
  // `Type.` used directly (static-style) or an alias we don't know
  const direct = membersOf(index, name, null);
  if (direct.length) return { items: direct, via: 'type', type: name };
  return null;
}

// Free items reachable without a qualifier: everything from include/import * files.
function unqualifiedItems(index, text) {
  const imp = documentImports(text);
  const secs = [];
  for (const p of imp.flat) for (const s of sectionsForPath(index, p)) if (!secs.includes(s)) secs.push(s);
  return freeItems(secs);
}

// Every module path the library exposes (for completion inside import "...").
function importPaths(index) {
  const out = [];
  for (const [p] of index.moduleAliasByPath) out.push(p);
  return out;
}

// Library modules that could be auto-imported as `module Alias = import "path";`.
// `known` = { aliases:Set, paths:Set } already available to the file; those are skipped.
function importCandidates(index, known) {
  const out = [];
  for (const m of index.modules.values()) {
    if (known.aliases.has(m.alias)) continue;
    if (known.paths.has(String(m.path).replace(/\\/g, '/').toLowerCase())) continue;
    out.push(m);
  }
  return out;
}

// Hover lookup. qualifier is the identifier before a '.', or null.
function findForHover(index, text, offset, word, qualifier) {
  if (qualifier) {
    const r = resolveQualifier(index, text, offset, qualifier);
    if (r) {
      const hit = r.items.find(it => it.name === word);
      if (hit) return hit;
    }
    return null;
  }
  const imp = documentImports(text);
  if (imp.aliases.has(word)) {
    const secs = sectionsForPath(index, imp.aliases.get(word), word);
    return { kind: 'module', name: word, owner: '', sig: `module ${word} = import "${imp.aliases.get(word)}"`, summary: (secs[0] && secs[0].summary) || '' };
  }
  const flat = unqualifiedItems(index, text).find(it => it.name === word);
  if (flat) return flat;
  // A method call on a variable: hover on `x` itself shows its type
  return null;
}

module.exports = {
  parseDocList, documentImports, resolveQualifier, unqualifiedItems,
  importPaths, importCandidates, findForHover, stemOf, sectionsForPath, freeItems, membersOf
};