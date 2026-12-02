import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {apiRequest} from '../../electron/browser-api.mjs';
import {openOfficialProvider} from '../../server/source-provider.mjs';
import {discoveryReads} from '../../server/read-sources.mjs';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const folders = '/aweme/v1/web/collects/list/';
const folderWorks = '/aweme/v1/web/collects/video/list/';
const total = '/aweme/v1/web/aweme/listcollection/';
const authorProfile = '/aweme/v1/web/user/profile/other/';
const authorPosts = '/aweme/v1/web/aweme/post/';
const authorId = 'MS4wLjABAAAA_SYNTHETIC_AUTHOR';

test('Chromium sends the reserved collection read with page metadata and rejects business-field changes', async t => {
  const browser = await chromium.launch({headless:true, chromiumSandbox:process.platform === 'linux'});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers:'block'});
  const sent = [];
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === '/user/self') return route.fulfill({contentType:'text/html', body:'<body>fixture</body>'});
    sent.push({url, method:req.method(), body:req.postData()});
    if (url.pathname === authorProfile)
      return route.fulfill({json:{status_code:0,user:{sec_uid:authorId,uid:'71',nickname:'样本作者'}}});
    const cursor = url.searchParams.get('cursor');
    return route.fulfill({json:url.pathname === folders ? {
      collects_list:[{collects_id:cursor === '0' ? '11' : '22', collects_name:cursor === '0' ? '一' : '二'}],
      has_more:cursor === '0' ? 1 : 0, cursor:'30'
    } : {status_code:0, aweme_list:[], has_more:0}});
  });
  const signal = new AbortController().signal;
  const provider = await openOfficialProvider(null, signal, {createContext:async () => context});
  t.after(() => provider.close());
  const page = context.pages()[0];
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input);
      for (const name of ['verifyFp','fp','a_bogus','uifid','timestamp','x-secsdk-web-signature'])
        url.searchParams.append(name, 'synthetic');
      url.searchParams.sort();
      if (window.change === 'cursor') url.searchParams.set('cursor','999');
      if (window.change === 'count') url.searchParams.delete('count');
      if (window.change === 'duplicate') url.searchParams.append('cursor','0');
      if (window.change === 'duplicate-extra') url.searchParams.append('fp','extra');
      if (window.change === 'unknown') url.searchParams.set('collects_id','99');
      if (window.change === 'oversized') url.searchParams.set('fp','x'.repeat(9000));
      if (window.change === 'body') init = {...init,body:'cursor=999&count=30'};
      if (window.change === 'folder') url.searchParams.set('collects_id','another-folder');
      if (window.change === 'author') url.searchParams.set('sec_user_id','another-author');
      if (window.change === 'page') url.searchParams.set('max_cursor','999');
      if (window.change === 'method') init = {...init,method:'POST'};
      return original(url, init);
    };
  });
  const reads = discoveryReads(async (_input, request, parse) => parse(await provider.read(request, signal)));
  const items = await reads.discoverFolders({signal});
  assert.deepEqual(items.map(x => x.id), ['11','22']);
  assert.deepEqual(sent.map(x => x.url.searchParams.get('cursor')), ['0','30']);
  const post = apiRequest(total, {method:'POST',form:{cursor:'30',count:30}});
  assert.equal((await provider.read(post,signal)).status, 200);
  assert.equal(sent.at(-1).body, 'cursor=30&count=30');
  assert.equal(sent.at(-1).method, 'POST');
  assert.equal(sent.at(-1).url.searchParams.get('fp'),'synthetic');
  const get = apiRequest(folders, {params:{cursor:'0',count:30}});
  for (const change of ['cursor','count','duplicate','duplicate-extra','unknown','oversized','method','body']) {
    await page.evaluate(value => {window.change=value;}, change);
    await assert.rejects(provider.read(change === 'body' ? post : get, signal), {code:'SOURCE_REQUEST_CHANGED'});
  }
  assert.equal(sent.length,3);
  await page.evaluate(() => {window.change=null;});
  const folderPage = cursor => apiRequest(folderWorks, {params:{collects_id:'111',cursor,count:30}});
  for (const cursor of ['0','30']) assert.equal((await provider.read(folderPage(cursor),signal)).status,200);
  assert.deepEqual(sent.slice(3).map(x => [x.url.pathname,x.url.searchParams.get('collects_id'),x.url.searchParams.get('cursor')]),
    [[folderWorks,'111','0'],[folderWorks,'111','30']]);
  for (const change of ['folder','cursor','count','duplicate','unknown','method']) {
    await page.evaluate(value => {window.change=value;}, change);
    await assert.rejects(provider.read(folderPage('30'),signal), {code:'SOURCE_REQUEST_CHANGED'});
  }
  assert.equal(sent.length,5);
  await page.evaluate(() => {window.change=null;});
  const who = await reads.lookupAuthor({signal}, '长按复制此条消息，打开抖音搜索，查看TA的更多作品。 https://www.douyin.com/user/' + authorId);
  assert.deepEqual(who,{id:authorId,uid:'71',name:'样本作者'});
  const authorPage = apiRequest(authorPosts,{params:{sec_user_id:authorId,max_cursor:'30',count:20,locate_query:false,publish_video_strategy_type:2}});
  assert.equal((await provider.read(authorPage,signal)).status,200);
  assert.deepEqual(sent.slice(-2).map(x=>[x.url.pathname,x.url.searchParams.get('sec_user_id')]),[[authorProfile,authorId],[authorPosts,authorId]]);
  for(const change of ['author','page','method','unknown','duplicate-extra']){
    await page.evaluate(value=>{window.change=value;},change);
    await assert.rejects(provider.read(authorPage,signal),{code:'SOURCE_REQUEST_CHANGED'});
  }
  assert.equal(sent.length,7);
});
