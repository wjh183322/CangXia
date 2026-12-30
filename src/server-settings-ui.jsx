import React from 'react';
import {ScheduleDialog} from './server-schedule-ui.jsx';
import {ServerConnectionSettings} from './server-connection-ui.jsx';
import {ServerStorageSize} from './storage-size-ui.jsx';
import {ServerBackupResponsibility} from './backup-ui.jsx';
import {CacheSettings} from './work-audio-ui.jsx';

export function ServerSettingsDialog({Modal,api,version,cache,onAction,onClose,onLogin,onHistory,onVerify,progress}){
  const [epoch,setEpoch]=React.useState(null);
  if(epoch!==null)return <ScheduleDialog key={epoch} Modal={Modal} api={api} epoch={epoch} progress={progress} onClose={()=>setEpoch(null)}/>;
  return <Modal title="NAS 连接设置" onClose={onClose}>
    <ServerConnectionSettings api={api} onSchedule={setEpoch}/>
    <div className="modal-content">
      <ServerStorageSize api={api}/>
      <ServerBackupResponsibility api={api}/>
      <p>Windows 客户端版本 {version}</p>
      <p>来源账号使用 NAS 的官方抖音登录会话。已有其他工具配置时，请在此核验账号。</p>
      <button className="button secondary" onClick={onLogin}>在 NAS 官方登录并核验账号</button>
      <button className="text-button" onClick={()=>onAction(()=>api.openDiagnostics())}>打开诊断目录</button>
      <button className="button secondary" onClick={onHistory}>删除与恢复记录</button>
      <button className="button secondary" onClick={onVerify}>验证 NAS 回收站</button>
      <CacheSettings api={api} value={cache} onAction={onAction}/>
      <button className="button secondary" onClick={()=>onAction(()=>api.openCache())}>打开临时缓存目录</button>
    </div>
  </Modal>;
}
