import PAGE from './index.html';
const CATS=['Historia','Geografía','Ciencia','Tecnología y negocios','Cultura pop','Deportes','¿Quién es?','Series y películas','Arte y literatura'];
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid'}).format(new Date());
const json=(o,s=200)=>Response.json(o,{status:s});
const hex=async t=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t)))].map(b=>b.toString(16).padStart(2,'0')).join('');
const READ=2000,ANSWER=5000;

async function generate(env,day){
  const row=await env.DB.prepare('SELECT q FROM days WHERE day=?').bind(day).first();
  if(!row)throw new Error('sin preguntas');
  return JSON.parse(row.q);
}

const UA={'user-agent':'MuditosQuiz/1.0'};
const imageUrl=q=>q.src?q.src:q.img==='flag'?`https://flagcdn.com/w320/${q.code}.png`:`https://cdn.jsdelivr.net/gh/djaiss/mapsicon@master/all/${q.code}/512.png`;
// La imagen viaja incrustada para que su dirección no revele el país
async function image(q){
  if(q.wiki&&!q.src){
    const r=await fetch('https://es.wikipedia.org/api/rest_v1/page/summary/'+encodeURIComponent(q.wiki.replaceAll(' ','_')),{headers:UA});
    q={...q,src:r.ok?(await r.json()).thumbnail?.source:null};
    if(!q.src)return null; // sin foto: la pregunta se muestra igualmente
  }
  const res=await fetch(imageUrl(q),{headers:UA});
  if(!res.ok)throw new Error('imagen');
  let bin='';for(const b of new Uint8Array(await res.arrayBuffer()))bin+=String.fromCharCode(b);
  return `data:${res.headers.get('content-type')||'image/png'};base64,`+btoa(bin);
}

function km(a,b){
  const r=Math.PI/180,h=Math.sin((b[0]-a[0])*r/2)**2+Math.cos(a[0]*r)*Math.cos(b[0]*r)*Math.sin((b[1]-a[1])*r/2)**2;
  return 12742*Math.asin(Math.sqrt(Math.min(1,h)));
}

async function auth(env,b){
  const name=String(b.name||'').trim().slice(0,20),code=String(b.code||'').trim().toUpperCase();
  const codes=env.INVITES.split(',').map(c=>c.trim().toUpperCase()).filter(Boolean);
  if(!name||!codes.includes(code))return json({error:'Nombre o código no válido'},403);
  // El token depende solo del código: sirve en todos los dispositivos de la persona
  const token=await hex(env.PEPPER+code);
  const u=await env.DB.prepare('SELECT name FROM users WHERE invite=?').bind(code).first();
  if(u){
    if(u.name.toLowerCase()!==name.toLowerCase())return json({error:'Ese código pertenece a otro nombre'},403);
    await env.DB.prepare('UPDATE users SET token=? WHERE invite=?').bind(token,code).run();
  }else{
    try{await env.DB.prepare('INSERT INTO users(name,invite,token) VALUES(?,?,?)').bind(name,code,token).run()}
    catch{return json({error:'Ese nombre ya está usado'},409)}
  }
  return json({token});
}

async function api(req,env){
  const url=new URL(req.url),b=req.method==='POST'?await req.json():{};
  if(url.pathname==='/api/login')return auth(env,b);
  const u=await env.DB.prepare('SELECT name FROM users WHERE token=?').bind(req.headers.get('authorization')||'').first();
  if(!u)return json({error:'Entra otra vez'},401);
  const day=today(),db=env.DB;

  if(url.pathname==='/api/rank'||url.pathname==='/api/pins'){
    const mine=await db.prepare('SELECT n FROM plays WHERE name=? AND day=?').bind(u.name,day).first();
    if(!(mine?.n>=15))return json({error:'Termina las 15 de hoy para ver el ranking'},403);
    if(url.pathname==='/api/pins'){
      const q=(await generate(env,day)).find(q=>q.t==='map');
      const {results}=await db.prepare('SELECT name,lat,lng,dist FROM plays WHERE day=? AND n>=15 ORDER BY dist IS NULL,dist').bind(day).all();
      return json({p:q.p,target:q.pts,pins:results});
    }
    // Campeón: el primero del mes anterior
    const end=day.slice(0,8)+'01',last=new Date(end+'T12:00Z');last.setUTCDate(0);
    const champ=await db.prepare('SELECT name FROM plays WHERE day>=? AND day<? GROUP BY name ORDER BY SUM(score) DESC,SUM(ms) LIMIT 1').bind(last.toISOString().slice(0,8)+'01',end).first();
    const d=new Date(day+'T12:00Z'),p=url.searchParams.get('p');
    if(p==='week')d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);
    let from=d.toISOString().slice(0,10);
    if(p==='month')from=from.slice(0,8)+'01';
    if(p==='year')from=from.slice(0,5)+'01-01';
    const {results}=await db.prepare('SELECT u.rowid id,p.name,p.day,p.score,p.ms FROM plays p JOIN users u ON u.name=p.name WHERE p.day>=?').bind(from).all();
    const range=[];
    for(const x=new Date(from+'T12:00Z');x.toISOString().slice(0,10)<=day;x.setUTCDate(x.getUTCDate()+1))range.push(x.toISOString().slice(0,10));
    const people={};
    for(const r of results){
      const o=people[r.name]??={name:r.name,score:0,ms:0,champ:r.name===champ?.name,days:{},
        // Color fijo por usuario; se evitan los tonos dorados, reservados al campeón
        color:r.name===champ?.name?'#ffd700':`hsl(${70+(r.id*137)%320} 75% 62%)`};
      o.score+=r.score;o.ms+=r.ms;o.days[r.day]=r.score;
    }
    return json(Object.values(people).sort((a,b)=>b.score-a.score||a.ms-b.ms).map(({days,...o})=>{let t=0;return{...o,serie:range.map(k=>t+=days[k]||0)}}));
  }

  const qs=await generate(env,day);
  const get=()=>db.prepare('SELECT * FROM plays WHERE name=? AND day=?').bind(u.name,day).first();
  await db.prepare('INSERT OR IGNORE INTO plays(name,day) VALUES(?,?)').bind(u.name,day).run();
  let s=await get();

  if(url.pathname==='/api/review'){
    // Las soluciones solo se entregan cuando ya no quedan preguntas por responder
    if(s.n<qs.length)return json({error:'Todavía no has terminado'},403);
    const log=JSON.parse(s.answers||'{}');
    return json({score:s.score,items:qs.map((q,i)=>{
      const a=log[i],pts=a?.pts??(q.cat===s.bonus?-50:0),base={p:q.p,cat:q.cat,pts,map:q.t==='map'};
      if(q.t==='map')return{...base,ok:pts>=50,why:q.why};
      const k=a?.k??null;
      return{...base,ok:pts>0,mine:k===null?null:q.o[k],answer:q.o[q.c],why:q.why?.[q.c],whyMine:k===null?null:q.why?.[k]};
    })});
  }

  if(url.pathname==='/api/next'){
    // Una pregunta ya vista y sin responder (recarga) se pierde
    if(s.shown){await db.prepare('UPDATE plays SET n=n+1,shown=NULL,ms=ms+?,score=score-? WHERE name=? AND day=? AND n=? AND shown IS NOT NULL').bind(ANSWER,qs[s.n].cat===s.bonus?50:0,u.name,day,s.n).run();s=await get()}
    if(!s.bonus){
      const i=url.searchParams.get('c'),c=i==='-1'?'none':CATS[i??-1];
      if(!c)return json({error:'Elige una categoría en el menú de abajo'},400);
      await db.prepare('UPDATE plays SET bonus=? WHERE name=? AND day=? AND bonus IS NULL').bind(c,u.name,day).run();s=await get();
    }
    if(s.n>=qs.length)return json({done:true,score:s.score});
    const img=qs[s.n].img?await image(qs[s.n]):null;
    await db.prepare('UPDATE plays SET shown=? WHERE name=? AND day=? AND n=? AND shown IS NULL').bind(Date.now(),u.name,day,s.n).run();
    const q=qs[s.n];
    return json({n:s.n,day,cat:q.cat,p:q.p,img,o:q.o,map:q.t==='map',secs:ANSWER/1000});
  }

  if(url.pathname==='/api/answer'){
    if(!s.shown||b.n!==s.n||b.day!==day)return json({error:'Pregunta caducada'},409);
    const q=qs[s.n],ms=Date.now()-s.shown-READ,late=ms>ANSWER+1000;
    if(ms<-500)return json({error:'Demasiado pronto'},409);
    let pts=0,away=null;
    if(!late&&q.t==='map'&&Number.isFinite(b.lat)&&Number.isFinite(b.lng)){
      const dist=Math.max(0,Math.min(...q.pts.map(x=>km(x,[b.lat,b.lng])))-q.r);
      away=Math.round(dist);
      pts=Math.round(100*Math.exp(-dist/1500));
    }else if(!late&&q.t!=='map'&&b.k===q.c)pts=100;
    if(ms>3300)pts=Math.round(pts/2); // últimos 2 segundos (con margen de red)
    if(q.cat===s.bonus)pts=pts>0?pts*2:-50;
    const r=await db.prepare('UPDATE plays SET n=n+1,shown=NULL,score=score+?,ms=ms+? WHERE name=? AND day=? AND n=? AND shown IS NOT NULL').bind(pts,Math.max(0,Math.min(ms,ANSWER)),u.name,day,s.n).run();
    if(!r.meta.changes)return json({error:'Ya respondida'},409);
    const log=JSON.parse(s.answers||'{}');log[s.n]={k:late?null:b.k??null,pts};
    await db.prepare('UPDATE plays SET answers=? WHERE name=? AND day=?').bind(JSON.stringify(log),u.name,day).run();
    if(away!==null)await db.prepare('UPDATE plays SET lat=?,lng=?,dist=? WHERE name=? AND day=?').bind(b.lat,b.lng,away,u.name,day).run();
    return json({pts});
  }
  return json({error:'No existe'},404);
}

export default{
  fetch:(req,env)=>!new URL(req.url).pathname.startsWith('/api/')
    ?new Response(PAGE,{headers:{'content-type':'text/html;charset=utf-8'}})
    :api(req,env).catch(e=>{if(e.message==='sin preguntas')return json({error:'Hoy todavía no hay preguntas cargadas'},503);console.error(e);return json({error:'Error del servidor, prueba en un minuto'},500)})
};
