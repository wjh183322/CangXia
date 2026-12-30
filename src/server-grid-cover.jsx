import React,{useLayoutEffect,useRef,useState} from 'react';

// Retain dimensions only, never a decoded image or an authorization.
// The resource URL contains the library, asset ID and immutable version.
const sizes480=new Map();
// A previously displayed list can reuse its layout on page changes.
const displayedLists=new WeakSet();

// Removing an img does not reliably abort Electron's custom protocol.
// Send one batch per commit, identifying only the discarded subscribers.
const abandoned=new Set();
function cancelRequest(id){
  const cancel=window.cangxia?.cancelGridCovers;
  if(!cancel)return;
  if(!abandoned.size)queueMicrotask(()=>{
    const ids=[...abandoned];
    abandoned.clear();
    for(let i=0;i<ids.length;i+=64)void cancel(ids.slice(i,i+64)).catch(()=>{});
  });
  abandoned.add(id);
}

// A display change can leave both CSS geometry and resize notifications
// unchanged. Use one shared tick for visible previews.
const scaleChecks=new Set();

// Scroll callbacks can be delayed along with IntersectionObserver. Share
// the existing scale tick. Only inspect missing images if the list moved.
const pendingLists=new Map();
function watchPosition(root,check){
  let list=pendingLists.get(root);
  if(!list){
    list={top:root.scrollTop,checks:new Set()};
    pendingLists.set(root,list);
  }
  list.checks.add(check);
  return ()=>{
    list.checks.delete(check);
    if(!list.checks.size)pendingLists.delete(root);
  };
}
function samplePositions(){
  for(const [root,list] of pendingLists){
    const top=root.scrollTop;
    if(top===list.top)continue;
    list.top=top;
    for(const check of list.checks)check();
  }
}
let scaleTimer,scale;
function sampleScale(){
  samplePositions();
  const next=window.devicePixelRatio||1;
  if(next===scale)return;
  scale=next;
  for(const check of scaleChecks)check();
}
function scaleVisibility(){
  if(document.hidden||!scaleChecks.size){
    window.clearInterval(scaleTimer);
    scaleTimer=undefined;
  }else if(scaleTimer===undefined){
    scaleTimer=window.setInterval(sampleScale,250);
    sampleScale();
  }
}
function watchScale(check){
  scaleChecks.add(check);
  if(scaleChecks.size===1){
    scale=window.devicePixelRatio||1;
    document.addEventListener('visibilitychange',scaleVisibility);
    scaleVisibility();
  }
  return ()=>{
    scaleChecks.delete(check);
    if(!scaleChecks.size){
      document.removeEventListener('visibilitychange',scaleVisibility);
      scaleVisibility();
    }
  };
}

function rememberSize(url,image){
  if(new URL(image.src).searchParams.get('edge')!=='480' ||
     Math.max(image.naturalWidth,image.naturalHeight)!==480)return;
  sizes480.delete(url);
  if(sizes480.size>=512)sizes480.delete(sizes480.keys().next().value);
  sizes480.set(url,{width:image.naturalWidth,height:image.naturalHeight});
}
function upgrade(image){
  const url=new URL(image.src);
  const edge=Number(url.searchParams.get('edge'));
  if(!edge || Math.max(image.naturalWidth,image.naturalHeight)!==edge)return;
  const scale=window.devicePixelRatio||1;
  if(image.clientWidth*scale<=image.naturalWidth && image.clientHeight*scale<=image.naturalHeight)return;
  if(edge===480)url.searchParams.set('edge','960');
  else url.searchParams.delete('edge');
  return url.href;
}

// The resource URL includes the library, resource ID and version. Never keep
// a previously decoded layer across an identity change.
export const ServerGridCover=React.memo(function ServerGridCover(props){
  const url=props.work.serverCoverURL;
  return <GridImage key={url} {...props} url={url}/>;
});

function GridImage({url,work,onStatus,reload}){
  const [layers,setLayers]=useState([]);
  const primary=useRef(null),incoming=useRef(null),controls=useRef(null),latest=useRef(null);
  useLayoutEffect(()=>{latest.current={work,onStatus};});
  useLayoutEffect(()=>{
    if(!url)return;
    const host=primary.current.closest('.cover-button') ?? primary.current.parentElement;
    const root=host.closest('.work-scroll');
    let visible=!root || typeof IntersectionObserver==='undefined';
    let front,pending,timer,observer,resize,serial=0,disposed=false,failed=false;
    let retry,initial,stopScale,stopPosition,preview=false;
    function observeScale(){
      if(visible&&preview)stopScale??=watchScale(schedule);
      else {stopScale?.();stopScale=undefined;}
    }
    function clearRetry(){
      clearTimeout(retry);
      retry=undefined;
    }
    function request(src,priority,recovery=false){
      // A remounted card must pass through the desktop protocol again,
      // even when Chromium still holds a decoded image for the same URL.
      // The media cache remains keyed by the resource version and size.
      const requestURL=new URL(src);
      const requestId=crypto.randomUUID();
      requestURL.searchParams.set('request',requestId);
      pending={src:requestURL.href,priority,key:++serial,recovery,requestId};
      failed=false;
      setLayers(front?[front,pending]:[pending]);
    }
    // Give the current page priority. A nearby, saved image can wait
    // briefly unless scrolling starts. A discarded page starts no work.
    let lookahead;
    function clearLookahead(){
      if(lookahead===undefined)return;
      clearTimeout(lookahead);
      root.removeEventListener('scroll',promote);
      lookahead=undefined;
    }
    function promote(){
      clearLookahead();
      check(true);
    }
    function check(ready=false){
      const image=primary.current;
      if(disposed || !visible || !image?.isConnected || pending)return;
      if(front){
        // Decode can finish before React moves the incoming layer to the
        // primary ref. Measure the layer we accepted, not the old preview.
        const current=image.getAttribute('src')===front.src?image:incoming.current;
        if(!current?.isConnected || current.getAttribute('src')!==front.src)return;
        const sharper=upgrade(current);
        if(sharper)request(sharper,'auto');
        return;
      }
      const {work}=latest.current;
      const rect=image.getBoundingClientRect();
      const bounds=root?.getBoundingClientRect()??{top:0,bottom:window.innerHeight};
      const near=rect.bottom>bounds.top && rect.top<bounds.bottom;
      if(root && !near && work.mediaCover?.saved && rect.bottom>rect.top && bounds.bottom>bounds.top){
        if(rect.top>bounds.bottom+180 || rect.bottom<bounds.top-180)return;
        if(!ready){
          if(lookahead===undefined){
            lookahead=setTimeout(promote,400);
            root.addEventListener('scroll',promote,{once:true,passive:true});
          }
          return;
        }
      }
      clearLookahead();
      const target=new URL(url);
      target.searchParams.set('card','1');
      const pixels=Math.max(rect.width,rect.height)*(window.devicePixelRatio||1);
      const source=work.mediaCover;
      if(source?.saved && !work.coverFailed && source.size>=65536 && source.size<=8*1024*1024 &&
        ['image/jpeg','image/png'].includes(source.mime) && pixels>0 && pixels<=960){
        // object-fit:cover may fill the height yet undersample the width.
        // Reuse the actual 480px dimensions at the current display scale.
        const prior=sizes480.get(url),scale=window.devicePixelRatio||1;
        const fits=!prior || (image.clientWidth*scale<=prior.width && image.clientHeight*scale<=prior.height);
        target.searchParams.set('edge',pixels<=480&&fits?'480':'960');
      }
      request(target.href,!near?'low':rect.top<bounds.top+rect.height?'high':'auto');
    }
    function cancelPending(){
      clearLookahead();
      if(!pending || failed)return;
      clearRetry();
      cancelRequest(pending.requestId);
      pending=null;
      (front?incoming:primary).current?.removeAttribute('src');
      if(!disposed)setLayers(front?[front]:[]);
    }
    const valid=(image,layer)=>!disposed && image.isConnected && pending===layer;
    function error(image,layer){
      if(!valid(image,layer))return;
      const original=new URL(layer.src);
      if(original.searchParams.has('edge')){
        original.searchParams.delete('edge');
        request(original.href,'auto');
        return;
      }
      // The check panel has already verified this saved original. Its
      // separate grid delivery can still fail. Retry once with a fresh
      // protocol request before registering a new display failure.
      if(layer.recovery && visible){
        if(retry!==undefined)return;
        image.style.display='none';
        retry=setTimeout(()=>{
          retry=undefined;
          if(visible && valid(image,layer))request(original.href,'auto');
        },200);
        return;
      }
      failed=true;
      stopPosition?.();stopPosition=undefined;
      front=null;
      preview=false;
      observeScale();
      image.style.display='none';
      setLayers([layer]);
      latest.current.onStatus(latest.current.work,true);
    }
    async function loaded(image,layer){
      if(!valid(image,layer))return;
      if(front && image.decode){
        try{await image.decode();}
        catch{return error(image,layer);}
        if(!valid(image,layer))return;
      }
      clearRetry();
      image.style.display='';
      stopPosition?.();stopPosition=undefined;
      if(root)displayedLists.add(root);
      if(latest.current.work.mediaCover?.saved)rememberSize(url,image);
      front=layer;
      const edge=Number(new URL(layer.src).searchParams.get('edge'));
      preview=!!edge&&Math.max(image.naturalWidth,image.naturalHeight)===edge;
      observeScale();
      pending=null;
      failed=false;
      setLayers([front]);
      const sharper=upgrade(image);
      if(sharper)request(sharper,'auto');
      else latest.current.onStatus(latest.current.work,false);
    }
    function recovered(identity){
      const source=latest.current.work.mediaCover;
      if(!failed || !source || identity?.resourceId!==source.resourceId || identity.version!==source.version)return;
      const original=new URL(url);
      original.searchParams.set('card','1');
      original.searchParams.set('reloadCover','1');
      request(original.href,'auto',source.saved===true);
    }
    function checkLayout(){
      if(disposed || !host.isConnected)return;
      // Chromium can delay the first observer delivery during a grid remount.
      // Only start a missing request when the card actually overlaps the viewport.
      if(!visible && !pending && !front && root && document.visibilityState==='visible'){
        const box=host.getBoundingClientRect(),bounds=root.getBoundingClientRect();
        visible=box.width>0 && box.height>0 &&
          Math.max(0,box.top,bounds.top)<Math.min(window.innerHeight,box.bottom,bounds.bottom) &&
          Math.max(0,box.left,bounds.left)<Math.min(window.innerWidth,box.right,bounds.right);
      }
      check();
    }
    function schedule(){
      clearTimeout(timer);
      if(!disposed)timer=setTimeout(checkLayout,120);
    }
    controls.current={loaded,error,recovered};
    if(!visible){
      observer=new IntersectionObserver(entries=>{
        if(disposed)return;
        visible=!!entries.at(-1)?.isIntersecting;
        observeScale();
        if(visible)check();
        else cancelPending();
      },{root,rootMargin:'180px 0px'});
      observer.observe(host);
      if(work.mediaCover?.saved)stopPosition=watchPosition(root,()=>{
        if(!front&&!pending&&!failed)checkLayout();
      });
      // Let a new grid settle briefly before checking for a late observer.
      // A remount can reuse the layout immediately. The resize fallback
      // remains independent for cards without usable dimensions yet.
      initial=setTimeout(()=>{
        if(!visible&&!pending&&!front&&!failed)checkLayout();
      },displayedLists.has(root)?0:32);
      schedule();
      document.addEventListener('visibilitychange',schedule);
    }else check();
    if(typeof ResizeObserver!=='undefined'){
      resize=new ResizeObserver(schedule);
      resize.observe(host);
    }
    window.addEventListener('resize',schedule);
    return ()=>{
      disposed=true;
      controls.current=null;
      stopScale?.();
      stopPosition?.();
      cancelPending();
      clearTimeout(initial);
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener('visibilitychange',schedule);
      resize?.disconnect();
      window.removeEventListener('resize',schedule);
    };
  },[url]);
  useLayoutEffect(()=>{if(reload)controls.current?.recovered(reload);},[reload]);
  if(!layers.length)return <img ref={primary} alt="" decoding="async"/>;
  return layers.map((layer,index)=><img key={layer.key} ref={index?incoming:primary}
    alt="" decoding="async" fetchPriority={layer.priority} src={layer.src}
    style={index?{visibility:'hidden'}:undefined}
    onLoad={event=>controls.current?.loaded(event.currentTarget,layer)}
    onError={event=>controls.current?.error(event.currentTarget,layer)}/>);
}
