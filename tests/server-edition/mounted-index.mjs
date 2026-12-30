// Exercise the actual catalogue controller on four isolated volumes. In CI these
// are real Docker mounts. The desktop check supplies temporary directories.
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {openLibrary} from '../../server/library.mjs';
import {catalogueService} from '../../server/catalogue-service.mjs';

export async function verifyMountedIndex(root,config,approved,rehearsal){
  const expectedId=fs.readFileSync(path.join(config,'identity','library-id'),'utf8');
  const volumes={library:root,config,approved,rehearsal};
  const who={accountId:'fixture',deviceId:'one'};
  const id='10000';
  for(const reopen of [false,true]){
    const library=openLibrary({root,expectedId});
    let app;
    try{
      if(!reopen)library.write(db=>{
        assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,0);
        db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<9999)
          INSERT INTO works SELECT CAST(i AS TEXT),'样本'||i,'{}' FROM seq;
          INSERT INTO source_members SELECT 'total',id,rowid,1 FROM works;`);
        db.prepare('INSERT INTO works VALUES(?,?,?)').run(id,'初始标题',JSON.stringify({author:{uid:'80200',nickname:'新作者甲'}}));
        db.prepare("INSERT INTO source_members VALUES('total',?,10000,1)").run(id);
      });
      app=catalogueService({library},{root,volumes});
      const ready=await app.settled();
      assert.equal(ready.state,'ready',ready.reason);
      assert.equal(ready.works,reopen?0:10000);
      const grant=app.service.acquire(who,{deviceId:who.deviceId,operationId:randomUUID(),instanceId:randomUUID()});
      const query=(kind,payload)=>app.service.interactiveQuery(who,grant,{kind,payload:{source:'total',...payload}});
      const search=async queryText=>(await query('list-works',{filter:{query:queryText}})).ids;
      if(!reopen){
        assert.deepEqual(await search('初始标题'),[id]);
        library.write(db=>db.prepare("UPDATE works SET title='更新后的标题' WHERE id=?").run(id));
        const updated=await app.settled();
        assert.equal(updated.state,'ready',updated.reason);
        assert.equal(updated.works,ready.works+1);
      }
      const before=app.status();
      assert.deepEqual(await search('更新后的标题'),[id]);
      assert.deepEqual(await search('初始标题'),[]);
      assert.deepEqual((await query('catalogue-choices',{kind:'authors',query:'新作者甲'})).items,[['uid:80200','新作者甲']]);
      assert.ok(app.status().searches>before.searches);
      assert.equal(app.status().authors,before.authors+1);
    }finally{await app?.service.close();library.close();}
  }
}
