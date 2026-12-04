const {test}=require('node:test');const assert=require('node:assert/strict');
const Palette=require('../js/weather-palette.js');
test('dry forecast sentinel is transparent without removing real precipitation colors',()=>{
  const pixels=new Uint8ClampedArray([1,2,3,255,43,149,242,255]);Palette.clearDry(pixels);
  assert.equal(pixels[3],0);assert.equal(pixels[7],255);
  assert.match(Palette.sld('Radar_1km_RainPrecipRate-Extrapolation'),/color="#010203" quantity="0"/);
  assert.match(Palette.sld('HRDPS.CONTINENTAL_RT'),/quantity="0.00002777777777777778"/);
});
test('radar uses the documented palette, excludes unknown pixels, and retains precipitation alpha',()=>{
  const pixels=new Uint8ClampedArray([0,163,224,255,1,0,0,255,255,68,0,255]);Palette.recolor(pixels);
  assert.equal(pixels[3],255);assert.equal(pixels[7],0);assert.equal(pixels[11],255);assert.notDeepEqual([...pixels.slice(0,3)],[0,163,224]);
  assert.deepEqual(Palette.color(0),[0,0,0,0]);
});

test('forecast coverage distinguishes missing pixels from dry and rainy forecasts',()=>{
  const source=new Uint8ClampedArray([0,0,0,0,1,2,3,255,43,149,242,255]);
  const mask=Palette.forecastCoverage(source);assert.equal(mask.missing,true);
  assert.deepEqual([...mask.data],[255,255,255,255,0,0,0,0,0,0,0,0]);
  assert.equal(source[7],255);Palette.clearDry(source);assert.equal(source[7],0);
  assert.equal(Palette.forecastCoverage(new Uint8ClampedArray([1,2,3,255,43,149,242,255])).missing,false);
});
