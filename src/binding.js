"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const valid = id => typeof id === "string" &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

// "" selects the plugin's original thread. null means an explicit target
// was lost: never silently reroute a conversation or replay the message.
class Binding {
  constructor(dir) {
    this.file = path.join(dir, "valheim-chat.json");
    this.id = "";
    this.storageError = false;
  }

  load() {
    this.storageError = false;
    try {
      const id = JSON.parse(fs.readFileSync(this.file, "utf8")).conversationId;
      this.id = valid(id) ? id : null;
      this.storageError = id !== null && !valid(id);
    } catch (err) {
      this.storageError = err.code !== "ENOENT";
      this.id = this.storageError ? null : "";
    }
  }

  save(id) {
    const temp = this.file + "." + randomUUID();
    try {
      if (id === "") fs.rmSync(this.file, { force: true });
      else {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(temp, JSON.stringify({ conversationId: id }), { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, this.file);
      }
      this.id = id;
      this.storageError = false;
      return true;
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch {}
      if (id === null) this.id = null;
      this.storageError = true;
      return false;
    }
  }

  status(current) {
    return {
      destination: this.id === "" ? "plugin" : this.id === null ? "rebind_required" : "bound",
      bound_here: valid(current) ? current === this.id : null,
      storage_error: this.storageError,
    };
  }
}

function lostTarget(err) {
  return err?.code === 3 || err?.errorDetail?.code === "PLUGIN_ERROR_NOT_FOUND" ||
    /conversation_gone:|conversation .* does not exist/i.test([err?.message, err?.details, err?.error].join(" "));
}

module.exports = { Binding, valid, lostTarget };
