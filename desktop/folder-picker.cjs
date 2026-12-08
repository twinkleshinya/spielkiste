// Only the workbench's own top-level page may request a native folder dialog.
function createFolderPicker({getWindow,origin,showOpenDialog}) {
  const pending=new WeakMap();
  return async (event,input={}) => {
    const owner=getWindow(event);
    if(!owner||owner.isDestroyed()||event.sender!==owner.webContents||event.senderFrame!==owner.webContents.mainFrame)throw new Error('只允许当前工作台选择文件夹。');
    const url=new URL(event.senderFrame.url);
    if(url.origin!==origin||url.pathname!=='/sfx')throw new Error('只允许当前工作台选择文件夹。');
    if(pending.has(owner))return pending.get(owner);
    const initialPath=typeof input?.initialPath==='string'?input.initialPath.trim().replace(/^"|"$/g,''):'';
    const title=typeof input?.description==='string'?input.description.slice(0,200):'选择素材库文件夹';
    if(owner.isMinimized())owner.restore();
    if(!owner.isVisible())owner.show();
    owner.focus();
    const selection=(async()=>{
      const result=await showOpenDialog(owner,{title,properties:['openDirectory'],...(initialPath?{defaultPath:initialPath}:{})});
      return result.canceled?null:result.filePaths[0]||null;
    })();
    pending.set(owner,selection);
    try{return await selection;}finally{pending.delete(owner);}
  };
}
module.exports={createFolderPicker};
