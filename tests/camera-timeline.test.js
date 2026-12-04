const {test}=require('node:test');
const assert=require('node:assert/strict');
const Camera=require('../js/camera-timeline.js');
test('provider capture timestamps are parsed as UTC and invalid dates rejected',()=>{
  assert.equal(Camera.captureTime('20261204183001'),Date.parse('2026-12-04T18:30:01Z'));
  for(const token of ['20261304183001','20260231183001','../bad','20261204'])assert.ok(Number.isNaN(Camera.captureTime(token)));
});
test('replay selects the closest preceding capture and never borrows future or stale images',()=>{
  const tokens=['20261204181000','20261204182000','20261204183000'];
  assert.equal(Camera.preceding(tokens,Date.parse('2026-12-04T18:25Z')),'20261204182000');
  assert.equal(Camera.preceding(tokens,Date.parse('2026-12-04T18:09Z')),null);
  assert.equal(Camera.preceding(tokens,Date.parse('2026-12-04T19:00Z')),null);
});

const vm=require('node:vm'),fs=require('node:fs');
function fixture(fetcher){
  const events={},labels=[],writes=[];let src='live.jpg',label=null;
  const img={dataset:{cameraId:'bc-56',originalSrc:'live.jpg'},isConnected:true,complete:true,naturalWidth:640,classList:{toggle(){}},
    getAttribute:()=>src,get src(){return src;},set src(v){src=v;writes.push(v);},removeAttribute(){},closest:()=>null,
    getBoundingClientRect:()=>({width:200,height:100,top:100,bottom:200,left:0,right:200}),
    parentElement:{querySelector:()=>label,appendChild(v){label=v;labels.push(v);}}};
  const ctx=vm.createContext({fetch:fetcher,AbortController,setTimeout,clearTimeout,console,
    window:{innerWidth:390,innerHeight:844,addEventListener:(n,f)=>events[n]=f},document:{querySelectorAll:()=>[img],createElement:()=>({remove(){label=null;}})}});
  vm.runInContext(fs.readFileSync(require.resolve('../js/camera-timeline.js'),'utf8')+'\nthis.camera=CameraTimeline;',ctx);ctx.camera.init();
  return{ctx,img,writes,labels,get label(){return label;},emit:detail=>events['tripcams:weather-time']({detail}),flush:async()=>{for(let i=0;i<8;i++)await new Promise(r=>setImmediate(r));}};
}
test('forecast holds one latest source while future ticks advance, then restores normal cameras',async()=>{
  const f=fixture(()=>assert.fail('forecast must not fetch replay'));
  f.emit({enabled:true,forecast:true,time:Date.now()});f.emit({enabled:true,forecast:true,time:Date.now()+60000});
  assert.equal(f.writes.length,0);assert.equal(f.label.textContent,'Latest · Held for forecast');
  f.emit({enabled:false});assert.equal(f.label,null);
});
test('late provider replay cannot replace a camera that has moved into forecast time',async()=>{
  let resolve;const f=fixture(()=>new Promise(r=>resolve=r));
  f.emit({enabled:true,forecast:false,time:Date.parse('2026-12-04T18:25Z')});
  f.emit({enabled:true,forecast:true,time:Date.parse('2026-12-04T19:25Z')});
  resolve({ok:true,json:async()=>['20261204182000']});await f.flush();
  assert.equal(f.img.src,'live.jpg');assert.equal(f.label.textContent,'Latest · Held for forecast');
});
test('published replay uses the selected capture URL; unsupported cameras remain labeled Latest',async()=>{
  const f=fixture(async()=>({ok:true,json:async()=>['20261204182000']}));
  f.emit({enabled:true,forecast:false,time:Date.parse('2026-12-04T18:25Z')});await f.flush();
  assert.equal(f.img.src,'https://www.drivebc.ca/images/replaytheday/56/20261204182000.jpg');assert.match(f.label.textContent,/Replay/);
  f.img.dataset.cameraId='wa-1';f.emit({enabled:true,forecast:false,time:Date.now()});assert.equal(f.label.textContent,'Latest · No replay');
});
