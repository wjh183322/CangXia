import {useState} from 'react';

export function useFlatDownloads(api,{setModal,setData,onStarted}) {
  const [directory,setDirectory] = useState('');
  const [cover,updateCover] = useState(false);
  const [selection,setSelection] = useState([]);
  const [intent,setIntent] = useState(null);

  function open(scope) {
    setSelection(scope);
    setDirectory('');
    updateCover(false);
    setIntent(null);
    setModal('flatSetup');
  }

  function choose(path) {
    setDirectory(path);
    setIntent(null);
    setModal('flatSetup');
  }

  function setCover(include) {
    updateCover(include);
    setIntent(null);
  }

  async function start(allow=false) {
    let prepared=intent;
    if (!allow) {
      prepared=await api.flatPrepare(directory,selection,cover);
      setIntent(prepared);
      if (prepared.nonempty) {
        setModal('flatConfirm');
        return;
      }
    }
    // Confirmation is tied to the prepared directory and original selection.
    if (!prepared?.token) throw Error('导出确认已过期。');
    const result=await api.flatStart(prepared.token,allow);
    if (result.needsConfirmation) {
      setModal('flatConfirm');
      return;
    }
    setIntent(null);
    setData(await api.state());
    onStarted();
    setModal('downloads');
  }

  async function control(method,id) {
    await api[method](id);
    setData(await api.state());
  }

  return {directory,cover,count:selection.confirmedCount ?? selection.length,open,choose,setCover,start,control};
}
