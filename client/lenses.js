// client/lenses.js
// Informational code lenses: "Part of emu.os" on included files, references and implementations.
const vscode = require('vscode');
const path = require('path');

const cfg = () => vscode.workspace.getConfiguration('omniscript');
const DECL = /^(\s*(?:(?:public|private|protected|export|safe|async|inline|noexcept|abstract|final|packed)\s+)*(function|struct|class|interface|enum)(?:\s+class)?\s+)([A-Za-z_]\w*)/;

class Lens extends vscode.CodeLens {
  constructor(range, kind, uri, position) {
    super(range);
    this.kind = kind; this.uri = uri; this.position = position;
  }
}

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

// host: { entryFor, workspaceFolderFor } from run.js
function activate(context, host) {
  const changed = new vscode.EventEmitter();

  const provider = {
    onDidChangeCodeLenses: changed.event,
    provideCodeLenses(document) {
      if (!cfg().get('codeLens', true)) return [];
      const want = cfg().get('codeLensInfo', ['entry', 'references', 'implementations']);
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
    vscode.languages.registerCodeLensProvider({ language: 'omniscript', scheme: 'file' }, provider),
    vscode.workspace.onDidSaveTextDocument(() => changed.fire()),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('omniscript')) changed.fire(); })
  );
}

module.exports = { activate };