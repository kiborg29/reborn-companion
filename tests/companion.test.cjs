// SPDX-License-Identifier: MIT
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { MockDaemon } = require("astra-plugin-sdk/testing");
const { Client } = require("../src/client");
const { define } = require("../src/index");
const { notices } = require("../tools/notices.cjs");
const read = file => fs.readFileSync(path.resolve(__dirname, "..", file), "utf8");
const manifest = read("plugin.toml");
const schema = JSON.parse(manifest.split('"""')[1]);

test("English and Russian cards match the settings and describe data sharing", () => {
  const en = JSON.parse(read("locales/en.json"));
  const ru = JSON.parse(read("locales/ru.json"));
  assert.equal(en["listing.name"],"Valheim Reborn for Astra");
  assert.equal(ru["listing.name"],en["listing.name"]);
  assert.equal(en["listing.name"],manifest.match(/^name = "(.+)"$/m)[1]);
  assert.equal(en["listing.description"],manifest.match(/^description = "(.+)"$/m)[1]);
  assert.match(en["listing.description"], /AI provider/);
  assert.match(ru["listing.description"], /ИИ-провайдер/);
  assert.deepEqual(Object.keys(en).sort(),Object.keys(ru).sort());
  for (const option of Object.values(schema.properties)) {
    assert.match(option.title,/^\$config\./);
    for (const lang of [en,ru]) assert(lang[option.title.slice(1)]?.trim());
    if (option.type === "boolean") assert.equal(option.default,false);
  }
});

test("dependency notice inventory matches the lockfile", () => {
  assert.equal(read("THIRD_PARTY_NOTICES.txt"),notices());
});

test("SDK registration and denials without access to Astra or a real game", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "reborn-sdk-"));
  const client = new Client(path.join(temp, "pairing-v2"));
  const daemon = await MockDaemon.start({requireSessionToken:true});
  let bridge;
  try {
    const plugin = define(client);
    assert.deepEqual(plugin.definition.events.subscribe, ["state_changed"]);
    bridge = await daemon.launch(plugin, {pluginId:"reborn-companion"});
    const names = (await bridge.listTools()).map(t => t.name);
    assert.equal(new Set(names).size, 59);
    assert(names.every(n => /^reborn_[a-z_]+$/.test(n)));
    const invoke = (name,args={}) => bridge.callTool("reborn_"+name,args);
    const result = async (name,args) => {
      const reply = await invoke(name,args);
      assert.equal(reply.success,true,reply.error);
      return JSON.parse(reply.result);
    };
    assert.deepEqual(await result("bridge_status"),{connected:false,actions_allowed:false,game_memory:false,
      auto_start_free_mode:false,auto_start_supported:false});
    await bridge.unary("OnConfigChanged",{configJson:JSON.stringify({auto_start_free_mode:true})});
    const status=await result("bridge_status");
    assert(status.auto_start_free_mode && !status.actions_allowed && !status.auto_start_supported);
    const tools=await bridge.listTools();
    const move=tools.find(t=>t.name==="reborn_move");
    assert.match(move.description,/стой здесь.*стой на месте.*to=stay/);
    assert.match(move.description,/doing=stay/);
    const stop=tools.find(t=>t.name==="reborn_stop");
    assert.match(stop.description,/reborn_move.*doing=stay/);
    assert.match(stop.description,/intent=emergency.*intent=stay/);
    assert.equal((await result("memory")).error,"memory_disabled");
    assert.equal((await result("initiative",{action:"status"})).error,"memory_disabled");
    assert.equal((await result("fight",{order:"guard"})).error,"guard_not_requested");
    assert.equal((await result("home_reset",{confirm:false})).error,"confirmation_required");
    assert.match((await invoke("gather",{resource:"wood",amount:2})).error,/действия запрещены/);
    assert.match((await invoke("move",{to:"follow"})).error,/Сопряжение/);
    assert.equal(daemon.callsTo("SendChatMessage").length,0);
    assert.deepEqual(fs.readdirSync(temp),[]);
  } finally {
    if (bridge) await bridge.close();
    await daemon.stop();
    client.close();
    fs.rmdirSync(temp);
  }
});
