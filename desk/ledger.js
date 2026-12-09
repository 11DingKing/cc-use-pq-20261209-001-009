import {CargoError,code,commitOf,proof,requireCargo} from '../journey/schema.js';
import {initialCargo,inspectDraft} from '../journey/handoff.js';
import {cargoDetail,journal,queue,summarize} from '../journey/board.js';
import {stationBalance} from '../journey/reconcile.js';
import {receiptCsv} from '../journey/receipt.js';
import {createNotice,noticeCandidates} from '../journey/notices.js';
import {archive} from './persistence.js';

function blank(spec) {
  return {rows:initialCargo(spec),revision:0,editions:new Map(),requests:new Map(),notices:new Map()};
}

function accepted(state,request,view) {
  return {number:'handoff-'+(state.revision+1),requestId:request.requestId,
    revision:state.revision+1,station:request.draft.station,at:request.draft.at,events:view.events};
}

function promote(before,request,report) {
  const rows=new Map(before.rows);
  for (const event of report.events) rows.set(event.id,event.after);
  const editions=new Map(before.editions).set(report.number,report);
  const requests=new Map(before.requests).set(request.requestId,{key:proof(request),number:report.number});
  return {rows,editions,requests,notices:before.notices,revision:report.revision};
}

function replayNoticeIndex(records) {
  const notices=new Map();
  for (const item of records) {
    for (const event of item.report.events) {
      if (event.action!=='reroute' || notices.has(event.notice)) continue;
      notices.set(event.notice,{
        id:event.notice,leg:event.originalLeg,at:item.request.draft.at,
        replacement:event.newLeg,reason:'operational',restored:true,
      });
    }
  }
  return notices;
}

function replay(spec,records) {
  let state=blank(spec);
  const allNotices=replayNoticeIndex(records);
  for (const item of records) {
    const commit=commitOf(item.request);
    const active=new Map([...allNotices].filter(([,notice])=>notice.at<=commit.draft.at));
    const view=inspectDraft(spec,state.rows,commit.draft,active);
    const expected=accepted(state,commit,view);
    requireCargo(!state.requests.has(commit.requestId) && view.ready && view.proof===commit.proof &&
      proof(expected)===proof(item.report),'ARCHIVE','交接历史不能按原货态重放',500);
    state=promote(state,commit,expected);
    state.notices=active;
  }
  state.notices=allNotices;
  return state;
}

export async function custody(spec,options={}) {
  const archiveFile=await archive(options.filename,spec.digest,options.writer);
  let entries=archiveFile.entries;
  let state;
  try {
    state=replay(spec,entries);
  } catch (error) {
    if (error.code==='ARCHIVE') throw error;
    throw new CargoError('ARCHIVE','交接记录格式与已登记规则不符',500);
  }
  let chain=Promise.resolve();

  function get(number) {
    const item=state.editions.get(code(number,'交接凭证编号'));
    requireCargo(item,'UNKNOWN_RECEIPT','没有这份交接凭证',404);
    return item;
  }

  function registerNotice(input) {
    const notice=createNotice(spec,state.notices,input);
    state.notices.set(notice.id,notice);
    return structuredClone(notice);
  }

  function commit(input) {
    const request=commitOf(input);
    const action=chain.then(async ()=>{
      const prior=state.requests.get(request.requestId);
      if (prior) {
        requireCargo(prior.key===proof(request),'REQUEST_USED','确认编号与原请求内容不同',409);
        return {...structuredClone(get(prior.number)),repeated:true};
      }
      const view=inspectDraft(spec,state.rows,request.draft,state.notices);
      requireCargo(view.ready && view.proof===request.proof,'DRAFT_CHANGED','货态或交接资格发生变化，请重新核对',
        409,view);
      const report=accepted(state,request,view);
      const next=[...entries,{request,report}];
      await archiveFile.save(next);
      state=promote(state,request,report);
      entries=next;
      return {...structuredClone(report),repeated:false};
    });
    chain=action.then(()=>undefined,()=>undefined);
    return action;
  }

  return {
    commit,
    preview(input) {
      return structuredClone(inspectDraft(spec,state.rows,input,state.notices));
    },
    notice(input) {
      return registerNotice(input);
    },
    notices() {
      return [...state.notices.values()].map(notice=>structuredClone(notice));
    },
    candidates(id) {
      const notice=state.notices.get(code(id,'通知编号'));
      requireCargo(notice,'NOTICE','停班通知不存在',404);
      return structuredClone(noticeCandidates(spec,state,notice));
    },
    state() {
      return summarize(spec,state);
    },
    queue(query) {
      return queue(spec,state,query);
    },
    cargo(id) {
      return structuredClone(cargoDetail(spec,state,id));
    },
    balance(input) {
      return stationBalance(spec,state,input);
    },
    journal(station,limit) {
      return journal(spec,state,station,limit);
    },
    receipt(number) {
      return structuredClone(get(number));
    },
    download(number) {
      return receiptCsv(get(number),spec);
    },
  };
}
