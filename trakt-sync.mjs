// Scheduled GitHub Actions job. Read only public titles, never account tokens.
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const clean=s=>s.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'');
function valid(row){
 if(!Array.isArray(row)||row.length!==5)return false;
 const [title,mins,eps,anime,slug]=row;
 return typeof title==='string'&&title.trim().length>0&&title.length<=300&&Number.isInteger(mins)&&mins>0&&mins<=1000&&Number.isInteger(eps)&&eps>=0&&eps<50000&&typeof anime==='boolean'&&typeof slug==='string'&&/^[a-z0-9._%~-]{1,260}$/i.test(slug);
}
const apiGet=(auth,url)=>fetch(url,{headers:{'trakt-api-version':'2','trakt-api-key':auth.client,'Content-Type':'application/json','User-Agent':'KalSePakka/1.0'},redirect:'error'});
async function fillMissing(auth,items,existing){
 let left=15;
 const known=new Set(existing.filter(r=>r[5]).map(r=>(r[2]?'shows':'movies')+'/'+r[5]));
 for(const item of items){
  const t=item.show||item.movie;
  if(!t?.ids?.trakt||t.runtime>0)continue;
  const path=(item.show?'shows':'movies')+'/'+encodeURIComponent(t.ids.trakt);
  if(known.has(path))continue;
  if(!left--)break;
  try{
   const r=await apiGet(auth,'https://api.trakt.tv/'+path+'?extended=full');
   if(r.status===429)break;
   if(r.ok){
    const full=await r.json();
    if(full.ids?.trakt===t.ids.trakt&&full.runtime>0)Object.assign(t,full);
   }
  }catch{}
 }
}
async function getTracked(auth,type){
 let entries=[],pages=new Set();
 for(let i=1;i<=20;i++){
  const url='https://api.trakt.tv/users/'+encodeURIComponent(auth.user)+'/'+(type==='watchlist'?type:'watched/'+type)+'?page='+i+'&limit=100&extended='+(type==='shows'?'full,progress':'full');
  const r=await apiGet(auth,url);
  if(!r.ok)throw Error(r.status===401?'auth':type+' '+r.status);
  const data=await r.json();if(!Array.isArray(data))throw Error('unavailable');
  const count=r.headers.get('X-Pagination-Item-Count');
  const finish=()=>{if(count!==null&&Number(count)!==entries.length)throw Error('incomplete');return entries};
  if(!data.length)return finish();
  const marker=type==='watchlist'?data[0].id||data[0][data[0].type]?.ids?.trakt:data[0][type==='shows'?'show':'movie']?.ids?.trakt;
  if(!marker||pages.has(marker))throw Error('unavailable');
  pages.add(marker);entries.push(...data);
  const cap=Number(r.headers.get('X-Pagination-Page-Count'));
  if(cap>0&&i>=cap||!cap&&data.length<100)return finish();
 }
 throw Error('unavailable');
}
function watchlist(items){
 const seen=new Set();
 return items.map(item=>{
  const {type}=item,detail=item[type],t=item.movie||item.show;
  const uid=type+':'+detail?.ids?.trakt;
  if(!['movie','show','season','episode'].includes(type)||!detail?.ids?.trakt||!t?.title||seen.has(uid))throw Error('incomplete');
  seen.add(uid);
  let label={movie:'Movie',show:'Series',season:'Season '+detail.number,episode:'S'+detail.season+' · E'+detail.number}[type];
  return {title:String(t.title),label,year:t.year||'',path:(item.movie?'movies/':'shows/')+encodeURIComponent(t.ids.slug||t.ids.trakt)};
 });
}
function combine(existing,items){
 let rows=existing.map(row=>row.slice()),pending=0,changes=0;
 const oldids=new Map(),names=new Map();
 for(const r of rows){
  const type=r[2]?'s':'m';
  if(r[5])oldids.set(type+r[5],r);
  for(const label of [r[0],r[4]])names.set(type+clean(label),r)
 }
 for(const item of items){
  let t=item.movie||item.show,series=!!item.show,type=series?'s':'m';
  if(!t?.ids?.trakt||!t?.title){pending++;continue}
  const id=String(t.ids.trakt),slug=t.ids.slug||id;
  let known=oldids.get(type+id);
  if(!known){
   const match=names.get(type+clean(slug))||names.get(type+clean(t.title))||names.get(type+clean(slug.replace(/-\d{4}$/,'')));
   if(match&&(!match[5]||match[5]===id))known=match;
  }
  let eps=0;
  if(series){
   const unique=new Set();
   for(const season of item.seasons||[])for(const e of season.episodes||[]){
    if(season.number>0&&e.number>0&&e.plays!==0)unique.add(season.number+'/'+e.number);
   }
   eps=unique.size;
   if(!eps){if(!known)pending++;continue}
  }
  if(known){
   if(eps>known[2]){known[2]=eps;changes++}
   if(!known[5]){known[5]=id;changes++}
   oldids.set(type+id,known);continue;
  }
  const mins=Math.round(t.runtime||0);
  const anime=t.genres?.includes('anime')||(t.genres?.includes('animation')&&(t.country==='jp'||t.language==='ja'));
  const row=[t.title,mins,eps,!!anime,slug];
  if(!valid(row)){pending++;continue}
  row.push(id,'trakt');
  rows.unshift(row);oldids.set(type+id,row);changes++;
 }
 return {rows,pending,changes};
}

async function run(){
 const auth=JSON.parse(process.env.TRAKT_CONFIG||'{}');
 if(!/^[a-z0-9_-]+$/i.test(auth.user||'')||!/^[a-z0-9_-]{20,150}$/i.test(auth.client||''))throw Error('Missing Trakt configuration');
 const file='archive.json', initial=!existsSync(file);
 const archive=initial?await loadSnapshot():JSON.parse(readFileSync(file,'utf8'));
 const queue=watchlist(await getTracked(auth,'watchlist'));
 const movies=await getTracked(auth,'movies'),shows=await getTracked(auth,'shows');
 if(!movies.length||!shows.some(e=>e.seasons?.length))throw Error('Missing public viewing progress');
 const items=[...movies,...shows];
 await fillMissing(auth,items,archive.rows);
 const {rows,pending,changes}=combine(archive.rows,items);
 const minutes=rows.reduce((n,r)=>n+r[1]*(r[2]||1),0);
 console.log('Trakt:',movies.length,'movies and',shows.length,'shows;',rows.length,'combined titles,',minutes,'minutes');
 if(rows.length<395||minutes<96221)throw Error('Incomplete import. Keeping previous archive.');
 const stats=rows.length+' watched · '+Math.floor(minutes/60)+'h '+minutes%60+'m · '+queue.length+' on watchlist · '+pending+' pending';
 console.log(stats);
 if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,stats);
 if(initial||changes||JSON.stringify(queue)!==JSON.stringify(archive.queue)){
  writeFileSync(file,JSON.stringify({rows,queue,date:new Date().toISOString()})+'\n')
 }
}

// One-time migration of the existing public list, with no credentials.
async function loadSnapshot(){
 const r=await fetch('https://kal-se-pakka-my-watch-history.sablelark12.chatgpt.site/archive.json',{redirect:'error'});
 if(!r.ok)throw Error('Snapshot unavailable '+r.status);
 const data=await r.json();
 if(!Array.isArray(data.rows)||data.rows.length<395)throw Error('Snapshot incomplete');
 return data;
}
run().catch(err=>{console.error('Sync failed:',/^(watchlist|movies|shows) [0-9]{3}$|^(Snapshot|Incomplete import|Missing public|Missing Trakt)/.test(err.message)?err.message:'Check Trakt availability and configuration');process.exitCode=1});
