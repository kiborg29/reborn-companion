// SPDX-License-Identifier: MIT
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const root = path.resolve(__dirname, "..");
const sdkRevision = "bbba08285d96508f8c8459ce0b639f417543b8dc";

function notices() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.equal(lock.packages["node_modules/astra-plugin-sdk"].version, "0.7.5",
    "Check the SDK source revision before changing versions");
  const sections = [
    "Reborn Companion for Valheim\nThird-party notices",
    "This inventory covers every npm dependency in the lockfile, including build-time packages.\n" +
    "The plugin code is distributed under the MIT license. Each dependency retains its own terms.",
    "AstraPlugins — a Minice project — https://minice.ai\n" +
    "The bundle includes the unchanged Astra TypeScript SDK 0.7.5 under MPL-2.0.\n" +
    "The corresponding TypeScript source is available under MPL-2.0 at\n" +
    "https://github.com/mihailinl/AstraPlugins/tree/" + sdkRevision + "/astra-plugin-sdk-ts\n" +
    "This repository keeps the original SDK notice below, including its historical wording.\n" +
    "The license identified by the SDK package manifest and LICENSE is MPL-2.0."
  ];
  for (const folder of Object.keys(lock.packages).filter(Boolean).sort()) {
    assert.match(folder, /^node_modules\/(?:@?[\w.-]+\/)*[\w.-]+$/);
    assert(!folder.split("/").includes(".."));
    const base = path.join(root, folder);
    const dep = lock.packages[folder];
    const info = JSON.parse(fs.readFileSync(path.join(base, "package.json"), "utf8"));
    assert.equal(info.version, dep.version, folder);
    assert.equal(info.name, folder.split("node_modules/").at(-1));
    assert.equal(info.license, dep.license, folder);
    assert(dep.license && /^https:\/\/registry\.npmjs\.org\//.test(dep.resolved), folder);
    const files = fs.readdirSync(base).filter(name => /^(licen[cs]e|notice|copying)([.-]|$)/i.test(name)).sort();
    assert(files.some(name => /^licen[cs]e/i.test(name)), "Missing license for " + info.name);
    if (info.name === "astra-plugin-sdk") assert(files.includes("NOTICE"));
    sections.push("=".repeat(72) + "\n" + info.name + " " + info.version + " (" + dep.license + ")\n" + dep.resolved);
    for (const name of files) {
      const file = path.join(base, name);
      assert(fs.lstatSync(file).isFile());
      const body = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").trimEnd();
      assert(body && !body.includes("\uFFFD"), name);
      sections.push(name + "\n" + body);
    }
  }
  return sections.join("\n\n") + "\n";
}
if (require.main === module) process.stdout.write(notices());
module.exports = { notices };
