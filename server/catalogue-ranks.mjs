// The main catalogue owns access, membership and source order. A settled
// index can supply the matching authors, never another folder's ranking.
import assert from 'node:assert/strict';
import {setImmediate as turn} from 'node:timers/promises';
import {indexOperations as catalogue} from './catalogue.mjs';

const defaults=catalogue.scopeOptions({}).filter;
const plain=filter=>JSON.stringify(filter)===JSON.stringify(defaults);
const supported=scope=>(scope.source==='total'||/^folder:\d+$/.test(scope.source))&&
  scope.filter.content==='all'&&scope.filter.downloaded==='all'&&scope.filter.source==='all';
const order='generation DESC,position,work,ordinal';
const last='generation,position DESC,work DESC,ordinal DESC';
function answer(items,page){
  return {items:items.slice(0,50),hasMore:items.length>50,page};
}

// One verified read is sufficient when the first 1024 pre-ranked
// identities already prove a complete page, including the overflow row.
export function rankedHead(side,{q,page,offset}){
  if(offset)return;
  const head=side.prepare('SELECT author,label,instr(words,?) FROM choices ORDER BY '+order+' LIMIT 1024');
  head.setReturnArrays(true);
  const items=[];
  let n=0;
  for(const [id,label,match] of head.iterate(Buffer.from(q))){
    n++;
    if(match)items.push([id,label]);
    if(items.length===51)return answer(items,page);
  }
  if(n<1024)return answer(items,page);
}

// The caller supplies hits from its authorized main read. Never populate or
// overwrite the session cache from this connection. An undefined page asks
// the caller to run the original author scan under the same revision.
export async function prepareAuthors(db,side,state,owns,available,input,{signal,guard,knownHits}={}){
  assert.equal(typeof guard,'function');
  const {scope}=catalogue.choiceOptions({...input,kind:'authors'});
  function authorize(){
    signal?.throwIfAborted();
    assert.ok(!guard()?.then);
  }
  authorize();
  const revision=catalogue.catalogueRevision(db),stamp=state.get()?.stamp;
  function check(){
    authorize();
    if(!owns()||db.isTransaction||!available()||catalogue.catalogueRevision(db)!==revision||state.get()?.stamp!==stamp)
      throw Object.assign(Error('author view changed'),{code:'CATALOGUE_CHANGED',status:409});
  }
  const pause=async()=>{
    await turn();
    check();
  };

  async function selected(hits){
    const filter={...scope.filter,query:''};
    const covered=scope.source==='total'?'1':
      "EXISTS(SELECT 1 FROM source_members a WHERE a.source_id='total' AND a.work_id=m.work_id)";
    const found=[];
    let cursor,index=0;
    while(!hits||index<hits.length){
      const range=hits?{sql:'',args:[]}:catalogue.workRange(db,scope.source,cursor,512);
      const ids=hits?JSON.stringify(hits.slice(index,index+512)):undefined;
      const {from,args}=catalogue.build({...scope,filter,sort:'original',credits:true},undefined,undefined,ids);
      const take=db.prepare('SELECT m.work_id tie,m.order_generation generation,m.position position,'+
        covered+' present'+from+range.sql);
      take.setReadBigInts(true);
      for(const row of take.iterate(...args,...range.args)){
        if(!row.present)return;
        found.push(row);
      }
      index+=512;
      cursor=range.next;
      if(!hits&&cursor===undefined)break;
      await pause();
    }
    // Filtering by work key does not give the source's display order.
    // Merge short sorted runs with the production rank comparator.
    const sorted=await catalogue.sortedChoices(found,(a,b)=>catalogue.earlier(a,b)?-1:catalogue.earlier(b,a)?1:0,
      '',Infinity,pause);
    return sorted.map(row=>row.tie);
  }

  async function subset(ids,{q,page,offset},mode,allHits){
    const intersect=mode==='intersect';
    const workIndex=intersect&&!allHits?new Map():null;
    if(workIndex)for(let i=0;i<ids.length;i++){
      if(i&&i%4096===0)await pause();
      workIndex.set(ids[i],i);
    }
    const seen=new Map(),items=[];
    const sql='SELECT c.author'+(intersect?'':',c.label,c.words')+
      ' FROM json_each(?) j CROSS JOIN credits c ON c.work=j.value ORDER BY j.key,c.ordinal';
    const take=side.prepare(sql);
    take.setReturnArrays(true);
    const end=intersect&&side.prepare('SELECT work,label,words FROM credits WHERE author=? ORDER BY '+last);
    const wanted=Buffer.from(q);
    let matched=0;
    function accept(author,info){
      if(q&&!Buffer.prototype.includes.call(info.words,wanted))return;
      if(matched++>=offset)items.push([author,info.label]);
    }
    for(let i=0;i<ids.length;i+=512){
      if(i)await pause();
      for(const [author,label,words] of take.iterate(JSON.stringify(ids.slice(i,i+512)))){
        if(!intersect){
          seen.set(author,{label,words});
          continue;
        }
        if(seen.has(author))continue;
        seen.set(author,true);
        // On total the reverse credit index already orders the final
        // display label first. On a folder use its own local positions.
        let best=-1,choice;
        for(const row of end.iterate(author)){
          const at=allHits?(allHits.has(row.work)?0:undefined):workIndex.get(row.work);
          if(at===undefined||at<=best)continue;
          best=at;
          choice=row;
          if(scope.source==='total')break;
        }
        if(!choice)return;
        accept(author,choice);
        if(items.length>50)return answer(items,page);
      }
    }
    let visited=0;
    if(!intersect)for(const [author,info] of seen){
      if(++visited%4096===0)await pause();
      accept(author,info);
      if(items.length>50)break;
    }
    return answer(items,page);
  }

  return async ({page=1,query=''}={})=>{
    check();
    const options=catalogue.choiceOptions({...scope,page,query,kind:'authors'});
    if(!options.q.isWellFormed()||!supported(scope)||(scope.filter.query&&knownHits===undefined))return;
    const hits=scope.filter.query?JSON.parse(knownHits):null;
    // For a broad total-list query, first try a bounded prefix. Only the
    // complete hit set can decide which later occurrence supplies the label.
    if(scope.source==='total'&&hits?.length>512&&plain({...scope.filter,query:''})&&!options.offset){
      const all=new Set(hits);
      const head=db.prepare("SELECT work_id FROM source_members WHERE source_id='total' ORDER BY order_generation DESC,position,work_id LIMIT 2048");
      const ids=[];
      for(const {work_id} of head.iterate())if(all.has(work_id))ids.push(work_id);
      await pause();
      const value=await subset(ids,options,'intersect',all);
      check();
      if(value?.hasMore)return {path:'prefix',value};
    }
    catalogue.installFunctions(db);
    const ids=await selected(hits);
    check();
    if(!ids)return;
    await pause();
    const path=ids.length>512&&!options.q&&!options.offset?'intersect':'direct';
    const value=await subset(ids,options,path);
    check();
    if(value)return {path,value};
  };
}
