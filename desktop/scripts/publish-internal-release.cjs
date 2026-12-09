const path = require("node:path");

function publication(args) {
  if (args[0] === "--default-components") args = args.slice(1);
  if (args[0] === "--full") {
    const [installer, manifestFile, notesFile, ...extra] = args.slice(1);
    if (!installer || !manifestFile || extra.length) throw new Error("Use --full <installer.exe> <version-manifest.json> [notes.txt]");
    return { kind: "full", options: { installer, manifestFile, notesFile } };
  }
  if (args[0] === "--components") args = args.slice(1);
  const positional = [];
  let channel, urgency = "normal";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--channel") {
      channel = args[++i];
      if (!channel || channel.startsWith("--")) throw new Error("--channel requires a target channel name (test or beta).");
    } else if (arg === "--critical") {
      urgency = "critical";
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown internal publish option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [metadataFile = path.resolve(__dirname, "../../release/components/test/unsigned-component-release.json"), notesFile, ...extra] = positional;
  if (extra.length || !metadataFile.endsWith(".json")) {
    throw new Error("Internal publication defaults to components: [unsigned-component-release.json] [notes.txt] [--channel test|beta] [--critical]. A full installer requires --full.");
  }
  return { kind: "components", options: { metadataFile, notesFile, ...(channel ? { channel } : {}), urgency } };
}

async function main(args = process.argv.slice(2)) {
  const request = publication(args);
  const space = require("./space-usage.cjs").startSpaceRun("publish");
  try {
    const result = request.kind === "full"
      ? await require("./publish-cloud-release.cjs").publish(request.options)
      : await require("./publish-component-release.cjs").publishComponentRelease(request.options);
    space.recordUploads(result.uploadedFileBytes, result.uploadedFiles);
    space.recordDownloads(result.downloadedFileBytes);
    console.log(result);
    space.observe("publication-readback-complete");
    space.finish("completed");
  } catch (error) { space.finish("failed"); throw error; }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { publication };
