export const dashboard = (nonce:string) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tomato Live · Dispatch</title>
<style nonce="${nonce}">
body{background:#f3f5ef;color:#15352f;font:16px system-ui;max-width:1100px;margin:auto;padding:4vw}
h1{letter-spacing:-.04em;font-size:2.3rem}h2{font-size:1.15rem;margin-top:0}
section,article{background:white;border:1px solid #d7e0d6;border-radius:14px;padding:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:14px;margin:14px 0}
#cards{grid-template-columns:repeat(auto-fit,minmax(145px,1fr))}
b{display:block;font-size:1.55rem}button,input{padding:12px;border-radius:8px;border:1px solid #ccd7d2;font:inherit;max-width:90%}
button{background:#15352f;color:white;cursor:pointer}svg{width:100%;height:330px}
pre{overflow:auto}meter{width:52%;margin:0 10px}#status{font-weight:600}.warn{color:#ae3719}
</style>
<header>🍅 TOMATO LIVE &nbsp; / &nbsp; OPERATIONS</header><h1>Dispatch overview</h1>
<input id="token" type="password" aria-label="Admin bearer token" autocomplete="off" placeholder="Admin bearer token">
<button id="refresh">Refresh snapshot</button> <button id="clear">Clear</button>
<p id="status" role="status">Enter your token to load live operations.</p>
<main hidden id="data"><div class="grid" id="cards"></div>
<div class="grid"><section><h2>Supply and demand</h2>
<svg id="map" aria-label="H3 cells with available slots and waiting orders"></svg>
<p>Green · spare capacity &nbsp; Orange · shortage<br>Labels show free slots / waiting orders. North is up.</p></section>
<section><h2>Assigned within · last 24 hours</h2><div id="bars"></div>
<h2>Dispatch queues</h2><div id="queues"></div></section></div>
<section><h2>Offer history</h2><input id="order" placeholder="Order UUID" aria-label="Order UUID" size="38">
<button id="lookup">Inspect decisions</button><pre id="result"></pre></section></main>
<script nonce="${nonce}">
const el=id=>document.getElementById(id);
async function read(path){
  const r=await fetch('/api/admin/'+path,{headers:{Authorization:'Bearer '+el('token').value.trim()}});
  if(!r.ok) throw Error('Request failed ('+r.status+'). Check admin credentials and input.');
  return r.json();
}
function add(parent,tag,text){
  const item=document.createElement(tag);item.textContent=text;parent.append(item);return item;
}
function draw(cells){
  const map=el('map');map.replaceChildren();
  if(!cells.length) return;
  const scale=Math.cos(cells[0].boundary[0][0]*Math.PI/180);
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  for(const c of cells){
    const points=c.boundary.map(([lat,lng])=>{
      const x=lng*scale*10000,y=-lat*10000;
      left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
      return [x,y];
    });
    const shape=tag=>document.createElementNS(map.namespaceURI,tag);
    const poly=shape('polygon'),title=shape('title'),label=shape('text');
    poly.setAttribute('points',points.join(' '));
    poly.setAttribute('fill',c.available<c.waiting?'#ef9768':c.available===c.waiting?'#dde3de':'#7eceab');
    poly.setAttribute('stroke','white');
    title.textContent=c.cell+' · '+c.available+' free / '+c.waiting+' waiting';poly.append(title);
    for(const [i,axis] of ['x','y'].entries()) label.setAttribute(axis,points.reduce((s,p)=>s+p[i],0)/points.length);
    label.setAttribute('font-size','13');label.setAttribute('text-anchor','middle');label.setAttribute('dy','.35em');
    label.textContent=c.available+' / '+c.waiting;map.append(poly,label);
  }
  map.setAttribute('viewBox',[left-2,top-2,right-left+4,bottom-top+4].join(' '));
}
el('refresh').onclick=async()=>{
  el('data').hidden=true;el('result').textContent='';
  try{
    const s=await read('operations');
    el('status').className=s.alerts.length?'warn':'';
    el('status').textContent=s.city+' · '+new Date(s.generated).toLocaleString()+' · '+
      (s.alerts.map(a=>a.code+' '+a.count).join(', ')||'No invariant violations');
    el('cards').replaceChildren();
    const pct=v=>v==null?'—':(100*v).toFixed(1)+'%';
    for(const [name,value] of Object.entries({'Waiting':s.waiting,'Oldest':Math.ceil(s.oldest_seconds)+'s',
      'Online':s.online,'Utilization':pct(s.utilization),'Fairness · 24h':s.fairness?.toFixed(3)??'—',
      'Acceptance · 24h':pct(s.acceptance),'Offers/order · 24h':s.offers_per_order?.toFixed(2)??'—',
      'GPS rejected':s.gps.rejected,'GPS accepted':s.gps.accepted,'Outbox lag':Math.ceil(s.outbox.lag_seconds)+'s',
      'Pending events':s.outbox.pending,'History entries':s.history_entries}))
      add(add(el('cards'),'article',name),'b',value);
    el('bars').replaceChildren();el('queues').replaceChildren();
    for(const b of s.assignment_seconds){
      const row=add(el('bars'),'p',b.le===null?'Total':b.le+'s');
      const meter=add(row,'meter','');meter.max=s.assignment_seconds.at(-1).count||1;meter.value=b.count;row.append(String(b.count));
    }
    for(const q of s.queues)add(el('queues'),'p','Zone '+q.zone+' · '+q.waiting+' waiting · '+q.delayed+' delayed · '+q.lag_seconds.toFixed(1)+'s lag');
    draw(s.cells);el('data').hidden=false;
  }catch(e){el('status').textContent=e.message}
};
el('lookup').onclick=async()=>{
  try{el('result').textContent=JSON.stringify(await read('orders/'+encodeURIComponent(el('order').value.trim())+'/decisions'),null,2)}
  catch(e){el('result').textContent=e.message}
};
el('clear').onclick=()=>{el('token').value='';location.reload()};
</script></html>`;
