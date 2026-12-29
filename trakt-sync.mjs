// Authenticated Trakt snapshot. Credentials stay in encrypted GitHub Actions secrets.
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const clean=s=>s.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'');
function valid(row){
 if(!Array.isArray(row)||row.length!==5)return false;
 const [title,mins,eps,anime,slug]=row;
 return typeof title==='string'&&title.trim().length>0&&title.length<=300&&Number.isInteger(mins)&&mins>0&&mins<=1000&&Number.isInteger(eps)&&eps>=0&&eps<50000&&typeof anime==='boolean'&&typeof slug==='string'&&/^[a-z0-9._%~-]{1,260}$/i.test(slug);
}
const apiGet=(auth,url)=>fetch(url,{headers:{'trakt-api-version':'2','trakt-api-key':auth.client,Authorization:'Bearer '+auth.access,'Content-Type':'application/json','User-Agent':'KalSePakka/1.0'},redirect:'error'});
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
 let entries=[],seen=new Set(),expected=null;
 for(let i=1;i<=100;i++){
  const url='https://api.trakt.tv/sync/'+(type==='watchlist'?type:'watched/'+type)+'?page='+i+'&limit=100&extended='+(type==='shows'?'full,progress':'full');
  const r=await apiGet(auth,url);
  if(!r.ok)throw Error(type+' '+r.status);
  const data=await r.json();if(!Array.isArray(data))throw Error('Incomplete snapshot');
  const rawCount=r.headers.get('X-Pagination-Item-Count');
  if(rawCount!==null){
   const count=Number(rawCount);if(!Number.isInteger(count)||count<0||(expected!==null&&expected!==count))throw Error('Incomplete snapshot');
   expected=count;
  }
  for(const item of data){
   const key=type==='watchlist'?item.type+':'+item[item.type]?.ids?.trakt:String(item[type==='shows'?'show':'movie']?.ids?.trakt);
   if(key.includes('undefined')||seen.has(key))throw Error('Incomplete snapshot');
   seen.add(key);entries.push(item);
  }
  const cap=Number(r.headers.get('X-Pagination-Page-Count'));
  if((cap>0&&i>=cap)||!data.length||(!cap&&expected===null&&i===1&&data.length!==100)){
   if(expected!==null&&entries.length!==expected)throw Error('Incomplete snapshot');
   return entries;
  }
  if(expected!==null&&entries.length===expected)return entries;
 }
 throw Error('Incomplete snapshot');
}
function watchlist(items){
 const seen=new Set();
 return items.map(item=>{
  const {type}=item,detail=item[type],t=item.movie||item.show;
  const uid=type+':'+detail?.ids?.trakt;
  if(!['movie','show','season','episode'].includes(type)||!detail?.ids?.trakt||!t?.title||seen.has(uid))throw Error('incomplete');
  seen.add(uid);
  const label={movie:'Movie',show:'Series',season:'Season '+detail.number,episode:'S'+detail.season+' · E'+detail.number}[type];
  const genres=new Set(Array.isArray(t.genres)?t.genres.filter(genre=>typeof genre==='string'):[]);
  if(genres.has('animation')&&(t.country==='jp'||t.language==='ja'))genres.add('anime');
  return {title:String(t.title),label,year:t.year||'',path:(item.movie?'movies/':'shows/')+encodeURIComponent(t.ids.slug||t.ids.trakt),genres:[...genres].sort()};
 });
}
async function fillWatchlistGenres(auth,items,existing){
 const saved=new Map(existing.filter(entry=>entry.genres?.length).map(entry=>[entry.path,entry.genres]));
 let lookups=15;
 for(const item of items){
  const title=item.movie||item.show;
  if(!title?.ids?.trakt||title.genres?.length)continue;
  const kind=item.movie?'movies':'shows';
  const path=kind+'/'+encodeURIComponent(title.ids.slug||title.ids.trakt);
  if(saved.has(path)){title.genres=saved.get(path);continue}
  if(lookups<=0)continue;
  lookups--;
  try{
   const response=await apiGet(auth,'https://api.trakt.tv/'+kind+'/'+encodeURIComponent(title.ids.trakt)+'?extended=full');
   if(response.status===429){lookups=0;continue}
   if(!response.ok)continue;
   const detail=await response.json();
   if(detail.ids?.trakt===title.ids.trakt&&Array.isArray(detail.genres)){
    title.genres=detail.genres;
    title.country=detail.country;
    title.language=detail.language
   }
  }catch{}
 }
}
export function combine(existing,items){
 const rows=existing.map(row=>row.slice()),oldids=new Map(),names=new Map(),seen=new Set(),removed=new Set();
 let pending=0;
 for(const r of rows){
  const type=r[2]?'s':'m';
  if(r[5])oldids.set(type+String(r[5]),r);
  for(const label of [r[0],r[4]])names.set(type+clean(label),r);
 }
 for(const item of items){
  const t=item.movie||item.show,series=!!item.show,type=series?'s':'m';
  if(!t?.ids?.trakt||!t?.title)throw Error('Incomplete snapshot');
  const id=String(t.ids.trakt),slug=t.ids.slug||id,key=type+id;
  seen.add(key);
  let known=oldids.get(key);
  if(!known){
   const match=names.get(type+clean(slug))||names.get(type+clean(t.title))||names.get(type+clean(slug.replace(/-\d{4}$/,'')));
   if(match&&(!match[5]||String(match[5])===id))known=match;
  }
  let eps=0;
  if(series){
   // A missing seasons payload is an error; an empty, valid payload means no watched episodes.
   if(!Array.isArray(item.seasons)||item.seasons.some(season=>!Number.isInteger(season.number)||!Array.isArray(season.episodes)))throw Error('Incomplete progress');
   const unique=new Set();
   for(const season of item.seasons)for(const e of season.episodes){
    if(!Number.isInteger(e.number))throw Error('Incomplete progress');
    if(season.number>0&&e.number>0&&e.plays!==0)unique.add(season.number+'/'+e.number);
   }
   eps=unique.size;
   if(!eps){if(known)removed.add(known);continue}
  }
  const candidateDate=String(item.last_watched_at||'').slice(0,10);
  const watchDate=/^\d{4}-\d{2}-\d{2}$/.test(candidateDate)&&candidateDate>='1970-01-02'?candidateDate:null;
  if(known){
   if(watchDate)known[8]=watchDate;
   known[2]=eps;known[5]=id;oldids.set(key,known);
   // Preserve the original JustWatch link and runtime, but mark the title as verified in Trakt.
   known[7]='verified';continue;
  }
  const mins=Math.round(t.runtime||0);
  const anime=t.genres?.includes('anime')||(t.genres?.includes('animation')&&(t.country==='jp'||t.language==='ja'));
  const row=[t.title,mins,eps,!!anime,slug];
  if(!valid(row)){pending++;continue}
  row.push(id,'trakt','verified');if(watchDate)row.push(watchDate);rows.unshift(row);oldids.set(key,row);
 }
 // Trakt-linked titles track the authenticated snapshot exactly. Keep unmatched legacy imports.
 const result=rows.filter(r=>!removed.has(r)&&(!r[5]||seen.has((r[2]?'s':'m')+String(r[5]))));
 return {rows:result,pending,changes:JSON.stringify(result)!==JSON.stringify(existing)};
}
function saveSecret(auth){
 if(!process.env.SECRET_WRITER||!process.env.GITHUB_REPOSITORY)throw Error('Missing secret renewal configuration');
 const stored={access:auth.access,refresh:auth.refresh,expires:auth.expires,client:auth.client,redirect_uri:auth.redirect_uri};
 const result=spawnSync('gh',['secret','set','TRAKT_AUTH','--repo',process.env.GITHUB_REPOSITORY],{input:JSON.stringify(stored),env:{...process.env,GH_TOKEN:process.env.SECRET_WRITER},stdio:['pipe','ignore','ignore']});
 if(result.status!==0)throw Error('Secret renewal unavailable');
}
async function authenticate(){
 const config=JSON.parse(process.env.TRAKT_CONFIG||'{}'),auth=Object.assign(JSON.parse(process.env.TRAKT_AUTH||'{}'),{user:config.user});
 if(!auth.access||!auth.refresh||!auth.client||!auth.expires||!auth.redirect_uri||auth.client!==config.client||!config.user)throw Error('Missing Trakt authentication');
 // Check that secret write permission works before rotating anything.
 if(auth.expires<Date.now()+86400000||process.env.GITHUB_EVENT_NAME==='push'||process.env.GITHUB_EVENT_NAME==='workflow_dispatch')saveSecret(auth);
 if(auth.expires<Date.now()+86400000){
  const r=await fetch('https://auth.trakt.tv/oauth/token',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json','trakt-api-key':auth.client,'trakt-api-version':'2','User-Agent':'KalSePakka/1.0'},body:JSON.stringify({grant_type:'refresh_token',refresh_token:auth.refresh,client_id:auth.client,redirect_uri:auth.redirect_uri}),redirect:'error'});
  if(!r.ok)throw Error('Trakt renewal '+r.status);
  const t=await r.json();if(!t.access_token||!t.refresh_token||!(t.expires_in>0))throw Error('Trakt renewal failed');
  Object.assign(auth,{access:t.access_token,refresh:t.refresh_token,expires:Date.now()+t.expires_in*1000});saveSecret(auth);
 }
 const me=await apiGet(auth,'https://api.trakt.tv/users/settings');
 if(!me.ok)throw Error('Trakt identity '+me.status);
 const profile=await me.json();if(profile.user?.ids?.slug!==config.user)throw Error('Trakt identity mismatch');
 return auth;
}

async function run(){
 const auth=await authenticate();
 const file='archive.json', initial=!existsSync(file);
 if(initial)throw Error('Missing archive.json. Restore the last successful archive from Git history.');
 const archive=JSON.parse(readFileSync(file,'utf8'));
 const queuedItems=await getTracked(auth,'watchlist');
 await fillWatchlistGenres(auth,queuedItems,archive.queue??[]);
 const queue=watchlist(queuedItems);
 const movies=await getTracked(auth,'movies'),shows=await getTracked(auth,'shows');

 const items=[...movies,...shows];
 await fillMissing(auth,items,archive.rows);
 const {rows,pending,changes}=combine(archive.rows,items);
 const minutes=rows.reduce((n,r)=>n+r[1]*(r[2]||1),0);
 console.log('Trakt:',movies.length,'movies and',shows.length,'shows;',rows.length,'combined titles,',minutes,'minutes');

 const stats=rows.length+' watched · '+Math.floor(minutes/60)+'h '+minutes%60+'m · '+queue.length+' on watchlist · '+pending+' pending';
 console.log(stats);
 if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,stats);
 if(initial||changes||JSON.stringify(queue)!==JSON.stringify(archive.queue)){
  writeFileSync(file,JSON.stringify({rows,queue,date:new Date().toISOString()})+'\n')
 }
}

if(process.argv[1]?.endsWith('trakt-sync.mjs'))run().catch(err=>{console.error('Sync failed:',/^(watchlist|movies|shows|Trakt identity|Trakt renewal) [0-9]{3}$|^(Incomplete snapshot|Incomplete progress|Missing Trakt authentication|Missing archive|Missing secret renewal configuration|Secret renewal unavailable|Trakt identity mismatch|Trakt renewal failed)$/.test(err.message)?err.message:'Check Trakt availability and configuration');process.exitCode=1});
