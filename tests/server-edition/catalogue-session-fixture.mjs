// Shared synthetic input for the loopback and database-only experiments.
// Accept openLibrary from the caller to allow replaying the older schema.
import assert from 'node:assert/strict';

// Stable mixed lengths, independent of query order. Exclude the exact test
// terms from the filler so the expected complete list is still known.
export function sampleText(i){
  const chars=Buffer.alloc(2*(150+i%2011));
  let x=Math.imul(i,2654435761);
  for(let j=0;j<chars.length;j+=2){
    x=(Math.imul(1664525,x)+1013904223)>>>0;
    chars.writeUInt16LE(0x5100+(x>>>21),j);
  }
  return 'İ ΔΟΣ 🦊 '+chars.toString('utf16le');
}

export function seedCatalogue(root,openLibrary,{count,profiles,authorCount,partnerBase,sparse,long,varied,secondaryOnly=false,symbols=false}){
  assert.ok(!(long&&varied));
  // Only change the key presented by each publisher. The shared profiles,
  // expected UID, order and collaborator names stay the same.
  assert.ok(!secondaryOnly||(profiles&&!sparse));
  const publisher=secondaryOnly ? `'secUid','publisher-'||(i%${authorCount})`
    : `'uid',cast(1000+i%${authorCount} AS text)`;
  const library=openLibrary({root,mode:'init'});
  try{
    library.write(db=>{
      if(varied)db.function('fixture_text',{deterministic:true},sampleText);
      // Bound the lifetime of strings returned by the JS SQL function.
      // Keep a single write transaction. Cast the seed to an integer before
      // adding the 19-digit work ID base or a numeric binding can round it.
      const insert=db.prepare(`WITH RECURSIVE n(i) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT i+1 FROM n WHERE i<?)
        INSERT INTO works SELECT cast(7700000000000000000+i AS text),'fixture'||i,
        json_object('type',CASE WHEN i%2=0 THEN 'video' ELSE 'images' END,
          'author',json_object(${publisher},'nickname','作者'||(i%${authorCount})),
          'tags',json_array('旅行','摄影'||(i%500)),'description',${varied?'fixture_text(i)||':long?"replace(hex(zeroblob(512)),'0','文')||":''}CASE WHEN i%8=3 THEN '${symbols?'测试 #7🦊':'测试'}' ELSE '其他' END,
          'videoUrls',json_array(hex(zeroblob(512)))) FROM n`);
      if(varied){
        for(let first=1;first<=count;first+=256)insert.run(first,Math.min(first+255,count));
      }else insert.run(1,count);
      if(profiles){
        // A hot publisher is repeated across works. Some collaborators carry
        // only a secondary ID and must inherit the UID from a matching profile.
        db.exec(`WITH RECURSIVE a(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM a WHERE i<${authorCount-1})
          INSERT INTO source_creator_profiles SELECT 'uid:'||(1000+i),
            json_object('uid',cast(1000+i AS text),'secUid','publisher-'||i,'nickname','作者'||i) FROM a ${sparse?'WHERE i%10=0':''};
          WITH RECURSIVE c(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM c WHERE i<599)
          INSERT INTO source_creator_profiles SELECT 'uid:'||(${partnerBase}+i),
            json_object('uid',cast(${partnerBase}+i AS text),'secUid','partner-'||i,'nickname','协作'||i) FROM c;
          UPDATE works SET body=json_set(body,'$.author.nickname','旧名','$.coAuthors',
            json_array(json_object('secUid','partner-'||((rowid/10)%600),'nickname','旧名')))
          WHERE rowid%10=0`);
      }
      db.exec("INSERT INTO source_members SELECT 'total',id,rowid,0 FROM works");
    });
    return library.read(db=>{
      const schema=db.prepare('PRAGMA user_version').get().user_version;
      const creditsIndex=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='catalogue_credits'").get();
      assert.equal(creditsIndex,schema>=28);
      return {schema,creditsIndex};
    });
  }finally{library.close();}
}
