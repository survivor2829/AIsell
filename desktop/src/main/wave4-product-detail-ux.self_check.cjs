"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const sidecarApp = path.join(root, "sidecars", "product-detail", "app");

function run() {
  const themesRaw = JSON.parse(
    fs.readFileSync(path.join(sidecarApp, "static", "themes", "themes.json"), "utf8")
  );
  const themes = Array.isArray(themesRaw?.themes) ? themesRaw.themes : [];
  assert.ok(themes.length >= 8, "Expected at least 8 product detail themes");
  for (const theme of themes) {
    assert.ok(theme.id && theme.name, "Theme must have id and name");
    const vars = theme.vars || {};
    for (const cssVar of [
      "--theme-gradient-hero",
      "--theme-primary",
      "--theme-bg-dark",
      "--theme-bg-section",
      "--theme-text-on-primary",
      "--theme-radius-card",
    ]) {
      assert.ok(vars[cssVar], `Theme ${theme.id} missing CSS var ${cssVar}`);
    }
  }

  const workspaceHtml = fs.readFileSync(
    path.join(sidecarApp, "templates", "workspace.html"),
    "utf8"
  );
  for (const needle of [
    "theme_preview_panel",
    "theme_live_sample",
    "theme_preview_dialog",
    "renderThemePreview",
    "openThemePreviewModal",
    "module_tab_empty_state",
    "productWorkspaceSnapshots",
    "syncOtherModulesForProduct",
    "clearDetailModuleViews",
    "clearAiModuleView",
    "applyDetailSnapshot",
    'alt="${escapeHtml(t.name)}模板预览"',
  ]) {
    assert.ok(workspaceHtml.includes(needle), `workspace.html missing Wave 4 marker: ${needle}`);
  }

  for (const forbidden of ["¥", "人民币", "计费", "DeepSeek 分析", "APIMart 生成", "技术详情"]) {
    assert.ok(!workspaceHtml.includes(forbidden), `Forbidden wording leaked in workspace.html: ${forbidden}`);
  }

  console.log("wave4-product-detail-ux.self_check.cjs passed");
}

run();
