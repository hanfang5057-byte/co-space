window.__COSPACE_LOCAL_TOKEN__=__TOKEN__;
window.__COSPACE_UI_SESSION_ID__=__SESSION__;
(()=>{
  const id=__SESSION__,token=__TOKEN__,base=__BASE__;
  const send=action=>fetch(base+'/__cospace/ui/session',{method:'POST',headers:{'content-type':'application/json','x-cospace-token':token},body:JSON.stringify({id,action}),keepalive:action==='close'});
  let timer,paused=false;
  const open=()=>{paused=false;clearInterval(timer);timer=setInterval(()=>send('heartbeat').catch(()=>{}),20000);return send('open')};
  const pause=()=>{paused=true;clearInterval(timer);return send('close')};
  const close=()=>{clearInterval(timer);return send('close')};
  window.__COSPACE_UI_SESSION__={open,pause,close};
  open().catch(()=>{});
  addEventListener('pagehide',()=>close().catch(()=>{}));
  addEventListener('pageshow',event=>{if(event.persisted&&!paused)open().catch(()=>{})});
})();
