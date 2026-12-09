import {n as node,b as api,s as select,c as button,l as label,f as fill,d as listTable,p as phaseLabel,m as minuteText,a as actionLabel,k as kindLabel}from'./overview-c6f3919e.js';function stationName(stations,id) {
  return stations.find(item=>item.id===id)?.label ?? id;
}

function showCargo(host,record,stations) {
  const {shipment,position,trail,legs}=record;
  const status=node('p',phaseLabel[position.phase]+' · '+stationName(stations,position.custodian),
    {id:'detail-current','data-phase':position.phase});
  const path=listTable(['航段','发到站','接收窗口'],legs.map(leg=>[
    leg.id,stationName(stations,leg.from)+' → '+stationName(stations,leg.to),
    minuteText(leg.arrival)+' 至 '+minuteText(leg.lastReceive),
  ]));
  const rows=trail.map(item=>[item.number,actionLabel[item.action],
    phaseLabel[item.now],minuteText(item.at),item.notice ? '通知 '+item.notice : (item.reason || '—')]);
  const rerouteNote=record.rerouted ? node('p','改派货件 · 原始路径 '+
    record.originalLegs.join(' → ')+' · 当前路径 '+record.route.join(' → '),
    {class:'reroute-note','data-rerouted':'true'}) : null;
  host.replaceChildren(node('h3',shipment.title),
    node('p',shipment.barcode+' · '+kindLabel[shipment.kind]+' · '+shipment.pieces+' 箱 · '+shipment.ref),
    status,...(rerouteNote ? [rerouteNote]:[]),path,node('h3','已确认流转'),rows.length ? listTable(['凭证','动作','阶段','时刻','原因'],rows) :
      node('p','暂无已确认交接'));
}

function openDetail(host,{id,filters}) {
  const controller=new AbortController();
  host.replaceChildren(node('p','正在查询货件',{role:'status'}));
  api('/api/cargo/'+encodeURIComponent(id),{signal:controller.signal}).then(view=>{
    if (controller.signal.aborted) return;
    showCargo(host,view,filters.stations);
    performance.mark('cargo-data-ready');
  }).catch(error=>{
    if (!controller.signal.aborted) host.replaceChildren(node('p',error.message,{role:'alert'}));
  });
  return ()=>controller.abort();
}

function openRecords(host,{station,filters}) {
  const listController=new AbortController();
  const first=node('p','正在读取凭证',{role:'status'});
  const panel=node('section','',{id:'evidence-result'});
  const recent=node('div');
  const balances=node('section','',{id:'station-balance'});
  const choice=select('balance-station',filters.stations);
  if (station) choice.value=station;
  const start=node('input','',{id:'balance-first',type:'number',min:0,max:10080,value:0});
  const end=node('input','',{id:'balance-last',type:'number',min:0,max:10080,value:1440});
  const run=button('核对站点台账',balance,{id:'balance'});
  const field=node('div','',{class:'fields'});
  field.append(label('站点',choice),label('起始分钟',start),label('截止分钟',end),run);
  let request;
  let balanceRequest;
  host.replaceChildren(first,recent,panel,node('h3','站点班次台账'),field,balances);

  async function balance() {
    balanceRequest?.abort();
    const controller=balanceRequest=new AbortController();
    const args=new URLSearchParams({station:choice.value,first:start.value,last:end.value});
    balances.replaceChildren(node('p','正在核对台账'));
    try {
      const view=await api('/api/balance?'+args,{signal:controller.signal});
      if (controller.signal.aborted) return;
      const shifts=view.activity.map(row=>[actionLabel[row.id],row.tickets,row.pieces]);
      const unclosed=view.overdue.map(row=>[phaseLabel[row.id],row.tickets,row.pieces]);
      const exceptions=view.held.map(row=>[row.barcode,row.reason,minuteText(row.since),row.leg]);
      balances.replaceChildren(node('p','台账版本 '+view.revision+' · 本区间正式凭证 '+view.receiptCount+' 份'),
        listTable(['班次动作','票次','箱次'],shifts),
        listTable(['当前逾期货态','票数','箱数'],unclosed),
        listTable(['暂停标签','原因','暂停开始','航段'],exceptions));
      balances.dataset.revision=view.revision;
    } catch (error) {
      if (!controller.signal.aborted) balances.replaceChildren(node('p',error.message,{role:'alert'}));
    }
  }
  async function open(number) {
    request?.abort();
    const controller=request=new AbortController();
    panel.replaceChildren(node('p','正在读取明细'));
    try {
      const selected=await api('/api/custody/'+number,{signal:controller.signal});
      if (controller.signal.aborted) return;
      panel.replaceChildren(node('h3',selected.number),listTable(['标签','动作','结束阶段','责任方'],
        selected.events.map(row=>[row.barcode,actionLabel[row.action],phaseLabel[row.after.phase],
          stationName(filters.stations,row.after.custodian)])),
        node('a','下载凭证',{href:'/api/custody/'+number+'.csv',download:''}));
      panel.dataset.receipt=number;
    } catch (error) {
      if (!controller.signal.aborted) panel.replaceChildren(node('p',error.message,{role:'alert'}));
    }
  }
  api('/api/custody?station='+encodeURIComponent(station),{signal:listController.signal}).then(items=>{
    if (listController.signal.aborted) return;
    first.textContent=items.length?'近 '+items.length+' 份凭证':'该站暂无凭证';
    recent.replaceChildren(...items.map(item=>button(item.number+' · '+item.count+' 票',()=>open(item.number),
      {'data-evidence':item.number})));
    performance.mark('log-data-ready');
  }).catch(error=>{
    if (!listController.signal.aborted) first.textContent=error.message;
  });
  return ()=>{listController.abort();request?.abort();balanceRequest?.abort();};
}

function openNotices(host,{filters}) {
  const controller=new AbortController();
  const legPick=select('notice-leg',[]);
  const replacePick=select('notice-replacement',[]);
  const idInput=node('input','',{id:'notice-id',maxlength:48,placeholder:'例如 stop-west-21',value:'stop-west-21'});
  const atInput=node('input','',{id:'notice-at',type:'number',min:0,max:10080,value:150});
  const reasonPick=select('notice-reason',[
    {id:'operational',label:'运营调整'},{id:'weather',label:'天气原因'},{id:'mechanical',label:'机务检查'}]);
  const status=node('p','正在读取航段',{role:'status'});
  const list=node('section','',{id:'notice-list'});
  const submit=button('登记停班通知',registerNotice,{id:'notice-submit',class:'primary'});
  const field=node('div','',{class:'fields'});
  field.append(label('通知编号',idInput),label('停班航段',legPick),label('改派航段',replacePick),
    label('通知时刻',atInput),label('停班原因',reasonPick),submit);
  host.replaceChildren(node('p','登记后该航段未发走货件只能改派，已交运货件仍由原接收站按历史凭证接收'),
    field,status,list);

  async function loadLegs() {
    const legs=await api('/api/options',{signal:controller.signal});
    if (controller.signal.aborted) return;
    return legs;
  }
  loadLegs().then(options=>{
    if (controller.signal.aborted || !options) return;
    fill(legPick,options.legs ?? []);
    fill(replacePick,options.legs ?? []);
    renderList();
  }).catch(error=>{if(!controller.signal.aborted) status.textContent=error.message;});

  async function renderList() {
    try {
      const items=await api('/api/notices',{signal:controller.signal});
      if (controller.signal.aborted) return;
      status.textContent='已登记 '+items.length+' 份停班通知';
      list.replaceChildren(...items.map(item=>{
        const row=node('div','',{class:'notice-row','data-notice':item.id});
        row.append(node('strong',item.id),node('span',item.leg+' → '+item.replacement),
          button('查看候选',()=>showCandidates(item.id),{'data-candidates':item.id}));
        return row;
      }));
    } catch (error) {
      if (!controller.signal.aborted) status.textContent=error.message;
    }
  }

  async function showCandidates(id) {
    const view=await api('/api/notices/'+encodeURIComponent(id),{signal:controller.signal});
    if (controller.signal.aborted) return;
    const target=list.querySelector('[data-notice="'+id+'"]');
    const table=listTable(['标签','货态','改派判断'],view.candidates.map(item=>[
      item.barcode,item.phase==='airborne'?'已交运':'待装机',
      item.phase==='airborne'?'已在途 · 原站历史凭证接收':
        item.eligible?'可改派 · '+item.replacement:'不可改派 · '+item.message]));
    target.append(table);
  }

  async function registerNotice() {
    submit.disabled=true;
    try {
      const answer=await api('/api/notices',{signal:controller.signal,data:{
        id:idInput.value.normalize('NFKC').trim(),leg:legPick.value,at:atInput.valueAsNumber,
        replacement:replacePick.value,reason:reasonPick.value}});
      status.textContent='已登记 '+answer.id;
      await renderList();
    } catch (error) {
      if (!controller.signal.aborted) status.textContent=error.message;
    } finally {
      submit.disabled=false;
    }
  }
  return ()=>controller.abort();
}export{openDetail,openNotices,openRecords};