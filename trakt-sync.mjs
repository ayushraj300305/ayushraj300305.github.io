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
 const archive=initial?{rows:watched,queue:[]}:JSON.parse(readFileSync(file,'utf8'));
 const queue=watchlist(await getTracked(auth,'watchlist'));
 const movies=await getTracked(auth,'movies'),shows=await getTracked(auth,'shows');
 if(!movies.length||!shows.some(e=>e.seasons?.length))throw Error('Missing public viewing progress');
 const items=[...movies,...shows];
 await fillMissing(auth,items,archive.rows);
 const {rows,pending,changes}=combine(archive.rows,items);
 const minutes=rows.reduce((n,r)=>n+r[1]*(r[2]||1),0);
 if(rows.length<395||minutes<96221)throw Error('Incomplete import. Keeping previous archive.');
 const stats=rows.length+' watched · '+Math.floor(minutes/60)+'h '+minutes%60+'m · '+queue.length+' on watchlist · '+pending+' pending';
 console.log(stats);
 if(process.env.GITHUB_STEP_SUMMARY)writeFileSync(process.env.GITHUB_STEP_SUMMARY,stats);
 if(initial||changes||JSON.stringify(queue)!==JSON.stringify(archive.queue)){
  writeFileSync(file,JSON.stringify({rows,queue,date:new Date().toISOString()})+'\n')
 }
}
// JustWatch Seen · 22 Dec 2026
// Each row is [title, minutes per film or episode, episode count (0 for films), anime, JustWatch India slug].
// Add another row to update the totals. A blank slug hides the external link.
const watched = [
  ["Sardar Udham",162,0,false,"sardar-udham-singh"],
  ["Project Hail Mary",156,0,false,"project-hail-mary"],
  ["F1",156,0,false,"f1"],
  ["I Saw the Devil",144,0,false,"i-saw-the-devil"],
  ["Nosferatu",133,0,false,"nosferatu-2023"],
  ["Lake Nowhere",51,0,false,"lake-nowhere"],
  ["Satan's Slaves",106,0,false,"satans-slaves"],
  ["Anora",139,0,false,"anora"],
  ["Lucky Baskhar",148,0,false,"lucky-baskhar"],
  ["MaXXXine",104,0,false,"maxxxine"],
  ["When Evil Lurks",99,0,false,"when-evil-lurks"],
  ["Immaculate",89,0,false,"immaculate-2024"],
  ["In a Violent Nature",94,0,false,"in-a-violent-nature"],
  ["MadS",88,0,false,"mads"],
  ["Strange Darling",97,0,false,"strange-darling"],
  ["Alien: Romulus",119,0,false,"alien-romulus"],
  ["Aliens",137,0,false,"aliens"],
  ["Alien",117,0,false,"alien"],
  ["Rockstar",159,0,false,"rockstar"],
  ["Stree 2: Sarkate Ka Aatank",147,0,false,"stree-2"],
  ["Munjya",123,0,false,"munjha"],
  ["Longlegs",101,0,false,"longlegs"],
  ["The Substance",141,0,false,"the-substance"],
  ["Heretic",111,0,false,"heretic"],
  ["The Lighthouse",109,0,false,"the-lighthouse-2019"],
  ["The Blue Lagoon",104,0,false,"the-blue-lagoon"],
  ["Sam Bahadur",150,0,false,"sam-bahadur"],
  ["Kho Gaye Hum Kahan",135,0,false,"kho-gaye-hum-kahan"],
  ["Silenced",125,0,false,"silenced"],
  ["Mr. Harrigan's Phone",105,0,false,"mr-harrigans-phone"],
  ["In the Tall Grass",101,0,false,"in-the-tall-grass"],
  ["1922",102,0,false,"1922"],
  ["Memento",113,0,false,"memento"],
  ["Bhakshak",134,0,false,"bhakshak"],
  ["The Exorcist",132,0,false,"the-exorcist"],
  ["The Nun",97,0,false,"the-nun-2018"],
  ["King Kong",188,0,false,"king-kong"],
  ["Kong: Skull Island",118,0,false,"kong-skull-island"],
  ["Bhaag Milkha Bhaag",186,0,false,"bhaag-milkha-bhaag"],
  ["Yavarum Nalam",137,0,false,"13b-fear-has-a-new-address"],
  ["Orphan",123,0,false,"orphan"],
  ["The Curious Case of Benjamin Button",166,0,false,"the-curious-case-of-benjamin-button"],
  ["All Quiet on the Western Front",147,0,false,"all-quiet-on-the-western-front-2022"],
  ["Monica, O My Darling",129,0,false,"monica-o-my-darling"],
  ["Mad Max: Fury Road",120,0,false,"mad-max-fury-road"],
  ["My Girl",103,0,false,"my-girl"],
  ["Captain America: Civil War",146,0,false,"captain-america-civil-war"],
  ["Iron Man 2",124,0,false,"iron-man-2"],
  ["Captain Marvel",124,0,false,"captain-marvel"],
  ["Doctor Strange",115,0,false,"doctor-strange-2016"],
  ["Thor",115,0,false,"thor"],
  ["Thor: Ragnarok",131,0,false,"thor-ragnarok"],
  ["Thor: Love and Thunder",119,0,false,"thor-love-and-thunder"],
  ["Doctor Strange in the Multiverse of Madness",126,0,false,"doctor-strange-in-the-multiverse-of-madness"],
  ["Eternals",156,0,false,"eternals"],
  ["Shang-Chi and the Legend of the Ten Rings",133,0,false,"shang-chi-and-the-legend-of-the-ten-rings"],
  ["Jungle Cruise",127,0,false,"jungle-cruise"],
  ["Red Notice",117,0,false,"red-notice"],
  ["Enola Holmes 2",131,0,false,"enola-holmes-2"],
  ["Enola Holmes",124,0,false,"enola-holmes"],
  ["Chhota Bheem & Krishna: The Rise of Kirmada",68,0,false,"the-rise-of-kirmada"],
  ["Chhota Bheem and Hanuman",67,0,false,"chhota-bheem-aur-hanuman"],
  ["Krishna - The Birth",72,0,false,"krishna-the-birth"],
  ["Chhota Bheem and the Curse of Damyaan",88,0,false,"chhota-bheem-and-the-curse-of-damyaan"],
  ["Chhota Bheem Aur Krishna",69,0,false,"chhota-bheem-aur-krishna"],
  ["Chhota Bheem Neeli Pahaadi",63,0,false,"chhota-bheem-neeli-pahaadi"],
  ["Mangal Pandey: The Rising",150,0,false,"mangal-pandey-the-rising"],
  ["Raja Hindustani",177,0,false,"raja-hindustani"],
  ["Laal Singh Chaddha",164,0,false,"laal-singh-chaddha"],
  ["Thugs of Hindostan",164,0,false,"thugs-of-hindostan"],
  ["Rang De Basanti",157,0,false,"rang-de-basanti"],
  ["Secret Superstar",150,0,false,"secret-superstar"],
  ["Talaash",149,0,false,"talaash"],
  ["Son of Sardaar",141,0,false,"son-of-sardaar"],
  ["The Lunchbox",104,0,false,"the-lunchbox"],
  ["English Vinglish",134,0,false,"english-vinglish"],
  ["Chillar Party",140,0,false,"chillar-party"],
  ["Tees Maar Khan",137,0,false,"tees-maar-khan"],
  ["Wanted",155,0,false,"wanted-2009"],
  ["Dabangg",130,0,false,"dabangg"],
  ["Prem Ratan Dhan Payo",163,0,false,"prem-ratan-dhan-payo"],
  ["Bajrangi Bhaijaan",159,0,false,"bajrangi-bhaijaan"],
  ["Zero",164,0,false,"zero-2018"],
  ["Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train",117,0,true,"demon-slayer-kimetsu-no-yaiba-the-movie-mugen-train"],
  ["Attack on Titan",99,0,false,"attack-on-titan"],
  ["Talk to Me",94,0,false,"talk-to-me-2022"],
  ["From Up on Poppy Hill",91,0,true,"from-up-on-poppy-hill"],
  ["Ocean Waves",72,0,true,"ocean-waves"],
  ["Ready Player One",140,0,false,"ready-player-one"],
  ["Lucy",89,0,false,"lucy"],
  ["Chronicle",84,0,false,"chronicle"],
  ["1917",119,0,false,"1917"],
  ["Children of the Corn",92,0,false,"children-of-the-corn-1984"],
  ["IT Chapter Two",169,0,false,"it-chapter-two"],
  ["Ford v Ferrari",153,0,false,"ford-v-ferrari"],
  ["The Girl Who Leapt Through Time",98,0,true,"the-girl-who-leapt-through-time"],
  ["5 Centimeters per Second",63,0,true,"5-centimeters-per-second"],
  ["The Garden of Words",46,0,true,"the-garden-of-words"],
  ["I Want to Eat Your Pancreas",108,0,true,"i-want-to-eat-your-pancreas"],
  ["A Silent Voice: The Movie",130,0,true,"a-silent-voice"],
  ["Weathering with You",112,0,true,"weathering-with-you"],
  ["The Wind Rises",126,0,true,"the-wind-rises"],
  ["Kiki's Delivery Service",103,0,true,"kikis-delivery-service"],
  ["Grave of the Fireflies",89,0,true,"grave-of-the-fireflies"],
  ["Your Name.",106,0,true,"your-name"],
  ["I",170,0,false,"i-2015"],
  ["Sonchiriya",145,0,false,"sonchiriya"],
  ["Vikram Vedha",160,0,false,"fighter-2022-0"],
  ["Everything Everywhere All at Once",139,0,false,"everything-everywhere-all-at-once"],
  ["Shubh Mangal Saavdhan",105,0,false,"shubh-mangal-saavdhan"],
  ["Sivaji: The Boss",189,0,false,"sivaji-the-boss"],
  ["Dil Chahta Hai",183,0,false,"dil-chahta-hai"],
  ["Don't Look Up",143,0,false,"dont-look-up"],
  ["Bareilly Ki Barfi",120,0,false,"bareilly-ki-barfi"],
  ["Piku",123,0,false,"piku"],
  ["Neerja",122,0,false,"neerja"],
  ["Tere Naam",132,0,false,"tere-naam"],
  ["Society of the Snow",144,0,false,"society-of-the-snow"],
  ["Chhota Bheem: The Throne of Bali",106,0,false,"chhota-bheem-and-the-throne-of-bali"],
  ["Black Widow",134,0,false,"black-widow"],
  ["The Avengers",144,0,false,"the-avengers"],
  ["Captain America: The First Avenger",124,0,false,"captain-america-the-first-avenger"],
  ["Raazi",138,0,false,"raazi"],
  ["Cars",117,0,false,"cars"],
  ["Wonder Woman",141,0,false,"wonder-woman"],
  ["Ghajini",183,0,false,"ghajini"],
  ["Shamshera",158,0,false,"shamshera"],
  ["Jumanji",104,0,false,"jumanji"],
  ["The Conjuring 2",134,0,false,"the-conjuring-2"],
  ["Goliyon Ki Raasleela Ram-Leela",155,0,false,"goliyon-ki-raasleela-ram-leela"],
  ["The Shining",144,0,false,"the-shining"],
  ["Aladdin",127,0,false,"aladdin-2019"],
  ["Uncharted",116,0,false,"uncharted"],
  ["The Ring",115,0,false,"the-ring"],
  ["Dilwale",158,0,false,"dilwale"],
  ["Sooryavanshi",145,0,false,"sooryavanshi"],
  ["Raman Raghav 2.0",133,0,false,"raman-raghav-2-0"],
  ["Yeh Jawaani Hai Deewani",160,0,false,"yeh-jawaani-hai-deewani"],
  ["Aashiqui 2",132,0,false,"aashiqui-2"],
  ["83",160,0,false,"83"],
  ["Avengers: Age of Ultron",141,0,false,"avengers-age-of-ultron"],
  ["Masaan",109,0,false,"masaan"],
  ["Chak De! India",148,0,false,"chak-de-india"],
  ["Dear Zindagi",151,0,false,"dear-zindagi"],
  ["The Conjuring",112,0,false,"the-conjuring"],
  ["Rab Ne Bana Di Jodi",167,0,false,"rab-ne-bana-di-jodi"],
  ["Jumanji: The Next Level",123,0,false,"jumanji-the-next-level"],
  ["Jab Harry Met Sejal",144,0,false,"jab-harry-met-sejal"],
  ["IT",135,0,false,"it-2017"],
  ["Deadpool",108,0,false,"deadpool"],
  ["Spirited Away",125,0,true,"spirited-away"],
  ["Delhi Belly",102,0,false,"delhi-belly"],
  ["American Pie",95,0,false,"american-pie"],
  ["Baby Driver",113,0,false,"baby-driver"],
  ["Life of Pi",127,0,false,"life-of-pi"],
  ["Pirates of the Caribbean: The Curse of the Black Pearl",143,0,false,"pirates-of-the-caribbean-the-curse-of-the-black-pearl"],
  ["Gangubai Kathiawadi",157,0,false,"gangubai-kathiawadi"],
  ["Fukrey",137,0,false,"fukrey"],
  ["Jumanji: Welcome to the Jungle",119,0,false,"jumanji-welcome-to-the-jungle"],
  ["21 Jump Street",109,0,false,"21-jump-street"],
  ["Spider-Man: Into the Spider-Verse",117,0,false,"spider-man-into-the-spider-verse"],
  ["The Social Network",120,0,false,"the-social-network"],
  ["Lust Stories",120,0,false,"lust-stories"],
  ["Bāhubali 2: The Conclusion",167,0,false,"baahubali-2-the-conclusion"],
  ["The Lion King",118,0,false,"the-lion-king-2019"],
  ["Free Guy",115,0,false,"free-guy"],
  ["Wonder Woman 1984",151,0,false,"wonder-woman-1984"],
  ["Sultan",170,0,false,"sultan"],
  ["The Batman",176,0,false,"the-batman"],
  ["Guardians of the Galaxy Vol. 3",150,0,false,"guardians-of-the-galaxy-vol-3"],
  ["Kabir Singh",172,0,false,"kabir-singh"],
  ["Joker",122,0,false,"joker-2019"],
  ["Sanju",161,0,false,"sanju"],
  ["Titanic",194,0,false,"titanic"],
  ["Spider-Man: No Way Home",148,0,false,"spider-man-no-way-home"],
  ["No Hard Feelings",103,0,false,"no-hard-feelings-2023"],
  ["Good Will Hunting",127,0,false,"good-will-hunting"],
  ["The Boy in the Striped Pyjamas",94,0,false,"the-boy-in-the-striped-pyjamas"],
  ["Superbad",113,0,false,"superbad"],
  ["Top Gun: Maverick",131,0,false,"top-gun-maverick"],
  ["Singham",143,0,false,"singham"],
  ["Brahmāstra Part One: Shiva",168,0,false,"brahmastra"],
  ["Baaghi",134,0,false,"baaghi"],
  ["Dr. No",110,0,false,"dr-no"],
  ["War",152,0,false,"war-2019"],
  ["Enthiran",176,0,false,"enthiran"],
  ["2.0",149,0,false,"2-0"],
  ["Tiger Zinda Hai",160,0,false,"tiger-zinda-hai"],
  ["Ek Tha Tiger",133,0,false,"ek-tha-tiger"],
  ["Chennai Express",141,0,false,"chennai-express"],
  ["Koi... Mil Gaya",165,0,false,"koi-mil-gaya"],
  ["Krrish 3",152,0,false,"krrish-3"],
  ["Ra.One",156,0,false,"ra-one"],
  ["Krrish",174,0,false,"krrish"],
  ["Dhoom 3",171,0,false,"dhoom-3"],
  ["Dhoom",129,0,false,"dhoom"],
  ["Dhoom 2",151,0,false,"dhoom-2"],
  ["Don 2",139,0,false,"don-2"],
  ["What Happened to Monday",123,0,false,"what-happened-to-monday"],
  ["Back to the Future Part II",108,0,false,"back-to-the-future-part-ii"],
  ["Back to the Future",116,0,false,"back-to-the-future"],
  ["Barfi!",151,0,false,"barfi"],
  ["Anand",122,0,false,"anand"],
  ["Om Shanti Om",162,0,false,"om-shanti-om"],
  ["Sholay",162,0,false,"sholay"],
  ["Border",176,0,false,"border-1997"],
  ["Extraction",116,0,false,"extraction-2020"],
  ["Munna Bhai M.B.B.S.",155,0,false,"munna-bhai-m-b-b-s"],
  ["Go Goa Gone",111,0,false,"go-goa-gone"],
  ["Padmaavat",163,0,false,"padmavati"],
  ["Bajirao Mastani",158,0,false,"bajirao-mastani"],
  ["Kesari",151,0,false,"kesrii"],
  ["Uri: The Surgical Strike",138,0,false,"uri-the-surgical-strike"],
  ["Gully Boy",156,0,false,"gully-boy"],
  ["Stree",128,0,false,"stree"],
  ["Bhediya",156,0,false,"bhediya"],
  ["Spider-Man 2",127,0,false,"spider-man-2"],
  ["Spider-Man",121,0,false,"spider-man"],
  ["Spider-Man: Homecoming",133,0,false,"spider-man-homecoming"],
  ["Iron Man",126,0,false,"iron-man"],
  ["Avengers: Infinity War",149,0,false,"avengers-infinity-war"],
  ["Avengers: Endgame",181,0,false,"avengers-endgame"],
  ["Guardians of the Galaxy Vol. 2",137,0,false,"guardians-of-the-galaxy-vol-2"],
  ["Guardians of the Galaxy",121,0,false,"guardians-of-the-galaxy"],
  ["Avatar",162,0,false,"avatar"],
  ["A Nightmare on Elm Street",91,0,false,"a-nightmare-on-elm-street-1984"],
  ["Friday the 13th",95,0,false,"friday-the-13th-1980"],
  ["Scream",112,0,false,"scream"],
  ["Freaky",102,0,false,"freaky"],
  ["Happy Death Day 2U",100,0,false,"happy-death-day-2u"],
  ["Happy Death Day",96,0,false,"happy-death-day"],
  ["Searching",102,0,false,"searching"],
  ["Unlocked",117,0,false,"unlocked-2023"],
  ["The Call",112,0,false,"the-call-2020"],
  ["Fractured",100,0,false,"fractured"],
  ["The Platform",95,0,false,"the-platform"],
  ["Circle",86,0,false,"circle"],
  ["Escape Room",99,0,false,"escape-room"],
  ["Coherence",89,0,false,"coherence"],
  ["Exam",101,0,false,"exam"],
  ["Tumbbad",113,0,false,"tumbbad"],
  ["12th Fail",146,0,false,"12th-fail"],
  ["Curry & Cyanide: The Jolly Joseph Case",95,0,false,"curry-and-cyanide-the-jolly-joseph-case"],
  ["OMG: Oh My God!",125,0,false,"omg-oh-my-god"],
  ["Dilwale Dulhania Le Jayenge",190,0,false,"dilwale-dulhania-le-jayenge"],
  ["Drishyam",163,0,false,"drishyam"],
  ["PK",153,0,false,"pk"],
  ["Andhadhun",139,0,false,"andhadhun"],
  ["Ludo",150,0,false,"ludo-2020"],
  ["Batman v Superman: Dawn of Justice",151,0,false,"batman-v-superman-dawn-of-justice"],
  ["Man of Steel",137,0,false,"man-of-steel"],
  ["Zack Snyder's Justice League",242,0,false,"zack-snyders-justice-league"],
  ["Pushpa: The Rise",179,0,false,"pushpa"],
  ["El Camino: A Breaking Bad Movie",123,0,false,"el-camino-a-breaking-bad-movie"],
  ["Last Night in Soho",116,0,false,"last-night-in-soho"],
  ["Chhota Bheem aur Krishna: Pataliputra - City of the Dead",65,0,false,"chhota-bheem-and-krishna-pataliputra-city-of-the-dead"],
  ["The Revenant",157,0,false,"the-revenant"],
  ["Into the Wild",148,0,false,"into-the-wild"],
  ["Donnie Darko",113,0,false,"donnie-darko"],
  ["American Psycho",102,0,false,"american-psycho"],
  ["Taxi Driver",113,0,false,"taxi-driver-1976"],
  ["The Departed",151,0,false,"the-departed"],
  ["The Wolf of Wall Street",180,0,false,"the-wolf-of-wall-street"],
  ["Catch Me If You Can",141,0,false,"catch-me-if-you-can"],
  ["The Shawshank Redemption",143,0,false,"the-shawshank-redemption"],
  ["The Truman Show",103,0,false,"the-truman-show"],
  ["Memories of Murder",131,0,false,"memories-of-murder"],
  ["Oldboy",120,0,false,"oldboy-2003"],
  ["Battle Royale",113,0,false,"battle-royale"],
  ["Train to Busan",118,0,false,"train-to-busan"],
  ["Old",108,0,false,"old"],
  ["127 Hours",94,0,false,"127-hours"],
  ["Fall",107,0,false,"fall-2022"],
  ["The Shallows",87,0,false,"the-shallows"],
  ["E.T. the Extra-Terrestrial",115,0,false,"e-t-the-extra-terrestrial"],
  ["Jaws",124,0,false,"jaws"],
  ["Gone Girl",149,0,false,"gone-girl"],
  ["Prisoners",148,0,false,"prisoners"],
  ["Nightcrawler",117,0,false,"nightcrawler"],
  ["Drive",100,0,false,"drive"],
  ["The Martian",142,0,false,"the-martian"],
  ["The Dark Knight Rises",164,0,false,"the-dark-knight-rises"],
  ["Batman Begins",140,0,false,"batman-begins"],
  ["The Prestige",130,0,false,"the-prestige"],
  ["Dunkirk",107,0,false,"dunkirk"],
  ["Interstellar",169,0,false,"interstellar"],
  ["The Dark Knight",152,0,false,"the-dark-knight"],
  ["Inception",148,0,false,"inception"],
  ["Shutter Island",138,0,false,"shutter-island"],
  ["Zodiac",157,0,false,"zodiac"],
  ["Fight Club",139,0,false,"fight-club"],
  ["Pulp Fiction",154,0,false,"pulp-fiction"],
  ["Inglourious Basterds",153,0,false,"inglourious-basterds"],
  ["Gangs of Wasseypur - Part 1",160,0,false,"gangs-of-wasseypur"],
  ["Eega",145,0,false,"eega"],
  ["Bāhubali: The Beginning",158,0,false,"baahubali-the-beginning"],
  ["Lagaan: Once Upon a Time in India",224,0,false,"lagaan-once-upon-a-time-in-india"],
  ["Like Stars on Earth",162,0,false,"taare-zameen-par"],
  ["Dangal",161,0,false,"dangal"],
  ["3 Idiots",162,0,false,"3-idiots"],
  ["Kung Fu Hustle",99,0,false,"kung-fu-hustle"],
  ["Shaolin Soccer",113,0,false,"shaolin-soccer"],
  ["Sisu",91,0,false,"sisu-2023"],
  ["Jujutsu Kaisen 0",105,0,true,"jujutsu-kaisen-0-the-movie"],
  ["Dream Girl 2",134,0,false,"dream-girl-2"],
  ["OMG 2",155,0,false,"omg-2"],
  ["Beast",93,0,false,"beast"],
  ["Harry Potter 20th Anniversary: Return to Hogwarts",103,0,false,"harry-potter-20th-anniversary-return-to-hogwarts"],
  ["Fantastic Beasts and Where to Find Them",140,0,false,"fantastic-beasts-and-where-to-find-them"],
  ["Harry Potter and the Deathly Hallows: Part 2",130,0,false,"harry-potter-and-the-deathly-hallows-part-2"],
  ["Harry Potter and the Deathly Hallows: Part 1",146,0,false,"harry-potter-and-the-deathly-hallows-part-1"],
  ["Harry Potter and the Half-Blood Prince",153,0,false,"harry-potter-and-the-half-blood-prince"],
  ["Harry Potter and the Order of the Phoenix",138,0,false,"harry-potter-and-the-order-of-the-phoenix"],
  ["Harry Potter and the Goblet of Fire",158,0,false,"harry-potter-and-the-goblet-of-fire"],
  ["Harry Potter and the Prisoner of Azkaban",142,0,false,"harry-potter-and-the-prisoner-of-azkaban"],
  ["Harry Potter and the Chamber of Secrets",161,0,false,"harry-potter-and-the-chamber-of-secrets"],
  ["Harry Potter and the Philosopher's Stone",152,0,false,"harry-potter-and-the-philosophers-stone"],
  ["Leave the World Behind",140,0,false,"leave-the-world-behind-2023"],
  ["It Follows",101,0,false,"it-follows"],
  ["The Witch",90,0,false,"the-witch"],
  ["Hereditary",128,0,false,"hereditary"],
  ["Barbarian",103,0,false,"barbarian"],
  ["X",105,0,false,"x"],
  ["Pearl",102,0,false,"pearl-2022"],
  ["The Nun II",110,0,false,"the-nun-ii"],
  ["Evil Dead II",84,0,false,"evil-dead-ii"],
  ["The Evil Dead",85,0,false,"the-evil-dead"],
  ["M3GAN",102,0,false,"m3gan"],
  ["Smile",115,0,false,"smile-2022-0"],
  ["The Black Phone",99,0,false,"the-black-phone"],
  ["Nope",130,0,false,"nope"],
  ["Us",120,0,false,"us"],
  ["Get Out",104,0,false,"get-out"],
  ["A Quiet Place",91,0,false,"a-quiet-place"],
  ["RRR",187,0,false,"roudram-ranam-rudhiram"],
  ["Pathaan",146,0,false,"pathaan"],
  ["Jawan",169,0,false,"jawan"],
  ["Animal",201,0,false,"animal-2022"],
  ["Euphoria",61,24,false,"euphoria"],
  ["Glory",53,7,false,"glory"],
  ["Raakh",41,8,false,"raakh"],
  ["Black Warrant",44,7,false,"black-warrant"],
  ["Dark",56,26,false,"dark"],
  ["Adolescence",57,4,false,"adolescence-2025"],
  ["Flowers of Evil",23,13,true,"flowers-of-evil"],
  ["House of Ninjas",53,8,false,"house-of-ninjas"],
  ["1899",53,8,false,"1899"],
  ["Guillermo del Toro's Cabinet of Curiosities",56,8,false,"guillermo-del-toros-cabinet-of-curiosities"],
  ["The Haunting of Hill House",58,10,false,"the-haunting-of-hill-house"],
  ["The Bequeathed",47,6,false,"the-bequeathed"],
  ["Locke & Key",46,28,false,"locke-and-key"],
  ["Don't F**k with Cats: Hunting an Internet Killer",62,3,false,"dont-f-k-with-cats-hunting-an-internet-killer"],
  ["House of Secrets: The Burari Deaths",45,3,false,"house-of-secrets-the-burari-deaths"],
  ["Satyamev Jayate",68,24,false,"satyamev-jayate"],
  ["Dragon Ball",24,153,true,"dragon-ball"],
  ["Death's Game",52,8,false,"deaths-game"],
  ["Dahaad",54,8,false,"roar-2023"],
  ["World War II: From the Frontlines",48,6,false,"world-war-ii-from-the-frontlines"],
  ["Sex Education",54,32,false,"sex-education"],
  ["I Cannot Reach You",20,8,false,"jun-nihajie-kanai"],
  ["Breaking Bad",47,62,false,"breaking-bad"],
  ["Chernobyl",65,5,false,"chernobyl"],
  ["Shingeki no Kyojin",25,89,true,"attack-on-titan"],
  ["Death Note",24,37,true,"death-note"],
  ["Naruto: Shippûden",22,500,true,"naruto-shippuden"],
  ["Naruto",24,220,true,"naruto"],
  ["Kaala Paani",61,7,false,"kaala-paani"],
  ["The Railway Men - The Untold Story of Bhopal 1984",59,4,false,"the-railway-men-the-untold-story-of-bhopal-1984"],
];

run().catch(err=>{console.error('Sync failed:',/^(watchlist|movies|shows) [0-9]{3}$|^(Incomplete import|Missing public|Missing Trakt)/.test(err.message)?err.message:'Check Trakt availability and configuration');process.exitCode=1});
