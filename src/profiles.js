"use strict";
// SPDX-License-Identifier: MIT
// Identity is a local game fact, never supplied by a chat or inferred from a character name.
// The link can reconnect before the player has loaded. A fresh challenge on each boundary
// prevents yesterday's active.json (including a copy of the same Viking) being adopted.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { Binding, valid } = require("./binding.js");

const keyOK = key => typeof key === "string" && /^(main|arena)-(?!0{16}$)[0-9a-f]{16}$/.test(key);
const token = x => typeof x === "string" && /^[0-9a-f]{32}$/.test(x);
const alias = key => createHash("sha256").update(key).digest("hex").slice(0,32);
function directory(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Invalid profile folder");
}
function read(file, limit = 4096) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw Error("Invalid profile data");
  return { data:JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"")), at:stat.mtimeMs };
}
function write(file, text) {
  const temp = file+"."+randomUUID()+".tmp";
  try {
    fs.writeFileSync(temp,text,{flag:"wx",mode:0o600});
    fs.renameSync(temp,file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* no pending file */ }
  }
}
function identity({data:p,at}) {
  if (p?.schema !== 1 || !keyOK(p.key) || !token(p.visit) || !token(p.request) ||
      p.arena !== p.key.startsWith("arena-") || typeof p.character !== "string" || p.character.length>100 ||
      typeof p.world !== "string" || !/^(?!0{16}$)[0-9a-f]{16}$/.test(p.world)) throw Error("Unknown profile");
  return { key:p.key, handle:alias(p.key), arena:p.arena, visit:p.visit, world:p.world,
    name:p.character.replace(/[\p{Cc}\p{Cf}]/gu,"").trim().slice(0,60) || "Викинг", at, request:p.request };
}

class Profiles {
  constructor(dir) {
    this.dir=dir;
    this.root=path.join(dir,"vikings-v1");
    this.request=null;
    this.current=null;
    this.binding=new ProfileBinding(this);
  }
  begin(connected) {
    this.request=null;
    this.sample=null;
    this.offer=null;
    this.current=null;
    this.binding.load();
    if (!connected) return;
    try {
      fs.mkdirSync(this.root,{recursive:true});
      directory(this.root);
      const request=randomUUID().replaceAll("-","");
      write(path.join(this.root,"request"),request);
      this.request=request;
      this.memoryRequest(this.memoryEnabled!==false);
    } catch { /* Stay unbound on a read-only disk. */ }
  }
  memoryRequest(enabled) {
    this.memoryEnabled=enabled;
    if (!this.request) return;
    try { write(path.join(this.root,"memory-request"),enabled ? this.request : "off"); }
    catch { /* The game skips observations without the matching request. */ }
  }
  folder(key) {
    if (!keyOK(key)) throw Error("Unknown profile");
    directory(this.root);
    const dir=path.join(this.root,key);
    directory(dir);
    return dir;
  }
  metadata(key) {
    const p=identity(read(path.join(this.folder(key),"profile.json")));
    if (p.key!==key) throw Error("Mismatched profile");
    return p;
  }
  // Companion sends the same closed observations over its authenticated pipe.
  // No active.json, name or disk-based challenge is needed for this transport.
  receive(data,session) {
    const at=Date.now();
    const candidate=identity({data,at});
    if (!token(session) || candidate.request!==session || data.facts?.solo!==true)
      throw Error("Stale profile");
    const changed=candidate.key!==this.current?.key || candidate.visit!==this.current?.visit ||
      candidate.world!==this.current?.world;
    if (changed) {
      fs.mkdirSync(this.root,{recursive:true});
      directory(this.root);
      const dir=path.join(this.root,candidate.key);
      fs.mkdirSync(dir,{recursive:true});
      directory(dir);
      this.current=candidate;
      this.offer=null;
      this.binding.load();
    }
    this.sample={at,facts:data.facts};
    return changed;
  }
  refresh() {
    let p=null;
    this.sample=null;
    if (this.request) {
      try {
        directory(this.root);
        const snapshot=read(path.join(this.root,"active.json"));
        const candidate=identity(snapshot);
        const age=Date.now()-candidate.at;
        if (candidate.request===this.request && age>=-1000 && age<15000) {
          const confirmed=this.metadata(candidate.key);
          if (confirmed.visit===candidate.visit && confirmed.world===candidate.world &&
              confirmed.request===this.request && confirmed.name===candidate.name) {
            p=candidate;
            this.sample={at:candidate.at,facts:snapshot.data.facts};
          }
        }
      } catch { /* No current character until the next verified heartbeat. */ }
    }
    if (p?.visit===this.current?.visit && p?.key===this.current?.key && p?.world===this.current?.world) return false;
    this.current=p;
    this.offer=null;
    this.binding.load();
    return true;
  }
  // The SDK supplies a conversation ID on a tool invocation, not the user's current tab.
  // Never expose it to the page. A short-lived nonce confirms one particular candidate.
  propose(id,automatic) {
    if (!this.current || this.current.arena || this.binding.access(id) ||
        Object.hasOwn(this.binding.entries,this.current.key)) return;
    const legacy=new Binding(this.dir);
    legacy.load();
    if (automatic && !legacy.storageError && legacy.id?.toLowerCase()!==id.toLowerCase())
      return this.binding.save(id);
    this.offer={id,token:randomUUID(),until:Date.now()+90000};
  }
  invoked(id) {
    if (this.offer && this.offer.id!==id) this.offer=null;
  }
  confirm(token) {
    const offer=this.offer;
    if (!offer || !token || offer.token!==token) return false;
    this.offer=null;
    if (!this.current || Date.now()>=offer.until ||
        this.binding.access(offer.id) || Object.hasOwn(this.binding.entries,this.current.key)) return false;
    return this.binding.save(offer.id);
  }
  // The page only knows opaque handles. List historical main characters only when offline.
  // A legacy sketchbook has no owner and must never be assigned to the first player who joins.
  page(inWorld, handle) {
    const active=this.current;
    const locked=inWorld || !!active;
    const choices=[];
    if (active) choices.push(active);
    if (!locked) {
      try {
        directory(this.root);
        for (const key of fs.readdirSync(this.root)) {
          if (!keyOK(key) || !key.startsWith("main-")) continue;
          try { choices.push(this.metadata(key)); } catch { /* skip a broken entry, keep its files */ }
        }
      } catch { /* first use */ }
      choices.sort((a,b)=>b.at-a.at || a.handle.localeCompare(b.handle));
      choices.push({handle:"legacy",name:"Без привязки"});
    }
    const sel=choices.find(p=>p.handle===handle) || choices[0];
    const list=choices.map(p=>({id:p.handle,name:(p.arena?"Арена · ":"")+p.name+
      (choices.some(q=>q!==p && q.name===p.name)?" · "+p.handle.slice(0,6):"")}));
    const id=sel?.handle || "waiting";
    const scope=active ? id+"."+active.visit : id;
    const info={id,scope,locked,choices:list,chat:active?this.binding.status().destination:null};
    if (active && this.offer?.until>Date.now()) info.offer=this.offer.token;
    return {info, dir:sel?.key?this.folder(sel.key):sel?this.dir:null, active, legacy:id==="legacy"};
  }
}

// A single validated table makes the one-chat/one-character rule atomic. The original
// valheim-chat.json remains untouched. Its owner is unknown until an explicit bind.
class ProfileBinding {
  constructor(profiles) {
    this.profiles=profiles;
    this.file=path.join(profiles.root,"chats.json");
    this.load();
  }
  table() {
    directory(this.profiles.root);
    let data;
    try { data=read(this.file,262144).data; }
    catch(e) { if (e.code==="ENOENT") return {}; throw e; }
    const entries=data?.bindings;
    if (data?.schema!==1 || !entries || typeof entries!=="object" || Array.isArray(entries))
      throw Error("Invalid chat registry");
    const used=new Set();
    for (const [key,id] of Object.entries(entries)) {
      if (!keyOK(key) || id!==null && id!=="" && (!valid(id) || used.has(id.toLowerCase()))) throw Error("Invalid chat binding");
      if (id) used.add(id.toLowerCase());
    }
    return entries;
  }
  load() {
    this.storageError=false;
    this.id=null;
    this.unbound=false;
    this.entries={};
    const key=this.profiles.current?.key;
    if (!key) return;
    try {
      this.entries=this.table();
      this.unbound=!Object.hasOwn(this.entries,key) || this.entries[key]==="";
      this.id=this.entries[key] || null;
    } catch { this.storageError=true; }
  }
  other(id,entries=this.entries) {
    if (!valid(id)) return false;
    const key=this.profiles.current?.key;
    if (this.profiles.current?.arena) {
      const original=new Binding(this.profiles.dir);
      original.load();
      if (original.id?.toLowerCase()===id.toLowerCase()) return true;
    }
    return Object.entries(entries).some(([k,v])=>k!==key && v && v.toLowerCase()===id.toLowerCase());
  }
  access(id) {
    if (!this.profiles.current) return "no_character";
    if (this.storageError) return "storage_error";
    if (!valid(id)) return "no_chat_id";
    if (this.other(id)) return "chat_in_use";
    if (this.id && this.id!==id) return "different_chat";
    if (!this.id && !this.unbound) return "rebind_required";
    return null;
  }
  save(id) {
    const key=this.profiles.current?.key;
    if (!key || (id!==null && id!=="" && !valid(id))) return false;
    const lock=this.file+".lock";
    let fd;
    try {
      directory(this.profiles.root);
      fd=fs.openSync(lock,"wx");
      const entries=this.table();
      if (this.other(id,entries) || entries[key]!==this.entries[key]) return false;
      // An explicit unbind is permanent until another explicit bind.
      entries[key]=id;
      write(this.file,JSON.stringify({schema:1,bindings:entries}));
      this.profiles.offer=null;
      this.load();
      return !this.storageError;
    } catch {
      this.storageError=true;
      this.id=null;
      return false;
    } finally {
      if (fd!==undefined) {
        fs.closeSync(fd);
        try { fs.unlinkSync(lock); } catch { /* fail closed */ }
      }
    }
  }
  status(current) {
    const destination=!this.profiles.current?"no_character":this.id?"bound":
      this.unbound?"unbound":"rebind_required";
    return {destination,bound_here:valid(current)?current===this.id:null,storage_error:this.storageError};
  }
}
module.exports={Profiles,read,write};
