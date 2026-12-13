// server/analysis.js
// Pure logic (no vscode imports) so it can be unit-tested with plain node.
const path = require('path');

// ---------------------------------------------------------------- lexer
// Token: { kind, text, start, end }  kind: ident|number|string|char|template|comment|punct
// Handles nestable /* /* */ */, ///, "..." (newlines allowed; the engine decides
// whether that is legal), r"raw", 'c', `template ${..}`.
function lex(text) {
  const tokens = [];
  const problems = []; // { start, end, message, severity }
  const n = text.length;
  let i = 0;
  const isIdStart = c => /[A-Za-z_]/.test(c);
  const isId = c => /[A-Za-z0-9_]/.test(c);

  while (i < n) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }

    if (c === '/' && text[i + 1] === '/') {
      const s = i;
      while (i < n && text[i] !== '\n') i++;
      tokens.push({ kind: 'comment', text: text.slice(s, i), start: s, end: i, doc: text.startsWith('///', s) });
      continue;
    }

    if (c === '/' && text[i + 1] === '*') {
      const s = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2; }
        else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      if (depth > 0) {
        problems.push({ start: s, end: s + 2, severity: 1,
          message: `Unterminated block comment (${depth} level${depth > 1 ? 's' : ''} still open). Block comments nest.` });
      }
      tokens.push({ kind: 'comment', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    if (c === 'r' && text[i + 1] === '"' && !(i > 0 && isId(text[i - 1]))) {
      const s = i;
      i += 2;
      while (i < n && text[i] !== '"') i++;
      if (i >= n) problems.push({ start: s, end: s + 2, severity: 1, message: 'Unterminated raw string' });
      else i++;
      tokens.push({ kind: 'string', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    if (c === '"') {
      const s = i;
      i++;
      while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (i >= n) { i = n; problems.push({ start: s, end: s + 1, severity: 1, message: 'Unterminated string literal' }); }
      else i++;
      tokens.push({ kind: 'string', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    if (c === '`') {
      const s = i;
      i++;
      while (i < n && text[i] !== '`') i += text[i] === '\\' ? 2 : 1;
      if (i >= n) { i = n; problems.push({ start: s, end: s + 1, severity: 1, message: 'Unterminated template string' }); }
      else i++;
      tokens.push({ kind: 'template', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    if (c === "'") {
      const s = i;
      i++;
      while (i < n && text[i] !== "'" && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      if (text[i] === "'") i++;
      else problems.push({ start: s, end: s + 1, severity: 1, message: 'Unterminated char literal' });
      tokens.push({ kind: 'char', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    if (/[0-9]/.test(c)) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
      const s = i;
      i += m[0].length;
      tokens.push({ kind: 'number', text: m[0], start: s, end: i });
      continue;
    }

    if (isIdStart(c)) {
      const s = i;
      while (i < n && isId(text[i])) i++;
      tokens.push({ kind: 'ident', text: text.slice(s, i), start: s, end: i });
      continue;
    }

    const three = text.substr(i, 3);
    if (three === '...' || three === '..<') {   // match ranges: 4...9 (inclusive), 10..<20 (exclusive); `...` also variadics
      tokens.push({ kind: 'punct', text: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = text.substr(i, 2);
    if (two === '->' || two === '=>') {
      tokens.push({ kind: 'punct', text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', text: c, start: i, end: i + 1 });
    i++;
  }
  return { tokens, problems };
}

// ---------------------------------------------------------------- local diagnostics
function localDiagnostics(text) {
  const { tokens, problems } = lex(text);
  const out = problems.slice();
  const code = tokens.filter(t => t.kind !== 'comment');

  // bracket matching
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  for (const t of code) {
    if (t.kind !== 'punct') continue;
    if ('([{'.includes(t.text)) stack.push(t);
    else if (pairs[t.text]) {
      const top = stack.pop();
      if (!top || top.text !== pairs[t.text]) {
        out.push({ start: t.start, end: t.end, severity: 1, message: `Unmatched '${t.text}'` });
        if (top) stack.push(top);
      }
    }
  }
  for (const t of stack) out.push({ start: t.start, end: t.end, severity: 1, message: `Unclosed '${t.text}'` });

  // try / catch / match checks. Supported syntax: `->`, async, try/catch/throw, `match` (statement or expression), closures.
  const closeOf = new Map();
  {
    const st = [];
    code.forEach((t, i) => {
      if (t.kind !== 'punct') return;
      if (t.text === '(' || t.text === '[' || t.text === '{') st.push(i);
      else if (t.text === ')' || t.text === ']' || t.text === '}') { const o = st.pop(); if (o !== undefined) closeOf.set(o, i); }
    });
  }
  const nl = (a, b) => text.slice(a.end, b.start).includes('\n');
  const err = (t, message, severity = 1, extra) => out.push(Object.assign({ start: t.start, end: t.end, severity, message }, extra));

  for (let k = 0; k < code.length; k++) {
    const t = code[k];
    if (t.kind !== 'ident') continue;
    const next = code[k + 1];
    const prev = code[k - 1];
    if (prev && (prev.text === '.' || prev.text === '->')) continue;

    // ---- struct D : Base  (only `class` has inheritance)
    if (t.text === 'struct' && next && next.kind === 'ident') {
      let j = k + 2, d = 0;
      if (code[j] && code[j].text === '<') {
        for (; j < code.length && j < k + 80; j++) {
          if (code[j].text === '<') d++;
          else if (code[j].text === '>') { d--; if (d === 0) { j++; break; } }
          else if (code[j].text === '{' || code[j].text === ';') break;
        }
      }
      if (code[j] && code[j].text === ':') err(code[j], 'A struct cannot have a base. Only `class` has inheritance: `class D : Base { }`.', 1, { code: 'struct-base', kwStart: t.start, kwEnd: t.end });
    }

    // ---- catch
    if (t.text === 'catch' && next && (next.text === '(' || next.text === '{')) {
      if (!prev || prev.text !== '}') err(t, '`catch` must follow a `try { }` block or another `catch` clause.');
      if (next.text === '(' && closeOf.has(k + 1)) {
        const c = closeOf.get(k + 1);
        const inner = code.slice(k + 2, c);
        if (inner.length === 0 || !inner.some(x => x.text === ':')) {
          err(inner.length ? inner[0] : next, 'A catch clause needs a type: `catch (e: T) { }`. Use `catch { }` to catch anything.', 1, { code: 'catch-type', empty: inner.length === 0 });
        }
        const bo = code[c + 1];
        if (!bo || bo.text !== '{') err(code[c] || t, 'Expected `{` after the catch clause.');
      } else if (next.text === '{' && closeOf.has(k + 1)) {
        const after = code[closeOf.get(k + 1) + 1];
        if (after && after.kind === 'ident' && after.text === 'catch') err(after, '`catch { }` catches anything, so it must be the last clause.');
      }
    }

    // ---- try
    if (t.text === 'try' && next && next.text === '{' && closeOf.has(k + 1)) {
      const after = code[closeOf.get(k + 1) + 1];
      if (!after || !(after.kind === 'ident' && (after.text === 'catch' || after.text === 'finally'))) {
        err(t, '`try` block has no `catch` clause.', 2, { code: 'try-no-catch', insertAt: code[closeOf.get(k + 1)].end });
      }
    }

    // ---- match (statement form only; contextual keyword: only before `(` ... `) {`)
    if (t.text === 'match' && next && next.text === '(' && closeOf.has(k + 1)) {
      const c = closeOf.get(k + 1);
      const bo = code[c + 1];
      if (!bo || bo.text !== '{' || !closeOf.has(c + 1)) continue; // an ordinary call named match(...)
      const end = closeOf.get(c + 1);
      let i = c + 2;
      if (i >= end) { err(t, '`match` has no arms.'); continue; }
      let sawDefault = false;
      let wellFormed = true;
      let guard = 0;
      // match as an expression: `let m = match (v) { 1 => 10, _ => 0 };`
      const isExpr = !!(prev && ['=', '(', ',', '[', '?', 'return'].includes(prev.text));
      if (isExpr) {
        const inner = code.slice(k + 2, c);
        if (inner.length === 1 && (inner[0].kind === 'number' || inner[0].kind === 'string' || inner[0].kind === 'char')) {
          err(inner[0], 'The value of a `match` expression must be a variable or a field. Store the value first.');
        } else if (inner.some(x => x.text === '(')) {
          err(inner[0], 'The value of a `match` expression must be a variable or a field, not a call. Store the value first.');
        }
      }
      while (i < end && guard++ < 500) {
        // pattern: tokens up to `=>` at depth 0
        const first = code[i];
        let j = i, depth = 0, arrow = -1;
        for (; j < end; j++) {
          const x = code[j].text;
          if (x === '(' || x === '[' || x === '{') depth++;
          else if (x === ')' || x === ']' || x === '}') depth--;
          else if (x === '=>' && depth === 0) { arrow = j; break; }
        }
        if (arrow < 0) { wellFormed = false; break; } // not shaped like an arm: leave it to the engine
        const pat = code.slice(i, arrow);
        const isDefault = pat.length === 1 && pat[0].text === '_';
        if (pat.some(x => x.text === '_') && !isDefault) err(pat.find(x => x.text === '_'), '`_` cannot be mixed with other patterns.');
        if (sawDefault) err(first, 'This arm comes after `_`, so it can never match. `_` must be last.');
        if (isDefault) sawDefault = true;
        // arm body: a `{ }` block, or one statement ending at `,` or a line break
        let b = arrow + 1;
        if (b >= end) { err(code[arrow], 'Expected a statement after `=>`.'); break; }
        if (code[b].text === '{' && closeOf.has(b)) b = closeOf.get(b) + 1;
        else {
          depth = 0;
          for (; b < end; b++) {
            const x = code[b].text;
            if (depth === 0 && x === ',') break;
            if (x === '(' || x === '[' || x === '{') depth++;
            else if (x === ')' || x === ']' || x === '}') depth--;
            if (depth === 0 && b + 1 < end && nl(code[b], code[b + 1]) && !(code[b + 1].text === '.' || code[b + 1].text === '->')) { b++; break; }
          }
        }
        if (code[b] && code[b].text === ',') b++;
        i = b;
      }
      if (isExpr && wellFormed && !sawDefault) err(t, 'A `match` expression needs a default arm: `_ => value`.', 1, { code: 'match-default', insertAt: code[end - 1].end, comma: code[end - 1].text === ',', multiline: nl(code[end - 1], code[end]) });
    }
  }
  try { out.push(...safetyDiagnostics(text)); } catch (e) { /* an analysis bug must not drop the other diagnostics */ }
  return out;
}

// ---------------------------------------------------------------- safety (PROVISIONAL: the `safe` design is not committed yet)
// `safe` regions (soft keyword, OMNISCRIPT_SAFETY_GUIDE 3.1): `safe;` (rest of the enclosing block / file), `safe { }`, `safe function|fn f(..) { }`.
// Returns [{ start, end }] offsets. `safe` used as an ordinary name (`let safe = 1;`) is ignored.
function safeRegions(text) {
  const code = lex(text).tokens.filter(t => t.kind !== 'comment');
  const close = new Map();
  const encl = new Array(code.length).fill(-1); // index of the enclosing '{' (or -1)
  const st = [];
  code.forEach((t, i) => {
    encl[i] = st.length ? st[st.length - 1] : -1;
    if (t.kind !== 'punct') return;
    if (t.text === '(' || t.text === '[' || t.text === '{') st.push(i);
    else if (t.text === ')' || t.text === ']' || t.text === '}') { const o = st.pop(); if (o !== undefined) close.set(o, i); }
  });
  const out = [];
  for (let k = 0; k < code.length; k++) {
    const t = code[k];
    if (t.kind !== 'ident' || t.text !== 'safe') continue;
    const prev = code[k - 1], next = code[k + 1];
    if (!next || (prev && (prev.text === '.' || prev.text === '->'))) continue;
    if (next.text === ';' && (!prev || prev.text === ';' || prev.text === '}' || prev.text === '{')) {
      const o = encl[k];
      out.push({ start: t.start, end: o >= 0 && close.has(o) ? code[close.get(o)].end : text.length });
    } else if (next.text === '{' && close.has(k + 1)) {
      out.push({ start: t.start, end: code[close.get(k + 1)].end });
    } else if (next.text === 'function' || next.text === 'fn') {
      let depth = 0;
      for (let j = k + 1; j < code.length && j < k + 300; j++) {
        const x = code[j].text;
        if (x === '(' || x === '[') depth++;
        else if (x === ')' || x === ']') depth--;
        else if (depth === 0 && x === ';') break;
        else if (depth === 0 && x === '{') { if (close.has(j)) out.push({ start: t.start, end: code[close.get(j)].end }); break; }
      }
    }
  }
  return out;
}

const RAW_ALLOC = new Set(['malloc', 'calloc', 'realloc', 'free']);
const SAFE_BANNED = { asm: 'inline `asm`', volatile: '`volatile`', packed: '`packed`', interrupt: '`interrupt` functions', naked: '`naked` functions' };

// Checks that depend on `safe` regions plus constant-value checks that are useful everywhere.
// Inside `safe`: errors. Outside: constant division by zero and a constant index outside a fixed array are warnings.
function safetyDiagnostics(text) {
  const out = [];
  const seen = new Set();
  const add = (t, message, severity, extra) => {
    const key = t.start + ':' + message;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(Object.assign({ start: t.start, end: t.end, severity, message, hint: severity === 2 }, extra));
  };
  const code = lex(text).tokens.filter(t => t.kind !== 'comment');
  const regions = safeRegions(text);
  const inSafe = off => regions.some(r => off >= r.start && off < r.end);

  // ---- constant division by zero / constant index outside a fixed array (all code)
  let a = null;
  try { a = analyze(text); } catch (e) { a = null; }
  for (let k = 1; k < code.length - 1; k++) {
    const t = code[k];
    const sev = inSafe(t.start) ? 1 : 2;
    if (t.kind === 'punct' && (t.text === '/' || t.text === '%' || t.text === '/=' || t.text === '%=') && code[k + 1].kind === 'number' && /^0+$/.test(code[k + 1].text)) {
      add(code[k + 1], 'Division by constant zero.', sev);
    }
    if (a && t.kind === 'punct' && t.text === '[' && code[k - 1].kind === 'ident' && !(code[k - 2] && (code[k - 2].text === '.' || code[k - 2].text === '->'))) {
      const idxTok = code[k + 1];
      let neg = false, num = idxTok;
      if (idxTok.text === '-' && code[k + 2] && code[k + 2].kind === 'number') { neg = true; num = code[k + 2]; }
      const close = code[k + (neg ? 3 : 2)];
      if (num.kind !== 'number' || !/^\d+$/.test(num.text) || !close || close.text !== ']') continue;
      const decl = lookupPlain(a, code[k - 1].text, t.start).find(d => (d.kind === 'variable' || d.kind === 'constant') && d.annotText);
      if (!decl) continue;
      const m = /\[\s*(\d+)\s*\]\s*$/.exec(decl.annotText) || /^\[\s*(\d+)\s*\]/.exec(decl.annotText);
      if (!m) continue;
      const n = parseInt(m[1], 10);
      const v = neg ? -parseInt(num.text, 10) : parseInt(num.text, 10);
      if (v < 0 || v >= n) add(num, `Index ${v} is outside the array \`${code[k - 1].text}\` (valid indexes 0 to ${n - 1}).`, sev);
    }
  }

  // ---- `match` over an enum inside `safe` must name every member or have `_` (safety guide 3.2 rule 5)
  if (a && regions.length) {
    const cl = new Map();
    { const stk = []; code.forEach((t, i) => { if (t.kind !== 'punct') return;
        if (t.text === '(' || t.text === '[' || t.text === '{') stk.push(i);
        else if (t.text === ')' || t.text === ']' || t.text === '}') { const o = stk.pop(); if (o !== undefined) cl.set(o, i); } }); }
    for (let k = 0; k < code.length - 3; k++) {
      const t = code[k];
      if (t.kind !== 'ident' || t.text !== 'match' || code[k + 1].text !== '(' || !cl.has(k + 1) || !inSafe(t.start)) continue;
      const c = cl.get(k + 1);
      if (!code[c + 1] || code[c + 1].text !== '{' || !cl.has(c + 1)) continue;
      const end = cl.get(c + 1);
      let i = c + 2, depthGuard = 0, hasDefault = false, enumName = null, mixed = false;
      const covered = new Set();
      while (i < end && depthGuard++ < 500) {
        let j = i, depth = 0, arrow = -1;
        for (; j < end; j++) {
          const x = code[j].text;
          if (x === '(' || x === '[' || x === '{') depth++;
          else if (x === ')' || x === ']' || x === '}') depth--;
          else if (x === '=>' && depth === 0) { arrow = j; break; }
        }
        if (arrow < 0) { mixed = true; break; }
        // alternatives separated by ',' : Color.Red, Color.Green
        let alt = [];
        const flush = () => {
          if (alt.length === 1 && alt[0].text === '_') hasDefault = true;
          else if (alt.length === 3 && alt[0].kind === 'ident' && alt[1].text === '.' && alt[2].kind === 'ident') {
            if (enumName && enumName !== alt[0].text) mixed = true;
            enumName = alt[0].text; covered.add(alt[2].text);
          } else if (alt.length) mixed = true;
          alt = [];
        };
        for (let p = i; p < arrow; p++) { if (code[p].text === ',') flush(); else alt.push(code[p]); }
        flush();
        let b = arrow + 1;
        if (code[b] && code[b].text === '{' && cl.has(b)) b = cl.get(b) + 1;
        else {
          let d2 = 0;
          for (; b < end; b++) {
            const x = code[b].text;
            if (d2 === 0 && x === ',') break;
            if (x === '(' || x === '[' || x === '{') d2++;
            else if (x === ')' || x === ']' || x === '}') d2--;
            if (d2 === 0 && b + 1 < end && text.slice(code[b].end, code[b + 1].start).includes('\n')) { b++; break; }
          }
        }
        if (code[b] && code[b].text === ',') b++;
        i = b;
      }
      if (hasDefault || mixed || !enumName) continue;
      const members = a.decls.filter(d => d.kind === 'enumMember' && d.container === enumName).map(d => d.name);
      const missing = members.filter(m => !covered.has(m));
      if (members.length && missing.length) add(t, `\`match\` over \`${enumName}\` is not exhaustive in \`safe\` code: missing ${missing.join(', ')}. Add the arms or \`_\`.`, 1, { code: 'match-exhaustive', missing, enumName, insertAt: code[end - 1].end, comma: code[end - 1].text === ',', multiline: text.slice(code[end - 1].end, code[end].start).includes('\n'), isExpr: !!(code[k - 1] && ['=', '(', ',', '[', '?', 'return'].includes(code[k - 1].text)) });
    }
  }

  // ---- rules that only apply inside `safe`
  for (const r of regions) {
    const idx = [];
    code.forEach((t, i) => { if (t.start >= r.start && t.end <= r.end) idx.push(i); });
    const ptrNames = new Set();
    for (const k of idx) {
      const t = code[k];
      if (t.kind !== 'ident' || (code[k - 1] && (code[k - 1].text === '.' || code[k - 1].text === '->'))) continue;
      if (code[k + 1] && code[k + 1].text === ':' && code[k - 1] && ['(', ',', 'let', 'const', 'var'].includes(code[k - 1].text)) {
        let j = k + 2, depth = 0, star = false, bracket = false;
        for (; j < code.length && j < k + 40; j++) {
          const x = code[j].text;
          if (x === '(' || x === '<') depth++;
          else if (x === ')' || x === '>') { if (depth === 0) break; depth--; }
          else if (depth === 0 && (x === ',' || x === '=' || x === ';' || x === '{')) break;
          if (x === '*') star = true;
          if (x === '[') bracket = true;
          if (x === 'fn' || x === 'closure') { star = false; break; }
        }
        if (star && !bracket) ptrNames.add(t.text);
      }
      if (code[k + 1] && code[k + 1].text === '=' && code[k + 2] && code[k + 2].text === '&' && code[k - 1] && code[k - 1].text === 'let') ptrNames.add(t.text);
    }
    for (const k of idx) {
      const t = code[k];
      const prev = code[k - 1], next = code[k + 1];
      if (t.kind !== 'ident') continue;
      const member = prev && (prev.text === '.' || prev.text === '->');
      if (!member && SAFE_BANNED[t.text] && (t.text !== 'asm' || (next && (next.text === '(' || next.text === '{' || next.text === 'att' || next.text === 'intel')))) {
        add(t, `${SAFE_BANNED[t.text]} is not allowed in \`safe\` code.`, 1);
      }
      if (RAW_ALLOC.has(t.text) && next && next.text === '(') add(t, `Raw \`${t.text}\` is not allowed in \`safe\` code.`, 1);
      if (t.text === 'as' && !member) {
        let j = k + 1;
        while (code[j] && code[j].kind === 'ident' && ['volatile', 'const'].includes(code[j].text)) j++;
        if (code[j] && code[j].kind === 'ident') {
          j++;
          while (code[j] && code[j].text === '.' && code[j + 1] && code[j + 1].kind === 'ident') j += 2;
          const star = code[j];
          const after = code[j + 1];
          if (star && star.text === '*' && !(after && (after.kind === 'ident' || after.kind === 'number' || after.text === '('))) {
            add(t, 'A cast to a pointer type is not allowed in `safe` code.', 1);
          }
        }
      }
      if (!member && ptrNames.has(t.text)) {
        const declSite = next && next.text === ':';
        const pp = code[k - 2];
        const binaryBefore = prev && (prev.text === '+' || prev.text === '-') && pp && (pp.kind === 'ident' || pp.kind === 'number' || pp.text === ')' || pp.text === ']');
        if (!declSite && ((next && ['+', '-', '+=', '-=', '++', '--'].includes(next.text)) || binaryBefore || (prev && (prev.text === '++' || prev.text === '--')))) {
          add(t, 'Pointer arithmetic is not allowed in `safe` code.', 1);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- include graph / directives
// Paths from `include "x.os"` statements (comments and strings are lexed properly).
function includePaths(text) {
  const code = lex(text).tokens.filter(t => t.kind !== 'comment');
  const out = [];
  for (let k = 0; k < code.length - 1; k++) {
    if (code[k].kind === 'ident' && code[k].text === 'include' && code[k + 1].kind === 'string') {
      const t = code[k + 1].text;
      out.push(t.startsWith('r"') ? t.slice(2, -1) : t.slice(1, -1));
    }
  }
  return out;
}

// Header comments (first 40 lines):
//   // @entry docs/examples/mini_os/main.os     compile this file through that entry file
//   // @lint-args --target uefi                 extra engine args when THIS file is the compile target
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

// ---------------------------------------------------------------- symbols
// null prototype: a plain object would answer DECL_KINDS['constructor'] with Object.prototype.constructor
const DECL_KINDS = Object.assign(Object.create(null), { function: 'function', struct: 'struct', class: 'class', enum: 'enum', module: 'module', union: 'struct', interface: 'interface', mixin: 'mixin' });

function findSymbols(text) {
  const { tokens } = lex(text);
  const code = tokens.filter(t => t.kind !== 'comment');
  const symbols = [];
  let depth = 0;
  for (let k = 0; k < code.length; k++) {
    const t = code[k];
    if (t.kind === 'punct') {
      if (t.text === '{') depth++;
      else if (t.text === '}') depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.kind !== 'ident') continue;
    const prev = code[k - 1];
    if (prev && (prev.text === '.' || prev.text === '->')) continue;

    if (DECL_KINDS[t.text]) {
      if (t.text === 'class' && prev && prev.text === 'enum') continue;
      let j = k + 1;
      if (t.text === 'enum' && code[j] && code[j].text === 'class') j++;
      const name = code[j];
      if (name && name.kind === 'ident') {
        symbols.push({ name: name.text, kind: DECL_KINDS[t.text], start: name.start, end: name.end, declStart: t.start });
      }
    } else if ((t.text === 'let' || t.text === 'const') && depth === 0) {
      const name = code[k + 1];
      if (name && name.kind === 'ident') {
        symbols.push({ name: name.text, kind: t.text === 'const' ? 'constant' : 'variable', start: name.start, end: name.end, declStart: t.start });
      }
    }
  }
  return symbols;
}

// Collect consecutive `///` lines directly above offset `declStart`.
function docCommentFor(text, declStart) {
  const lines = text.slice(0, declStart).split('\n');
  lines.pop(); // text on the declaration line before the keyword
  const docs = [];
  for (let l = lines.length - 1; l >= 0; l--) {
    const s = lines[l].trim();
    if (s.startsWith('///')) docs.unshift(s.replace(/^\/\/\/\s?/, ''));
    else break;
  }
  return docs.join('\n');
}

// ---------------------------------------------------------------- engine output
const ANSI = /\x1b\[[0-9;]*m/g;

// Parses:
//   syntax error: Unterminated string literal
//     --> docs/examples/test.os:30:28-44
//     ...frame...
//   help: Close the string with a matching quote
// Columns are 1-based, end column exclusive (16 carets for 28-44).
function parseEngineOutput(raw) {
  const lines = raw.replace(ANSI, '').split(/\r?\n/);
  const result = [];
  let pending = null; // header seen, waiting for location
  let last = null;    // last pushed diagnostic (to attach help lines)
  let inHelp = false;

  const headerRe = /^((?:[a-z][a-z/_-]* )*(?:error|warning|note|info)):\s*(.*)$/i;   // 'syntax error', 'type error', 'fatal error', 'I/O error', ...
  const locRe = /^\s*-->\s+(.+):(\d+):(\d+)(?:-(\d+))?\s*$/;

  for (const line of lines) {
    const loc = locRe.exec(line);
    if (loc && pending) {
      last = {
        severity: pending.severity,
        message: pending.message,
        file: loc[1],
        line: parseInt(loc[2], 10),
        col: parseInt(loc[3], 10),
        endCol: loc[4] ? parseInt(loc[4], 10) : null,
        help: []
      };
      result.push(last);
      pending = null;
      inHelp = false;
      continue;
    }
    const help = /^help:\s*(.*)$/.exec(line);
    if (help) {
      if (last && help[1]) last.help.push(help[1]);
      inHelp = true;
      continue;
    }
    if (inHelp && last && /^\d+\.\s/.test(line)) { last.help.push(line.trim()); continue; }

    const h = headerRe.exec(line);
    if (h) {
      const kind = h[1].toLowerCase();
      pending = {
        severity: /warn/.test(kind) ? 2 : /note|info/.test(kind) ? 3 : 1,
        message: h[2].replace(/\s*\(in \w+ at [^)]*\)\s*$/, '').trim()
      };
      last = null;
      inHelp = false;
    }
  }
  return result;
}

// Convert parsed engine diagnostics to LSP-ready ones for one document.
// `lineAt(n)` returns the text of 0-based line n (or undefined).
function engineToDiagnostics(parsed, { docPath, cwd, lineAt, onlyThisFile }) {
  const norm = p => path.resolve(cwd, p).toLowerCase();
  const target = norm(docPath);
  const out = [];
  const seenLines = new Set();
  for (const d of parsed) {
    const msg = d.message + (d.help.length ? '\n' + d.help.join('\n') : '');
    if (norm(d.file) !== target) {
      if (onlyThisFile) continue; // compiled via an entry file: errors elsewhere belong to those files
      out.push({ line: 0, startCol: 0, endCol: 0, severity: d.severity,
        message: `In ${d.file}:${d.line}: ${msg}` });
      continue;
    }
    // The engine emits cascading errors for one root cause; keep the first per line.
    if (seenLines.has(d.line)) continue;
    seenLines.add(d.line);
    const l = d.line - 1;
    const text = lineAt(l) || '';
    const startCol = Math.min(Math.max(d.col - 1, 0), text.length);
    let endCol = d.endCol != null ? d.endCol - 1 : startCol;
    if (endCol <= startCol) {
      const m = /^[A-Za-z0-9_]+/.exec(text.slice(startCol));
      endCol = startCol + (m ? m[0].length : Math.max(1, text.length - startCol));
    }
    out.push({ line: l, startCol, endCol: Math.min(endCol, Math.max(text.length, startCol + 1)),
      severity: d.severity, message: msg });
  }
  return out;
}


// ---------------------------------------------------------------- declarations + go-to-definition
// analyze(text) -> { code, decls }
// decl: { name, kind, start, end, declStart, global, member, container, containerStart, containerEnd,
//         scopeStart, scopeEnd, typeName, base, importPath, origName, bodyStart, bodyEnd }
// kinds: function method struct class interface mixin enum module type variable constant parameter
//        typeparam field enumMember import
const TYPE_KW = Object.assign(Object.create(null), { struct: 'struct', class: 'class', union: 'struct', interface: 'interface', mixin: 'mixin', enum: 'enum', module: 'module' });
const TYPE_KINDS = new Set(['struct', 'class', 'interface', 'mixin', 'enum', 'module', 'type']);
const NOT_METHOD = new Set(['if', 'while', 'for', 'switch', 'match', 'catch', 'return', 'sizeof', 'static_assert', 'asm', 'defer', 'include', 'import', 'function', 'fn', 'closure', 'can', 'new', 'delete', 'throw', 'try']);
const MODS = new Set(['public', 'private', 'protected', 'static', 'constexpr', 'mutable', 'virtual', 'override', 'final', 'abstract',
  'inline', 'noexcept', 'explicit', 'volatile', 'extern', 'async', 'packed', 'interrupt', 'naked', 'intrinsic', 'thread_local']);

function strValue(t) {
  if (!t || (t.kind !== 'string')) return null;
  return t.text.startsWith('r"') ? t.text.slice(2, -1) : t.text.slice(1, -1);
}

// Type text starting at code[j] (`a.B<C, D>*?[3]&`), spaces removed: { text, end } or null.
// A trailing `*`, `&` or `?` is part of the type only when no operand follows it (`x as i64 * 2` is a multiplication).
function typeTextAt(code, j) {
  while (code[j] && code[j].kind === 'ident' && (code[j].text === 'volatile' || code[j].text === 'const')) j++;
  const s0 = j;
  if (!code[j] || code[j].kind !== 'ident') return null;
  j++;
  while (code[j] && code[j].text === '.' && code[j + 1] && code[j + 1].kind === 'ident') j += 2;
  if (code[j] && code[j].text === '<') {
    let d = 0, i = j;
    for (; i < code.length && i < j + 60; i++) {
      const x = code[i].text;
      if (x === '<') d++;
      else if (x === '>') { d--; if (d === 0) break; }
      else if (x === '{' || x === ';') return null;
    }
    if (d !== 0) return null;
    j = i + 1;
  }
  const operandFollows = i => !!code[i] && (code[i].kind === 'ident' || code[i].kind === 'number' || code[i].text === '(');
  for (;;) {
    const x = code[j];
    if (!x) break;
    if ((x.text === '*' || x.text === '&' || x.text === '?') && !operandFollows(j + 1)) j++;
    else if (x.text === '[') {
      let i = j + 1;
      if (code[i] && code[i].kind === 'number') i++;
      if (code[i] && code[i].text === ']') j = i + 1; else break;
    } else break;
  }
  return { text: code.slice(s0, j).map(t => t.text).join(''), end: j };
}

// The expressions inside `${...}` of a template string are code: lex them too, so variables there resolve,
// highlight, rename and complete like anywhere else. Each one is wrapped in `(` `)` to keep it separate.
function templateTokens(t) {
  const out = [], s = t.text;
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] !== '$' || s[i + 1] !== '{') continue;
    let depth = 1, j = i + 2;
    for (; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}' && --depth === 0) break;
    }
    if (depth) break;
    const inner = lex(s.slice(i + 2, j)).tokens.filter(x => x.kind !== 'comment');
    const count = c => inner.filter(x => x.text === c).length;
    if (count('(') === count(')') && count('[') === count(']')) {
      const at = t.start + i + 2, end = t.start + j;
      out.push({ kind: 'punct', text: '(', start: at - 1, end: at });
      for (const x of inner) out.push(Object.assign({}, x, { start: x.start + at, end: x.end + at }));
      out.push({ kind: 'punct', text: ')', start: end, end: end + 1 });
    }
    i = j;
  }
  return out;
}

// `let x: T?`, a `x: T?` parameter or field, `let x = y as T?`, `let x = f()` where f returns `T?`.
function markOptionals(code, decls) {
  const at = new Map(code.map((t, i) => [t.start, i]));
  const returns = new Map(); // function name -> T of its `=> T?`
  for (const d of decls) {
    if (d.kind !== 'function' && d.kind !== 'method') continue;
    let i = at.get(d.start), depth = 0;
    if (i === undefined) continue;
    for (i++; i < code.length; i++) {
      const x = code[i].text;
      if (x === '(') depth++;
      else if (x === ')' && --depth === 0) break;
    }
    const ty = code[i + 1] && code[i + 1].text === '=>' ? typeTextAt(code, i + 2) : null;
    if (ty && ty.text.endsWith('?')) returns.set(d.name, ty.text.slice(0, -1));
  }
  const nameOf = s => s.replace(/<.*>/, '').replace(/[*&\[\]0-9]+$/, '').split('.').pop();
  for (const d of decls) {
    if (!['variable', 'constant', 'parameter', 'field'].includes(d.kind)) continue;
    const i = at.get(d.start);
    if (i === undefined || !code[i + 1]) continue;
    let inner = null;
    if (code[i + 1].text === ':') {
      const ty = typeTextAt(code, i + 2);
      if (ty && ty.text.endsWith('?')) inner = ty.text.slice(0, -1);
    } else if (code[i + 1].text === '=') {
      let e = i + 2, depth = 0;
      for (; e < code.length; e++) {
        const x = code[e].text;
        if (x === '(' || x === '[' || x === '{') depth++;
        else if (x === ')' || x === ']' || x === '}') { if (!depth--) break; }
        else if (!depth && (x === ';' || x === ',')) break;
      }
      if (code[e - 1].text === '?' && code[e - 3] && code[e - 3].text === 'as') inner = code[e - 2].text;
      else if (code[i + 3] && code[i + 3].text === '(' && code[e - 1].text === ')' && returns.has(code[i + 2].text)) inner = returns.get(code[i + 2].text);
    }
    if (inner) { d.optional = inner; d.typeName = nameOf(inner); }
  }
}

// Operator overloads: `can <op> (params) => ret { }`. The lexer gives one token per character (`+=` is `+` `=`),
// so an operator is the longest listed spelling made of adjacent tokens starting at code[j].
const OPERATORS = ['<<=', '>>=', '[]=', '==', '!=', '<=', '>=', '<<', '>>', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '[]',
  '+', '-', '*', '/', '%', '<', '>', '&', '|', '^', '!', '~'];
function opMatch(code, j) {
  for (const op of OPERATORS) {
    let ok = true;
    for (let q = 0; q < op.length && ok; q++) {
      const t = code[j + q];
      ok = !!t && t.kind === 'punct' && t.text === op[q] && (q === 0 || code[j + q - 1].end === t.start);
    }
    if (ok) return { op, n: op.length };
  }
  return null;
}

function analyze(text) {
  const code = [];
  for (const t of lex(text).tokens) {
    if (t.kind === 'comment') continue;
    code.push(t);
    if (t.kind === 'template') code.push(...templateTokens(t));
  }
  const N = text.length;
  const close = new Map(), openOf = new Map();
  {
    const st = [];
    code.forEach((t, i) => {
      if (t.kind !== 'punct') return;
      if (t.text === '{' || t.text === '(' || t.text === '[') st.push(i);
      else if (t.text === '}' || t.text === ')' || t.text === ']') {
        const o = st.pop();
        if (o !== undefined) { close.set(o, i); openOf.set(i, o); }
      }
    });
  }
  const endOf = i => (close.has(i) ? code[close.get(i)].end : N);
  const decls = [];
  const consumed = new Set();
  const containerAt = new Map(); // body '{' index -> decl
  const stack = [];              // frames: { open, container: decl|null }

  const top = () => stack[stack.length - 1];

  // after `<` at index j: index after the matching '>' (or j when it is not a generic list)
  function skipAngles(j) {
    if (!code[j] || code[j].text !== '<') return j;
    let d = 0;
    for (let i = j; i < code.length && i < j + 80; i++) {
      const x = code[i].text;
      if (x === '{' || x === ';') return j;
      if (x === '<') d++;
      else if (x === '>') { d--; if (d === 0) return i + 1; }
    }
    return j;
  }
  // type at j: ident chain a.B.C -> { name: 'C', end }
  function parseType(j) {
    while (code[j] && code[j].kind === 'ident' && (code[j].text === 'volatile' || code[j].text === 'const')) j++;
    if (!code[j] || code[j].kind !== 'ident') return null;
    let name = code[j].text; j++;
    while (code[j] && (code[j].text === '.' || code[j].text === '->') && code[j + 1] && code[j + 1].kind === 'ident') { name = code[j + 1].text; j += 2; }
    return { name, end: j };
  }
  // type of a variable from `: T` or a constructor-looking initialiser
  function typeAfterName(j) {
    const t = code[j];
    if (t && t.text === ':') { const ty = parseType(j + 1); return ty ? ty.name : null; }
    if (t && t.text === '=') {
      let i = j + 1;
      if (code[i] && code[i].text === 'new') { i++; if (code[i] && code[i].text === 'heap') i++; }
      const ty = parseType(i);
      if (ty && /^[A-Z]/.test(ty.name)) {
        const nx = code[skipAngles(ty.end)];
        if (nx && (nx.text === '(' || nx.text === '{' || (code[j + 1] && code[j + 1].text === 'new'))) return ty.name;
      }
    }
    return null;
  }
  function bodyOpenFrom(j) {
    for (let i = j; i < code.length && i < j + 200; i++) {
      const x = code[i].text;
      if (x === '{') return i;
      if (x === ';' || x === '}') return -1;
    }
    return -1;
  }
  function place(d, nameTok) {
    // fills global / member / local placement from the current frame
    d.name = d.name || nameTok.text;
    d.start = nameTok.start; d.end = nameTok.end;
    const f = top();
    if (!f) { d.global = true; d.scopeStart = 0; d.scopeEnd = N; }
    else if (f.container) {
      d.member = true; d.container = f.container.name;
      if (f.container.kind === 'interface') d.ifaceMember = true;
      d.containerStart = f.container.bodyStart; d.containerEnd = f.container.bodyEnd;
      d.scopeStart = d.containerStart; d.scopeEnd = d.containerEnd;
    } else { d.scopeStart = nameTok.start; d.scopeEnd = f.closeEnd; }
    decls.push(d);
    return d;
  }
  const promises = [];   // { type, typeStart, typeEnd, free, ifaces: [{ name, start, end }] }   `C can A, B`
  // interface names after `can` (qualified names allowed): code[from..to)
  function parseIfaceList(from, to) {
    const out = [];
    let i = from;
    while (i < to && code[i] && code[i].kind === 'ident') {
      let last = code[i];
      i++;
      while (code[i] && code[i].text === '.' && code[i + 1] && code[i + 1].kind === 'ident') { last = code[i + 1]; i += 2; }
      out.push({ name: last.text, start: last.start, end: last.end });
      if (code[i] && code[i].text === ',') i++; else break;
    }
    return out;
  }
  // conversion hook at code[ci] == `can`:  can [implicit] as T   ->  { implicit, asIdx, target, end } or null
  function parseHook(ci) {
    let j = ci + 1, implicit = false;
    if (code[j] && code[j].kind === 'ident' && code[j].text === 'implicit') { implicit = true; j++; }
    if (!code[j] || code[j].kind !== 'ident' || code[j].text !== 'as') return null;
    const ty = typeTextAt(code, j + 1);
    if (!ty) return null;
    return { implicit, asIdx: j, target: ty.text, end: ty.end };
  }
  const hookInfo = h => ({ kind: 'method', hook: h.implicit ? 'implicit-as' : 'as', hookTarget: h.target,
    displayName: 'operator ' + (h.implicit ? 'implicit ' : '') + 'as ' + h.target });
  // number of top-level parameters of the list opening at code[po]: unary vs binary is decided by this
  function arityOf(po) {
    const pc = close.get(po);
    if (pc === po + 1) return 0;
    let n = 1, depth = 0;
    for (let i = po + 1; i < pc; i++) {
      const x = code[i].text;
      if (x === '(' || x === '[' || x === '{') depth++;
      else if (x === ')' || x === ']' || x === '}') depth--;
      else if (x === ',' && !depth) n++;
    }
    return n;
  }
  const opInfo = (op, po) => ({ kind: 'method', hook: 'op', hookTarget: op, displayName: 'operator ' + op, arity: arityOf(po) });
  function typeParams(j, d, scopeEnd) {
    if (!code[j] || code[j].text !== '<') return j;
    const e = skipAngles(j);
    if (e === j) return j;
    for (let i = j + 1; i < e - 1; i++) {
      const t = code[i];
      if (t.kind === 'ident' && (code[i - 1].text === '<' || code[i - 1].text === ',') && t.text !== 'extends') {
        decls.push({ name: t.text, kind: 'typeparam', start: t.start, end: t.end, declStart: t.start, scopeStart: d.declStart, scopeEnd });
        consumed.add(i);
      }
    }
    return e;
  }

  // parameter names inside the parens code[po]..code[pclose]
  function declareParams(po, pclose, bodyEnd, extra) {
    let depth = 0;
    for (let i = po + 1; i < pclose; i++) {
      const x = code[i];
      if (x.text === '(' || x.text === '[' || x.text === '<') depth++;
      else if (x.text === ')' || x.text === ']' || x.text === '>') depth--;
      else if (depth === 0 && x.kind === 'ident' && code[i + 1] && code[i + 1].text === ':' &&
               (code[i - 1].text === '(' || code[i - 1].text === ',' || MODS.has(code[i - 1].text) || code[i - 1].text === '...')) {
        const ty = parseType(i + 2);
        decls.push(Object.assign({ name: x.text, kind: 'parameter', start: x.start, end: x.end, declStart: x.start,
          scopeStart: x.start, scopeEnd: bodyEnd, typeName: ty ? ty.name : null }, extra || {}));
        consumed.add(i);
      }
    }
  }
  // `function(x: int) => int { ... }` / `fn(...) ...{ }` at code[k] (keyword): { pj, pclose, bo } or null.
  // A function TYPE (`fn(int) => int`) has no body, so it never matches.
  function lambdaAt(k) {
    const kw = code[k];
    if (!kw || kw.kind !== 'ident' || (kw.text !== 'function' && kw.text !== 'fn')) return null;
    if (code[k - 1] && code[k - 1].text === '=>') return null; // `=> fn(int) => int {` is a return TYPE
    const pj = k + 1;
    if (!code[pj] || code[pj].text !== '(' || !close.has(pj)) return null;
    const pclose = close.get(pj);
    let i = pclose + 1;
    if (code[i] && code[i].text === '=>') i++;
    let depth = 0, angle = 0;
    for (let n = 0; i < code.length && n < 60; i++, n++) {
      const x = code[i].text;
      if (x === '{' && depth === 0 && angle === 0) return { pj, pclose, bo: i };
      if (x === '(' || x === '[') depth++;
      else if (x === ')' || x === ']') { depth--; if (depth < 0) return null; }
      else if (depth === 0 && (x === ';' || x === '=' || x === '}' || (x === ',' && angle === 0))) return null;
      else if (x === '<') angle++;
      else if (x === '>' && angle > 0) angle--;
    }
    return null;
  }
  // Short lambda at code[k] == '(':   (x: int) => int { ... }   |   (x: int) => expr   (expression form only after `=`)
  // Not a call (`f(x) => `), not a match arm (`(1) => ...`): the parameters are empty or `name: type`.
  function shortLambdaAt(k) {
    const prev = code[k - 1];
    if (!prev || !['=', '(', ',', 'return'].includes(prev.text) || !close.has(k)) return null;
    const pclose = close.get(k);
    if (!code[pclose + 1] || code[pclose + 1].text !== '=>') return null;
    const first = code[k + 1];
    if (pclose > k + 1 && !(first.kind === 'ident' && code[k + 2] && code[k + 2].text === ':')) return null;
    const a0 = pclose + 2;
    if (!code[a0] || code[a0].text === '{') return null;
    let i = a0, depth = 0, angle = 0, bo = -1;
    for (let n = 0; i < code.length && n < 60; i++, n++) {
      const x = code[i].text;
      if (x === '{' && depth === 0 && angle === 0) { bo = i; break; }
      if (x === '(' || x === '[') depth++;
      else if (x === ')' || x === ']') { depth--; if (depth < 0) break; }
      else if (depth === 0 && (x === ';' || x === '=' || x === '}' || (x === ',' && angle === 0))) break;
      else if (x === '<') angle++;
      else if (x === '>' && angle > 0) angle--;
    }
    const params = text.slice(code[k].start, code[pclose].end);
    if (bo >= 0 && close.has(bo)) {
      return { kwIdx: k, start: code[k].start, bodyStart: code[bo].start, bodyEnd: endOf(bo), bo, bi: bo + 1, pj: k, pclose,
        params, ret: text.slice(code[a0].start, code[bo].start).trim(), captures: [], short: true };
    }
    // expression body: up to `;` / `,` / `)` at depth 0; only valid after `=`
    if (prev.text !== '=') return null;
    let e = a0; depth = 0;
    for (; e < code.length; e++) {
      const x = code[e].text;
      if (x === '(' || x === '[' || x === '{') depth++;
      else if (x === ')' || x === ']' || x === '}') { if (depth === 0) break; depth--; }
      else if (depth === 0 && (x === ';' || x === ',')) break;
    }
    if (e <= a0) return null;
    return { kwIdx: k, start: code[k].start, bodyStart: code[a0].start, bodyEnd: code[e - 1].end, bo: -1, bi: a0, pj: k, pclose,
      params, ret: null, captures: [], short: true };
  }
  const lambdas = [];

  for (let k = 0; k < code.length; k++) {
    const t = code[k];
    if (t.kind === 'punct') {
      if (t.text === '(') {
        const L = shortLambdaAt(k);
        if (L) {
          declareParams(L.pj, L.pclose, L.bodyEnd);
          lambdas.push(L);
        }
      }
      if (t.text === '{') {
        const c = containerAt.get(k) || null;
        stack.push({ open: k, container: c, closeEnd: endOf(k) });
      } else if (t.text === '}') {
        const f = top();
        if (f && openOf.get(k) === f.open) stack.pop();
      }
      continue;
    }
    if (t.kind !== 'ident' || consumed.has(k)) continue;
    const prev = code[k - 1];

    // ---- free-form operator:  Type can <op> (params) => ret { }   (also `Mod.Type can ...`)
    if (code[k + 1] && code[k + 1].kind === 'ident' && code[k + 1].text === 'can' && code[k + 2] && code[k + 2].kind === 'punct') {
      const o = opMatch(code, k + 2), po = o ? k + 2 + o.n : -1;
      let cs = k;
      while (code[cs - 1] && code[cs - 1].text === '.' && code[cs - 2] && code[cs - 2].kind === 'ident') cs -= 2;
      if (o && code[po] && code[po].text === '(' && close.has(po) && (!code[cs - 1] || ['}', ';', '{', ']'].includes(code[cs - 1].text))) {
        const first = code[k + 2], last = code[k + 1 + o.n];
        const bo = bodyOpenFrom(po);
        const bs = bo >= 0 ? code[bo].start : first.start, be = bo >= 0 ? endOf(bo) : last.end;
        decls.push(Object.assign(opInfo(o.op, po), { name: o.op, start: first.start, end: last.end, declStart: code[cs].start, member: true, container: t.text,
          containerStart: bs, containerEnd: be, scopeStart: bs, scopeEnd: be, freeForm: true }));
        declareParams(po, close.get(po), be);
        continue;
      }
    }

    // ---- free-form:  Type can [implicit] as T { }   |   Type can I, J;   (also `Mod.Type can ...`)
    if (code[k + 1] && code[k + 1].kind === 'ident' && code[k + 1].text === 'can' && !(code[k + 2] && code[k + 2].kind === 'punct')) {
      let cs = k;
      while (code[cs - 1] && code[cs - 1].text === '.' && code[cs - 2] && code[cs - 2].kind === 'ident') cs -= 2;
      const stmtStart = !code[cs - 1] || ['}', ';', '{', ']'].includes(code[cs - 1].text);   // not the `Base` of `class D : Base can A`
      const h = stmtStart ? parseHook(k + 1) : null;
      if (h) {
        const asTok = code[h.asIdx];
        consumed.add(h.asIdx);
        const bo = bodyOpenFrom(h.end);
        const bs = bo >= 0 ? code[bo].start : asTok.start, be = bo >= 0 ? endOf(bo) : asTok.end;
        decls.push(Object.assign(hookInfo(h), { name: 'as', start: asTok.start, end: asTok.end, declStart: code[cs].start, member: true, container: t.text,
          containerStart: bs, containerEnd: be, scopeStart: bs, scopeEnd: be, freeForm: true }));
        if (code[h.end] && code[h.end].text === '(' && close.has(h.end)) declareParams(h.end, close.get(h.end), be);
        continue;
      }
      if (stmtStart && code[k + 2] && code[k + 2].kind === 'ident') {
        let lim = k + 2;
        while (lim < code.length && lim < k + 80 && code[lim].text !== ';' && code[lim].text !== '{') lim++;
        const list = parseIfaceList(k + 2, lim);
        if (list.length) promises.push({ type: t.text, typeStart: t.start, typeEnd: t.end, free: true, ifaces: list });
      }
    }

    // ---- inside a type:  can [implicit] as T [() => T] { }
    if (t.text === 'can' && top() && top().container && !(prev && (prev.text === '.' || prev.text === '->'))) {
      const h = parseHook(k);
      if (h) {
        const asTok = code[h.asIdx];
        consumed.add(h.asIdx);
        place(Object.assign(hookInfo(h), { declStart: t.start }), asTok);
        const bo = bodyOpenFrom(h.end);
        if (code[h.end] && code[h.end].text === '(' && close.has(h.end)) declareParams(h.end, close.get(h.end), bo >= 0 ? endOf(bo) : code[close.get(h.end)].end);
        continue;
      }
      const o = opMatch(code, k + 1), po = o ? k + 1 + o.n : -1;
      if (o && code[po] && code[po].text === '(' && close.has(po)) {
        place(Object.assign(opInfo(o.op, po), { declStart: t.start }), { text: o.op, start: code[k + 1].start, end: code[k + o.n].end });
        const bo = bodyOpenFrom(po);
        declareParams(po, close.get(po), bo >= 0 ? endOf(bo) : code[close.get(po)].end);
        continue;
      }
    }

    if (prev && (prev.text === '.' || prev.text === '->')) continue;
    const next = code[k + 1];

    // ---- type-like declarations (`interface` is a soft keyword: only `interface Name {` / `interface Name<`)
    if (TYPE_KW[t.text] && !(t.text === 'interface' && !(code[k + 2] && (code[k + 2].text === '{' || code[k + 2].text === '<')))) {
      let j = k + 1;
      if (t.text === 'enum' && code[j] && code[j].text === 'class') j++;
      const nm = code[j];
      if (nm && nm.kind === 'ident' && !(t.text === 'module' && prev && prev.text === 'import')) {
        consumed.add(j);
        // module A = import "path"
        if (t.text === 'module' && code[j + 1] && code[j + 1].text === '=' && code[j + 2] && code[j + 2].text === 'import') {
          const d = place({ kind: 'module', declStart: t.start, importPath: strValue(code[j + 3]) }, nm);
          continue;
        }
        const d = place({ kind: TYPE_KW[t.text], declStart: t.start }, nm);
        const bo = bodyOpenFrom(j + 1);
        if (bo >= 0) {
          d.bodyStart = code[bo].start; d.bodyEnd = endOf(bo);
          containerAt.set(bo, d);
        }
        let e = typeParams(j + 1, d, d.bodyEnd != null ? d.bodyEnd : N);
        if (code[e] && (code[e].text === 'extends' || (code[e].text === ':' && TYPE_KW[t.text] === 'class'))) { const ty = parseType(e + 1); if (ty) d.base = ty.name; }
        // `abstract class X` / `final class X`: the declaration (and its /// docs) starts at the modifier
        { let m = k; while (code[m - 1] && code[m - 1].kind === 'ident' && (code[m - 1].text === 'abstract' || code[m - 1].text === 'final' || code[m - 1].text === 'public' || code[m - 1].text === 'private')) m--; d.declStart = code[m].start; if (m < k) d.mods = code.slice(m, k).map(x => x.text); }
        // `class C : Base can A, B { }` / `struct S can I { }`
        if (bo >= 0 && t.text !== 'enum' && t.text !== 'module') {
          for (let i = j + 1; i < bo; i++) {
            if (code[i].kind === 'ident' && code[i].text === 'can' && !(code[i - 1] && code[i - 1].text === '.')) {
              const list = parseIfaceList(i + 1, bo);
              if (list.length) {
                d.implements = list.map(x => x.name);
                promises.push({ type: nm.text, typeStart: nm.start, typeEnd: nm.end, free: false, ifaces: list });
              }
              break;
            }
          }
        }
      }
      continue;
    }

    // ---- type alias
    if ((t.text === 'type' || t.text === 'using') && next && next.kind === 'ident' && code[k + 2] && code[k + 2].text === '=') {
      consumed.add(k + 1);
      const ty = parseType(k + 3);
      place({ kind: 'type', declStart: t.start, typeName: ty ? ty.name : null }, next);
      continue;
    }

    // ---- functions / methods
    let fnNameIdx = -1;
    if (t.text === 'function' && next && next.kind === 'ident') fnNameIdx = k + 1;
    else if (t.text === 'fn' && next && next.kind === 'ident' && code[k + 2] && (code[k + 2].text === '(' || code[k + 2].text === '<')) fnNameIdx = k + 1;
    else if ((t.text === 'constructor' || t.text === 'destructor') && next && next.text === '(' && top() && top().container) fnNameIdx = k;
    else if (top() && top().container && top().container.kind !== 'enum' && next && (next.text === '(' || next.text === '<') &&
             prev && (['{', ';', '}'].includes(prev.text) || MODS.has(prev.text)) && !NOT_METHOD.has(t.text)) {
      // method without a keyword:  [public static virtual ...] name[<T>](params) [=> R] { } | ;
      const pj = next.text === '<' ? skipAngles(k + 1) : k + 1;
      if (pj > k && code[pj] && code[pj].text === '(' && close.has(pj)) fnNameIdx = k;
    }
    if (fnNameIdx >= 0) {
      const nm = code[fnNameIdx];
      consumed.add(fnNameIdx);
      // declaration text starts at the first modifier (`public static virtual ...`) so hover and /// docs include them
      let m0 = k;
      for (;;) {
        const pv = code[m0 - 1];
        if (pv && pv.kind === 'ident' && MODS.has(pv.text)) m0--;
        else if (pv && pv.kind === 'string' && code[m0 - 2] && code[m0 - 2].text === 'extern') m0 -= 2;   // extern "C" function f() { }
        else break;
      }
      const d = place({ kind: top() && top().container ? 'method' : 'function', declStart: code[m0].start, mods: m0 < k ? code.slice(m0, k).map(x => x.text) : [] }, nm);
      let j = fnNameIdx + 1;
      // locate params first so we know the body
      let pj = j;
      if (code[pj] && code[pj].text === '<') pj = skipAngles(pj);
      let bo = -1, pclose = -1;
      if (code[pj] && code[pj].text === '(' && close.has(pj)) {
        pclose = close.get(pj);
        let r = pclose + 1;
        if (code[r] && code[r].text === '=>') { const ty = parseType(r + 1); if (ty) d.typeName = ty.name; }
        bo = bodyOpenFrom(pclose + 1);
      }
      const bodyEnd = bo >= 0 ? endOf(bo) : (pclose >= 0 ? code[pclose].end : nm.end);
      typeParams(j, d, bodyEnd);
      if (pclose >= 0) declareParams(pj, pclose, bodyEnd);
      continue;
    }

    // ---- arena a { ... }: `a` is an ordinary `Arena*` variable inside the block
    if (t.text === 'arena' && next && next.kind === 'ident' && code[k + 2] && code[k + 2].text === '{' && close.has(k + 2)) {
      consumed.add(k + 1);
      decls.push({ name: next.text, kind: 'variable', start: next.start, end: next.end, declStart: t.start, scopeStart: next.start,
        scopeEnd: code[close.get(k + 2)].end, typeName: 'Arena', declKw: 'let', arenaVar: true });
      continue;
    }

    // ---- for (i in a...b) / for (x in collection): `i` lives in the loop
    if (t.text === 'for' && next && next.text === '(' && close.has(k + 1) && code[k + 2] && code[k + 2].kind === 'ident' && code[k + 3] && code[k + 3].text === 'in') {
      const v = code[k + 2];
      consumed.add(k + 2);
      const pc = close.get(k + 1);
      let end;
      if (code[pc + 1] && code[pc + 1].text === '{' && close.has(pc + 1)) end = code[close.get(pc + 1)].end;
      else {
        let e = pc + 1, depth = 0;
        for (; e < code.length; e++) {
          const x = code[e].text;
          if (x === '(' || x === '[' || x === '{') depth++;
          else if (x === ')' || x === ']' || x === '}') { depth--; if (depth < 0) break; }
          else if (x === ';' && depth === 0) break;
        }
        end = code[Math.min(e, code.length - 1)].end;
      }
      decls.push({ name: v.text, kind: 'variable', start: v.start, end: v.end, declStart: v.start, scopeStart: v.start, scopeEnd: end, forVar: true, declKw: 'let' });
      continue;
    }

    // ---- lambdas: `function(x: int) => int { ... }` (anonymous; captures decide fn vs closure)
    if ((t.text === 'function' || t.text === 'fn') && next && next.text === '(') {
      const L = lambdaAt(k);
      if (L) {
        const bodyEnd = endOf(L.bo);
        declareParams(L.pj, L.pclose, bodyEnd);
        let ret = null;
        if (code[L.pclose + 1] && code[L.pclose + 1].text === '=>') {
          ret = text.slice(code[L.pclose + 2].start, code[L.bo].start).trim();
        }
        lambdas.push({ kwIdx: k, start: t.start, bodyStart: code[L.bo].start, bodyEnd, bo: L.bo, bi: L.bo + 1, pj: L.pj, pclose: L.pclose,
          params: text.slice(code[L.pj].start, code[L.pclose].end), ret, captures: [] });
      }
      continue;
    }

    // ---- catch (e: T) { }  -> `e` lives in the catch block
    if (t.text === 'catch' && next && next.text === '(' && close.has(k + 1)) {
      const pclose = close.get(k + 1);
      const bo = code[pclose + 1] && code[pclose + 1].text === '{' ? pclose + 1 : -1;
      declareParams(k + 1, pclose, bo >= 0 ? endOf(bo) : code[pclose].end, { catchParam: true });
      continue;
    }

    // ---- let / const / var
    if ((t.text === 'let' || t.text === 'const' || t.text === 'var') && next && next.kind === 'ident') {
      consumed.add(k + 1);
      const f = top();
      const kind = f && f.container ? 'field' : (t.text === 'const' ? 'constant' : 'variable');
      const d = place({ kind, declStart: t.start, typeName: typeAfterName(k + 2), declKw: t.text }, next);
      // `let f: T = ...` annotation text and `= function(...) { }` initialiser
      let j = k + 2;
      if (code[j] && code[j].text === ':') {
        let e = j + 1, depth = 0;
        for (; e < code.length && e < j + 80; e++) {
          const x = code[e].text;
          if (x === '(' || x === '[' || x === '<') depth++;
          else if (x === ')' || x === ']' || (x === '>' && code[e - 1].text !== '=' && code[e - 1].text !== '-')) depth--;
          else if (depth <= 0 && (x === '=' || x === ';')) break;
        }
        d.annotText = text.slice(code[j + 1].start, code[e - 1].end);
        j = e;
      }
      if (code[j] && code[j].text === '=' && code[j + 1] && (code[j + 1].text === 'function' || code[j + 1].text === 'fn' || code[j + 1].text === '(')) d.lambdaIdx = j + 1;
      continue;
    }

    // ---- enum members / struct fields
    const f = top();
    if (f && f.container) {
      if (f.container.kind === 'enum') {
        if (prev && (prev.text === '{' || prev.text === ',')) { place({ kind: 'enumMember', declStart: t.start }, t); }
        continue;
      }
      if (next && next.text === ':' && prev && (['{', ';', ',', '}', ']'].includes(prev.text) || MODS.has(prev.text))) {
        place({ kind: 'field', declStart: t.start, typeName: typeAfterName(k + 1) }, t);
        continue;
      }
    }

    // ---- imports
    if (t.text === 'import' && !(prev && prev.text === '=')) {
      let j = k + 1;
      if (code[j] && code[j].text === '{') {
        const names = [];
        const e = close.has(j) ? close.get(j) : j;
        for (let i = j + 1; i < e; i++) {
          if (code[i].kind !== 'ident') continue;
          const orig = code[i];
          let local = orig;
          if (code[i + 1] && code[i + 1].text === 'as' && code[i + 2] && code[i + 2].kind === 'ident') { local = code[i + 2]; i += 2; }
          names.push({ orig, local });
        }
        const p = code[e + 1] && code[e + 1].text === 'from' ? strValue(code[e + 2]) : null;
        for (const n of names) {
          const idx = code.indexOf(n.local); consumed.add(idx);
          place({ kind: 'import', declStart: t.start, importPath: p, origName: n.orig.text }, n.local);
        }
      } else if (code[j] && code[j].kind === 'string') {
        const p = strValue(code[j]);
        if (code[j + 1] && code[j + 1].text === 'as' && code[j + 2] && code[j + 2].kind === 'ident') {
          consumed.add(j + 2);
          place({ kind: 'module', declStart: t.start, importPath: p }, code[j + 2]);
        }
      }
      continue;
    }
  }
  // which enclosing locals each lambda uses -> plain `fn` (none) or closure (some)
  for (const L of lambdas) {
    const names = new Set();
    for (let i = L.bi; i < code.length && code[i].start < L.bodyEnd; i++) {
      const x = code[i];
      if (x.kind !== 'ident') continue;
      const p = code[i - 1];
      if (p && (p.text === '.' || p.text === '->')) continue;
      if (x.text === 'this') { if (enclosingContainer({ decls }, L.start)) names.add('this'); continue; }
      if (decls.some(d => d.start === x.start)) continue;
      const hits = lookupPlain({ decls }, x.text, x.start);
      if (hits.some(d => !d.global && !d.member && d.kind !== 'typeparam' && d.start < L.start)) names.add(x.text);
    }
    L.captures = [...names];
    L.kind = L.captures.length ? 'closure' : 'fn';
  }
  for (const d of decls) {
    if (d.lambdaIdx == null) continue;
    const L = lambdas.find(l => l.kwIdx === d.lambdaIdx);
    if (!L) continue;
    d.lambda = L;
    if (!d.typeName || d.typeName === 'function' || d.typeName === 'fn') { d.typeName = L.kind; d.inferredCallable = true; }
  }
  markOptionals(code, decls);
  return { code, decls, N, openOf, close, lambdas, promises };
}

function enclosingContainer(a, offset) {
  let best = null;
  for (const d of a.decls) {
    if (d.bodyStart != null && d.bodyStart <= offset && offset <= d.bodyEnd && TYPE_KINDS.has(d.kind)) {
      if (!best || d.bodyStart > best.bodyStart) best = d;
    }
  }
  return best;
}

function lookupPlain(a, nm, offset) {
  const c = a.decls.filter(d => d.name === nm);
  const locals = c.filter(d => !d.global && !d.member && d.scopeStart <= offset && offset <= d.scopeEnd);
  if (locals.length) {
    const m = Math.max(...locals.map(d => d.scopeStart));
    return locals.filter(d => d.scopeStart === m);
  }
  const inner = c.filter(d => d.member && d.containerStart <= offset && offset <= d.containerEnd);
  if (inner.length) return inner;
  const globals = c.filter(d => d.global);
  if (globals.length) return globals;
  return c.filter(d => d.kind === 'enumMember'); // unscoped enum values
}

function membersOf(a, tyName, nm, depth = 0) {
  let out = a.decls.filter(d => d.member && d.container === tyName && d.name === nm);
  if (out.length || depth > 5) return out;
  for (const ty of a.decls) {
    if (ty.name === tyName && ty.base && TYPE_KINDS.has(ty.kind)) out = out.concat(membersOf(a, ty.base, nm, depth + 1));
  }
  return out;
}

// conversion hooks `can [implicit] as target` of a type (and of its bases)
function hooksOf(a, tyName, target, depth) {
  let out = a.decls.filter(d => d.hook && d.member && d.container === tyName && d.hookTarget === target);
  if (out.length || depth > 5) return out;
  for (const ty of a.decls) {
    if (ty.name === tyName && ty.base && TYPE_KINDS.has(ty.kind)) out = out.concat(hooksOf(a, ty.base, target, depth + 1));
  }
  return out;
}

// idents left of the '.'/'->' at code[dotIdx]:  a.b().c.  ->  [a, b, c]
function chainBefore(a, dotIdx) {
  const code = a.code;
  const names = [];
  let j = dotIdx - 1;
  for (;;) {
    let t = code[j];
    if (!t) break;
    if (t.text === ')') { const o = a.openOf.get(j); if (o === undefined) break; j = o - 1; t = code[j]; if (!t) break; }
    if (t.kind !== 'ident') break;
    names.unshift(t);
    const p = code[j - 1];
    if (p && (p.text === '.' || p.text === '->')) j -= 2; else break;
  }
  return names;
}

function resolveChain(a, chain, offset) {
  let types = new Set(), ext = [], optional = null;
  for (let i = 0; i < chain.length; i++) {
    const nm = chain[i].text;
    // `x.value.` / `x.valueOr(d).` on a `T?` is a plain T
    if (optional && (nm === 'value' || nm === 'valueOr')) { optional = null; continue; }
    let cands = [];
    if (i === 0) {
      if (nm === 'this') { const c = enclosingContainer(a, offset); if (c) cands = [c]; }
      else cands = lookupPlain(a, nm, offset);
    } else {
      for (const ty of types) cands = cands.concat(membersOf(a, ty, nm));
    }
    types = new Set(); ext = [];
    optional = (cands.find(d => d.optional) || {}).optional || null;
    for (const d of cands) {
      if (TYPE_KINDS.has(d.kind)) types.add(d.kind === 'type' && d.typeName ? d.typeName : d.name);
      if (d.importPath && (d.kind === 'module')) ext.push({ path: d.importPath, name: null });
      if (d.typeName && !TYPE_KINDS.has(d.kind)) types.add(d.typeName);
    }
    if (!types.size && !ext.length) return null;
  }
  return { types, ext, optional };
}

// definitionAt(text, offset) ->
//   { name, targets: [decl...], externals: [{ path, name|null }], unresolved: bool, member: bool }
// externals: file path as written in the import (name = symbol to find there, null = the file itself).
// The server prefers externals it can resolve (resolveFile), else targets, else searches included files for `name`.
function resolveToken(a, idx, offset) {
  const tok = a.code[idx];
  const prev = a.code[idx - 1];
  if (offset == null) offset = tok.start;
  const res = { name: tok.text, tok, targets: [], externals: [], unresolved: false, member: false };

  const own = a.decls.find(d => d.start === tok.start);
  if (own) { res.targets = [own]; }
  else if (tok.text === 'as' && !(prev && (prev.text === '.' || prev.text === '->'))) {
    // `x as T`: the conversion hooks `can [implicit] as T` of x's type (none = an ordinary cast, nothing to navigate to)
    const ty = typeTextAt(a.code, idx + 1);
    const chain = ty ? chainBefore(a, idx) : [];
    const r = chain.length ? resolveChain(a, chain, offset) : null;
    if (ty && r && r.types.size) {
      res.member = true;
      res.hookTarget = ty.text;
      res.types = [...r.types];
      for (const t of r.types) res.targets = res.targets.concat(hooksOf(a, t, ty.text, 0));
    }
  } else if (prev && (prev.text === '.' || prev.text === '->')) {
    res.member = true;
    const chain = chainBefore(a, idx - 1);
    const r = chain.length ? resolveChain(a, chain, offset) : null;
    if (r) {
      res.types = [...r.types];
      for (const ty of r.types) res.targets = res.targets.concat(membersOf(a, ty, tok.text));
      for (const e of r.ext) res.externals.push({ path: e.path, name: tok.text });
    }
    if (!res.targets.length && !res.externals.length && !res.types) {
      res.targets = a.decls.filter(d => d.member && d.name === tok.text); // unknown receiver: any member with that name
    }
  } else {
    res.targets = lookupPlain(a, tok.text, offset);
  }
  for (const d of res.targets) {
    if (d.importPath) res.externals.push({ path: d.importPath, name: d.kind === 'module' ? null : (d.origName || d.name) });
  }
  res.unresolved = !res.targets.length && !res.externals.length;
  return res;
}

// Overloads `can <op>` of a type (and of its bases); with several, the ones whose parameter count fits.
function opHooksOf(a, tyName, op, arity, depth) {
  let out = a.decls.filter(d => d.hook === 'op' && d.member && d.container === tyName && d.hookTarget === op);
  const fit = out.filter(d => d.arity === arity);
  if (fit.length) out = fit;
  if (out.length || depth > 5) return out;
  for (const ty of a.decls) {
    if (ty.name === tyName && ty.base && TYPE_KINDS.has(ty.kind)) out = out.concat(opHooksOf(a, ty.base, op, arity, depth + 1));
  }
  return out;
}

function chainAfter(a, j) {
  const names = [];
  if (!a.code[j] || a.code[j].kind !== 'ident') return names;
  names.push(a.code[j]);
  while (a.code[j + 1] && (a.code[j + 1].text === '.' || a.code[j + 1].text === '->') && a.code[j + 2] && a.code[j + 2].kind === 'ident') { j += 2; names.push(a.code[j]); }
  return names;
}

const BUILTIN_TYPE = /^(?:[iu](?:8|16|32|64)|f(?:32|64)|int|uint|bool|char|void|usize|isize|byte|string)$/;
const OP_CHARS = new Set([...'+-*/%<>=!&|^~']);
const NOT_OPERAND = new Set(['return', 'case', 'else', 'in', 'throw', 'new', 'delete', 'sizeof', 'typeof', 'await', 'yield', 'do']);
const endsOperand = t => !!t && (t.kind === 'number' || t.kind === 'string' || t.kind === 'template' || t.text === ')' || t.text === ']' ||
  (t.kind === 'ident' && !NOT_OPERAND.has(t.text)));

// The operator under the cursor (`a + b`, `a[i]`, `a[i] = v`, `a += 1`, `!a`, `a++`) -> the matching `can <op>`
// of the operand's type, in the same shape as resolveToken (member + types + hookTarget so the server can search other files).
// A click on the right half of a character gives the offset at its end, so both edges of a token count;
// of the tokens touching the offset, the first one that is an overloaded operator wins.
function operatorUseAt(a, offset) {
  let fallback = null;
  for (let c = 0; c < a.code.length; c++) {
    const t = a.code[c];
    if (t.start > offset) break;
    if (t.kind !== 'punct' || t.end < offset) continue;
    const r = operatorUseOne(a, c);
    if (r && r.targets.length) return r;
    fallback = fallback || r;
  }
  return fallback;
}

function operatorUseOne(a, c) {
  const code = a.code;
  const tk = code[c];
  let op, arity, chain, span;
  if (tk.text === '[' || tk.text === ']') {
    const open = tk.text === '[' ? c : a.openOf.get(c), shut = tk.text === ']' ? c : a.close.get(c);
    if (open === undefined || shut === undefined || code[open].text !== '[' || !endsOperand(code[open - 1])) return null;
    const nx = code[shut + 1], nn = code[shut + 2];
    const assign = !!nx && nx.kind === 'punct' && (
      (nx.text === '=' && !(nn && nn.text === '=' && nn.start === nx.end)) ||
      ('+-*/%&|^'.includes(nx.text) && !!nn && nn.text === '=' && nn.start === nx.end));
    op = assign ? '[]=' : '[]';
    arity = assign ? 2 : 1;
    chain = chainBefore(a, open);
    span = { start: code[open].start, end: code[shut].end };
  } else {
    if (!OP_CHARS.has(tk.text)) return null;
    let rs = c, re = c;
    while (rs > 0 && OP_CHARS.has(code[rs - 1].text) && code[rs - 1].end === code[rs].start) rs--;
    while (re + 1 < code.length && OP_CHARS.has(code[re + 1].text) && code[re].end === code[re + 1].start) re++;
    let i = rs, hit = null;
    while (i <= re) {
      const m = opMatch(code, i);
      if (!m) { i++; continue; }
      if (c >= i && c < i + m.n) { hit = { i, n: m.n, op: m.op }; break; }
      i += m.n;
    }
    if (!hit || hit.op === '[]' || hit.op === '[]=') return null;
    op = hit.op;
    const before = endsOperand(code[hit.i - 1]);
    let left = true;
    if (op === '!' || op === '~') { if (before) return null; left = false; arity = 0; }
    else if (op === '++' || op === '--') { left = before; arity = 0; }
    else if ((op === '+' || op === '-') && !before) { left = false; arity = 0; }
    else { if (!before) return null; arity = 1; }
    chain = left ? chainBefore(a, hit.i) : chainAfter(a, hit.i + hit.n);
    span = { start: code[hit.i].start, end: code[hit.i + hit.n - 1].end };
  }
  if (!chain.length) return null;
  const r = resolveChain(a, chain, tk.start);
  if (r) r.types = new Set([...r.types].filter(ty => !BUILTIN_TYPE.test(ty)));   // built-in `a + b` has no overload to find
  if (!r || !r.types.size) return null;
  let key = op === '!=' ? '==' : op;   // `!=` is derived from `==`
  let targets = [];
  for (const ty of r.types) targets = targets.concat(opHooksOf(a, ty, key, arity, 0));
  if (!targets.length && key === '[]=') {   // a write through a type that only has `can []`
    key = '[]'; arity = 1;
    for (const ty of r.types) targets = targets.concat(opHooksOf(a, ty, key, arity, 0));
  }
  return { name: key, tok: Object.assign({ kind: 'punct', text: op }, span), targets, externals: [], unresolved: !targets.length, member: true,
    types: [...r.types], hookTarget: key, arity, operator: true, capturedBy: null };
}

function definitionAt(text, offset) {
  const a = analyze(text);
  const idx = a.code.findIndex(t => t.kind === 'ident' && offset >= t.start && offset <= t.end);
  if (idx < 0) return operatorUseAt(a, offset);
  const res = resolveToken(a, idx, offset);
  res.capturedBy = capturedBy(a, res.tok.start, res.targets[0]); // lambda that captures this variable, or null
  return res;
}

// Top-level declarations by name (for searching included files / imported modules).
function globalDecls(text, name) {
  return analyze(text).decls.filter(d => (d.global || (d.member && d.container)) && d.name === name && d.kind !== 'import');
}

// ---------------------------------------------------------------- references
// Tokens in `text` named `name` that refer to one of the declarations.
//   own    = declarations living in this text (matched by identity: the token must resolve to one of them)
//   others = declarations living in other files (matched by rule: a global is any unshadowed plain use,
//            a member is any `.name` access whose receiver is unknown here or has the same container)
function crossMatch(r, t) {
  if (t.global) return !r.member && r.targets.every(x => x.global);
  if (t.member) {
    if (!r.member) return false;
    if (t.hook && r.hookTarget !== t.hookTarget) return false;
    if (r.types && r.types.length) return r.types.includes(t.container);
    return r.unresolved || r.targets.some(x => x.member && x.container === t.container);
  }
  return false; // locals, parameters and type parameters never leave their file
}
function refsInText(text, name, own, others) {
  const a = analyze(text);
  const ownStarts = new Set(own.map(d => d.start));
  const declStarts = new Set(a.decls.map(d => d.start));
  const out = [];
  a.code.forEach((tok, idx) => {
    if (tok.kind !== 'ident' || tok.text !== name) return;
    const r = resolveToken(a, idx, tok.start);
    const hit = r.targets.some(d => ownStarts.has(d.start) && d.name === name) || others.some(t => crossMatch(r, t));
    if (hit) out.push({ start: tok.start, end: tok.end, isDecl: declStarts.has(tok.start) });
  });
  return out;
}

// ---------------------------------------------------------------- signatures
function scanDecl(text, from, stops, multiline) {
  let depth = 0, angle = 0, i = from;
  for (; i < text.length && i - from < 600; i++) {
    const c = text[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { if (depth === 0) break; depth--; }
    else if (c === '<' && i > from && /\w/.test(text[i - 1])) angle++;
    else if (c === '>' && angle > 0 && text[i - 1] !== '=' && text[i - 1] !== '-') angle--;
    else if (depth === 0 && stops.includes(c) && (c !== ',' || angle === 0)) break;
    else if (!multiline && c === '\n') break;
  }
  return text.slice(from, i);
}
const collapse = s => s.replace(/\s+/g, ' ').trim().slice(0, 300);

// One-line declaration text for hover / signature help.
function declSignature(text, d) {
  switch (d.kind) {
    case 'function': case 'method': return collapse(scanDecl(text, d.declStart, ['{', ';'], true));
    case 'parameter': return (d.catchParam ? '(catch variable) ' : '(parameter) ') + collapse(scanDecl(text, d.start, [',', ')'], true));
    case 'variable': case 'constant': case 'field':
      if (d.arenaVar) return 'arena ' + d.name + ': Arena*';
      if (d.forVar) return collapse('(loop variable) ' + scanDecl(text, d.start, [')'], false));
      if (d.lambda) return collapse(`${d.declKw || 'let'} ${d.name}: ${d.annotText || lambdaTypeText(d.lambda, d.lambda.kind)}`);
      return collapse(scanDecl(text, d.declStart, d.kind === 'field' ? [',', ';', '}'] : [';'], false));
    case 'typeparam': return '(type parameter) ' + d.name;
    case 'enumMember': return '(enum member) ' + (d.container ? d.container + '.' : '') + d.name;
    case 'struct': case 'class': case 'interface': case 'mixin': case 'enum': case 'module': case 'type':
      return collapse(scanDecl(text, d.declStart, ['{', ';'], false));
    default: return collapse(scanDecl(text, d.declStart, [';'], false));
  }
}

// `(x: int) => int` text of a lambda as a function/closure type: "closure(x: int) => int"
function lambdaTypeText(L, kind) {
  return (kind || L.kind || 'fn') + L.params + (L.ret ? ' => ' + L.ret : ' => void');
}

// Signature of a callable VALUE (a variable, parameter or field holding a lambda / `fn(..)` / `closure(..)`):
// { label: 'f(x: int) => int', kind: 'fn'|'closure', captures: [names] } or null.
function callableSignature(text, d) {
  if (!d || d.kind === 'function' || d.kind === 'method') return null;
  if (d.lambda) {
    const L = d.lambda;
    return { label: d.name + L.params + (L.ret ? ' => ' + L.ret : ''), kind: L.kind, captures: L.captures, inferred: !d.annotText };
  }
  let ty = d.annotText || null;
  if (!ty && (d.kind === 'parameter' || d.kind === 'field')) {
    const m = /^[A-Za-z_]\w*\s*:\s*([\s\S]*)$/.exec(scanDecl(text, d.kind === 'field' ? d.start : d.start, d.kind === 'parameter' ? [',', ')'] : [',', ';', '}'], true));
    if (m) ty = m[1].replace(/\s*=\s[\s\S]*$/, '');
  }
  if (!ty) return null;
  const m = /^(fn|closure)\s*(\([\s\S]*)$/.exec(ty.trim());
  if (!m) return null;
  return { label: collapse(d.name + m[2]), kind: m[1], captures: [] };
}

// For a token inside a lambda body that refers to a local declared outside it: the innermost lambda (or null).
function capturedBy(a, tokStart, decl) {
  if (!decl || decl.global || decl.member || !a.lambdas) return null;
  let best = null;
  for (const L of a.lambdas) {
    if (L.bodyStart <= tokStart && tokStart <= L.bodyEnd && decl.start < L.start && (!best || L.bodyStart > best.bodyStart)) best = L;
  }
  return best;
}

// "name<T>(a: int, b: fn(int) => int) => R" -> { label, params: [[start, end], ...] } (offsets inside label)
function splitSignature(sig) {
  const open = sig.indexOf('(');
  if (open < 0) return null;
  let depth = 0, angle = 0, startP = open + 1, close = -1;
  const parts = [];
  for (let i = open + 1; i < sig.length; i++) {
    const c = sig[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) { close = i; break; } depth--; }
    else if (c === '<' && /\w/.test(sig[i - 1])) angle++;
    else if (c === '>' && angle > 0 && sig[i - 1] !== '=' && sig[i - 1] !== '-') angle--;
    else if (c === ',' && depth === 0 && angle === 0) { parts.push(sig.slice(startP, i).trim()); startP = i + 1; }
  }
  if (close < 0) return null;
  const last = sig.slice(startP, close).trim();
  if (last) parts.push(last);
  let label = sig.slice(0, open + 1);
  const params = [];
  parts.forEach((p, k) => { if (k) label += ', '; params.push([label.length, label.length + p.length]); label += p; });
  label += sig.slice(close);
  return { label, params };
}

const NOT_CALLEE = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof', 'catch', 'match', 'try', 'throw', 'closure', 'fn', 'function', 'constructor', 'destructor', 'asm', 'defer']);
// The call the cursor is inside: { name, nameStart, active, qualifier } or null.
function callAt(text, offset) {
  const code = analyze(text).code;
  let k = code.length - 1;
  while (k >= 0 && code[k].start >= offset) k--;
  let depth = 0, active = 0;
  for (; k >= 0; k--) {
    const t = code[k];
    if (t.kind !== 'punct') continue;
    const x = t.text;
    if (x === ')' || x === ']' || x === '}') depth++;
    else if (x === '(' || x === '[' || x === '{') {
      if (depth > 0) { depth--; continue; }
      if (x !== '(') return null;
      let c = k - 1;
      if (code[c] && code[c].text === '>') { // generic call f<T>(
        let ang = 0, m = c;
        for (; m >= 0 && m > c - 40; m--) {
          if (code[m].text === '>') ang++;
          else if (code[m].text === '<') { ang--; if (ang === 0) break; }
        }
        if (ang === 0 && m >= 0) c = m - 1; else return null;
      }
      const nm = code[c];
      if (!nm || nm.kind !== 'ident' || NOT_CALLEE.has(nm.text)) return null;
      const before = code[c - 1];
      if (before && (before.text === 'function' || before.text === 'fn')) return null; // a declaration, not a call
      let qualifier = null;
      if (before && (before.text === '.' || before.text === '->') && code[c - 2] && code[c - 2].kind === 'ident') qualifier = code[c - 2].text;
      return { name: nm.text, nameStart: nm.start, active, qualifier };
    } else if (x === ',' && depth === 0) active++;
  }
  return null;
}

function constructorsOf(text, typeName) {
  return analyze(text).decls.filter(d => d.kind === 'method' && d.member && d.container === typeName && d.name === 'constructor');
}


// ---------------------------------------------------------------- member completion
// Members of the types named in `types` declared in this text (bases found here are reported so the caller can
// continue in other files): { decls, bases:Set }
function membersOfTypes(text, types) {
  const a = analyze(text);
  const set = new Set(types);
  const bases = new Set();
  const decls = [];
  for (const ty of a.decls) if (set.has(ty.name) && TYPE_KINDS.has(ty.kind) && ty.base) bases.add(ty.base);
  for (const d of a.decls) if (d.member && set.has(d.container) && d.name !== 'constructor' && d.name !== 'destructor' && !d.hook) decls.push(d);
  return { decls, bases };
}

// What `a.b.|` or `this.|` can offer from this text alone:
//   { types: [names], decls: [member decls here], externals: [{path}] } or null when the cursor is not after a '.'/'->'.
function memberContextAt(text, offset) {
  const a = analyze(text);
  const code = a.code;
  let k = code.length - 1;
  while (k >= 0 && code[k].start >= offset) k--;
  if (k < 0) return null;
  if (code[k].kind === 'ident' && code[k].end >= offset) k--; // partly typed member name
  const dot = code[k];
  if (!dot || dot.kind !== 'punct' || (dot.text !== '.' && dot.text !== '->')) return null;
  const chain = chainBefore(a, k);
  if (!chain.length) return null;
  const r = resolveChain(a, chain, dot.start);
  if (!r) return null;
  const types = [...r.types];
  const out = { types, decls: [], externals: r.ext.map(e => ({ path: e.path })), optional: r.optional };
  const seen = new Set(types);
  let queue = types.slice();
  for (let depth = 0; queue.length && depth < 5; depth++) {
    const m = membersOfTypes(text, queue);
    out.decls.push(...m.decls);
    queue = [...m.bases].filter(b => !seen.has(b));
    queue.forEach(b => seen.add(b));
    out.types.push(...queue);
  }
  return out;
}

// All declarations (any file) the workspace-symbol search and the outline can list.
function symbolDecls(text) {
  return analyze(text).decls.filter(d => (d.global || d.member) && d.kind !== 'import' && d.kind !== 'parameter' && d.kind !== 'typeparam');
}

// Declarations other than `target` that would clash with the name `newName` (same scope class).
function renameClashes(text, target, newName) {
  const isLocal = d => !d.global && !d.member;
  return analyze(text).decls.filter(d => {
    if (d.name !== newName || d.start === target.start) return false;
    if (target.member) return d.member && d.container === target.container;
    if (target.global) return d.global;
    return isLocal(d) && d.scopeStart <= target.scopeEnd && target.scopeStart <= d.scopeEnd;
  });
}


// The `a + "b" + c` expression on `line` that the template string `wanted` stands for: { start, end } or null.
// Only an exact match (ignoring spaces) counts, so a generic example from the engine never replaces code.
function concatMatching(line, wanted) {
  const code = lex(line).tokens.filter(t => t.kind !== 'comment');
  const squash = s => s.replace(/\s+/g, '');
  const STOP = new Set([',', ';', '=', ':', '?', '<', '>', '!', '&', '|', '{', '}', '=>']);
  const edge = (i, step, open, shut) => {
    let depth = 0;
    for (; i >= 0 && i < code.length; i += step) {
      const x = code[i].text;
      if (open.includes(x)) depth++;
      else if (shut.includes(x)) { if (!depth) break; depth--; }
      else if (!depth && (STOP.has(x) || x === 'return')) break;
    }
    return i - step;
  };
  for (let p = 0; p < code.length; p++) {
    if (code[p].text !== '+') continue;
    const a = edge(p - 1, -1, [')', ']'], ['(', '[']), b = edge(p + 1, 1, ['(', '['], [')', ']']);
    if (a >= p || b <= p) continue;
    const terms = [[]];
    let depth = 0;
    for (const t of code.slice(a, b + 1)) {
      if (t.text === '(' || t.text === '[') depth++;
      else if (t.text === ')' || t.text === ']') depth--;
      if (!depth && t.text === '+') terms.push([]); else terms[terms.length - 1].push(t);
    }
    if (terms.some(x => !x.length)) continue;
    const built = terms.map(x => x.length === 1 && x[0].kind === 'string' && x[0].text[0] === '"'
      ? x[0].text.slice(1, -1) : '${' + line.slice(x[0].start, x[x.length - 1].end) + '}').join('');
    if (squash('`' + built + '`') === squash(wanted)) return { start: code[a].start, end: code[b].end };
  }
  return null;
}

// `Alias.name` uses in a file, for the aliases a module was imported under (the import may be in the entry file).
function aliasRefs(text, name, aliases) {
  const code = analyze(text).code;
  return code.filter((t, i) => t.kind === 'ident' && t.text === name && i >= 2 && code[i - 1].text === '.' &&
    aliases.has(code[i - 2].text) && !(code[i - 3] && code[i - 3].text === '.'))
    .map(t => ({ start: t.start, end: t.end, isDecl: false }));
}

module.exports = { aliasRefs, concatMatching, analyze, membersOfTypes, memberContextAt, symbolDecls, renameClashes, resolveToken, definitionAt, refsInText, declSignature, callableSignature, capturedBy, lambdaTypeText, splitSignature, callAt, constructorsOf, globalDecls,  lex, localDiagnostics, safeRegions, safetyDiagnostics, includePaths, directives, findSymbols, docCommentFor, parseEngineOutput, engineToDiagnostics };