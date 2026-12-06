const assert = require('node:assert/strict');

async function checkKeySignaturePreview(page, {mobile=false,index=0,signCount,requireScroll=false}={}) {
  const signature=page.locator('#score .melete-key-signature-hit').nth(index);
  await signature.waitFor({state:'attached'});
  await page.evaluate(()=>document.fonts.ready);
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
    const center=b.left+b.width/2;
    points.push({x:b.left-3,y},{x:b.right+3,y},{x:center,y:b.top-3},{x:center,y:b.bottom+3});
    const prefix=[...el.ownerSVGElement.querySelectorAll('.melete-staff-prefix-hit')].find(n=>{
      const p=n.getBoundingClientRect();return p.left<=center&&center<=p.right&&p.top<=y&&y<=p.bottom;
    });
    if(prefix){
      const p=prefix.getBoundingClientRect();points.push({x:(p.left+b.left)/2,y});
    }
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
  const touch=(type,p)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:p?[{...p,radiusX:7,radiusY:7}]:[]});
  const move=p=>page.mouse.move(p.x,p.y);
  const calls=()=>page.evaluate(()=>window.__signaturePreviewCalls);
  await page.evaluate(()=>{
    window.__signaturePreviewCalls=0;
    const originals=[OscillatorNode,AudioBufferSourceNode].map(type=>{
      const start=type.prototype.start;
      type.prototype.start=function(...args){window.__signaturePreviewCalls++;return start.apply(this,args);};
      return ()=>{type.prototype.start=start;};
    });
    window.__restoreSignatureProbe=()=>{originals.forEach(fn=>fn());delete window.__restoreSignatureProbe;};
  });
  try{
    const seek=()=>page.locator('#seek').inputValue();
    const start=await seek();
    for(const p of probes.points){
      if(mobile)await touch('touchStart',p);
      else{await move(p);assert.equal(await page.locator('#score .hover-notehead').count(),0);await page.mouse.down();}
      assert.equal(await held(),0,`the signature is not a note (system ${index}, ${p.x},${p.y})`);
      if(mobile)await touch('touchEnd');else await page.mouse.up();
    }
    assert.equal(await calls(),0,'no notes or chords were sounded');
    assert.equal(await seek(),start,'pressing the staff prefix must not seek');
    let swipeDistance=0;
    if(!mobile){
      await move(probes.note);await page.mouse.down();
      assert.ok(await held(),'neighbor still sounds');
      await move(probes.points[1]);assert.equal(await held(),0,'dragging into the signature releases the preview');
      await move(probes.note);assert.ok(await held(),'dragging back into the music resumes preview');
      await page.mouse.up();
    }else{
      await touch('touchStart',probes.note);assert.ok(await held(),'neighbor still sounds on touch');
      await page.waitForTimeout(280);await touch('touchEnd');assert.equal(await held(),0);
      const sounded=await calls();
      const p=probes.points[probes.symbols+3]; // just outside the printed left edge
      const scroll=()=>page.evaluate(()=>window.scrollY+document.getElementById('score').scrollTop);
      const before=await scroll();
      await touch('touchStart',p);
      for(let dy=12;dy<=96;dy+=12)await touch('touchMove',{x:p.x,y:p.y-dy});
      // Stop the finger before lifting it so inertia cannot move the next system
      // between its geometry check and the following tap.
      await page.waitForTimeout(160);
      await touch('touchEnd');
      assert.equal(await calls(),sounded,'a native swipe from the margin must not chirp');
      assert.equal(await seek(),start,'a native swipe from the margin must not seek');
      swipeDistance=Math.abs(await scroll()-before);
      if(requireScroll)assert.ok(swipeDistance>20,'the page actually scrolls from the signature');
    }
    assert.ok(await calls()>0,'positive control: an actual note started Web Audio');
    return {silentPoints:probes.points.length,neighborPlays:true,mouseDrag:!mobile,swipeDistance};
  }finally{
    await cdp?.detach();await page.evaluate(()=>window.__restoreSignatureProbe?.());
  }
}

module.exports={checkKeySignaturePreview};
