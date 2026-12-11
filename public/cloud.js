'use strict';
// Native fetch adapter. No secret key and no client-side password checks.
window.StudioCloud = (() => {
 const settings=window.STUDIO_CONFIG||{};
 const sessionKey='teplaya-studio-cloud-auth-v1';
 let session=null,remember=false,refreshing=null,widget=null,token='',available=false;
 let authVersion=0;
 function configured(){return /^https:\/\/[a-z]+\.supabase\.co\/?$/.test(settings.supabaseUrl||'')&&!!settings.supabaseAnonKey;}
 function enabled(){return configured()&&settings.bookingEnabled===true&&!!settings.turnstileSiteKey;}
 function clear(){session=null;authVersion++;for(const storage of [localStorage,sessionStorage]){try{storage.removeItem(sessionKey);}catch{}}}
 function save(value){
  session={access_token:value.access_token,refresh_token:value.refresh_token,expires_at:Date.now()+value.expires_in*1000};
  for(const storage of [remember?sessionStorage:localStorage]){try{storage.removeItem(sessionKey);}catch{}}
  try{(remember?localStorage:sessionStorage).setItem(sessionKey,JSON.stringify(session));}catch{}
 }
 async function call(path,body,bearer){
  let response;
  try{response=await fetch(settings.supabaseUrl.replace(/\/$/,'')+path,{
   method:'POST',headers:{apikey:settings.supabaseAnonKey,'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},
   body:JSON.stringify(body),signal:AbortSignal.timeout(15000),cache:'no-store'
  });}catch{throw new Error('Нет связи с базой. Проверьте интернет и повторите.');}
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
   const error=new Error(data.code==='P0001'?data.message:response.status===401||response.status===403?'Сеанс завершён или нет доступа. Войдите заново.':data.code==='23P01'?'Это время уже занято.':data.code==='23514'?'Проверьте значения полей.':'Не удалось выполнить запрос. Попробуйте позже.');
   error.status=response.status;throw error;
  }
  return data;
 }
 async function access(){
  if(!session)return null;
  if(session.expires_at>Date.now()+60000)return session.access_token;
  if(!refreshing){
   const version=authVersion;
   refreshing=call('/auth/v1/token?grant_type=refresh_token',{refresh_token:session.refresh_token})
    .then(value=>{if(version!==authVersion)return null;save(value);return session.access_token;})
    .catch(error=>{if([400,401,403].includes(error.status))clear();throw error;})
    .finally(()=>{refreshing=null;});
  }
  return refreshing;
 }
 async function rpc(name,input={}){
  const version=authVersion,bearer=await access();
  try{const data=await call('/rest/v1/rpc/'+name,input,bearer||(settings.supabaseAnonKey.startsWith('sb_publishable_')?null:settings.supabaseAnonKey));if(version!==authVersion)throw new Error('Сеанс изменился. Повторите действие.');return data;}
  catch(error){if(error.status===401)clear();throw error;}
 }
 async function init(){
  if(!configured())throw new Error('Общая база ещё не подключена. Онлайн-запись закрыта; можно связаться с мастером по телефону.');
  for(const [storage,persistent] of [[localStorage,true],[sessionStorage,false]]){
   try{const saved=JSON.parse(storage.getItem(sessionKey));if(saved?.access_token&&saved?.refresh_token&&Number.isFinite(saved.expires_at)){session=saved;remember=persistent;break;}}catch{}
  }
  if(enabled())loadChallenge();
 }
 async function login(email,password,persist){
  clear();remember=persist;
  let value;
  try{value=await call('/auth/v1/token?grant_type=password',{email,password});}
  catch{throw new Error('Не удалось войти. Проверьте email, пароль и подключение к интернету.');}
  save(value);
  try{const snapshot=await rpc('studio_snapshot');if(!snapshot.master)throw new Error('У этого аккаунта нет доступа мастера.');return snapshot;}
  catch(error){clear();throw error;}
 }
 async function logout(){
  const old=session?.access_token;clear();
  if(old)await call('/auth/v1/logout?scope=local',{},old).catch(()=>{});
 }
 function loadChallenge(){
  window.studioTurnstileReady=()=>{
   widget=window.turnstile.render('#booking-challenge',{
    sitekey:settings.turnstileSiteKey,action:'booking',language:'ru',
    callback:value=>{token=value;},'expired-callback':()=>{token='';},'error-callback':()=>{token='';}
   });
  };
  const script=document.createElement('script');
  script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?onload=studioTurnstileReady&render=explicit';
  script.async=true;script.defer=true;
  script.onerror=()=>{document.getElementById('booking-error').textContent='Не загрузилась проверка от ботов. Обновите страницу или позвоните мастеру.';};
  document.head.append(script);
 }
 function resetChallenge(){token='';if(widget!==null&&window.turnstile)window.turnstile.reset(widget);}
 async function snapshot(){
  const data=await rpc('studio_snapshot');available=true;
  return {...data,photos:data.photos.map(p=>({...p,src:/^demo:[0-3]$/.test(p.src)?window.studioDemoPhotos[Number(p.src.slice(5))]:p.src}))};
 }
 async function addAppointment(input){
  if(input.manual)return rpc('studio_book',{p_input:input});
  if(!enabled())throw new Error('Онлайн-запись пока закрыта. Позвоните мастеру.');
  if(!token)throw new Error('Пройдите проверку «Я не робот» и повторите.');
  try{
   const response=await fetch('./.netlify/functions/booking',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...input,token}),signal:AbortSignal.timeout(28000)
   });
   const result=await response.json();
   if(!response.ok)throw new Error(result.error||'Не удалось сохранить запись.');
   return result;
  }catch(error){throw new Error(error.name==='TimeoutError'||error instanceof TypeError?'Ответ не получен. Повторите отправку с теми же данными или уточните у мастера.':error.message);}
  finally{resetChallenge();}
 }
 const action=(name,id=null,input={})=>rpc('studio_master_action',{p_action:name,p_id:id,p_input:input});
 return Object.freeze({configured,enabled,init,login,logout,snapshot,addAppointment,sessionKey,
  ready:()=>available,
  listAppointments:async()=> (await snapshot()).appointments,
  listServices:async()=> (await snapshot()).services,
  listPhotos:async()=> (await snapshot()).photos,
  updateAppointment:(id,status)=>action('updateAppointment',id,{status}),
  deleteAppointment:id=>action('deleteAppointment',id),
  addService:input=>action('addService',null,input),updateService:(id,input)=>action('updateService',id,input),deleteService:id=>action('deleteService',id),
  addPhoto:input=>action('addPhoto',null,input),updatePhoto:(id,input)=>action('updatePhoto',id,input),deletePhoto:id=>action('deletePhoto',id)
 });
})();
