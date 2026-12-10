import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const assets=fileURLToPath(new URL('./runtime/voice-asr/',import.meta.url));
const require=createRequire(path.join(assets,'package.json'));
const sampleRate=16000,windowSize=512,frameBytes=windowSize*2;
const bufferSeconds=30,historyCapacity=sampleRate*bufferSeconds,leadInSamples=4000;
const emit=(type,text='')=>process.stdout.write(type+'\t'+Buffer.from(text,'utf8').toString('base64')+'\n');

async function listen(){
  const {CircularBuffer,OfflineRecognizer,Vad}=require('sherpa-onnx-node');
  const recognizer=new OfflineRecognizer({
    featConfig:{sampleRate,featureDim:80},
    modelConfig:{
      senseVoice:{model:path.join(assets,'model.int8.onnx'),language:'auto',useInverseTextNormalization:1},
      tokens:path.join(assets,'tokens.txt'),provider:'cpu',numThreads:2
    }
  });
  const vad=new Vad({
    sileroVad:{model:path.join(assets,'silero_vad.onnx'),threshold:0.5,windowSize,
      minSpeechDuration:0.18,minSilenceDuration:0.45,maxSpeechDuration:24},
    sampleRate,numThreads:1
  },bufferSeconds);
  const history=new CircularBuffer(historyCapacity);
  const samples=new Float32Array(windowSize);
  let rest=Buffer.alloc(0),speaking=false,lastEnd=0;
  emit('ready','SenseVoice');

  for await(const data of process.stdin){
    const pcm=rest.length?Buffer.concat([rest,data]):data;
    let offset=0;
    for(;offset+frameBytes<=pcm.length;offset+=frameBytes){
      for(let i=0;i<samples.length;i++)samples[i]=pcm.readInt16LE(offset+i*2)/32768;
      const overflow=history.size()+windowSize-historyCapacity;
      if(overflow>0)history.pop(overflow);
      history.push(samples);
      vad.acceptWaveform(samples);
      if(vad.isDetected()&&!speaking){
        speaking=true;
        emit('speech');
      }
      while(!vad.isEmpty()){
        const segment=vad.front();
        // Keep the first syllable even when the detector starts late.
        const start=Math.max(history.head(),lastEnd,segment.start-leadInSamples);
        const prefixLength=Math.max(0,segment.start-start);
        const utterance=new Float32Array(prefixLength+segment.samples.length);
        if(prefixLength)utterance.set(history.get(start,prefixLength));
        utterance.set(segment.samples,prefixLength);
        lastEnd=segment.start+segment.samples.length;
        vad.pop();
        const stream=recognizer.createStream();
        stream.acceptWaveform({samples:utterance,sampleRate});
        recognizer.decode(stream);
        const text=recognizer.getResult(stream).text.trim();
        emit(text?'final':'rejected',text);
        speaking=false;
      }
    }
    rest=pcm.subarray(offset);
  }
}

try{await listen();}
catch(error){
  console.error(error.message);
  emit('error','recognition');
  process.exitCode=1;
}
