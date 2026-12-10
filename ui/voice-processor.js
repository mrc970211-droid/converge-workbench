// The call audio context provides 16 kHz mono samples.
class WorkbenchVoice extends AudioWorkletProcessor {
  constructor(){
    super();
    this.frame=new DataView(new ArrayBuffer(3200));
    this.offset=0;
  }

  process(inputs){
    const samples=inputs[0]?.[0];
    if(!samples)return true;
    for(const sample of samples){
      const clamped=Math.max(-1,Math.min(1,sample));
      this.frame.setInt16(this.offset,Math.round(clamped*(clamped<0?32768:32767)),true);
      this.offset+=2;
      if(this.offset===this.frame.byteLength){
        const block=this.frame.buffer;
        this.port.postMessage(block,[block]);
        this.frame=new DataView(new ArrayBuffer(3200));
        this.offset=0;
      }
    }
    return true;
  }
}

registerProcessor('workbench-voice',WorkbenchVoice);
