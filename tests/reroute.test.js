import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {network} from '../journey/network.js';
import {demoNetwork} from '../journey/demo.js';
import {custody} from '../desk/ledger.js';
import {launch} from '../desk/http.js';
import {assemble} from '../delivery/build.js';
import {inspectDraft,initialCargo} from '../journey/handoff.js';

const demo=demoNetwork();
const line=(barcode,action='load',reason='')=>({barcode,action,reason});
const group=(station,at,...lines)=>({station,at,lines});
const notice=(overrides={})=>({id:'stop-west-21',leg:'west-21',at:150,
  replacement:'west-22',reason:'operational',...overrides});

async function disk(t) {
  const dir=await mkdtemp(join(tmpdir(),'cargo-reroute-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return join(dir,'custody.json');
}
function command(store,requestId,draft) {
  const view=store.preview(draft);
  assert.equal(view.ready,true,JSON.stringify(view.failures));
  return {requestId,draft,proof:view.proof};
}
async function register(store,overrides={}) {
  return store.notice(notice(overrides));
}

test('停班通知校验同源后续航班、窗口与重复登记',async()=>{
  const desk=await custody(demo);
  const bad=[
    notice({leg:'unknown'}),notice({replacement:'east-07'}),
    notice({replacement:'west-21'}),notice({replacement:'return-18'}),
    notice({at:300}),notice({reason:'strike'}),
  ];
  for (const input of bad) {
    assert.throws(()=>desk.notice(input),
      {code:input.reason==='strike'?'INPUT':'NOTICE'});
  }
  const saved=await register(desk);
  assert.deepEqual(Object.keys(saved).sort(),['at','id','leg','reason','replacement']);
  assert.throws(()=>desk.notice(notice()),{code:'NOTICE'});
  assert.deepEqual(desk.notices().map(item=>item.id),['stop-west-21']);
});

test('候选清单辨认在途、待改派和暂停货，不改动任何货态',async()=>{
  const desk=await custody(demo);
  await desk.commit(command(desk,'ship-1',group('cgo',60,line('C10001'))));
  await desk.commit(command(desk,'hold-6',group('cgo',70,line('C10006','hold','damage'))));
  await register(desk);
  const view=desk.candidates('stop-west-21');
  const byBarcode=Object.fromEntries(view.candidates.map(item=>[item.barcode,item]));
  assert.equal(view.airborne,1);
  assert.equal(view.eligible,2);
  assert.equal(byBarcode.C10001.eligible,false);
  assert.equal(byBarcode.C10001.code,'ALREADY_AIRBORNE');
  assert.equal(byBarcode.C10006.eligible,false);
  assert.equal(byBarcode.C10006.code,'NOT_WAITING');
  assert.equal(byBarcode.C10005.eligible,false);
  assert.equal(byBarcode.C10005.code,'NOTICE_PATH');
  assert.equal(byBarcode.C10002.replacement,'west-22');
  assert.deepEqual(byBarcode.C10002.route,['west-22']);
  assert.deepEqual(byBarcode.C10003.route,['west-22']);
  assert.equal(desk.cargo('lot-002').position.phase,'waiting');
  assert.equal(desk.cargo('lot-002').position.reroute,undefined);
  assert.throws(()=>desk.candidates('missing'),{code:'NOTICE',status:404});
});

test('停班航段拒绝装机，改派成功并保留原航段、新航段与通知依据',async()=>{
  const desk=await custody(demo);
  await register(desk);
  const blocked=desk.preview(group('cgo',155,line('C10002')));
  assert.equal(blocked.ready,false);
  assert.equal(blocked.failures[0].code,'NOTICE');
  assert.deepEqual(blocked.failures[0].detail,{notice:'stop-west-21',replacement:'west-22'});
  const draft=group('cgo',155,line('C10002','reroute','stop-west-21'),
    line('C10003','reroute','stop-west-21'));
  const receipt=await desk.commit(command(desk,'reroute-two',draft));
  assert.equal(receipt.number,'handoff-1');
  const event=receipt.events[0];
  assert.equal(event.originalLeg,'west-21');
  assert.equal(event.newLeg,'west-22');
  assert.equal(event.notice,'stop-west-21');
  assert.equal(event.after.custodian,'cgo');
  assert.deepEqual(event.after.route,['west-22']);
  assert.equal(event.after.phase,'waiting');
  assert.equal(event.after.reroute.from,'west-21');
  const detail=desk.cargo('lot-002');
  assert.equal(detail.rerouted,true);
  assert.deepEqual(detail.originalLegs,['west-21']);
  assert.deepEqual(detail.route,['west-22']);
  assert.deepEqual(detail.trail.map(item=>item.action),['reroute']);
  assert.equal(detail.trail[0].notice,'stop-west-21');
  const csv=desk.download(receipt.number);
  assert.match(csv,/停班改派/);
  assert.match(csv,/west-21 → west-22/);
  assert.match(csv,/通知 stop-west-21/);
});

test('夹有已交运货件的整组失败，在途货不被静默改回未发',async()=>{
  const desk=await custody(demo);
  await desk.commit(command(desk,'ship-1',group('cgo',60,line('C10001'))));
  await register(desk);
  const mixed=desk.preview(group('cgo',155,line('C10002','reroute','stop-west-21'),
    line('C10001','reroute','stop-west-21')));
  assert.equal(mixed.ready,false);
  assert.deepEqual(mixed.failures.map(item=>[item.barcode,item.code]),[['C10001','PHASE']]);
  assert.equal(mixed.events.length,1);
  assert.equal(desk.cargo('lot-001').position.phase,'airborne');
  assert.equal(desk.cargo('lot-002').position.phase,'waiting');
  assert.equal(desk.cargo('lot-002').position.reroute,undefined);
});

test('确认前被另班暂停的货件返回409且保持暂停，解封后才能改派',async()=>{
  const desk=await custody(demo);
  await register(desk);
  const draft=group('cgo',157,line('C10006','reroute','stop-west-21'));
  const stale=command(desk,'stale-reroute',draft);
  await desk.commit(command(desk,'other-hold',group('cgo',156,line('C10006','hold','damage'))));
  let conflict;
  await assert.rejects(desk.commit(stale),error=>{conflict=error;return error.code==='DRAFT_CHANGED';});
  assert.deepEqual(conflict.detail.failures.map(item=>item.code),['PHASE']);
  const held=desk.cargo('lot-006').position;
  assert.equal(held.phase,'held');
  assert.equal(held.reroute,undefined);
  await desk.commit(command(desk,'release-6',group('cgo',159,line('C10006','release','cleared'))));
  const fresh=await desk.commit(command(desk,'fresh-reroute',
    group('cgo',160,line('C10006','reroute','stop-west-21'))));
  assert.equal(fresh.events[0].newLeg,'west-22');
  assert.equal(desk.state().revision,3);
});

test('候选取消与同编号重试都不会产生第二份有效交接',async()=>{
  const desk=await custody(demo);
  await register(desk);
  const abandoned=command(desk,'cancelled-candidate',
    group('cgo',155,line('C10003','reroute','stop-west-21')));
  assert.equal(abandoned.proof.length,64);
  const actual=command(desk,'actual-reroute',
    group('cgo',158,line('C10003','reroute','stop-west-21')));
  const first=await desk.commit(actual);
  const retry=await desk.commit(actual);
  assert.equal(retry.repeated,true);
  assert.equal(retry.number,first.number);
  assert.deepEqual(desk.journal('cgo',20).map(row=>row.number),[first.number]);
  await assert.rejects(desk.commit({...abandoned,requestId:'actual-reroute'}),{code:'REQUEST_USED'});
});

test('两段货改派后沿新路径接转，原接收站仍按历史凭证接收在途货',async()=>{
  const desk=await custody(demo);
  await desk.commit(command(desk,'ship-2',group('cgo',60,line('C10002'))));
  await register(desk);
  await desk.commit(command(desk,'reroute-3',
    group('cgo',155,line('C10003','reroute','stop-west-21'))));
  await desk.commit(command(desk,'load-22',
    group('cgo',200,line('C10003','load'))));
  const atLux=await desk.commit(command(desk,'receive-lux',group('lux',600,line('C10002','receive'))));
  assert.equal(atLux.events[0].after.phase,'finished');
  const atFra=await desk.commit(command(desk,'receive-fra',group('fra',650,line('C10003','receive'))));
  assert.equal(atFra.events[0].after.phase,'finished');
  assert.equal(atFra.events[0].after.custodian,'fra');
  await desk.commit(command(desk,'lot8-load',group('cgo',200,line('C10008'))));
  const hub=await desk.commit(command(desk,'lot8-fra',group('fra',650,line('C10008','receive'))));
  assert.equal(hub.events[0].after.phase,'arrived');
  await desk.commit(command(desk,'lot8-08',group('fra',750,line('C10008','load'))));
  const done=await desk.commit(command(desk,'lot8-bud',group('bud',980,line('C10008','receive'))));
  assert.equal(done.events[0].after.phase,'finished');
  assert.equal(done.events[0].after.custodian,'bud');
});

test('重启后通知与改派凭证可重放，原站点和新站点分别看待办，普通队列不带改派历史',async t=>{
  const filename=await disk(t);
  let desk=await custody(demo,{filename});
  await desk.commit(command(desk,'ship-1',group('cgo',60,line('C10001'))));
  await register(desk);
  await desk.commit(command(desk,'reroute-2',
    group('cgo',155,line('C10002','reroute','stop-west-21'))));
  await desk.commit(command(desk,'load-22',group('cgo',200,line('C10002','load'))));
  const restored=await custody(demo,{filename});
  const back=restored.notices()[0];
  assert.equal(back.id,'stop-west-21');
  assert.equal(back.replacement,'west-22');
  assert.equal(back.restored,true);
  const receipt=await restored.receipt('handoff-2');
  assert.equal(receipt.events[0].newLeg,'west-22');
  const origin=restored.queue({station:'cgo'});
  const frankfurt=restored.queue({station:'fra',phase:'airborne'});
  const luxembourg=restored.queue({station:'lux',phase:'airborne'});
  assert.ok(!origin.rows.some(row=>row.barcode==='C10002'));
  assert.deepEqual(frankfurt.rows.map(row=>row.barcode),['C10002']);
  assert.deepEqual(luxembourg.rows.map(row=>row.barcode),['C10001']);
  const row=frankfurt.rows[0];
  assert.equal(row.leg,'west-22');
  assert.equal(row.rerouted,true);
  assert.equal('route' in row,false);
  assert.equal('reroute' in row,false);
  assert.equal('trail' in row,false);
  assert.match(restored.download('handoff-2'),/通知 stop-west-21/);
});

test('自建目录验证货类不符与改派后无法衔接的候选拒绝',()=>{
  const stations=[
    {id:'a',label:'甲站',offset:0},{id:'b',label:'乙站',offset:0},{id:'c',label:'丙站',offset:0},
  ];
  const legs=[
    {id:'l1',from:'a',to:'b',open:10,closes:100,arrival:200,lastReceive:240,kinds:['standard','cool']},
    {id:'l2',from:'a',to:'c',open:120,closes:180,arrival:260,lastReceive:300,kinds:['standard']},
    {id:'l3',from:'b',to:'c',open:250,closes:320,arrival:400,lastReceive:440,kinds:['standard']},
  ];
  const cargo=[
    {id:'s1',barcode:'C10001',title:'温控货',kind:'cool',pieces:1,legs:['l1'],ref:'r1'},
    {id:'s2',barcode:'C10002',title:'两段普货',kind:'standard',pieces:1,legs:['l1','l3'],ref:'r2'},
  ];
  const spec=network({stations,legs,cargo});
  const rows=initialCargo(spec);
  const stop={id:'n1',leg:'l1',at:110,replacement:'l2',reason:'operational'};
  const kindFail=inspectDraft(spec,rows,group('a',130,line('C10001','reroute','n1')),new Map([['n1',stop]]));
  assert.equal(kindFail.failures[0].code,'NOTICE_KIND');
  const pathFail=inspectDraft(spec,rows,group('a',130,line('C10002','reroute','n1')),new Map([['n1',stop]]));
  assert.equal(pathFail.failures[0].code,'NOTICE_PATH');
});

test('HTTP 入口提供通知登记、候选查询，普通状态响应保持精简',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'cargo-reroute-http-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const manifest=await assemble(directory);
  const desk=await launch(directory,{filename:join(directory,'custody.json')});
  t.after(()=>desk.close());
  const post=(path,payload)=>fetch(desk.url+path,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const created=await post('/api/notices',notice());
  assert.equal(created.status,201);
  assert.equal((await created.json()).id,'stop-west-21');
  const candidates=await (await fetch(desk.url+'/api/notices/stop-west-21')).json();
  assert.equal(candidates.candidates.length,5);
  assert.equal(candidates.eligible,3);
  assert.deepEqual(candidates.candidates.filter(c=>!c.eligible).map(c=>c.code),
    ['NOTICE_PATH','NOTICE_PATH']);
  assert.equal((await fetch(desk.url+'/api/notices/none')).status,404);
  const draft=group('cgo',155,line('C10003','reroute','stop-west-21'));
  const preview=await (await post('/api/preview',draft)).json();
  const confirm=await post('/api/confirm',{requestId:'http-reroute',draft,proof:preview.proof});
  assert.equal(confirm.status,201);
  const queue=await (await fetch(desk.url+'/api/queue?station=cgo')).json();
  const target=queue.rows.find(row=>row.barcode==='C10003');
  assert.equal(target.rerouted,true);
  const raw=await (await fetch(desk.url+'/api/queue?station=cgo')).text();
  assert.ok(!raw.includes('stop-west-21'));
  assert.ok(!raw.includes('originalLeg'));
  assert.equal(manifest.mode,'split');
});
