const path = require('node:path');
const ts = require(process.env.BIO_TYPESCRIPT || 'typescript');

const configPath = path.join(__dirname, 'tsconfig.json');
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const settings = ts.parseJsonConfigFileContent(config.config, ts.sys, __dirname);
const program = ts.createProgram(settings.fileNames, settings.options);
const diagnostics = [...(config.error ? [config.error] : []), ...settings.errors, ...ts.getPreEmitDiagnostics(program)];
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: name => name,
    getNewLine: () => '\n',
  }));
  process.exitCode = 1;
} else if (!process.argv.includes('--check')) {
  process.exitCode = Number(program.emit().emitSkipped);
}
