"use strict";
// SPDX-License-Identifier: MIT
// Facts are closed codes. No item/chest names, free-form chat, model output or raw coordinates.
const fs = require("node:fs");
const path = require("node:path");
const {read,write} = require("./profiles.js");

const bosses = {eikthyr:"Эйктюр",the_elder:"Древний",bonemass:"Масса Костей",moder:"Моудер",
  yagluth:"Яглут",seeker_queen:"Королева",fader:"Фадер"};
const biomes = {meadows:"Луга",black_forest:"Чёрный лес",swamp:"Болото",mountain:"Горы",
  plains:"Равнины",ocean:"Океан",mistlands:"Туманные земли",ashlands:"Пепельные земли",deep_north:"Далёкий Север"};
const events = {
  sail:"Ты был на корабле.", rough:"На корабле нас застала буря.", storm:"В пути нас застала гроза.",
  snowstorm:"В пути была метель.", dungeon:"Ты заходил в подземелье.", home:"Мы вернулись домой после похода.",
  danger:"После удара у тебя оставалось не больше четверти здоровья.", death:"Ты погиб.", revived:"Ты возродился.",
  defence:"Во время защиты противник погиб вскоре после моего удара.",
  gather:"Я завершила сбор ресурсов.", craft:"Я завершила работу над изготовлением вещей.",
  deliver:"Я завершила доставку вещей."
};
// Same order as VikingProfile.Observations.Skills. Counts are damaging hits, not attack attempts.
const weapons = ["мечи","ножи","дубины","древковое оружие","копья","топоры","луки","арбалеты",
  "стихийная магия","магия крови","кулачный бой"];
const counters = ["defence","gather","craft","deliver"];
const topics = ["summary","last","first","bosses","home","weapons","adventures","help"];
const limit = 4*1024*1024;
const validDay = n=>Number.isInteger(n) && n>=0 && n<=10000000;
const count = n=>Number.isSafeInteger(n) && n>=0 && n<=1e12;
const visit = x=>typeof x==="string" && /^[0-9a-f]{32}$/.test(x);
const stamp = x=>Number.isSafeInteger(x) && x>0 && x<8640000000000000;
const vector = (a,n)=>Array.isArray(a) && a.length===n && a.every(count);
const sector = n=>Number.isInteger(n) && Math.abs(n)<=200;
const biome = b=>typeof b==="string" && (b==="unknown" || Object.hasOwn(biomes,b));
const event = e=>e && typeof e.type==="string" && validDay(e.day) && biome(e.biome) &&
  (Object.hasOwn(events,e.type) || Object.hasOwn(bosses,e.type) || e.type==="travel");
function validWorld(w) {
  return w && visit(w.visit) && (!w.epoch || visit(w.epoch)) && vector(w.totals,weapons.length+counters.length) &&
    (!w.home || biome(w.home.biome) && sector(w.home.east) && sector(w.home.north) && validDay(w.home.day)) &&
    Array.isArray(w.wins) && w.wins.length<=7 && w.wins.every(e=>event(e) && Object.hasOwn(bosses,e.type)) &&
    Array.isArray(w.trips) && w.trips.length<=12 && w.trips.every(t=>visit(t.visit) &&
      stamp(t.at) && Array.isArray(t.events) && t.events.length<=30 && t.events.every(event));
}
function validBook(b,key) {
  return b?.schema===1 && b.owner===key && stamp(b.first) && vector(b.hits,weapons.length) &&
    b.worlds && typeof b.worlds==="object" && !Array.isArray(b.worlds) &&
    Object.entries(b.worlds).every(([id,w])=>/^[0-9a-f]{16}$/.test(id) && validWorld(w));
}
function facts(file) {
  try { return read(file,limit).data; }
  catch (error) { if (error.code==="ENOENT") return null; throw error; }
}
function describe(e) {
  const text = Object.hasOwn(bosses,e.type) ? "При нас побеждён босс «"+bosses[e.type]+"»." :
    events[e.type] || "Мы побывали здесь.";
  return {day:e.day,biome:biomes[e.biome] || null,fact:text};
}
function date(at) { return new Date(at).toISOString().slice(0,10); }

class Journal {
  constructor(profiles) {
    this.profiles=profiles;
    this.enabled=true;
    this.reset();
  }
  reset() {
    this.owner=null;
    this.book=null;
    this.file=null;
    this.failed=false;
    this.lastSample=null;
  }
  configure(enabled) {
    if (this.enabled!==enabled) this.reset();
    this.enabled=enabled;
    this.profiles.memoryRequest(enabled);
  }
  sync(solo) {
    const p=this.profiles.current;
    if (!p || !this.enabled || !solo) {
      if (this.owner) this.reset();
      return;
    }
    if (this.owner?.key!==p.key || this.owner?.visit!==p.visit || this.owner?.world!==p.world) {
      this.reset();
      this.owner=p;
      try {
        this.file=path.join(this.profiles.folder(p.key),"journal.json");
        const stored=facts(this.file);
        if (stored===null && fs.existsSync(this.file)) throw Error("Invalid journal");
        this.original=JSON.stringify(stored);
        const b=this.book=stored || {schema:1,owner:p.key,first:Date.now(),hits:weapons.map(()=>0),worlds:{}};
        if (!validBook(b,p.key)) throw Error("Invalid journal");
        const w=b.worlds[p.world] ??= {wins:[],trips:[]};
        if (w.visit!==p.visit) {
          w.visit=p.visit;
          w.totals=Array(weapons.length+counters.length).fill(0);
          this.save();
        }
      } catch { this.failed=true; }
    }
    if (this.failed) return;
    const sample=this.profiles.sample;
    if (!sample || sample.at===this.lastSample) return;
    this.lastSample=sample.at;
    this.observe(sample.facts);
  }
  get world() { return this.book.worlds[this.owner.world]; }
  save() {
    if (this.failed) return;
    let fd;
    const lock=this.file+".lock";
    try {
      const next=JSON.stringify(this.book);
      if (next===this.original) return;
      if (!validBook(this.book,this.owner.key) || Buffer.byteLength(next)>limit) throw Error("Invalid journal");
      fd=fs.openSync(lock,"wx");
      if (JSON.stringify(facts(this.file))!==this.original) throw Error("Journal changed");
      write(this.file,next);
      this.original=next;
    } catch { this.failed=true; }
    finally {
      if (fd!==undefined) {
        try { fs.closeSync(fd); fs.unlinkSync(lock); } catch { this.failed=true; }
      }
    }
  }
  record(type,day,area) {
    const w=this.world;
    const e={type, day:validDay(day)?day:0, biome:biome(area)?area:"unknown"};
    if (!event(e)) return false;
    if (Object.hasOwn(bosses,type)) {
      if (w.wins.some(x=>x.type===type)) return false;
      w.wins.push(e);
    }
    let trip=w.trips[0];
    if (trip?.visit!==w.visit) {
      trip={visit:w.visit,at:Date.now(),events:[]};
      w.trips.unshift(trip);
      w.trips.length=Math.min(12,w.trips.length);
    }
    const list=trip.events;
    // One summary per category and game day. Preserve the last observed location.
    const old=list.findIndex(x=>x.type===type && x.day===e.day && (type!=="travel" || x.biome===e.biome));
    if (old>=0) return false;
    if (type==="rough") {
      const sail=list.findIndex(x=>x.type==="sail" && x.day===e.day);
      if (sail>=0) list.splice(sail,1);
    }
    if (type==="sail" && list.some(x=>x.type==="rough" && x.day===e.day)) return false;
    list.unshift(e);
    list.length=Math.min(list.length,30);
    return true;
  }
  observe(f) {
    if (!this.owner || this.failed || !f || f.solo!==true || !validDay(f.day) || !biome(f.biome)) return;
    const w=this.world;
    const add=type=>this.record(type,f.day,f.biome);
    let changed=false;
    if (f.biome!=="unknown") changed=add("travel");
    if (f.place==="ship") changed=add(f.weather==="storm"?"rough":"sail") || changed;
    else if (f.place==="dungeon") changed=add("dungeon") || changed;
    if (f.home===true && sector(f.east) && sector(f.north) && f.biome!=="unknown") {
      const home={biome:f.biome,east:f.east,north:f.north,day:f.day};
      if (JSON.stringify(home)!==JSON.stringify(w.home)) { w.home=home; changed=true; }
    }
    if (vector(f.hits,weapons.length)) {
      if (visit(f.epoch) && f.epoch!==w.epoch) {
        w.epoch=f.epoch;
        w.totals.fill(0);
        changed=true;
      }
      const now=[...f.hits,...counters.map(k=>f[k])];
      if (now.every(count)) now.forEach((n,i)=>{
        const delta=n-w.totals[i];
        if (delta<=0) return;
        if (i<weapons.length) this.book.hits[i]+=delta;
        else add(counters[i-weapons.length]);
        w.totals[i]=n;
        changed=true;
      });
    }
    if (changed) this.save();
  }
  message(name,data,scene) {
    if (!this.owner || this.failed) return;
    const add=type=>this.record(type,scene?.day,scene?.biome);
    let changed=false;
    if (name==="goal_reached" && typeof data?.goal==="string" && Object.hasOwn(bosses,data.goal)) changed=add(data.goal);
    if (name==="player_died") changed=add("death");
    if (name==="player_revived") changed=add("revived");
    if (name==="player_hurt" && count(data?.health_pct) && data.health_pct<=25) changed=add("danger");
    if (name==="context") {
      if (scene?.recently_home===true) changed=add("home");
      if (scene?.quiet_walk===true && ["storm","snowstorm"].includes(scene.weather)) changed=add(scene.weather)||changed;
    }
    if (changed) this.save();
  }
  previous() { return this.world.trips.find(t=>t.visit!==this.world.visit); }
  // One prompt fragment at an already scheduled moment, never an additional chat turn.
  hint(walking) {
    if (!this.owner || this.failed || this.sharedVisit===this.owner.visit) return "";
    const e=this.previous()?.events.find(x=>walking ? ["rough","storm","snowstorm"].includes(x.type) :
      Object.hasOwn(bosses,x.type) || x.type==="defence");
    if (!e) return "";
    this.sharedVisit=this.owner.visit;
    const detail=describe(e).fact.replace("моего удара","удара Астры");
    return " В прошлый раз в этом мире "+detail[0].toLowerCase()+detail.slice(1);
  }
  recall(topic="summary") {
    if (!topics.includes(topic)) return {ok:false,error:"bad_args"};
    if (!this.enabled) return {ok:false,error:"memory_off"};
    if (this.failed) return {ok:false,error:"memory_storage"};
    if (!this.owner) return {ok:false,error:"no_solo_character"};
    const w=this.world;
    const r={ok:true,scope:"Текущий персонаж и мир. Только наблюдения с момента начала записей."};
    if (topic==="first" || topic==="summary") r.first_record_utc=date(this.book.first);
    if (topic==="bosses" || topic==="summary") r.bosses=w.wins.map(describe);
    if (topic==="home" || topic==="summary") r.last_known_home=w.home ? {
      biome:biomes[w.home.biome],east_m:w.home.east*100,north_m:w.home.north*100,day:w.home.day,
      note:"Последний подтверждённый домашний сундук, от центра карты с округлением до 100 м."} : null;
    if (topic==="weapons" || topic==="summary") {
      const ranked=this.book.hits.map((hits,i)=>({weapon:weapons[i],hits})).filter(x=>x.hits).sort((x,y)=>y.hits-x.hits);
      r.player_hits_all_worlds=ranked.slice(0,3);
      r.most_hits=ranked[0]?.hits>=5 && ranked[0].hits>(ranked[1]?.hits||0)?ranked[0].weapon:null;
    }
    if (topic==="last" || topic==="summary") {
      const t=this.previous();
      r.previous_visit=t ? {date_utc:date(t.at),events:t.events.filter(e=>e.type!=="travel").slice(0,7).map(describe),
        areas:[...new Set(t.events.filter(e=>e.type==="travel").map(e=>biomes[e.biome]))]} : null;
    }
    if (topic==="adventures" || topic==="help" || topic==="summary") {
      const types=topic==="help"?["defence","craft","deliver","gather"]:["rough","storm","snowstorm","dungeon","danger","death","revived","sail","home"];
      r.recent=w.trips.flatMap(t=>t.events.filter(e=>types.includes(e.type)).map(e=>({...describe(e),date_utc:date(t.at)}))).slice(0,8);
    }
    return r;
  }
}
module.exports={Journal};
