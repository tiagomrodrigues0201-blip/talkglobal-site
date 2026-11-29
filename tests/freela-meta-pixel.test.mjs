import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const source = s => fs.readFileSync(new URL('../assets/freela/'+s, import.meta.url), 'utf8');
const fakePixel = '1234567890123456';
const placement = {
  pt: ['/freela-na-vida-real/', 'freela-na-vida-real', 'checkout-aprovacao.js', 'mercadopago-return.js'],
  es: ['/es/freelance-en-la-vida-real/', 'freelance-en-la-vida-real', 'es/freelance-es.js', 'es/mercadopago-return.js']
};
const makeStorage = () => {
 const m=new Map();
 return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};
};
const testUrl = 'https://talkglobalapp.com';
const consentKey = 'freela_meta_ads_consent_v1';
const id='12345678-1234-4234-8234-123456789abc';
const token='a'.repeat(64);
const node=()=>({hidden:true,dataset:{},events:{},removeAttribute(){},addEventListener(k,f){this.events[k]=f}});
const approved=(language, product)=>({paid:true,status:'approved',language,product_slug:product,value:19.9,currency:'BRL',transaction_id:'mp_12345',download_url:'/api/freela-download?mp_checkout_token='+token});
const tick = () => new Promise(r=>setTimeout(r,15));
function run(language, {stage='sales',origin=testUrl,realConfig=false,blankId=false,noTrack=false,storage=makeStorage(),payment=null,checkoutData=null}={}) {
 const [route, product, checkoutSrc, returnSrc]=placement[language];
 const input=node(), preference=node(), button=node(), status=node(), downloads=node();
 input.closest=()=>preference;
 const seen=[], redirects=[], events=[];
 const pathname=stage==='sales'?route:route+'mercadopago/';
 const context = {URL,URLSearchParams,AbortSignal, TextEncoder, Uint8Array, Date, JSON, setTimeout:(f,ms)=>{if(ms<=1200)return setTimeout(f,ms);},
  clearTimeout, crypto:{randomUUID:()=>id,subtle:webcrypto.subtle}, localStorage:storage,
  location:{origin,pathname,search:stage==='sales'?'?utm_source=instagram&token=not-for-meta':'?payment_id=12345&checkout_token='+token,hash:'',assign:url=>redirects.push(url)},
  history:{replaceState(){context.location.search='';}}, navigator:{globalPrivacyControl:noTrack},
  document:{currentScript:{dataset:{product,stage}},body:{appendChild(el){seen.push({url:new URL(el.src),referrer:el.referrerPolicy});queueMicrotask(()=>el.onload());}},
    createElement(tag){assert.equal(tag,'img');return {remove(){}};},querySelector(sel){return {'[data-meta-pixel-consent]':input,'[data-title]':node(),'[data-status]':status,'[data-download-link]':downloads,'[data-retry]':node()}[sel];},querySelectorAll:()=>[button],getElementById:()=>status},
  window:{addEventListener(){},gtag(...args){events.push(args); args[2]?.event_callback?.();}},
  fetch:async()=>({ok:true,json:async()=>stage==='sales'?(checkoutData??{url:'https://www.mercadopago.com.br/checkout/',value:19.9,currency:'BRL'}):payment})
 };
 const code=source('meta-pixel.js');
 const configured = realConfig ? code : code.replace(/const pixelId = '[^']*';/, "const pixelId = '"+(blankId?'':fakePixel)+"';");
 vm.runInNewContext(configured,context);
 if(stage==='sales') vm.runInNewContext(source(checkoutSrc),context);
 if(stage==='return'&&payment) vm.runInNewContext(source(returnSrc),context);
 return {context,seen,redirects,events,input,preference,button,downloads};
}
const names = x => x.seen.map(i=>i.url.searchParams.get('ev'));
test('blank ID and preview origin make no Meta requests even with consent',()=>{
 const s=makeStorage();s.setItem(consentKey,String(Date.now()));
 for(const opts of [{blankId:true},{realConfig:true,origin:'https://talkglobal-test.vercel.app'}]){
  const b=run('pt',{...opts,storage:s});assert.deepEqual(names(b),[]);assert.equal(b.preference.hidden,true);
 }
});
test('opt-in and privacy signals govern Meta independently of checkout or existing tracking',async()=>{
 for(const language of ['pt','es']){
  const b=run(language);
  assert.equal(b.preference.hidden,false); assert.equal(b.input.checked,false); assert.deepEqual(names(b),[]);
  b.input.checked=true;b.input.events.change();
  assert.deepEqual(names(b),['PageView','ViewContent']);
  const p=placement[language][1];
  assert.ok(b.seen.every(i=>i.url.origin==='https://www.facebook.com'&&i.referrer==='origin'&&!i.url.href.includes('not-for-meta')));
  assert.equal(b.seen[1].url.searchParams.get('cd[content_ids]'),p);
  await b.button.events.click();
  assert.deepEqual(names(b),['PageView','ViewContent','InitiateCheckout']);
  assert.equal(b.seen[2].url.searchParams.get('cd[currency]'),'BRL');
  assert.equal(b.seen[2].url.searchParams.get('eid'),'tg-freela-checkout-'+id);
  assert.equal(b.redirects.length,1);assert.equal(b.events[0][1],'begin_checkout');
  b.input.checked=false;b.input.events.change();
  assert.equal(b.context.window.talkglobalMetaFreela.checkout('22345678-1234-4234-8234-123456789abc'),null);
 }
 const p=run('es',{noTrack:true});p.input.checked=true;p.input.events.change();assert.deepEqual(names(p),[]);assert.equal(p.input.checked,false);
 await p.button.events.click();assert.equal(p.redirects.length,1);
});
test('failed/unsafe checkout never sends Meta InitiateCheckout',async()=>{
 for(const checkoutData of [{value:14.99,currency:'BRL',url:'https://www.mercadopago.com.br/'},{value:19.9,currency:'BRL',url:'https://example.net/'}]){
  const b=run('pt',{checkoutData});b.input.checked=true;b.input.events.change(); await b.button.events.click();
  assert.deepEqual(names(b),['PageView','ViewContent']);assert.equal(b.redirects.length,0);
 }
});
test('for both languages only an approved, exact, server-verified return can send a purchase after bearer removal',async()=>{
 for(const language of ['pt','es']){
  const product=placement[language][1];const s=makeStorage();
  s.setItem(consentKey,String(Date.now()));
  const full=approved(language,product);
  for(const payment of [{...full,paid:false,status:'pending'},{...full,paid:false,status:'rejected'},{...full,value:14.99},{...full,product_slug:'other'}]){
   const b=run(language,{stage:'return',storage:s,payment});await tick();assert.deepEqual(names(b),[]);
  }
  const noConsent=run(language,{stage:'return',payment:full});await tick();
  assert.deepEqual(names(noConsent),[]);assert.equal(noConsent.downloads.dataset.ready,'true');
  const b=run(language,{stage:'return',storage:s,payment:full});await tick();
  assert.deepEqual(names(b),['Purchase']);assert.equal(b.downloads.dataset.ready,'true');
  assert.equal(b.seen[0].url.searchParams.get('cd[value]'),'19.90');
  assert.equal(b.seen[0].url.searchParams.get('cd[content_ids]'),product);
  assert.match(b.seen[0].url.searchParams.get('eid'),/^tg-freela-purchase-[a-f0-9]{64}$/);
  assert.doesNotMatch(b.seen[0].url.href,new RegExp(token+'|mp_12345|checkout_token'));
  const reload=run(language,{stage:'return',storage:s,payment:full});await tick();assert.deepEqual(names(reload),[]);
 }
});
test('theme, price and order hooks remain present with a default-off consent control', () => {
 const home=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert.match(home,/<strong>R\$ 19,90<\/strong>/);
 for(const [route,product,checkout,refund] of Object.values(placement)){
  const read=path=>fs.readFileSync(new URL('..'+path+'index.html',import.meta.url),'utf8');
  const html=read(route);assert.match(html,/data-meta-pixel-preference hidden/);
  assert.doesNotMatch(html,/data-meta-pixel-consent[^>]*checked/);
  assert.ok(html.indexOf('data-product="'+product+'"')<html.indexOf(checkout));
  assert.match(html,/data-openai-ads-consent/);assert.match(html,/googletagmanager\.com/);
  const back=read(route+'mercadopago/');assert.ok(back.indexOf('data-stage="return"')<back.indexOf(refund));
 }
});
