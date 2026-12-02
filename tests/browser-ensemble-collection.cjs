// Test a real hosted collection without opening the host machine's microphone.
const path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.GUI_QA_NODE_MODULES?path.join(process.env.GUI_QA_NODE_MODULES,'playwright'):'playwright');
const {checkPage,view}=require('./browser-ensemble-input.cjs');
async function run(){
  const base=new URL(process.argv[2] || 'http://127.0.0.1:8809/');
  const browser=await chromium.launch({headless:true,channel:process.env.QA_BROWSER_CHANNEL || undefined});
  try{
    require('./browser-silent-output.cjs').useSilentOutput(browser);
    for(const [song,width] of [['autumn',1360],['the-seed',393]]){
      const c=await browser.newContext({viewport:{width,height:900},deviceScaleFactor:1});
      try{
        await c.addInitScript(()=>{if(navigator.mediaDevices)Object.defineProperty(navigator.mediaDevices,'getUserMedia',
          {value:()=>{throw Error('An ensemble test must not open a physical microphone.');}});});
        const p=await c.newPage();
        if(process.env.QA_PREVIEW_HELPER){
          const {trustedPhoneShare}=require(process.env.QA_PREVIEW_HELPER);
          const share=await trustedPhoneShare(8809);
          await p.goto(share.origin+share.launchPath+'?to='+encodeURIComponent('/?song='+song+'&tracks=8'));
          base.href=share.origin+'/';
        }
        const url=new URL(base);url.searchParams.set('song',song);url.searchParams.set('tracks','8');
        const result=await checkPage(p,url.href);
        const f=await view(p);
        const sizes=await f.locator('#ensemblePanel').evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth}));
        assert.ok(sizes.scroll<=sizes.width+2,JSON.stringify(sizes));
        // Leaving an active song checkpoints it and never arms the warm hidden player.
        await f.locator('[data-e=source]').selectOption('demo');await f.locator('[data-e=record]').click();
        await f.waitForFunction(()=>document.querySelector('[data-e=time]').textContent==='0:01');
        await f.locator('#songToggle').click();const other=await view(p);
        assert.equal(await other.locator('#ensemblePanel').getAttribute('data-state'),'idle');
        await f.waitForFunction(()=>document.querySelector('#ensemblePanel').dataset.state==='idle');
        assert.equal(await f.locator('[data-e=library] option').count(),3);
        assert.equal(new URL(p.url()).searchParams.get('tracks'),'8');
        console.log(JSON.stringify({song,width,...result,reloaded:true,isolatedSilentLane:true,switchSaved:true}));
      }finally{await c.close();}
    }
  }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
