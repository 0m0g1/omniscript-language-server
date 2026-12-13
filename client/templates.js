// client/templates.js
// "New GUI app": writes a starter .os file that uses standard/1/Canvas.os (and optionally Ui.os).
// The templates follow examples/graphics/bouncer.os and docs/guide/OMNISCRIPT_UI_CANVAS_GUIDE.md.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

function canvasTemplate(title) {
  return `// ${title}: Canvas starter. Click to drop a circle, Esc quits.
module C = import "standard/1/Canvas.os";

function main() => int {
    let app: C.Canvas;
    if (!app.init()) return 1;

    let win: C.Win* = app.createWindow("${title}", 800, 600);
    if (win == nullptr) { app.quit(); return 2; }
    let pen: C.Pen2D* = win.context2d();

    let cx: float = 400.0;
    let cy: float = 300.0;

    while (app.frame()) {
        if (win.keyPressed(256)) win.close();            // Esc
        if (win.mousePressed()) { cx = win.mx; cy = win.my; }

        pen.clear(0.08, 0.09, 0.12, 1.0);
        pen.circle(cx, cy, 24.0, 0x00A4EBFF);
        pen.text(10.0, 10.0, "Click anywhere | Esc: quit", 0xCCCCCCFF);

        app.present();
    }

    app.quit();
    return 0;
}
`;
}

function uiTemplate(title) {
  return `// ${title}: Ui starter. A label and a button with a click counter, Esc quits.
module C = import "standard/1/Canvas.os";
module UI = import "standard/1/Ui.os";
module CMem = import "standard/1/c/mem.os";

// Writes the decimal digits of v (v >= 0) into buf, NUL-terminated. buf needs >= 12 bytes.
function itoa(buf: char*, v: int) => void {
    let n: int = v;
    if (n < 0) n = 0;
    if (n == 0) { buf[0] = 48 as char; buf[1] = 0 as char; return; }
    let len: int = 0;
    let t: int = n;
    while (t > 0) { len = len + 1; t = t / 10; }
    buf[len] = 0 as char;
    let i: int = len - 1;
    while (n > 0) {
        buf[i] = (48 + n % 10) as char;
        n = n / 10;
        i = i - 1;
    }
}

function main() => int {
    let app: C.Canvas;
    if (!app.init()) return 1;

    let win: C.Win* = app.createWindow("${title}", 800, 600);
    if (win == nullptr) { app.quit(); return 2; }

    let ui: UI.Ui;
    ui.init(win);
    let root: UI.Node* = ui.root();

    ui.addCss(".page { padding: 24px; background-color: #14161f; }");
    ui.addCss(".title { color: #e8e8f0; font-size: 24px; }");
    ui.addCss(".dim { color: #8a8fa8; }");
    ui.addCss(".btn { background-color: #2a2a3d; color: #e8e8f0; border: 1px solid #00A4EB; padding: 6px 12px; white-space: nowrap; }");
    ui.addCss(".btn:hover { background-color: #3a3a58; }");

    root.setAttr("class", "page");
    let heading: UI.Node* = root.label("${title}");
    heading.setAttr("class", "title");
    let btn: UI.Node* = root.button("Click me");
    btn.setAttr("class", "btn");
    let count: UI.Node* = root.label("0");
    count.setAttr("class", "dim");

    let num = CMem.malloc(16) as char*;
    let clicks: int = 0;

    while (app.frame()) {
        ui.frame();
        if (btn.clicked) {
            clicks = clicks + 1;
            itoa(num, clicks);
            count.setText(num);
        }
        if (win.keyPressed(256)) win.close();            // Esc
        app.present();
    }

    ui.destroy();
    CMem.free(num as void*);
    app.quit();
    return 0;
}
`;
}

const KINDS = [
  { label: 'Canvas (2D drawing)', description: 'window + pen: shapes, text, mouse and keys', make: canvasTemplate },
  { label: 'Ui (labels and buttons)', description: 'window + Ui nodes with CSS and click flags', make: uiTemplate }
];

async function newGuiApp() {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  if (!folder) { vscode.window.showWarningMessage('Open a folder first, then create the GUI app in it.'); return; }
  const kind = await vscode.window.showQuickPick(KINDS, { title: 'New GUI app', placeHolder: 'What kind of GUI app?' });
  if (!kind) return;
  const name = await vscode.window.showInputBox({
    title: 'New GUI app', prompt: 'File name (without .os)', value: 'gui_app',
    validateInput: v => {
      if (!/^[A-Za-z_][A-Za-z0-9_\-]*$/.test(v || '')) return 'Use letters, digits, _ or - (not starting with a digit).';
      if (fs.existsSync(path.join(folder.uri.fsPath, v + '.os'))) return v + '.os already exists here.';
      return null;
    }
  });
  if (!name) return;
  const target = vscode.Uri.file(path.join(folder.uri.fsPath, name + '.os'));
  await vscode.workspace.fs.writeFile(target, Buffer.from(kind.make(name), 'utf8'));
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target));
  const pick = await vscode.window.showInformationMessage(name + '.os created.', 'Run', 'Build and run');
  if (pick === 'Run') vscode.commands.executeCommand('omniscript.run');
  if (pick === 'Build and run') vscode.commands.executeCommand('omniscript.buildRun');
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('omniscript.newGuiApp', newGuiApp));
}

module.exports = { activate, canvasTemplate, uiTemplate };