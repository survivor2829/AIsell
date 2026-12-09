"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const ts = require("typescript");

const desktopDir = path.resolve(__dirname, "..");

function checkProject(configName) {
  const configPath = path.join(desktopDir, configName);
  const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.ok(!loaded.error, `Failed to read ${configName}: ${loaded.error?.messageText || ""}`);
  const parsed = ts.parseJsonConfigFileContent(loaded.config, ts.sys, desktopDir);
  assert.equal(parsed.errors.length, 0, `Invalid ${configName}: ${ts.formatDiagnosticsWithColorAndContext(parsed.errors, formatHost())}`);
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost());
    throw new Error(`${configName} failed with ${diagnostics.length} TypeScript diagnostic(s):\n${formatted}`);
  }
  return parsed.fileNames.length;
}

function formatHost() {
  return {
    getCurrentDirectory: () => desktopDir,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => "\n"
  };
}

const rendererFiles = checkProject("tsconfig.json");
const checkJsFiles = checkProject("tsconfig.checkjs.json");
console.log(`typecheck self-check passed (${rendererFiles} renderer + ${checkJsFiles} checkjs files, 0 errors)`);
