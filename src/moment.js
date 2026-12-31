"use strict";

// Ephemeral session facts only. Never store messages, player names, map data or a transcript.
const MIN = 60000;
const afterWalk = { quiet: 30, calm: 20, natural: 15, talkative: 8 };
const memories = new Map([
  ["rain", "В пути вы застали дождь."],
  ["storm", "По дороге вы попали в грозу."],
  ["fog", "В пути был туман."],
  ["snow", "По дороге шёл снег."],
  ["snowstorm", "В пути была метель."],
]);

class Moment {
  constructor() { this.clear(); }

  clear() {
    this.outing = null;
    this.recent = [];
    this.calmAt = 0;
    this.engaged();
  }

  engaged() {
    this.unanswered = 0;
    this.last = -Infinity;
  }

  danger(now) {
    this.calmAt = now + 45000;
  }

  observe(data, now) {
    const note = memories.get(data.weather);
    if (note) this.outing = { note, at: now };
  }

  home(prompt, now) {
    const fact = this.outing;
    this.outing = null;
    this.recent = [];
    this.engaged();
    return fact && now - fact.at < 30*MIN ? prompt + " " + fact.note : prompt;
  }

  reason(now, prompt, level) {
    if (this.unanswered >= (level === "talkative" ? 3 : 2) && now - this.last < afterWalk[level]*MIN) return "give_space";
    // Catch alternating A-B-A topics too. The existing immediate-repeat filter still applies.
    if (level !== "talkative" && this.recent.length === 2 && this.recent[0].topic === prompt &&
        this.recent[1].topic !== prompt && now - this.recent[0].at < 15*MIN) return "recent_topic";
    return "";
  }

  sent(now, prompt) {
    this.unanswered++;
    this.last = now;
    this.recent = this.recent.slice(-1);
    this.recent.push({ topic: prompt, at: now });
  }
}

module.exports = { Moment };
