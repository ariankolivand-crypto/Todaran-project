(()=>{
"use strict";
const API="https://todaran-online-v2.onrender.com";
const state={ready:false,active:false,profile:null,busy:false,dailyMessage:"",dailyTimer:null};
const $=id=>document.getElementById(id);
const socket=()=>window.__todaranOnline?.socket||null;
const playerId=()=>String(localStorage.getItem("todaran-online-id")||"").slice(0,64);
let panel,label,note,dailyButton;
function showWelcome(){
 const old=$("todaran-vip-welcome");if(old)old.remove();
 const el=document.createElement("div");
 el.id="todaran-vip-welcome";el.setAttribute("role","status");el.setAttribute("aria-live","polite");
 el.textContent="👑 عضویت VIP فعال شد";
 el.style.cssText="position:fixed;z-index:2147483000;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;background:radial-gradient(circle,#e7b93a55 0%,#080b16cc 72%);color:#ffe58a;font:900 clamp(30px,8vw,68px) Tahoma,sans-serif;text-align:center;text-shadow:0 0 12px #ffca36,0 0 32px #ff9d00;animation:tdVipIn .45s ease-out both";
 if(!$("todaran-vip-style")){const style=document.createElement("style");style.id="todaran-vip-style";style.textContent="@keyframes tdVipIn{from{opacity:0;transform:scale(.7)}to{opacity:1;transform:scale(1)}}@keyframes tdVipOut{to{opacity:0;transform:scale(1.06)}}";document.head.appendChild(style)}
 document.body.appendChild(el);
 setTimeout(()=>{el.style.animation="tdVipOut .35s ease-in both";setTimeout(()=>el.remove(),370)},2600);
}
function render(){
 if(!label)return;
 label.textContent=!state.ready?"👑 وضعیت VIP: در حال بررسی":state.active?"👑 عضویت VIP فعال است":"👑 وضعیت VIP: عادی";
 dailyButton.disabled=!state.ready||!state.active||state.busy||!socket()?.connected;
 if(state.busy)note.textContent="در حال بررسی جایزه روزانه…";
 else if(state.dailyMessage)note.textContent=state.dailyMessage;
 else if(!state.ready)note.textContent="در حال دریافت وضعیت از سرور…";
 else if(state.active)note.textContent=state.profile?.dailyRewardAt===new Date().toISOString().slice(0,10)?"جایزه امروز دریافت شده":"جایزه روزانه: ۵۰۰ سکه";
 else note.textContent="برای فعال‌سازی، درخواست VIP ثبت کن";
}
function applyProfile(profile){
 const wasKnown=state.ready,wasActive=state.active;
 state.profile=profile&&typeof profile==="object"?profile:{};
 state.ready=true;state.active=state.profile.vip===true;
 window.__todaranIsVip=state.active;
 try{window.__todaranBridge?.setVipLook(state.active)}catch(e){}
 if(wasKnown&&!wasActive&&state.active)showWelcome();
 state.dailyMessage="";
 render();
}
function createPanel(){
 // پنل شناور VIP از رابط بازی حذف شد؛ سیستم VIP و ثبت درخواست همچنان فعال است.
 return;
}
function claimDaily(){
 const s=socket();
 if(!s?.connected){state.dailyMessage="اتصال به سرور برقرار نیست";render();return}
 if(!state.active){state.dailyMessage="این قابلیت مخصوص اعضای VIP است";render();return}
 if(state.busy)return;
 state.busy=true;state.dailyMessage="";render();
 if(state.dailyTimer)clearTimeout(state.dailyTimer);
 state.dailyTimer=setTimeout(()=>{state.busy=false;state.dailyTimer=null;state.dailyMessage="پاسخ سرور دریافت نشد؛ اتصال را بررسی و دوباره تلاش کن.";render()},15000);
 s.emit("vip:daily");
}
async function submitRequest(){
 const btn=$("tsVipSubmit"),status=$("tsVipStatus");
 if(!btn||!status)return;
 const id=playerId();
 if(!id){status.textContent="شناسه بازیکن پیدا نشد؛ بازی را دوباره باز کن.";return}
 btn.disabled=true;status.textContent="در حال ثبت درخواست VIP…";
 const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),20000);
 try{
  const response=await fetch(API+"/api/requests",{method:"POST",mode:"cors",cache:"no-store",signal:controller.signal,headers:{"Content-Type":"application/json"},body:JSON.stringify({type:"vip",playerId:id,playerName:String(window.TODARAN_PLAYER_NAME||"بازیکن").slice(0,32),detail:"درخواست اشتراک VIP؛ لطفاً شرایط و مدت اشتراک را اعلام کنید."})});
  const raw=await response.text();let data={};try{data=raw?JSON.parse(raw):{}}catch(_){}
  if(!response.ok||!data.ok)throw new Error(data.error||"سرور درخواست VIP را نپذیرفت (کد "+response.status+")");
  if(!data.request?.id)throw new Error("پاسخ سرور ناقص بود؛ پنل درخواست‌ها را بررسی کن.");
  status.textContent=data.alreadyExists?"برای این حساب درخواست VIP باز وجود دارد.":"درخواست VIP ثبت شد. پس از بررسی مدیر، وضعیت در همین بازی فعال می‌شود.";
  btn.textContent="درخواست ثبت شد";btn.disabled=true;
 }catch(e){
  status.textContent=e?.name==="AbortError"?"پاسخ سرور بیش از ۲۰ ثانیه طول کشید؛ پنل درخواست‌ها را بررسی کن.":(e?.message||"ارتباط با سرور برقرار نشد؛ دوباره تلاش کن.");
  btn.disabled=false;
 }finally{clearTimeout(timeout)}
}
function bind(){
 createPanel();
 const req=$("tsVipSubmit");if(req&&!req.dataset.vipBound){req.dataset.vipBound="1";req.addEventListener("click",submitRequest)}
 const s=socket();
 if(s){
  s.on("profile:data",applyProfile);
  s.on("vip:daily:result",result=>{
   if(state.dailyTimer)clearTimeout(state.dailyTimer);state.dailyTimer=null;
   state.busy=false;
   if(result?.ok){state.dailyMessage="۵۰۰ سکه به حسابت اضافه شد";if(state.profile)state.profile={...state.profile,money:Number(result.money)||state.profile.money,dailyRewardAt:new Date().toISOString().slice(0,10)}}
   else state.dailyMessage=String(result?.error||"دریافت جایزه ناموفق بود");
   render();
  });
  s.on("connect",()=>{render();s.emit("profile:load")});
  s.on("disconnect",()=>{if(state.dailyTimer)clearTimeout(state.dailyTimer);state.dailyTimer=null;state.busy=false;state.dailyMessage="اتصال به سرور قطع شد";render()});
  if(s.connected)s.emit("profile:load");
 }
 if(window.__todaranLastProfile)applyProfile(window.__todaranLastProfile);
}
window.__todaranVip={applyProfile,refresh:()=>socket()?.emit("profile:load")};
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",bind,{once:true});else bind();
})();