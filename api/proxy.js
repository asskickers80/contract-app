// Vercel 서버리스 프록시 — 인트라넷(INTRANET_TARGET)을 같은 출처(/)로 중계한다.
// dev의 Vite 프록시와 동일한 역할을 프로덕션(Vercel)에서 수행.
// 핵심: 인트라넷 로그인 세션 유지 → 요청의 Cookie 전달 + 응답 Set-Cookie의 Domain 제거로
//       브라우저가 Vercel 도메인에 쿠키를 저장하게 하고, 다음 요청에 다시 실어 보낸다.
//
// 라우팅: vercel.json이 /app/* (앱) 외 모든 경로를 이 함수로 rewrite하며,
//         원본 경로를 ?__path= 로 전달한다.

// 실행 시간 60초 — 기본(10초)이면 느린 전산 저장/조회가 중간에 끊겨 '응답 없음'이 된다
export const config = { api: { bodyParser: false }, maxDuration: 60 }

// 프록시에서 그대로 전달하면 안 되는 요청 헤더
const STRIP_REQUEST = new Set([
  'host', 'connection', 'content-length', 'accept-encoding',
  'x-vercel-id', 'x-vercel-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-real-ip', 'forwarded',
])
// 응답에서 다시 계산되어야 하는 헤더
const STRIP_RESPONSE = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection'])

// Set-Cookie 재작성: Domain 제거(→ Vercel 호스트에 저장), Secure 보장, SameSite 기본 Lax
export function rewriteSetCookie(cookie) {
  const parts = cookie.split(';').filter(p => !/^\s*domain=/i.test(p))
  let out = parts.join(';').trim()
  if (!/;\s*secure/i.test(out)) out += '; Secure'
  if (!/;\s*samesite=/i.test(out)) out += '; SameSite=Lax'
  return out
}

// Location(리다이렉트) 재작성: 대상 오리진으로 시작하면 경로만 남겨 프록시에 머물게 한다
export function rewriteLocation(location, targetOrigin) {
  if (!location) return location
  if (location.startsWith(targetOrigin)) return location.slice(targetOrigin.length) || '/'
  return location // 상대경로/외부링크는 그대로
}

// 정적 파일은 브라우저에 30분 캐시 — 프록시(서버리스)를 매번 왕복하지 않게 (전산 속도 개선)
// private: 공용 CDN에는 캐시하지 않는다(로그인이 필요한 이미지가 다른 사람에게 가지 않게)
export const STATIC_EXT = /\.(?:js|css|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|otf|eot)(?:\?|$)/i
export function applyStaticCache(headers, method, status, path) {
  if (method !== 'GET' || status !== 200 || !STATIC_EXT.test(path || '')) return
  const cc = String(headers['cache-control'] || '')
  if (/max-age=\d{3,}|immutable/i.test(cc)) return // 원본이 이미 길게 캐시하라고 한 것은 그대로
  headers['cache-control'] = 'private, max-age=1800'
  delete headers.pragma
  delete headers.expires
}

// 대상 URL 조립 — __path(원본 경로 + 쿼리)를 INTRANET_TARGET에 붙인다
export function buildTargetUrl(target, rawPath) {
  const base = target.replace(/\/$/, '')
  const path = rawPath && rawPath !== '' ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '/'
  return base + path
}

// 프록시 함수 URL에서 인트라넷으로 보낼 실제 경로+쿼리를 복원한다.
// Vercel rewrite(/api/proxy?__path=/원본경로)는 원 요청의 쿼리(mode, AuthTk, 검색어 등)를
// __path 옆의 형제 파라미터로 덧붙인다. __path만 읽으면 그 쿼리가 통째로 사라져
// 인증번호 발송(mode=authnum&AuthTk=...)이 서버에 파라미터 없이 도착 → "발송 안 됨/틀림".
// ⚠️ 형제 쿼리는 절대 디코딩/재인코딩하지 않는다: 인트라넷이 EUC-KR이라 한글 검색어가
//    %C7%D1%B1%DB(EUC-KR 바이트)로 오는데, URLSearchParams로 왕복하면 UTF-8로 해석돼
//    깨진다(검색 오작동). 원본 퍼센트인코딩 문자열을 그대로 이어 붙여 전달한다.
export function resolveTargetPath(reqUrl) {
  const qIdx = reqUrl.indexOf('?')
  if (qIdx === -1) return '/'
  const parts = reqUrl.slice(qIdx + 1).split('&')
  let pathEnc = null
  const rest = []
  for (const p of parts) {
    if (p === '__path' || p.startsWith('__path=')) pathEnc = p.slice(7) // '__path='.length === 7
    else rest.push(p) // 형제 쿼리는 RAW 그대로 (인코딩 보존)
  }
  // 경로만 디코딩(보통 ASCII). 형제 쿼리(rest)는 원본 바이트 인코딩 유지.
  let rawPath = '/'
  try { rawPath = pathEnc != null ? decodeURIComponent(pathEnc) || '/' : '/' } catch { rawPath = pathEnc || '/' }
  if (!rest.length) return rawPath
  return rawPath + (rawPath.includes('?') ? '&' : '?') + rest.join('&')
}

// 최상위 브라우저 방문(사람)이 루트로 들어오면 앱(/app/)으로 보낸다.
// iframe 안에서의 요청(Sec-Fetch-Dest: iframe)이나 하위 경로는 인트라넷 그대로 프록시.
export function shouldRedirectToApp(path, headers) {
  if (path !== '/' && path !== '') return false
  if (/(?:^|;\s*)jl_browse=1(?:;|$)/.test(String(headers.cookie || ''))) return false // 앱에서 [회사 전산]으로 들어온 브라우징 중
  const dest = headers['sec-fetch-dest']
  const mode = headers['sec-fetch-mode']
  return dest === 'document' && mode === 'navigate' // 최상위 문서 내비게이션만
}

// 진단용 주입 스크립트(ASCII 전용 → latin1 주입 안전). 인트라넷 페이지 하단에 네트워크
// 로그 패널을 띄워, 발송 버튼이 어느 주소로(같은출처/CROSS) 요청하고 응답이 몇 번인지 보여준다.
// 원인 파악 후 제거 예정. fetch/XHR/form submit/window.open을 가로챈다.
const DIAG_SCRIPT = '<script>(function(){if(window.__diag)return;window.__diag=1;var box;' +
  'function ui(){if(box)return box;box=document.createElement("div");' +
  'box.style.cssText="position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:42%;overflow:auto;background:rgba(0,0,0,.86);color:#0f0;font:12px/1.4 monospace;padding:6px 8px;white-space:pre-wrap";' +
  'var h=document.createElement("div");h.textContent="[DIAG] network log (tap=clear)";h.style.cssText="color:#fff;font-weight:bold;margin-bottom:4px;cursor:pointer";' +
  'var list=document.createElement("div");h.onclick=function(){list.textContent="";};box.__l=list;box.appendChild(h);box.appendChild(list);' +
  '(document.body||document.documentElement).appendChild(box);return box;}' +
  'function line(s){var b=ui();var d=document.createElement("div");d.textContent=s;b.__l.appendChild(d);b.scrollTop=b.scrollHeight;}' +
  'var host=location.host;function tag(u){try{var x=new URL(u,location.href);return x.host===host?x.pathname+x.search:"CROSS["+x.host+"]"+x.pathname;}catch(e){return u;}}' +
  'var of=window.fetch;if(of)window.fetch=function(i,init){var u=(typeof i==="string")?i:(i&&i.url)||"";var m=(init&&init.method)||"GET";line("fetch "+m+" "+tag(u));return of.apply(this,arguments).then(function(r){line("  -> "+r.status+" "+tag(u));return r;},function(e){line("  -> ERR "+e);throw e;});};' +
  'var oo=XMLHttpRequest.prototype.open,ose=XMLHttpRequest.prototype.send;' +
  'XMLHttpRequest.prototype.open=function(m,u){this.__m=m;this.__u=u;return oo.apply(this,arguments);};' +
  'XMLHttpRequest.prototype.send=function(){var x=this;line("xhr "+(x.__m||"")+" "+tag(x.__u||""));x.addEventListener("loadend",function(){line("  -> "+x.status+" "+tag(x.__u||""));});return ose.apply(this,arguments);};' +
  'document.addEventListener("submit",function(e){var f=e.target;if(f&&f.tagName==="FORM")line("FORM "+(f.method||"GET")+" "+tag(f.getAttribute("action")||location.href));},true);' +
  'var ow=window.open;window.open=function(u){line("window.open "+tag(u||""));return ow.apply(this,arguments);};' +
  'document.addEventListener("click",function(e){var n=e.target;var a=n&&n.closest?n.closest("a"):null;' +
  'if(a)line("click a href="+(a.getAttribute("href")||"-")+" target="+(a.getAttribute("target")||"-")+" onclick="+(a.getAttribute("onclick")?"Y":"N"));' +
  'else if(n&&n.tagName)line("click "+n.tagName.toLowerCase()+(n.getAttribute&&n.getAttribute("onclick")?" onclick=Y":""));},true);' +
  'window.addEventListener("pagehide",function(){line("== PAGEHIDE: 이 페이지를 떠남 ==");});' +
  'window.addEventListener("error",function(e){line("JSERR "+(e.message||""));});' +
  'line("DIAG ready "+location.pathname);})();</script>'

// 주입 스크립트(ASCII 전용 — 한글은 \uXXXX). 전산 페이지는 일반 브라우저 화면 그대로 열리고, 이 스크립트는 둘만 한다:
//  (1) document.domain 크래시 방지: 인트라넷이 document.domain="jumpoline.com"을 설정하는데
//      프록시 주소에선 SecurityError로 페이지 스크립트가 멈춘다 → setter 무력화
//  (2) 화면 왼쪽 아래에 [앱으로 | 캡처 | 읽기] 버튼 — 어느 창(새 창 포함)에서든 바로 읽기/캡처로 넘어간다
//      읽기: 본문(하위 프레임·입력칸 값·숨은 탭 포함)을 넘겨 두고 앱으로 이동 → 앱이 AI로 읽어 매물카드를 만든다
//      캡처: 앱으로 이동해 캡처 고르기 화면으로 (직접 화면 캡처 후 선택)
export const FRAME_KEEP_SCRIPT = '<script>' + String.raw`(function(){if(window.__fk)return;window.__fk=1;
try{Object.defineProperty(document,"domain",{configurable:true,get:function(){return location.hostname;},set:function(){}});}catch(e){}
var SK={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEMPLATE:1,HEAD:1,LINK:1,META:1};
var BK={DIV:1,P:1,TR:1,LI:1,UL:1,OL:1,TABLE:1,TBODY:1,THEAD:1,TFOOT:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,BR:1,HR:1,SECTION:1,ARTICLE:1,FORM:1,DL:1,DT:1,DD:1,FIELDSET:1,LEGEND:1,CAPTION:1,HEADER:1,FOOTER:1,NAV:1,CENTER:1};
var SI={button:1,submit:1,reset:1,image:1,file:1,password:1};
function ct(el){var g=el.tagName;
if(g==="INPUT"){var t=(el.type||"text").toLowerCase();if(SI[t])return "";
if(t==="checkbox"||t==="radio")return el.checked?"[\uc120\ud0dd\ub428"+(el.value&&el.value!=="on"?": "+el.value:"")+"]":"";
var v=(el.value||"").trim();
if(t==="hidden"){var n=el.name||el.id||"";if(!n||v.length>100||/view|token|csrf|auth|state/i.test(n))return "";return v?"[\uac12("+n+"): "+v+"]":"";}
return v?"[\uac12: "+v+"]":"";}
if(g==="TEXTAREA"){var x=(el.value||"").trim();return x?"[\uac12: "+x+"]":"";}
if(g==="SELECT"){var o=el.options&&el.options[el.selectedIndex];var s=o&&(o.text||"").trim();return s?"[\uc120\ud0dd: "+s+"]":"";}
return "";}
function wk(n,vw,vs,B,dp){
if(n.nodeType===3){var tt=(n.nodeValue||"").replace(/\s+/g," ").trim();if(tt)B[vs?0:1].push(tt," ");return;}
if(n.nodeType!==1)return;var g=n.tagName;if(SK[g]||n.id==="__intraBar")return;
var v=vs;if(v){try{var cs=vw.getComputedStyle(n);if(cs.display==="none"||cs.visibility==="hidden")v=false;}catch(e){}}
var b=B[v?0:1];
if(g==="IFRAME"||g==="FRAME"){if(dp<5){try{var d=n.contentDocument;if(d&&d.body){b.push("\n");wk(d.documentElement,d.defaultView,v,B,dp+1);b.push("\n");}}catch(e){}}return;}
var c=ct(n);if(c){b.push(c," ");return;}
if(g==="SELECT"||g==="INPUT"||g==="TEXTAREA")return;
var bl=BK[g];if(bl)b.push("\n");
for(var i=0;i<n.childNodes.length;i++)wk(n.childNodes[i],vw,v,B,dp);
if(g==="TD"||g==="TH")b.push(" | ");if(bl)b.push("\n");}
function ty(a){return a.join("").replace(/[ \t]+/g," ").replace(/ ?\n ?/g,"\n").replace(/\n{3,}/g,"\n\n").trim();}
function tx(w){var d=w.document;if(!d||!d.documentElement)return "";var B=[[],[]];
try{wk(d.documentElement,w,true,B,0);}catch(e){}
var vi=ty(B[0]),hi=ty(B[1]).slice(0,8000);return hi?vi+"\n\n[\uc228\uaca8\uc9c4 \uc601\uc5ed]\n"+hi:vi;}
function pp(){try{return !!(window.frameElement&&window.frameElement.__jlPop);}catch(e){return false;}}
function pr(){try{var x=window;while(x!==x.top){if(x.frameElement&&x.frameElement.__jlPop)return x;x=x.parent;}}catch(e){}return null;}
function big(){try{if(window===window.top||pp())return true;
return (window.innerWidth*window.innerHeight)>=0.35*(window.top.innerWidth*window.top.innerHeight);}catch(e){return false;}}
function btn(label,bg,fn){var b=document.createElement("button");b.type="button";b.textContent=label;
b.style.cssText="background:"+bg+";color:#fff;border:0;border-radius:999px;padding:12px 18px;font:700 15px sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35);opacity:.96";
b.onclick=fn;return b;}
function go(){window.top.location.href="/app/";}
function hostFor(){if(big())return window;var best=null,ba=0;
(function w(x,d){try{var dc=x.document;if(dc&&dc.body&&dc.body.tagName!=="FRAMESET"&&typeof x.__jlPop==="function"){var a=x.innerWidth*x.innerHeight;if(a>ba){ba=a;best=x;}}for(var i=0;i<x.frames.length&&d<5;i++)w(x.frames[i],d+1);}catch(e){}})(window.top,0);
return best;}
function named(n){var f=null;(function w(x,d){try{if(x!==window.top&&x.name===n)f=x;for(var i=0;i<x.frames.length&&d<5;i++)w(x.frames[i],d+1);}catch(e){}})(window.top,0);return f;}
window.__jlPop=function(u,n,ft,op){
var dc=document,W=window.innerWidth,H=window.innerHeight,m=/width=(\d+)/.exec(ft||""),h=/height=(\d+)/.exec(ft||"");
var nm=n&&n!=="_blank"?n:"";
var ov=nm&&dc.querySelector('iframe[name="'+nm+'"]');
if(ov&&ov.__jlPop){if(u&&u!=="about:blank"){try{ov.src=new URL(u,op.location.href).href;}catch(e){}}return ov.contentWindow;}
var pw=Math.min(m?+m[1]+16:W*0.94,W-12),ph=Math.min(h?+h[1]+56:H*0.94,H-12);
var bar=dc.getElementById("__intraBar");if(bar)bar.style.display="none";
var wr=dc.createElement("div");wr.className="__jlov";
wr.style.cssText="position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center";
var pn=dc.createElement("div");pn.style.cssText="width:"+pw+"px;height:"+ph+"px;background:#fff;border-radius:12px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 8px 30px rgba(0,0,0,.4)";
var hd=dc.createElement("div");hd.style.cssText="flex:0 0 40px;display:flex;justify-content:flex-end;align-items:center;background:#eceff4";
var f=dc.createElement("iframe");f.name=nm||"__jlp"+(+new Date());f.style.cssText="flex:1;width:100%;border:0;background:#fff";
function close(){try{wr.parentNode&&wr.parentNode.removeChild(wr);}catch(e){}
if(!dc.querySelector(".__jlov")){var b=dc.getElementById("__intraBar");if(b)b.style.display="flex";}}
var x=dc.createElement("button");x.type="button";x.textContent="\u2715";
x.style.cssText="width:56px;height:40px;border:0;background:transparent;font:700 20px sans-serif;color:#333";x.onclick=close;
hd.appendChild(x);pn.appendChild(hd);pn.appendChild(f);wr.appendChild(pn);
f.__jlPop=1;f.__jlOpener=op;f.__jlClose=close;
dc.body.appendChild(wr);
if(u&&u!=="about:blank"){try{f.src=new URL(u,op.location.href).href;}catch(e){f.src=u;}}
return f.contentWindow;};
try{var fe=window.frameElement;if(fe&&fe.__jlPop){
Object.defineProperty(window,"opener",{configurable:true,get:function(){return fe.__jlOpener;}});
window.close=function(){fe.__jlClose();};}}catch(e){}
var oo=window.open;
window.open=function(u,n,ft){
if(typeof u==="string"&&/^\s*javascript:/i.test(u))return oo.apply(window,arguments);
if(n==="_self"||n==="_top"||n==="_parent"||(n&&n!=="_blank"&&named(n)))return oo.apply(window,arguments);
var h=null;try{h=hostFor();}catch(e){}
if(!h)return oo.apply(window,arguments);
return h.__jlPop(u,n,ft,window);};
document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");
if(!a||e.defaultPrevented||a.getAttribute("onclick"))return;
if((a.getAttribute("target")||"").toLowerCase()!=="_blank")return;
var hr=a.getAttribute("href");if(!hr||/^\s*(javascript|#|mailto|tel)/i.test(hr))return;
e.preventDefault();window.open(a.href,"_blank");},true);
function ld(cb){if(window.html2canvas)return cb();var s=document.createElement("script");s.src="/app/vendor/html2canvas.min.js";s.onload=function(){cb();};s.onerror=function(){cb("x");};document.head.appendChild(s);}
function bl(w,h){var c=document.createElement("canvas");c.width=Math.max(1,Math.round(w));c.height=Math.max(1,Math.round(h));var x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);return c;}
function fixTa(od,cd){try{var o=od.querySelectorAll("textarea"),c=cd.querySelectorAll("textarea");
for(var i=0;i<c.length&&i<o.length;i++){var s=od.defaultView.getComputedStyle(o[i]),dv=cd.createElement("div");
dv.textContent=o[i].value;
dv.style.cssText="white-space:pre-wrap;word-break:break-all;overflow:hidden;box-sizing:border-box;display:inline-block;vertical-align:top;width:"+o[i].offsetWidth+"px;min-height:"+o[i].offsetHeight+"px;font-size:"+s.fontSize+";font-family:"+s.fontFamily+";font-weight:"+s.fontWeight+";line-height:"+s.lineHeight+";color:"+s.color+";background-color:"+s.backgroundColor+";border:"+s.borderTopWidth+" "+s.borderTopStyle+" "+s.borderTopColor+";padding:"+s.paddingTop+" "+s.paddingRight+" "+s.paddingBottom+" "+s.paddingLeft;
c[i].parentNode.replaceChild(dv,c[i]);}}catch(e){}}
function cw(win,sc,full,dp){var d=win.document,de=d.documentElement,fs=!!(d.body&&d.body.tagName==="FRAMESET");
var vw=win.innerWidth,vh=win.innerHeight;
var w=full?Math.max(de.scrollWidth,vw):vw,h=full?Math.min(Math.max(de.scrollHeight,vh),6000):vh;
var sx=full?0:(win.pageXOffset||0),sy=full?0:(win.pageYOffset||0);
var p=fs?Promise.resolve(bl(w*sc,h*sc)):window.html2canvas(d.body,{scale:sc,useCORS:true,logging:false,backgroundColor:"#ffffff",width:w,height:h,windowWidth:w,windowHeight:h,x:sx,y:sy,scrollX:0,scrollY:0,ignoreElements:function(e){return e.id==="__intraBar"||e.className==="__jlov";},onclone:function(cd){fixTa(d,cd);}});
return p.then(function(cv){if(dp>=4)return cv;
var cx=cv.getContext("2d"),ch=Promise.resolve();cx.setTransform(1,0,0,1,0,0);
Array.prototype.forEach.call(d.querySelectorAll("iframe,frame"),function(f){ch=ch.then(function(){
if(f.closest&&f.closest(".__jlov"))return;
var r=f.getBoundingClientRect(),cwn;try{cwn=f.contentWindow;if(!cwn||!cwn.document||!cwn.document.documentElement)return;}catch(e){return;}
if(r.width<20||r.height<20)return;
try{var st=win.getComputedStyle(f);if(st.visibility==="hidden"||st.display==="none")return;}catch(e){}
return cw(cwn,sc,false,dp+1).then(function(c2){cx.drawImage(c2,(r.left+(win.pageXOffset||0)-sx)*sc,(r.top+(win.pageYOffset||0)-sy)*sc,r.width*sc,r.height*sc);c2.width=0;}).catch(function(){});});});
return ch.then(function(){return cv;});});}
function cap(b){if(b.__busy)return;b.__busy=1;var lb=b.textContent;b.textContent="...";
function fin(){b.__busy=0;b.textContent=lb;}
ld(function(er){if(er||!window.html2canvas){fin();alert("\ucea1\ucc98\uc5d0 \uc2e4\ud328\ud588\uc5b4\uc694");return;}
var R=pr()||window.top,fsR=!!(R.document.body&&R.document.body.tagName==="FRAMESET"),dr=R.document.documentElement;
var w=fsR?R.innerWidth:Math.max(dr.scrollWidth,R.innerWidth),h=fsR?R.innerHeight:Math.min(Math.max(dr.scrollHeight,R.innerHeight),6000);
var sc=Math.min(2,Math.sqrt(8000000/(w*h)));if(sc<0.5)sc=0.5;
cw(R,sc,!fsR,0).then(function(cv){
var im="",q=[0.85,0.7,0.55],i;
for(i=0;i<q.length;i++){im=cv.toDataURL("image/jpeg",q[i]);try{localStorage.setItem("contract.captureImage",JSON.stringify({image:im,ts:Date.now()}));break;}catch(e){im="";}}
cv.width=0;if(!im){fin();alert("\ucea1\ucc98\ub97c \uc800\uc7a5\ud558\uc9c0 \ubabb\ud588\uc5b4\uc694");return;}go();}).catch(function(){fin();alert("\ucea1\ucc98\uc5d0 \uc2e4\ud328\ud588\uc5b4\uc694");});});}
function mk(){
if(document.getElementById("__intraBar"))return;
if(!big()||!document.body||document.body.tagName==="FRAMESET")return;
var bar=document.createElement("div");bar.id="__intraBar";
bar.style.cssText="position:fixed;left:12px;bottom:12px;z-index:2147483647;display:flex;gap:8px";
var po=false;try{po=!!window.opener&&window.opener!==window;}catch(e){}
if(!pp())bar.appendChild(po?btn("\u2715 \ub2eb\uae30","#5f6368",function(){window.close();}):btn("\u2190 \uc571\uc73c\ub85c","#5f6368",go));
bar.appendChild(btn("\ud83d\udcf7 \ucea1\ucc98","#7c3aed",function(ev){cap(ev.currentTarget);}));
bar.appendChild(btn("\ud83d\udccb \uc77d\uae30","#0b57d0",function(){var t=tx(pr()||window.top);
if(t.replace(/\s/g,"").length<40){alert("\uc77d\uc744 \ub0b4\uc6a9\uc774 \uc5c6\uc5b4\uc694");return;}
try{localStorage.setItem("contract.intranetPending",JSON.stringify({text:t.slice(0,30000),url:location.href,ts:Date.now()}));}catch(e){alert("\ucea1\ucc98\ub97c \uc800\uc7a5\ud558\uc9c0 \ubabb\ud588\uc5b4\uc694");return;}
go();}));
document.body.appendChild(bar);}
function start(){mk();setInterval(function(){try{mk();}catch(e){}},1500);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start();
})();` + '</script>'

// 응답 본문(latin1)의 인트라넷 절대URL을 프록시 경유 경로로 바꾼다.
//  - 주(primary) 도메인(success) → 루트상대('') : 그대로 프록시에 머문다
//  - 그 외 *.jumpoline.com(api 등) → /__d/<host> : 핸들러가 그 도메인으로 중계
//    (예: https://api.jumpoline.com/Api/X → /__d/api.jumpoline.com/Api/X)
//    이렇게 하면 브라우저 입장에선 전부 같은 출처(프록시)라 CORS·세션 문제가 사라진다.
export function rewriteUrls(s, primaryOrigin) {
  const rel = primaryOrigin.replace(/^https?:/, '') // //success.jumpoline.com
  s = s.split(primaryOrigin).join('').split(rel).join('')
  s = s.replace(/https?:\/\/([a-z0-9.-]+\.jumpoline\.com)/gi, '/__d/$1')
  s = s.replace(/\/\/([a-z0-9.-]+\.jumpoline\.com)/gi, '/__d/$1') // protocol-relative
  return s
}

// 경로가 /__d/<host>/... 면 그 host(단, *.jumpoline.com만)로 중계한다. 아니면 primary로.
// (오픈 프록시 방지: jumpoline.com 도메인만 허용)
export function resolveUpstream(path, primaryTarget) {
  const m = path.match(/^\/__d\/([a-z0-9.-]+)(\/[\s\S]*)?$/i)
  if (m) {
    const host = m[1].toLowerCase()
    if (host === 'jumpoline.com' || host.endsWith('.jumpoline.com')) {
      return { target: 'https://' + host, path: m[2] || '/' }
    }
  }
  return { target: primaryTarget, path }
}

// HTML 문자열(latin1)의 가능한 한 앞쪽(=<head> 바로 뒤 → <html> 뒤 → 맨 앞)에 스크립트를 끼운다.
function injectHead(s, script) {
  const head = s.match(/<head[^>]*>/i)
  if (head) return s.replace(head[0], head[0] + script)
  const html = s.match(/<html[^>]*>/i)
  if (html) return s.replace(html[0], html[0] + script)
  return script + s
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// 원문 요청 본문 확보 — Vercel이 이미 파싱해 req.body를 채웠으면 원래 형식으로 되돌리고,
// 아니면(bodyParser 비활성) 원본 스트림을 그대로 읽는다. (로그인·인증번호 POST 손상 방지)
async function getRawBody(req) {
  const b = req.body
  if (b !== undefined && b !== null) {
    if (Buffer.isBuffer(b)) return b
    if (typeof b === 'string') return Buffer.from(b)
    const ct = (req.headers['content-type'] || '').toLowerCase()
    if (ct.includes('application/x-www-form-urlencoded')) return Buffer.from(new URLSearchParams(b).toString())
    if (ct.includes('application/json')) return Buffer.from(JSON.stringify(b))
    return Buffer.from(String(b))
  }
  return readBody(req)
}

// 순수 프록시 로직 (테스트에서 직접 호출) — Node 전역 fetch 사용
// selfOrigin: 프록시(Vercel) 자신의 오리진 — Origin/Referer를 인트라넷 것으로 교정해
//             ASP 서버의 CSRF/Referer 검사를 통과시킨다.
export async function proxyRequest({ target, method, path, headers, body, selfOrigin, diag, primaryOrigin }) {
  const targetOrigin = new URL(target).origin
  // Origin/Referer·URL 재작성 기준은 "페이지의 실제 오리진"인 primary(success). api 등
  // 다른 도메인으로 중계할 때도 백엔드는 success에서 온 요청으로 인식해야 한다.
  const originRef = primaryOrigin || targetOrigin
  const url = buildTargetUrl(target, path)

  const fwd = {}
  for (const [k, v] of Object.entries(headers)) {
    if (!STRIP_REQUEST.has(k.toLowerCase())) fwd[k] = v
  }
  // Origin/Referer를 인트라넷(primary) 오리진으로 교정 (서버가 "자기 사이트에서 온 요청"으로 인식)
  if (fwd.origin || fwd.Origin) { delete fwd.Origin; fwd.origin = originRef }
  const refKey = fwd.referer !== undefined ? 'referer' : (fwd.Referer !== undefined ? 'Referer' : null)
  if (refKey && selfOrigin) fwd[refKey] = String(fwd[refKey]).split(selfOrigin).join(originRef)

  const res = await fetch(url, {
    method,
    headers: fwd,
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
    redirect: 'manual', // 리다이렉트를 우리가 재작성
  })

  const outHeaders = {}
  const setCookies = []
  // Node fetch: 다중 Set-Cookie는 getSetCookie()로 수집
  const rawSetCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const c of rawSetCookie) setCookies.push(rewriteSetCookie(c))

  res.headers.forEach((value, key) => {
    const lk = key.toLowerCase()
    if (lk === 'set-cookie') return // 위에서 처리
    if (STRIP_RESPONSE.has(lk)) return
    // Location: primary→경로, 다른 jumpoline 도메인→/__d/host (프록시에 머물게)
    if (lk === 'location') { outHeaders[key] = rewriteUrls(value, originRef); return }
    outHeaders[key] = value
  })

  applyStaticCache(outHeaders, method, res.status, path)

  let bodyBuf = Buffer.from(await res.arrayBuffer())

  // 인트라넷 절대URL을 프록시 경로로 바꿔 프록시에 머물게 한다(문서/자원 한정).
  // ⚠️ 인트라넷이 EUC-KR/CP949 등 비-UTF-8일 수 있으므로 UTF-8 디코딩 금지.
  //    latin1(바이트 1:1 매핑)로 다뤄 ASCII 링크만 치환 → 한글 바이트·원본 charset 보존.
  const ct = res.headers.get('content-type') || ''
  const stripOrigin = (str) => rewriteUrls(str, originRef)

  // ⚠️ 핵심: 브라우저가 "문서로 탐색"한 응답(document/iframe)만 재작성·주입한다.
  //    AJAX(fetch/XHR) 응답은 인트라넷 JS가 그대로 읽어 화면에 쓰므로 한 바이트라도
  //    건드리면 "인증번호 발송" 같은 응답 메시지가 깨진다(= 인증번호 틀림의 진짜 원인).
  //    Sec-Fetch-Dest로 구분: document/iframe/frame(또는 헤더 없음)=문서, empty=AJAX.
  const dest = String(headers['sec-fetch-dest'] || headers['Sec-Fetch-Dest'] || '').toLowerCase()
  const isDocNav = dest === '' || dest === 'document' || dest === 'iframe' || dest === 'frame'

  if (ct.includes('text/html')) {
    if (isDocNav) {
      let s = stripOrigin(bodyBuf.toString('latin1'))
      s = injectHead(s, FRAME_KEEP_SCRIPT)   // 항상: 링크가 탭 밖(맨 위 창)으로 새지 않게
      if (diag) s = injectHead(s, DIAG_SCRIPT) // 선택: 진단 패널
      bodyBuf = Buffer.from(s, 'latin1')
    }
    // AJAX HTML 응답은 원본 그대로 통과 (인증 메시지 손상 방지)
  } else if (ct.includes('javascript') || ct.includes('text/css')) {
    // 자원 파일의 절대URL만 상대화 (화면 메시지가 아니므로 안전)
    bodyBuf = Buffer.from(stripOrigin(bodyBuf.toString('latin1')), 'latin1')
  }
  // JSON 등 그 외 응답은 건드리지 않는다 (AJAX 데이터 무손상)

  return { status: res.status, headers: outHeaders, setCookies, body: bodyBuf }
}

export default async function handler(req, res) {
  const target = process.env.INTRANET_TARGET
  if (!target) {
    res.statusCode = 500
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end('INTRANET_TARGET 환경변수가 설정되지 않았습니다 (Vercel 대시보드에서 등록하세요).')
    return
  }

  try {
    let path = resolveTargetPath(req.url) // __path + 형제 쿼리(mode/AuthTk 등) 복원
    // 앱의 [회사 전산] 진입점 — 전산 루트로 중계하고, 이후 루트 방문이 앱으로 튕기지 않게 쿠키를 심는다
    let browseCookie = null
    if (path === '/__go') {
      path = '/'
      browseCookie = 'jl_browse=1; Path=/; Secure; SameSite=Lax'
    }

    // 사람이 도메인 루트로 직접 방문 → 앱으로 이동 (인트라넷은 앱 안 천하통일 탭에서)
    if (!browseCookie && shouldRedirectToApp(path, req.headers)) { // 앱의 [회사 전산] 진입(/__go)은 앱으로 되돌리지 않는다
      res.statusCode = 302
      res.setHeader('location', '/app/')
      res.end()
      return
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await getRawBody(req)
    // 프록시 자신(Vercel)의 오리진 — Origin/Referer 교정용
    const proto = req.headers['x-forwarded-proto'] || 'https'
    const selfHost = req.headers['x-forwarded-host'] || req.headers.host
    const selfOrigin = selfHost ? `${proto}://${selfHost}` : undefined

    // 진단 패널: 문제 추적할 때만 INTRANET_DIAG=1 로 켠다 (평소엔 숨김)
    const diag = process.env.INTRANET_DIAG === '1'
    // 경로가 /__d/<host>/... 면 그 도메인(api 등)으로 중계. 아니면 primary(success).
    const up = resolveUpstream(path, target)
    const primaryOrigin = new URL(target).origin
    const out = await proxyRequest({
      target: up.target, method: req.method, path: up.path,
      headers: req.headers, body, selfOrigin, diag, primaryOrigin,
    })

    res.statusCode = out.status
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v)
    const cookies = browseCookie ? [...out.setCookies, browseCookie] : out.setCookies
    if (cookies.length) res.setHeader('set-cookie', cookies)
    res.end(out.body)
  } catch (err) {
    res.statusCode = 502
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end(`인트라넷 프록시 오류: ${err.message || err}`)
  }
}
