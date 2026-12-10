export const effortLevels={None:'none',Minimal:'minimal',Low:'low',Mid:'medium',High:'high',XHigh:'xhigh',Max:'max',Ultra:'ultra',Pro:'pro'};
export const effortKey=value=>Object.keys(effortLevels).find(key=>effortLevels[key]===value);
const legacyCodexModels=new Map([['6.2 Astra','gpt-6.2-astra'],['6.2 Sol','gpt-6.2-sol']]);
export const codexModelId=value=>legacyCodexModels.get(value)||value;
const liveEfforts=['預設',...Object.keys(effortLevels)];

// Legacy saved model IDs still load when a CLI is temporarily unavailable.
export const modelCatalog={
  claude:{models:['預設模型','Opus','Sonnet','Haiku'],efforts:['預設','Low','Mid','High']},
  codex:{models:['預設模型','6.2 Astra','6.2 Sol'],efforts:liveEfforts},
  gemini:{models:['預設模型','Pro','Flash'],efforts:['預設','Low','Mid','High']},
  antigravity:{
    name:'Antigravity（反重力）',
    models:['預設模型','gemini-4-carbon-medium','gemini-4-neon-medium','gemini-4-hydrogen-medium'],
    efforts:liveEfforts,
    labels:{
      'gemini-4-carbon-medium':'Gemini 4 Carbon',
      'gemini-4-neon-medium':'Gemini 4 Neon',
      'gemini-4-hydrogen-medium':'Gemini 4 Hydrogen'
    }
  }
};

export const MODEL_CONTEXT_WINDOWS=Object.freeze({
  claude:{default:200000,Opus:200000,Sonnet:200000,Haiku:200000},
  codex:{default:128000,'6.2 Astra':128000,'6.2 Sol':128000,'gpt-6.2-astra':128000,'gpt-6.2-sol':128000},
  gemini:{default:200000,Pro:200000,Flash:200000},
  antigravity:{
    default:200000,
    'gemini-4-carbon-medium':200000,
    'gemini-4-neon-medium':200000,
    'gemini-4-hydrogen-medium':200000
  }
});

export function getModelContextWindow(backend,model='預設模型',override=0,provider=null){
  const explicit=Number(override||0);
  if(Number.isFinite(explicit)&&explicit>=1024)return Math.floor(explicit);
  const providerWindow=Number(provider?.contextWindow||provider?.context_window||0);
  if(Number.isFinite(providerWindow)&&providerWindow>=1024)return Math.floor(providerWindow);
  const name=String(model||'').trim();
  const suffixMatch=name.match(/(?:^|[-_\s])(\d{1,4})k$/i);
  if(suffixMatch){
    const parsed=Number(suffixMatch[1])*1000;
    if(parsed>=1024)return parsed;
  }
  const table=MODEL_CONTEXT_WINDOWS[backend];
  if(table){
    if(name&&table[name])return table[name];
    return table.default;
  }
  return 32000;
}

export function isExtraPaidBackend(backend,provider=null){
  if(['claude','codex','gemini','antigravity'].includes(backend))return false;
  if(provider?.type==='cli')return false;
  // External OpenAI-compatible API providers incur extra usage fees by default.
  if(provider?.type==='api'||/^provider[-:]/.test(String(backend||'')))return provider?.free===true?false:true;
  return true;
}

export function estimateTokens(text){
  const value=String(text||'');
  if(!value)return 0;
  let cjk=0,other=0;
  for(const ch of value){
    if(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/u.test(ch))cjk++;
    else other++;
  }
  return Math.ceil(cjk*0.95+other/3.5);
}
