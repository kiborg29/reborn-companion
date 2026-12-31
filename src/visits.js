// SPDX-License-Identifier: MIT
"use strict";
const path=require("node:path");
const {s,tool}=require("astra-plugin-sdk");
const {Profiles}=require("./profiles");
const {Journal}=require("./journal");
const {Conversation}=require("./conversation");

const firstOrders=new Set(["reborn_move","reborn_fight","reborn_gather","reborn_deliver",
  "reborn_craft","reborn_give","reborn_take","reborn_repair_own","reborn_trip_prepare"]);
const defaults={allow_game_actions:false,auto_start_free_mode:false,game_memory:false,remember_order_chat:false,
  homecoming_voice:false,trail_voice:false,trail_minutes:5,talkativeness:"natural"};
const refuse=error=>JSON.stringify({ok:false,error});

class Visits {
  constructor(client){
    this.client=client;
    const dir=path.dirname(client.root);
    this.profiles=new Profiles(dir);
    this.journal=new Journal(this.profiles);
    this.conversation=new Conversation(undefined,dir);
    this.conversation.binding=this.profiles.binding;
    this.conversation.syncProfile=()=>this.checkFresh();
    client.onSnapshot=(value,session)=>this.receive(value,session);
    client.onDisconnect=()=>this.reset();
    this.reset();
  }
  get pending(){return this.client.pending;}
  reset(){
    this.world=null;
    this.connected=false;
    this.context=null;
    this.sampled=0;
    this.profiles.begin(false);
    this.journal.reset();
    this.conversation.reset();
  }
  checkFresh(){
    if(this.connected && (!this.client.memory || !this.client.peer?.session ||
       performance.now()-this.sampled>3000)) this.reset();
  }
  receive({profile,quiet,context,events},session){
    if(!profile || !this.client.memory || this.stopping){this.reset();return;}
    try {
      const changed=this.profiles.receive(profile,session);
      if(changed) {
        if(this.connected) this.client.generation++;
        this.context=null;
        this.conversation.profileChanged();
        this.conversation.event("session_started",this);
      }
      this.sampled=performance.now();
      this.world={alone:true};
      this.connected=true;
      this.journal.sync(true);
      this.conversation.quiet=quiet!==false;
      for(const {name,data} of events || []) {
        this.journal.message(name,data,context);
        this.conversation.event(name,this);
      }
      if(quiet!==false) {
        this.conversation.clearEdges();
        this.context=null;
      } else if(context && JSON.stringify(this.context)!==JSON.stringify(context)){
        this.context=context;
        this.journal.message("context",null,context);
        this.conversation.context(context,this);
      }
    } catch { this.reset(); }
  }
  start(ctx){
    this.conversation.start(ctx);
    const config=Object.fromEntries(Object.entries(defaults).map(([key,d])=>[key,ctx.configValue(key,d)]));
    this.configure(config);
    this.client.start(this.config);
  }
  configure(config){
    this.config={...defaults,...config,local_timing:true};
    this.journal.configure(this.config.game_memory===true);
    if(this.config.game_memory!==true){
      this.config.homecoming_voice=false;
      this.reset();
    }
    this.conversation.configure(this.config);
    if(this.client.running) this.client.configure(this.config);
  }
  close(){
    this.stopping=true;
    this.client.close();
    this.reset();
    this.conversation.stop();
  }

  tools(){
    return {
      reborn_memory:tool({
        description:"Вспомни наблюдения только по текущему персонажу. Походы и дом разделены по мирам. Оружие показывает попадания игрока.",
        input:s.object({topic:s.enum(["summary","last","first","bosses","home","weapons","adventures","help"]).optional()}),
        run:async({topic})=>JSON.stringify(this.journal.recall(topic)),
      }),
      reborn_chat:tool({
        description:"Проверь привязку чата к активному викингу. Привязка, отвязка и отправка пробной реплики только по явной просьбе игрока.",
        input:s.object({action:s.enum(["bind","unbind","bind_and_test","test","status"])}),
        run:async({action},ctx)=>JSON.stringify(this.conversation.command(action,ctx?.invocation?.conversationId,this)),
      }),
      reborn_initiative:tool({
        description:"Узнай план реплик, выбери повод в пути или дома, верни автовыбор или поставь паузу на 15 минут. override_pause только по просьбе снять паузу.",
        input:s.object({action:s.enum(["status","auto","walk","home","pause"]),override_pause:s.boolean().optional()}),
        run:async({action,override_pause},ctx)=>JSON.stringify(this.conversation.initiative(action,ctx?.invocation?.conversationId,this,override_pause===true)),
      }),
    };
  }

  guard(tools){
    for(const [name,spec] of Object.entries(tools)){
      if(name==="reborn_bridge_status") continue;
      const run=spec.run;
      tools[name]=tool({...spec,run:async(args,ctx)=>{
        const id=ctx?.invocation?.conversationId;
        if(name==="reborn_stop"){
          const privateStop=this.client.memory && this.profiles.binding.access(id);
          const result=await run(args,ctx);
          return privateStop && JSON.parse(result).stopped ? '{"stopped":true}' : result;
        }
        // A conversational reply may choose its next topic, but may not start game orders.
        const planning=name==="reborn_initiative" && this.conversation.turnKind==="initiative";
        if(this.inTool || (this.conversation.turn && !planning)) return refuse("busy");
        if(!this.client.memory && ["reborn_memory","reborn_chat","reborn_initiative"].includes(name))
          return refuse("memory_disabled");
        this.inTool=true;
        this.conversation.activity();
        try {
          if(this.client.memory) {
            const probe=await this.client.call("observe");
            if(!probe.ready) return refuse(probe.error || "busy");
            if(probe.changed && name!=="reborn_recall" && name!=="reborn_memory") return refuse("stale");
            this.checkFresh();
            const access=this.profiles.binding.access(id);
            if(access && name!=="reborn_chat") return refuse(access);
          }
          const owner=this.profiles.current?.visit;
          const result=await run(args,ctx);
          if(this.client.memory && owner && owner!==this.profiles.current?.visit)
            return JSON.stringify({ok:false,error:"outcome_unknown",message:"Связь прервана. Проверь результат в игре. Не повторяй автоматически."});
          if(owner && firstOrders.has(name) && this.config.remember_order_chat===true &&
              this.profiles.binding.unbound && !this.conversation.turn){
            const value=JSON.parse(result);
            if(!value.error && value.ok!==false) this.profiles.propose(id,true);
          }
          return result;
        } finally {this.inTool=false;}
      }});
    }
    return tools;
  }
}
module.exports={Visits};
