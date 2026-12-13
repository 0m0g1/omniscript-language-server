// client/lenses.js
// Informational code lenses: "Part of emu.os" on included files, "Imported by", implementations, and (off by default) references.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { documentImports } = require('../server/stdlib');   // pure: reads a file's import statements

const cfg = () => vscode.workspace.getConfiguration('omniscript');
const DECL = /^(\s*(?:(?:public|private|protected|export|safe|async|inline|noexcept|abstract|final|packed)\s+)*(function|struct|class|interface|enum)(?:\s+class)?\s+)([A-Za-z_]\w*)/;

class Lens extends vscode.CodeLens {
  constructor(range, kind, uri, position) {
    super(range);
    this.kind = kind; this.uri = uri; this.position = position;
  }
}

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

// Files that `import` this one. An import path is written from the launch folder or from a folder above the importer.
async function importersOf(target, root) {
  const out = [];
  for (const uri of await vscode.workspace.findFiles('**/*.os', '**/{node_modules,bin,.omni}/**', 3000)) {
    const from = uri.fsPath;
    let text;
    const open = vscode.workspace.textDocuments.find(d => d.uri.fsPath === from);
    try { text = open ? open.getText() : await fs.promises.readFile(from, 'utf8'); } catch (e) { continue; }
    if (!text.includes('import')) continue;
    const imp = documentImports(text);
    const hit = [...imp.aliases.values(), ...imp.flat].some(p => {
      const bases = [root];
      for (let d = path.dirname(from); d !== path.dirname(d); d = path.dirname(d)) bases.push(d);
      const found = bases.map(b => path.resolve(b, p)).flatMap(c => [c, c + '.os']).find(c => { try { return fs.statSync(c).isFile(); } catch (e) { return false; } });
      return found && path.resolve(found) === path.resolve(target);
    });
    if (hit && path.resolve(from) !== path.resolve(target)) out.push(from);
  }
  return out.sort();
}

// host: { entryFor, workspaceFolderFor } from run.js
function activate(context, host) {
  const changed = new vscode.EventEmitter();

  const provider = {
    onDidChangeCodeLenses: changed.event,
    async provideCodeLenses(document) {
      if (!cfg().get('codeLens', true)) return [];
      const want = cfg().get('codeLensInfo', ['entry', 'importedBy', 'implementations']);
      const lenses = [];
      if (want.includes('entry')) {
        const file = document.uri.fsPath;
        const entry = host.entryFor(file, document.getText(), host.workspaceFolderFor(document));
        if (path.resolve(entry) !== path.resolve(file)) {
          lenses.push(new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
            title: `$(file-symlink-file) Part of ${path.basename(entry)}`,
            tooltip: `Checked, run and built through ${entry}`,
            command: 'vscode.open', arguments: [vscode.Uri.file(entry)]
          }));
        }
      }
      if (want.includes('importedBy')) {
        const root = vscode.workspace.getConfiguration('omniscript').get('engineRoot', '') || host.workspaceFolderFor(document);
        const by = await importersOf(document.uri.fsPath, root);
        if (by.length) {
          lenses.push(new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
            title: `$(references) Imported by ${by.length === 1 ? path.basename(by[0]) : by.length + ' files'}`,
            tooltip: by.join('\n'),
            command: 'omniscript.openImporter', arguments: [by]
          }));
        }
      }
      let comment = 0;   // block comments nest
      for (let i = 0; i < document.lineCount; i++) {
        const line = document.lineAt(i).text;
        const inComment = comment > 0;
        for (const m of line.replace(/"(?:\\.|[^"\\])*"|\/\/.*$/g, '').matchAll(/\/\*|\*\//g)) comment = Math.max(0, comment + (m[0] === '/*' ? 1 : -1));
        const m = !inComment && DECL.exec(line);
        if (!m || m[3] === 'main' || m[3] === 'efi_main') continue;
        const range = new vscode.Range(i, 0, i, 0);
        const position = new vscode.Position(i, m[1].length);
        if (want.includes('references')) lenses.push(new Lens(range, 'references', document.uri, position));
        if (m[2] === 'interface' && want.includes('implementations')) lenses.push(new Lens(range, 'implementations', document.uri, position));
      }
      return lenses;
    },
    // Called only for lenses on screen, so large files stay quick.
    async resolveCodeLens(lens) {
      const refs = lens.kind === 'references';
      let found = await vscode.commands.executeCommand(
        refs ? 'vscode.executeReferenceProvider' : 'vscode.executeImplementationProvider', lens.uri, lens.position) || [];
      // the declaration itself is not a use of it
      if (refs) found = found.filter(l => !(l.uri.toString() === lens.uri.toString() && l.range.contains(lens.position)));
      const title = count(found.length, refs ? 'reference' : 'implementation');
      lens.command = found.length
        ? { title, command: 'editor.action.showReferences', arguments: [lens.uri, lens.position, found] }
        : { title, command: '' };
      return lens;
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('omniscript.openImporter', async files => {
      const pick = files.length === 1 ? { file: files[0] } : await vscode.window.showQuickPick(
        files.map(file => ({ label: path.basename(file), description: vscode.workspace.asRelativePath(file), file })), { placeHolder: 'Imported by' });
      if (pick) await vscode.window.showTextDocument(vscode.Uri.file(pick.file));
    }),
    vscode.languages.registerCodeLensProvider({ language: 'omniscript', scheme: 'file' }, provider),
    vscode.workspace.onDidSaveTextDocument(() => changed.fire()),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('omniscript')) changed.fire(); })
  );
}

module.exports = { activate };