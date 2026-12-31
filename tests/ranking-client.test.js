import test from 'node:test';
import assert from 'node:assert/strict';
import {RankingReader, RANKING_URL, rankingSessionState} from '../src/ranking-client.js';

function html(from, count, next) {
 return `<ul class="pumbilitySt">${Array.from({length:count},(_,index)=>{
  const rank=from+index;
  return `<li style="display:none"><div class="num"><i class="tt">${rank}</i></div><div class="profile_name pl0">P${rank}</div><div class="profile_name st1">#${String(rank%10000).padStart(4,'0')}</div><div class="score"><i class="tt">${20000-rank}.50</i></div></li>`;
 }).join('')}</ul>${next?`<div class="board_paging"><a rel="next" href="?page=${next}">next</a></div>`:''}`;
}
function fixture(pages,{login=false}={}) {
 let url='about:blank',active=0,closed=false;
 const page={
  async goto(target){url=login?'https://www.piugame.com/login.php':target;active=Number(new URL(target).searchParams.get('page')??1);return{ok:()=>true};},
  url:()=>url,async content(){return pages[active];},
 };
 const browser={async context(){return{async route(){},async newPage(){return page;},async storageState(){return{cookies:[],origins:[]};},async close(){closed=true;}};},async close(){}};
 return{reader:new RankingReader({}, {browser}),closed:()=>closed};
}
test('ranking reader follows numeric pages and captures exactly the first 10000 rows',async()=>{
 const pages={};
 for(let page=1;page<=10;page++){
  pages[page]=html((page-1)*1000+1,page===10?1001:1000,page+1);
 }
 pages[1]=pages[1].replace('rel="next"','');
 const f=fixture(pages);
 const data=await f.reader.fetch({});
 assert.equal(data.entries.length,10000);
 assert.equal(data.entries.at(-1).worldRank,10000);
 assert.equal(data.audit.count,10000);
 assert.ok(data.capturedAt);
 assert.equal(f.closed(),true);
});
test('a truncated leaderboard cannot be accepted as a complete capture',async()=>{
 for(const size of [1000,9999]){
  const f=fixture({1:html(1,size)});
  await assert.rejects(f.reader.fetch({}),{code:'RANK_INCOMPLETE'});
  assert.equal(f.closed(),true);
 }
});
test('keepAlive detects HTTP 200 login redirect pages as RANK_AUTH',async()=>{
 const page={
  async goto(){return{ok:()=>true};},
  async evaluate(){return{ok:true,url:'https://www.piugame.com/leaderboard/pumbility_ranking.php?t=&page=1',text:'<script>alert("Please try again after logging in.");document.location.replace("/login.php");</script><form id="login_fs"><input name="mb_password"></form>'};},
 };
 const browser={async context(){return{async newPage(){return page;},async storageState(){return{cookies:[],origins:[]};},async close(){}};},async close(){}};
 const reader=new RankingReader({},{browser});
 await assert.rejects(reader.keepAlive({}),{code:'RANK_AUTH'});
});
test('incomplete pages, repeated cross-page identities, and login redirects never produce a snapshot',async()=>{
 const incomplete=fixture({1:html(1,999)});
 await assert.rejects(incomplete.reader.fetch({}),{code:'RANK_INCOMPLETE'});assert.equal(incomplete.closed(),true);
 const repeated=fixture({1:html(1,600,2),2:html(590,411)});
 await assert.rejects(repeated.reader.fetch({}),{code:'RANK_INCOMPLETE'});assert.equal(repeated.closed(),true);
 const expired=fixture({}, {login:true});
 await assert.rejects(expired.reader.fetch({}),{code:'RANK_AUTH'});assert.equal(expired.closed(),true);
});
test('ranking session persistence is restricted to explicitly allowed PIU/AM-PASS domains',()=>{
 const data=rankingSessionState({cookies:[{domain:'.piugame.com'},{domain:'api.am-pass.net'},{domain:'piugame.com.evil.test'}],
  origins:[{origin:'https://www.piugame.com'},{origin:'https://api.am-pass.net'},{origin:'http://www.piugame.com'}]});
 assert.equal(data.cookies.length,2);assert.equal(data.origins.length,2);
 assert.match(RANKING_URL,/^https:\/\/www\.piugame\.com\/leaderboard\//);
});
