from pathlib import Path
import sys,json,threading,functools,traceback
from http.server import ThreadingHTTPServer,SimpleHTTPRequestHandler
from datetime import datetime,timezone
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'.checks/deps'))
from playwright.sync_api import sync_playwright,expect
class Handler(SimpleHTTPRequestHandler):
 def log_message(self,*args):pass
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{server.server_port}/index.html'
checks=[]
def passed(s):checks.append(s);print('PASS',s,flush=True)
try:
 with sync_playwright() as p:
  browser=p.chromium.launch(executable_path=r'C:\Program Files\Google\Chrome\Application\chrome.exe',headless=True)
  ctx=browser.new_context(timezone_id='America/Los_Angeles',reduced_motion='reduce')
  page=ctx.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
  ctx.route('**/config.js',lambda r:r.fulfill(content_type='text/javascript',body="window.STUDIO_CONFIG={supabaseUrl:'',supabaseAnonKey:'',bookingEnabled:false};"))
  page.goto(url);expect(page.locator('#booking-submit')).to_be_disabled()
  expect(page.locator('#boot-error')).to_contain_text('не подключена')
  assert page.evaluate('state.appointments.length')==0
  assert page.evaluate('localStorage.length')==0
  for width in (320,390,768,1440):
   page.set_viewport_size({'width':width,'height':900})
   assert page.evaluate('document.documentElement.scrollWidth')<=width
  passed('Unconfigured fails closed; no fake appointments or local client database; responsive')
  shared=[]
  def api(route):
   req=route.request;body=req.post_data_json or {};auth=req.headers.get('authorization','')
   if '/auth/v1/token' in req.url:
    if body.get('password')!='correct':return route.fulfill(status=400,json={'error':'invalid'})
    return route.fulfill(json={'access_token':'master-token','refresh_token':'refresh-test','expires_in':3600})
   if '/auth/v1/logout' in req.url:return route.fulfill(json={})
   master=auth=='Bearer master-token'
   if req.url.endswith('studio_snapshot'):
    private=shared if master else [{k:a[k] for k in ('date','start','duration','status')} for a in shared]
    return route.fulfill(json={'master':master,'services':[{'id':'s1','name':'Маникюр','price':1200,'duration':60,'description':''}],'photos':[{'id':'p0','src':'demo:0','caption':'Фото'}],'appointments':private})
   if req.url.endswith('studio_book'):
    assert master and body['p_input']['manual'];a=body['p_input'];a.update(id='manual',duration=60,serviceName='Маникюр',price=1200,status='booked');shared.append(a)
    return route.fulfill(json=a)
   return route.fulfill(json={'ok':True})
  ctx.route('**/config.js',lambda r:r.fulfill(content_type='text/javascript',body="window.STUDIO_CONFIG={supabaseUrl:'https://example.supabase.co',supabaseAnonKey:'anon-test',turnstileSiteKey:'test-site',bookingEnabled:true};"))
  ctx.route('https://example.supabase.co/**',api)
  ctx.route('https://challenges.cloudflare.com/**',lambda r:r.fulfill(content_type='text/javascript',body="window.turnstile={render:(el,opts)=>{window.testChallenge=opts;opts.callback('test-token');return 0},reset:()=>window.testChallenge.callback('test-token')};window.studioTurnstileReady();"))
  def book(route):
   a=route.request.post_data_json;assert a['consent'] and a['token']=='test-token' and a['requestId'];a.update(id='client',duration=60,serviceName='Маникюр',price=1200,status='booked');shared.append(a);route.fulfill(json=a)
  ctx.route('**/.netlify/functions/booking',book)
  page.clock.set_fixed_time(datetime(2026,12,31,18,tzinfo=timezone.utc));page.reload()
  expect(page.locator('#boot-error')).to_be_hidden()
  assert page.evaluate('dayKey()')=='2027-01-01'
  assert page.evaluate('minutes()')==120
  assert page.evaluate("freeSlots([], '2027-01-02',60).length")>0
  page.locator('#booking-dates button').nth(1).click();page.locator('#booking-slots button').first.click()
  page.locator('#booking-name').fill('Тест клиент');page.locator('#booking-contact').fill('Контакт');page.locator('#booking-consent').check();page.locator('#booking-submit').click()
  expect(page.locator('#booking-success')).to_be_visible();assert len(shared)==1
  assert page.evaluate("state.appointments.every(a=>!('name' in a)&&!('contact' in a))")
  passed('Client booking via server function; sanitized public snapshot; Bratsk timezone')
  page.locator('[data-action="master"]').first.click();page.locator('#login-email').fill('master@example.test');page.locator('#login-password').fill('wrong');page.locator('#login-form button[type=submit]').click()
  expect(page.locator('#login-error')).to_contain_text('Не удалось войти')
  page.locator('#login-password').fill('correct');page.locator('#login-form button[type=submit]').click()
  expect(page.locator('#admin')).to_be_visible();page.locator('[data-day=all]').click()
  expect(page.locator('#appointments-list')).to_contain_text('Тест клиент')
  page.locator('[data-action=manual]').click();page.locator('#manual-name').fill('Ручная запись');page.locator('#manual-date').fill('2027-01-03');page.locator('#manual-date').dispatch_event('change');page.locator('#manual-slots button').first.click();page.locator('#manual-submit').click()
  expect(page.locator('#manual-modal')).to_be_hidden();assert len(shared)==2
  page.locator('[data-day=all]').click();expect(page.locator('#appointments-list')).to_contain_text('Ручная запись')
  passed('Wrong password feedback, master login and manual booking without phone')
  with page.expect_download() as dl:page.locator('[data-action=export]').click()
  assert 'studio-backup' in dl.value.suggested_filename
  page.locator('[data-action=logout]').click();expect(page.locator('#admin')).to_be_hidden()
  assert page.evaluate("state.appointments.every(a=>!('contact' in a))")
  assert not errors,errors
  passed('Backup download; logout strips private snapshot; no JavaScript errors')
  browser.close()
 report={'status':'passed','checks':checks}
except Exception:
 report={'status':'failed','checks':checks,'traceback':traceback.format_exc()};print(report['traceback'],flush=True)
finally:server.shutdown()
(ROOT/'.checks/cloud-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
if report['status']!='passed':sys.exit(1)
