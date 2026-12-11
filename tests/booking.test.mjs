import assert from 'node:assert/strict';
import test from 'node:test';
import { handleBooking } from '../netlify/functions/booking.mjs';
const env={SUPABASE_URL:'https://example.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'secret-test',TURNSTILE_SECRET_KEY:'test-only',SITE_ORIGIN:'https://studio.example'};
const payload={name:'Тест',contact:'+70000000000',note:'',serviceId:'s1',date:'2027-01-05',start:600,consent:true,requestId:'7e25ea44-c137-4ac0-a152-7945acfc2cc1',token:'test-token'};
const request=(body=payload,headers={})=>new Request('https://studio.example/.netlify/functions/booking',{method:'POST',headers:{origin:env.SITE_ORIGIN,'content-type':'application/json',...headers},body:JSON.stringify(body)});
const ok=data=>Response.json(data);
test('closed by default and wrong method never touch DB',async()=>{
 const never=()=>{throw Error('network forbidden');};
 assert.equal((await handleBooking(request(),{},never)).status,503);
 assert.equal((await handleBooking(new Request('https://studio.example'),env,never)).status,405);
});
test('configured server needs no separate launch toggle; missing secrets fail closed',async()=>{
 const never=()=>{throw Error('network forbidden');};
 for(const key of ['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','TURNSTILE_SECRET_KEY','SITE_ORIGIN']){
  assert.equal((await handleBooking(request(),{...env,[key]:''},never)).status,503);
 }
 const response=await handleBooking(request({...payload,token:''}),{...env,BOOKING_ENABLED:'false'},never);
 assert.equal(response.status,400);
 assert.match((await response.json()).error,/робот/);
});

test('origin, consent, honeypot, missing CAPTCHA and invalid input rejected',async()=>{
 const never=()=>{throw Error('network forbidden');};
 for(const [body,headers,status] of [[payload,{origin:'https://other.example'},403],[{...payload,consent:false},{},400],[{...payload,website:'spam'},{},400],[{...payload,token:''},{},400],[{...payload,start:NaN},{},400],[{...payload,name:'x'.repeat(81)},{},400],[{...payload,note:'x'.repeat(9000)},{},413]]){
  assert.equal((await handleBooking(request(body,headers),env,never)).status,status);
 }
});
test('CAPTCHA hostname and action are verified before DB write',async()=>{
 for(const check of [{success:false},{success:true,hostname:'other.example',action:'booking'},{success:true,hostname:'studio.example',action:'other'}]){
  let calls=0;const res=await handleBooking(request(),env,async()=>{calls++;return ok(check);});
  assert.equal(res.status,400);assert.equal(calls,1);
 }
});
test('successful server write is allowlisted and cannot impersonate master',async()=>{
 let calls=0;
 const res=await handleBooking(request({...payload,manual:true,price:1,status:'done'}),env,async(url,options)=>{
  calls++;
  if(calls===1)return ok({success:true,hostname:'studio.example',action:'booking'});
  assert.equal(url,env.SUPABASE_URL+'/rest/v1/rpc/studio_book');
  const input=JSON.parse(options.body).p_input;
  assert.equal(input.manual,false);assert.equal(input.price,undefined);assert.equal(input.token,undefined);assert.equal(input.requestId,payload.requestId);
  assert.equal(options.headers.Authorization,'Bearer secret-test');return ok({id:'saved',name:input.name});
 });
 assert.equal(res.status,200);assert.equal((await res.json()).id,'saved');assert.equal(res.headers.get('cache-control'),'no-store');
});
test('conflicts and uncertain network failures never produce success',async()=>{
 const fake=async(url)=>url.includes('siteverify')?ok({success:true,hostname:'studio.example',action:'booking'}):Response.json({code:'P0001',message:'Время занято'},{status:400});
 assert.equal((await handleBooking(request(),env,fake)).status,409);
 const res=await handleBooking(request(),env,async()=>{throw Error('contains-secret');});
 assert.equal(res.status,503);assert.ok(!(await res.text()).includes('contains-secret'));
});
