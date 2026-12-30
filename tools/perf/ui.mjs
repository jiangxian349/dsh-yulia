// Offline React integration against the DSH client loader extracted from the supplied app.asar.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, mkdirSync, openSync, closeSync, readSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtureG, fixtureA, shell } from './ui-fixtures.mjs'
import { ModelVisibility } from '../../shared/model-visibility.js'

const root=resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const base=join(root, 'dist/qa/ui')
mkdirSync(base,{recursive:true})
const client=readFileSync(join(resolve(process.argv[2] || root), 'client.js'),'utf8')
function clientModule(filename) {
  const fd=openSync(filename,'r')
  try {
    const get=(p,size)=>{
      const buf=Buffer.alloc(size)
      assert.equal(readSync(fd,buf,0,size,p),size)
      return buf
    }
    const header=get(0,16),offset=8+header.readUInt32LE(4)
    const files=JSON.parse(get(16,header.readUInt32LE(12)))
    function text(p){
      const entry=p.split('/').reduce((o,k)=>o?.files?.[k],files)
      return get(offset+Number(entry.offset),entry.size).toString('utf8')
    }
    const version=JSON.parse(text('package.json')).version
    return {version, moduleText:text('dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js')}
  } finally { closeSync(fd) }
}
const {version,moduleText}=clientModule(process.env.DSH_ASAR)
const require=createRequire(resolve(process.env.PERF_DEPS || 'tools/perf','package.json'))
const {chromium}=require('playwright-core')
const files = {
  react:'react/cjs/react.production.js',scheduler:'scheduler/cjs/scheduler.production.js',
  'react-dom':'react-dom/cjs/react-dom.production.js','react-dom/client':'react-dom/cjs/react-dom-client.production.js'
}
const libs = 'window.lib={};' + Object.entries(files).map(([name,path])=>{
  const src=readFileSync(resolve(require.resolve(path.split('/')[0]+'/package.json'),'..',path.slice(path.indexOf('/')+1)),'utf8')
  return '(function(){const module={exports:{}};(function(module,exports,require){\n'+src+
    '\n})(module,module.exports,id=>window.lib[id]);window.lib["'+name+'"]=module.exports})();'
}).join('\n')
const browser=await chromium.launch({headless:true,executablePath:process.env.TEST_CHROMIUM,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--disable-default-apps','--disable-extensions','--disable-gpu','--no-default-browser-check']})
try {
 for(const width of [650,380]){
  const ctx=await browser.newContext({viewport:{width,height:820},deviceScaleFactor:1,locale:'zh-CN',offline:true,reducedMotion:'reduce'})
  const errors=[]
  await ctx.route('**/*',r=>{errors.push('external');return r.abort()})
  const page=await ctx.newPage()
  page.setDefaultTimeout(4500)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
  await page.setContent(shell)
  await page.addScriptTag({content:libs})
  for(const [k,fn] of [['g',fixtureG],['a',fixtureA]]){
   await page.evaluate(fn,{count:12,scene:'models-current',fixed:false})
   await page.evaluate(k=>{window.fixtures??={};window.fixtures[k]=window.bench},k)
  }
  const ids=await page.evaluate(()=>Object.fromEntries(Object.entries(fixtures).map(([k,v])=>[k,v.models.map(m=>m.id)])))
  const saved={},events=[],maps={},providers={g:'chatgpt-yulia',a:'antigravity'}
  for(const k of ['a','g']){
   maps[k]=new ModelVisibility({catalog:()=>new Map([[providers[k],ids[k]]]),save:x=>saved[k]=x,notify:p=>events.push(p),stopped:()=>false})
  }
  await page.exposeFunction('backend',async (k,url,body)=>{
   if(!url.endsWith('/models/visibility'))return maps[k].snapshot()
   const response=await maps[k].route(url).fetch(new Request('http://localhost'+url,{method:'POST',body,headers:{'content-type':'application/json'}}))
   return {status:response.status,body:await response.json()}
  })
  await page.evaluate(()=>{
   window.statusReads={g:0,a:0}
   window.alias='antigravity'
   const providers=window.providers={
    gpt:{enabled:true,active:true,names:['chatgpt-yulia']},
    acp:{enabled:true,active:true,names:['antigravity']},
   }
   window.fetch=async(url,opts)=>{
    if (url==='/api/dsh-yulia/providers') {
     const {action,provider,enabled}=JSON.parse(opts.body)
     if(action==='set'){
      providers[provider].enabled=providers[provider].active=enabled
      providers[provider].names=enabled?[provider==='gpt'?'chatgpt-yulia':window.alias]:[]
     }
     return Response.json({ok:true,providers})
    }
    if(url==='/api/agy-doctor/providers')return Response.json({ok:true,providers:['antigravity']})
    const k=url.startsWith('/api/agy-')?'a':'g'
    if(url.endsWith('/models/visibility')){
     const {status,body}=await backend(k,url,opts.body)
     if(window.hold&&JSON.parse(opts.body).action==='set'){
      window.hold=false
      await new Promise(resolve=>window.release=resolve)
     }
     return Response.json(body,{status})
    }
    const old=await fixtures[k].mock(url,opts)
    const body=await old.json()
    if(body.modelVisibility)body.modelVisibility=await backend(k,url)
    if(url==='/api/dsh-gpt-yulia/status'){
     ++statusReads.g
     if(window.newAccount){body.planType='plus';body.windows[0].remaining=12}
    }
    if(url==='/api/agy-subscription/status'){
     ++statusReads.a
     body.accounts[0].provider=window.alias
     if(window.newAccount){
      body.accounts[0].gemini.fiveHour.remaining=.12
      body.accounts[0].groups[0].windows[0].remaining=.12
     }
    }
    return Response.json(body,{status:old.status})
   }
   window.defs=[]
   window.__ModuleLoader__={load(defn){defs.push(defn)}}
  })

  await page.addScriptTag({content:moduleText})
  await page.evaluate(()=>{
   const b=defs[0]
   const mod=b.factory(()=>{throw Error('unexpected import')})
   const target={mode:'queue',pendingQueue:[]}
   const loader=new mod.ClientModuleSystem({
    manifest:{modules:[],entries:[]}, registrationTarget:target,
    bootstrapModule:{id:b.id,exports:mod},
    staticModules:[{id:'react',factory:()=>window.lib.react}],
    loadBundle(){throw Error('network disabled')}
   })
   window.__ModuleLoader__=target
   window.loader=loader
  })
  await page.addScriptTag({content:client})
  const manifestIds=['dsh-yulia']
  const found=await page.evaluate(async ids=>{
   window.plugs=await Promise.all(ids.map(n=>loader.import(n+'/client')))
   return [...loader.activeRecords()].map(r=>r.id)
  },manifestIds)
  assert.ok(manifestIds.every(id=>found.includes(id)))
  const details=await page.evaluate(async()=>{
   const React=window.lib.react
   const configs=[],cleanups=[],listeners=new Set()
   let directory={current:{provider:'chatgpt-yulia',model:fixtures.g.models[0].id}}
   const store={getSnapshot:()=>directory,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)}}
   window.pick=provider=>{
    directory={current:{provider,model:provider==='chatgpt-yulia'?fixtures.g.models[0].id:fixtures.a.models[0].id}}
    for(const fn of listeners)fn()
   }
   const ctx={
    effect(fn){cleanups.push(fn())},
    async plugin(mod){await mod.apply(ctx)},
    get(key){if(key==='modelDirectories')return {directoryFor:()=>({store})};if(key==='remote:session')return {}},
    inject([key],fn){if(key!=='remote:session')throw Error(key);fn(ctx)},
    slots:{inject:(k,fn)=>fn(),register:(meta,view)=>{configs.push({meta,view})}}
   }
   for(const pl of window.plugs)await ctx.plugin(pl)
   const root=window.lib['react-dom/client'].createRoot(document.querySelector('main'))
   window.show=(id)=>window.lib['react-dom'].flushSync(()=>root.render(React.createElement(configs.find(x=>x.meta.id===id).view,{useSessions:()=> 'fixture'})))
   window.badge=()=>window.lib['react-dom'].flushSync(()=>root.render(React.createElement(configs.find(x=>x.meta.id==='dsh-yulia-quota').view,{directory:store})))
   window.shutdown=()=>{root.unmount();for(const cb of cleanups.reverse())cb?.();return {styles:document.querySelectorAll('style').length,subscriptions:listeners.size}}
   return configs.map(x=>x.meta.id)
  })
  assert.deepEqual(details.sort(),['dsh-yulia-settings','dsh-yulia-quota'].sort())
  await page.evaluate(()=>window.show('dsh-yulia-settings'))
  const tab=(k)=>page.getByRole('tab',{name:k==='g'?'ChatGPT':'Antigravity',exact:true})
  // No saved preference. A second click must target the same service.
  const toggle=page.getByRole('switch')
  await page.waitForFunction(()=>document.querySelector('main').textContent.includes('73%'))
  await toggle.click()
  await page.getByText(/ChatGPT 已停用/).waitFor()
  assert.equal(await tab('g').getAttribute('aria-selected'),'true')
  await toggle.click()
  await page.waitForFunction(()=>document.querySelector('main').textContent.includes('73%'))
  assert.ok(await page.evaluate(()=>providers.gpt.active&&providers.acp.active))
  async function open(k){
   await tab(k).click()
   await page.waitForFunction(()=>document.querySelector('main').textContent.includes('73%'))
   assert.equal(await tab(k).getAttribute('aria-selected'),'true')
   assert.ok(await page.locator('main').evaluate(x=>x.scrollWidth<=x.clientWidth+1))
   if(!saved[k])await page.screenshot({path:join(base,version+'-'+width+'-'+k+'.png'),fullPage:true})
   const section=page.locator('[data-collapsible=models]')
   const head=section.locator('button[aria-expanded]')
   if(await head.getAttribute('aria-expanded')==='false')await head.click()
   const box=section.getByRole('checkbox')
   await box.first().waitFor()
   assert.equal(await box.count(),ids[k].length)
   assert.ok(await section.evaluate(x=>x.scrollWidth<=x.clientWidth+1))
   return box
  }
  for(const k of ['g','a','g','a']){
   const box=await open(k)
   if(!saved[k]){
    assert.equal(await box.first().isChecked(),true)
    // Hold the first successful response while the second edit is queued.
    await page.evaluate(()=>{window.hold=true;window.release=null})
    await box.first().click()
    await box.nth(1).click()
    await page.waitForFunction(()=>!!window.release)
    assert.equal(await toggle.isDisabled(),true)
    await toggle.evaluate(button=>button.click())
    await tab(k==='g'?'a':'g').click()
    assert.equal(await toggle.isEnabled(),true)
    await tab(k).click()
    assert.equal(await toggle.isDisabled(),true)
    await page.evaluate(()=>window.release())
    await page.waitForFunction(()=>!document.querySelector('[role=switch]').disabled)
    assert.equal(saved[k][providers[k]].length,ids[k].length-2)
    await toggle.click()
    await page.getByText(/配置和模型偏好已保留/).waitFor()
    await toggle.click()
    await open(k)
   }
   assert.equal(await box.first().isChecked(),false)
   assert.equal(await box.nth(1).isChecked(),false)
   assert.equal(await box.nth(2).isChecked(),true)
  }
  assert.deepEqual(events,['chatgpt-yulia','chatgpt-yulia','antigravity','antigravity'])
  await toggle.click()
  await page.getByText(/Antigravity 已停用/).waitFor()
  await tab('a').press('ArrowLeft')
  assert.equal(await tab('g').getAttribute('aria-selected'),'true')
  assert.equal(await toggle.getAttribute('aria-checked'),'true')
  await tab('g').press('End')
  await page.getByText(/Antigravity 已停用/).waitFor()
  await toggle.click()
  assert.equal(await (await open('a')).first().isChecked(),false)
  await page.evaluate(()=>window.badge())
  const waitBadge=()=>page.waitForFunction(()=>document.querySelector('main').textContent.trim().length>0)
  await waitBadge()
  await page.evaluate(()=>window.pick('other'))
  await page.waitForFunction(()=>!document.querySelector('main').textContent.trim())
  await page.evaluate(()=>window.pick('antigravity'))
  await waitBadge()
  // Simulate account changes while off, then a second activation under
  // another custom ACP alias. No explicit refresh is permitted here.
  await page.evaluate(()=>{window.show('dsh-yulia-settings');window.newAccount=true})
  for(const k of ['g','a','a']){
   await tab(k).click()
   const prior=await page.evaluate(k=>window.statusReads[k],k)
   await toggle.click()
   await page.getByText(/配置和模型偏好已保留/).waitFor()
   if(k==='a')await page.evaluate(()=>{window.alias=window.alias==='antigravity'?'custom-one':'custom-two'})
   await toggle.click()
   await page.waitForFunction(()=>document.querySelector('main').textContent.includes('12%'))
   assert.equal(await page.evaluate(k=>window.statusReads[k],k),prior+1)
   if(k==='a'){
    await page.evaluate(()=>{window.pick(window.alias);window.badge()})
    await page.waitForFunction(()=>document.querySelector('main').textContent.includes('12%'))
    assert.equal(await page.evaluate(()=>window.statusReads.a),prior+1)
    await page.evaluate(()=>window.show('dsh-yulia-settings'))
   }
  }
  console.log('PASS',width,'px: stable default switch, both queued saves, fresh accounts, renamed ACP badge')
  assert.deepEqual(await page.evaluate(async()=>{const left=window.shutdown();await window.loader.dispose();return left}),{styles:1,subscriptions:0})
  assert.deepEqual(errors,[])
  console.log('PASS',version,width,'px: one settings slot and one badge, keyboard tabs, independent model selections, activation, badge routing and cleanup')
  await ctx.close()
 }
}finally{await browser.close()}
