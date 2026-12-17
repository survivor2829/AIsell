const path = require("node:path");

// Windows 重定向的用户文件夹可能无法解析。仅用于导出，不替换应用数据目录。
function optionalExportPath(app, name) {
  try {
    const directory = app.getPath(name);
    return typeof directory === "string" && path.isAbsolute(directory) ? directory : "";
  } catch {
    return "";
  }
}

function pictureExportDir(app, folder) {
  const base = optionalExportPath(app, "pictures") || optionalExportPath(app, "downloads")
    || optionalExportPath(app, "desktop") || optionalExportPath(app, "home");
  // 自动保存不能像另存为对话框那样只传文件名，否则可能写进工作目录。
  return base ? path.join(base, folder) : "";
}

module.exports = { optionalExportPath, pictureExportDir };
