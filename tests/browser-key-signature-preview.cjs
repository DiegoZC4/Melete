const assert = require('node:assert/strict');

async function checkKeySignaturePreview(page, {mobile=false,index=0,signCount}={}) {
  const signature=page.locator('#score .melete-key-signature-hit').nth(index);
  await signature.waitFor({state:'attached'});
  await signature.evaluate(el=>el.scrollIntoView({block:'center',inline:'nearest'}));
  const probes=await signature.evaluate(el=>{
    const b=el.getBoundingClientRect(), y=b.top+b.height*.55;
    const ink=[...el.ownerSVGElement.querySelectorAll('text')].filter(n=>/^[\uE260-\uE262]$/u.test(n.textContent)).map(n=>{
      const at=n.getStartPositionOfChar(0).matrixTransform(n.getScreenCTM());
      return {x:at.x+n.getBoundingClientRect().width/2,y:at.y};
    }).filter(p=>b.left<=p.x&&p.x<=b.right&&b.top<=p.y&&p.y<=b.bottom);
    const points=[...ink,...[.12,.5,.88].map(f=>({x:b.left+b.width*f,y}))];
    const hit=p=>document.elementsFromPoint(p.x,p.y).some(n=>el.contains(n));
    if(!points.every(hit))throw Error('Signature is not accessible under the pointer: '+JSON.stringify(points));
    const nearby=[...document.querySelectorAll('#score .range-hit,#score g[class] text')].flatMap(n=>{
      let x,y;
      if(n.matches('.range-hit')){const r=n.getBoundingClientRect();x=r.left+r.width/2;y=r.top+r.height/2;}
      else {
        if(![...n.textContent].some(c=>c.codePointAt(0)>=0xe0a0&&c.codePointAt(0)<=0xe0ff))return [];
        const p=n.getStartPositionOfChar(0).matrixTransform(n.getScreenCTM());
        x=p.x+n.getBoundingClientRect().width*.5;y=p.y;
      }
      const target=document.elementFromPoint(x,y);
      return target?.closest('#score')&&!target.closest('.score-note-layer')?[{x,y}]:[];
    }).sort((a,c)=>Math.hypot(a.x-points[1].x,a.y-y)-Math.hypot(c.x-points[1].x,c.y-y));
    return {points,symbols:ink.length,note:nearby[0]};
  });
  assert.ok(probes.note,'a nearby playable note or range head');
  assert.ok(probes.symbols>0,'hitbox contains actual printed accidentals');
  if(signCount!=null)assert.equal(probes.symbols,signCount);
  const cdp=mobile?await page.context().newCDPSession(page):null;
  const held=()=>page.locator('#score .preview-notehead').count();
  const touch=(type,p)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:p?[p]:[]});
  const move=p=>page.mouse.move(p.x,p.y);
  const calls=()=>page.evaluate(()=>window.__signaturePreviewCalls||0);
  await page.evaluate(()=>{
    if(!window.__qa?.engine)return;
    window.__signaturePreviewCalls=0;
    const fn=__qa.engine.holdNote;
    __qa.engine.holdNote=function(...args){window.__signaturePreviewCalls++;return fn.apply(this,args);};
    window.__restoreSignatureProbe=()=>{__qa.engine.holdNote=fn;delete window.__restoreSignatureProbe;};
  });
  try{
    for(const p of probes.points){
      if(mobile)await touch('touchStart',p);
      else{await move(p);assert.equal(await page.locator('#score .hover-notehead').count(),0);await page.mouse.down();}
      assert.equal(await held(),0,'the signature is not a note');
      if(mobile)await touch('touchEnd');else await page.mouse.up();
    }
    assert.equal(await calls(),0,'no notes or chords were sounded');
    if(!mobile){
      await move(probes.note);await page.mouse.down();
      assert.ok(await held(),'neighbor still sounds');
      await move(probes.points[1]);assert.equal(await held(),0,'dragging into the signature releases the preview');
      await move(probes.note);assert.ok(await held(),'dragging back into the music resumes preview');
      await page.mouse.up();
    }else{
      await touch('touchStart',probes.note);assert.ok(await held(),'neighbor still sounds on touch');
      await touch('touchEnd');assert.equal(await held(),0);
    }
    return {silentPoints:probes.points.length,neighborPlays:true,mouseDrag:!mobile};
  }finally{
    await cdp?.detach();await page.evaluate(()=>window.__restoreSignatureProbe?.());
  }
}

module.exports={checkKeySignaturePreview};
