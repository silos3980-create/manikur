import vm from 'node:vm';
import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=fs.readFileSync(new URL('../cloud.js',import.meta.url),'utf8');
function setup(fetcher,saved){
 const makeStorage=()=>{const values=new Map();return {getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};};
 const localStorage=makeStorage(),sessionStorage=makeStorage();
 if(saved)localStorage.setItem('teplaya-studio-cloud-auth-v1',JSON.stringify(saved));
 const window={STUDIO_CONFIG:{supabaseUrl:'https://example.supabase.co',supabaseAnonKey:'sb_publishable_test',bookingEnabled:false},studioDemoPhotos:['photo0']};
 const context=vm.createContext({window,localStorage,sessionStorage,fetch:fetcher,AbortSignal,URL,console});
 vm.runInContext(source,context);return {api:window.StudioCloud,localStorage,sessionStorage};
}
test('publishable key never used as bearer and demo photo resolves',async()=>{
 const {api}=setup(async(url,opts)=>{
  assert.equal(opts.headers.apikey,'sb_publishable_test');assert.equal(opts.headers.Authorization,undefined);
  return Response.json({master:false,photos:[{src:'demo:0'}],services:[],appointments:[]});
 });
 await api.init();assert.equal((await api.snapshot()).photos[0].src,'photo0');
});
test('expired remembered session refreshes once for parallel reads',async()=>{
 let refreshed=0;
 const {api}=setup(async(url,opts)=>{
  if(url.includes('grant_type=refresh_token')){refreshed++;return Response.json({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});}
  assert.equal(opts.headers.Authorization,'Bearer new-access');return Response.json({master:true,photos:[],services:[],appointments:[]});
 },{access_token:'old',refresh_token:'old-refresh',expires_at:1});
 await api.init();await Promise.all([api.snapshot(),api.snapshot()]);assert.equal(refreshed,1);
});
test('valid auth without master permission cannot log into cabinet',async()=>{
 const {api,sessionStorage}=setup(async url=>url.includes('/auth/')?Response.json({access_token:'other',refresh_token:'r',expires_in:3600}):Response.json({master:false}));
 await api.init();await assert.rejects(api.login('other@example.test','password',false),/нет доступа/);
 assert.equal(sessionStorage.getItem(api.sessionKey),null);
});
test('logout invalidates in-flight private reads',async()=>{
 let release,started;
 const beginning=new Promise(resolve=>{started=resolve;});
 const {api}=setup(async url=>{
  if(url.includes('studio_snapshot')){started();await new Promise(resolve=>{release=resolve;});return Response.json({master:true,photos:[],appointments:[{name:'private'}]});}
  return Response.json({});
 },{access_token:'master',refresh_token:'refresh',expires_at:Date.now()+3600000});
 await api.init();const read=api.snapshot();const rejection=assert.rejects(read,/Сеанс изменился/);await beginning;await api.logout();release();await rejection;
});
test('SQL security contract has grants, role gate, lock and exclusion',()=>{
 const sql=fs.readFileSync(new URL('../supabase/schema.sql',import.meta.url),'utf8');
 assert.ok(sql.startsWith('-- Execute once'));assert.ok(sql.trim().endsWith('commit;'));
 for(const name of ['studio_services','studio_photos','studio_appointments'])assert.ok(sql.includes(`alter table public.${name} enable row level security`));
 assert.ok(sql.includes("auth.role(),''"));assert.ok(sql.includes("<> 'service_role'"));
 assert.equal((sql.match(/pg_advisory_xact_lock\(726491203\)/g)||[]).length,2);
 assert.ok(sql.includes('exclude using gist'));assert.ok(sql.includes('where a.request_id=rid'));
 assert.ok(sql.includes('grant execute on function public.studio_book(jsonb) to authenticated, service_role'));
});
