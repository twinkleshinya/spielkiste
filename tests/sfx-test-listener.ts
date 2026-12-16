import type {Server} from 'node:http';
import {randomInt} from 'node:crypto';

// Some Windows machines assign ephemeral ports in the range blocked by fetch.
export async function listenForTest(server:Server){
  for(let attempt=0;;attempt++){
    try{
      await new Promise<void>((resolve,reject)=>{
        server.once('error',reject);
        server.listen(randomInt(20000,48000),'127.0.0.1',()=>{server.off('error',reject);resolve();});
      });
      return;
    }catch(error){
      if(attempt>=10||!['EADDRINUSE','EACCES'].includes((error as NodeJS.ErrnoException).code||''))throw error;
      server.removeAllListeners('listening');
    }
  }
}
