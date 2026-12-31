"use strict";
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const {createHmac, randomUUID, timingSafeEqual} = require("node:crypto");
const {performance} = require("node:perf_hooks");
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
const {linkCommandChangesGame}=require("./permissions");
const actions = new Set(["free_mode","gather","give","take"]);
const text = {move:"to",look_at:"target",gather:"resource",give:"item",take:"item",find_item:"query"};
const tag = (key,data) => createHmac("sha256",key).update("reborn-v2|"+data).digest();
const unknown = {error:"outcome_unknown",message:"Ответ игры потерян. Проверь результат в игре. Не повторяй поручение автоматически."};
const loading = {error:"busy",message:"Игра ещё не готова. Поручение не отправлено."};
class LocalError extends Error {}
class Client {
  constructor(root) {
    this.generation=0;
    this.root=root || path.join(process.env.LOCALAPPDATA,"AstraValheimRebornLocal","pairing-v2");
  }
  start(config) {
    this.running=true;
    this.configure(config);
    this.timer=setInterval(()=>this.pulse(),750);
    this.timer.unref();
  }
  configure(config) {
    this.generation++;
    this.actions=config?.allow_game_actions===true;
    this.autoFree=config?.auto_start_free_mode===true;
    this.memory=config?.game_memory===true;
    this.pulse();
  }
  drop(peer) {
    if(!peer || this.peer!==peer) return;
    if(peer.session) this.generation++;
    this.peer=null;
    peer.socket.destroy();
    peer.key.fill(0);
    this.onDisconnect?.();
    if(this.pending?.sent) this.pending.finish(unknown);
  }
  connect() {
    if(!this.running || this.peer) return;
    this.problem="Сопряжение Reborn Companion не настроено.";
    try {
      const file=path.join(this.root,"pair.key");
      if(!fs.lstatSync(this.root).isDirectory()) return;
      const stat=fs.lstatSync(file);
      if(!stat.isFile() || stat.size!==32) return;
      const key=fs.readFileSync(file);
      if(key.length!==32) return;
      const suffix=tag(key,"pipe").toString("hex").slice(0,32).toUpperCase();
      this.problem="Нет доступного одиночного мира Valheim Reborn. Проверь загрузку игры и версию мода.";
      const socket=net.createConnection("\\\\.\\pipe\\ValheimReborn-v2-"+suffix);
      const peer=this.peer={key,socket,id:randomUUID().replaceAll("-",""),seq:0,ack:-1,last:performance.now(),buffer:""};
      socket.on("error",()=>this.drop(peer));
      socket.on("close",()=>this.drop(peer));
      socket.on("connect",()=>{
        if(this.peer===peer) socket.write("hello|"+peer.id+"\n");
      });
      socket.setEncoding("utf8");
      socket.on("data",chunk=>{
        if(this.peer!==peer) return;
        peer.buffer+=chunk;
        try {
          let end;
          while((end=peer.buffer.indexOf("\n"))>=0) {
            if(end>16384 || !this.receive(peer,peer.buffer.slice(0,end))) return this.drop(peer);
            peer.buffer=peer.buffer.slice(end+1);
          }
          if(peer.buffer.length>16384) this.drop(peer);
        } catch { this.drop(peer); }
      });
    } catch { /* Never expose paths or system errors to the model. */ }
  }
  receive(peer,line) {
    if(line[44]!=="|") return false;
    const body=line.slice(45), mac=Buffer.from(line.slice(0,44),"base64");
    if(mac.length!==32 || !timingSafeEqual(tag(peer.key,"game|"+body),mac)) return false;
    const match=/^([a-f0-9]{32})\|([a-f0-9]{32})\|([0-9]+)\|(.+)$/u.exec(body);
    if(!match || match[2]!==peer.id || match[3]!==String(peer.ack+1) || peer.ack>=peer.seq) return false;
    const result=JSON.parse(match[4]);
    if(peer.session && match[1]!==peer.session) return false;
    peer.last=performance.now();
    peer.ack++;
    if(peer.ack===0) {
      peer.session=match[1];
      peer.autoFreeSupported=result?.auto_free_start===true;
      this.send(peer);
    } else if(this.pending?.sent===peer.ack) {
      if(result.error==="busy") result.message="Игра занята или открыто меню. Поручение не выполнено.";
      if(result.error==="not_holding") result.message="Астра ещё не появилась в мире. Поручение не выполнено.";
      this.pending.finish(result);
    } else if(this.memory && Object.hasOwn(result,"profile")) {
      this.onSnapshot?.(result,peer.session);
    }
    return true;
  }
  send(peer,fields=[]) {
    // Older game modules accept only the original six-field heartbeat.
    if(!fields.length && peer.autoFreeSupported) fields=[+this.autoFree];
    const body=[peer.session,peer.id,++peer.seq,Date.now(),+this.actions,+this.memory,...fields].join("|");
    peer.socket.write(tag(peer.key,"client|"+body).toString("base64")+"|"+body+"\n");
  }
  pulse() {
    const peer=this.peer;
    if(!peer) return this.connect();
    if(performance.now()-peer.last>3000 || peer.seq-peer.ack>8) return this.drop(peer);
    if(peer.session) this.send(peer);
  }
  close() {
    this.running=false;
    clearInterval(this.timer);
    this.drop(this.peer);
  }
  permitted(name,args,named) {
    const change=named ? name!=="catalog_page" && name!=="bag_summary" && linkCommandChangesGame(name,args) : actions.has(name);
    if(change && !this.actions) throw new LocalError("Игровые действия запрещены в настройках плагина.");
    if(name==="recall" && !this.memory) throw new LocalError("Игровая память выключена.");
  }
  async call(name,args={},named=false) {
    if(name==="stop_work") this.generation++;
    const generation=this.generation;
    this.permitted(name,args,named);
    if(this.pending && name!=="stop_work") throw new LocalError("Дождись ответа на предыдущее поручение.");
    let value = name==="free_mode" ? String(args.enabled) : (args[text[name]] ?? "");
    let amount = name==="find_item" ? args.limit ?? "" : args.amount ?? args.page ?? "";
    if(named) {
      const fields=[];
      for(const [k,v] of Object.entries(args)) {
        if(v===undefined) continue;
        if(!/^[a-z_]{1,32}$/.test(k) || !["number","boolean","string"].includes(typeof v) ||
           (typeof v==="number" && !Number.isFinite(v)) || /[\x00-\x1f]/.test(String(v)) ||
           (k!=="chests" && String(v).includes("|"))) throw new LocalError("Неверные параметры.");
        fields.push(k+"="+Buffer.from(String(v),"utf8").toString("base64"));
      }
      value=fields.join(",");
      amount="named";
      if(!/^[a-z_]{1,32}$/.test(name) || value.length>3200) throw new LocalError("Неверные параметры.");
    } else if(!/^[a-z_]{1,32}$/.test(name) || typeof value!=="string" || /[|\x00-\x1f]/.test(value) ||
        value.length>64 || (amount!=="" && !Number.isSafeInteger(amount))) throw new LocalError("Неверные параметры.");
    if(this.pending?.sent) this.pending.finish(unknown);
    const task=this.pending={};
    try {
      // A hello may arrive seconds before Unity finishes loading. Confirm a fresh round-trip
      // without an order. Never carry an order across a reconnect or retry after publication.
      const deadline=performance.now()+1250;
      while(this.running && this.pending===task && !this.peer?.session && performance.now()<deadline) {
        this.connect();
        await wait(50);
      }
      if(this.pending!==task || !this.running) throw new LocalError("Поручение отменено до отправки.");
      const peer=this.peer;
      if(!peer?.session) {
        if(peer) return loading;
        throw new LocalError(this.problem);
      }
      if(name!=="stop_work" && name!=="catalog_page") {
        const probe=peer.seq+1;
        this.send(peer);
        while(this.running && this.peer===peer && this.pending===task &&
              peer.ack<probe && performance.now()<deadline) await wait(15);
        if(!this.running || this.peer!==peer || this.pending!==task || peer.ack<probe) return loading;
      }
      // The snapshot is internal. A character switch may serve a fresh recall, never a queued order.
      if(name==="observe") return {ready:this.memory,changed:generation!==this.generation};
      if(generation!==this.generation && name!=="stop_work")
        throw new LocalError("Сеанс или настройки изменились. Поручение не отправлено.");
      this.permitted(name,args,named);
      return await new Promise(resolve=>{
        const timer=setTimeout(()=>this.drop(peer),2500);
        task.finish=result=>{clearTimeout(timer);resolve(result);};
        task.sent=peer.seq+1;
        try { this.send(peer,[name,value,amount]); }
        catch { this.drop(peer); }
      });
    } finally { if(this.pending===task) this.pending=null; }
  }
}
module.exports={Client,LocalError};
