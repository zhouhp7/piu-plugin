import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Vault} from '../src/vault.js';
import {parseGameIds} from '../src/parser.js';
import { createService } from '../src/service.js';
import { PiuError } from '../src/errors.js';
import { accountBindings } from '../src/account-bindings.js';

function gate() {
  let release, started;
  return {waiting: new Promise(resolve => { release = resolve; }), ready: new Promise(resolve => { started = resolve; }),
    release: () => release(), start: () => started()};
}
const state = label => ({cookies: [{name: 'sid', domain: '.piugame.com', path: '/', value: label}], origins: []});
const ids = [{id: 'bound', uid: 'uid1', playerName: 'ZANTING#9403', gameId: 'ZANTING', tag: '#9403', selected: true, pumbility: 17841.83, recordCount: 50}];
const loginProfile = {playerName: 'ZANTING#9403', gameIds: ids};
const otherIds = [...ids, {id:'other', playerName:'OTHER#1111', gameId:'OTHER', tag:'#1111', selected:false, pumbility:100, recordCount:1}];
const firstState = saved => accountBindings(saved).accounts[0].state;
async function fixture(t, overrides = {}) {
  const cachedIds = overrides.cachedIds ?? ids;
  const boundProfile = {...loginProfile, gameIds:cachedIds};
  const records = overrides.records ?? new Map([['owner', {version:2, accounts:[{id:'primary', state:state('old'), savedAt:Date.now(), profilesUpdatedAt:Date.now(), gameIds:structuredClone(cachedIds)}]}]]);
  const calls = {fetch: [], recent: [], data: [], ids: 0, saves: [], deletes: [], imports: [], closes: 0, revokes: []};
  let callbacks;
  const vault = {
    async load(key) { return structuredClone(records.get(key) ?? null); },
    async save(key, value) { calls.saves.push(key); records.set(key, structuredClone(value)); },
    async delete(key) { calls.deletes.push(key); records.delete(key); },
    async loadById(id) { return structuredClone(records.get(id) ?? null); },
    async saveById(id, value) { calls.saves.push(id); records.set(id, structuredClone(value)); },
    async deleteById(id) { calls.deletes.push(id); records.delete(id); },
    async list() { return Array.from(records.keys()); },
  };
  const service = await createService({dataDir: '/unused', cacheMs: 120000, maxFetches: 3, sessionMaxAgeMs: overrides.sessionMaxAgeMs ?? 86400000}, {
    vault: overrides.vault ?? vault, browser: {async close() {}, async context(saved) {
      calls.imports.push(saved);
      if (overrides.onContext) await overrides.onContext();
      return {async newPage() { return {saved}; }, async storageState() { return overrides.importedState ?? saved; }, async close() { calls.closes++; }};
    }},
    readProfile: async (page, options) => {
      assert.equal(options.paginate, false);
      const profile = overrides.onValidate ? await overrides.onValidate(page) : boundProfile;
      return profile ? {...profile, gameIds: profile.gameIds ?? cachedIds} : profile;
    },
    createBridge: async options => { callbacks = {...options, saveSession: (key, saved, profile = boundProfile) => options.saveSession(key, saved, profile)}; return {async createTicket() {
      if (overrides.onTicket) await overrides.onTicket();
      return {url: 'http://localhost/login', expiresAt: overrides.ticketExpiresAt ?? Date.now() + 300000};
    }, async revoke(key) { calls.revokes.push(key); }, async close() {}}; },
    fetchProfile: async (_browser, saved, {gameId}) => {
      calls.fetch.push(gameId);
      if (overrides.onFetch) {
        const custom = await overrides.onFetch(gameId, saved);
        if (custom) return custom;
      }
      return {profile: {label: `${saved.cookies[0].value}:${gameId || 'current'}`}, images: new Map(), state: saved};
    },
    fetchRecent: async (_browser, saved, {gameId}) => {
      calls.recent.push(gameId);
      if (overrides.onRecent) await overrides.onRecent(gameId);
      return {profile: {kind:'recent',label:`${saved.cookies[0].value}:${gameId || 'current'}`}, images:new Map(), state:saved};
    },
    fetchPlayData: async (_browser,saved,{gameId}) => {
      calls.data.push(gameId);
      if(overrides.onData)await overrides.onData(gameId);
      return {profile:{label:`${saved.cookies[0].value}:${gameId||'current'}`},images:new Map(),state:saved};
    },
    fetchGameIds: async (_browser, saved) => {
      calls.ids++;
      const custom = overrides.onIds ? await overrides.onIds(saved) : null;
      return {gameIds: custom ?? cachedIds, state: saved};
    },
    renderBest50: async profile => Buffer.from(profile.label),
    renderRecent: async profile => Buffer.from(`recent:${profile.label}`),
    renderPlayData: async profile => Buffer.from(`data:${profile.label}`),
  });
  t.after(() => service.close());
  return {service, records, calls, callbacks};
}

test('default b50 and equivalent cached selectors use one full-ID fetch and image cache', async t => {
  const f = await fixture(t);
  const first = await f.service.best50('owner');
  assert.equal(first.toString(), 'old:ZANTING#9403');
  for (const input of ['', '  ZANTING   #9403 ', 'ZANTING', '#9403', '1']) {
    assert.strictEqual(await f.service.best50('owner', input), first);
  }
  for (const input of ['0', '01', 'NAME##1234', '__first__']) {
    await assert.rejects(f.service.best50('owner', input), {code: 'GAME_ID_FORMAT'});
  }
  for (const input of ['9403', 'uid1', 'uid2', 'FOREIGN#1234']) {
    await assert.rejects(f.service.best50('owner', input), {code: 'GAME_ID_NOT_FOUND'});
  }
  assert.strictEqual(await f.service.best50('owner'), first);
  assert.deepEqual(f.calls.fetch, ['ZANTING#9403']);
  assert.equal(f.calls.ids, 0);
  await assert.rejects(f.service.best50('another', 'ZANTING#9403'), {code: 'AUTH_REQUIRED'});
});

test('recent shares equivalent profile selectors, keeps its own cache and requires a bound session', async t => {
  const f = await fixture(t);
  const best = await f.service.best50('owner');
  const recent = await f.service.recent('owner');
  assert.equal(recent.toString(), 'recent:old:ZANTING#9403');
  for (const selector of ['', '1', 'ZANTING', '#9403', 'ZANTING#9403']) {
    assert.strictEqual(await f.service.recent('owner',selector), recent);
  }
  assert.strictEqual(await f.service.best50('owner'), best);
  assert.deepEqual(f.calls.recent, ['ZANTING#9403']);
  await assert.rejects(f.service.recent('owner','uid1'), {code:'GAME_ID_NOT_FOUND'});
  await assert.rejects(f.service.recent('another'), {code:'AUTH_REQUIRED'});
  await f.service.unbind('owner');
  await assert.rejects(f.service.recent('owner'), {code:'AUTH_REQUIRED'});
});

test('Play Data requires a bound session and retains a separate cache for the resolved profile',async t=>{
  const f=await fixture(t);
  const best=await f.service.best50('owner'),recent=await f.service.recent('owner'),data=await f.service.data('owner');
  assert.equal(data.toString(),'data:old:ZANTING#9403');
  for (const selector of ['', '1', '#9403', 'ZANTING', 'ZANTING#9403']) {
    assert.strictEqual(await f.service.data('owner',selector),data);
  }
  assert.strictEqual(await f.service.best50('owner'),best);
  assert.strictEqual(await f.service.recent('owner'),recent);
  assert.deepEqual(f.calls.data,['ZANTING#9403']);
  await assert.rejects(f.service.data('other'),{code:'AUTH_REQUIRED'});
  await assert.rejects(f.service.data('owner','#123'),{code:'GAME_ID_FORMAT'});
  await f.service.unbind('owner');
  await assert.rejects(f.service.data('owner'),{code:'AUTH_REQUIRED'});
});

test('Play Data locks account switching against B50, recent and listing',async t=>{
  const blocked=gate();
  const f=await fixture(t,{onData:async()=>{blocked.start();await blocked.waiting;}});
  const data=f.service.data('owner');await blocked.ready;
  const same=f.service.data('owner');
  await assert.rejects(f.service.best50('owner'),{code:'BUSY'});
  await assert.rejects(f.service.recent('owner'),{code:'BUSY'});
  await assert.rejects(f.service.gameIds('owner'),{code:'BUSY'});
  await assert.rejects(f.service.refresh('owner'),{code:'BUSY'});
  await assert.rejects(f.service.setDefault('owner','1'),{code:'BUSY'});
  blocked.release();
  const [left,right]=await Promise.all([data,same]);
  assert.strictEqual(left,right);
});

test('recent locks other profile and image queries while equivalent selectors share the in-flight task', async t => {
  const blocked = gate();
  const f = await fixture(t, {cachedIds:otherIds, onRecent:async()=>{blocked.start();await blocked.waiting;}});
  await f.service.best50('owner');
  const recent = f.service.recent('owner');
  await blocked.ready;
  const same = f.service.recent('owner','#9403');
  await assert.rejects(f.service.best50('owner'), {code:'BUSY'});
  await assert.rejects(f.service.gameIds('owner'), {code:'BUSY'});
  await assert.rejects(f.service.recent('owner','OTHER#1111'), {code:'BUSY'});
  blocked.release();
  const [left,right] = await Promise.all([recent,same]);
  assert.strictEqual(left,right);
  assert.deepEqual(f.calls.recent,['ZANTING#9403']);
});

test('default and explicit b50 selectors share an in-flight resolved-profile request', async t => {
  const blocked = gate();
  const f = await fixture(t, {onFetch:async selector=>{
    assert.equal(selector,'ZANTING#9403');blocked.start();await blocked.waiting;
  }});
  const first = f.service.best50('owner');
  await blocked.ready;
  const same = f.service.best50('owner','1');
  const named = f.service.best50('owner','ZANTING#9403');
  blocked.release();
  const [left,right,third] = await Promise.all([first,same,named]);
  assert.strictEqual(left,right);assert.strictEqual(left,third);
  assert.deepEqual(f.calls.fetch,['ZANTING#9403']);
});

test('same image query reuses a task while another selector, cached card, or listing is busy', async t => {
  const blocked = gate();
  const f = await fixture(t, {cachedIds:otherIds, onFetch: async selector => { if (selector === 'ZANTING#9403') { blocked.start(); await blocked.waiting; } }});
  await f.service.best50('owner', 'OTHER#1111');
  const first = f.service.best50('owner', 'ZANTING#9403');
  await blocked.ready;
  const same = f.service.best50('owner', 'ZANTING#9403');
  await assert.rejects(f.service.best50('owner', 'OTHER#1111'), {code: 'BUSY'});
  await assert.rejects(f.service.gameIds('owner'), {code: 'BUSY'});
  await assert.rejects(f.service.login('owner'), {code: 'BUSY'});
  blocked.release();
  const [left, right] = await Promise.all([first, same]);
  assert.strictEqual(left, right);
  assert.deepEqual(f.calls.fetch, ['OTHER#1111', 'ZANTING#9403']);
});

test('explicit refresh shares the account lock and returns data that later local lists independently clone', async t => {
  const blocked = gate();
  const f = await fixture(t,{onIds:async()=>{blocked.start();await blocked.waiting;}});
  const first = f.service.refresh('owner');
  await blocked.ready;
  const same = f.service.refresh('owner');
  const joiningList = f.service.gameIds('owner');
  await assert.rejects(f.service.best50('owner','ZANTING#9403'),{code:'BUSY'});
  await assert.rejects(f.service.setDefault('owner','1'),{code:'BUSY'});
  blocked.release();
  const [left,right,joined] = await Promise.all([first,same,joiningList]);
  assert.equal(left[0].pumbility,17841.83);assert.equal(left[0].uid,'uid1');
  assert.deepEqual(left,right);assert.deepEqual(left,joined);
  left[0].playerName='modified';
  const local=await f.service.gameIds('owner');
  assert.equal(local[0].playerName,'ZANTING#9403');
  local[0].playerName='also modified';
  assert.equal((await f.service.gameIds('owner'))[0].playerName,'ZANTING#9403');
  assert.equal(f.calls.ids,1);
});

test('local list preserves every picture cache and only explicit refresh invalidates it', async t => {
  const f=await fixture(t);
  const best=await f.service.best50('owner');
  const recent=await f.service.recent('owner');
  const data=await f.service.data('owner');
  await f.service.gameIds('owner');
  assert.strictEqual(await f.service.best50('owner','ZANTING#9403'),best);
  assert.strictEqual(await f.service.recent('owner','#9403'),recent);
  assert.strictEqual(await f.service.data('owner','1'),data);
  assert.equal(f.calls.ids,0);
  await f.service.refresh('owner');
  assert.notStrictEqual(await f.service.best50('owner'),best);
  assert.notStrictEqual(await f.service.recent('owner'),recent);
  assert.notStrictEqual(await f.service.data('owner'),data);
  assert.deepEqual(f.calls.fetch,['ZANTING#9403','ZANTING#9403']);
  assert.equal(f.calls.ids,1);
});

test('unbind waits for in-flight fetch then removes persisted profiles and every picture cache', async t => {
  const blocked = gate();
  const f = await fixture(t, {cachedIds:otherIds, onFetch: async selector => { if (selector === 'ZANTING#9403') { blocked.start(); await blocked.waiting; } }});
  await f.service.best50('owner', 'OTHER#1111');
  await f.service.gameIds('owner');
  const fetching = f.service.best50('owner', 'ZANTING#9403');
  await blocked.ready;
  const unbind = f.service.unbind('owner');
  await assert.rejects(f.service.best50('owner', 'OTHER#1111'), {code: 'BUSY'});
  await assert.rejects(f.service.gameIds('owner'), {code: 'BUSY'});
  assert.equal(f.calls.deletes.length, 0);
  blocked.release();
  await fetching;
  await unbind;
  assert.equal(f.records.has('owner'), false);
  await assert.rejects(f.service.best50('owner', 'OTHER#1111'), {code: 'AUTH_REQUIRED'});
  await assert.rejects(f.service.gameIds('owner'), {code: 'AUTH_REQUIRED'});
});

test('rebind waits for pending fetch and refreshes the local profile metadata and image caches', async t => {
  const blocked = gate();
  const f = await fixture(t, {cachedIds:otherIds, onFetch: async selector => { if (selector === 'ZANTING#9403') { blocked.start(); await blocked.waiting; } }});
  await f.service.best50('owner', 'OTHER#1111');
  await f.service.gameIds('owner');
  const fetching = f.service.best50('owner', 'ZANTING#9403');
  await blocked.ready;
  const rebinding = f.callbacks.saveSession('owner', state('new'));
  await assert.rejects(f.service.gameIds('owner'), {code: 'BUSY'});
  blocked.release();
  await fetching;
  await rebinding;
  assert.equal((await f.service.best50('owner', 'OTHER#1111')).toString(), 'new:OTHER#1111');
  await f.service.gameIds('owner');
  assert.equal(f.calls.ids, 0);
  assert.equal((await f.service.best50('owner', 'ZANTING#9403')).toString(), 'new:ZANTING#9403');
});

test('explicit ranking login receives full state only once after normal user state is saved', async t => {
  const f = await fixture(t);
  const fullState = {cookies: [...state('ranking').cookies, {name:'sso', domain:'api.am-pass.net', path:'/', value:'sso-state'}], origins: []};
  const received = [];
  await f.service.login('owner', {onBoundSession: async value => {
    assert.equal(firstState(f.records.get('owner')).cookies.length, 1);
    received.push(value);
  }});
  await f.callbacks.saveSession('owner', fullState);
  await f.callbacks.saveSession('owner', fullState);
  assert.equal(received.length, 1);
  assert.strictEqual(received[0], fullState);
  assert.equal(firstState(f.records.get('owner')).cookies.some(cookie => cookie.domain === 'api.am-pass.net'), false);
});

test('ordinary replacement login and unbind revoke pending global-ranking authorization', async t => {
  const f = await fixture(t);
  let authorized = 0;
  await f.service.login('owner', {onBoundSession: async () => {authorized++;}});
  await f.service.login('owner');
  await f.callbacks.saveSession('owner', state('normal'));
  assert.equal(authorized, 0);
  await f.service.login('owner', {onBoundSession: async () => {authorized++;}});
  await f.service.unbind('owner');
  await f.service.login('owner');
  await f.callbacks.saveSession('owner', state('normal-again'));
  assert.equal(authorized, 0);
});

test('failed ranking persistence remains retryable, while expired authorization cannot save a global session', async t => {
  const f = await fixture(t);
  let attempts = 0;
  await f.service.login('owner', {onBoundSession: async () => {
    attempts++;
    if (attempts === 1) throw new Error('temporary ranking storage failure');
  }});
  await assert.rejects(f.callbacks.saveSession('owner', state('new')), /temporary ranking storage failure/);
  await f.callbacks.saveSession('owner', state('new'));
  await f.callbacks.saveSession('owner', state('new'));
  assert.equal(attempts, 2);
  const expired = await fixture(t, {ticketExpiresAt: Date.now() - 1000});
  await expired.service.login('owner', {onBoundSession: async () => {attempts++;}});
  await expired.callbacks.saveSession('owner', state('late'));
  assert.equal(attempts, 2);
});

test('Cookie import verifies first, saves refreshed PIU state, clears caches and drops pending ranking authorization', async t => {
  const refreshed = {cookies: [...state('refreshed').cookies, {name: 'sso', value: 'foreign', domain: 'api.am-pass.net', path: '/'}], origins: []};
  const f = await fixture(t, {importedState: refreshed, onValidate: async page => {
    assert.equal(page.saved.cookies[0].value, 'submitted');
    assert.equal(firstState(f.records.get('owner')).cookies[0].value, 'old');
    return loginProfile;
  }});
  const cached = await f.service.best50('owner');
  await f.service.gameIds('owner');
  let authorized = 0;
  await f.service.login('owner', {onBoundSession: async () => { authorized++; }});
  const profile = await f.service.importCookies('owner', 'sid=submitted');
  assert.equal(profile.playerName, loginProfile.playerName);
  assert.equal(firstState(f.records.get('owner')).cookies[0].value, 'refreshed');
  assert.equal(firstState(f.records.get('owner')).cookies.length, 1);
  assert.deepEqual(f.calls.revokes, ['owner']);
  assert.equal(f.calls.closes, 1);
  assert.equal(authorized, 0);
  assert.notStrictEqual(await f.service.best50('owner'), cached);
  await f.service.gameIds('owner');
  assert.equal(f.calls.ids, 0);
  await f.callbacks.saveSession('owner', state('later'));
  assert.equal(authorized, 0);
});

test('invalid or rejected Cookie imports preserve the existing session and cache, and hide browser credentials', async t => {
  for (const onValidate of [async () => { throw new PiuError('AUTH_REQUIRED', 'login failed'); }, async () => { throw new Error('sid=secret-never-echo'); }]) {
    const f = await fixture(t, {onValidate});
    const cached = await f.service.best50('owner');
    const priorSaves = f.calls.saves.length;
    await assert.rejects(f.service.importCookies('owner', 'sid=secret-never-echo'), error => !error.message.includes('secret-never-echo'));
    assert.equal(firstState(f.records.get('owner')).cookies[0].value, 'old');
    assert.equal(f.calls.saves.length, priorSaves);
    assert.strictEqual(await f.service.best50('owner'), cached);
    assert.equal(f.calls.closes, 1);
    await assert.rejects(f.service.importCookies('owner', 'bad'), {code: 'COOKIE_FORMAT'});
    assert.equal(f.calls.imports.length, 1);
  }
});

test('Cookie validation holds account and fetch limits while unbind waits and cannot resurrect the session', async t => {
  const blocked = gate();
  const f = await fixture(t, {onValidate: async () => { blocked.start(); await blocked.waiting; return loginProfile; }});
  const importing = f.service.importCookies('owner', 'sid=submitted');
  await blocked.ready;
  for (const task of [f.service.best50('owner'), f.service.recent('owner'), f.service.data('owner'), f.service.gameIds('owner'), f.service.refresh('owner'), f.service.setDefault('owner','1'), f.service.login('owner'), f.service.importCookies('owner', 'sid=other')]) {
    await assert.rejects(task, {code: 'BUSY'});
  }
  const unbinding = f.service.unbind('owner');
  assert.equal(f.calls.deletes.length, 0);
  blocked.release();
  await Promise.all([importing, unbinding]);
  assert.equal(f.records.has('owner'), false);
  await assert.rejects(f.service.best50('owner'), {code: 'AUTH_REQUIRED'});
});

test('Cookie imports reject an active query or ticket reservation and recover after completion', async t => {
  const querying = gate();
  const f = await fixture(t, {onFetch: async () => { querying.start(); await querying.waiting; }});
  const query = f.service.best50('owner');
  await querying.ready;
  await assert.rejects(f.service.importCookies('owner', 'sid=submitted'), {code: 'BUSY'});
  querying.release();
  await query;
  await f.service.importCookies('owner', 'sid=submitted');
  const ticketing = gate();
  const g = await fixture(t, {onTicket: async () => { ticketing.start(); await ticketing.waiting; }});
  const login = g.service.login('owner');
  await ticketing.ready;
  await assert.rejects(g.service.importCookies('owner', 'sid=submitted'), {code: 'BUSY'});
  ticketing.release();
  await login;
  await g.service.importCookies('owner', 'sid=submitted');
});

test('Cookie validations share the global fetch limit and release it after failures', async t => {
  const blocked = gate();
  let validations = 0;
  const f = await fixture(t, {onValidate: async () => {
    if (++validations === 3) blocked.start();
    await blocked.waiting;
    throw new PiuError('AUTH_REQUIRED', 'expired');
  }});
  const attempts = ['a', 'b', 'c'].map(user => assert.rejects(f.service.importCookies(user, 'sid=submitted'), {code: 'AUTH_REQUIRED'}));
  await blocked.ready;
  await assert.rejects(f.service.importCookies('d', 'sid=submitted'), {code: 'BUSY'});
  blocked.release();
  await Promise.all(attempts);
  await assert.rejects(f.service.importCookies('d', 'sid=submitted'), {code: 'AUTH_REQUIRED'});
  assert.equal(f.calls.closes, 4);
});

const secondIds = [{id:'other-bound', uid:'uid1', playerName:'SECOND#2222', gameId:'SECOND', tag:'#2222', selected:true, pumbility:1234, recordCount:2}];
const secondProfile = {playerName:'SECOND#2222', gameIds:secondIds};
const accountIds = saved => saved.cookies[0].value.startsWith('second') ? secondIds : ids;

test('QR binding adds another cached account and merges every profile without fetching other accounts', async t => {
  const f = await fixture(t, {onIds:accountIds});
  await f.callbacks.saveSession('owner', state('second'), secondProfile);
  const saved = f.records.get('owner');
  assert.equal(saved.version, 2);
  assert.equal(saved.accounts.length, 2);
  assert.equal(saved.accounts[0].state.cookies[0].value, 'old');
  const merged = await f.service.gameIds('owner');
  assert.deepEqual(merged.map(row => [row.playerName,row.account]), [['ZANTING#9403',1],['SECOND#2222',2]]);
  assert.equal((await f.service.best50('owner')).toString(), 'old:ZANTING#9403');
  for (const [method,prefix] of [['best50',''],['recent','recent:'],['data','data:']]) {
    assert.equal((await f.service[method]('owner','SECOND#2222')).toString(), `${prefix}second:SECOND#2222`);
  }
  await assert.rejects(f.service.best50('another','SECOND#2222'), {code:'AUTH_REQUIRED'});
});

test('Cookie binding appends and refreshes one account without duplicates and survives restart', async t => {
  const options = {onIds:accountIds, onValidate:async () => secondProfile};
  const f = await fixture(t, options);
  await f.service.importCookies('owner','sid=second');
  const first = structuredClone(f.records.get('owner').accounts[0]);
  await f.service.importCookies('owner','sid=second-renewed');
  assert.equal(f.records.get('owner').accounts.length, 2);
  assert.deepEqual(f.records.get('owner').accounts[0], first);
  assert.equal((await f.service.best50('owner','SECOND#2222')).toString(), 'second-renewed:SECOND#2222');
  const before = structuredClone(f.records.get('owner'));
  options.onValidate = async () => {throw new PiuError('AUTH_REQUIRED','expired');};
  await assert.rejects(f.service.importCookies('owner','sid=invalid'),{code:'AUTH_REQUIRED'});
  assert.deepEqual(f.records.get('owner'),before);
  await f.service.close();
  const restarted = await fixture(t,{records:f.records,onIds:accountIds});
  assert.equal((await restarted.service.gameIds('owner')).length,2);
  assert.equal((await restarted.service.data('owner','ZANTING#9403')).toString(),'data:old:ZANTING#9403');
});

test('renewed QR login recognizes renamed profiles and preserves account order', async t => {
  const f = await fixture(t,{onIds:accountIds});
  await f.callbacks.saveSession('owner',state('second'),secondProfile);
  const renamed = {...ids[0],playerName:'RENAMED#9403',gameId:'RENAMED'};
  await f.callbacks.saveSession('owner',state('renewed-old'),{playerName:renamed.playerName,gameIds:[renamed]});
  const saved = f.records.get('owner');
  assert.equal(saved.accounts.length,2);
  assert.equal(saved.accounts[0].gameIds[0].playerName,'RENAMED#9403');
  assert.equal(saved.accounts[1].state.cookies[0].value,'second');
  assert.equal((await f.service.best50('owner','RENAMED#9403')).toString(),'renewed-old:RENAMED#9403');
});

test('expired accounts are marked while healthy accounts remain usable, and unbind removes all', async t => {
  const records = new Map([['owner',{version:2,accounts:[
    {id:'first',state:state('expired'),savedAt:Date.now()-2*86400000,gameIds:ids},
    {id:'second',state:state('second'),savedAt:Date.now(),gameIds:secondIds},
  ]}]]);
  const f = await fixture(t,{records,onIds:accountIds});
  const rows = await f.service.gameIds('owner');
  assert.equal(rows.length,2);
  assert.equal(rows[0].authExpired,true);
  assert.equal(rows[1].authExpired,undefined);
  assert.equal(f.calls.ids,0);
  assert.equal((await f.service.best50('owner')).toString(),'second:SECOND#2222');
  await assert.rejects(f.service.best50('owner','ZANTING#9403'),{code:'AUTH_REQUIRED'});
  assert.equal((await f.service.best50('owner','SECOND#2222')).toString(),'second:SECOND#2222');
  await f.service.unbind('owner');
  assert.equal(records.has('owner'),false);
  await assert.rejects(f.service.gameIds('owner'),{code:'AUTH_REQUIRED'});
  await assert.rejects(f.service.best50('owner','SECOND#2222'),{code:'AUTH_REQUIRED'});
});

test('binding keeps an unknown legacy cache untouched until an explicit refresh checks that account', async t => {
  const records=new Map([['owner',{state:state('old'),savedAt:Date.now()}]]);
  const f=await fixture(t,{records,onIds:async saved=>{
    if(saved.cookies[0].value==='old')throw new PiuError('AUTH_REQUIRED','expired');
    return secondIds;
  }});
  await assert.rejects(f.service.gameIds('owner'),{code:'GAME_ID_CACHE_MISSING'});
  assert.equal(f.calls.ids,0);
  await f.callbacks.saveSession('owner',state('second'),secondProfile);
  assert.equal(f.records.get('owner').accounts.length,2);
  assert.deepEqual((await f.service.gameIds('owner')).map(row=>row.playerName),['SECOND#2222']);
  assert.equal(f.records.get('owner').accounts[0].authExpired,undefined);
  assert.equal(f.calls.ids,0);
  await f.service.refresh('owner');
  assert.equal(f.calls.ids,2);
  assert.equal(f.records.get('owner').accounts[0].authExpired,true);
  assert.equal((await f.service.best50('owner')).toString(),'second:SECOND#2222');
});

test('service.keepAliveAccount updates state, date, and handles auth expiration', async t => {
  const records = new Map([['owner', {
    version: 2,
    userKey: 'owner',
    accounts: [
      { id: 'acc1', state: state('token1'), savedAt: Date.now(), gameIds: ids },
      { id: 'acc2', state: state('token2'), savedAt: Date.now(), gameIds: secondIds },
    ],
  }]]);
  const f = await fixture(t, {
    records,
    onFetch: async (gameId, saved) => {
      if (saved.cookies[0].value === 'token2') throw new PiuError('AUTH_REQUIRED', 'expired');
      return {
        profile: { playerName: 'ZANTING#9403', pumbility: 1000, records: [] },
        state: state('refreshed-token1'),
        images: new Map(),
      };
    },
  });

  const sessionId = 'owner';

  // 保活 acc1（正常成功）
  const result1 = await f.service.keepAliveAccount(sessionId, 'acc1');
  assert.equal(result1.success, true);
  const savedRecord = f.records.get('owner');
  assert.equal(savedRecord.accounts[0].state.cookies[0].value, 'refreshed-token1');
  assert.ok(savedRecord.accounts[0].lastKeepAliveDate);
  assert.ok(savedRecord.accounts[0].lastKeepAliveAt);
  assert.equal(savedRecord.accounts[0].authExpired, false);

  // 保活 acc2（返回 AUTH_REQUIRED，标记失效）
  await assert.rejects(f.service.keepAliveAccount(sessionId, 'acc2'), { code: 'AUTH_REQUIRED' });
  assert.equal(f.records.get('owner').accounts[1].authExpired, true);

  // 再次保活已失效的 acc2 应直接跳过
  const result2 = await f.service.keepAliveAccount(sessionId, 'acc2');
  assert.equal(result2.skipped, true);
  assert.equal(result2.reason, 'auth_expired');
});

test('logout drains scheduled keepalive using the real vault ID, including older bindings', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'piu-logout-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const vault = new Vault({directory, key:'a'.repeat(64)});
  const sid = vault.identity('owner');
  const blocked = gate();
  const f = await fixture(t, {vault, onFetch: async () => { blocked.start(); await blocked.waiting; }});
  await vault.save('owner', {version:2, accounts:[{id:'a', savedAt:Date.now(), state:state('old'), gameIds:ids}]});
  const active = f.service.keepAliveAccount(sid, 'a');
  await blocked.ready;
  try {
    await assert.rejects(f.service.setDefault('owner', '1'), {code:'BUSY'});
    const logout = f.service.unbind('owner');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.service.keepAliveAccount(sid, 'a')).reason, 'busy');
    blocked.release();
    await Promise.all([active, logout]);
    assert.equal(await vault.load('owner'), null);
    assert.equal((await f.service.keepAliveAccount(sid, 'a')).reason, 'no_accounts');
    await assert.rejects(f.service.best50('owner'), {code:'AUTH_REQUIRED'});
  } finally { blocked.release(); }
});

test('single-profile fallbacks stay separate, including existing records with placeholder ID 1', async t => {
  const f = await fixture(t, {records:new Map()});
  const card = name => parseGameIds(`<div class="subProfile_wrap"><div class="name_w"><p class="t2">${name}</p></div></div>`)[0];
  const a = card('Alpha#0001'), b = card('Beta#0001');
  assert.notEqual(a.id, b.id);
  const bind = (key, profile) => f.callbacks.saveSession('owner', state(key),
    {playerName:profile.playerName, gameIds:[profile]});
  await bind('first', a);
  await bind('second', b);
  await bind('renewed', card('alpha#0001'));
  assert.deepEqual((await f.service.gameIds('owner')).map(row => row.playerName), ['ALPHA#0001','BETA#0001']);
  assert.equal(f.records.get('owner').accounts[0].state.cookies[0].value, 'renewed');
  await f.service.unbind('owner');
  await bind('legacy', {...a,id:'1'});
  await bind('other', {...b,id:'1'});
  assert.equal((await f.service.gameIds('owner')).length, 2);
  await f.service.setDefault('owner', '2');
  await bind('renewed-other', b);
  assert.equal((await f.service.gameIds('owner'))[1].isDefault, true);
});

test('successful keepalive renews the local expiry window, failed attempts never renew it', async t => {
  const day = 86400000;
  const savedAt = Date.now() - 15 * day;
  const account = {id:'a', state:state('old'), savedAt, gameIds:ids};
  const records = new Map([['owner',{version:2, userKey:'owner', accounts:[account]}]]);
  let fail = true;
  const f = await fixture(t, {records, sessionMaxAgeMs:14*day,
    onFetch: async () => { if (fail) throw new PiuError('NETWORK', 'offline'); }});
  await assert.rejects(f.service.keepAliveAccount('owner','a'), {code:'NETWORK'});
  await assert.rejects(f.service.best50('owner'), {code:'AUTH_REQUIRED'});
  fail = false;
  await f.service.keepAliveAccount('owner','a');
  assert.equal(records.get('owner').accounts[0].savedAt, savedAt);
  assert.ok(!(await f.service.gameIds('owner'))[0].authExpired);
  assert.ok(await f.service.best50('owner'));
  records.get('owner').accounts[0].lastKeepAliveAt = savedAt;
  await assert.rejects(f.service.best50('owner'), {code:'AUTH_REQUIRED'});
});
