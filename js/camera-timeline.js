/* Provider replay only: no background recording or synthetic camera frames. */
const CameraTimeline = (() => {
  const PROXY='https://trip-cams-cors.road-trip-cameras-app.workers.dev/';
  const manifests=new Map(),states=new WeakMap();
  let selected=null,initialized=false;
  function captureTime(token){
    if(!/^\d{14}$/.test(token))return NaN;
    const value=Date.UTC(+token.slice(0,4),+token.slice(4,6)-1,+token.slice(6,8),+token.slice(8,10),+token.slice(10,12),+token.slice(12,14));
    return new Date(value).toISOString().replace(/\D/g,'').slice(0,14)===token?value:NaN;
  }
  function preceding(tokens,time){
    return tokens.filter(token=>{const t=captureTime(token);return t<=time&&time-t<=15*60000;})
      .sort().at(-1)||null;
  }
  async function history(id){
    const old=manifests.get(id);if(old&&Date.now()-old.saved<5*60000)return old.promise;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
    const promise=fetch(PROXY+'?url='+encodeURIComponent(`https://www.drivebc.ca/api/webcams/${id}/replayTheDay/`),{signal:controller.signal,credentials:'omit',priority:'low'})
      .then(async response=>{if(!response.ok)throw new Error('Replay unavailable');const body=await response.json();if(!Array.isArray(body)||body.length>1000)throw new Error('Invalid replay');return body.filter(t=>typeof t==='string'&&Number.isFinite(captureTime(t)));})
      .finally(()=>clearTimeout(timer));
    manifests.set(id,{promise,saved:Date.now()});
    while(manifests.size>40)manifests.delete(manifests.keys().next().value);
    return promise;
  }
  function mark(img,text,kind){
    img.classList.toggle('camera-timeline-held',kind==='forecast');
    img.classList.toggle('camera-timeline-latest',kind==='latest');
    const parent=img.parentElement;if(!parent)return;
    let label=parent.querySelector(':scope > .camera-timeline-label');
    if(!text){label?.remove();return;}
    if(!label){label=document.createElement('span');label.className='camera-timeline-label';parent.appendChild(label);}
    label.textContent=text;
  }
  function assign(img,src){if(img.getAttribute('src')!==src)img.src=src;}
  function show(img,live,id,register=false){
    if(!img)return false;
    let state=states.get(img);
    if(!state){state={live,generation:0,liveError:img.onerror,liveLoad:img.onload};states.set(img,state);}
    if(register){state.liveError=img.onerror;state.liveLoad=img.onload;}
    // Keep a forecast snapshot stable even when the ordinary refresh timer runs.
    if(!selected?.enabled||!selected.forecast)state.live=live;
    const generation=++state.generation,selection=selected;
    if(!selection?.enabled){img.onload=state.liveLoad;img.onerror=state.liveError;mark(img,'','');return false;}
    const latest=()=>{
      state.historical=false;img.onerror=state.liveError;
      const text=selection.forecast?'Latest · Held for forecast':'Latest · No replay',kind=selection.forecast?'forecast':'latest';
      const loaded=()=>{state.liveLoad?.();if(state.generation===generation)mark(img,text,kind);};
      img.onload=loaded;assign(img,state.live);
      if(img.complete&&img.naturalWidth)loaded();else mark(img,'Loading latest…',kind);
    };
    if(selection.forecast){latest();return true;}
    const match=/^bc-(\d+)$/.exec(id||img.dataset.cameraId||'');
    if(!match){latest();return true;}
    // Avoid presenting an old replay while the new selection is being checked.
    mark(img,'Loading replay…','latest');
    history(match[1]).then(tokens=>{
      if(state.generation!==generation||selected!==selection||!img.isConnected)return;
      const token=preceding(tokens,selection.time);if(!token){latest();return;}
      const url=`https://www.drivebc.ca/images/replaytheday/${match[1]}/${token}.jpg`;
      state.historical=true;
      img.onerror=()=>{if(state.generation!==generation)return;img.onerror=null;latest();};
      const loaded=()=>{state.liveLoad?.();if(state.generation===generation)mark(img,new Date(captureTime(token)).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' · Replay','');};
      img.onload=loaded;assign(img,url);if(img.complete&&img.naturalWidth)loaded();
    }).catch(()=>{if(state.generation===generation&&selected===selection)latest();});
    return true;
  }
  function init(){
    if(initialized)return;initialized=true;
    window.addEventListener('tripcams:weather-time',event=>{
      selected=event.detail;
      for(const img of document.querySelectorAll('img[data-camera-id]')){
        if(selected.enabled&&img.closest('#modalOverlay')&&!img.closest('#modalOverlay').classList.contains('active'))continue;
        const rect=img.getBoundingClientRect();
        if(selected.enabled&&(!rect.width||!rect.height||rect.bottom<0||rect.top>window.innerHeight||rect.right<0||rect.left>window.innerWidth))continue;
        const live=img.dataset.originalSrc||states.get(img)?.live;
        if(!live)continue;
        const handled=show(img,live,img.dataset.cameraId);
        if(!handled){assign(img,states.get(img).live);img.removeAttribute('data-src');}
      }
    });
  }
  return {init,show,captureTime,preceding,isActive:()=>!!selected?.enabled};
})();
if(typeof module!=='undefined')module.exports=CameraTimeline;
