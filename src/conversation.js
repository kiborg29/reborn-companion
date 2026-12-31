"use strict";

const { Moment } = require("./moment.js");
const { Binding, valid, lostTarget } = require("./binding.js");
const testPrompt = "Проверка диалога от мода Valheim. Произнеси только вопрос «Куда завтра отправимся — в лес или к морю?» без действий и вызовов инструментов.";

// Astra displays this as a chat message. Keep it short, fixed and free of instructions.
const homeEvent = "🏠 Valheim · Вы вернулись домой после похода.";

const TALKATIVENESS = ["quiet", "calm", "natural", "talkative"];
// Quieter levels skip some eligible automatic repeats of the same occasion kind.
const REPEAT_FILTER = { quiet: 3, calm: 1, natural: 0, talkative: 0 };
const PAUSE_MS = 15 * 60 * 1000;

// Choose only observations supported by the current scene. Raw Link fields,
// names and user-provided text never become part of a prompt.
function trailEvent(data) {
  if (data.place !== "outdoors" || !Number.isFinite(data.health_pct) ||
      data.health_pct < 50 || data.health_pct > 100) return null;
  switch (data.weather) {
    case "rain": return "🌧️ Valheim · Вы идёте вместе под дождём.";
    case "storm": return "⛈️ Valheim · Вы в пути, вокруг бушует буря.";
    case "fog": return "🌫️ Valheim · Вы пробираетесь сквозь туман.";
    case "snow": return "❄️ Valheim · Вы идёте вместе под снегом.";
    case "snowstorm": return "❄️ Valheim · Вы в пути, вокруг метель.";
    case "clear":
    case "other":
    case "ash": break;
    default: return null;
  }
  switch (data.biome) {
    case "meadows": return "🌿 Valheim · Вы вместе идёте по лугам.";
    case "black_forest": return "🌲 Valheim · Вы вместе идёте по Чёрному лесу.";
    case "mountain": return "🏔️ Valheim · Вы вместе идёте по горам.";
    case "plains": return "🌾 Valheim · Вы вместе идёте по равнинам.";
    case "swamp": return "🌿 Valheim · Вы вместе пробираетесь через болото.";
    default: return "🥾 Valheim · Вы уже некоторое время в пути вместе.";
  }
}

class Conversation {
  constructor(clock = () => performance.now(), dir) {
    this.clock = clock;
    this.timing = true;
    this.moment = new Moment();
    this.waiting = null;
    this.binding = new Binding(dir);
    this.testTimer = null;
    this.testResult = "none";
    this.ctx = null;
    this.enabled = false;
    this.voice = "";
    this.idleSince = Infinity;
    this.blockedUntil = 0;
    this.next = 0;
    this.nextAny = 0;
    this.lastWalk = -Infinity;
    this.walkEnabled = false;
    this.walkMinutes = 5;
    this.talkativeness = "natural";
    this.plan = "auto";
    this.pauseUntil = 0;
    this.repeatSkips = { home: 0, walk: 0 };
    this.lastWalkLine = null;
    this.walkRepeatSkipped = false;
    this.turn = null;
    this.turnKind = null;
    this.reset();
  }

  // An accepted manual game order may come from a fresh 0.2.9 chat.
  // Never rewrite an explicit binding, or follow a read or an automatic turn.
  get destination() {
    return this.sessionChat === undefined ? this.binding.id : this.sessionChat;
  }

  followOrder(current, bridge) {
    if (this.syncProfile) return;
    if (!valid(current) || !valid(this.binding.id) || this.destination === null ||
        !this.ctx || this.turn || this.testTimer || !this.enabled || bridge.stopping ||
        !bridge.connected || bridge.world?.alone !== true || this.destination === current) return;
    this.sessionChat = current === this.binding.id ? undefined : current;
    // A chat change cancels an unsent one-shot, never the player's silence.
    if (this.plan !== "pause") this.resetPlan();
    this.clearEdges();
    this.log("session destination updated");
  }

  profileChanged() {
    this.sessionChat = undefined;
    this.cancelTest();
    this.testResult = "none";
    this.clearEdges();
    this.resetPlan();
    this.result = "waiting_for_world";
    this.next = this.nextAny = 0;
    this.lastWalk = -Infinity;
    this.activity();
  }

  reset(keepChat = false) {
    if (!keepChat) this.sessionChat = undefined;
    this.cancelTest();
    this.resetPlan();
    this.active = false;
    this.clearEdges();
    this.quiet = false;
    this.result = "waiting_for_world";
    // Never clear the in-flight guard while the host may still be answering.
  }

  start(ctx) {
    this.binding.load();
    this.ctx = ctx;
    this.configure({
      local_timing: ctx.configValue("local_timing", true),
      homecoming_voice: ctx.configValue("homecoming_voice", true),
      trail_voice: ctx.configValue("trail_voice", true),
      trail_minutes: ctx.configValue("trail_minutes", 5),
      talkativeness: ctx.configValue("talkativeness", "natural"),
    });
  }

  configure(config = {}) {
    this.cancelMoment();
    this.timing = (config.local_timing ?? this.timing) === true;
    this.enabled = (config.homecoming_voice ?? true) === true;
    this.walkEnabled = (config.trail_voice ?? true) === true;
    if (!this.timing || !this.enabled || !this.walkEnabled) {
      this.moment.clear();
      this.arrivalNote = null;
    }
    const minutes = config.trail_minutes;
    this.walkMinutes = Number.isInteger(minutes) && minutes >= 5 && minutes <= 60 ? minutes : 5;
    const level = config.talkativeness === undefined
      ? this.talkativeness
      : (TALKATIVENESS.includes(config.talkativeness) ? config.talkativeness : "natural");
    if (level !== this.talkativeness) {
      this.talkativeness = level;
      this.resetRepeatFilter();
    }
    if (!this.enabled) {
      this.cancelTest();
      this.resetPlan();
    } else if (!this.walkEnabled && this.plan === "walk") {
      this.resetPlan();
    }
  }

  resetPlan() {
    this.plan = "auto";
    this.pauseUntil = 0;
    this.resetRepeatFilter();
  }

  resetRepeatFilter() {
    this.repeatSkips = { home: 0, walk: 0 };
    this.lastWalkLine = null;
    this.walkRepeatSkipped = false;
  }

  refreshPlan(now = this.clock()) {
    if (this.plan === "pause" && now >= this.pauseUntil) {
      this.plan = "auto";
      this.pauseUntil = 0;
      this.resetRepeatFilter();
      this.log("initiative pause ended");
    }
    return this.plan;
  }

  initiativeStatus(now = this.clock()) {
    const plan = this.refreshPlan(now);
    return {
      plan,
      talkativeness: this.talkativeness,
      pause_remaining_s: plan === "pause" ? Math.max(0, Math.ceil((this.pauseUntil - now) / 1000)) : 0,
      repeat_filter: REPEAT_FILTER[this.talkativeness] || 0,
    };
  }

  /**
   * The model's safe, local next-occasion choice. It never calls the game, sends a new
   * chat request, changes the binding or changes settings; only the in-memory plan moves.
   */
  initiative(action, current, bridge, overridePause = false) {
    this.syncProfile?.();
    const now = this.clock();
    const result = error => error
      ? { ok: false, error }
      : { ok: true, ...this.initiativeStatus(now) };
    const refuse = error => {
      this.log("initiative refused " + error);
      return result(error);
    };
    if (!["auto", "walk", "home", "pause", "status"].includes(action)) return refuse("bad_args");
    if (!this.ctx || !bridge || bridge.stopping) return refuse("inactive");
    if (!valid(current)) return refuse("no_chat_id");
    if (!this.destination || current !== this.destination) return refuse("bind_here_first");
    if (!this.enabled) return refuse("voice_disabled");
    if (!this.active || !bridge.connected || bridge.world?.alone !== true) return refuse("inactive");
    if (action === "status") {
      this.log("initiative status");
      return result();
    }
    // An active pause is a hard local guard, not only a prompt rule. The model may renew
    // the pause, but resuming early requires the explicit override flag intended for a
    // direct player request; an accidental walk/home/auto call is refused here.
    const pauseActive = this.plan === "pause" && now < this.pauseUntil;
    if (pauseActive && action !== "pause" && overridePause !== true) return refuse("pause_active");
    if (action === "walk" && !this.walkEnabled) return refuse("trail_disabled");
    if (bridge.pending) return refuse("busy");
    if (this.testTimer || this.turnKind === "test") return refuse("test_mode");
    if (this.turn && this.turnKind !== "initiative") return refuse("busy");
    this.cancelMoment();
    if (action === "pause") {
      this.moment.clear();
      this.plan = "pause";
      this.pauseUntil = now + PAUSE_MS;
    } else {
      this.plan = action;
      this.pauseUntil = 0;
    }
    this.resetRepeatFilter();
    this.log("initiative " + action);
    return result();
  }

  planReady(meta) {
    const plan = this.refreshPlan(this.clock());
    return meta.plan === "auto" ? plan === "auto" : plan === meta.plan;
  }

  consumePlan(meta) {
    if (!meta) return;
    if (meta.source === "one-shot") {
      if (this.plan === meta.plan) {
        this.plan = "auto";
        this.pauseUntil = 0;
        this.resetRepeatFilter();
        this.log("initiative used " + meta.plan);
      }
    } else if (meta.source === "auto") {
      const quota = REPEAT_FILTER[this.talkativeness] || 0;
      if (quota > 0 && (meta.kind === "home" || meta.kind === "walk")) {
        this.repeatSkips[meta.kind] = quota;
      }
    }
    if (meta.kind === "home") {
      this.lastWalkLine = null;
      this.walkRepeatSkipped = false;
    } else if (meta.kind === "walk") {
      if (this.timing) this.moment.sent(this.clock(), meta.prompt);
      this.lastWalkLine = meta.prompt;
      this.walkRepeatSkipped = false;
    }
  }

  cancelMoment() {
    if (this.waiting) clearTimeout(this.waiting.timer);
    this.waiting = null;
  }

  clearEdges() {
    this.cancelMoment();
    this.moment.clear();
    this.arrivalNote = null;
    this.wasHome = null;
    this.wasWalking = null;
    this.currentEvent = null;
  }

  command(action, current, bridge) {
    this.syncProfile?.();
    bridge.profiles?.invoked(current);
    const result = error => ({ ok: !error, error, ...this.status(current) });
    const refuse = error => {
      this.log("chat refused " + error);
      return result(error);
    };
    if (action === "status") {
      this.log("chat status");
      return result();
    }
    if (!this.ctx || bridge.stopping) return refuse("inactive");
    if (this.turn) return refuse("busy");
    if (!valid(current)) return refuse("no_chat_id");
    if (this.syncProfile && !bridge.profiles.current) return refuse("no_character");
    if (this.binding.other?.(current)) return refuse("chat_in_use");
    if (action === "unbind") {
      if (this.binding.id && current !== this.binding.id) return refuse("different_chat");
      if (!this.binding.save("")) return refuse("storage_error");
      this.sessionChat = undefined;
      this.cancelTest();
      this.testResult = "none";
      this.resetPlan();
      this.clearEdges();
      this.log("unbound");
      return result();
    }
    if (this.testTimer) return refuse("busy");
    if (action === "bind" || action === "bind_and_test") {
      if (!this.binding.save(current)) return refuse("storage_error");
      this.sessionChat = undefined;
      this.testResult = "none";
      this.resetPlan();
      this.clearEdges();
      this.log("bound");
      if (action === "bind") return result();
    } else if (action !== "test" || current !== this.destination) return refuse("bind_here_first");
    if (!this.enabled) return refuse("voice_disabled");
    // The invoking chat must be free to finish its own turn first.
    this.activity();
    this.testResult = "scheduled";
    this.testDeadline = this.clock() + 45000;
    this.testTimer = setInterval(() => this.pollTest(bridge), 500);
    this.testTimer.unref();
    return result();
  }

  cancelTest(reason = "cancelled") {
    if (!this.testTimer) return;
    clearInterval(this.testTimer);
    this.testTimer = null;
    this.testResult = reason;
    this.log("test " + reason);
  }

  pollTest(bridge) {
    if (!this.testTimer) return;
    const now = this.clock();
    if (!this.enabled || !this.ctx || bridge.stopping) return this.cancelTest();
    if (now >= this.testDeadline) return this.cancelTest("timed_out");
    if (this.turn || bridge.pending || now < this.blockedUntil || now - this.idleSince < 6000) return;
    this.cancelTest("requesting");
    this.send(testPrompt, "testResult", () => this.enabled && this.ctx && !bridge.stopping &&
      !bridge.pending && this.clock() - this.idleSince >= 6000 && this.clock() >= this.blockedUntil);
  }

  state(name) {
    const current = typeof name === "string" ? name.toLowerCase() : "";
    if (!this.voice && current) this.log("voice state received");
    if (current === "ready" || current === "listening") {
      if (!Number.isFinite(this.idleSince)) this.idleSince = this.clock();
    } else {
      this.idleSince = Infinity;
    }
    if (current === "capturing") this.moment.engaged();
    if (!Number.isFinite(this.idleSince)) this.cancelMoment();
    this.voice = current;
  }

  activity() {
    this.cancelMoment();
    this.blockedUntil = this.clock() + 6000;
  }

  event(name, bridge) {
    if (name === "session_started" || name === "player_revived") {
      this.active = true;
      if (name === "session_started") this.resetPlan();
      this.clearEdges();
      this.activity();
      return;
    }
    if (name === "session_ended" || name === "player_died") return this.reset(name === "player_died");
    if (name === "player_hurt" || name === "player_fell") {
      if (this.timing) this.moment.danger(this.clock());
      this.activity();
    }
  }

  context(data, bridge) {
    const previous = this.wasHome;
    const lastWalkSignal = this.wasWalking;
    this.wasHome = data?.recently_home;
    this.wasWalking = data?.quiet_walk;
    const walking = this.wasWalking === true && this.wasHome === false;
    if (this.wasHome === true && previous !== true && this.timing) {
      this.arrivalNote = this.moment.home(homeEvent, this.clock());
    }
    if (!this.wasHome) this.arrivalNote = null;
    this.currentEvent = data?.enemies_near !== 0 || this.quiet ? null
      : this.wasHome === true ? homeEvent : walking ? trailEvent(data) : null;
    if (this.waiting && this.waiting.prompt !== this.currentEvent) this.cancelMoment();
    if (this.timing && this.enabled && this.active && data?.enemies_near > 0) this.moment.danger(this.clock());
    // The first context can be the last value from before a reconnect.
    const prompt = this.currentEvent;
    if (!prompt || (walking ? lastWalkSignal : previous) !== false) return;

    this.cancelMoment();
    this.consider(prompt, walking, data, bridge, this.clock());
  }

  consider(prompt, walking, data, bridge, observed, retry = false) {
    const now = this.clock();
    const prefix = walking ? "walk " : "";
    const kind = walking ? "walk" : "home";
    const plan = this.refreshPlan(now);
    if (plan === "pause") {
      this.result = "busy";
      this.log(prefix + "skipped paused");
      return;
    }
    if ((plan === "walk" || plan === "home") && plan !== kind) {
      this.result = "busy";
      this.log(prefix + "skipped planned_" + plan);
      return;
    }
    const autoTiming = this.timing && plan === "auto";
    const tooSoon = walking ? now - this.lastWalk < this.walkMinutes * 60000 : now < this.next;
    const skip = !this.ctx || !this.enabled || (walking && !this.walkEnabled) ? "off"
      : !this.active || !bridge.connected || bridge.world?.alone !== true || bridge.stopping ? "inactive"
      : this.destination === null ? "rebind_required"
      : this.turn || this.testTimer || bridge.pending || tooSoon || now < this.nextAny || now < this.blockedUntil ? "busy"
      : !this.voice ? "voice_unknown"
      : now - this.idleSince < 6000 ? "voice_busy" : "";
    if (autoTiming && skip === "voice_busy" && Number.isFinite(this.idleSince) && !retry) {
      const delay = this.idleSince + 6010 - now;
      if (delay > 0 && delay <= 1200) {
        const token = { prompt };
        const destination = this.destination;
        const weather = data?.weather;
        this.result = "waiting_for_quiet";
        this.waiting = token;
        token.timer = setTimeout(() => {
          if (this.waiting !== token) return;
          this.waiting = null;
          if (this.destination === destination && this.currentEvent === prompt &&
              this.clock() - observed <= 1500 && this.clock() > observed && this.plan === "auto")
            this.consider(prompt, walking, { weather }, bridge, observed, true);
        }, delay);
        token.timer.unref?.();
        return;
      }
    }
    if (skip) {
      this.result = skip;
      this.log(prefix + "skipped " + skip);
      return;
    }
    if (this.timing && walking) this.moment.observe(data, now);
    const note = this.timing && !walking ? (this.arrivalNote || prompt) : prompt;
    if (plan === "auto") {
      const reason = !autoTiming ? "" : now < this.moment.calmAt ? "recent_danger"
        : walking ? this.moment.reason(now, prompt, this.talkativeness) : "";
      if (reason) {
        this.result = reason;
        this.log(prefix + "skipped " + reason);
        return;
      }
      if (walking && this.talkativeness === "natural" &&
          this.lastWalkLine === prompt && !this.walkRepeatSkipped) {
        this.walkRepeatSkipped = true;
        this.result = "repeat_filtered";
        this.log(prefix + "skipped repeat_filtered");
        return;
      }
      const filter = REPEAT_FILTER[this.talkativeness] || 0;
      if (filter > 0 && (this.repeatSkips[kind] || 0) > 0) {
        this.repeatSkips[kind] -= 1;
        this.result = "repeat_filtered";
        this.log(prefix + "skipped repeat_filtered");
        return;
      }
    }
    // A walk should not consume the five-minute homecoming cooldown.
    this.nextAny = now + 60000;
    if (walking) this.lastWalk = now;
    else this.next = now + 300000;
    this.result = "requesting";
    const meta = { source: plan === "auto" ? "auto" : "one-shot", plan, kind, prefix, prompt };
    this.send(note + (bridge.journal?.hint(walking) || ""), "result", () =>
      this.active && this.enabled && this.ctx && !this.quiet && this.currentEvent === prompt &&
      (!walking || this.walkEnabled) && !bridge.pending && bridge.connected &&
      bridge.world?.alone === true && !bridge.stopping &&
      this.clock() - this.idleSince >= 6000 && this.clock() >= this.blockedUntil &&
      this.clock() - observed <= 1500 && this.planReady(meta) &&
      (!autoTiming || this.clock() >= this.moment.calmAt), prefix, meta);
  }

  send(prompt, field, ready, prefix = "test ", meta = null) {
    const conversationId = this.destination;
    const visit = this.binding.profiles?.current?.visit;
    const sameVisit = () => {
      this.syncProfile?.();
      return visit === this.binding.profiles?.current?.visit;
    };
    this.turnKind = field === "testResult" ? "test" : "initiative";
    // Defer host work until after the guard is set. Never await a chat turn
    // inside a tool handler or a Link read. No backlog and no automatic resend.
    this.turn = Promise.resolve().then(async () => {
      if (!sameVisit()) return;
      if (!ready() || conversationId === null || conversationId !== this.destination) {
        this[field] = "cancelled";
        return;
      }
      // A one-shot plan is spent at the actual send, before the reply can choose a new one.
      if (field !== "testResult") this.consumePlan(meta);
      this.log(prefix + "requested" + (conversationId ? " bound" : ""));
      let text = false;
      for await (const part of this.ctx.sendChatMessage(prompt, { conversationId, voiceEnabled: true })) {
        if (part.error || part.errorDetail) throw part;
        if (part.text?.trim()) text = true;
        if (part.done) break;
      }
      if (sameVisit()) this[field] = text ? "text_received" : "no_text";
    }).catch(err => {
      if (!sameVisit()) return;
      if (conversationId && lostTarget(err)) {
        if (conversationId !== this.destination) { this[field] = "cancelled"; return; }
        if (this.sessionChat !== undefined) this.sessionChat = null;
        else this.binding.save(null);
        this.resetPlan();
        this[field] = "rebind_required";
      } else this[field] = "chat_failed";
    }).finally(() => {
      this.turn = null;
      this.turnKind = null;
      this.log(prefix + this[field]);
    });
  }

  log(message) {
    if (this.ctx) void Promise.resolve(this.ctx.info("homecoming: " + message)).catch(() => {});
  }

  stop() {
    this.reset();
    this.ctx = null;
    this.enabled = false;
    this.state("");
  }

  status(current) {
    return { enabled: this.enabled, voice_known: !!this.voice, in_progress: !!this.turn, last: this.result,
      ...this.binding.status(current), test: this.testResult,
      ...(this.sessionChat === undefined ? {} : {
        destination: this.sessionChat === null ? "rebind_required" : "session",
        bound_here: valid(current) ? current === this.sessionChat : null,
        saved_here: valid(current) ? current === this.binding.id : null,
      }),
      trail_enabled: this.enabled && this.walkEnabled, trail_minutes: this.walkMinutes };
  }
}

module.exports = { Conversation };
