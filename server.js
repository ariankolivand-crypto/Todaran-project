const express=require("express");
const http=require("http");
const crypto=require("crypto");
const path=require("path");
const {Server}=require("socket.io");
const app=express(),server=http.createServer(app);
const io=new Server(server,{cors:{origin:true},maxHttpBufferSize:1e5,pingInterval:25000,pingTimeout:60000,connectTimeout:45000,transports:["polling","websocket"]});
app.set("trust proxy",1);
app.use(express.json({limit:"20kb"}));
const players=new Map();
const profiles=new Map();
const logs=[];
let worldConfig={time:9,weather:0,event:{active:false,title:"",message:""},mapPoints:[],prices:{}};
const sessions=new Map();
const loginAttempts=new Map();
const requestAttempts=new Map();
const localRequests=new Map();
let localRequestSeq=0;
let maintenance=false;
const startedAt=Date.now();
const original={log:console.log,warn:console.warn,error:console.error};
function record(level,args){
 const message=args.map(v=>{try{return typeof v==="string"?v:JSON.stringify(v)}catch(e){return String(v)}}).join(" ").slice(0,1600);
 logs.push({at:Date.now(),level,message});
 if(logs.length>400)logs.shift();
}
for(const level of ["log","warn","error"])console[level]=(...args)=>{record(level,args);original[level](...args)};
const cleanName=v=>String(v||"بازیکن").replace(/[<>]/g,"").slice(0,20);
const cookieName="todaran_admin";
function parseCookies(req){const out={};for(const part of String(req.headers.cookie||"").split(";")){const i=part.indexOf("=");if(i>0)out[part.slice(0,i).trim()]=decodeURIComponent(part.slice(i+1).trim())}return out}
function adminAuth(req,res,next){
 const token=parseCookies(req)[cookieName],session=token&&sessions.get(token);
 if(!session||session.expires<Date.now()){if(token)sessions.delete(token);return res.status(401).json({error:"ورود مدیر لازم است"})}
 session.expires=Date.now()+8*60*60*1000;req.adminSession=token;next();
}
function sameOrigin(req,res,next){
 const origin=req.get("origin");
 if(origin){try{if(new URL(origin).host!==req.get("host"))return res.status(403).json({error:"درخواست نامعتبر"})}catch(e){return res.status(403).json({error:"درخواست نامعتبر"})}}
 next();
}
app.get("/api/store-config",(req,res)=>{res.setHeader("Cache-Control","no-store");res.json({ok:true,cardNumber:process.env.PAYMENT_CARD_NUMBER||""});});
app.post("/api/admin/vip",sameOrigin,adminAuth,async(req,res)=>{
 const id=safeText(req.body?.playerId,64);
 if(!id)return res.status(400).json({error:"شناسه بازیکن لازم است"});
 const enabled=req.body?.enabled===true;
 try{
  let data=profiles.get(id)||{};
  if(dbReady){
   const client=await pool.connect();
   try{
    await client.query("BEGIN");
    const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[id]);
    data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
    data={...data,vip:enabled};
    await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[id,JSON.stringify(data)]);
    await client.query("COMMIT");
   }catch(e){try{await client.query("ROLLBACK")}catch(_){}throw e}finally{client.release()}
  }else data={...data,vip:enabled};
  profiles.set(id,data);
  for(const [sid,p] of players)if(p.id===id){const sock=io.sockets.sockets.get(sid);if(sock)sock.emit("profile:data",data)}
  console.log("[VIP ADMIN]",enabled?"enabled":"disabled","player",id);
  return res.json({ok:true,playerId:id,vip:enabled});
 }catch(e){console.error("VIP update failed:",e.message);return res.status(503).json({error:"ذخیره VIP انجام نشد"})}
});
app.get("/health",(req,res)=>res.json({ok:true,service:"todaran-online",online:players.size,transport:"socket.io"}));
app.get("/api/phone/overview",(req,res)=>{
 res.setHeader("Cache-Control","no-store");
 const weatherLabels=["آفتابی","ابری","بارانی","مه‌آلود","برفی"];
 const event=worldConfig.event&&typeof worldConfig.event==="object"?worldConfig.event:{};
 res.json({
  ok:true,status:"online",online:players.size,
  uptimeSeconds:Math.floor((Date.now()-startedAt)/1000),
  serverTime:Date.now(),
  weatherLabel:weatherLabels[Math.max(0,Math.min(weatherLabels.length-1,Number(worldConfig.weather)||0))],
  event:{title:String(event.title||"").replace(/[<>]/g,"").slice(0,80),message:String(event.message||"").replace(/[<>]/g,"").slice(0,180),active:event.active===true}
 });
});


const requestTypes=new Set(["coins","vip","bot"]);
const requestStatuses=new Set(["pending","approved","rejected","completed"]);
const PROPERTY_CATALOG=[
 {id:"home_small",name:"خانه نقلی محله",price:15000,garageSlots:1,location:"محله مرکزی"},
 {id:"home_family",name:"خانه خانوادگی",price:32000,garageSlots:2,location:"بلوار توداران"},
 {id:"home_villa",name:"خانه ویلایی",price:58000,garageSlots:4,location:"حاشیه سرسبز شهر"}
];
const JOB_CATALOG=[
 {id:"taxi",name:"راننده تاکسی",reward:220,minSeconds:60,description:"یک شیفت کوتاه مسافرگیری در شهر"},
 {id:"delivery",name:"پیک محله",reward:180,minSeconds:45,description:"تحویل سفارش‌های محلی"},
 {id:"mechanic",name:"کمک‌مکانیک",reward:260,minSeconds:75,description:"کمک به تعمیرگاه محله"},
 {id:"cargo",name:"باربری شهری",reward:340,minSeconds:100,description:"انجام یک مأموریت حمل بار"}
];
const VEHICLE_CATALOG=[
 {id:0,name:"پژو ۲۰۶",price:0,vip:false},{id:1,name:"پژو پارس",price:2500,vip:false},
 {id:2,name:"پژو ۴۰۵",price:2000,vip:false},{id:3,name:"پراید",price:0,vip:false},
 {id:4,name:"دنا",price:4000,vip:false},{id:5,name:"سمند",price:3000,vip:false},
 {id:6,name:"هوندا ۱۲۵",price:1500,vip:false},{id:7,name:"وانت شوتی",price:3500,vip:false}
];
const CITY_EVENTS=[
 {title:"گردهمایی ماشین‌بازها",message:"امشب چند خودرو در میدان جمع شده‌اند.",reward:90,reputation:4},
 {title:"بازارچه محله",message:"مغازه‌دارها بازارچه کوچکی راه انداخته‌اند.",reward:110,reputation:3},
 {title:"روز پاک‌سازی محله",message:"اهالی برای تمیزکردن محله همکاری می‌کنند.",reward:75,reputation:5},
 {title:"نمایش خودروهای کلاسیک",message:"یک نمایشگاه کوچک خودروهای قدیمی برگزار شده است.",reward:130,reputation:4},
 {title:"شب موسیقی در کافه",message:"کافه محله میزبان یک دورهمی دوستانه است.",reward:85,reputation:3},
 {title:"چالش مسیریابی",message:"اهالی یک مسیر تازه برای گشت‌وگذار معرفی کرده‌اند.",reward:100,reputation:4}
];
const CITY_NPCS={
 mechanic:{name:"مکانیک محله",lines:["امروز چند ماشین برای سرویس آوردند.","اگر به ماشینت رسیدگی کنی، وسط راه غافلگیر نمی‌شوی."]},
 shopkeeper:{name:"کاسب محل",lines:["مشتری ثابت باشی، همه تو را می‌شناسند.","کسب‌وکار خوب با اعتماد مردم ساخته می‌شود."]},
 driver:{name:"راننده محله",lines:["چند مسیر تازه در شهر پیدا کرده‌ام.","شب‌ها محله حال‌وهوای متفاوتی دارد."]},
 cafe:{name:"صاحب کافه",lines:["امشب دورهمی ماشین‌بازها داریم.","یک کافه خوب خاطره می‌سازد."]}
};
const BUSINESS_CATALOG=[
 {id:"cafe",name:"کافه محله",price:2500,dailyIncome:90,maxLevel:10},
 {id:"garage",name:"تعمیرگاه کوچک",price:4200,dailyIncome:145,maxLevel:10},
 {id:"showroom",name:"نمایشگاه خودرو",price:6500,dailyIncome:220,maxLevel:10}
];
function cityDay(){return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Tehran",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date())}
function dailyCityEvent(playerId){const d=cityDay();let n=0;for(const c of d+playerId)n=(n*31+c.charCodeAt(0))>>>0;return CITY_EVENTS[n%CITY_EVENTS.length]}
function liveCityEvent(){const span=4*60*60*1000,bucket=Math.floor(Date.now()/span),event=CITY_EVENTS[((bucket%CITY_EVENTS.length)+CITY_EVENTS.length)%CITY_EVENTS.length];return {...event,key:String(bucket),startsAt:bucket*span,endsAt:(bucket+1)*span}}



const safeText=(v,n)=>String(v||"").replace(/[<>]/g,"").trim().slice(0,n);
app.use("/api/requests",(req,res,next)=>{
 const origin=req.get("origin");
 if(origin){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
 res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
 res.setHeader("Access-Control-Allow-Headers","Content-Type");
 res.setHeader("Access-Control-Max-Age","600");
 if(req.method==="OPTIONS"){console.log("[REQUEST PREFLIGHT]",origin||"no-origin");return res.sendStatus(204);}
 next();
});
app.post("/api/requests",async(req,res)=>{
 console.log("[REQUEST INCOMING]",req.get("origin")||"no-origin",req.get("content-type")||"no-content-type");
 const ip=String(req.ip||"unknown"),now=Date.now(),a=requestAttempts.get(ip)||{count:0,until:0};
 if(a.until>now)return res.status(429).json({error:"درخواست‌های زیادی فرستادی؛ کمی بعد دوباره تلاش کن"});
 const type=String(req.body?.type||""),playerId=safeText(req.body?.playerId,64),playerName=safeText(req.body?.playerName,32)||"بازیکن",detail=safeText(req.body?.detail,500);
 if(!requestTypes.has(type)||!playerId||!detail)return res.status(400).json({error:"اطلاعات درخواست کامل نیست"});
 a.count++;if(a.count>=5){a.count=0;a.until=now+10*60*1000}requestAttempts.set(ip,a);
 try{
  if(type==="vip"){
   if(dbReady){
    const existing=await pool.query("SELECT id,player_id,player_name,type,detail,status,created_at FROM game_requests WHERE player_id=$1 AND type='vip' AND status IN ('pending','approved') ORDER BY id DESC LIMIT 1",[playerId]);
    if(existing.rowCount){const x=existing.rows[0];return res.status(200).json({ok:true,alreadyExists:true,request:{id:String(x.id),playerId:x.player_id,playerName:x.player_name,type:x.type,detail:x.detail,status:x.status,createdAt:x.created_at}})}
   }else{
    const existing=Array.from(localRequests.values()).find(x=>x.playerId===playerId&&x.type==="vip"&&["pending","approved"].includes(x.status));
    if(existing)return res.status(200).json({ok:true,alreadyExists:true,request:existing});
   }
  }
  let item;if(dbReady){const q=await pool.query("INSERT INTO game_requests(player_id,player_name,type,detail,status,created_at,updated_at) VALUES($1,$2,$3,$4,'pending',NOW(),NOW()) RETURNING id,player_id,player_name,type,detail,status,created_at",[playerId,playerName,type,detail]);const x=q.rows[0];item={id:String(x.id),playerId:x.player_id,playerName:x.player_name,type:x.type,detail:x.detail,status:x.status,createdAt:x.created_at}}else{const id=String(++localRequestSeq);item={id,playerId,playerName,type,detail,status:"pending",createdAt:new Date().toISOString()};localRequests.set(id,item)}console.log("[REQUEST]",type,"from",playerName,"id",item.id);res.status(201).json({ok:true,request:item})}catch(e){console.error("Request create failed:",e.message);res.status(503).json({error:"ثبت درخواست فعلاً ممکن نیست"})}
});
app.get("/admin",(req,res)=>res.sendFile(path.join(__dirname,"admin.html")));
app.post("/api/admin/login",sameOrigin,(req,res)=>{
 const ip=String(req.ip||"unknown"),now=Date.now(),attempt=loginAttempts.get(ip)||{count:0,until:0};
 if(attempt.until>now)return res.status(429).json({error:"تلاش زیاد بود؛ کمی بعد دوباره امتحان کن"});
 const expected=process.env.ADMIN_PASSWORD||"",provided=String(req.body?.password||"");
 const a=Buffer.from(expected),b=Buffer.from(provided);
 const valid=!!expected&&a.length===b.length&&crypto.timingSafeEqual(a,b);
 if(!valid){attempt.count++;if(attempt.count>=6){attempt.count=0;attempt.until=now+10*60*1000}loginAttempts.set(ip,attempt);return res.status(401).json({error:expected?"رمز عبور اشتباه است":"رمز مدیر هنوز در تنظیمات سرور تعیین نشده است"})}
 loginAttempts.delete(ip);
 const token=crypto.randomBytes(32).toString("hex");
 sessions.set(token,{expires:now+8*60*60*1000});
 res.cookie(cookieName,token,{httpOnly:true,secure:true,sameSite:"strict",path:"/",maxAge:8*60*60*1000});
 res.json({ok:true});
});
app.post("/api/admin/logout",sameOrigin,adminAuth,(req,res)=>{sessions.delete(req.adminSession);res.clearCookie(cookieName,{httpOnly:true,secure:true,sameSite:"strict",path:"/"});res.json({ok:true})});
app.get("/api/admin/me",adminAuth,(req,res)=>res.json({ok:true}));

async function adminAudit(action,detail={}){try{if(dbReady)await pool.query("INSERT INTO admin_audit(action,detail) VALUES($1,$2::jsonb)",[action,JSON.stringify(detail).slice(0,4000)]);console.log("[ADMIN AUDIT]",action)}catch(e){console.error("Admin audit failed:",e.message)}}
async function saveAdminWorld(){if(dbReady)await pool.query("INSERT INTO game_settings(key,value,updated_at) VALUES('world',$1::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(worldConfig)])}
async function getAdminProfile(id){if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[id]);if(q.rows[0]){profiles.set(id,q.rows[0].data||{});return q.rows[0].data||{}}}return profiles.get(id)||{}}
async function putAdminProfile(id,data){if(dbReady)await pool.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[id,JSON.stringify(data)]);profiles.set(id,data);for(const [sid,p] of players)if(p.id===id){const sock=io.sockets.sockets.get(sid);if(sock)sock.emit("profile:data",data)}}
app.get("/api/admin/analytics",adminAuth,async(req,res)=>{try{let total=profiles.size,totalMoney=0,requests={pending:0,approved:0,rejected:0,completed:0},reportsOpen=0;if(dbReady){const [p,q,r]=await Promise.all([pool.query("SELECT COUNT(*)::int AS count,COALESCE(SUM((data->>'money')::numeric),0)::numeric AS money FROM player_profiles"),pool.query("SELECT status,COUNT(*)::int AS count FROM game_requests GROUP BY status"),pool.query("SELECT COUNT(*)::int AS count FROM game_reports WHERE status='open'")]);total=p.rows[0].count;totalMoney=Number(p.rows[0].money)||0;for(const x of q.rows)requests[x.status]=x.count;reportsOpen=r.rows[0].count}else{for(const d of profiles.values())totalMoney+=Number(d.money)||0;for(const x of localRequests.values())requests[x.status]=(requests[x.status]||0)+1}res.json({ok:true,totalProfiles:total,totalMoney,online:players.size,requests,reportsOpen,db:dbReady})}catch(e){res.status(503).json({error:"دریافت آمار ممکن نیست"})}});
app.get("/api/admin/players",adminAuth,async(req,res)=>{try{const q=String(req.query.q||"").trim().slice(0,64);let rows=[];if(dbReady){const result=await pool.query("SELECT player_id,data,updated_at FROM player_profiles WHERE ($1='' OR player_id ILIKE '%'||$1||'%' OR COALESCE(data->>'name','') ILIKE '%'||$1||'%') ORDER BY updated_at DESC LIMIT 100",[q]);rows=result.rows.map(x=>({id:x.player_id,...(x.data||{}),updatedAt:x.updated_at}))}else rows=Array.from(profiles.entries()).filter(([id,d])=>!q||id.includes(q)||String(d.name||"").includes(q)).slice(0,100).map(([id,d])=>({id,...d}));const live=Array.from(players.values());for(const p of rows){const l=live.find(x=>x.id===p.id);p.online=!!l;p.name=p.name||l?.name||"بازیکن"}for(const p of live)if(!rows.some(x=>x.id===p.id)&&(!q||p.id.includes(q)||p.name.includes(q)))rows.unshift({id:p.id,name:p.name,online:true,money:0,vip:false});res.json({ok:true,players:rows.slice(0,100)})}catch(e){res.status(503).json({error:"دریافت بازیکنان ممکن نیست"})}});
app.put("/api/admin/players/:id",sameOrigin,adminAuth,async(req,res)=>{const id=safeText(req.params.id,64);if(!id)return res.status(400).json({error:"شناسه نامعتبر است"});try{const old=await getAdminProfile(id),next={...old},b=req.body||{};if(Object.prototype.hasOwnProperty.call(b,"money")){const n=Number(b.money);if(!Number.isSafeInteger(n)||n<0||n>999999999999)return res.status(400).json({error:"موجودی نامعتبر است"});next.money=n}if(Object.prototype.hasOwnProperty.call(b,"vip")){if(typeof b.vip!=="boolean")return res.status(400).json({error:"VIP نامعتبر است"});next.vip=b.vip}if(Object.prototype.hasOwnProperty.call(b,"banned")){if(typeof b.banned!=="boolean")return res.status(400).json({error:"وضعیت مسدودی نامعتبر است"});next.banned=b.banned}await putAdminProfile(id,next);if(next.banned===true){for(const [sid,p] of players)if(p.id===id){const sock=io.sockets.sockets.get(sid);if(sock){sock.emit("accountBlocked",{message:"دسترسی این حساب توسط مدیریت محدود شده است."});sock.disconnect(true)}}}await adminAudit("player.update",{playerId:id,fields:Object.keys(b)});res.json({ok:true,playerId:id,profile:next})}catch(e){res.status(503).json({error:"ذخیره تغییرات بازیکن انجام نشد"})}});
app.get("/api/admin/reports",adminAuth,async(req,res)=>{try{if(!dbReady)return res.json({reports:[]});const q=await pool.query("SELECT id,player_id,player_name,detail,status,created_at FROM game_reports ORDER BY created_at DESC LIMIT 150");res.json({reports:q.rows.map(x=>({id:String(x.id),playerId:x.player_id,playerName:x.player_name,detail:x.detail,status:x.status,createdAt:x.created_at}))})}catch(e){res.status(503).json({error:"دریافت گزارش‌ها ممکن نیست"})}});
app.post("/api/reports",sameOrigin,async(req,res)=>{const playerId=safeText(req.body?.playerId,64),playerName=safeText(req.body?.playerName,32)||"بازیکن",detail=safeText(req.body?.detail,500);if(!playerId||detail.length<8)return res.status(400).json({error:"گزارش باید حداقل ۸ نویسه داشته باشد"});try{if(!dbReady)return res.status(503).json({error:"ثبت گزارش در دسترس نیست"});const q=await pool.query("INSERT INTO game_reports(player_id,player_name,detail,status) VALUES($1,$2,$3,'open') RETURNING id",[playerId,playerName,detail]);await adminAudit("report.created",{reportId:String(q.rows[0].id),playerId});res.status(201).json({ok:true,id:String(q.rows[0].id)})}catch(e){res.status(503).json({error:"ثبت گزارش ممکن نیست"})}});
app.put("/api/admin/reports/:id",sameOrigin,adminAuth,async(req,res)=>{const id=String(req.params.id||""),status=String(req.body?.status||"");if(!["open","reviewed","closed"].includes(status))return res.status(400).json({error:"وضعیت گزارش نامعتبر است"});try{if(dbReady){const q=await pool.query("UPDATE game_reports SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id",[status,id]);if(!q.rowCount)return res.status(404).json({error:"گزارش پیدا نشد"})}await adminAudit("report.status",{id,status});res.json({ok:true,id,status})}catch(e){res.status(503).json({error:"بروزرسانی گزارش ممکن نیست"})}});
app.get("/api/admin/world",adminAuth,(req,res)=>res.json({ok:true,world:worldConfig}));
app.post("/api/admin/world",sameOrigin,adminAuth,async(req,res)=>{const b=req.body||{};if(b.time!==undefined){const n=Number(b.time);if(!Number.isFinite(n)||n<0||n>24)return res.status(400).json({error:"ساعت باید بین ۰ تا ۲۴ باشد"});worldConfig.time=n}if(b.weather!==undefined){const n=Number(b.weather);if(!Number.isInteger(n)||n<0||n>4)return res.status(400).json({error:"آب‌وهوا نامعتبر است"});worldConfig.weather=n}if(b.event!==undefined){const e=b.event||{};worldConfig.event={active:!!e.active,title:safeText(e.title,80),message:safeText(e.message,180)}}if(b.prices!==undefined){if(!b.prices||typeof b.prices!=="object"||Array.isArray(b.prices)||Object.keys(b.prices).length>100)return res.status(400).json({error:"فهرست قیمت‌ها نامعتبر است"});const prices={};for(const [k,v] of Object.entries(b.prices)){if(!/^\d{1,3}$/.test(k)||!Number.isSafeInteger(Number(v))||Number(v)<0||Number(v)>1000000000)return res.status(400).json({error:"قیمت ماشین نامعتبر است"});prices[k]=Number(v)}worldConfig.prices=prices}try{await saveAdminWorld();io.emit("adminWorld",worldConfig);await adminAudit("world.update",{time:worldConfig.time,weather:worldConfig.weather,event:worldConfig.event.active});res.json({ok:true,world:worldConfig})}catch(e){res.status(503).json({error:"ذخیره تنظیمات جهان ممکن نیست"})}});
app.post("/api/admin/map",sameOrigin,adminAuth,async(req,res)=>{const pts=req.body?.points;if(!Array.isArray(pts)||pts.length>100)return res.status(400).json({error:"حداکثر ۱۰۰ نقطه مجاز است"});const clean=[];for(const p of pts){const x=Number(p?.x),z=Number(p?.z),name=safeText(p?.name,40);if(!name||!Number.isFinite(x)||!Number.isFinite(z)||Math.abs(x)>10000||Math.abs(z)>10000)return res.status(400).json({error:"اطلاعات نقطه نقشه نامعتبر است"});clean.push({x,z,name})}worldConfig.mapPoints=clean;try{await saveAdminWorld();io.emit("adminMap",clean);await adminAudit("map.update",{count:clean.length});res.json({ok:true,points:clean})}catch(e){res.status(503).json({error:"ذخیره نقشه ممکن نیست"})}});
app.get("/api/admin/audit",adminAuth,async(req,res)=>{try{if(!dbReady)return res.json({audit:[]});const q=await pool.query("SELECT id,action,detail,created_at FROM admin_audit ORDER BY created_at DESC LIMIT 100");res.json({audit:q.rows})}catch(e){res.status(503).json({error:"دریافت تاریخچه مدیران ممکن نیست"})}});
app.get("/api/admin/backup",adminAuth,async(req,res)=>{try{let profilesOut=[],requestsOut=[],reportsOut=[];if(dbReady){const [p,q,r]=await Promise.all([pool.query("SELECT player_id,data,updated_at FROM player_profiles ORDER BY updated_at DESC LIMIT 10000"),pool.query("SELECT id,player_id,player_name,type,detail,status,created_at,updated_at,credited_coins FROM game_requests ORDER BY id DESC LIMIT 10000"),pool.query("SELECT id,player_id,player_name,detail,status,created_at,updated_at FROM game_reports ORDER BY created_at DESC LIMIT 10000")]);profilesOut=p.rows;requestsOut=q.rows;reportsOut=r.rows}else{profilesOut=Array.from(profiles.entries()).map(([player_id,data])=>({player_id,data}));requestsOut=Array.from(localRequests.values())}const payload={createdAt:new Date().toISOString(),world:worldConfig,profiles:profilesOut,requests:requestsOut,reports:reportsOut};await adminAudit("backup.export",{profiles:profilesOut.length,requests:requestsOut.length});res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Content-Disposition",'attachment; filename="todaran-backup.json"');res.send(JSON.stringify(payload,null,2))}catch(e){res.status(503).json({error:"تهیه پشتیبان انجام نشد"})}});

app.get("/api/admin/status",adminAuth,(req,res)=>res.json({ok:true,online:players.size,uptime:Date.now()-startedAt,maintenance,database:dbReady?"connected":pool?"unavailable":"not_configured",players:Array.from(players.values()).map(p=>({id:p.id,name:p.name,vehicle:p.vehicle,updatedAt:p.updatedAt})).slice(0,100)}));
app.get("/api/admin/logs",adminAuth,(req,res)=>res.json({logs:logs.slice(-150).reverse()}));

app.get("/api/admin/requests",adminAuth,async(req,res)=>{const type=String(req.query.type||"");if(type&&!requestTypes.has(type))return res.status(400).json({error:"نوع درخواست نامعتبر است"});try{if(dbReady){const q=type?await pool.query("SELECT id,player_id,player_name,type,detail,status,created_at FROM game_requests WHERE type=$1 ORDER BY created_at DESC LIMIT 200",[type]):await pool.query("SELECT id,player_id,player_name,type,detail,status,created_at FROM game_requests ORDER BY created_at DESC LIMIT 200");return res.json({requests:q.rows.map(x=>({id:String(x.id),playerId:x.player_id,playerName:x.player_name,type:x.type,detail:x.detail,status:x.status,createdAt:x.created_at}))})}return res.json({requests:Array.from(localRequests.values()).filter(x=>!type||x.type===type).sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)).slice(0,200)})}catch(e){console.error("Request list failed:",e.message);res.status(503).json({error:"دریافت درخواست‌ها ممکن نیست"})}});
app.put("/api/admin/requests/:id",sameOrigin,adminAuth,async(req,res)=>{
 const id=String(req.params.id||""),status=String(req.body?.status||"");
 if(!requestStatuses.has(status))return res.status(400).json({error:"وضعیت نامعتبر است"});
 try{
  if(dbReady){
   const client=await pool.connect();
   try{
    await client.query("BEGIN");
    const found=await client.query("SELECT id,player_id,type,detail,status,credited_coins FROM game_requests WHERE id=$1 FOR UPDATE",[id]);
    if(!found.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"درخواست پیدا نشد"})}
    const item=found.rows[0];
    if(status==="completed"&&item.type==="coins"){
     if(item.status==="completed"||Number(item.credited_coins)>0){await client.query("ROLLBACK");return res.status(409).json({error:"سکه‌های این درخواست قبلاً اضافه شده‌اند"})}
     if(item.status!=="approved"){await client.query("ROLLBACK");return res.status(409).json({error:"اول درخواست را تأیید کن؛ بعد از بررسی رسید، ثبت انجام‌شدن را بزن"})}
     const digits=String(item.detail||"").replace(/[۰-۹]/g,d=>String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))).replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
     const match=digits.match(/خرید\s*(\d+)\s*سکه/i),coins=match?Number(match[1]):0;
     if(!Number.isSafeInteger(coins)||coins<1000||coins%1000!==0){await client.query("ROLLBACK");return res.status(400).json({error:"تعداد سکه از متن درخواست قابل تشخیص نیست"})}
     const profile=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[item.player_id]);
     const data=profile.rows[0]?.data&&typeof profile.rows[0].data==="object"?profile.rows[0].data:{};
     const newMoney=(Number(data.money)||0)+coins;
     if(!Number.isSafeInteger(newMoney)){await client.query("ROLLBACK");return res.status(400).json({error:"موجودی بازیکن نامعتبر است"})}
     data.money=newMoney;
     await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[item.player_id,JSON.stringify(data)]);
     await client.query("UPDATE game_requests SET status='completed',credited_coins=$1,updated_at=NOW() WHERE id=$2",[coins,id]);
     await client.query("COMMIT");
     profiles.set(item.player_id,data);
     for(const [socketId,p] of players){if(p.id===item.player_id){const sock=io.sockets.sockets.get(socketId);if(sock)sock.emit("profile:credit",{requestId:id,coins,money:newMoney})}}
     console.log("[COIN CREDIT]",id,"player",item.player_id,"coins",coins,"new balance",newMoney);
     return res.json({ok:true,id,status:"completed",creditedCoins:coins,newBalance:newMoney});
    }
    let vipProfile=null;
    if(item.type==="vip"&&status==="approved"){
     const profile=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[item.player_id]);
     const data=profile.rows[0]?.data&&typeof profile.rows[0].data==="object"?profile.rows[0].data:{};
     data.vip=true;
     await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[item.player_id,JSON.stringify(data)]);
     vipProfile=data;
    }
    const q=await client.query("UPDATE game_requests SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status",[status,id]);
    await client.query("COMMIT");
    if(vipProfile){profiles.set(item.player_id,vipProfile);for(const [socketId,p] of players){if(p.id===item.player_id){const sock=io.sockets.sockets.get(socketId);if(sock)sock.emit("profile:data",vipProfile)}}}
    console.log("[ADMIN REQUEST]",id,status,item.type==="vip"&&status==="approved"?"VIP ACTIVATED":"");
    return res.json({ok:true,id,status:q.rows[0].status,vipActivated:!!vipProfile});
   }catch(e){try{await client.query("ROLLBACK")}catch(_){}throw e}finally{client.release()}
  }
  const item=localRequests.get(id);
  if(!item)return res.status(404).json({error:"درخواست پیدا نشد"});
  if(status==="completed"&&item.type==="coins"){
   if(item.status==="completed"||item.creditedCoins)return res.status(409).json({error:"سکه‌های این درخواست قبلاً اضافه شده‌اند"});
   if(item.status!=="approved")return res.status(409).json({error:"اول درخواست را تأیید کن؛ بعد از بررسی رسید، ثبت انجام‌شدن را بزن"});
   const digits=String(item.detail||"").replace(/[۰-۹]/g,d=>String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))).replace(/[٠-٩]/g,d=>String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));
   const match=digits.match(/خرید\s*(\d+)\s*سکه/i),coins=match?Number(match[1]):0;
   if(!Number.isSafeInteger(coins)||coins<1000||coins%1000!==0)return res.status(400).json({error:"تعداد سکه از متن درخواست قابل تشخیص نیست"});
   const data=profiles.get(item.playerId)||{},newMoney=(Number(data.money)||0)+coins;
   if(!Number.isSafeInteger(newMoney))return res.status(400).json({error:"موجودی بازیکن نامعتبر است"});
   data.money=newMoney;profiles.set(item.playerId,data);item.creditedCoins=coins;item.status="completed";
   for(const [socketId,p] of players){if(p.id===item.playerId){const sock=io.sockets.sockets.get(socketId);if(sock)sock.emit("profile:credit",{requestId:id,coins,money:newMoney})}}
   console.log("[COIN CREDIT]",id,"player",item.playerId,"coins",coins,"new balance",newMoney);
   return res.json({ok:true,id,status:"completed",creditedCoins:coins,newBalance:newMoney});
  }
  item.status=status;let vipActivated=false;if(item.type==="vip"&&status==="approved"){const data=profiles.get(item.playerId)||{};data.vip=true;profiles.set(item.playerId,data);vipActivated=true;for(const [socketId,p] of players){if(p.id===item.playerId){const sock=io.sockets.sockets.get(socketId);if(sock)sock.emit("profile:data",data)}}}console.log("[ADMIN REQUEST]",id,status,vipActivated?"VIP ACTIVATED":"");return res.json({ok:true,id,status,vipActivated});
 }catch(e){console.error("Request update failed:",e.message);res.status(503).json({error:"بروزرسانی درخواست ممکن نیست"})}
});;

app.post("/api/admin/announce",sameOrigin,adminAuth,(req,res)=>{const text=String(req.body?.text||"").trim().slice(0,180);if(!text)return res.status(400).json({error:"متن پیام خالی است"});io.emit("chat",{id:"SERVER",name:"مدیریت توداران",text,at:Date.now(),system:true});console.log("[ADMIN ANNOUNCEMENT]",text);res.json({ok:true})});
app.post("/api/admin/maintenance",sameOrigin,adminAuth,(req,res)=>{maintenance=!!req.body?.enabled;io.emit("serverMaintenance",{enabled:maintenance});console.log("[ADMIN] maintenance",maintenance);res.json({ok:true,maintenance})});
app.use(express.static(__dirname));
const {Pool}=require("pg");
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.PGSSL==="true"?{rejectUnauthorized:false}:false}):null;
let dbReady=false;
async function initDb(){if(!pool)return;try{await pool.query("CREATE TABLE IF NOT EXISTS player_profiles (player_id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");await pool.query("CREATE TABLE IF NOT EXISTS game_requests (id BIGSERIAL PRIMARY KEY, player_id TEXT NOT NULL, player_name TEXT NOT NULL, type TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");await pool.query("ALTER TABLE game_requests ADD COLUMN IF NOT EXISTS credited_coins BIGINT NOT NULL DEFAULT 0");
await pool.query("CREATE TABLE IF NOT EXISTS game_reports (id BIGSERIAL PRIMARY KEY, player_id TEXT NOT NULL, player_name TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
await pool.query("CREATE TABLE IF NOT EXISTS admin_audit (id BIGSERIAL PRIMARY KEY, action TEXT NOT NULL, detail JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
await pool.query("CREATE TABLE IF NOT EXISTS game_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
await pool.query("CREATE TABLE IF NOT EXISTS vehicle_market (id BIGSERIAL PRIMARY KEY, seller_id TEXT NOT NULL, seller_name TEXT NOT NULL, vehicle_id INTEGER NOT NULL, price BIGINT NOT NULL CHECK(price BETWEEN 100 AND 10000000), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','sold','cancelled')), buyer_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sold_at TIMESTAMPTZ)");
await pool.query("CREATE INDEX IF NOT EXISTS vehicle_market_active_created_idx ON vehicle_market(status,created_at DESC)");
const setting=await pool.query("SELECT value FROM game_settings WHERE key='world'");
if(setting.rows[0]?.value&&typeof setting.rows[0].value==='object')worldConfig={...worldConfig,...setting.rows[0].value};
dbReady=true;console.log("Player profile database ready")}catch(e){console.error("Player profile database unavailable:",e.message)}}
initDb();
io.on("connection",socket=>{
 socket.on("join",data=>{
  if(socket.data.player)return;
  const id=String(data?.id||socket.id).slice(0,48);
  const p={id,name:cleanName(data?.name),x:0,z:0,rotation:0,vehicle:false,updatedAt:Date.now()};
  socket.data.player=p;players.set(socket.id,p);
  socket.emit("players",Array.from(players.values()).filter(q=>q.id!==id));
  io.emit("onlineCount",players.size);
  socket.broadcast.emit("playerJoined",p);
  socket.emit("serverMaintenance",{enabled:maintenance});socket.emit("adminWorld",worldConfig);socket.emit("adminMap",worldConfig.mapPoints||[]);
  (async()=>{try{if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[id]);if(q.rows[0]){profiles.set(id,q.rows[0].data);if(q.rows[0].data?.banned===true){socket.emit("accountBlocked",{message:"دسترسی این حساب توسط مدیریت محدود شده است."});socket.disconnect(true);return}socket.emit("profile:data",q.rows[0].data);return}}}catch(e){console.error("Profile load failed:",e.message)}socket.emit("profile:data",profiles.get(id)||null)})();
 });
 socket.on("playerState",data=>{
  const p=socket.data.player;if(!p||!data)return;
  const now=Date.now();if(now-(socket.data.lastState||0)<70)return;socket.data.lastState=now;
  const x=Number(data.x),z=Number(data.z),rotation=Number(data.rotation);
  if(!Number.isFinite(x)||!Number.isFinite(z)||Math.abs(x)>10000||Math.abs(z)>10000)return;
  p.x=x;p.z=z;p.rotation=Number.isFinite(rotation)?rotation:0;p.vehicle=!!data.vehicle;
  const vehicleId=Number(data.vehicleId);p.vehicleId=p.vehicle&&Number.isInteger(vehicleId)&&VEHICLE_CATALOG.some(v=>v.id===vehicleId)?vehicleId:0;
  const vehicleColor=Number(data.vehicleColor);p.vehicleColor=Number.isInteger(vehicleColor)&&vehicleColor>=0&&vehicleColor<=0xffffff?vehicleColor:null;p.updatedAt=now;
  socket.broadcast.emit("playerMoved",p);
 });
 socket.on("move",data=>{
  if(!socket.data.player||!data)return;
  const now=Date.now();if(now-(socket.data.lastMove||0)<70)return;socket.data.lastMove=now;
  const x=Number(data.x),z=Number(data.z);if(!Number.isFinite(x)||!Number.isFinite(z)||Math.abs(x)>10000||Math.abs(z)>10000)return;
  const p=socket.data.player;p.x=x;p.z=z;p.rotation=Number(data.rotation)||0;
  socket.broadcast.emit("playerMoved",p);
 });
 socket.on("chat",data=>{
  if(!socket.data.player||!data)return;
  const now=Date.now();if(now-(socket.data.lastChat||0)<700)return;socket.data.lastChat=now;
  const text=String(data.text||"").replace(/[\\u0000-\\u001F\\u007F]/g," ").trim().slice(0,180);
  if(text)io.emit("chat",{id:socket.data.player.id,name:socket.data.player.name,text,at:now});
 });
 socket.on("profile:save",async data=>{
  const p=socket.data.player;if(!p||!data||typeof data!=="object")return;
  try{
   const raw=JSON.stringify(data);if(raw.length>50000)return;
   const incoming=JSON.parse(raw);
   if(dbReady){
    // Keep VIP and daily-reward fields server-authoritative even when the first
    // client save races the asynchronous profile load or an admin approval.
    const clean={...incoming,vip:false,dailyRewardAt:null,banned:false};
    const q=await pool.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data = EXCLUDED.data || jsonb_build_object('vip', COALESCE((player_profiles.data->>'vip')::boolean,false), 'dailyRewardAt', COALESCE(player_profiles.data->'dailyRewardAt','null'::jsonb), 'banned', COALESCE((player_profiles.data->>'banned')::boolean,false), 'properties', COALESCE(player_profiles.data->'properties','[]'::jsonb), 'job', COALESCE(player_profiles.data->'job','{}'::jsonb), 'city', COALESCE(player_profiles.data->'city','{}'::jsonb), 'businesses', COALESCE(player_profiles.data->'businesses','[]'::jsonb), 'owned', COALESCE(player_profiles.data->'owned',EXCLUDED.data->'owned')), updated_at=NOW() RETURNING data",[p.id,JSON.stringify(clean)]);
    const saved=q.rows[0]?.data||clean;profiles.set(p.id,saved);
   }else{
    const previous=profiles.get(p.id)||{};
    const clean={...incoming,vip:previous.vip===true,dailyRewardAt:previous.dailyRewardAt||null,banned:previous.banned===true,properties:Array.isArray(previous.properties)?previous.properties:[],job:previous.job&&typeof previous.job==="object"?previous.job:{},city:previous.city&&typeof previous.city==="object"?previous.city:{},businesses:Array.isArray(previous.businesses)?previous.businesses:[],owned:Array.isArray(previous.owned)?previous.owned:(Array.isArray(incoming.owned)?incoming.owned:[0,3])};
    profiles.set(p.id,clean);
   }
  }catch(e){console.error("Profile save failed:",e.message)}
 });
 socket.on("profile:load",async()=>{
  const p=socket.data.player;if(!p)return;
  try{
   if(dbReady){
    const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[p.id]);
    const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:null;
    if(data)profiles.set(p.id,data);else profiles.delete(p.id);
    socket.emit("profile:data",data);return;
   }
  }catch(e){console.error("Profile reload failed:",e.message)}
  socket.emit("profile:data",profiles.get(p.id)||null);
 });

 socket.on("property:list",async(_data,ack)=>{
  const p=socket.data.player;if(!p)return;
  try{
   let data=profiles.get(p.id)||{};
   if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[p.id]);data=q.rows[0]?.data||data;profiles.set(p.id,data)}
   const owned=Array.isArray(data.properties)?data.properties:[];
   if(typeof ack==="function")ack({ok:true,catalog:PROPERTY_CATALOG,owned});
  }catch(e){console.error("Property list failed:",e.message);if(typeof ack==="function")ack({ok:false,error:"دریافت اطلاعات املاک ممکن نیست"})}
 });
 socket.on("property:purchase",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const now=Date.now();if(now-(socket.data.lastPropertyPurchase||0)<1200){ack({ok:false,error:"کمی صبر کن و دوباره تلاش کن"});return}socket.data.lastPropertyPurchase=now;
  const property=PROPERTY_CATALOG.find(x=>x.id===String(payload?.propertyId||""));
  if(!property){ack({ok:false,error:"ملک انتخاب‌شده معتبر نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست؛ خرید انجام نشد"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const owned=Array.isArray(data.properties)?data.properties:[];
   if(owned.some(x=>x&&x.id===property.id)){await client.query("ROLLBACK");ack({ok:false,error:"این ملک را قبلاً خریده‌ای"});return}
   if(owned.length>=3){await client.query("ROLLBACK");ack({ok:false,error:"ظرفیت مالکیت ملک تکمیل شده است"});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0));
   if(money<property.price){await client.query("ROLLBACK");ack({ok:false,error:"موجودی کافی نیست",money});return}
   const nextMoney=money-property.price;
   const nextOwned=[...owned,{id:property.id,name:property.name,garageSlots:property.garageSlots,location:property.location,purchasedAt:new Date().toISOString()}];
   const next={...data,money:nextMoney,properties:nextOwned};
   await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[p.id,JSON.stringify(next)]);
   await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:-property.price,money:nextMoney});
   socket.emit("profile:data",next);
   console.log("[PROPERTY] purchased",property.id,"by",p.id);
   ack({ok:true,money:nextMoney,property:nextOwned[nextOwned.length-1],owned:nextOwned});
  }catch(e){
   if(client)try{await client.query("ROLLBACK")}catch(_){}
   console.error("Property purchase failed:",e.message);ack({ok:false,error:"خرید ملک انجام نشد؛ دوباره تلاش کن"});
  }finally{if(client)client.release()}
 });

 socket.on("job:list",async(_data,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  try{let data=profiles.get(p.id)||{};if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[p.id]);data=q.rows[0]?.data||data;profiles.set(p.id,data)}ack({ok:true,catalog:JOB_CATALOG,job:data.job||{}})}
  catch(e){console.error("Job list failed:",e.message);ack({ok:false,error:"دریافت فهرست شغل‌ها ممکن نیست"})}
 });
 socket.on("job:start",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const job=JOB_CATALOG.find(x=>x.id===String(payload?.jobId||""));if(!job){ack({ok:false,error:"شغل انتخاب‌شده معتبر نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const state=data.job&&typeof data.job==="object"?data.job:{};
   if(state.active){await client.query("ROLLBACK");ack({ok:false,error:"اول شیفت فعلی را تمام کن"});return}
   const last=Number(state.lastPaidAt)||0;if(Date.now()-last<5*60*1000){await client.query("ROLLBACK");ack({ok:false,error:"برای شروع شیفت بعدی باید کمی صبر کنی",cooldownUntil:last+5*60*1000});return}
   const active={id:job.id,startedAt:Date.now()};
   const next={...data,job:{...state,active}};
   await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[p.id,JSON.stringify(next)]);
   await client.query("COMMIT");profiles.set(p.id,next);ack({ok:true,active,job});
   console.log("[JOB] started",job.id,"by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Job start failed:",e.message);ack({ok:false,error:"شروع شیفت انجام نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("job:finish",async(_payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const state=data.job&&typeof data.job==="object"?data.job:{},active=state.active;
   const job=active&&JOB_CATALOG.find(x=>x.id===active.id);
   if(!job||!Number.isFinite(Number(active.startedAt))){await client.query("ROLLBACK");ack({ok:false,error:"شیفت فعالی برای پایان‌دادن وجود ندارد"});return}
   const elapsed=Math.floor((Date.now()-Number(active.startedAt))/1000);
   if(elapsed<job.minSeconds){await client.query("ROLLBACK");ack({ok:false,error:"زمان لازم برای این شیفت هنوز تمام نشده",remainingSeconds:job.minSeconds-elapsed});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0))+job.reward;
   if(!Number.isSafeInteger(money)){await client.query("ROLLBACK");ack({ok:false,error:"موجودی حساب نامعتبر است"});return}
   const next={...data,money,job:{...state,active:null,lastPaidAt:Date.now(),completedCount:(Number(state.completedCount)||0)+1,lastJobId:job.id}};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);
   await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:job.reward,money});socket.emit("profile:data",next);
   ack({ok:true,reward:job.reward,money,completedCount:next.job.completedCount});
   console.log("[JOB] completed",job.id,"by",p.id,"reward",job.reward);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Job finish failed:",e.message);ack({ok:false,error:"پایان شیفت انجام نشد"})}
  finally{if(client)client.release()}
 });

 socket.on("city:state",async(_payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  try{let data=profiles.get(p.id)||{};if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[p.id]);data=q.rows[0]?.data||data;profiles.set(p.id,data)}const city=data.city&&typeof data.city==="object"?data.city:{};ack({ok:true,city:{reputation:Math.max(0,Number(city.reputation)||0),eventDay:String(city.eventKey||""),npcTimes:city.npcTimes||{},history:Array.isArray(city.history)?city.history.slice(-20):[]},event:liveCityEvent(),businesses:Array.isArray(data.businesses)?data.businesses:[]})}
  catch(e){console.error("City state failed:",e.message);ack({ok:false,error:"دریافت وضعیت شهر ممکن نیست"})}
 });
 socket.on("city:talk",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const npc=CITY_NPCS[String(payload?.npcId||"")];if(!npc){ack({ok:false,error:"این شخصیت در دسترس نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const city=data.city&&typeof data.city==="object"?data.city:{},times=city.npcTimes&&typeof city.npcTimes==="object"?city.npcTimes:{};
   const last=Number(times[String(payload.npcId)])||0;
   if(Date.now()-last<60000){await client.query("ROLLBACK");ack({ok:false,error:"برای گفت‌وگوی بعدی کمی صبر کن."});return}
   const lines=npc.lines,hasProperty=Array.isArray(data.properties)&&data.properties.length>0,hasJob=!!data.job?.completedCount;
   const line=hasProperty&&String(payload.npcId)==="shopkeeper"?"شنیدم صاحب‌ملک شدی؛ مراقبت از خانه هم بخشی از زندگی محله است.":hasJob&&String(payload.npcId)==="driver"?"آفرین، شیفت‌های منظمی داری؛ جاده‌های شهر را بهتر می‌شناسی.":lines[Math.floor(Math.random()*lines.length)];
   const nextCity={...city,reputation:Math.min(100000,(Number(city.reputation)||0)+2),npcTimes:{...times,[String(payload.npcId)]:Date.now()},history:[...(Array.isArray(city.history)?city.history:[]),"گفت‌وگو با "+npc.name+" (+۲ اعتبار)"].slice(-20)};
   const next={...data,city:nextCity};
   await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[p.id,JSON.stringify(next)]);
   await client.query("COMMIT");profiles.set(p.id,next);ack({ok:true,line,name:npc.name,city:nextCity});
   socket.emit("profile:data",next);console.log("[CITY NPC]",p.id,"talked to",payload.npcId);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("City NPC talk failed:",e.message);ack({ok:false,error:"گفت‌وگو ثبت نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("city:event:claim",async(_payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const city=data.city&&typeof data.city==="object"?data.city:{},event=liveCityEvent();
   if(city.eventKey===event.key){await client.query("ROLLBACK");ack({ok:false,error:"در این رویداد قبلاً شرکت کرده‌ای."});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0))+event.reward;
   if(!Number.isSafeInteger(money)){await client.query("ROLLBACK");ack({ok:false,error:"موجودی حساب نامعتبر است"});return}
   const nextCity={...city,eventKey:event.key,reputation:Math.min(100000,(Number(city.reputation)||0)+event.reputation),history:[...(Array.isArray(city.history)?city.history:[]),"شرکت در رویداد "+event.title+" (+"+event.reputation+" اعتبار)"].slice(-20)};
   const next={...data,money,city:nextCity};
   await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[p.id,JSON.stringify(next)]);
   await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:event.reward,money});socket.emit("profile:data",next);
   ack({ok:true,reward:event.reward,event,city:nextCity,money});
   console.log("[CITY EVENT]",p.id,"claimed",event.title);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("City event claim failed:",e.message);ack({ok:false,error:"ثبت رویداد انجام نشد"})}
  finally{if(client)client.release()}
 });

 socket.on("business:list",async(_payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  try{let data=profiles.get(p.id)||{};if(dbReady){const q=await pool.query("SELECT data FROM player_profiles WHERE player_id=$1",[p.id]);data=q.rows[0]?.data||data;profiles.set(p.id,data)}
   const businesses=Array.isArray(data.businesses)?data.businesses:[],now=Date.now();
   const availableIncome=businesses.reduce((sum,b)=>{const spec=BUSINESS_CATALOG.find(x=>x.id===b.type);if(!spec)return sum;const level=Math.max(1,Math.min(spec.maxLevel,Number(b.level)||1)),elapsed=Math.min(7*86400000,Math.max(0,now-(Number(b.lastCollectedAt)||now)));return sum+Math.floor(elapsed/86400000*spec.dailyIncome*(1+(level-1)*.5))},0);
   ack({ok:true,catalog:BUSINESS_CATALOG,businesses,availableIncome});
  }catch(e){console.error("Business list failed:",e.message);ack({ok:false,error:"دریافت کسب‌وکارها ممکن نیست"})}
 });
 socket.on("business:buy",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const spec=BUSINESS_CATALOG.find(x=>x.id===String(payload?.businessId||""));if(!spec){ack({ok:false,error:"کسب‌وکار انتخاب‌شده معتبر نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;try{client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]),data=q.rows[0]?.data||{},businesses=Array.isArray(data.businesses)?data.businesses:[];
   if(businesses.some(x=>x.type===spec.id)){await client.query("ROLLBACK");ack({ok:false,error:"این کسب‌وکار را قبلاً خریده‌ای"});return}
   if(businesses.length>=3){await client.query("ROLLBACK");ack({ok:false,error:"حداکثر می‌توانی سه کسب‌وکار داشته باشی"});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0));if(money<spec.price){await client.query("ROLLBACK");ack({ok:false,error:"موجودی کافی نیست"});return}
   const next={...data,money:money-spec.price,businesses:[...businesses,{type:spec.id,level:1,lastCollectedAt:Date.now()}]};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:-spec.price,money:next.money});socket.emit("profile:data",next);ack({ok:true,money:next.money,businesses:next.businesses});
   console.log("[BUSINESS] purchased",spec.id,"by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Business purchase failed:",e.message);ack({ok:false,error:"خرید کسب‌وکار انجام نشد"})}finally{if(client)client.release()}
 });
 socket.on("business:upgrade",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const spec=BUSINESS_CATALOG.find(x=>x.id===String(payload?.businessId||""));if(!spec){ack({ok:false,error:"کسب‌وکار معتبر نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;try{client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]),data=q.rows[0]?.data||{},businesses=Array.isArray(data.businesses)?data.businesses:[],idx=businesses.findIndex(x=>x.type===spec.id);
   if(idx<0){await client.query("ROLLBACK");ack({ok:false,error:"این کسب‌وکار را نداری"});return}
   const current=businesses[idx],level=Math.max(1,Math.min(spec.maxLevel,Number(current.level)||1));if(level>=spec.maxLevel){await client.query("ROLLBACK");ack({ok:false,error:"کسب‌وکار به بالاترین سطح رسیده"});return}
   const cost=spec.price*level,money=Math.max(0,Math.floor(Number(data.money)||0));if(money<cost){await client.query("ROLLBACK");ack({ok:false,error:"موجودی کافی نیست"});return}
   const updated=[...businesses];updated[idx]={...current,level:level+1,lastCollectedAt:Date.now()};const next={...data,money:money-cost,businesses:updated};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:-cost,money:next.money});socket.emit("profile:data",next);ack({ok:true,money:next.money,businesses:updated});
   console.log("[BUSINESS] upgraded",spec.id,"to",level+1,"by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Business upgrade failed:",e.message);ack({ok:false,error:"ارتقای کسب‌وکار انجام نشد"})}finally{if(client)client.release()}
 });
 socket.on("business:collect",async(_payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;try{client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]),data=q.rows[0]?.data||{},businesses=Array.isArray(data.businesses)?data.businesses:[],now=Date.now();let total=0;
   const updated=businesses.map(b=>{const spec=BUSINESS_CATALOG.find(x=>x.id===b.type);if(!spec)return b;const level=Math.max(1,Math.min(spec.maxLevel,Number(b.level)||1)),last=Number(b.lastCollectedAt)||now,elapsed=Math.min(7*86400000,Math.max(0,now-last)),daily=spec.dailyIncome*(1+(level-1)*.5),earned=Math.floor(elapsed/86400000*daily);total+=earned;return {...b,lastCollectedAt:earned>0?now-(elapsed%86400000):last}});
   if(total<=0){await client.query("ROLLBACK");ack({ok:false,error:"هنوز درآمد قابل دریافت جمع نشده است"});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0))+total;if(!Number.isSafeInteger(money)){await client.query("ROLLBACK");ack({ok:false,error:"موجودی حساب نامعتبر است"});return}
   const next={...data,money,businesses:updated};await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);await client.query("COMMIT");profiles.set(p.id,next);
   socket.emit("profile:credit",{coins:total,money});socket.emit("profile:data",next);ack({ok:true,earned:total,money,businesses:updated});
   console.log("[BUSINESS] income collected",total,"by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Business collect failed:",e.message);ack({ok:false,error:"دریافت درآمد انجام نشد"})}finally{if(client)client.release()}
 });
 socket.on("dealer:buy",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const vehicle=VEHICLE_CATALOG.find(x=>x.id===Number(payload?.vehicleId));
  if(!vehicle||vehicle.vip){ack({ok:false,error:"این خودرو از نمایشگاه عادی قابل خرید نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{money:3000,owned:[0,3]};
   const owned=Array.isArray(data.owned)?data.owned:[0,3];
   if(owned.includes(vehicle.id)){await client.query("ROLLBACK");ack({ok:true,alreadyOwned:true,money:Number(data.money)||0,owned});return}
   const money=Math.max(0,Math.floor(Number(data.money)||0));if(money<vehicle.price){await client.query("ROLLBACK");ack({ok:false,error:"موجودی کافی نیست",money});return}
   const next={...data,money:money-vehicle.price,owned:[...owned,vehicle.id]};
   await client.query("INSERT INTO player_profiles(player_id,data,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(player_id) DO UPDATE SET data=EXCLUDED.data,updated_at=NOW()",[p.id,JSON.stringify(next)]);
   await client.query("COMMIT");profiles.set(p.id,next);socket.emit("profile:credit",{coins:-vehicle.price,money:next.money});socket.emit("profile:data",next);
   ack({ok:true,money:next.money,owned:next.owned});console.log("[DEALER] purchased",vehicle.id,"by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Dealer purchase failed:",e.message);ack({ok:false,error:"خرید خودرو انجام نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("market:list",async(_payload,ack)=>{
  if(!socket.data.player||typeof ack!=="function")return;
  try{const q=await pool.query("SELECT id,seller_id,seller_name,vehicle_id,price,created_at FROM vehicle_market WHERE status='active' ORDER BY created_at DESC LIMIT 50");ack({ok:true,listings:q.rows.map(x=>({id:String(x.id),sellerId:x.seller_id,sellerName:x.seller_name,vehicleId:x.vehicle_id,price:Number(x.price),createdAt:x.created_at}))})}
  catch(e){console.error("Market list failed:",e.message);ack({ok:false,error:"دریافت آگهی‌ها ممکن نیست"})}
 });
 socket.on("market:post",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  const vehicle=VEHICLE_CATALOG.find(x=>x.id===Number(payload?.vehicleId)),price=Number(payload?.price);
  if(!vehicle||!Number.isSafeInteger(price)||price<100||price>10000000){ack({ok:false,error:"خودرو یا قیمت آگهی معتبر نیست"});return}
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
   const owned=Array.isArray(data.owned)?data.owned:[];
   if(!owned.includes(vehicle.id)){await client.query("ROLLBACK");ack({ok:false,error:"این خودرو در گاراژ تو نیست"});return}
   const next={...data,owned:owned.filter(x=>x!==vehicle.id)};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);
   const item=await client.query("INSERT INTO vehicle_market(seller_id,seller_name,vehicle_id,price,status) VALUES($1,$2,$3,$4,'active') RETURNING id,seller_id,seller_name,vehicle_id,price,created_at",[p.id,p.name,vehicle.id,price]);
   await client.query("COMMIT");profiles.set(p.id,next);socket.emit("profile:data",next);
   const x=item.rows[0];ack({ok:true,listing:{id:String(x.id),sellerId:x.seller_id,sellerName:x.seller_name,vehicleId:x.vehicle_id,price:Number(x.price),createdAt:x.created_at}});
   console.log("[MARKET] listing",String(x.id),"posted by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Market post failed:",e.message);ack({ok:false,error:"ثبت آگهی انجام نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("market:cancel",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT id,seller_id,vehicle_id,status FROM vehicle_market WHERE id=$1 FOR UPDATE",[String(payload?.listingId||"")]);
   const listing=q.rows[0];if(!listing||listing.status!=="active"||listing.seller_id!==p.id){await client.query("ROLLBACK");ack({ok:false,error:"این آگهی فعال یا متعلق به تو نیست"});return}
   const pr=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
   const data=pr.rows[0]?.data||{},owned=Array.isArray(data.owned)?data.owned:[];
   const next={...data,owned:owned.includes(listing.vehicle_id)?owned:[...owned,listing.vehicle_id]};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(next),p.id]);
   await client.query("UPDATE vehicle_market SET status='cancelled' WHERE id=$1",[listing.id]);
   await client.query("COMMIT");profiles.set(p.id,next);socket.emit("profile:data",next);ack({ok:true,owned:next.owned});
   console.log("[MARKET] listing",String(listing.id),"cancelled by",p.id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Market cancel failed:",e.message);ack({ok:false,error:"لغو آگهی انجام نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("market:buy",async(payload,ack)=>{
  const p=socket.data.player;if(!p||typeof ack!=="function")return;
  if(!dbReady){ack({ok:false,error:"ذخیره‌سازی دائمی در دسترس نیست"});return}
  let client;
  try{
   client=await pool.connect();await client.query("BEGIN");
   const q=await client.query("SELECT id,seller_id,seller_name,vehicle_id,price,status FROM vehicle_market WHERE id=$1 FOR UPDATE",[String(payload?.listingId||"")]);
   const listing=q.rows[0];if(!listing||listing.status!=="active"){await client.query("ROLLBACK");ack({ok:false,error:"این آگهی دیگر فعال نیست"});return}
   if(listing.seller_id===p.id){await client.query("ROLLBACK");ack({ok:false,error:"نمی‌توانی آگهی خودت را بخری"});return}
   const ids=[p.id,listing.seller_id].sort();
   const rows=await client.query("SELECT player_id,data FROM player_profiles WHERE player_id=ANY($1::text[]) ORDER BY player_id FOR UPDATE",[ids]);
   const map=new Map(rows.rows.map(x=>[x.player_id,x.data||{}]));
   const buyer=map.get(p.id),seller=map.get(listing.seller_id);
   if(!buyer||!seller){await client.query("ROLLBACK");ack({ok:false,error:"پروفایل خریدار یا فروشنده پیدا نشد"});return}
   const buyerOwned=Array.isArray(buyer.owned)?buyer.owned:[];
   if(buyerOwned.includes(listing.vehicle_id)){await client.query("ROLLBACK");ack({ok:false,error:"این خودرو را قبلاً داری"});return}
   const price=Number(listing.price),buyerMoney=Math.max(0,Math.floor(Number(buyer.money)||0));
   if(buyerMoney<price){await client.query("ROLLBACK");ack({ok:false,error:"موجودی کافی نیست",money:buyerMoney});return}
   const sellerMoney=Math.max(0,Math.floor(Number(seller.money)||0)),sellerNet=Math.floor(price*.95);
   const buyerNext={...buyer,money:buyerMoney-price,owned:[...buyerOwned,listing.vehicle_id]};
   const sellerNext={...seller,money:sellerMoney+sellerNet};
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(buyerNext),p.id]);
   await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(sellerNext),listing.seller_id]);
   await client.query("UPDATE vehicle_market SET status='sold',buyer_id=$1,sold_at=NOW() WHERE id=$2",[p.id,listing.id]);
   await client.query("COMMIT");profiles.set(p.id,buyerNext);profiles.set(listing.seller_id,sellerNext);
   socket.emit("profile:credit",{coins:-price,money:buyerNext.money});socket.emit("profile:data",buyerNext);
   for(const [sid,player] of players)if(player.id===listing.seller_id){const sock=io.sockets.sockets.get(sid);if(sock){sock.emit("profile:credit",{coins:sellerNet,money:sellerNext.money});sock.emit("profile:data",sellerNext)}}
   ack({ok:true,money:buyerNext.money,vehicleId:listing.vehicle_id,sellerNet});
   console.log("[MARKET] listing",String(listing.id),"sold to",p.id,"from",listing.seller_id);
  }catch(e){if(client)try{await client.query("ROLLBACK")}catch(_){}console.error("Market buy failed:",e.message);ack({ok:false,error:"خرید آگهی انجام نشد"})}
  finally{if(client)client.release()}
 });
 socket.on("vip:daily",async()=>{
  const p=socket.data.player;if(!p)return;
  const today=new Date().toISOString().slice(0,10);
  let client=null;
  try{
   let data=null;
   if(dbReady){
    client=await pool.connect();
    await client.query("BEGIN");
    const q=await client.query("SELECT data FROM player_profiles WHERE player_id=$1 FOR UPDATE",[p.id]);
    data=q.rows[0]?.data&&typeof q.rows[0].data==="object"?q.rows[0].data:{};
    if(data.vip!==true){await client.query("ROLLBACK");socket.emit("vip:daily:result",{ok:false,error:"این قابلیت مخصوص اعضای VIP است"});return}
    if(data.dailyRewardAt===today){await client.query("ROLLBACK");socket.emit("vip:daily:result",{ok:false,error:"جایزه امروز قبلاً دریافت شده است",claimed:true});return}
    const money=Math.max(0,Number(data.money)||0)+500;
    if(!Number.isSafeInteger(money)){await client.query("ROLLBACK");socket.emit("vip:daily:result",{ok:false,error:"موجودی حساب نامعتبر است"});return}
    data={...data,money,dailyRewardAt:today,vip:true};
    await client.query("UPDATE player_profiles SET data=$1::jsonb,updated_at=NOW() WHERE player_id=$2",[JSON.stringify(data),p.id]);
    await client.query("COMMIT");
   }else{
    data=profiles.get(p.id)||{};
    if(data.vip!==true){socket.emit("vip:daily:result",{ok:false,error:"این قابلیت مخصوص اعضای VIP است"});return}
    if(data.dailyRewardAt===today){socket.emit("vip:daily:result",{ok:false,error:"جایزه امروز قبلاً دریافت شده است",claimed:true});return}
    const money=Math.max(0,Number(data.money)||0)+500;
    if(!Number.isSafeInteger(money)){socket.emit("vip:daily:result",{ok:false,error:"موجودی حساب نامعتبر است"});return}
    data={...data,money,dailyRewardAt:today,vip:true};
   }
   profiles.set(p.id,data);
   socket.emit("profile:credit",{coins:500,money:data.money});
   socket.emit("profile:data",data);
   socket.emit("vip:daily:result",{ok:true,coins:500,money:data.money});
  }catch(e){
   if(client)try{await client.query("ROLLBACK")}catch(_){}
   console.error("VIP daily reward failed:",e.message);
   socket.emit("vip:daily:result",{ok:false,error:"دریافت جایزه فعلاً ممکن نیست"});
  }finally{if(client)client.release()}
 });
 socket.on("disconnect",()=>{
  const p=players.get(socket.id);players.delete(socket.id);io.emit("onlineCount",players.size);
  if(p)socket.broadcast.emit("playerLeft",{id:p.id});
 });
});
require("./ops")({app,pool,adminAuth,sameOrigin,players,logs,isDbReady:()=>dbReady,vehicleCatalog:VEHICLE_CATALOG,startedAt});
const port=process.env.PORT||10000;
server.listen(port,"0.0.0.0",()=>console.log("Todaran server listening on "+port));