// client/main.js
// Entry point: the language client (extension.js) plus the run/build commands (run.js).
const base = require('./extension');
const run = require('./run');

exports.activate = async function activate(context) {
  if (base.activate) await base.activate(context);
  run.activate(context);
};
exports.deactivate = function deactivate() {
  return base.deactivate ? base.deactivate() : undefined;
};
