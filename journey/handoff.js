import {CargoError,draftOf,proof,requireCargo} from './schema.js';
import {assessReroute,plannedRoute} from './notices.js';

export function initialCargo(spec) {
  return new Map([...spec.shipments].map(([id,row])=>[id,{
    id,index:0,phase:'waiting',custodian:spec.legs.get(row.legs[0]).from,
    revision:0,at:null,held:null,
  }]));
}

export function effectiveLeg(spec,row) {
  const route=plannedRoute(spec,row);
  return spec.legs.get(route[row.index]);
}

function exactStation(station,desired) {
  requireCargo(station===desired,'OTHER_STATION','需要在下一负责站点办理',409,{required:desired});
}

function inWindow(at,first,last) {
  requireCargo(at>=first && at<=last,'WINDOW','超出该段办理时间',409,{first,last});
}

export function advance(spec,row,work,line,notices=new Map()) {
  const {station,at}=work;
  const {action,reason}=line;
  const leg=effectiveLeg(spec,row);
  requireCargo(row.at===null || at>=row.at,'PAST_ACTION','不能早于上一交接时刻',409);
  const next={...row,revision:row.revision+1,at};
  if (action==='load') {
    requireCargo(row.phase==='waiting' || row.phase==='arrived','PHASE','货件当前不可装机',409);
    exactStation(station,leg.from);
    inWindow(at,leg.open,leg.closes);
    const suspended=[...notices.values()].find(notice=>notice.leg===leg.id);
    requireCargo(!suspended,'NOTICE','该航段已临时停班，未发走货件请办理改派',409,
      suspended ? {notice:suspended.id,replacement:suspended.replacement}:undefined);
    return {...next,phase:'airborne',custodian:leg.id};
  }
  if (action==='receive') {
    requireCargo(row.phase==='airborne','PHASE','只有已交运货件可接收',409);
    exactStation(station,leg.to);
    inWindow(at,leg.arrival,leg.lastReceive);
    const route=plannedRoute(spec,row);
    const further=route.length>row.index+1;
    return {...next,phase:further?'arrived':'finished',custodian:station,index:row.index+Number(further)};
  }
  if (action==='hold') {
    requireCargo(['waiting','arrived'].includes(row.phase),'PHASE','该货件不能在当前状态暂停',409);
    exactStation(station,row.custodian);
    return {...next,phase:'held',held:{from:row.phase,reason,at}};
  }
  if (action==='reroute') {
    const notice=notices.get(reason);
    const target=assessReroute(spec,row,line,notice);
    return {...next,phase:'waiting',custodian:target.replacement.from,route:target.route,
      reroute:{from:notice.leg,to:target.replacement.id,notice:reason,at}};
  }
  requireCargo(row.phase==='held','PHASE','该货件没有待解除的暂停',409);
  exactStation(station,row.custodian);
  return {...next,phase:row.held.from,held:null};
}

function assessOne(spec,current,work,line,seen,notices) {
  const key=spec.scans.get(line.barcode);
  requireCargo(key,'UNKNOWN_LABEL','找不到该扫码标签',404);
  const row=current.get(key);
  requireCargo(!seen.has(key),'DUPLICATE_DRAFT','同一货件在本组重复扫描',409);
  seen.add(key);
  const next=advance(spec,row,work,line,notices);
  const eventLeg=line.action==='reroute' ? notices.get(line.reason).leg : effectiveLeg(spec,row).id;
  return {
    id:key,barcode:line.barcode,action:line.action,reason:line.reason,station:work.station,
    leg:eventLeg,at:work.at,before:row,after:next,
    ...(line.action==='reroute' ? {originalLeg:eventLeg,newLeg:next.reroute.to,
      notice:line.reason}:{}),
  };
}

export function inspectDraft(spec,current,input,notices=new Map()) {
  const draft=draftOf(input);
  requireCargo(spec.stations.has(draft.station),'STATION','站点不存在',404);
  const seen=new Set();
  const events=[];
  const failures=[];
  for (const [index,line] of draft.lines.entries()) {
    try {
      events.push(assessOne(spec,current,draft,line,seen,notices));
    } catch (error) {
      if (!(error instanceof CargoError)) throw error;
      failures.push({index,barcode:line.barcode,code:error.code,message:error.message,
        ...(error.detail ? {detail:error.detail}: {})});
    }
  }
  const ready=failures.length===0;
  return {draft,events,failures,ready,proof:ready ? proof({station:draft.station,events}):null};
}
