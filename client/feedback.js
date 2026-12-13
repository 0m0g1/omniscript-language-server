// client/feedback.js
// "Help and feedback" view: opens a pre-filled GitHub issue. Never includes source code.
const vscode = require('vscode');
const os = require('os');
const path = require('path');
const engineLib = require('../shared/engine');

const REPO = 'https://github.com/0m0g1/omniscript';   // one place to change if the repo moves
const cfg = () => vscode.workspace.getConfiguration('omniscript');

const KINDS = {
  bug:        { label: 'Report a bug',       icon: 'bug',         template: 'bug.yml',        labels: 'bug' },
  suggestion: { label: 'Suggest a feature',  icon: 'lightbulb',   template: 'suggestion.yml', labels: 'enhancement' },
  feedback:   { label: 'Send feedback',      icon: 'comment',     template: 'feedback.yml',   labels: 'feedback' }
};

async function info() {
  const ws = ((vscode.workspace.workspaceFolders || [])[0] || {}).uri?.fsPath;
  const ext = vscode.extensions.getExtension('omniscript.omniscript-langserver') ||
    vscode.extensions.all.find(e => /omniscript/i.test(e.id) && e.packageJSON.contributes);
  let engine = 'not found';
  if (ws) {
    const res = engineLib.resolveEngine({ setting: cfg().get('enginePath', ''), workspaceRoot: ws });
    if (res.found) { const v = await engineLib.engineVersion(res.exe, ws); engine = (v && v.version) || 'unknown version'; }
  }
  return [`Extension: ${ext ? ext.packageJSON.version : 'unknown'}`, `Engine: ${engine}`,
    `VS Code: ${vscode.version}`, `OS: ${os.type()} ${os.release()} (${os.arch()})`].join('\n');
}

// First diagnostic on the active file, message only (no source text).
function activeProblem() {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return '';
  const d = vscode.languages.getDiagnostics(ed.document.uri)[0];
  return d ? `${path.basename(ed.document.fileName)}:${d.range.start.line + 1}: ${d.message}` : '';
}

function activate(context) {
  const open = async kind => {
    const k = KINDS[kind];
    const q = new URLSearchParams({ template: k.template, labels: k.labels, environment: await info() });
    const problem = kind === 'bug' ? activeProblem() : '';
    if (problem) q.set('error', problem);
    await vscode.env.openExternal(vscode.Uri.parse(`${REPO}/issues/new?${q}`));
  };
  const items = [
    ...Object.entries(KINDS).map(([k, v]) => ({ label: v.label, icon: v.icon, command: 'omniscript.feedback.' + k })),
    { label: 'Copy diagnostic info', icon: 'copy', command: 'omniscript.feedback.copy' },
    { label: 'Open documentation', icon: 'book', command: 'omniscript.feedback.docs' },
    { label: 'Browse open issues', icon: 'issues', command: 'omniscript.feedback.issues' }
  ];
  const node = i => { const t = new vscode.TreeItem(i.label); t.iconPath = new vscode.ThemeIcon(i.icon); t.command = { command: i.command, title: i.label }; return t; };
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('omniscript.help', { getTreeItem: i => i, getChildren: p => (p ? [] : items.map(node)) }),
    ...Object.keys(KINDS).map(k => vscode.commands.registerCommand('omniscript.feedback.' + k, () => open(k))),
    vscode.commands.registerCommand('omniscript.feedback.copy', async () => {
      await vscode.env.clipboard.writeText(await info());
      vscode.window.showInformationMessage('Diagnostic info copied.');
    }),
    vscode.commands.registerCommand('omniscript.feedback.docs', () => vscode.env.openExternal(vscode.Uri.parse(REPO + '#readme'))),
    vscode.commands.registerCommand('omniscript.feedback.issues', () => vscode.env.openExternal(vscode.Uri.parse(REPO + '/issues')))
  );
}
module.exports = { activate };