"use strict";

// Hard local capability lock for world-changing game actions. Reads stay available even when
// the lock is off; stop_work is always forwarded because it is the emergency brake. The plugin
// manifest defaults this lock to off and the user can enable it explicitly in Astra settings.
const READ_ONLY_LINK_COMMANDS = new Set([
  "get_status", "time_until_night", "enemies_nearby", "bag_contents", "repair_status", "trip_status",
  "inventory_summary", "stash_nearby", "work_status",
]);

function hasEffectiveArgs(args) {
  return Object.values(args || {}).some(value => value !== undefined && value !== null && value !== "");
}

function linkCommandChangesGame(toolName, args = {}) {
  if (toolName === "production") return args.action !== "status" && args.action !== "plan";
  if (toolName === "kitchen" || toolName === "brew") return args.action !== "status" && args.action !== "recipe";
  if (toolName === "spear_return" || toolName === "trip_keep" || toolName === "furnace" || toolName === "farm" || toolName === "furnace_output" || toolName === "warehouse") return args.action !== "status";
  if (toolName === "stop_work") return false;
  if (toolName === "free_mode" || toolName === "wield") return hasEffectiveArgs(args);
  return !READ_ONLY_LINK_COMMANDS.has(toolName);
}

module.exports = { READ_ONLY_LINK_COMMANDS, linkCommandChangesGame };
