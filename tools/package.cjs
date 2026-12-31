// SPDX-License-Identifier: MIT
"use strict";
const fs = require("node:fs");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {notices} = require("./notices.cjs");
const meta = require("../package.json");
const root = path.resolve(__dirname, "..");
const cli = process.env.ASTRA_PLUGIN_CLI || "astra-plugin";
const out = path.resolve(process.argv[2] || path.join(root, "release"));
const name = meta.name + "-" + meta.version + "-windows-x64.astraplugin";
const read = file => fs.readFileSync(path.join(root, file), "utf8");

assert.equal(process.platform, "win32", "Run on Windows");
assert.equal(process.arch, "x64");
assert(!fs.existsSync(out), "Choose a fresh output directory");
assert.equal(read("THIRD_PARTY_NOTICES.txt"), notices(), "Regenerate notices and review the changes");
const manifest = read("plugin.toml");
assert.equal(manifest.match(/^id = "(.+)"$/m)?.[1], meta.name);
assert.equal(manifest.match(/^version = "(.+)"$/m)?.[1], meta.version);

const temp = fs.mkdtempSync(path.join(root, ".reborn-workshop-"));
const stage = path.join(temp, "stage");
const env = {...process.env, LOCALAPPDATA:path.join(temp, "test-profile")};
const run = (cwd, file, ...args) => execFileSync(file, args, {
  cwd, env, windowsHide:true, stdio:"inherit", timeout:180000,
});
try {
  fs.mkdirSync(env.LOCALAPPDATA);
  run(root, process.execPath, "--test", "tests/companion.test.cjs");
  run(root, cli, "check", ".");
  run(root, cli, "locale", "check");
  run(root, "bun", "run", "build");
  const js = read("dist/index.js").replaceAll("\\\\","\\");
  assert(!js.includes(root) && !js.includes(os.homedir()), "Build contains local paths");
  // Only runtime files and license notices can enter the bundle.
  for (const file of ["plugin.toml","LICENSE","THIRD_PARTY_NOTICES.txt","icon.svg","README.md",
                      "dist/index.js","locales/en.json","locales/ru.json","locales.lock.json"]) {
    const dest = path.join(stage, file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.copyFileSync(path.join(root, file), dest);
  }
  const bundle = path.join(temp, name);
  run(stage, cli, "test", "--no-build", ".");
  run(stage, cli, "build", ".", "--reproducible", "-o", bundle);
  run(stage, cli, "verify", bundle);
  const digest = createHash("sha256").update(fs.readFileSync(bundle)).digest("hex");
  fs.mkdirSync(out);
  fs.copyFileSync(bundle, path.join(out,name), fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(out,"SHA256SUMS.txt"), digest + "  " + name + "\n", {flag:"wx"});
  console.log("Verified", name, digest);
} finally {
  // Created by mkdtemp above, never the output directory or the project's root.
  const actual = fs.realpathSync.native(temp);
  assert.equal(path.dirname(actual), fs.realpathSync.native(root));
  assert.match(path.basename(actual), /^\.reborn-workshop-[a-zA-Z0-9]{6}$/);
  fs.rmSync(actual, {recursive:true});
}
