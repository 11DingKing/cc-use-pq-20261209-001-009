import {noticeOf,requireCargo} from './schema.js';
import {effectiveLeg} from './handoff.js';

export function plannedRoute(spec,row) {
  const shipment=spec.shipments.get(row.id);
  return row.route ?? shipment.legs;
}

export function createNotice(spec,current,input) {
  const notice=noticeOf(input);
  const suspended=spec.legs.get(notice.leg);
  requireCargo(suspended,'NOTICE','停班航段未登记',404);
  const replacement=spec.legs.get(notice.replacement);
  requireCargo(replacement,'NOTICE','改派航段未登记',404);
  requireCargo(replacement.from===suspended.from,'NOTICE','改派航段必须从同一发出站起飞',409);
  requireCargo(replacement.id!==suspended.id,'NOTICE','改派航段不能与停班航段相同',409);
  requireCargo(replacement.kinds.length>0 && replacement.closes>notice.at,
    'NOTICE','改派航段截收窗口已经关闭',409);
  requireCargo(replacement.open>=suspended.closes,'NOTICE','改派航段必须是停班后的后续航班',409);
  requireCargo(!current.has(notice.id),'NOTICE','该停班通知已登记',409,{id:notice.id});
  return notice;
}

function targetFor(spec,row,notice) {
  const route=plannedRoute(spec,row);
  const position=route.indexOf(notice.leg);
  requireCargo(position>=0,'NOTICE','该货件不在停班航段上',409,{notice:notice.id});
  const replacement=spec.legs.get(notice.replacement);
  const shipment=spec.shipments.get(row.id);
  requireCargo(replacement.kinds.includes(shipment.kind),'NOTICE_KIND','改派航段不承接该货类',409);
  const following=route[position+1];
  if (following) {
    const nextLeg=spec.legs.get(following);
    requireCargo(replacement.to===nextLeg.from && replacement.lastReceive<=nextLeg.closes,
      'NOTICE_PATH','改派后无法衔接后续航段',409,{reconnect:following});
  }
  requireCargo(row.at===null || replacement.open>=row.at,'WINDOW','改派航段窗口早于上一交接时刻',409,
    {first:replacement.open,last:replacement.closes});
  const nextRoute=route.toSpliced(position,1,replacement.id);
  return {replacement,route:nextRoute};
}

export function assessReroute(spec,row,line,notice) {
  requireCargo(notice && notice.id===line.reason,'NOTICE','改派依据的停班通知不存在',404);
  requireCargo(row.phase==='waiting','PHASE','已交运或非待装货件不能改派，请核对货态',409);
  const route=plannedRoute(spec,row);
  requireCargo(route[row.index]===notice.leg,'NOTICE','该货件当前航段与停班通知不符',409,
    {leg:route[row.index]});
  return targetFor(spec,row,notice);
}

export function noticeCandidates(spec,state,notice) {
  const rows=[];
  for (const row of state.rows.values()) {
    const shipment=spec.shipments.get(row.id);
    const leg=effectiveLeg(spec,row);
    if (leg.id!==notice.leg) continue;
    const item={id:row.id,barcode:shipment.barcode,title:shipment.title,kind:shipment.kind,
      pieces:shipment.pieces,phase:row.phase,leg:leg.id,revision:row.revision};
    if (row.phase!=='waiting') {
      item.eligible=false;
      item.code=row.phase==='airborne'?'ALREADY_AIRBORNE':'NOT_WAITING';
      item.message=row.phase==='airborne'?'该票已交运，原接收站按历史凭证接收':'当前货态不允许改派';
    } else {
      try {
        const target=targetFor(spec,row,notice);
        item.eligible=true;
        item.replacement=target.replacement.id;
        item.route=target.route;
      } catch (error) {
        item.eligible=false;
        item.code=error.code;
        item.message=error.message;
        if (error.detail) item.detail=error.detail;
      }
    }
    rows.push(item);
  }
  rows.sort((a,b)=>a.id.localeCompare(b.id));
  return {notice,candidates:rows,
    eligible:rows.filter(row=>row.eligible).length,
    airborne:rows.filter(row=>row.phase==='airborne').length};
}
