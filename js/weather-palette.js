/* Shared precipitation palette. Radar RGB lookup: RainViewer documented Universal Blue table. */
const WeatherPalette = (() => {
  const stops = [[0,[43,149,242]],[0.1,[43,149,242]],[2.5,[100,99,228]],[7.5,[160,65,218]],[15,[213,82,184]],[30,[246,162,100]],[50,[255,239,125]],[125,[255,249,184]]];
  const source = [["88ddee",15],["6cd1eb",16],["51c5e8",17],["36bae5",18],["1baee2",19],["00a3e0",20],["009ad5",21],["0091ca",22],["0088bf",23],["007fb4",24],["0077aa",25],["0070a3",26],["00699c",27],["006295",28],["005b8e",29],["005588",30],["005180",31],["004e78",32],["004a70",33],["004768",34],["ffee00",35],["ffe000",36],["ffd200",37],["ffc500",38],["ffb700",39],["ffaa00",40],["ff9f00",41],["ff9500",42],["ff8b00",43],["ff8100",44],["ff4400",45],["f23600",46],["e62800",47],["d91b00",48],["cd0d00",49],["c10000",50],["a80000",51],["8f0000",52],["760000",53],["5d0000",54],["ffaaff",55],["ff9fff",56],["ff95ff",57],["ff8bff",58],["ff81ff",59],["ff77ff",60],["ff6cff",61],["ff62ff",62],["ff58ff",63],["ff4eff",64],["ffffff",65],["ffffff",66],["ffffff",67],["ffffff",68],["ffffff",69],["ffffff",70],["ffffff",71],["ffffff",72],["ffffff",73],["ffffff",74],["00ff00",75],["00ff00",76],["00ff00",77],["00ff00",78],["00ff00",79],["00ff00",80],["00ff00",81],["00ff00",82],["00ff00",83],["00ff00",84],["00ff00",85],["00ff00",86],["00ff00",87],["00ff00",88],["00ff00",89],["00ff00",90],["00ff00",91],["00ff00",92],["00ff00",93],["00ff00",94],["00ff00",95]];
  const lookup = new Map(source.map(([hex,dbz]) => [parseInt(hex,16), dbz]));
  function color(rate) {
    if (!(rate > 0)) return [0,0,0,0];
    let i=1; while(i<stops.length-1 && rate>stops[i][0]) i++;
    const a=stops[i-1],b=stops[i],t=Math.max(0,Math.min(1,(rate-a[0])/(b[0]-a[0])));
    return a[1].map((n,k)=>Math.round(n+(b[1][k]-n)*t)).concat(255);
  }
  function recolor(data, coverage=false) {
    for(let i=0;i<data.length;i+=4) {
      if(!data[i+3]) continue;
      if(coverage) { data[i]=data[i+1]=data[i+2]=100;data[i+3]=35;continue; }
      const dbz=lookup.get((data[i]<<16)|(data[i+1]<<8)|data[i+2]);
      if(dbz===undefined || dbz<15) {data[i+3]=0;continue;}
      // Marshall–Palmer rain-equivalent estimate; the UI labels relative
      // intensity rather than implying exact rainfall or precipitation type.
      const rgba=color(Math.pow(Math.pow(10,dbz/10)/200,1/1.6));
      data[i]=rgba[0];data[i+1]=rgba[1];data[i+2]=rgba[2];
    }
    return data;
  }
  function forecastCoverage(data){
    // Transparent source pixels are no-data. The opaque dry sentinel is a
    // valid zero-rain forecast and must never be classified as unavailable.
    const mask=new Uint8ClampedArray(data.length);let missing=false;
    for(let i=0;i<data.length;i+=4)if(data[i+3]===0){mask[i]=mask[i+1]=mask[i+2]=mask[i+3]=255;missing=true;}
    return {data:mask,missing};
  }
  function clearDry(data){
    // MapServer ignores per-entry SLD opacity. A reserved RGB marks only the
    // zero-rain class, so clear pixels remain transparent on either base map.
    for(let i=0;i<data.length;i+=4)if(data[i]===1&&data[i+1]===2&&data[i+2]===3)data[i+3]=0;
    return data;
  }
  function sld(layer) {
    const scale=layer==='HRDPS.CONTINENTAL_RT'?3600:1;
    const entries=stops.map(([q,rgb])=>`<ColorMapEntry color="#${(q===0?[1,2,3]:rgb).map(n=>n.toString(16).padStart(2,'0')).join('')}" quantity="${q/scale}"/>`).join('');
    return `<StyledLayerDescriptor version="1.0.0" xmlns="http://www.opengis.net/sld"><NamedLayer><Name>${layer}</Name><UserStyle><Name>tripcams-precip-v2</Name><IsDefault>1</IsDefault><FeatureTypeStyle><Rule><RasterSymbolizer><Opacity>1</Opacity><ColorMap>${entries}</ColorMap></RasterSymbolizer></Rule></FeatureTypeStyle></UserStyle></NamedLayer></StyledLayerDescriptor>`;
  }
  return {color,recolor,forecastCoverage,clearDry,sld};
})();
if(typeof module!=='undefined')module.exports=WeatherPalette;
