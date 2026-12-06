const {contextBridge,ipcRenderer}=require('electron');
const readFixture=process.argv.includes('--read-progress-fixture');
contextBridge.exposeInMainWorld('cangxia',readFixture?{
  windowRole:'library', serverSession:async()=>({}),onServerSession:()=>()=>{}, state:()=>ipcRenderer.invoke('progress:state'),
  listWorks:async()=>({ids:[],items:[],total:0,pages:1,page:1,revision:1,scope:'fixture',stats:{total:0,videos:0,images:0}}),
  sync:options=>ipcRenderer.invoke('progress:sync',options),
  onChange:fn=>{const listener=(_,value)=>fn(value);ipcRenderer.on('progress:event',listener);return()=>ipcRenderer.off('progress:event',listener);}
}:{state:()=>ipcRenderer.invoke('layout:state'),onChange:()=>()=>{}});
