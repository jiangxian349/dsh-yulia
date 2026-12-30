// Kept independent of the plugin implementation. This is a local slot host,
// not a copy of the DSH app. There are no credentials, live URLs or real nodes.
export const shell = '<!doctype html><meta charset=utf-8><style>' + [
  '* {box-sizing:border-box}',
  'body{color-scheme:dark;margin:0;padding:20px;background:#191a1d;color:#f0f0f2;font:14px/1.45 "Segoe UI","Microsoft YaHei UI",sans-serif}',
  'body.light{color-scheme:light;background:#e6e8ec;color:#1e2025}',
  'main{background:#2b2b2e;padding:20px;border-radius:18px;border:1px solid #ffffff12;max-width:610px;margin:auto;min-width:0}',
  'body.light main{background:#fff;border-color:#10121812}',
  'button,input,select{font:inherit;color:inherit}',
  'button{cursor:pointer}',
  'button:disabled{cursor:default}',
  'html{scrollbar-width:none}',
  'input[type=checkbox]{accent-color:#93c3fa}',
].join('\n') + '</style><main></main>'

export function fixtureG({count, scene, fixed}) {
  if(scene==='light') document.body.classList.add('light')
  // Only deterministic screenshots freeze the clock. Benchmark time is untouched.
  if(fixed) Date.now = () => Date.UTC(2026,11,25,2,30,0)
  const stamp=Date.now()
  const active = '东京 · 01'
  const cities = ['东京','香港','新加坡','首尔','悉尼','洛杉矶','大阪','法兰克福','伦敦','多伦多','巴黎','圣何塞']
  const nodes=Array.from({length:count},(_,i)=>({
    name: i<cities.length ? cities[i]+' · '+String(i+1).padStart(2,'0') : '区域 '+String(i).padStart(4,'0')+' · 节点',
    active:i===0,disabled:i===8 || i===11, delay:i===8?null:[68,42,95,136,224,241,71,294,0,302,260,189][i%12]||112,
    failed:i===8, type:i%2?'Vless':'Hysteria2',
  }))
  const modelDetails=['GPT-6.3 Astra','GPT-6.2 Astra','GPT-6.2 Sol','GPT-6.1 Terra','GPT-6.1 Sol','GPT-6 Astra','GPT-6 Sol','GPT-6 Luna','GPT-5.6 Luna']
    .map((name,i)=>({name,id:name.toLowerCase().replaceAll(' ','-'),efforts:i%2?['low','medium','high']:['low','medium','high','xhigh'],defaultEffort:i%2?'medium':'high'}))
  const report={at:stamp-60000,ok:true,summary:'全部 4 层链路检测通过（代理、额度、登录、Codex 进程均正常）',
    layers:['插件代理','ChatGPT 额度接口','ChatGPT 登录状态','Codex 进程与模型'].map((label,i)=>({label,status:'ok',
      detail:['独享节点 · 东京 · 01','已读取 1 个窗口 · 查询共 326 ms','已通过 Codex 登录','运行正常 · 9 个模型'][i]}))}
  let activeNode=active,contextWindow=512000, priority=[],selected=0, lastReport=report, call=0
  let error=scene==='failure', quota=scene!=='quota'
  let enabled = true
  const listeners=new Set()
  const dir={getSnapshot:()=>({current:{provider:'chatgpt-yulia',model:modelDetails[selected].id}}),
    subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn)}}
  function snapshot(){
    const byModel=Object.fromEntries(modelDetails.map(({id},i)=>{
      const maximum=i%2 ? 828400 : 380000
      const advertised=Math.min(contextWindow??256000,maximum)
      return [id,{model:id,advertised,maximum,measured:advertised,source:'reported'}]
    }))
    return {
      ok:true,mode:'clash_isolated',accountEpoch:1,sampledAt:stamp+(++call),
      route:{actual:'插件独享节点',activeNode,fallbackUsed:false,core:{version:'v1.19.35',port:54871}},
      runtime:{engine:scene==='compat'?'js':'rust',connected:true,active:0,waiting:0,pendingTools:0,threads:1,stats:{completed:3,failed:0,tokens:3120}},
      contextSettings:{contextWindow,mode:contextWindow?'manual':'auto',catalogMaximum:828400,byModel,...byModel[modelDetails[0].id]},
      report:lastReport,history:lastReport?[lastReport]:[],
    }
  }
  const status = () => error ? {ok:false,error:'连接检查超时，可切换节点或点击「诊断并修复」。',retryRoute:true} : {
    ...snapshot(),modelVisibility:{revision:0,selected:{}},planType:scene==='light'?'plus':'pro',modelDetails,models:modelDetails.map(m=>m.name),
    network:'插件独享节点',warning:quota?'':'暂时无法获取订阅额度。',windows:!quota?[]:[
      ...(scene==='light'?[{remaining:34,minutes:300,resetsAt:stamp/1000+3840}]:[]),
      {remaining:73,minutes:10080,resetsAt:stamp/1000+367200},
    ],
  }
  const log=[]
  const mock=async (url,options)=>{
    const req=JSON.parse(options.body), action=req.action || 'status'
    log.push(action)
    const ok=value=>Response.json(value)
    if(url==='/api/dsh-gpt-yulia/status'){
      if(req.force)quota=true
      return ok(status())
    }
    if(url!=='/api/dsh-gpt-yulia/network')throw Error('Unexpected network call')
    let notice='',checked
    if(action==='select'){
      if(error && req.node===nodes[1].name)return ok({ok:false,error:'节点暂时不可达。'})
      activeNode=req.node;error=false;lastReport=undefined
      for(const node of nodes)node.active=node.name===activeNode
    }
    if(action==='priority'){
      priority=req.order;notice='已保存'
      for(const node of nodes)node.disabled=req.disabled.includes(node.name)
    }
    if(action==='context'){contextWindow=req.contextWindow;notice='已保存，下次发送消息时更新 DSH 上下文窗口。'}
    if(action==='diagnose'||action==='repair'){
      if(action==='repair')error=false
      lastReport={...report,at:stamp}
      if(!error)checked=status()
    }
    if(action==='policy'){enabled=req.autoRepair??enabled;notice='已保存'}
    return ok({...snapshot(),notice,nodes,systemProxy:false,nodePriority:priority,
      autoRepair:enabled,autoFailover:true,firstTimeout:45000,status:checked})
  }
  window.bench={models:modelDetails, mock, log}
}

export function fixtureA({count, scene, fixed}) {
  if(scene==='light') document.body.classList.add('light')
  // Only deterministic screenshots freeze the clock. Benchmark time is untouched.
  if(fixed) Date.now = () => Date.UTC(2026,11,25,2,30,0)
  const stamp=Date.now()
  const active = '东京 · 01'
  const cities = ['东京','香港','新加坡','首尔','悉尼','洛杉矶','大阪','法兰克福','伦敦','多伦多','巴黎','圣何塞']
  const nodes=Array.from({length:count},(_,i)=>({
    name: i<cities.length ? cities[i]+' · '+String(i+1).padStart(2,'0') : '区域 '+String(i).padStart(4,'0')+' · 节点',
    active:i===0,disabled:i===8 || i===11, delay:i===8?null:[68,42,95,136,224,241,71,294,0,302,260,189][i%12]||112,
    failed:i===8, type:i%2?'Vless':'Hysteria2',
  }))

  const models=['Gemini 3.1 Pro','Gemini 3 Flash','Gemini 3.1 Flash Lite','Gemini 3 Pro','Gemini 2.5 Flash','Claude Sonnet 4.6','Claude Opus 4.6','Claude Haiku 4.5','Claude Sonnet 4.5']
    .map((name,i)=>({name,id:name.toLowerCase().replaceAll(' ','-'),provider:'antigravity',
      efforts:i%2?['low','high']:['low','medium','high'],defaultEffort:'high'}))
  const report={at:new Date(stamp-60000).toISOString(),ok:true,rootCause:'healthy',summary:'全部 4 层链路检测通过',
    auth:{status:'signed_in',email:'demo@example.com'},
    layers:Object.fromEntries(['l1_infra','l2_network','l3_auth','l4_process'].map((k,i)=>[k,{
      label:['代理与节点','Google 连通性','登录状态','ACP 进程'][i],status:'ok',
      detail:['独享节点 · 东京 · 01','Google 服务可访问 · 68 ms','已登录','运行正常 · 9 个模型'][i]}]))}
  let activeNode=active,mode=scene==='shared'?'clash_shared':scene==='custom'?'custom':'clash_isolated',customUrl='http://127.0.0.1:8080'
  let config={enabled:true,stallTimeoutSec:45,clash:{enabled:true,group:'PROXY',
    nodePriority:nodes.map(n=>n.name),disabledNodes:nodes.filter(n=>n.disabled).map(n=>n.name)}}
  const listeners=new Set(),current={current:{provider:'antigravity',model:models[0].id}}
  const dir={getSnapshot:()=>current,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn)}}
  function snapshot(){
    const isolated=mode==='clash_isolated'
    const label=isolated?'插件独享节点':mode==='custom'?'自定义代理':mode==='direct'?'直连':mode==='auto'?'自动检测':'借用后台 Clash'
    const names=nodes.map(n=>n.name)
    return {ok:true,config,
      proxyConfig:{mode,customUrl},proxySettings:{mode,modeLabel:label,customUrl,systemProxy:{enabled:false,url:''},
        effective:{mode:'http',source:mode,label:isolated?'独享节点 '+activeNode:label,isolatedFromSystemProxy:isolated}},
      proxy:{host:'127.0.0.1',port:54871,source:mode,sourceLabel:label,warnings:[]},
      clash:{available:true,isolated,group:config.clash.group,activeNode,mixedPort:54871,version:'1.19.35',
        groups:[{name:'PROXY',all:names,type:'Selector'},{name:'GLOBAL',all:names,type:'Selector'}],nodes,
        orderedNames:config.clash.nodePriority,disabledNodes:config.clash.disabledNodes},
      runtime:{engine:scene==='compat'?'js':'rust',mode:'local',agentVersion:'2.0.0',mcpDeferred:true,linkAlive:true},models,modelVisibility:{revision:0,selected:{}},modelsMeta:{source:'live-acp'},
      lastReport:report,history:[report]}
  }
  const pair=(name,a,b)=>({name,
    fiveHour:{window:'5h',remaining:a,resetTime:new Date(stamp+3840000).toISOString()},
    weekly:{window:'weekly',remaining:b,resetTime:new Date(stamp+367200000).toISOString()}})
  const gemini=pair('Gemini 模型',.73,.65),claude=pair('Claude 模型',.41,.18)
  const account={id:'primary',provider:'antigravity',name:'Antigravity',ok:true,account:report.auth,gemini,claude,
    groups:[gemini,claude].map(p=>({name:p.name,windows:[p.fiveHour,p.weekly]}))}
  const quota={ok:true,anyQuotaOk:true,account:report.auth,fetchedAt:stamp,accounts:[account]}
  if(scene==='multi')quota.accounts.push({...account,id:'second',provider:'antigravity-secondary',name:'备用线路',account:{email:'second@example.com'}})
  const log=[], requests=[]
  const mock=async (url,options)=>{
    const body=JSON.parse(options.body)
    if(options.signal?.aborted) throw new DOMException('Aborted','AbortError')
    const action=url==='/api/agy-subscription/status'?'quota':url==='/api/agy-doctor/status'?'read':
      url.startsWith('/api/agy-doctor/')?url.split('/').pop():'invalid'
    log.push(action);requests.push({url,body})
    const reply=value=>Response.json(value)
    if(action==='quota')return reply(scene==='quota'&&!body.force?{ok:false,error:'网络连接超时'}:quota)
    if(action==='read')return reply(snapshot())
    if(action==='config'){config=body;return reply({ok:true})}
    if(action==='select'){
      if(scene==='failure')return reply({ok:false,error:'节点暂时不可达，请选择其他节点。'})
      activeNode=body.node
      for(const node of nodes)node.active=node.name===activeNode
      return reply({ok:true,closedConnections:2})
    }
    if(action==='check'||action==='repair')return reply({...report,repaired:action==='repair'})
    if(action==='refresh')return reply({ok:true,models,modelsMeta:{source:'live-acp'}})
    if(action==='proxy'){mode=body.mode;customUrl=body.customUrl??customUrl;return reply({ok:true,settings:snapshot().proxySettings})}
    if(action==='sync')return reply({ok:true,count:nodes.length})
    if(action==='test')return reply({ok:true,delayMs:88,results:nodes.map(n=>({node:n.name,ok:!n.failed,delayMs:n.delay}))})
    throw Error('Unexpected network call '+url)
  }
  window.bench={models:models, mock, log}
}
