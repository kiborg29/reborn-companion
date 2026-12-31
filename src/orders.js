// SPDX-License-Identifier: MIT
"use strict";
const {tool,Unavailable,s}=require("astra-plugin-sdk");
const {gameTools,ItemCatalog}=require("./game-tools");
const {LocalError}=require("./client");
const descriptions=require("./descriptions");
// Keep validation identical to the shared definitions, omit only the verbose documentation.
const schemas={object:s.object};
for(const type of ["array","enum","number","integer","string","boolean"]) {
  schemas[type]=(...params)=>s[type](...params.map(value=>{
    if(!value || typeof value!=="object" || !Object.hasOwn(value,"description")) return value;
    const {description,...options}=value;
    return options;
  }));
}

// Keep the compact Companion tools stable. The remaining tools use the same speech
// recognition, ambiguity checks, consent rules and order planning as the main bridge.
const compact={get_status:"status",time_until_night:"night",enemies_nearby:"enemies",
  look_at:"look",free_mode:"free",stop_work:"stop"};
const own=new Set(["find_item","get_status","time_until_night","enemies_nearby","repair_status",
  "work_status","move","look_at","stop_work","free_status"]);
const label=name=>"reborn_"+(compact[name] || name);
const rename=text=>text.replace(/\bvalheim_([a-z_]+)/g,(_,key)=>label(key));
const simple=new Set(["give","take","gather"]);

class LiveItems extends ItemCatalog {
  load(){
    if(!this.rows) throw new LocalError("Дождись загрузки каталога в игре.");
    return this.rows;
  }
  resolve(query){
    // The ordinary Russian name of an onion also denotes a class of weapons.
    if(/^лук$/iu.test(String(query).trim()))
      return {ok:false,error:"ambiguous_item",query,candidates:this.search(query,8)};
    return super.resolve(query);
  }
  async refresh(bridge){
    let rows=[], revision;
    do {
      const page=await bridge.readPage(rows.length);
      if(page.error) return page;
      if(!Number.isSafeInteger(page.revision) || !Array.isArray(page.rows) || !page.rows.length ||
         !Number.isSafeInteger(page.total) || page.total>1000000 || rows.length+page.rows.length>page.total ||
         (revision!==undefined && revision!==page.revision)) return {error:"catalog_changed"};
      if(this.peer===bridge.sessionGeneration && page.revision===this.revision && this.rows?.length===page.total) return;
      revision=page.revision;
      for(const row of page.rows) rows.push({...row,display:row.name,gather:row.gather?"yes":"no",
        secondary_melee:row.alt_attack?"yes":"no"});
      if(rows.length===page.total) break;
    } while(true);
    this.revision=revision;
    this.peer=bridge.sessionGeneration;
    this.rows=rows;
  }
}

// An item lookup, craft destination check or batch can span several calls. Never carry
// the remainder into another world, through stop, or past a permission change.
class Dispatch {
  constructor(client){this.client=client;this.queue=0;}
  get sessionGeneration(){return this.client.peer?.session;}
  get permissionGeneration(){return this.client.generation;}
  check(){
    if(this.cancelled || this.epoch!==this.client.generation ||
       (this.session && this.session!==this.sessionGeneration))
      throw new LocalError("Операция прервана. Проверь результат в игре.");
  }
  async request(op,args,named){
    this.check();
    this.queue++;
    const result=await this.client.call(op,args,named);
    this.session??=this.sessionGeneration;
    if(result.error==="outcome_unknown") this.cancelled=true;
    return result;
  }
  readPage(offset){return this.request("catalog_page",{offset},true);}
  async call(op,args={}){
    if(op==="bag_contents") op="bag_summary";
    if(op==="fight" && args.order==="guard") {
      if(this.input.guard_requested!==true) return {ok:false,error:"guard_not_requested"};
      args={...args,guard_requested:true};
    }
    if(op==="free_mode" && args.home_action==="reset_all") {
      if(this.input.confirm!==true) return {ok:false,error:"confirmation_required"};
      args={...args,confirm:true};
    }
    // Limit repeated rejected writes, never replay a successful action. Drop the
    // cached refusal when a rule changes, the link changes, or the window elapses.
    const craft=op==="free_mode" && ["set","set_default"].includes(args.craft_action);
    const blocked=this.blockedCraft;
    const key=craft && JSON.stringify([this.sessionGeneration,this.client.generation,
      args.craft_action,args.craft_chest?.toLowerCase(),args.craft_item]);
    const parameters=craft && JSON.stringify(args);
    if(craft && blocked?.key===key && Date.now()<blocked.until &&
       (blocked.reply.error!=="bad_args" || blocked.parameters===parameters)) return blocked.reply;
    const data=await this.request(op,args,!simple.has(op));
    if(!data.error) {
      if(op==="free_mode" || op==="warehouse" || op==="stash_name") this.blockedCraft=null;
      if(["gather","deliver","stash_deposit","stash_withdraw","trip_top_up","craft"].includes(op) &&
         (data.started===true || (data.queued===true && op==="craft"))) {
        data.completion_confirmed=false;
        data.next_check="reborn_work_status";
        const state=data.queued===true ? "Задание в очереди." : "Задание принято.";
        data.message=state+" Результат проверь позже через reborn_work_status, без повторного запуска.";
      }
      return {ok:true,data};
    }
    const reply={ok:false,error:data.error};
    const hints={
      intake_required:"Сначала нужен общий приёмник добычи. Предложи игроку выбрать ящик. Не назначай его самостоятельно.",
      intake_unavailable:"Привязанный приёмник сейчас недоступен. Проверь его состояние через reborn_home_reach.",
      intake_too_far:"Игрок за пределами домашнего радиуса общего приёмника. Проверь расстояние до приёмника.",
      chest_handle_required:"Это тип ящика. Вызови reborn_stash_list и уточни номер cN. При неоднозначности спроси игрока.",
      no_way:"Не смогла подойти к цели."
    };
    if(Object.hasOwn(hints,data.error)) {
      reply.message=hints[data.error];
      reply.retryable=false;
    }
    if(craft && ["craft_resource_conflict","craft_intake_conflict","bad_args"].includes(data.error)) {
      reply.retryable=false;
      reply.message=data.error==="craft_resource_conflict"
        ? "Сундук уже назначен складом сырья. Нужен отдельный сундук продукции."
        : data.error==="craft_intake_conflict" ? "Общий приёмник нельзя назначить складом продукции."
        : "Правило не принято. Проверь приёмник, склад продукции и пороги.";
      reply.message+=" Не повторяй запрос. Не меняй назначения без просьбы игрока.";
      this.blockedCraft={key,parameters,until:Date.now()+15000,reply};
    }
    if(op==="gather" && data.error==="unknown_target") {
      reply.retryable=false;
      reply.message="В игре не найден доступный источник ресурса. Не повторяй поиск по другому названию.";
    }
    if(["warehouse","stash_name","stash_deposit","stash_withdraw","deliver"].includes(op) && data.error==="too_far")
      reply.message="Ящик за пределами радиуса дома. Проверь расстояние до игрока или Астры через reborn_stash_list.";
    return reply;
  }
  async run(name,spec,args,items){
    if(this.input) throw new LocalError("Дождись ответа на предыдущее поручение.");
    this.input=args;
    this.epoch=this.client.generation;
    this.session=this.sessionGeneration;
    this.cancelled=false;
    try {
      if(simple.has(name)) this.client.permitted(name,args,false);
      if(args.item || args.items || args.ammo || args.resource){
        const error=await items.refresh(this);
        if(error) return JSON.stringify(error);
      }
      // Older game modules used 20 when the model omitted the quantity.
      if((name==="gather" || name==="deliver") && args.amount===undefined) args={...args,amount:1};
      const raw=await spec.run(args);
      const value=JSON.parse(raw);
      if(value.error==="outcome_unknown") value.message="Ответ потерян. Проверь результат в игре. Не повторяй автоматически.";
      if(typeof value.message==="string") value.message=rename(value.message);
      return JSON.stringify(value.ok===true && value.data && Object.keys(value).length===2 ? value.data : value);
    } finally {
      this.input=null;
    }
  }
}

function orders(client){
  const dispatch=new Dispatch(client);
  const items=new LiveItems();
  const defs=gameTools(dispatch,items,spec=>spec,schemas);
  const tools={};
  for(const [key,spec] of Object.entries(defs)) {
    const name=key.slice("valheim_".length);
    if(own.has(name)) continue;
    const description=descriptions[name];
    if(!description) throw new Error("Missing tool instructions for "+name);
    tools[label(name)]=tool({...spec,description,
      run:async args=>{
        try {return await dispatch.run(name,spec,args,items);}
        catch(e){throw new Unavailable({message:e instanceof LocalError ? e.message : "Ошибка обработки поручения в Valheim."});}
      },
    });
  }
  return tools;
}
module.exports={orders};
