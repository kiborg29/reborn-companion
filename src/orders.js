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
    const data=await this.request(op,args,!simple.has(op));
    return data.error ? {ok:false,error:data.error} : {ok:true,data};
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
