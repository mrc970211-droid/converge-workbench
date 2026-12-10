import {AsyncLocalStorage} from 'node:async_hooks';

// The mode comes from the server's effective grant, never from tool arguments.
// Keep it request-local so concurrent restricted Bots cannot inherit full access.
const executionContext=new AsyncLocalStorage();
export function withExecutionMode(mode,operation){
  return executionContext.run(mode,operation);
}
export function hasFullAccess(){
  return executionContext.getStore()==='full';
}
