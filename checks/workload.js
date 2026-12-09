import {strict as assert} from 'node:assert';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright-core';
import {launch} from '../desk/http.js';
import {analyze,collectTrace,setupTrace} from './resources.js';

export async function browser() {
  return chromium.launch({
    executablePath:process.env.CARGO_CHROMIUM ?? '/ms-playwright/chromium-1194/chrome-linux/chrome',
    headless:true,timeout:15000,args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],
  });
}

export async function openPage(engine,url,load='desktop',errors=[]) {
  const slow=load==='slow';
  const context=await engine.newContext({
    viewport:slow ? {width:390,height:844}:{width:1280,height:900},
    acceptDownloads:true,serviceWorkers:'block',
  });
  try {
    const page=await context.newPage();
    page.setDefaultTimeout(9000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(setupTrace);
    const cdp=await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
    await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:slow?95:15,
      downloadThroughput:slow?115000:700000,uploadThroughput:slow?55000:350000});
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:slow?4:1});
    const response=await page.goto(url,{waitUntil:'domcontentloaded'});
    assert.equal(response.status(),200);
    await page.locator('body[data-ready=true]').waitFor();
    return {context,page,cdp,release:await response.headerValue('x-cargo-release')};
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function draft(page,lines,{station='cgo',at=60,open=true}={}) {
  if (open) await page.locator('#scan-open').click();
  await page.locator('#side[data-mode="work"]').waitFor();
  await page.locator('#work-station').selectOption(station);
  await page.locator('#work-minute').fill(String(at));
  for (const row of lines) {
    await page.locator('#work-action').selectOption(row.action);
    if (row.reason) await page.locator('#work-reason').selectOption(row.reason);
    await page.locator('#barcode').fill(row.barcode);
    await page.locator('#scan-add').click();
  }
}

export async function preview(page,ready=true) {
  const answer=page.waitForResponse(response=>response.url().endsWith('/api/preview'));
  await page.locator('#preview').click();
  const result=await answer;
  assert.equal(result.status(),200);
  await page.locator('#scan-preview[data-ready="'+ready+'"]').waitFor();
  const data=await result.json();
  assert.equal(data.ready,ready);
  return data;
}

export async function confirm(page,code=201) {
  const answer=page.waitForResponse(response=>response.url().endsWith('/api/confirm'));
  await page.locator('#confirm').click();
  const response=await answer;
  assert.equal(response.status(),code);
  const result=await response.json();
  if (response.ok()) await page.locator('#completed[data-receipt="'+result.number+'"]').waitFor();
  else await page.locator('#scan-status').getByText(/货态已有变化/).waitFor();
  return result;
}

export async function exercise(engine,directory,load) {
  const work=await mkdtemp(join(tmpdir(),'cargo-browser-'));
  const filename=join(work,'custody.json');
  const extra=load==='slow'?90:0;
  const service=await launch(directory,{extra,filename});
  const errors=[];
  const active=[];
  let restored;
  try {
    const receiver=await openPage(engine,service.url,load,errors);
    active.push(receiver.context);
    assert.equal(receiver.release,service.manifest.id);
    const {page}=receiver;
    assert.equal(await page.locator('[data-cargo]').count(),extra+8);
    await page.locator('[data-detail="lot-001"]').click();
    await page.locator('#detail-current[data-phase=waiting]').waitFor();
    await page.locator('#dismiss').click();
    const competitor=await openPage(engine,service.url,load,errors);
    active.push(competitor.context);
    await draft(competitor.page,[{barcode:'C10001',action:'load'}]);
    await preview(competitor.page);
    await draft(page,[{barcode:'C10001',action:'load'},{barcode:'C10002',action:'load'}]);
    const whole=await preview(page);
    assert.equal(whole.events.length,2);
    await confirm(page);
    await page.locator('#queue[data-revision="1"]').waitFor();
    await page.waitForFunction(()=>performance.getEntriesByName('confirm-ready').length===1);
    const rejected=await confirm(competitor.page,409);
    assert.equal(rejected.detail.failures[0].code,'PHASE');
    const link=page.waitForEvent('download');
    await page.locator('#download').click();
    const file=await link;
    assert.equal(file.suggestedFilename(),'handoff-1.csv');
    const csv=await readFile(await file.path(),'utf8');
    assert.match(csv,/C10001/);
    assert.match(csv,/C10002/);
    await page.locator('#dismiss').click();
    await page.locator('#records-open').click();
    await page.locator('[data-evidence="handoff-1"]').click();
    await page.locator('#evidence-result[data-receipt="handoff-1"]').waitFor();
    assert.match(await page.locator('#evidence-result').textContent(),/C10001.*C10002/);
    const evidence=analyze(await page.evaluate(collectTrace),service.manifest);
    restored=await launch(directory,{filename,extra});
    const reloaded=await fetch(restored.url+'/api/custody/handoff-1');
    assert.equal(reloaded.status,200);
    const history=await reloaded.json();
    assert.equal(history.events[0].after.phase,'airborne');
    assert.equal(history.events.length,2);
    assert.deepEqual(errors,[]);
    return {load,mode:service.manifest.mode,browser:engine.version(),rows:extra+8,evidence,
      api:service.traffic.filter(row=>row.path.startsWith('/api/')),recovered:history.number,
      result:{confirmed:2,laterRejected:rejected.code,downloaded:csv.includes('C10002')}};
  } finally {
    for (const context of active) await context.close();
    await restored?.close();
    await service.close();
    await rm(work,{recursive:true,force:true});
  }
}

async function jsonPost(url,path,payload) {
  const answer=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(payload)});
  return {status:answer.status,body:await answer.json()};
}

export async function exerciseReroute(engine,directory,load) {
  const work=await mkdtemp(join(tmpdir(),'cargo-reroute-'));
  const filename=join(work,'custody.json');
  const service=await launch(directory,{filename});
  const errors=[];
  let context;
  const started=[];
  try {
    const opened=await openPage(engine,service.url,load,errors);
    context=opened.context;
    const {page}=opened;
    const airborneDraft={station:'cgo',at:60,lines:[{barcode:'C10002',action:'load',reason:''}]};
    const airbornePreview=await jsonPost(service.url,'/api/preview',airborneDraft);
    assert.equal(airbornePreview.body.ready,true);
    const airborneConfirm=await jsonPost(service.url,'/api/confirm',
      {requestId:'pre-load',draft:airborneDraft,proof:airbornePreview.body.proof});
    assert.equal(airborneConfirm.status,201);

    const noticePayload={id:'stop-west-21',leg:'west-21',at:150,replacement:'west-22',reason:'operational'};
    performanceMark(page,'reroute-notice-start');
    const registered=await jsonPost(service.url,'/api/notices',noticePayload);
    assert.equal(registered.status,201);
    const candidateAnswer=await fetch(service.url+'/api/notices/stop-west-21');
    const candidates=await candidateAnswer.json();
    const eligible=candidates.candidates.filter(row=>row.eligible).map(row=>row.barcode);
    assert.ok(eligible.includes('C10003') && eligible.includes('C10006'));
    const airborneBefore=candidates.airborne;
    assert.equal(airborneBefore,1);

    await page.locator('#notice-open').click();
    await page.locator('#side[data-mode="notices"]').waitFor();
    await page.locator('[data-notice="stop-west-21"]').waitFor();
    await page.locator('[data-candidates="stop-west-21"]').click();
    await page.locator('#notice-candidates table, [data-notice] table').first().waitFor();
    await page.locator('#dismiss').click();

    const mixed=await jsonPost(service.url,'/api/preview',
      {station:'cgo',at:155,lines:[
        {barcode:'C10003',action:'reroute',reason:'stop-west-21'},
        {barcode:'C10002',action:'reroute',reason:'stop-west-21'}]});
    assert.equal(mixed.status,200);
    assert.equal(mixed.body.ready,false);
    assert.deepEqual(mixed.body.failures.map(item=>item.code),['PHASE']);
    assert.equal(mixed.body.events.length,1);

    const draft={station:'cgo',at:155,lines:eligible.slice(0,2).map(barcode=>
      ({barcode,action:'reroute',reason:'stop-west-21'}))};
    const preview=await jsonPost(service.url,'/api/preview',draft);
    assert.equal(preview.body.ready,true);
    const confirm=await jsonPost(service.url,'/api/confirm',
      {requestId:'browser-reroute',draft,proof:preview.body.proof});
    assert.equal(confirm.status,201);
    assert.equal(confirm.body.events.length,2);
    performanceMark(page,'reroute-confirm-ready');

    const retry=await jsonPost(service.url,'/api/confirm',
      {requestId:'browser-reroute',draft,proof:preview.body.proof});
    assert.equal(retry.body.repeated,true);
    assert.equal(retry.body.number,confirm.body.number);

    await page.locator('#scan-open').click();
    await page.locator('#side[data-mode="work"]').waitFor();
    await page.locator('#work-action').selectOption('reroute');
    await page.locator('#work-notice').selectOption('stop-west-21');
    await page.locator('#notice-candidates table').waitFor();
    const candidateText=await page.locator('#notice-candidates').textContent();
    assert.match(candidateText,/可改派|在途/);
    await page.locator('#dismiss').click();

    const queue=await (await fetch(service.url+'/api/queue')).json();
    const queueRaw=JSON.stringify(queue);
    assert.ok(!queueRaw.includes('stop-west-21') && !queueRaw.includes('originalLeg'));
    const detail=await (await fetch(service.url+'/api/cargo/lot-003')).json();
    assert.equal(detail.rerouted,true);
    assert.deepEqual(detail.route,['west-22']);
    const airborneDetail=await (await fetch(service.url+'/api/cargo/lot-002')).json();
    assert.equal(airborneDetail.position.phase,'airborne');
    assert.equal(airborneDetail.rerouted,false);
    const restored2=await launch(directory,{filename});
    started.push(restored2);
    const back=await (await fetch(restored2.url+'/api/notices')).json();
    assert.equal(back[0].id,'stop-west-21');
    const receipt=await (await fetch(restored2.url+'/api/custody/'+confirm.body.number)).json();
    assert.equal(receipt.events[0].notice,'stop-west-21');
    assert.deepEqual(errors,[]);
    const timing=await page.evaluate(()=>{
      const marks=performance.getEntriesByType('mark').filter(m=>m.name.startsWith('reroute-'));
      return Object.fromEntries(marks.map(m=>[m.name,m.startTime]));
    });
    return {load,mode:service.manifest.mode,browser:engine.version(),
      api:service.traffic.filter(row=>row.path.startsWith('/api/')),
      result:{eligible:eligible.length,airborneBefore,receipt:confirm.body.number,
        rejectedMixed:mixed.body.failures[0].code,queueLean:!queueRaw.includes('originalLeg')},
      timing,
      bytes:service.traffic.filter(row=>row.path.startsWith('/api/notices'))
        .reduce((sum,row)=>sum+row.bytes,0)};
  } finally {
    for (const item of started) await item.close();
    await context?.close();
    await service.close();
    await rm(work,{recursive:true,force:true});
  }
}

function performanceMark(page,name) {
  return page.evaluate(mark=>performance.mark(mark),name);
}
