export function goalFileButton(goal,file,change,from,onError){
  const button=document.createElement('button');
  button.type='button';
  button.textContent=file.name+(file.version?' · v'+file.version:'');
  button.onclick=async()=>{
    button.disabled=true;
    try{
      const link=document.createElement('a');
      if(file.asset){
        const {url}=await (await change('/goals/'+goal.id+'/files/'+file.id,'POST',null,from)).json();
        link.href=url;
      }else{
        const response=await change('/project-work/artifacts/'+file.id,'GET',null,goal.thread);
        const url=URL.createObjectURL(await response.blob());
        link.href=url;link.download=file.name;
        setTimeout(()=>URL.revokeObjectURL(url),1000);
      }
      link.click();
    }catch(error){onError(error.message);}
    finally{button.disabled=false;}
  };
  return button;
}
