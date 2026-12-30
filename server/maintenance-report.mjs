import {createHash} from 'node:crypto';
import {catalogueRevision} from './catalogue.mjs';
import {failure} from './service-error.mjs';

const invalid=()=>failure(400,'INVALID_CHECK','检查范围或参数无效。');
const stale=()=>failure(409,'CHECK_CHANGED','检查结果或资料库已变化，请刷新并重新选择。');

export function reportBody(column,history){
  return history ? `coalesce(json_extract(${column},'$.atCheck'),${column})` : column;
}
export function matches(input = {},history=false) {
  const body=reportBody('result',history);
  const sql = [],
    args = [];
  for (const [name, field, values] of [
    ['fileStatus', '$.fileStatus', ['pending', 'blocked', 'complete', 'queued', 'failed']],
    ['sourceStatus', '$.sourceStatus', ['available', 'unknown', 'unavailable', 'unchecked']]
  ]) {
    if (!input[name] || input[name] === 'all') continue;
    if (!values.includes(input[name])) throw invalid();
    sql.push(`json_extract(${body},'${field}')=?`);
    args.push(input[name]);
  }
  if (input.stage && input.stage !== 'all') {
    if (!['source', 'files', 'download', 'registration', 'cleanup', 'cover'].includes(input.stage))
      throw invalid();
    sql.push(`EXISTS(SELECT 1 FROM json_each(${body},'$.issues') WHERE json_extract(value,'$.stage')=?)`);
    args.push(input.stage);
  }
  return { where: sql.length ? ' AND ' + sql.join(' AND ') : '', args };
}

// Only the server supplies keys and versions. A selected cover display
// problem never grants permission to download a missing album image.
function collectReport(report){
  const listed=new Set(report.ids);
  const {where,args}=matches(report);
  const digest=createHash('sha256');
  const batches=[];
  let rows=[],count=0,bytes=0;
  function flush(){
    if(!rows.length)return;
    const json=JSON.stringify(rows);
    bytes+=Buffer.byteLength(json);
    if(bytes>64*1024*1024)throw failure(409,'CHECK_BUSY','补齐范围过大，请分批选择。');
    // Sign and limit the original tuples, independent of how they travel
    // to the writer. Share only an exact version and permission, never keys
    // inferred from a neighbouring work or from the client's filter.
    digest.update(json);
    const [,revision,scope]=rows[0];
    if(rows.length===512 && rows.every(row=>row[1]===revision && row[2]===scope)){
      batches.push({revision,scope,ids:JSON.stringify(rows.map(row=>row[0]))});
    }else batches.push(json);
    rows=[];
  }
  function collect(db,range){
    const ids=range || report.all ? null : JSON.stringify(report.ids);
    const filter=range?' AND p.ordinal BETWEEN ? AND ?':'';
    const selected=ids?'json_each(:ids) s CROSS JOIN maintenance_items p ON p.work_id=s.value':'maintenance_items p';
    // SQLite may return a scalar subquery's JSON aggregate as plain text.
    // Reassert its type so the approved keys stay an array, including [].
    const archive=`json_object('version',1,'report',p.run,'keys',json_array(),'archive',p.result->'checkedArchive')`;
    const scope=report.stage==='registration'
      ? `CASE WHEN json_type(p.result,'$.checkedArchive') IN ('object','null') THEN ${archive} END`
      : report.stage==='cleanup'
      ? `CASE WHEN json_type(p.result,'$.checkedCleanup')='array' THEN
          json_object('version',1,'report',p.run,'keys',json_array(),'cleanup',p.result->'checkedCleanup') END`
      : report.stage==='download'
      ? `CASE WHEN json_type(p.result,'$.checkedJobs')='array' THEN
          json_object('version',1,'report',p.run,'keys',json_array(),'retries',p.result->'checkedJobs') END`
      : `CASE WHEN ${report.stage==='files'?1:0} AND json_extract(p.result,'$.checkedArchive.missing')=1
        THEN ${archive} ELSE json_object('version',1,'report',p.run,'keys',json((
          SELECT json_group_array(value->>'key') FROM json_each(p.result,'$.issues')
          WHERE p.result->>'repairable'=1 AND value->>'code'='NAS_FILE_MISSING' AND value->>'stage'='files'
            AND (value->>'key' IN ('cover','cover-hd') ${report.stage==='files'?"OR value->>'key' IN ('video','audio') OR value->>'key' GLOB 'image-*'":''})
        ))) END`;
    const query=db.prepare(`SELECT p.work_id id,v.revision revision,
      CASE WHEN p.target_version>0 AND p.result->>'checkedVersion'=v.revision THEN ${scope} END scope
      FROM ${selected}
      LEFT JOIN works w ON w.id=p.work_id
      LEFT JOIN download_work_versions v ON v.work_id=w.id
      WHERE p.run=? AND p.result IS NOT NULL ${filter} ${where} ORDER BY p.ordinal`);
    query.setReturnArrays(true);
    const rowsInOrder=ids ? query.iterate({ids},report.id,...args) : query.iterate(report.id,...(range??[]),...args);
    for(const row of rowsInOrder){
      const [id,revision,permission]=row;
      if(listed.delete(id)===report.all)continue;
      if(!permission || !/^\d{1,40}$/.test(id) || !Number.isSafeInteger(revision) ||
        revision<1 || ++count>report.confirmedCount)throw stale();
      rows.push(row);
      if(rows.length===512)flush();
    }
  }
  function finish(db){
    if(listed.size || count!==report.confirmedCount)throw stale();
    flush();
    return {batches,count,revision:catalogueRevision(db),version:digest.digest('hex')};
  }
  return {collect,finish};
}

export function repairSnapshot(db,report){
  const plan=collectReport(report);
  plan.collect(db);
  return plan.finish(db);
}

export async function slicedRepairSnapshot(read,report){
  const plan=collectReport(report);
  let after=-1;
  do{
    await new Promise(resolve=>setImmediate(resolve));
    after=read(db=>{
      // Limit the unfiltered range so sparse matches still yield to renewals.
      const rows=db.prepare(`SELECT ordinal FROM maintenance_items
        WHERE run=? AND ordinal>? ORDER BY ordinal LIMIT 512`).all(report.id,after);
      if(!rows.length)return;
      const last=rows.at(-1).ordinal;
      plan.collect(db,[rows[0].ordinal,last]);
      return rows.length===512?last:undefined;
    });
  }while(after!==undefined);
  return read(plan.finish);
}
