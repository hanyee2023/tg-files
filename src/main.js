import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { PromisedWebSockets } from 'telegram/extensions/PromisedWebSockets';
import { CustomFile } from 'telegram/client/uploads';
import { NewMessage } from 'telegram/events';
import bigInt from 'big-integer';   // gramJS iterDownload 的 offset 必须是 big-integer 对象（传 number 会抛 offset.divide is not a function）
import _mp4boxMod from './vendor/mp4box.all.js';
// mp4box 已内置为本地模块（src/vendor）：构建不再依赖 npm 解析该包，云端 CI 无需额外安装依赖
const MP4Box=(_mp4boxMod&&(_mp4boxMod.createFile?_mp4boxMod:(_mp4boxMod.default||{})))||{};

// ===== 安全存储兜底（必须在所有 localStorage 访问之前）=====
// 部分手机浏览器/WebView（隐私模式、拦截 Cookie、国内"极速"内核）访问 localStorage 会直接抛
// SecurityError；一旦在模块顶层抛出，整个应用都不会运行（屏显表现为 build=undefined）。
// 这里统一兜底：读不到→内存，写不进→内存，绝不在顶层抛错。
const _memStore={};
// cookie 兜底：手机隐私模式下 localStorage 常被禁/不持久，cookie 通常仍能跨刷新保留关键配置与登录态
function _cGet(k){ try{ const m=document.cookie.match('(^|; )'+k+'=([^;]*)'); if(m)return decodeURIComponent(m[2]); }catch(e){} return null; }
function _cSet(k,v){ try{ document.cookie=k+'='+encodeURIComponent(v)+';path=/;max-age='+(365*86400)+';samesite=lax'; }catch(e){} }
function sGet(k){ try{ const v=window.localStorage.getItem(k); if(v!==null&&v!==undefined)return v; }catch(e){} const c=_cGet(k); if(c!==null)return c; return (k in _memStore)?_memStore[k]:null; }
function sSet(k,v){ try{ window.localStorage.setItem(k,String(v)); }catch(e){} _cSet(k,String(v)); _memStore[k]=String(v); }
function sDel(k){ try{ window.localStorage.removeItem(k); }catch(e){} try{ document.cookie=k+'=;path=/;max-age=0'; }catch(e){} delete _memStore[k]; }

// ===== 配置 =====
// 版本标记：F12 控制台看这行日志即可确认部署是否更新（应与最新发布说明一致）
const BUILD='V1.2.17';
const BUILD_TIME='2026.12.25.2';
const BUILD_DETAIL='v2026.12.25.2 · 3 路并行分块下载提速(解决边载边播卡顿) · 修复增量同步把旧文件误判为新消息/误报角标 · 尾 moov 预取';
console.log('[tg] build', BUILD, BUILD_DETAIL);
// 诊断：确认流式播放能力（MSE + mp4box 是否成功加载），手机上也可在控制台核对
try{ console.log('[tg] mse='+(typeof MediaSource!=='undefined')+' mp4box='+!!(MP4Box&&MP4Box.createFile)); }catch(e){}
// 配置三级回退：构建期环境变量(VITE_*) → 页面全局 window.__TG_CONFIG → localStorage/内存
// 这样即便直接上传未带密钥的 dist，也能在登录卡片里填一次 API_ID/HASH/代理，免去反复重新打包
function _readCfg(){
  const env=import.meta.env||{};
  const w=(typeof window!=='undefined'&&window.__TG_CONFIG)||{};
  return {
    apiId: env.VITE_API_ID||w.apiId||sGet('tg_api_id')||'',
    apiHash: env.VITE_API_HASH||w.apiHash||sGet('tg_api_hash')||'',
    proxy: env.VITE_PROXY_DOMAIN||w.proxy||sGet('tg_proxy')||'',
  };
}
const _cfg=_readCfg();
// 注意：用 let 而非 const —— 表单保存时要在运行时更新（手机端 localStorage 不稳定，不能依赖刷新页面来重新读取）
let API_ID = parseInt(_cfg.apiId||'0',10)||0;
let API_HASH = _cfg.apiHash||'';
let PROXY_DOMAIN = _cfg.proxy||'';
// 暴露配置状态到全局，供页面上的“屏显诊断”读取（无需 F12）
function _syncCfg(){
  window.__CFG={build:BUILD, detail:BUILD_DETAIL, api:!!API_ID, hash:!!API_HASH, proxy:PROXY_DOMAIN||'(未设置)'};
  try{
    const t=document.getElementById('buildTag');
    if(t){
      const l=t.querySelector('.bt-left'), r=t.querySelector('.bt-right');
      if(l&&r){
        l.textContent=BUILD+' · '+BUILD_TIME;
        r.textContent='代理 '+(PROXY_DOMAIN||'未设置');
      }else if(!t.children.length){ t.textContent=BUILD; }
    }
  }catch(e){}
}
_syncCfg();
// 设置栏底部可点击版本号（构建版本 + 配置状态），点击显示环境诊断（只读，不再弹输入框）
try{
  let t=document.getElementById('buildTag');
  if(!t){ // 兜底：动态插到设置面板底部
    const pb=document.querySelector('#settings .panel-body');
    t=document.createElement('div'); t.id='buildTag';
    if(pb) pb.appendChild(t); else document.body.appendChild(t);
  }
  t.style.pointerEvents='auto'; t.style.cursor='pointer';
  t.onclick=function(){showEnvMissing(true);};
  _syncCfg();
}catch(e){}

// ===== 代理：重写 GramJS 内部 WebSocket 地址 =====
class ProxiedWebSockets extends PromisedWebSockets {
  getWebSocketLink(ip, port, testServers) {
    const path = `/apiws${testServers ? '_test' : ''}`;
    if (PROXY_DOMAIN) {
      // https 页面用 wss，http（本地调试）用 ws
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${scheme}://${PROXY_DOMAIN}/${ip}${path}`;
      console.info('[tg] WebSocket →', url);
      return url;
    }
    const direct = super.getWebSocketLink(ip, port, testServers);
    console.warn('[tg] WebSocket 直连（未走代理）→', direct, '—— 国内环境大概率连接超时！');
    return direct;
  }
  // 覆盖 connect：显式把二进制类型设为 arraybuffer（移动端 WebView 默认是 blob，
  // 配合下方 receive() 直接 Buffer.from(arraybuffer)，避免 new Response(blob) 在部分移动端解析异常）
  async connect(port, ip, testServers = false) {
    const p = await super.connect(port, ip, testServers);
    try { this.client && (this.client.binaryType = 'arraybuffer'); } catch (e) {}
    return p;
  }
  // 覆盖 receive：健壮地把 WS 收到的二进制转成 Buffer，兼容 ArrayBuffer / Blob / 字符串，
  // 不再依赖 new Response(message.data).arrayBuffer()（部分移动端 WebView 不支持）
  async receive() {
    const self = this;
    if (!this.client) return;
    this.client.onmessage = async (message) => {
      let data;
      try {
        const md = message.data;
        if (typeof ArrayBuffer !== 'undefined' && md instanceof ArrayBuffer) {
          data = Buffer.from(md);
        } else if (typeof Blob !== 'undefined' && md instanceof Blob) {
          data = Buffer.from(await md.arrayBuffer());
        } else if (typeof md === 'string') {
          data = Buffer.from(md, 'binary');
        } else if (md && md.buffer) {
          // Uint8Array / Buffer
          data = Buffer.from(md);
        } else {
          data = Buffer.from(md);
        }
      } catch (e) {
        console.warn('[tg] WS 数据解析失败（已忽略该包）：', e && e.message);
        return;
      }
      this.stream = Buffer.concat([this.stream, data]);
      if (this.resolveRead) this.resolveRead(true);
    };
  }
}
if (!PROXY_DOMAIN) console.warn('[tg] 未设置 VITE_PROXY_DOMAIN，将直连 Telegram（国内大概率失败）。');
// 代理按“调用时”读取 PROXY_DOMAIN，保证表单里改了代理也能立即生效（不再依赖刷新）
const _origFetch = self.fetch;
self.fetch = function (input, init) {
  let s = typeof input === 'string' ? input : (input?.url || '');
  if (PROXY_DOMAIN && s.includes('telegram.org') && !s.includes(PROXY_DOMAIN)) {
    try { const u = new URL(s); s = `https://${PROXY_DOMAIN}/${u.hostname}${u.pathname}${u.search}`; input = typeof input === 'string' ? s : new Request(s, input); } catch (e) {}
  }
  return _origFetch.call(self, input, init);
};

// ===== DOM =====
const $ = (id) => document.getElementById(id);
const _elRaw = {
  dialogs: $('dialogs'), searchInput: $('searchInput'),
  chatHeader: $('chatHeader'), chatAvatar: $('chatAvatar'),
  chatTitle: $('chatTitle'), chatStatus: $('chatStatus'),
  messages: $('messages'), composer: $('composer'),
  msgInput: $('msgInput'), btnSend: $('btnSend'), btnAttach: $('btnAttach'),
  fileInput: $('fileInput'), btnBack: $('btnBack'),
  btnMenu: $('btnMenu'), btnChatMenu: $('btnChatMenu'), btnSettingsClose: $('btnSettingsClose'),
  settings: $('settings'), accAvatar: $('accAvatar'), accName: $('accName'), accSub: $('accSub'),
  segAccent: $('segAccent'),
  netdiskSelect: $('netdiskSelect'), btnEnterNetdisk: $('btnEnterNetdisk'), btnLogout: $('btnLogout'),
  bgFileInput: $('bgFileInput'), btnBgImage: $('btnBgImage'), btnBgReset: $('btnBgReset'),
  netdisk: $('netdisk'), netdiskTabs: $('netdiskTabs'), netdiskGrid: $('netdiskGrid'),
  btnNetdiskMenu: $('btnNetdiskMenu'),
  btnNetdiskUpload: $('btnNetdiskUpload'), netdiskFileInput: $('netdiskFileInput'),
  viewer: $('viewer'), viewerMedia: $('viewerMedia'), viewerVideo: $('viewerVideo'),
  viewerCap: $('viewerCap'), viewerClose: $('viewerClose'),
  viewerDownload: $('viewerDownload'), viewerShare: $('viewerShare'),
  viewerPrev: $('viewerPrev'), viewerNext: $('viewerNext'),
  details: $('details'), detailsPlaceholder: $('detailsPlaceholder'),
  detailsContent: $('detailsContent'), dAvatar: $('dAvatar'), dName: $('dName'),
  dSub: $('dSub'), dAbout: $('dAbout'), dStat: $('dStat'), dStatMore: $('dStatMore'),
  chatMenu: $('chatMenu'), toast: $('toast'),
  btnChatSearch: $('btnChatSearch'),
  chatSearch: $('chatSearch'), chatSearchInput: $('chatSearchInput'),
  chatSearchResults: $('chatSearchResults'), chatSearchClose: $('chatSearchClose'), chatSearchLoading: $('chatSearchLoading'),
  login: $('login'), loginPhone: $('loginPhone'), loginSend: $('loginSend'),
  loginStepPhone: $('loginStepPhone'), loginStepCode: $('loginStepCode'), loginCode: $('loginCode'),
  loginVerify: $('loginVerify'), loginBack: $('loginBack'), loginErr: $('loginErr'),
  mediaBrowser: $('mediaBrowser'), mediaBrowserGrid: $('mediaBrowserGrid'),
  mediaBrowserTitle: $('mediaBrowserTitle'), mediaBrowserClose: $('mediaBrowserClose'),
  btnNetdiskMenu: $('btnNetdiskMenu'),
};
// 防御：HTML 中若缺失某元素，返回 no-op 桩而非 undefined/null，
// 避免单个绑定报错导致整段脚本中断、整页白屏（缺失项仅静默失效 + 控制台告警）
const _elStub = new Proxy(function(){}, {
  get(){ return new Proxy(function(){}, { get(){ return _elStub; }, apply(){ return _elStub; } }); },
  apply(){ return _elStub; },
});
const el = new Proxy(_elRaw, {
  get(t, p){ if(typeof p === 'symbol') return t[p]; if(p in t) return t[p];
    console.warn('[tg] 元素缺失：el.'+String(p)+' 不存在于 DOM，相关功能已跳过'); return _elStub; },
  set(t, p, v){ t[p] = v; return true; }
});

// ===== 状态 =====
let client = null, currentEntity = null, currentDialogs = [];
let currentMediaList = [], netdiskChannel = null, netdiskMediaList = [];
let viewerList = null, viewerIndex = 0, viewerMode = 'chat', viewerEntity = null;
let selfMe = null;
const senderCache = new Map();
const mediaCache = new Map();   // 媒体缓存：key -> blob URL（缩略图 / 完整视频）
// 完整视频/音频缓存上限：手机内存有限，一个视频可能几十 MB，全部长期留在内存会 OOM。
// 只保留最近 3 个完整文件，超出即 revoke 释放；正在播放的那条永不淘汰。
const fullCacheKeys = [];
let playingFullKey = null;
function cacheFullMedia(key,url){
  if(!key||!url)return;
  const old=mediaCache.get(key);
  if(old&&old!==url){try{URL.revokeObjectURL(old);}catch(e){}}
  mediaCache.set(key,url);
  const at=fullCacheKeys.indexOf(key);
  if(at>=0)fullCacheKeys.splice(at,1);
  fullCacheKeys.push(key);
  while(fullCacheKeys.length>3){
    const k=fullCacheKeys[0];
    if(k===playingFullKey)break;          // 正在播放/查看的这一条不淘汰
    fullCacheKeys.shift();
    const u=mediaCache.get(k);
    mediaCache.delete(k);
    if(u){try{URL.revokeObjectURL(u);}catch(e){}}
  }
}
let lazyObserver = null;
let currentNetdiskCat = 'all';
let mediaBrowserView = 'list', currentMediaBrowserType = 'video';
let oldestId = null, loadingOlder = false;
let lastFocusVideo = null;      // 当前正在播放/加载的视频消息，用于集中带宽
let pendingUnreadMark = null;   // 进入对话时待标记的已读锚点（{entity,maxId}），离开时统一 markAsRead
let chatEnterUnread = 0;        // 进入当前对话前的未读数（用于定位未读起点）
// 网盘全屏浏览（上下滑）：持久节点缓存 + 相邻预取
let nvList = [], nvIndex = 0, nvEntity = null;
let nvNodes = new Map();        // idx -> {node,img,video,url,full,loadRatio,type,seeking}
let nvPrefetch = new Set();
let nvRenderLimit = 150;        // 九宫格分批渲染数量
let netdiskRenderedList = [], netdiskNvMap = new Map();
let nkThumbObserver = null;

// ===== 视频下载串行化（同一时间只下载一条视频，集中带宽给正在播放的那条）=====
let _dlRunning = false;
const _dlQueue = [];
let streamHold=false;   // 边下边播进行中：普通/预取下载暂停排队，带宽全部让给正在播放的视频
// priority: 2=正在播放（最优先） 1=普通 0=预取（最低，让路给播放）
function enqueueDownload(task,priority=1){
  return new Promise((resolve,reject)=>{
    _dlQueue.push({task,resolve,reject,priority});
    _dlQueue.sort((a,b)=>b.priority-a.priority);   // 高优先级插队，正在播放的视频永远先下
    _pumpDownloads();
  });
}
// 全局：同一时间只允许一个视频发声（新视频开播自动暂停其它视频，避免多音源混播）
document.addEventListener('play',e=>{
  const t=e.target;
  if(t&&t.tagName==='VIDEO'){document.querySelectorAll('video').forEach(v=>{if(v!==t&&!v.paused)v.pause();});}
},true);
function _pumpDownloads(){
  if(_dlRunning)return;
  if(!_dlQueue.length)return;
  if(streamHold&&_dlQueue[0].priority<2)return;   // 流式播放中，只放行"正在播放"级别任务
  _dlRunning=true;
  const {task,resolve,reject}=_dlQueue.shift();
  Promise.resolve().then(task).then(resolve,e=>reject(e)).finally(()=>{_dlRunning=false;_pumpDownloads();});
}
// ===== 准流式播放：分段下载视频，头部到达立即开播，之后按递增步长无缝换源续播，
// 直到全量完成换最终源。换源时消费方需恢复播放位置（见 playVideo / renderViewer）。
// 关键修复（播放 1~2 秒就停 / 循环 / 点击继续无效）：
//   ① 旧实现首片 128KB 开播后要等到 4MB 才第一次换源，128KB 的 Blob 通常只够播 1~2 秒，
//      播完即 ended，此时蓝色进度条还在继续下载，用户看到"播 1~2 秒就卡住/重播"；
//      现改换源步长为 512KB → 1MB → 2MB → 4MB → 8MB（前期密、后期疏），
//      每次换源后消费方在 loadedmetadata 里先 seek 再恢复播放，不再停在短片末尾。
//   ② 主动暂停/切换导致的 isStale() 中断不再触发 onError，避免旧流异常把播放器 DOM 清空、
//      造成"点击继续无效果"。
const STREAM_HEAD=128*1024;   // 起播头 128KB：第一个 256KB 分片到达即开播
const STREAM_STEP=512*1024;   // 首个换源增量 512KB，之后翻倍至 8MB 封顶
async function streamVideo(msg,entity,{isStale,onProgress,onPartial,onFull,onError,onDone,onBuffer,onTailChunk=null,holdLock=true,cacheKey=null,headBytes=STREAM_HEAD,initialChunks=null,collectChunks=null}={}){
  // holdLock=false：网盘全屏浏览预取相邻项时并行下载，不占用/不阻塞全局视频串行锁
  if(holdLock)streamHold=true;
  try{
    if(isStale())return;
    const info=mediaInfo(msg);const mime=(info&&info.mime)||'video/mp4';
    const total=info?info.size:0;
    // 复用预取到的头部字节：iterDownload 仍从 0 开始，跳过已预取的前 skip 字节再拼接，
    // 既让视频立刻起播，又绝不重复下载、不产生损坏的拼接文件
    const chunks=initialChunks&&initialChunks.length?initialChunks.slice():[];
    if(collectChunks){collectChunks.length=0;for(const c of chunks)collectChunks.push(c);}
    let skip=0;for(const c of chunks)skip+=c.length;
    // 续传：gramJS iterDownload 支持 offset，直接从已下载字节处接着下，
    // 暂停/切回/切走再切回都不再重复下载前面已拿到的部分（旧实现从头读再丢弃，白费带宽）
    const startAt=skip;
    const useOffset=skip>0&&skip%4096===0;
    let skipBytes=useOffset?0:skip;
    let got=skip;let nextSwap=Math.max(headBytes,got);let swapStep=STREAM_STEP;let stale=false;
    const bumpSwap=()=>{const step=swapStep;swapStep=Math.min(swapStep*2,8*1024*1024);return step;};
    // 起播条件：只要有 headBytes 且还有剩余可播就够了；total 未知(0)时也必须能起播，
    // 旧实现 total-got>262144 在 total=0 时恒为 false → 只能等全量下完才播（起播太晚的根因）
    const canStart=()=>got>=headBytes&&(!total||total-got>262144);
    if(got>0&&canStart()&&!isStale()&&onPartial){
      onPartial(new Blob(chunks,{type:mime}),got);
      nextSwap=got+bumpSwap();
    }
    if(onBuffer&&chunks.length)onBuffer(chunks,got);
    // 尾部 moov 预取：非 faststart 的 MP4 把 moov 索引放在文件末尾，
    // 只按 0→N 顺序下就必须等到 moov 位置（实测 2893KB）才能解析轨道 → 看起来像“加载 100% 才播”。
    // 这里并行从尾部取 128KB（不够再扩到 512KB/1MB）提前喂给 mp4box，头部只需 48 字节就能触发 onReady，
    // 实现真正的边加载边播；对 faststart 视频仅多花 128KB，不影响原有起播路径。
    if(onTailChunk&&total>512*1024&&/mp4/i.test(mime)){
      (async()=>{
        for(const size of [128*1024,512*1024,1024*1024]){
          if(isStale())return;
          // 对齐到 256KB 边界：gramJS GenericDownloadIter 对非对齐 offset 会先重下再裁掉，对齐可零浪费
          const start=Math.floor(Math.max(0,total-size)/262144)*262144;
          let gotTail=0;
          try{
            const tailIter=client.iterDownload({file:msg.media,requestSize:262144,msgData:[entity,msg.id],offset:bigInt(start)});
            for await(const ch of tailIter){
              if(isStale()){try{await tailIter.close();}catch(e){}return;}
              onTailChunk(start+gotTail,ch);
              gotTail+=ch.length;
            }
          }catch(e){
            if(!isStale())console.warn('[tg] tail moov prefetch error',e);
            return;
          }
          if(gotTail>=size||start===0)return;
        }
      })();
    }
    // 统一「连续前缀推进」：播放器要求 chunks 始终是从 0 开始的连续文件字节
    const onChunk=(added)=>{
      if(!added||!added.length)return;
      chunks.push(added);got+=added.length;
      if(collectChunks)collectChunks.push(added);
      if(onProgress)onProgress(total?got/total:0,got);
      if(onBuffer)onBuffer(chunks,got);   // 仅传递引用，消费端按需（缓冲将尽）才构造 Blob
      // 头部到达先开播；之后按 512KB→1MB→2MB→4MB…递增步长换源，临近结尾不换。
      if(got>=nextSwap&&(!total||total-got>262144)){
        nextSwap=got+bumpSwap();
        if(onPartial)onPartial(new Blob(chunks,{type:mime}),got);
      }
    };
    // 多路并行下载提速：单条 upload.getFile 连接受 Telegram/代理限速，播放速度容易超过下载速度而卡顿。
    // 用 3 条独立 iterDownload 以 stride=3*512KB 交错取块（互不重叠），按文件偏移归并成连续前缀，
    // 吞吐约提升 2~3 倍；仅对 MSE 播放且无续传偏移的大文件启用，其它路径保持单路。
    const CHUNK=512*1024;
    const lanes=(onTailChunk&&total>CHUNK*4&&skip===0)?3:1;
    if(lanes===1){
      // 注意：iterDownload 的 offset 必须是 big-integer 对象（内部调用 offset.divide()）；
      // 传普通数字会直接抛 "offset.divide is not a function"。
      // 不需要 offset 时不传该参数，让 gramJS 用自带的 BigInteger.zero 默认值。
      const iter=client.iterDownload({file:msg.media,requestSize:262144,msgData:[entity,msg.id],offset:useOffset?bigInt(startAt):undefined});
      for await(const chunk of iter){
        if(isStale()){stale=true;try{await iter.close();}catch(e){}break;}
        let added=null;
        if(skipBytes>0){
          if(chunk.length<=skipBytes){skipBytes-=chunk.length;continue;}
          added=chunk.subarray(skipBytes);skipBytes=0;
        }else added=chunk;
        onChunk(added);
      }
    }else{
      const stride=lanes*CHUNK,parts=new Map();
      const mergePart=(off,bytes)=>{
        if(!bytes||!bytes.length)return;
        parts.set(off,bytes);
        // 只有连续前缀真的推进时才交给播放器，保证 chunks 不出现空洞
        while(parts.has(got)){const b=parts.get(got);parts.delete(got);onChunk(b);}
      };
      const jobs=[];
      for(let lane=0;lane<lanes;lane++){
        const off0=lane*CHUNK;
        jobs.push((async()=>{
          if(isStale())return;
          const it=client.iterDownload({file:msg.media,requestSize:CHUNK,chunkSize:CHUNK,stride,msgData:[entity,msg.id],offset:bigInt(off0)});
          let pos=off0;
          for await(const ch of it){
            if(isStale()){stale=true;try{await it.close();}catch(e){}return;}
            mergePart(pos,ch);
            pos+=stride;
            if(pos>=total)break;   // 不向文件末尾之外发请求，避免 FILE_OFFSET_OUT_OF_RANGE
          }
          try{await it.close();}catch(e){}
        })());
      }
      await Promise.all(jobs);
    }
    if(stale||isStale())return;
    if(stale)return;
    const full=new Blob(chunks,{type:mime});
    // 缓存完整 blob 的 URL：完整 blob 支持任意 seek（拖动进度条跳转依赖它）
    if(cacheKey)cacheFullMedia(cacheKey,URL.createObjectURL(full));
    if(onFull)onFull(full);
  }catch(e){
    if(isStale())return;   // 主动中止（暂停/切走）不是播放失败
    console.warn('[tg] streamVideo error',e);
    if(onError)onError(e);
  }finally{
    if(holdLock){streamHold=false;_pumpDownloads();}
    if(onDone)onDone();
  }
}
// ===== 统一「边下边播」播放管线（卡片内联 / 查看器 / 网盘全屏共用）=====
// 为什么必须用 MSE（MediaSource）：
//   把「已下载的前缀」当成 Blob 直接塞给 <video>，浏览器会把截断处当作文件结尾。
//   若截断点落在半个 H.264 帧里，解码器直接抛 PIPELINE_ERROR_DECODE 并把视频暂停
//   （实测：256KB 前缀播到 0.79s 必报错暂停），点播放只能重新换源 → 屏闪；
//   只有等整个文件下完才不报错 —— 这正是「播 2 秒自动暂停 / 必须等加载完才能播」的根因。
//   MSE 允许把后续字节「追加」到同一条时间轴：缓冲不足时浏览器只会等待，不会把半帧当结尾，
//   因此可以真正边下边播、不换源、不闪烁、不中断，也能在当前已缓冲区间内拖动进度。
// 非 MP4 / 不支持 MSE / mp4box 解析失败时，回退到原来的「整段 Blob 换源」实现（保底可播）。
function sliceChunks(chunks,from,to){
  const parts=[];let pos=0;
  for(const c of chunks){
    const end=pos+c.length;
    if(end>from&&pos<to){
      const s=Math.max(0,from-pos),e=Math.min(c.length,to-pos);
      if(e>s)parts.push(c.subarray(s,e));
    }
    if(end>=to)break;
    pos=end;
  }
  if(!parts.length)return null;
  let len=0;for(const p of parts)len+=p.length;
  const out=new Uint8Array(len);let o=0;
  for(const p of parts){out.set(p,o);o+=p.length;}
  return out;
}
// MP4 → mp4box 解封装成 fMP4 分片 → 追加进 MediaSource
function createMseSink(video,{isUserPaused,onLoaded,onFail}={}){
  // iPhone Safari 只有 ManagedMediaSource（iOS 17.1+）；安卓/桌面是 MediaSource
  const MSClass=(typeof ManagedMediaSource!=='undefined')?ManagedMediaSource:(typeof MediaSource!=='undefined'?MediaSource:null);
  if(!MSClass||typeof MP4Box==='undefined'||!MP4Box||typeof MP4Box.createFile!=='function')return null;
  let ms=null,file=null,objUrl=null,dead=false,open=false,fed=0,chunks=null,got=0,finished=false,ended=false,startedPlay=false;
  const sbs=[],queues=new Map(),tailBlocks=[],tailStarts=new Set();
  function feedTail(){ if(!file||dead)return; for(const t of tailBlocks){ if(t.sent)continue; try{const ab=t.ab.slice(0);ab.fileStart=t.start;file.appendBuffer(ab);t.sent=true;tailStarts.add(t.start);}catch(e){fail(e);} } }
  const wantPlay=()=>{try{return isUserPaused?!isUserPaused():true;}catch(e){return true;}};
  const fail=(e)=>{ if(dead)return; dead=true; console.warn('[tg] MSE 不可用，回退整段模式：',e&&e.message||e); if(onFail)onFail(e); };
  function pump(sb){
    const q=queues.get(sb);if(!q||dead)return;
    if(sb.updating)return;
    if(q.list.length){
      const b=q.list.shift();
      try{ sb.appendBuffer(b); }
      catch(e){
        if(e&&e.name==='QuotaExceededError'){
          // 已缓冲数据过多：清掉很早以前的部分再续，避免整段占满配额后卡死
          try{const bf=sb.buffered;if(bf.length)sb.remove(bf.start(0),Math.max(bf.start(0)+0.1,(video.currentTime||0)-10));}catch(_){}
          q.list.unshift(b);return;
        }
        fail(e);
      }
      return;
    }
    if(finished)maybeEnd();
  }
  function enq(sb,b){ if(!b)return; const q=queues.get(sb); if(!q)return; q.list.push(b); pump(sb); }
  function maybeEnd(){
    if(ended||dead||!ms||ms.readyState!=='open')return;
    for(const sb of sbs){ const q=queues.get(sb); if(sb.updating||(q&&q.list.length))return; }
    try{ ms.endOfStream(); }catch(e){}
    ended=true;
  }
  function flush(){
    if(!file||!open||dead||got<=fed)return;
    const part=sliceChunks(chunks,fed,got);
    if(!part)return;
    const ab=part.buffer.slice(part.byteOffset,part.byteOffset+part.length);
    ab.fileStart=fed;fed=got;
    try{ file.appendBuffer(ab); }catch(e){ fail(e); }
  }
  function boot(){
    try{ ms=new MSClass();objUrl=URL.createObjectURL(ms);try{video.disableRemotePlayback=true;}catch(e){};try{window.__pipe='MSE';}catch(e){} }catch(e){ fail(e);return; }
    ms.addEventListener('sourceopen',()=>{
      if(dead)return;
      open=true;
      try{ file=MP4Box.createFile(); }catch(e){ fail(e);return; }
      file.onError=(e)=>fail(e);
      file.onReady=(info)=>{
        if(dead)return;
        try{const earliest=tailStarts.size?Math.min(got||Infinity,...tailStarts):(got||fed||0);window.__moovAt=window.__moovAt||Math.max(0,earliest);}catch(e){}
        try{
          const dur=info.timescale?info.duration/info.timescale:0;
          if(dur&&isFinite(dur)){try{ms.duration=dur;}catch(e){}}
          const tracks=[...(info.videoTracks||[]),...(info.audioTracks||[])];
          for(const t of tracks){
            const cm=(t.type==='video'?'video/mp4; codecs="':'audio/mp4; codecs="')+t.codec+'"';
            if(typeof MSClass.isTypeSupported==='function'&&!MSClass.isTypeSupported(cm))continue;
            let sb;try{ sb=ms.addSourceBuffer(cm); }catch(e){ continue; }
            queues.set(sb,{list:[]});
            sb.addEventListener('updateend',()=>pump(sb));
            sbs.push(sb);
            // nbSamples 30（约 1 秒 / 一个关键帧间隔）：旧值 300 要攒够 10 秒数据才吐出首个分片，
            // 是“必须加载很多才起播”的另一半原因
            try{ file.setSegmentOptions(t.id,sb,{nbSamples:30,rapAlignement:true}); }catch(e){}
          }
          if(!sbs.length){ fail(new Error('MSE: 没有可用轨道'));return; }
          try{
            const inits=file.initializeSegmentation();
            for(const seg of inits){ if(seg&&seg.buffer)enq(seg.user,seg.buffer); }
          }catch(e){}
          try{ file.start(); }catch(e){}
          if(!startedPlay&&wantPlay()){ startedPlay=true; video.play().catch(()=>{}); }
          if(onLoaded)onLoaded();
        }catch(e){ fail(e); }
      };
      file.onSegment=(id,user,buffer,sampleNum,last)=>{ enq(user,buffer); };
      // 先喂 48 字节头（ftyp+free+mdat header，满足 MultiBufferStream.initialized 要求），
      // 再喂尾部块（含 moov），然后由 flush() 从 48 继续顺序喂 mdat 样本
      if(got>0){
        const headLen=Math.min(got,48);
        const hp=sliceChunks(chunks,0,headLen);
        if(hp){const ab=hp.buffer.slice(hp.byteOffset,hp.byteOffset+hp.length);ab.fileStart=0;fed=headLen;try{file.appendBuffer(ab);}catch(e){fail(e);return;}}
      }
      feedTail();
      flush();
    },{once:true});
    video.src=objUrl;
  }
  return {
    isMse:true,
    setTail(start,bytes){
      if(dead||!bytes||!bytes.length)return;
      const ab=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length);
      tailBlocks.push({start,ab,sent:false});
      if(open)feedTail();
    },
    setBuffer(c,g){
      if(dead)return;
      chunks=c;got=g;
      if(!ms){ if(g<=0)return; boot();return; }
      if(open)flush();
    },
    finish(){ finished=true;if(!dead){flush();maybeEnd();} },
    cleanup(){ dead=true;chunks=null;try{video.removeAttribute('src');video.load();}catch(e){} if(objUrl){try{URL.revokeObjectURL(objUrl);}catch(e){}objUrl=null;} }
  };
}
function makeStreamMirror(video,{mime,isUserPaused,onSwap,onLoaded}={}){
  const wantResume=()=>{try{return isUserPaused?!isUserPaused():true;}catch(e){return true;}};
  let lastC=null,lastG=0,impl=null,sink=null;
  // ---------- 回退实现：整段 Blob 换源（非 MP4 / 无 MSE / mp4box 失败时保底）----------
  function makeBlobImpl(){
    try{window.__pipe='Blob';}catch(e){}
    let chunks=null,got=0,appliedGot=-1,url=null,keepFinal=false;
    const nearEnd=()=>{
      try{
        const b=video.buffered;
        if(!b||!b.length)return true;
        const end=b.end(b.length-1);
        return !!video.ended||(end-(video.currentTime||0))<1.5;
      }catch(e){return true;}
    };
    function apply(blob,bytes,resume){
      const keep=video.currentTime||0;
      if(url&&!keepFinal){try{URL.revokeObjectURL(url);}catch(e){}}
      url=URL.createObjectURL(blob);
      appliedGot=bytes;
      video.addEventListener('loadedmetadata',()=>{
        try{
          const d=video.duration;
          if(keep>0)video.currentTime=(isFinite(d)&&d>0.3)?Math.max(0,Math.min(keep,d-0.25)):keep;
        }catch(e){}
        if(resume)video.play().catch(()=>{});
        if(onLoaded)onLoaded();
      },{once:true});
      video.src=url;
      if(onSwap)onSwap(url);
    }
    return {
      setBuffer(c,g){chunks=c;got=g;},
      ensure(force){
        if(!chunks||!chunks.length)return;
        if(!force&&got<=appliedGot)return;
        if(!force&&appliedGot>=0&&!nearEnd())return;
        apply(new Blob(chunks,{type:mime||'video/mp4'}),got,wantResume());
      },
      applyFull(blob,resume,cacheKey){
        const old=url;keepFinal=true;url=null;
        if(old){try{URL.revokeObjectURL(old);}catch(e){}}
        apply(blob,Infinity,resume);
        if(cacheKey&&url)cacheFullMedia(cacheKey,url);
      },
      cleanup(){if(url&&!keepFinal){try{URL.revokeObjectURL(url);}catch(e){}url=null;}},
      needsSource(){return appliedGot<0||nearEnd();}
    };
  }
  function makeMseImpl(s){
    return {
      setTail(start,bytes){s.setTail(start,bytes);},
      setBuffer(c,g){s.setBuffer(c,g);},
      ensure(){},          // MSE 是追加式播放，不需要换源，也不会有闪烁
      applyFull(blob,resume,cacheKey){
        s.finish();
        if(cacheKey){try{cacheFullMedia(cacheKey,URL.createObjectURL(blob));}catch(e){}}
      },
      cleanup(){s.cleanup();},
      needsSource(){return false;}
    };
  }
  // MP4 走 MSE；其余（webm/gif 等）走 Blob 换源
  if(/mp4/i.test(mime||'')){
    sink=createMseSink(video,{isUserPaused,onLoaded,onFail:()=>{
      // MSE 解析失败（如 moov 在文件尾部/非标准容器）：无缝回退到 Blob 实现，保证还能播
      sink=null;impl=makeBlobImpl();
      if(lastC)impl.setBuffer(lastC,lastG);
      impl.ensure(true);
    }});
  }
  impl=sink?makeMseImpl(sink):makeBlobImpl();
  return {
    get mse(){return !!sink;},
    setTail(start,bytes){ if(impl.setTail)impl.setTail(start,bytes); },
    setBuffer(c,g){ lastC=c;lastG=g;impl.setBuffer(c,g); },
    ensure(force){ if(impl.ensure)impl.ensure(force); },
    applyFull(blob,resume,cacheKey){ impl.applyFull(blob,resume,cacheKey); },
    cleanup(){impl.cleanup&&impl.cleanup();},
    needsSource(){return impl.needsSource?impl.needsSource():false;}
  };
}

// ===== 工具 =====
const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>',
  playSmall: '<svg viewBox="0 0 24 24" fill="#fff" width="14" height="14"><path d="M8 5v14l11-7z"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5 8.6 10.5"/></svg>',
  view: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
  del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="m10 9 5 3-5 3z"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  volume: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  mute: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="17" y1="9" x2="23" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="#fff"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
  replay: '<svg viewBox="0 0 24 24" fill="#fff"><path d="M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z"/></svg>',
  reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 17l-5-5 5-5"/><path d="M4 12h11a5 5 0 0 1 0 10h-3"/></svg>',
};
function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
// 复制文本：优先 Clipboard API，权限被拒(NotAllowedError)时降级 execCommand，全程不抛未处理 Promise
async function copyText(text){
  try{
    if(navigator.clipboard&&navigator.clipboard.writeText){
      await navigator.clipboard.writeText(text);
      return true;
    }
  }catch(e){ console.warn('[tg] clipboard API 不可用，降级复制：',e&&e.name||e); }
  try{
    const ta=document.createElement('textarea');
    ta.value=text;ta.style.cssText='position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);ta.focus();ta.select();
    const ok=document.execCommand('copy');
    ta.remove();return !!ok;
  }catch(e){ return false; }
}
function getInitials(name){name=(name||'').trim();if(!name)return'?';const p=name.split(/\s+/);return (p[0]?.[0]||'')+(p[1]?.[0]||'');}
const AVCOL=['#e17076','#7bc862','#65aadd','#a695e7','#ee7aae','#6ec9cb','#faa774'];
function avatarBg(name){let h=0;for(const c of (name||''))h=(h*31+c.charCodeAt(0))>>>0;return AVCOL[h%AVCOL.length];}
function fmtSize(b){if(!b)return'';if(b<1024)return b+'B';if(b<1048576)return (b/1024).toFixed(1)+'KB';if(b<1073741824)return (b/1048576).toFixed(1)+'MB';return (b/1073741824).toFixed(2)+'GB';}
function fmtClock(s){s=Math.max(0,Number(s)||0);const m=Math.floor(s/60),sec=Math.floor(s%60);return m+':'+String(sec).padStart(2,'0');}
function getMediaKey(entity,msg,suffix){if(!entity||!msg)return null;return `${entity.id}:${msg.id}:${suffix}`;}
function setThumbFallback(node,info){
  if(!node||!info)return;
  const map={video:ICONS.video,image:ICONS.image,gif:ICONS.image,audio:ICONS.audio,file:ICONS.file};
  const icon=map[info.type]||ICONS.file;
  // 保留 .lazy-ph / .vbtn / .play-overlay：仅替换占位内容，后续加载成功即可直接显示，不会破坏结构
  const ph=node.querySelector('.lazy-ph');
  const host=ph||node;
  host.querySelectorAll('.thumb-fb').forEach(x=>x.remove());
  if(!ph)node.style.background='var(--tg-attach) center/cover no-repeat';
  const wrap=document.createElement('div');wrap.className='thumb-fb';
  wrap.innerHTML=`${icon}${ph?'':`<span style="font-size:11px;max-width:100%;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(info.name)}</span>`}`;
  host.appendChild(wrap);
}
function fmtTime(ts){if(!ts)return'';const d=new Date(ts*1000);const p=n=>String(n).padStart(2,'0');return `${p(d.getMonth()+1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;}
// 取消息所属“天”的键（本地时区），用于跨天判断与分隔条
function dayKeyOf(ts){if(!ts)return'';const d=new Date(ts*1000);const p=n=>String(n).padStart(2,'0');return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;}
// 日期分隔标签：按需求显示完整日期（xx年xx月xx日），不使用“今天/周X”
function dayLabel(ts){
  if(!ts)return'';const d=new Date(ts*1000);
  return `${d.getFullYear()}年${d.getMonth()+1}月${d.getDate()}日`;
}
function chatName(e){if(!e)return'';if(e.className==='User')return [e.firstName,e.lastName].filter(Boolean).join(' ')||e.username||e.phone||'用户';if(e.className==='Channel'||e.className==='Chat')return e.title||'';return'';}
function isGroup(e){return e && (e.className==='Channel'||e.className==='Chat');}
// gramJS 频道字段是蛇形 megagroup（非 megaGroup），务必两者都判断，否则超级群组会被误判为"频道"
function isChannel(e){return !!(e&&e.className==='Channel');}
function isBroadcast(e){return !!(e&&e.className==='Channel'&&!(e.megagroup||e.megaGroup));}
let toastTimer=null;
function toast(msg){el.toast.textContent=msg;el.toast.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.toast.classList.remove('show'),2200);}

// ===== 媒体识别 =====
function mediaInfo(msg){
  const m=msg.media; if(!m)return null;
  if(m.photo) return {type:'image',name:'图片',size:0,mime:'image/jpeg'};  // photo 归到图片类统计
  if(m.document){
    const d=m.document;
    const fn=d.attributes?.find(a=>a.className==='DocumentAttributeFilename')?.fileName||'文件';
    const mime=d.mimeType||'application/octet-stream';
    const animated=d.attributes?.some(a=>a.className==='DocumentAttributeAnimated');
    const isVideo=mime.startsWith('video/'), isGif=mime==='image/gif'||animated,
          isImage=mime.startsWith('image/'), isAudio=mime.startsWith('audio/');
    const type=isVideo?'video':isGif?'gif':isImage?'image':isAudio?'audio':'file';
    return {type,name:fn,mime,size:d.size||0};
  }
  return {type:'unknown'};
}
function netdiskCategory(msg){
  const info=mediaInfo(msg); if(!info)return null;
  if(info.type==='video')return 'video';
  if(info.type==='image'||info.type==='gif')return 'image';   // GIF 归入图片（GIF 分类已移除）
  if(info.type==='audio')return 'audio';
  // 文档（pdf/doc/xls/ppt/txt…）统一归入「文件」目录，不再单独设「文档」分类
  return 'file';   // 其余（含安装包/压缩包/未知类型）也归入文件
}
// 网盘显示名：Telegram 不能直接改文件的真实文件名，用消息 caption 作为“重命名”后的名字
function displayName(msg){
  const t=(msg.message||'').trim(); if(t)return t;
  const i=mediaInfo(msg); return i?i.name:'文件';
}

// ===== 主题 =====
function applyTheme(){const t=sGet('tg_theme')||'light';const a=sGet('tg_accent')||'blue';document.documentElement.setAttribute('data-theme',t);document.documentElement.setAttribute('data-accent',a);
  const chk=document.getElementById('chkDark'); if(chk)chk.checked=(t==='dark');
  const sa=document.getElementById('segAccent'); if(sa)sa.querySelectorAll('button').forEach(b=>b.classList.toggle('sel',b.dataset.v===a));}

// ===== 自定义聊天背景 =====
function applyChatBg(){
  const raw=sGet('tg_chat_bg');
  const chat=document.getElementById('chat');
  chat.style.backgroundImage='var(--tg-chat-pattern)';chat.style.backgroundSize='';
  if(!raw){chat.style.background='';return;}
  try{const o=JSON.parse(raw);
    if(o.type==='color'){chat.style.backgroundImage='none';chat.style.background=o.value;}
    else if(o.type==='image'){chat.style.backgroundImage=`url(${o.value})`;chat.style.backgroundSize='cover';chat.style.backgroundPosition='center';}
  }catch(e){chat.style.background='';}
}

// ===== 头像（首字母保底 + 独立缓存/限流队列/失败重试）=====
// 旧实现每次渲染都直接并发 downloadProfilePhoto，主页 50 个头像同时抢连接 → 限流后大量永久停在文字首字母。
// 现改为独立队列（并发 6，与缩略图队列分离）+ 缓存复用 + 失败退避重试。
// 关键修复（卡片头像始终停在文字首字母）：
//   ① applyAvatar 原本有 !node.isConnected 直接 return；缓存命中时 loadAvatarInto 在节点插入 DOM
//      之前同步调用 applyAvatar，于是被直接丢弃，之后同一节点再也不会重试 —— 对话列表/聊天头先缓存了
//      同一实体，卡片渲染时必中缓存，因此卡片头像永远显示文字。现去掉该拦截（写游离节点无害）。
//   ② 实体补全始终走 client.getEntity(id)（不能用伪 User 对象），确保 accessHash/photo 完整，
//      否则 gramJS getInputPeer 会抛 "User without accessHash or min cannot be input"。
//   ③ 队列优先级：正在看的卡片头像优先于主页 50 个对话头像；失败日志可见，退避重试且不卡死 waiters。
const avatarCache=new Map();        // avatarKey -> blob URL
const avatarQueue=[];
const avatarWaiters=new Map();      // avatarKey -> [node]
const avatarCooldown=new Map();     // avatarKey -> 禁止重试截止（防限流打爆）
const AVATAR_CONC=6;
let avatarRunning=0;
function avatarKeyOf(entity){return entity?(entity.className||'Entity')+':'+entity.id:null;}
function resetAvatarBackoff(){avatarCooldown.clear();}
function applyAvatar(node,url){
  if(!node)return;
  node.style.backgroundImage=`url(${url})`;node.style.backgroundSize='cover';node.style.backgroundPosition='center';
  node.textContent='';
}
function loadAvatarInto(node,entity,lowPriority=false){
  if(!node)return;
  node.textContent='';node.style.backgroundImage='';node.style.backgroundSize='cover';node.style.backgroundPosition='center';
  if(entity){node.textContent=getInitials(chatName(entity));node.style.background=avatarBg(chatName(entity));}
  if(!client||!entity)return;
  const key=avatarKeyOf(entity);if(!key)return;
  if(avatarCache.has(key)){applyAvatar(node,avatarCache.get(key));return;}
  let arr=avatarWaiters.get(key);
  if(arr){
    if(!arr.includes(node))arr.push(node);
    if(!lowPriority){for(const t of avatarQueue)if(t.key===key&&t.priority===0)t.priority=1;}
    return;
  }
  arr=[node];avatarWaiters.set(key,arr);
  const task={key,entity,fails:0,priority:lowPriority?0:1};
  avatarQueue.push(task);
  avatarQueue.sort((a,b)=>b.priority-a.priority);
  pumpAvatarQueue();
}
// 头像实体补全：从 dialogs 拿到的精简对象 / 自己伪 User 可能缺 photo 或 accessHash，
// gramJS downloadProfilePhoto 内部 getInputPeer 要求完整 Api.User/Api.Channel，否则静默失败。
// 统一用 id 向服务端取完整实体（结果会被 gramJS 实体缓存复用，几乎无额外开销）。
async function resolvePhotoEntity(ent){
  if(!ent)return ent;
  try{
    const full=await client.getEntity(ent.id!=null?ent.id:ent);
    return full||ent;
  }catch(e){return ent;}
}
function pumpAvatarQueue(){
  while(avatarRunning<AVATAR_CONC&&avatarQueue.length){
    const task=avatarQueue.shift();
    avatarRunning++;
    Promise.resolve().then(()=>resolvePhotoEntity(task.entity))
      .then(full=>withTimeout(client.downloadProfilePhoto(full,{isBig:false}),15000))
      .then(buf=>{
        if(buf&&buf.length){
          const url=URL.createObjectURL(new Blob([buf],{type:'image/jpeg'}));
          avatarCache.set(task.key,url);
          avatarCooldown.delete(task.key);
          for(const n of (avatarWaiters.get(task.key)||[]))applyAvatar(n,url);
          avatarWaiters.delete(task.key);
        }else{
          // 服务端返回空 = 该账号确实没有设置头像，保留文字首字母，不重试
          avatarWaiters.delete(task.key);
        }
      }).catch(e=>{
        // 仅网络/限流失败才退避重试；即使当前没有可见等待节点，也允许后续重新渲染再次尝试
        console.warn('[tg] avatar load failed',task.key,e&&e.message||e);
        const arr=(avatarWaiters.get(task.key)||[]).filter(n=>n.isConnected);
        if(task.fails<3){
          avatarWaiters.set(task.key,arr);
          task.fails++;
          const delay=task.fails===1?1200:task.fails===2?4000:10000;
          avatarCooldown.set(task.key,Date.now()+delay);
          setTimeout(()=>{avatarQueue.push(task);avatarQueue.sort((a,b)=>b.priority-a.priority);pumpAvatarQueue();},delay+100);
        }else{
          avatarWaiters.delete(task.key);
        }
      }).then(()=>{avatarRunning--;pumpAvatarQueue();});
  }
}
async function getSender(msg){
  if(msg.sender&&msg.sender.className)return msg.sender;
  if(!msg.senderId)return null;
  if(senderCache.has(msg.senderId))return senderCache.get(msg.senderId);
  try{const u=await client.getEntity(msg.senderId);if(u){senderCache.set(msg.senderId,u);return u;}}catch(e){}
  return null;
}

// ===== 懒加载（root:视口，聊天/网盘通用）=====
function ensureObserver(){
  if(lazyObserver)return;
  lazyObserver=new IntersectionObserver((entries)=>{
    for(const e of entries){if(e.isIntersecting){const node=e.target;lazyObserver.unobserve(node);if(node._thumbMsg)loadThumb(node,node._thumbMsg);}}
  },{root:null,rootMargin:'600px'});
}
function applyThumb(node,url){
  const ph=node.querySelector('.lazy-ph');
  if(ph){
    ph.querySelectorAll('.thumb-fb').forEach(x=>x.remove());
    ph.style.backgroundImage=`url(${url})`;
  }else{
    node.querySelectorAll('.thumb-fb').forEach(x=>x.remove());
    node.style.backgroundImage=`url(${url})`;node.style.backgroundSize='cover';node.style.backgroundPosition='center';
  }
  // 注意：不要在这里用自然宽高比覆盖 aspect-ratio，否则会破坏网盘正方形封面 / 列表布局的既定比例
}
// 从完整视频中提取首帧（保留工具函数；为避免拖慢加载，缩略图流程已不再下载整段视频）
function extractFirstFrame(buf,mime){
  return new Promise((resolve)=>{
    try{
      const url=URL.createObjectURL(new Blob([buf],{type:mime}));
      const v=document.createElement('video');v.muted=true;v.preload='metadata';v.src=url;v.crossOrigin='anonymous';
      let done=false;const ok=(r)=>{if(done)return;done=true;URL.revokeObjectURL(url);resolve(r);};
      v.onloadeddata=()=>{try{v.currentTime=0.1;}catch(e){}};
      v.onseeked=()=>{try{const c=document.createElement('canvas');c.width=v.videoWidth||320;c.height=v.videoHeight||180;c.getContext('2d').drawImage(v,0,0,c.width,c.height);ok(c.toDataURL('image/jpeg',0.7));}catch(e){ok(null);}};
      v.onerror=()=>ok(null);
      setTimeout(()=>ok(null),9000);
    }catch(e){resolve(null);}
  });
}

// ===== 缩略图加载队列（视口优先 + 精确小图 + 滚动即跟进）=====
// 根因复盘（媒体又变灰）：
//   ① 旧 fetchThumb 只试 'm'/'x'。gramJS _downloadDocument 在文档没有该档位时会把
//      fileSize 设为 doc.size、thumbSize 置空 → 实际下载「整个原视频」！8 并发全是这种
//      假缩略图时带宽被打满、8s 超时后底层下载仍不放，整屏灰块、滑动才慢慢出。
//      现改为从 msg.media 的 thumbs/sizes 中直接挑「够清晰」的真实 PhotoSize 对象传给
//      downloadMedia({thumb:size})，gramJS 会精确命中该档，绝不退化成下载原文件。
//   ② 并发 8 + 8s 超时易触发 Telegram 限流雪崩；现降为并发 4、超时 12s、快速退避重试。
//   ③ 队列按视口距离动态排序，已滑出 DOM 的任务立即丢弃，带宽留给当前屏幕。
const thumbQueue=[];
let thumbRunning=0;
const THUMB_CONC=4;
const thumbWaiters=new Map();    // key -> [node]
const thumbCooldown=new Map();   // key -> 下次允许请求的时间戳（非永久黑名单）
const thumbCacheKeys=[];
let thumbPauseUntil=0;           // 全局限流暂停截止
let thumbSlowUntil=0;            // 限流降速截止
let thumbPauseTimer=null;
function resetThumbBackoff(){
  thumbCooldown.clear();thumbPauseUntil=0;thumbSlowUntil=0;resetAvatarBackoff();
}
function isFloodErr(e){
  // 只有真正的服务端限流才全局暂停；普通超时不暂停，避免误伤加载速度
  return /FLOOD|Too Many|429/i.test(String(e&&e.message||e||''));
}
function cacheThumb(key,url){
  mediaCache.set(key,url);
  if(!thumbCacheKeys.includes(key))thumbCacheKeys.push(key);
  // 注意：对话内存快照保留的 DOM 节点仍引用旧 blob URL，淘汰时若 revokeObjectURL
  // 会让切回的卡片瞬间变灰（必须滑动才重新加载）。这里只淘汰 Map 引用，
  // 由页面关闭时统一回收，宁可多占约 20MB 也不制造灰块。
  while(thumbCacheKeys.length>1200){
    const k=thumbCacheKeys.shift();
    mediaCache.delete(k);   // 仅删索引，不 revoke：快照 DOM 仍可能引用该 blob URL
  }
}
function withTimeout(p,ms){
  let t;
  return Promise.race([p,new Promise((_,rej)=>{t=setTimeout(()=>rej(new Error('thumb timeout')),ms);})]).finally(()=>clearTimeout(t));
}
// 按卡片实际显示尺寸挑「够清晰」的服务端缩略图档位：
// 对话卡片宽约 340 CSS px（DPR2~3 需 680~1020 物理像素），网盘九宫格约 125 CSS px。
// 目标取 ≥480px 的最小档（通常 'x'≈640px），没有则取最大可用真实档（如 'm'≈320px）；
// 's'/'a' 这类 90~160px 迷你档与 PhotoCached/Stripped 内嵌小图只作最后兜底 ——
// 上一版按面积升序取最小档，被 background-size:cover 放大数倍，正是"图片模糊"的根因。
function pickThumbSizes(msg){
  const m=msg&&msg.media;if(!m)return [];
  const container=m.document||m.photo||(m.webpage&&(m.webpage.document||m.webpage.photo));
  const sizes=(container&&(container.thumbs||container.sizes))||[];
  const usable=sizes.filter(s=>s&&s.className!=='PhotoPathSize'&&s.className!=='VideoSize'&&s.className!=='PhotoSizeEmpty');
  const embedded=usable.filter(s=>s.className==='PhotoCachedSize'||s.className==='PhotoStrippedSize');
  const real=usable.filter(s=>s.className!=='PhotoCachedSize'&&s.className!=='PhotoStrippedSize');
  const dim=s=>Math.max(s.w||0,s.h||0)||(s.size||0);
  // PhotoSizeProgressive 不能被 getThumb 当对象识别，但有确定的 type，按字符串精确命中即可
  const norm=s=>s.className==='PhotoSizeProgressive'?(s.type||'m'):s;
  real.sort((a,b)=>dim(a)-dim(b));
  const uniq=[];const seen=new Set();
  for(const s of real){const t=s.type||s.className;if(seen.has(t))continue;seen.add(t);uniq.push(s);}
  const target=480;
  const good=uniq.filter(s=>dim(s)>=target);
  // 优先 ≥目标的最小档，其后给更大档与次小档作降级候选，内嵌小图垫底
  const ordered=good.length
    ? good.concat(uniq.filter(s=>dim(s)<target).reverse())
    : uniq.slice().reverse();
  return ordered.slice(0,3).map(norm).concat(embedded.slice(0,1));
}
function loadThumb(node,msg,force){
  if(!node||!msg)return;
  const info=mediaInfo(msg); if(!info)return;
  const entity=(node._entity||currentEntity);
  if(!entity){setThumbFallback(node,info);return;}
  const key=getMediaKey(entity,msg,'t');
  if(mediaCache.has(key)){applyThumb(node,mediaCache.get(key));return;}
  const until=thumbCooldown.get(key)||0;
  if(until>Date.now()&&!force){
    setTimeout(()=>{if(node.isConnected)loadThumb(node,msg,true);},Math.max(200,until-Date.now()+150));
    return;
  }
  thumbCooldown.delete(key);
  let arr=thumbWaiters.get(key);
  if(arr){ if(!arr.includes(node))arr.push(node); return; }
  arr=[node];thumbWaiters.set(key,arr);
  thumbQueue.push({key,msg,entity,info,fails:0});
  pumpThumbQueue();
}
async function fetchThumb(task){
  const sizes=pickThumbSizes(task.msg);
  if(!sizes.length)return null;   // 服务端没有缩略图：绝不下载原图/整段视频
  for(const size of sizes){
    if(Date.now()<thumbPauseUntil)break;
    try{
      const buf=await withTimeout(client.downloadMedia(task.msg,{thumb:size}),12000);
      if(buf&&buf.length)return URL.createObjectURL(new Blob([buf],{type:'image/jpeg'}));
    }catch(e){
      if(isFloodErr(e)){thumbPauseUntil=Date.now()+1500;thumbSlowUntil=Date.now()+6000;break;}
    }
  }
  return null;
}
function settleThumb(task,url){
  const arr=thumbWaiters.get(task.key)||[];
  if(url){
    thumbCooldown.delete(task.key);
    cacheThumb(task.key,url);
    for(const n of arr){ if(n&&n.isConnected)applyThumb(n,url); }
    thumbWaiters.delete(task.key);
    return;
  }
  task.fails=(task.fails||0)+1;
  if(task.fails>2){
    // 连续失败才显示占位图标；此前保持灰底等待快速重试，避免闪一下错误图标
    for(const n of arr){ if(n&&n.isConnected)setThumbFallback(n,task.info); }
    thumbCooldown.set(task.key,Date.now()+4000);
    const nodes=(thumbWaiters.get(task.key)||[]).filter(n=>n&&n.isConnected);
    thumbWaiters.delete(task.key);
    setTimeout(()=>{
      thumbCooldown.delete(task.key);
      for(const n of nodes)loadThumb(n,task.msg,true);
    },4200);
    return;
  }
  const delay=task.fails===1?500:1200;
  thumbCooldown.set(task.key,Date.now()+delay);
  setTimeout(()=>{
    if(!thumbWaiters.has(task.key))return;
    thumbQueue.push(task);pumpThumbQueue();
  },delay+100);
}
function thumbPriority(task){
  const arr=thumbWaiters.get(task.key)||[];
  let best=3;
  const vh=innerHeight||800;
  for(const n of arr){
    if(!n||!n.isConnected)continue;
    const r=n.getBoundingClientRect();
    if(r.bottom>=0&&r.top<=vh)best=Math.min(best,Math.abs((r.top+r.bottom)/2-vh/2)/100000);
    else best=Math.min(best,1+Math.min(Math.abs(r.top),Math.abs(r.bottom-vh))/100000);
  }
  return best;
}
function pickThumbTask(){
  // 丢弃已滑出 DOM 的排队任务，避免旧屏幕浪费带宽
  for(let i=thumbQueue.length-1;i>=0;i--){
    const arr=thumbWaiters.get(thumbQueue[i].key)||[];
    if(!arr.some(n=>n&&n.isConnected)){thumbWaiters.delete(thumbQueue[i].key);thumbQueue.splice(i,1);}
  }
  if(thumbQueue.length>1){
    for(const t of thumbQueue)t._p=thumbPriority(t);
    thumbQueue.sort((a,b)=>a._p-b._p);
  }
  return thumbQueue.shift()||null;
}
function pumpThumbQueue(){
  if(Date.now()<thumbPauseUntil){
    if(!thumbPauseTimer)thumbPauseTimer=setTimeout(()=>{thumbPauseTimer=null;pumpThumbQueue();},600);
    return;
  }
  const conc=Date.now()<thumbSlowUntil?3:THUMB_CONC;
  while(thumbRunning<conc&&thumbQueue.length){
    const task=pickThumbTask();if(!task)break;
    thumbRunning++;
    fetchThumb(task).then(url=>{
      settleThumb(task,url);
    }).catch(()=>{
      settleThumb(task,null);
    }).then(()=>{
      thumbRunning--;
      pumpThumbQueue();
    });
  }
}
// 点击失败占位立即重试（无需刷新页面）
document.addEventListener('click',e=>{
  const fb=e.target.closest&&e.target.closest('.thumb-fb');
  if(!fb)return;
  const host=fb.closest('.msg-media')||fb.closest('.nk-card-thumb')||fb.parentElement;
  const msg=host&&host._thumbMsg;
  if(msg){e.stopPropagation();e.preventDefault();loadThumb(host,msg,true);}
},true);

// ===== 认证 =====
async function init(){
  applyTheme();
  applyChatBg();
  injectMobileCss();
  setupDetailsClose();
  setupLogin();
  setupChatSearch();
  const sessionStr=sGet('tg_session')||'';
  if(!API_ID || !API_HASH){
    // 环境变量未注入：不再弹输入框，改为屏显明确诊断（让用户去 Cloudflare 修正配置）
    showEnvMissing();
    return;
  }
  createClient(sessionStr);
  const saved=sGet('tg_self');
  if(saved){try{selfMe=JSON.parse(saved);showAccount(selfMe);}catch(e){}}
  if(!sessionStr||sessionStr.length<20){
    showLogin();   // 未登录 → 显示登录页（主页被覆盖）；有登录记录则自动进入主页
    return;
  }
  tryConnect();
}
let connAttempt=0;
function createClient(sessionStr){
  client=new TelegramClient(new StringSession(sessionStr),API_ID,API_HASH,{connectionRetries:3,retryDelay:1500,useWSS:true,networkSocket:ProxiedWebSockets,requestRetries:2});
  client.addEventHandler(onNewMessage,new NewMessage({}));
}
// 登录态失效（AUTH_KEY_UNREGISTERED 等）时：清除本地旧会话，退回重新输手机号登录
function resetToFreshLogin(reason){
  ++chatNavToken;chatSnapshots.clear();senderCache.clear();lastFocusVideo=null;
  try{ sDel('tg_session'); sDel('tg_self'); }catch(e){}
  try{
    client=new TelegramClient(new StringSession(''),API_ID,API_HASH,{connectionRetries:3,retryDelay:1500,useWSS:true,networkSocket:ProxiedWebSockets,requestRetries:2});
    client.addEventHandler(onNewMessage,new NewMessage({}));
  }catch(e){}
  connAttempt=0;
  showLogin();
  if(el.loginStepCode)el.loginStepCode.style.display='none';
  if(el.loginStepPhone)el.loginStepPhone.style.display='flex';
  if(el.loginErr)el.loginErr.textContent=reason||'登录态已失效，请重新输入手机号登录';
  setConn('idle');
}
// 连接前探测代理域名是否可达（no-cors opaque 请求，可达即 resolve）
async function probeProxy(){
  if(!PROXY_DOMAIN)return 'DIRECT';
  try{
    const c=new AbortController();const t=setTimeout(()=>c.abort(),6000);
    await fetch('https://'+PROXY_DOMAIN+'/',{mode:'no-cors',signal:c.signal,cache:'no-store'});
    clearTimeout(t);return 'OK';
  }catch(e){return 'FAIL';}
}
// 带超时/重试/诊断的连接：把"永远连接中"变成 15 秒内给出明确结论
async function tryConnect(){
  connAttempt++;
  setConn('connecting');
  const probe=await probeProxy();
  if(probe==='FAIL'){
    showConnFail('代理域名 '+PROXY_DOMAIN+' 无法访问（6 秒内无响应）。请检查该 Worker 是否在线、域名 DNS 是否生效。');
    return;
  }
  if(probe==='DIRECT'){
    showConnFail('构建产物中缺少 VITE_PROXY_DOMAIN，前端正在直连 Telegram（国内会被墙黑洞，永远卡住）。请用源码 + Cloudflare Pages 环境变量（VITE_API_ID / VITE_API_HASH / VITE_PROXY_DOMAIN=tele.reader.cc.cd）重新构建部署，不要上传未带环境变量编译的 dist。');
    return;
  }
  const t0=Date.now();
  try{
    await Promise.race([
      client.connect(),
      new Promise((_,rej)=>setTimeout(()=>rej(new Error('连接超时（15 秒内 Worker 未回包，握手卡住）')),15000)),
    ]);
    const me=await client.getMe();
    finishLogin(me);
  }catch(e){
    const dt=((Date.now()-t0)/1000).toFixed(1);
    console.error('[tg] 连接失败（'+dt+'s）：',e);
    // 保存完整错误（含堆栈），供屏显诊断 / 复制给开发者
    window.__lastConnectError = (e && (e.stack || (e.message + (e.cause ? ('\n'+(e.cause.stack||e.cause.message)) : '')))) || String(e);
    const em=(e&&e.message)||'';
    // 登录态失效（换了代理/DC 后旧会话密钥不被服务器认）：自动清掉旧会话，退回重新输手机号，无需手动清缓存
    if(/AUTH_KEY_(UNREGISTERED|INVALID|DUP)/.test(em)){
      resetToFreshLogin('登录态已失效（AUTH_KEY_UNREGISTERED）：已自动清除旧会话，请重新输入手机号登录');
      return;
    }
    if(connAttempt<3){
      setConn('error',e.message);
      toast('连接失败，3 秒后自动重试（第 '+connAttempt+'/3 次）');
      setTimeout(async()=>{try{await Promise.race([client.disconnect(),new Promise(r=>setTimeout(r,3000))]);}catch(_){/**/}createClient(sGet('tg_session')||'');tryConnect();},3000);
    }else{
      // 把完整错误（消息 + 堆栈）打到屏显诊断面板，手机端无 F12 也能看到根因
      showConnectDiag(e);
    }
  }
}
// 环境变量未注入时的屏显诊断（不再弹输入框）：明确告诉用户是 Cloudflare 配置问题，而非代码崩
function showEnvMissing(force){
  const cfg=window.__CFG||{};
  const detail='[构建] build='+BUILD
    +'\n[检测到] API_ID='+(cfg.api?'已注入 ✓':'缺失 ✗')+'  API_HASH='+(cfg.hash?'已注入 ✓':'缺失 ✗')+'  代理='+(PROXY_DOMAIN||'缺失 ✗')
    +'\n[播放环境] UA='+(navigator.userAgent||'')
    +'  MediaSource='+(typeof MediaSource!=='undefined')+'  ManagedMediaSource='+(typeof ManagedMediaSource!=='undefined')
    +'  mp4box='+((typeof MP4Box!=='undefined'&&MP4Box&&MP4Box.createFile)?'yes':'no')
    +'  上次管线='+(window.__pipe||'未播放')
    +'  moov到达='+(window.__moovAt?(Math.round(window.__moovAt/1024)+'KB'):'未解析')
    +(cfg.api&&cfg.hash
        ?'\n\n✓ 环境变量已正常注入，复制以上内容发给开发者即可。'
        :'\n\nCloudflare Pages 环境变量未生效，常见原因（按概率）：'
         +'\n1. 变量名缺少 VITE_ 前缀（必须是 VITE_API_ID / VITE_API_HASH / VITE_PROXY_DOMAIN，少一个字母都不行）'
         +'\n2. 只在 Production 作用域设置，却访问 Preview / *.pages.dev（反之亦然）——两个作用域都要加'
         +'\n3. 设完变量没有重新构建：Deployments → 最新一次 → Retry / Redeploy'
         +'\n4. 用的是“上传 zip”直传（静态），根本不跑 npm run build —— 必须连 Git 仓库或 wrangler 构建'
         +'\n\n修正后重新部署，打开即自动登录，无需填任何信息。');
  if(!(cfg.api&&cfg.hash))console.warn('[tg] 环境变量未注入\n'+detail);
  let d=document.getElementById('__envMissing');
  if(!d){
    d=document.createElement('div');d.id='__envMissing';
    d.style.cssText='position:fixed;left:0;right:0;top:0;background:#1b1b1f;color:#ffd479;font:12px/1.6 monospace;padding:14px;z-index:99999;max-height:70vh;overflow:auto;box-shadow:0 2px 12px rgba(0,0,0,.5);white-space:pre-wrap;';
    document.body.appendChild(d);
  }
  d.innerHTML='<b>'+((cfg.api&&cfg.hash)?'ℹ 运行环境诊断（请复制发给开发者）':'⚠ 缺少 Telegram API 配置（环境变量未注入）')+'</b>\n'
    +detail.split('\n').map(l=>l.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))).join('\n')
    +'\n\n<button id="__envCopy" style="margin-top:10px;padding:5px 12px;background:#ffd479;color:#1b1b1f;border:0;border-radius:6px;">复制说明</button>'
    +'<button id="__envClose" style="margin-top:10px;margin-left:8px;padding:5px 12px;background:#333;color:#fff;border:0;border-radius:6px;">关闭</button>';
  const cp=document.getElementById('__envCopy');
  if(cp)cp.onclick=()=>{copyText(d.innerText).then(ok=>toast(ok?'已复制':'复制失败，请手动选择复制'));};
  const cl=document.getElementById('__envClose');
  if(cl)cl.onclick=()=>{d.remove();};
}
// 屏显连接诊断：把完整错误信息（消息+堆栈）显示为可复制的浮层，便于在无 DevTools 的手机端定位根因
function showConnectDiag(e){
  const err=e||{};
  const msg=err.message||String(e);
  const stack=err.stack||(err.cause&&(err.cause.stack||err.cause.message))||'(无堆栈)';
  const cfg=window.__CFG||{};
  const detail='[错误] '+msg+'\n\n[堆栈]\n'+stack+'\n\n[配置] build='+cfg.build
    +' API='+(cfg.api?'已填':'缺失')+' HASH='+(cfg.hash?'已填':'缺失')+' 代理='+cfg.proxy;
  console.warn('[tg] 连接诊断\n'+detail);
  let d=document.getElementById('__connDiag');
  if(!d){
    d=document.createElement('div');d.id='__connDiag';
    d.style.cssText='position:fixed;left:0;right:0;top:0;background:#1b1b1f;color:#ffb4ab;font:12px/1.5 monospace;padding:12px 14px;z-index:99999;max-height:55vh;overflow:auto;box-shadow:0 2px 10px rgba(0,0,0,.4);white-space:pre-wrap;';
    document.body.appendChild(d);
  }
  d.innerHTML='<b>⚠ 连接 Telegram 失败（已重试 3 次）</b>\n'
    +detail.split('\n').map(l=>l.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))).join('\n')
    +'\n\n<button id="__diagCopy" style="margin-top:8px;padding:4px 10px;background:#ffb4ab;color:#1b1b1f;border:0;border-radius:6px;">复制完整错误</button> '
    +'<button id="__diagRetry" style="margin-top:8px;padding:4px 10px;background:#3a7afe;color:#fff;border:0;border-radius:6px;">重新连接</button>';
  const cp=document.getElementById('__diagCopy');
  if(cp)cp.onclick=()=>{copyText(d.innerText).then(ok=>toast(ok?'已复制':'复制失败，请手动选择复制'));};
  const rt=document.getElementById('__diagRetry');
  if(rt)rt.onclick=()=>{connAttempt=0;createClient(sGet('tg_session')||'');tryConnect();};
}
function showConnFail(reason){
  setConn('error',reason.length>40?reason.slice(0,40)+'…':reason);
  const ov=document.getElementById('connOverlay');
  if(ov)ov.innerHTML='<div class="box"><b>连接 Telegram 失败</b><br>'+reason
    +'<br><br><b>自查清单：</b>'
    +'<br>1. F12 控制台搜索 <code>[tg]</code>，确认 WebSocket 地址是否为 <code>wss://'+PROXY_DOMAIN+'/…/apiws</code>'
    +'<br>2. 若显示「直连」：说明本次构建没带 <code>VITE_PROXY_DOMAIN</code>，需在 Cloudflare Pages 环境变量中补齐后重新部署'
    +'<br>3. 若代理地址正确仍失败：浏览器直接打开 <code>https://'+PROXY_DOMAIN+'/</code> 确认 Worker 在线'
    +'<br><br><button class="recon" onclick="location.reload()">重新连接</button></div>';
  if(ov)ov.classList.remove('hidden');
}
// 连接状态指示（右上角固定小圆点，避免"空白但不知道卡在哪"）
function setConn(state,msg){
  let chip=document.getElementById('conn-chip');
  if(!chip){chip=document.createElement('div');chip.id='conn-chip';document.body.appendChild(chip);}
  const map={
    connecting:['conn-dot on','连接 Telegram 中…'],
    ok:['conn-dot ok','已连接'],
    error:['conn-dot err','连接失败：'+(msg||'')+'（将自动重试）'],
  };
  const [cls,text]=map[state]||map.connecting;
  chip.innerHTML=`<span class="${cls}"></span>${text}`;
  if(state==='ok'){setTimeout(()=>{chip.style.opacity='0';},2000);}
  else chip.style.opacity='1';
}
function finishLogin(me,silent){
  ++chatNavToken;chatSnapshots.clear();senderCache.clear();lastFocusVideo=null;   // 登录/换号：清空上一账号的内存快照，防串号
  sSet('tg_session',client.session.save());
  try{sSet('tg_self',JSON.stringify({id:me.id,firstName:me.firstName,lastName:me.lastName,username:me.username,phone:me.phone}));}catch(e){}
  selfMe=me;setConn('ok');showAccount(me);loadDialogs();
}
function showAccount(me){
  if(!me)return;
  el.accName.textContent=[me.firstName,me.lastName].filter(Boolean).join(' ')||me.username||'用户';
  el.accSub.textContent=me.username?('@'+me.username):(me.phone||'');
  // me 本身即 User 对象（含 photo），直接用它加载头像，避免 getEntity 在大整数 ID 下偶发失败
  if(client)loadAvatarInto(el.accAvatar,me);
}

// ===== 页面内登录（替代 prompt，未登录显示登录页，有登录记录自动进主页）=====
let loginPhoneCodeHash=null;
let loginPwMode=false; // 两步验证模式：验证码输入框此时收集云密码
function showLogin(){el.login.classList.remove('hidden');}
function hideLogin(){el.login.classList.add('hidden');}
function setupLogin(){
  el.loginSend.onclick=async()=>{
    const phone=el.loginPhone.value.trim();
    if(!phone){el.loginErr.textContent='请输入手机号';return;}
    el.loginErr.textContent='连接中…';
    try{
      setConn('connecting');
      await Promise.race([
        client.connect(),
        new Promise((_,rej)=>setTimeout(()=>rej(new Error('连接超时（15 秒）')),15000)),
      ]);
      // gramJS 2.26.22 签名：sendCode(apiCredentials, phoneNumber, forceSMS)
      // 手机号必须是第二个参数！之前把它塞进第一个对象里，phoneNumber=undefined，
      // 序列化时 serializeBytes(undefined) 抛 "Cannot read properties of undefined (reading 'constructor')"
      const sent=await client.sendCode({apiId:API_ID,apiHash:API_HASH},phone);
      loginPhoneCodeHash=sent.phoneCodeHash;
      loginPwMode=false;
      el.loginStepPhone.style.display='none';
      el.loginStepCode.style.display='flex';
      el.loginErr.textContent='';
    }catch(e){setConn('error',e.message);el.loginErr.textContent='发送失败：'+(e&&e.message?e.message:e);}
  };
  el.loginVerify.onclick=async()=>{
    const code=el.loginCode.value.trim();
    if(!code){el.loginErr.textContent='请输入验证码';return;}
    el.loginErr.textContent='登录中…';
    try{
      // 两步验证：用 signInWithPassword（gramJS 2.26.22 没有 client.signIn 方法！）
      if(loginPwMode){
        const me=await client.signInWithPassword({apiId:API_ID,apiHash:API_HASH},{password:async()=>code,onError:async(err)=>{throw err;}});
        hideLogin();loginPwMode=false;finishLogin(me);return;
      }
      // 直接调原始 API：auth.SignIn（gramJS 2.26.22 的 client.signInUser 是交互式循环，不适合页内表单）
      const sign=await client.invoke(new Api.auth.SignIn({phoneNumber:el.loginPhone.value.trim(),phoneCodeHash:loginPhoneCodeHash,phoneCode:code}));
      if(sign instanceof Api.auth.AuthorizationSignUpRequired){
        el.loginErr.textContent='该手机号尚未注册 Telegram，请先在官方 Telegram 客户端注册后再登录';return;
      }
      const me=await client.getMe();
      hideLogin();finishLogin(me);
    }catch(e){
      const em=(e&&e.message)||String(e||'');
      if(/SESSION_PASSWORD_NEEDED/.test(em)){
        loginPwMode=true;
        el.loginErr.textContent='账号开启了两步验证：请在上方输入框中输入你的云密码（不是验证码），再点登录';
        return;
      }
      el.loginErr.textContent='登录失败：'+(e&&e.message?e.message:e);
    }
  };
  el.loginBack.onclick=()=>{el.loginStepCode.style.display='none';el.loginStepPhone.style.display='flex';el.loginErr.textContent='';loginPwMode=false;};
  el.loginPhone.addEventListener('keydown',e=>{if(e.key==='Enter')el.loginSend.click();});
  el.loginCode.addEventListener('keydown',e=>{if(e.key==='Enter')el.loginVerify.click();});
}

// ===== 群内搜索（搜索当前对话的历史聊天记录 / 媒体）=====
function setupChatSearch(){
  el.btnChatSearch.onclick=()=>{
    if(!currentEntity)return;
    el.chatSearch.classList.remove('hidden');
    el.chatSearchResults.innerHTML='';
    el.chatSearchInput.value='';
    setTimeout(()=>el.chatSearchInput.focus(),50);
    runChatSearch('');
  };
  el.chatSearchClose.onclick=()=>el.chatSearch.classList.add('hidden');
  let csTimer=null;
  el.chatSearchInput.addEventListener('input',()=>{clearTimeout(csTimer);csTimer=setTimeout(()=>runChatSearch(el.chatSearchInput.value.trim()),300);});
}
async function runChatSearch(q){
  if(!currentEntity)return;
  if(!q){el.chatSearchResults.innerHTML='<div class="cs-empty">输入关键词搜索此对话的聊天记录</div>';return;}
  el.chatSearchLoading.style.display='flex';
  el.chatSearchResults.innerHTML='';
  try{
    const r=await client.invoke(new Api.messages.Search({peer:currentEntity, q, limit:60, filter:new Api.InputMessagesFilterEmpty()}));
    const msgs=(r.messages||[]).filter(m=>m&&(m.message||m.media));
    el.chatSearchLoading.style.display='none';
    if(!msgs.length){el.chatSearchResults.innerHTML='<div class="cs-empty">未找到匹配的记录</div>';return;}
    const list=[];
    for(const m of msgs){
      const info=mediaInfo(m);
      const sender=await getSender(m);
      const name=sender?chatName(sender):(m.out?'我':chatName(currentEntity));
      let prev=m.message?m.message:'';
      const th=document.createElement('div');th.className='cs-thumb';
      if(info&&(info.type==='image'||info.type==='video'||info.type==='gif')){th.classList.add('play');prev='['+(info.type==='video'?'视频':info.type==='gif'?'GIF':'图片')+'] '+(prev||info.name);}
      else if(info&&info.type==='audio'){prev='[音频] '+(prev||info.name);}
      else if(info&&info.type==='file'){prev='[文件] '+(prev||info.name);}
      const meta=document.createElement('div');meta.className='cs-meta';
      meta.innerHTML=`<div class="cs-name">${escapeHtml(name)}</div><div class="cs-prev">${escapeHtml(prev||'')}</div>`;
      const row=document.createElement('div');row.className='cs-item';row.append(th,meta);
      const idx=list.length;list.push(m);
      row.onclick=()=>{el.chatSearch.classList.add('hidden');openViewer(list,idx,'chat',currentEntity);};
      el.chatSearchResults.appendChild(row);
      if(info&&(info.type==='image'||info.type==='video'||info.type==='gif')){th._thumbMsg=m;th._cacheKey=currentEntity.id+':'+m.id;th._entity=currentEntity;ensureObserver();lazyObserver.observe(th);loadThumb(th,m);}
    }
  }catch(e){
    el.chatSearchLoading.style.display='none';
    el.chatSearchResults.innerHTML='<div class="cs-empty">搜索失败：'+(e&&e.message?e.message:e)+'</div>';
  }
}

// ===== 对话列表（全部显示头像，贴近官方）=====
async function loadDialogs(){
  try{
    const dialogs=await client.getDialogs({limit:50});
    currentDialogs=dialogs.map(d=>({entity:d.entity,name:chatName(d.entity),message:d.message,id:d.entity.id,date:d.message?.date,unread:d.unreadCount||0}));
    renderDialogs(currentDialogs);
    fillNetdiskSelect();   // 仅填充设置里的网盘频道下拉；主页保持聊天模式，网盘只从「设置 → 进入网盘」进入
  }catch(e){toast('加载对话失败：'+e.message);}
}
function renderDialogs(list){
  el.dialogs.innerHTML='';
  if(!list.length){el.dialogs.innerHTML='<div class="empty-hint">没有对话</div>';return;}
  for(const d of list){
    const div=document.createElement('div');div.className='dialog';div.dataset.id=d.id;
    const av=document.createElement('div');av.className='avatar';div.appendChild(av);loadAvatarInto(av,d.entity,true);
    const meta=document.createElement('div');meta.className='meta';
    const name=document.createElement('div');name.className='name';name.textContent=d.name;
    const last=document.createElement('div');last.className='last';last.textContent=d.message?(d.message.message||(d.message.media?'[媒体]':'')):'';
    meta.append(name,last);
    const right=document.createElement('div');right.className='right';
    const time=document.createElement('div');time.className='time';time.textContent=d.date?fmtTime(d.date).split(' ')[1]:'';right.appendChild(time);
    // 未读角标：距上次离开至今的未读消息数（红色数字气泡，仿 Telegram 官方）
    if(d.unread>0){const ub=document.createElement('div');ub.className='unread-badge';ub.textContent=d.unread>99?'99+':String(d.unread);right.appendChild(ub);}
    if(d.joined===false){const jb=document.createElement('button');jb.className='join-btn';jb.textContent='加入';jb.onclick=(ev)=>{ev.stopPropagation();joinChannel(d.entity);};right.appendChild(jb);}
    div.append(meta,right);
    div.onclick=()=>openChat(d.entity);
    el.dialogs.appendChild(div);
  }
}
let searchTimer=null;
el.searchInput.addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(doSearch,250);});
async function doSearch(){
  const q=el.searchInput.value.trim();
  if(!q){renderDialogs(currentDialogs);return;}
  const ql=q.toLowerCase();
  const local=currentDialogs.filter(d=>(d.name||'').toLowerCase().includes(ql));
  let global=[];
  try{
    const r=await client.invoke(new Api.contacts.Search({q,limit:20}));
    const seen=new Set(local.map(d=>d.id));
    for(const ch of (r.chats||[])){if(!seen.has(ch.id)){global.push({entity:ch,name:chatName(ch),message:null,id:ch.id,joined:false});seen.add(ch.id);}}
    for(const u of (r.users||[])){if(!seen.has(u.id)){global.push({entity:u,name:chatName(u),message:null,id:u.id,joined:false});seen.add(u.id);}}
  }catch(e){}
  renderDialogs(local.concat(global));
}

// ===== 对话内存快照（切走/切回秒开，不重复拉消息与重绘 DOM）=====
// 只存当前标签页内存，不落盘、不跨刷新；DOM 片段保留缩略图/头像/已下完的视频 blob URL，
// 切回时先瞬时还原，再后台增量拉取最新消息（getMessages 最新一页 + id 去重），
// 因此既没有"转圈重绘"，又能保证新消息/删除消息最终与服务端一致。
const chatSnapshots=new Map();   // entityId -> {frag,mediaList,oldestId,scrollTop,atBottom,latestId,savedAt}
const CHAT_SNAP_MAX=8;
let chatNavToken=0;              // 对话导航代次：快速连续切换时废弃旧对话的异步加载/增量同步
function refreshVisibleThumbs(immediate){
  const run=()=>{
    const box=el.messages.getBoundingClientRect();
    el.messages.querySelectorAll('.msg-media,.album-cell').forEach(n=>{
      if(!n._thumbMsg)return;
      const r=n.getBoundingClientRect();
      if(r.bottom>=box.top-600&&r.top<=box.bottom+600)loadThumb(n,n._thumbMsg);
    });
  };
  if(immediate)run();   // 切回对话时立刻发起请求，不必等下一帧
  requestAnimationFrame(run);
}
function saveChatSnapshot(){
  if(!currentEntity||!el.messages.querySelector('.row'))return;
  const atBottom=isAtBottom();
  const scrollTop=el.messages.scrollTop;
  const latestId=currentMediaList.length?currentMediaList[currentMediaList.length-1].id:null;
  const frag=document.createDocumentFragment();
  while(el.messages.firstChild)frag.appendChild(el.messages.firstChild);
  // 移出 DOM 不会自动暂停 <video>，主动停掉避免后台流继续抢带宽/发声
  frag.querySelectorAll('video').forEach(v=>{try{v.pause();}catch(e){}});
  lastFocusVideo=null;
  chatSnapshots.set(currentEntity.id,{frag,mediaList:currentMediaList,oldestId,scrollTop,atBottom,latestId,savedAt:Date.now()});
  // 简单 LRU：只保留最近 CHAT_SNAP_MAX 个对话，防止长时间使用后内存膨胀
  while(chatSnapshots.size>CHAT_SNAP_MAX){
    let oldestKey=null,oldestAt=Infinity;
    for(const [k,v] of chatSnapshots){if(v.savedAt<oldestAt){oldestAt=v.savedAt;oldestKey=k;}}
    if(oldestKey==null)break;
    chatSnapshots.delete(oldestKey);
  }
}
function restoreChatSnapshot(snap){
  el.messages.innerHTML='';
  el.messages.appendChild(snap.frag);
  currentMediaList=snap.mediaList;
  oldestId=snap.oldestId;
  newMsgCount=0;
  // 上次未读分隔条在标记已读后不再需要，避免切回时误导
  el.messages.querySelectorAll('.unread-sep').forEach(x=>x.remove());
  el.messages.scrollTop=snap.scrollTop;
  requestAnimationFrame(()=>{el.messages.scrollTop=snap.scrollTop;refreshScrollBtn();});
  refreshScrollBtn();
  // 关键：DOM 经 DocumentFragment 移出再还原后，IntersectionObserver 不会再回调，
  // 必须显式重建观察，并立即补触发视口内缩略图，否则切回后整屏灰块。
  ensureObserver();
  el.messages.querySelectorAll('.msg-media,.album-cell').forEach(n=>{
    if(!n._thumbMsg)return;
    lazyObserver.unobserve(n);
    lazyObserver.observe(n);
  });
  refreshVisibleThumbs(true);
}
async function syncChatDelta(snap,myNav){
  const ent=currentEntity;
  if(!ent||!client)return;
  const alive=()=>myNav===chatNavToken&&currentEntity===ent;
  const need=Math.max(60,Math.min(chatEnterUnread+20,200));
  try{
    const msgs=await client.getMessages(ent,{limit:need});
    if(!alive()||!msgs||!msgs.length)return;
    // 快照最后一条消息在服务端已不存在（被删除）→ 回退全量重载，避免留下幽灵消息
    if(snap.latestId!=null&&msgs[0].id<snap.latestId&&!msgs.some(m=>m.id===snap.latestId)){
      console.warn('[tg] 快照末条消息已删除，回退全量重载');
      await loadMessages(myNav);return;
    }
    const existing=new Set(currentMediaList.map(m=>m.id));
    // 关键：只把 id 大于快照末条消息的算作「新消息」。
    // 旧实现仅按 existing 差集判断，快照期间渲染失败/未加载的旧文件会被当成新消息
    // 追加到列表末尾并计入未读角标（表现为「上滑发现更新的是之前的文件」）。
    const latestKnown=snap.latestId||0;
    const fresh=msgs.filter(m=>m&&m.id>latestKnown&&!existing.has(m.id)).reverse();   // 最新→最旧 转为 旧→新
    if(fresh.length){
      for(const m of fresh){
        if(!alive())return;
        try{ await appendMessage(m,false); }catch(e){console.warn('[tg] 增量消息渲染失败：',e&&e.message||e);}
      }
      if(!alive())return;
      flushAlbum(false);
      if(snap.atBottom)el.messages.scrollTop=el.messages.scrollHeight;
      else{newMsgCount+=fresh.length;refreshScrollBtn();}
      refreshVisibleThumbs();
    }
  }catch(e){console.warn('[tg] 增量同步失败（保留快照内容）：',e&&e.message||e);}
}

// ===== 打开聊天 =====
async function openChat(entity){
  const myNav=++chatNavToken;
  resetThumbBackoff();   // 切换对话：清除上一对话的限流/失败冷却，保证新对话图片立即开始加载
  saveChatSnapshot();    // 先保存当前对话的 DOM/滚动位置，切回时秒开
  // 读出本对话进入前的未读数（角标数字），定位未读起点用
  const dlg=currentDialogs.find(d=>String(d.id)===String(entity.id));
  chatEnterUnread=dlg?(dlg.unread||0):0;
  currentEntity=entity;currentMediaList=[];
  document.body.classList.add('chat-open');
  el.chatHeader.style.display='flex';el.composer.style.display='flex';
  el.chatTitle.textContent=chatName(entity);
  await loadAvatarInto(el.chatAvatar,entity);
  el.chatStatus.textContent=entity&&entity.className==='User'?'':(isBroadcast(entity)?'频道':'群组');
  const snap=chatSnapshots.get(entity.id);
  if(snap){
    // 命中快照：瞬时还原旧 DOM，随后后台增量同步新消息（不阻塞界面）
    chatSnapshots.delete(entity.id);
    restoreChatSnapshot(snap);
    markChatRead(entity);
    syncChatDelta(snap,myNav);
  }else{
    el.messages.innerHTML='<div class="loading-spinner"></div>';
    await loadMessages(myNav);
    if(myNav===chatNavToken)markChatRead(entity);
  }
  loadDetails(entity);
  document.querySelectorAll('.dialog').forEach(d=>d.classList.toggle('active',String(d.dataset.id)===String(entity.id)));
}
// 标记对话已读并清掉主页角标：进入对话、离开对话时都调用，保证角标反映"距上次离开至今"。
function markChatRead(ent){
  if(!ent||!client)return;
  const d=currentDialogs.find(x=>String(x.id)===String(ent.id));
  if(d)d.unread=0;
  const badge=el.dialogs.querySelector('.dialog[data-id="'+ent.id+'"] .unread-badge');
  if(badge)badge.remove();
  try{ Promise.resolve(client.markAsRead(ent)).catch(()=>{}); }catch(e){}
}
// 兼容旧调用：离开对话/回侧边栏时标记已读
function flushReadState(){ if(currentEntity)markChatRead(currentEntity); }
async function loadMessages(myNav=chatNavToken){
  const ent=currentEntity;
  const alive=()=>myNav===chatNavToken&&currentEntity===ent;
  // 单条消息渲染失败（个别异常消息/无权限）不应拖垮整页；逐条守卫
  const tryOnce=async()=>{
    // 未读定位：至少加载「未读数+15」条，确保未读起点消息落在已加载范围内
    const need=Math.max(40,Math.min(chatEnterUnread+15,400));
    const msgs=await client.getMessages(currentEntity,{limit:need});
    if(!alive())return -1;   // 加载期间已切走：不往新对话 DOM 里写旧消息
    el.messages.innerHTML='';currentMediaList=[];newMsgCount=0;refreshScrollBtn();
    let ok=0;
    for(const m of msgs.reverse()){
      if(!alive())return -1;
      try{ await appendMessage(m,false); ok++; }
      catch(e){ console.warn('[tg] 单条消息渲染失败，已跳过：',e&&e.message?e.message:e); }
    }
    if(!alive())return -1;
    flushAlbum(false);
    oldestId=msgs.length?msgs[0].id:null;
    // 定位策略：有未读→停在未读起点并插入"以下有N条未读"；无未读→停在最底部
    if(chatEnterUnread>0&&locateUnreadStart(chatEnterUnread)){
      refreshScrollBtn();   // 因不在底部，回到底部悬浮按钮出现
    }else{
      el.messages.scrollTop=el.messages.scrollHeight;
    }
    // 保险：主动补触发视口附近缩略图，避免个别浏览器 IntersectionObserver 首次不回调导致整屏灰块
    refreshVisibleThumbs(true);
    return ok;
  };
  let lastErr=null;
  for(let attempt=1;attempt<=3;attempt++){
    try{
      const ok=await tryOnce();
      if(ok<0)return;   // 已切到别的对话，放弃本次渲染
      if(ok>0||attempt===3){loadingOlder=false;return;}  // 已加载出消息则停止重试
    }catch(e){
      lastErr=e;
      console.warn(`[tg] 加载消息失败（第 ${attempt}/3 次）：`,e);
      if(attempt<3)await new Promise(r=>setTimeout(r,1500*attempt));
    }
  }
  loadingOlder=false;
  if(!alive())return;
  const detail=lastErr&&lastErr.message?lastErr.message:String(lastErr||'未知错误');
  el.messages.innerHTML='<div class="empty-hint">加载消息失败：'+detail+'<br><br>多为该频道接口瞬时错误或被限制（FLOOD_WAIT）。请稍后重试，或 F12 控制台查看 [tg] 日志。</div>';
  toast('加载消息失败：'+detail);
}
// 定位未读起点：最新 N 条视为未读，在其第一条上方插入"以下有 N 条未读消息"提示条，
// 并把视图停在该提示条处（而非底部），用户可向上滑浏览这些未读。
// 返回是否成功定位（成功则调用方不要强制滚到底部）。
function locateUnreadStart(unreadN){
  try{
    const rows=[...el.messages.querySelectorAll('.row')];
    if(!rows.length)return false;
    const n=Math.min(unreadN,rows.length);
    if(n<=0)return false;
    const startRow=rows[rows.length-n];
    // 若全部消息都是未读（n===rows.length），无需分隔条，停在顶部即可
    const sep=document.createElement('div');
    sep.className='date-sep unread-sep';
    sep.innerHTML=`<span>以下有 ${unreadN} 条未读消息</span>`;
    if(n<rows.length)el.messages.insertBefore(sep,startRow);
    else el.messages.insertBefore(sep,rows[0]);
    // 停在提示条位置（略微下移一点，让提示条可见在顶部）
    requestAnimationFrame(()=>{ try{ el.messages.scrollTop=Math.max(0,sep.offsetTop-el.messages.offsetTop-4); }catch(e){} });
    return true;
  }catch(e){ console.warn('[tg] 未读定位失败，回退到底部：',e&&e.message?e.message:e); return false; }
}
// 向上滚动加载更早的历史消息
async function loadOlder(){
  if(loadingOlder||!oldestId)return;
  loadingOlder=true;
  const prevH=el.messages.scrollHeight;
  const prevTop=el.messages.scrollTop;
  const doFetch=async()=>{
    const msgs=await client.getMessages(currentEntity,{limit:40,offsetId:oldestId});
    if(msgs&&msgs.length){
      // getMessages 返回最新→最旧；预插入需按最新→最旧遍历（insertBefore 首条），顺序才正确
      for(const m of msgs){ try{ await appendMessage(m,true); }catch(e){ console.warn('[tg] 历史单条渲染失败，已跳过：',e&&e.message?e.message:e); } }
      flushAlbum(true);
      oldestId=msgs[msgs.length-1].id;
      el.messages.scrollTop=prevTop+(el.messages.scrollHeight-prevH);
    }
  };
  try{ await doFetch(); }
  catch(e){
    console.warn('[tg] 加载更早消息失败，1.5s 后重试：',e);
    try{ await new Promise(r=>setTimeout(r,1500)); await doFetch(); }
    catch(e2){ toast('加载更早消息失败：'+(e2&&e2.message?e2.message:e2)); }
  }
  loadingOlder=false;
}
// ===== 回到底部悬浮按钮（Telegram 风格：浏览历史时左下角出现，带未读计数）=====
let newMsgCount=0;let _sbBtn=null;
function scrollBottomBtn(){ return _sbBtn||(_sbBtn=document.getElementById('btnScrollBottom')); }
function isAtBottom(){ return el.messages.scrollHeight-el.messages.scrollTop-el.messages.clientHeight<80; }
function refreshScrollBtn(){
  const btn=scrollBottomBtn(); if(!btn)return;
  if(isAtBottom()){ newMsgCount=0; btn.classList.remove('show','has-new'); return; }
  btn.classList.add('show');
  if(newMsgCount>0){ btn.classList.add('has-new'); const b=btn.querySelector('.badge'); if(b)b.textContent=newMsgCount>99?'99+':String(newMsgCount); }
  else btn.classList.remove('has-new');
}
el.messages.addEventListener('scroll',()=>{ if(el.messages.scrollTop<240) loadOlder(); refreshScrollBtn(); });
const _sb=scrollBottomBtn();
function jumpToLatest(){
  newMsgCount=0;
  el.messages.scrollTo({top:el.messages.scrollHeight,behavior:'smooth'});
  flushReadState();                       // 到达最新即标记已读，清除主页红点
  setTimeout(refreshScrollBtn,450);
}
if(_sb)_sb.addEventListener('click',jumpToLatest);
// 未读分隔条也可点击直达最新（与官方未读分隔线一致）
el.messages.addEventListener('click',e=>{ if(e.target.closest('.unread-sep'))jumpToLatest(); });

// ===== 渲染单条消息 =====
// 一条消息含多条媒体（相册）时合并为一张拼图卡
let pendingAlbum=null;
async function appendMessage(msg, prepend){
  // 关键：gramJS 的 groupedId 是 Long 对象，必须转字符串比较，否则永远不相等 → 相册被拆成多卡
  const gid=msg.groupedId!=null?String(msg.groupedId):null;
  if(gid){
    if(pendingAlbum && pendingAlbum.id===gid) pendingAlbum.msgs.push(msg);
    else { flushAlbum(prepend); pendingAlbum={id:gid, msgs:[msg]}; }
  }else{
    flushAlbum(prepend);
    await renderItem([msg], prepend);
  }
}
function flushAlbum(prepend){
  if(!pendingAlbum)return;
  const items=pendingAlbum.msgs.filter(Boolean); pendingAlbum=null;
  if(!items.length)return;
  renderItem(items, prepend);
}
// ===== 消息文本链接化：基于 Telegram entities + 正则兜底 =====
function classifyLink(raw){
  const s=String(raw||'').trim();
  const inv=s.match(/t\.me\/(?:joinchat\/|\+)([A-Za-z0-9_-]+)/i);
  if(inv)return {kind:'invite',hash:inv[1],url:'https://t.me/+'+inv[1]};
  const u=s.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/(?:@)?([A-Za-z0-9_]+)(?:\/(\d+))?/i);
  if(u)return {kind:'tg',username:u[1],msgId:u[2]||'',url:'https://t.me/'+u[1]+(u[2]?'/'+u[2]:'')};
  if(/^https?:\/\//i.test(s))return {kind:'web',url:s};
  return null;
}
function renderRichText(text,entities){
  const src=String(text||'');
  const cands=[];
  const push=(start,end,label,href)=>{
    if(start<0||end<=start||end>src.length)return;
    cands.push({start,end,label:label||src.slice(start,end),href:href||src.slice(start,end)});
  };
  if(Array.isArray(entities)){
    for(const en of entities){
      const t=en&&en.className;
      if(t==='MessageEntityUrl'||t==='MessageEntityTextUrl'||t==='MessageEntityMention'){
        const o=en.offset||0,l=en.length||0;
        const href=t==='MessageEntityTextUrl'?(en.url||''):src.slice(o,o+l);
        if(href)push(o,o+l,src.slice(o,o+l),href);
      }
    }
  }
  // 正则兜底：t.me 链接、普通 http(s) 网址、@用户名（兼容老 WebView，不用后行断言）
  const re=/(?:https?:\/\/)?(?:www\.)?t\.me\/(?:joinchat\/|\+|@)?[A-Za-z0-9_\/-]+|https?:\/\/[^\s<>"'）)]+|@[A-Za-z0-9_]{5,32}/gi;
  let m;
  while((m=re.exec(src))!==null){
    if(m[0][0]==='@'&&m.index>0&&/[\w@]/.test(src[m.index-1]))continue;
    if(cands.some(c=>m.index<c.end&&re.lastIndex>c.start))continue;
    push(m.index,re.lastIndex);
  }
  cands.sort((a,b)=>a.start-b.start);
  let html='',pos=0;
  for(const c of cands){
    if(c.start<pos)continue;
    html+=escapeHtml(src.slice(pos,c.start));
    const label=escapeHtml(c.label);
    const href=String(c.href||'');
    if(href[0]==='@'){
      html+='<a href="#" class="msg-link" data-tguser="'+escapeHtml(href.slice(1))+'">'+label+'</a>';
    }else{
      const info=classifyLink(href);
      if(info&&(info.kind==='tg'||info.kind==='invite')){
        html+='<a href="#" class="msg-link" data-tglink="'+escapeHtml(info.url||href)+'">'+label+'</a>';
      }else if(info&&info.kind==='web'){
        html+='<a href="'+escapeHtml(href)+'" target="_blank" rel="noopener" class="msg-link">'+label+'</a>';
      }else html+=label;
    }
    pos=c.end;
  }
  return html+escapeHtml(src.slice(pos));
}
// 应用内链接操作弹窗
function showTgLinkModal({title,sub,avatarHtml,buttons}){
  const m=document.getElementById('tgLinkModal');if(!m)return;
  document.getElementById('tlmAvatar').innerHTML=avatarHtml||'🔗';
  document.getElementById('tlmTitle').textContent=title||'';
  document.getElementById('tlmSub').textContent=sub||'';
  const box=document.getElementById('tlmActions');box.innerHTML='';
  const close=()=>m.classList.remove('open');
  m.onclick=(e)=>{if(e.target===m)close();};
  for(const [label,fn,primary] of buttons){
    const b=document.createElement('button');b.textContent=label;b.className=primary?'tlm-primary':'tlm-secondary';
    b.onclick=async()=>{
      if(!fn){close();return;}
      b.disabled=true;
      try{ await fn(); close(); }
      catch(err){ toast('操作失败：'+(err&&err.message||err)); b.disabled=false; }
    };
    box.appendChild(b);
  }
  m.classList.add('open');
}
// 群组卡片点击用户头像/名称：弹出「加为好友 / 发送消息 / 取消」
function showUserActionModal(user){
  if(!user)return;
  const name=chatName(user)||('@'+(user.username||''))||'用户';
  const sub=[user.username?'@'+user.username:'',user.phone?user.phone:'',user.bot?'机器人':(user.contact?'已在联系人':'')].filter(Boolean).join(' · ');
  const buttons=[];
  if(!user.bot){
    buttons.push([user.contact?'已在联系人':'加为好友',async()=>{
      if(user.contact){toast('该用户已在联系人中');return;}
      await client.invoke(new Api.contacts.AddContact({id:await client.getInputEntity(user),firstName:user.firstName||'',lastName:user.lastName||'',phone:user.phone||''}));
      user.contact=true;toast('已添加到联系人');loadDialogs();
    },true]);
  }
  buttons.push(['发送消息',()=>openChat(user),!buttons.length]);
  buttons.push(['取消',null,false]);
  showTgLinkModal({title:name,sub,buttons});
  // showTgLinkModal 会重置头像容器，之后再异步加载真实头像
  loadAvatarInto(document.getElementById('tlmAvatar'),user);
}
async function handleTgLink(raw){
  const info=classifyLink(raw);if(!info)return;
  if(info.kind==='invite'){
    try{
      const inv=await client.invoke(new Api.messages.CheckChatInvite({hash:info.hash}));
      const sub=(inv.participantsCount?inv.participantsCount+' 名成员 · ':'')+(inv.broadcast?'频道':'群组')+(inv.creator?' · 创建者邀请':'');
      showTgLinkModal({title:inv.title||'群组邀请',sub,buttons:[
        ['加入',async()=>{await client.invoke(new Api.messages.ImportChatInvite({hash:info.hash}));toast('已加入');loadDialogs();},true],
        ['取消',null,false]
      ]});
    }catch(e){ toast('邀请链接无效或已失效'); }
    return;
  }
  try{
    const ent=await client.getEntity(info.username);
    const isUser=ent.className==='User';
    const title=isUser?((ent.firstName||'')+' '+(ent.lastName||'')).trim()||('@'+info.username):chatName(ent);
    const sub='@'+info.username+(ent.bot?' · 机器人':(isUser?'':(ent.participantsCount?(' · '+ent.participantsCount+' 名成员'):(isBroadcast(ent)?' · 频道':' · 群组'))));
    const buttons=[];
    if(isUser&&!ent.bot){
      buttons.push(['添加到联系人',async()=>{
        await client.invoke(new Api.contacts.AddContact({id:await client.getInputEntity(ent),firstName:ent.firstName||'',lastName:ent.lastName||'',phone:''}));
        toast('已添加到联系人');loadDialogs();
      },true]);
    }else if(!isUser){
      buttons.push(['加入',async()=>{
        await client.invoke(new Api.channels.JoinChannel({channel:await client.getInputEntity(ent)}));
        toast('已加入');loadDialogs();
      },true]);
    }
    buttons.push(['打开对话',()=>openChat(ent),!buttons.length]);
    buttons.push(['取消',null,false]);
    showTgLinkModal({title,sub,buttons});
  }catch(e){ toast('无法解析该链接：'+(e&&e.message||e)); }
}
async function handleTgUser(username){
  try{ await handleTgLink('https://t.me/'+username); }
  catch(e){ toast('无法解析 @'+username); }
}

async function renderItem(items, prepend){
  // 防御：相册 flush 偶发空项 / 消息为 null，避免在读取 first.out/first.id 时整条崩溃
  if(!items||!items.length)return;
  const first=items[0];
  if(!first)return;
  const myNav=chatNavToken;
  const row=document.createElement('div');row.className='row '+(first.out?'out':'in');
  const bubble=document.createElement('div');bubble.className='msg';bubble.dataset.id=first.id||'';
  const grp=isGroup(currentEntity);
  const bc=isBroadcast(currentEntity);
  // ── 第一段：头像 + 名称 ──
  // 频道卡（含自己发的消息）：一律显示频道头像 + 频道名称 +「频道」标识；
  // 群组卡：发送者头像 + 用户名称（点击可弹出加为好友/发送消息）；
  // 私聊卡：对方头像 + 名称（我发出的显示本人头像 + 名称）。
  // 此前 first.out 判断排在 bc 之前，导致自建频道里自己发的消息错显示成个人头像和自己的名字。
  let headEntity=null,headName='';
  if(bc){
    headEntity=currentEntity;headName=chatName(currentEntity);
  }else if(grp){
    const s=await getSender(first);
    if(myNav!==chatNavToken)return;   // 等待发送者信息期间已切走：不往新对话 DOM/列表写旧消息
    headEntity=s||currentEntity;headName=chatName(headEntity);
  }else if(first.out){
    try{const me=JSON.parse(sGet('tg_self')||'null');if(me)headEntity={className:'User',id:me.id,firstName:me.firstName,lastName:me.lastName,username:me.username};}catch(e){}
    headName=(el.accName&&el.accName.textContent&&el.accName.textContent!=='未登录')?el.accName.textContent:'我';
  }else{
    headEntity=currentEntity;headName=chatName(currentEntity);
  }
  if(headName||headEntity){
    const sr=document.createElement('div');sr.className='msg-head '+(bc?'is-channel':'is-group');
    const sa=document.createElement('div');sa.className='avatar xs';loadAvatarInto(sa,headEntity);
    const sn=document.createElement('div');sn.className='sender';sn.textContent=headName||'用户';
    // 群组/私聊中的真实用户：标记可点击，点击头像/名称弹出联系人操作
    if(!bc&&headEntity&&headEntity.className==='User'){
      sa.classList.add('head-user-trigger');sn.classList.add('head-user-trigger');
      sa._headEntity=headEntity;sn._headEntity=headEntity;
    }
    sr.append(sa,sn);
    if(bc){const tag=document.createElement('span');tag.className='head-tag';tag.textContent='频道';sr.appendChild(tag);}
    bubble.appendChild(sr);
  }
  // ── 第二段：标题 / 文字内容 / 链接（无文字则不创建该段，不占位）──
  const text=items.map(m=>m.message||'').filter(Boolean).join('\n');
  // 用 insertAdjacentHTML 而非 innerHTML+=：后者会重建已插入的第一段头像节点，导致异步头像加载写进废弃节点
  if(text)bubble.insertAdjacentHTML('beforeend',`<div class="text">${renderRichText(text,first.entities)}</div>`);
  // 注册底层消息（供查看器 / 点击播放导航）
  if(prepend){ for(let i=items.length-1;i>=0;i--)currentMediaList.unshift(items[i]); }
  else { for(const m of items)currentMediaList.push(m); }
  // 纯文字消息 mediaInfo 返回 null；unknown（位置/联系人等不支持的媒体）也不创建媒体段，避免空占位
  const info0=items.length===1?mediaInfo(items[0]):null;
  const hasMedia=items.length>1||(info0!=null&&info0.type!=='unknown');
  if(hasMedia)bubble.classList.add('has-media');
  if(hasMedia){
    const media=document.createElement('div');media.className='msg-media'+(items.length>1?' album':'');
    if(items.length===1){
      const msg=items[0];const info=info0;
      const key=currentEntity.id+':'+msg.id;
      media._thumbMsg=msg;media._cacheKey=key;media._entity=currentEntity;
      if(info&&(info.type==='image'||info.type==='video'||info.type==='gif')){
      const ph=document.createElement('div');ph.className='lazy-ph';media.appendChild(ph);
      if(info.type==='video'){
        const vb=document.createElement('div');vb.className='vbtn';
        vb.innerHTML=`<span class="vbtn-bg"><svg viewBox="0 0 36 36" width="30" height="30"><circle cx="18" cy="18" r="15" fill="rgba(0,0,0,.45)"/><circle class="cp" cx="18" cy="18" r="15" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-dasharray="94.2" stroke-dashoffset="94.2" transform="rotate(-90 18 18)"/></svg><span class="vplay">${ICONS.playSmall}</span></span>${info.size?`<span class="vsize">${fmtSize(info.size)}</span>`:''}`;
        media.appendChild(vb);
      }else if(info.type==='gif'){
        const ov=document.createElement('div');ov.className='play-overlay';ov.innerHTML=ICONS.play;media.appendChild(ov);
      }
      ensureObserver();lazyObserver.observe(media);
    }else{
      const fc=document.createElement('div');fc.className='file-card';
      fc.innerHTML=`<div class="fi">${ICONS.file}</div><div style="min-width:0"><div class="fn">${escapeHtml(info.name)}</div><div class="fs">${fmtSize(info.size)}</div></div>`;
      media.appendChild(fc);
    }
  }else{
    for(const m of items){
      const info=mediaInfo(m);
      const cell=document.createElement('div');cell.className='album-cell';
      if(info&&(info.type==='video'||info.type==='gif'))cell.classList.add('play');
      cell._thumbMsg=m;cell._cacheKey=currentEntity.id+':'+m.id;cell._entity=currentEntity;
      media.appendChild(cell);
      ensureObserver();lazyObserver.observe(cell);
    }
  }
  bubble.appendChild(media);
  }
  const acts=document.createElement('div');acts.className='msg-actions';
  acts.innerHTML=`<button class="act-btn" data-act="view" title="查看">${ICONS.view}</button><button class="act-btn" data-act="reply" title="回复">${ICONS.reply}</button><button class="act-btn" data-act="download" title="下载">${ICONS.download}</button><button class="act-btn" data-act="share" title="分享">${ICONS.share}</button><button class="act-btn del" data-act="delete" title="删除">${ICONS.del}</button>`;
  bubble.appendChild(acts);
  // ── 第四段：频道=观看次数+更新时间；群组=仅更新时间 ──
  const foot=document.createElement('div');foot.className='msg-foot';
  const views=(bc&&first.views!=null&&first.views>0)?`<span class="vf-views"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>${first.views>=1000?(first.views/1000).toFixed(1)+'K':first.views}</span>`:'';
  foot.innerHTML=`${views}<span class="vf-time">${fmtTime(first.date).split(' ')[1]||''}</span>`;
  bubble.appendChild(foot);
  row.appendChild(bubble);
  // 仿 Telegram：与“相邻已渲染消息”不是同一天时，在当天第一条消息上方插入“今天/昨天/日期”分隔条。
  // 关键修复：prepend（向上浏览历史）模式下，原代码先 insertBefore(firstChild) 插 sep、再插 row，
  // 导致 row 被推到 sep 之上 —— 分隔条被压到消息下方、跨天还会堆叠，这正是“日期对不上 / 自建频道没分隔”的根因。
  // 现改为：先放消息、再把 sep 压到消息之上；并改用 first/lastElementChild 跳过文本/空白节点更稳健。
  // 防御：日期分隔仅是视觉辅助，任何异常都绝不能影响消息本身渲染（否则表现为“内容不显示”）
  try{
    const dayKey=dayKeyOf(first.date);
    row.dataset.day=dayKey;
    const neighbor=prepend?el.messages.firstElementChild:el.messages.lastElementChild;
    const neighborDay=neighbor&&neighbor.dataset?neighbor.dataset.day:null;
    let sep=null;
    if(neighborDay!==dayKey){
      sep=document.createElement('div');sep.className='date-sep';sep.dataset.day=dayKey;
      sep.innerHTML=`<span>${dayLabel(first.date)}</span>`;
    }
    if(prepend){
      el.messages.insertBefore(row, el.messages.firstChild);   // 消息先置顶
      if(sep)el.messages.insertBefore(sep, row);              // 分隔条压到消息之上
    }else{
      el.messages.appendChild(row);                           // 消息先置底
      if(sep)el.messages.insertBefore(sep, row);              // 分隔条插到该消息之上（row 已在 DOM 中，否则 insertBefore 会抛错被吞、分隔丢失）
    }
  }catch(e){
    console.warn('[tg] 日期分隔插入失败（不影响消息）：',e&&e.message?e.message:e);
    try{ if(prepend)el.messages.insertBefore(row,el.messages.firstChild); else el.messages.appendChild(row); }catch(_){}
  }
}

// 点击：播放 / 操作 / 查看器
el.messages.addEventListener('click',async(e)=>{
  // 长按菜单唤醒后，吞掉紧随其后的 click，避免误打开图片/播放视频
  const lp=e.target.closest('.msg');
  if(lp&&lp._longPressed){lp._longPressed=false;e.preventDefault();e.stopPropagation();return;}
  // 群组/私聊卡片：点击发送者头像或名称，弹出加为好友 / 发送消息 / 取消
  const headUser=e.target.closest('.msg-head .head-user-trigger');
  if(headUser){
    e.preventDefault();e.stopPropagation();
    let u=headUser._headEntity;
    if(!u&&headUser.dataset.userId){
      try{u=await client.getEntity(Number(headUser.dataset.userId));}catch(err){}
    }
    if(u)showUserActionModal(u);
    return;
  }
  const link=e.target.closest('a[data-tglink],a[data-tguser]');
  if(link){
    e.preventDefault();e.stopPropagation();
    const tglink=link.getAttribute('data-tglink'),tguser=link.getAttribute('data-tguser');
    if(tglink)handleTgLink(tglink);else if(tguser)handleTgUser(tguser);
    return;
  }
  const actBtn=e.target.closest('.act-btn');
  if(actBtn){const id=parseInt(actBtn.closest('.msg').dataset.id);const msg=currentMediaList.find(m=>m.id===id)||await findMsg(id);if(!msg)return;
    const act=actBtn.dataset.act;
    if(act==='view'){const idx=currentMediaList.findIndex(m=>m.id===id);if(idx>=0)openViewer(currentMediaList,idx,'chat',currentEntity);}
    else if(act==='download')downloadMedia(msg);
    else if(act==='share')shareMedia(msg);
    else if(act==='delete')deleteMessage(id);
    else if(act==='reply'){el.msgInput.value='回复 #'+id+' ';el.msgInput.focus();}
    return;}
  const cell=e.target.closest('.album-cell');
  if(cell){const msg=cell._thumbMsg;const idx=currentMediaList.indexOf(msg);if(idx>=0)openViewer(currentMediaList,idx,'chat',currentEntity);return;}
  const vbtn=e.target.closest('.vbtn');
  if(vbtn){const host=vbtn.closest('.msg-media');const id=parseInt(vbtn.closest('.msg').dataset.id);const msg=currentMediaList.find(m=>m.id===id);if(msg)playVideo(host,msg,currentEntity);return;}
  const play=e.target.closest('.play-overlay');
  if(play){const host=play.closest('.msg-media');const id=parseInt(play.closest('.msg').dataset.id);const msg=currentMediaList.find(m=>m.id===id);if(msg)playVideo(host,msg,currentEntity);return;}
  const media=e.target.closest('.msg-media');
  if(media&&!e.target.closest('.msg-actions')){const id=parseInt(media.closest('.msg').dataset.id);const idx=currentMediaList.findIndex(m=>m.id===id);if(idx>=0)openViewer(currentMediaList,idx,'chat',currentEntity);}
});
async function findMsg(id){try{const m=await client.getMessages(currentEntity,{ids:[id]});return m[0];}catch(e){return null;}}

// 自定义视频播放器：无默认 controls，仅左下角圆形进度 + 播放/暂停 + 文件名 + 倒计时 + 静音
async function playVideo(host,msg,entity){
  if(!entity)entity=currentEntity;
  lastFocusVideo=msg;
  const key=getMediaKey(entity,msg,'full');
  playingFullKey=key;
  const mime=(msg.video&&msg.video.mimeType)||(msg.document&&msg.document.mimeType)||'video/mp4';

  host.innerHTML='';host.classList.add('playing');
  const wrap=document.createElement('div');wrap.className='vp-wrap';
  const v=document.createElement('video');v.className='vp-video';v.playsInline=true;v.preload='auto';v.muted=true; // 静音自动播放，规避浏览器自动播放限制（一次点击即播）
  wrap.appendChild(v);

  const ctrl=document.createElement('div');ctrl.className='vp-controls';
  const left=document.createElement('div');left.className='vp-left';
  const playBtn=document.createElement('button');playBtn.className='vp-play';
  // 圆环合并双进度：蓝=已加载（下载）到哪，绿=已播放到哪（绿覆盖在蓝上）。
  // 旧实现只有一条蓝色「下载进度」环，会被误当成播放进度，且必须等它跑满才播。
  playBtn.innerHTML=`<span class="vp-icon">${ICONS.play}</span><span class="vp-ring"><svg viewBox="0 0 36 36"><circle cx="18" cy="18" r="15" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="3"/><circle class="vp-load cp" cx="18" cy="18" r="15" fill="none" stroke-width="3" stroke-linecap="round" stroke-dasharray="94.2" stroke-dashoffset="94.2" transform="rotate(-90 18 18)"/><circle class="vp-play-arc cp2" cx="18" cy="18" r="15" fill="none" stroke-width="3" stroke-linecap="round" stroke-dasharray="94.2" stroke-dashoffset="94.2" transform="rotate(-90 18 18)"/></svg></span>`;
  left.appendChild(playBtn);

  const right=document.createElement('div');right.className='vp-right';
  const timeSpan=document.createElement('span');timeSpan.className='vp-time';timeSpan.textContent='0:00';
  const muteBtn=document.createElement('button');muteBtn.className='vp-mute';muteBtn.innerHTML=ICONS.mute; // 初始静音
  right.append(timeSpan,muteBtn);

  ctrl.append(left,right);wrap.appendChild(ctrl);host.appendChild(wrap);

  const loadArc=playBtn.querySelector('.vp-load');
  const playArc=playBtn.querySelector('.vp-play-arc');
  const icon=playBtn.querySelector('.vp-icon');
  wrap.addEventListener('click',e=>e.stopPropagation());
  function setLoadProgress(p){const t=Math.max(0,Math.min(1,isFinite(p)?p:0));loadArc.style.strokeDashoffset=String(94.2*(1-t));}
  function setPlayProgress(p){const t=Math.max(0,Math.min(1,isFinite(p)?p:0));playArc.style.strokeDashoffset=String(94.2*(1-t));}
  function bufferedRatio(){try{const b=v.buffered,d=v.duration;if(!b||!b.length||!d||!isFinite(d))return 0;return Math.min(1,b.end(b.length-1)/d);}catch(e){return 0;}}
  function fmtDur(s){if(!s||!isFinite(s))return '0:00';const m=Math.floor(s/60);const sec=Math.floor(s%60);return m+':'+String(sec).padStart(2,'0');}
  function updateTime(){timeSpan.textContent='-'+fmtDur(Math.max(0,(v.duration||0)-v.currentTime));}
  // 播放/暂停图标统一用 SVG（与静音/下载等按钮同风格），播放结束显示重播图标
  function syncIcon(){icon.innerHTML=v.paused?(v.ended?ICONS.replay:ICONS.play):ICONS.pause;}
  async function safePlay(){try{await v.play();}catch(e){
    // 浏览器拒绝有声自动播放时，静音后重试，保证"起播即播"
    if(e&&e.name==='NotAllowedError'){v.muted=true;muteBtn.innerHTML=ICONS.mute;try{await v.play();}catch(_){}}
    else if(e&&e.name!=='AbortError')console.warn('play error',e);
  }}

  let userPaused=false,finished=false,streaming=false,streamGen=0;
  let streamChunks=[];     // 保存已下载字节：暂停停载后恢复播放可零重复续传；每次起流换独立数组，避免新旧流交叉污染
  let loadP=0;
  // 统一镜像器：首片立即起播，播放中仅在缓冲将尽时才换到更大的前缀，不再反复重载
  const mirror=makeStreamMirror(v,{mime,isUserPaused:()=>userPaused});
  // 暂停或滑走即判定为过期，立刻中止下载流并暂停视频；带宽立即让给新播放的视频
  const isStale=()=>{
    if(lastFocusVideo!==msg){try{v.pause();}catch(e){}return true;}
    return userPaused;
  };
  function startStream(){
    if(finished||userPaused||streaming)return;
    const myGen=++streamGen;streaming=true;
    const initial=streamChunks;
    streamChunks=initial.slice();
    if(initial.length){mirror.setBuffer(initial,initial.reduce((s,c)=>s+c.length,0));mirror.ensure();}
    streamVideo(msg,entity,{
      isStale,headBytes:STREAM_HEAD,
      initialChunks:initial.length?initial:null,
      collectChunks:streamChunks,
      onProgress:(p)=>{loadP=p;if(lastFocusVideo===msg)setLoadProgress(p>0?p:bufferedRatio());},
      onTailChunk:(start,bytes)=>{
        if(lastFocusVideo===msg&&myGen===streamGen)mirror.setTail(start,bytes);
      },
      onBuffer:(c,g)=>{
        if(lastFocusVideo!==msg||myGen!==streamGen)return;
        mirror.setBuffer(c,g);
        mirror.ensure();     // 首片即起播；之后仅缓冲将尽时换源 → 真正边加载边播放
      },
      onFull:(blob)=>{
        if(lastFocusVideo!==msg)return;
        finished=true;streaming=false;
        mirror.applyFull(blob,!userPaused,key);   // 完整源写入 mediaCache，播放位置不跳
        setLoadProgress(1);
      },
      onError:()=>{
        // 绝不销毁播放器 DOM：否则点"继续"时按钮已不存在，表现为点击无效果
        if(lastFocusVideo===msg)toast('视频加载失败，请点击重试');
      },
      onDone:()=>{
        if(myGen!==streamGen)return;
        streaming=false;
        // 暂停恢复时若旧流刚收尾，自动补启新流，保证播放/下载不脱节
        if(!userPaused&&!finished&&lastFocusVideo===msg&&!mediaCache.has(key)){
          setTimeout(()=>{if(!userPaused&&!finished&&lastFocusVideo===msg&&!streaming)startStream();},80);
        }
      }
    });
  }
  const togglePlay=()=>{
    // 缓冲等待中（paused=false 但 readyState<3）点屏幕表示「我要它播」，不该被当成暂停
    const stalled=!v.paused&&v.readyState<3;
    if(v.paused||v.ended||stalled){
      userPaused=false;
      if(mediaCache.has(key)){
        const u=mediaCache.get(key);
        setLoadProgress(1);
        if(v.src!==u){v.src=u;}          // 同一个源不重复赋值，避免点击时重新加载/闪一下
        if(v.ended)try{v.currentTime=0;}catch(e){}
        safePlay();return;
      }
      if(finished){if(v.ended)try{v.currentTime=0;}catch(e){}safePlay();return;}
      startStream();
      if(!mirror.mse)mirror.ensure(true);  // 只有整段 Blob 回退模式才需要重挂源；MSE 直接续播
      if(v.ended)try{v.currentTime=0;}catch(e){}
      if(v.src)safePlay();
    }else{
      userPaused=true;v.pause();   // 暂停即停载，恢复时从已下字节续传
    }
  };
  playBtn.onclick=(e)=>{e.stopPropagation();togglePlay();};
  muteBtn.onclick=(e)=>{e.stopPropagation();v.muted=!v.muted;muteBtn.innerHTML=v.muted?ICONS.mute:ICONS.volume;};
  v.onclick=(e)=>{e.stopPropagation();togglePlay();};
  v.addEventListener('play',syncIcon);v.addEventListener('pause',syncIcon);
  v.addEventListener('timeupdate',()=>{
    updateTime();
    const d=v.duration||0;setPlayProgress(d?Math.min(1,(v.currentTime||0)/d):0);
    setLoadProgress(loadP>0?loadP:bufferedRatio());
    mirror.ensure();       // 缓冲将尽自动换到更大的前缀，播放不中断
  });
  v.addEventListener('loadedmetadata',()=>{
    updateTime();
    const d=v.duration||0;setPlayProgress(d?Math.min(1,(v.currentTime||0)/d):0);
  });
  v.addEventListener('ended',()=>{syncIcon();setPlayProgress(1);});

  if(mediaCache.has(key)){ // 已缓存完整源：直接即播
    const url=mediaCache.get(key);v.src=url;setLoadProgress(1);safePlay();return;
  }
  startStream();
}

// ===== 发送（含上传圆形进度）=====
el.btnSend.addEventListener('click',sendText);
el.msgInput.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendText();}});
async function sendText(){const t=el.msgInput.value.trim();if(!t||!currentEntity)return;el.msgInput.value='';
  try{const m=await client.sendMessage(currentEntity,{message:t});appendMessage(m,false);el.messages.scrollTop=el.messages.scrollHeight;}catch(e){toast('发送失败：'+e.message);}}
el.btnAttach.addEventListener('click',()=>el.fileInput.click());
el.fileInput.addEventListener('change',e=>{if(e.target.files.length)sendFiles(e.target.files);e.target.value='';});

function makeCircle(){
  const wrap=document.createElement('div');wrap.className='circ';
  wrap.innerHTML=`<svg viewBox="0 0 36 36" width="34" height="34"><circle cx="18" cy="18" r="15" fill="none" stroke="var(--tg-border)" stroke-width="4"/><circle class="cp" cx="18" cy="18" r="15" fill="none" stroke="var(--tg-blue)" stroke-width="4" stroke-linecap="round" stroke-dasharray="94.2" stroke-dashoffset="94.2" transform="rotate(-90 18 18)"/></svg>`;
  const cp=wrap.querySelector('.cp');
  return {el:wrap,set(p){cp.style.strokeDashoffset=String(94.2*(1-Math.max(0,Math.min(1,p))));}};
}
function getUploads(){
  let u=document.getElementById('uploads');
  if(!u){u=document.createElement('div');u.id='uploads';u.style.cssText='position:absolute;left:0;right:0;bottom:56px;display:flex;flex-direction:column;gap:6px;padding:0 12px;z-index:6;pointer-events:none;';document.getElementById('chat').appendChild(u);}
  return u;
}
// ===== 统一上传：带进度圆环 + 取消按钮 =====
// 关键修复（大视频上传失败根因）：gramJS 的 getFileBuffer 对 >20MB 的 CustomFile 会改走
// filePath（Node 文件系统路径），在浏览器里必然抛错 —— 所以之前超过 20MB 的视频一律上传失败。
// 浏览器原生 File 对象 gramJS 全程支持（走 Response(file).arrayBuffer() 分片），任意大小均可上传。
// 取消实现：gramJS 原生支持 progressCallback.isCanceled=true → 抛 USER_CANCELED 干净终止。
async function uploadFileWithProgress(f,entity){
  const isImage=/^image\//.test(f.type||'');
  const isVideo=/^video\//.test(f.type||'');
  const card=document.createElement('div');card.className='up-card';card.style.pointerEvents='auto';
  const circ=makeCircle();
  const name=document.createElement('div');name.className='up-name';name.textContent=f.name;
  const cancelBtn=document.createElement('button');cancelBtn.className='up-cancel';cancelBtn.title='取消上传';cancelBtn.innerHTML='✕';
  card.append(circ.el,name,cancelBtn);getUploads().appendChild(card);
  let canceled=false;
  const pc=p=>circ.set(p);
  const opts={progressCallback:pc};
  if(isVideo){opts.mimeType=f.type||'video/mp4';opts.supportsStreaming=true;}
  else if(isImage){opts.mimeType=f.type||'image/jpeg';}
  else {opts.forceDocument=true;}
  const doSend=(file)=>client.sendFile(entity,{file,progressCallback:pc,forceDocument:opts.forceDocument,mimeType:opts.mimeType,supportsStreaming:opts.supportsStreaming});
  cancelBtn.onclick=()=>{canceled=true;pc.isCanceled=true;cancelBtn.textContent='…';toast('正在取消上传…');};
  // 关键修复（图片/文件上传失败根因）：
  // gramJS 2.26.22 在浏览器里会把“裸 File 对象”误判为 InputFileLike，走 getInputMedia 快捷分支，
  // 内部 media 被置空、sendFile 静默失败（图片尤其明显，视频也受影响）。
  // 正确做法：把浏览器 File 读成二进制、包装为 CustomFile（buffer 有值，fileToBuffer 直接返回、
  // 不碰 Node 的 fs），从而进入 uploadFile 的真正上传路径，任意大小/类型均可上传。
  const makeCF=async()=>{const buf=await f.arrayBuffer();if(canceled)return null;return new CustomFile(f.name,buf.byteLength,'',new Uint8Array(buf));};
  try{
    const cf=await makeCF();if(!cf){card.remove();return null;}
    const m=await doSend(cf);
    card.remove();return m;
  }catch(err){
    card.remove();
    if(canceled||/USER_CANCELED/.test((err&&err.message)||'')){toast('已取消上传');return null;}
    console.warn('[tg] 上传失败：',err);
    if(!isImage&&!isVideo){toast('上传失败：'+(err&&err.message?err.message:err));return null;}
    // 图片/视频首败后，作为纯文件（forceDocument）兜底重发一次
    try{
      const cf2=await makeCF();if(!cf2){return null;}
      const m2=await client.sendFile(entity,{file:cf2,progressCallback:pc,forceDocument:true});
      return m2;
    }catch(err2){
      if(canceled||/USER_CANCELED/.test((err2&&err2.message)||'')){toast('已取消上传');return null;}
      toast('上传失败：'+(err2&&err2.message?err2.message:err2));
      return null;
    }
  }
}
async function sendFiles(files){
  if(!currentEntity)return;
  for(const f of files){
    const m=await uploadFileWithProgress(f,currentEntity);
    if(m){appendMessage(m,false);el.messages.scrollTop=el.messages.scrollHeight;}
  }
}

// ===== 删除 =====
async function deleteMessage(id){
  if(!confirm('确定删除这条消息？'))return;
  try{await client.deleteMessages(currentEntity,[id],{revoke:true});
    const row=[...el.messages.querySelectorAll('.msg')].find(b=>b.dataset.id==id);
    if(row)row.closest('.row').remove();toast('已删除');
  }catch(e){toast('删除失败：'+e.message);}
}

// ===== 下载 / 分享 =====
// 下载保存策略（修复"手机端下载进度跑完后调第三方下载器失败"）：
// 1) iOS Safari 不支持 a[download] 下载 blob → 优先系统分享面板（navigator.share + File，可"存储到文件/相册"），失败再开新窗
// 2) 安卓/桌面 → 直接触发浏览器原生下载（系统下载管理器，保存到 Download 目录），不调第三方下载器
async function saveBlob(blob,name){
  const mime=blob.type||'application/octet-stream';
  const ua=navigator.userAgent||'';
  const isIOS=/iP(ad|hone|od)/.test(ua);
  const isMobile=/Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  // iOS：系统分享面板是最稳的"保存"方式（用户可选"存储到文件"或相册 App）
  if(isIOS&&navigator.canShare&&navigator.canShare({files:[new File([blob],name,{type:mime})]})){
    try{
      await navigator.share({files:[new File([blob],name,{type:mime})],title:name});
      return 'share';
    }catch(e){
      if(e&&e.name==='AbortError')return 'share';   // 用户在分享面板点了取消，视为已处理
      console.warn('[tg] iOS 分享保存失败，回退打开：',e);
    }
  }
  // 安卓/桌面：原生 a[download] 触发系统下载管理器（不会调第三方下载器）
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');a.href=url;a.download=name;a.rel='noopener';a.style.display='none';
  document.body.appendChild(a);
  try{ a.click(); }catch(e){ console.warn('[tg] a.click 下载失败：',e); }
  document.body.removeChild(a);
  // iOS 回退：新窗口打开，由用户长按/菜单保存
  if(isIOS){ try{ window.open(url,'_blank'); }catch(e){} }
  else if(isMobile&&sGet('tg_autoopen')==='1'){ try{ window.open(url,'_blank'); }catch(e){} }
  setTimeout(()=>URL.revokeObjectURL(url),60000);
  return 'anchor';
}
async function downloadMedia(msg,nameOverride,entityOverride){
  const dl=document.getElementById('dlToast');
  const info=mediaInfo(msg);
  const name=nameOverride||(info?info.name:'file');
  const mime=(info&&info.mime)||'application/octet-stream';
  const state={cancel:false};   // 取消标记：分段下载循环里每收到一块就检查，立即中断
  const setDl=(pct,txt)=>{ if(!dl)return; dl.classList.add('show'); dl.querySelector('.dl-name').textContent=txt; dl.querySelector('.dl-pct').textContent=Math.round(pct)+'%'; dl.querySelector('.dl-bar > i').style.width=pct+'%'; };
  const cancelDl=()=>{ if(dl)dl.classList.remove('show'); toast('已取消下载'); };
  if(dl){const c=dl.querySelector('.dl-cancel');if(c)c.onclick=()=>{state.cancel=true;toast('正在取消下载…');};}
  let blob=null;
  try{
    const entity=entityOverride||currentEntity||msg.chat||netdiskChannel;
    setDl(0,'开始下载：'+name);
    const chunks=[];let got=0;const total=info?info.size:0;
    const iter=client.iterDownload({file:msg.media,requestSize:1048576,msgData:[entity,msg.id]});
    for await(const chunk of iter){
      if(state.cancel){try{await iter.close();}catch(e){}cancelDl();return;}
      chunks.push(chunk);got+=chunk.length;setDl(total?got/total*100:0,name);
    }
    if(!chunks.length){cancelDl();toast('下载为空');return;}
    blob=new Blob(chunks,{type:mime});
  }catch(e){
    if(state.cancel){cancelDl();return;}
    console.warn('[tg] 分段下载失败，回退整段下载：',e);
    try{const buf=await client.downloadMedia(msg);if(state.cancel){cancelDl();return;}blob=new Blob([buf],{type:mime});}
    catch(e2){ if(dl)dl.classList.remove('show'); toast('下载失败：'+(e2&&e2.message?e2.message:e2)); return; }
  }
  setDl(100,name);
  await saveBlob(blob,name);
  if(dl)dl.classList.remove('show');
  toast('下载完成：'+name);
}
// 分享：优先系统分享文件本身；不支持/失败时用公开频道 t.me 直连（需频道设公开用户名）
async function shareMedia(msg,nameOverride){
  if(!msg)return;
  const info=mediaInfo(msg);const name=nameOverride||(info?info.name:'文件');
  try{
    if(navigator.share&&navigator.canShare){
      const buf=await client.downloadMedia(msg);
      if(buf&&buf.length){
        const file=new File([buf],name,{type:info?info.mime:'application/octet-stream'});
        if(navigator.canShare({files:[file]})){
          try{ await navigator.share({files:[file],title:name}); return; }
          catch(e){ if(e&&e.name==='AbortError')return; }   // 用户主动取消：不再继续
        }
      }
    }
  }catch(e){ console.warn('[tg] 系统分享文件不可用，改用直链：',e&&e.message||e); }
  const chat=msg.chat||currentEntity||(viewerMode==='netdisk'?netdiskChannel:null);
  const uname=chat&&chat.username;
  if(uname){
    const link=`https://t.me/${uname}/${msg.id}`;
    const ok=await copyText(link);
    toast(ok?('已复制直连：'+link):('直连：'+link));
  }else{
    toast('该频道未设公开用户名，暂无公开直连；请在 Telegram 中将频道设为公开');
  }
}

// ===== 媒体查看器 =====
function openViewer(list,idx,mode,entity){viewerList=list;viewerIndex=idx;viewerMode=mode;viewerEntity=entity||currentEntity;renderViewer();el.viewer.classList.add('open');}
// 关键修复（左右切换要等全部缓冲完才流畅）：
// 旧 prefetchAround 把相邻视频的「完整下载」塞进全局串行队列(priority 0)，而 streamHold 在播放期间
// 只允许 priority 2 通过 —— 于是播放时预取被完全冻结，必须等当前视频 100% 下完才轮到相邻项，
// 且每次切换重复入队、无去重。现改为：
//   ① 缩略图 ±2 交给独立缩略图队列（renderViewerThumbs 已做，不受 streamHold 阻塞）；
//   ② 相邻视频只预取前 768KB 原始字节（viewerHeads），不占全局锁，切换时直接复用起播、零重复下载；
//   ③ 相邻图片独立下载并去重，不进视频串行锁。
const viewerHeads=new Map();      // mediaKey -> {chunks,got}
const viewerPrefetch=new Set();   // 'h'+key / 'i'+key 去重
const PREFETCH_HEAD=768*1024;     // 相邻视频预取头部大小：秒切起播且能稳播数秒
function prefetchVideoHead(msg,entity,key){
  if(viewerPrefetch.has('h'+key)||viewerHeads.has(key)||mediaCache.has(key))return;
  viewerPrefetch.add('h'+key);
  (async()=>{
    try{
      const chunks=[];let got=0;
      const iter=client.iterDownload({file:msg.media,requestSize:262144,msgData:[entity,msg.id]});
      for await(const c of iter){
        chunks.push(c);got+=c.length;
        if(got>=PREFETCH_HEAD)break;
        if(!el.viewer.classList.contains('open'))break;
      }
      try{await iter.close();}catch(e){}
      if(chunks.length&&el.viewer.classList.contains('open')){
        viewerHeads.set(key,{chunks,got});
        while(viewerHeads.size>30)viewerHeads.delete(viewerHeads.keys().next().value);
      }
    }catch(e){}finally{viewerPrefetch.delete('h'+key);}
  })();
}
function prefetchAround(){
  if(!viewerList||!viewerEntity)return;
  for(let off=-1;off<=1;off++){
    if(off===0)continue;   // 当前项由主流程加载，避免重复下载抢带宽
    const d=viewerList[viewerIndex+off];if(!d)continue;
    const k=getMediaKey(viewerEntity,d,'full');
    if(mediaCache.has(k))continue;
    const i=mediaInfo(d);if(!i)continue;
    if(i.type==='image'){
      if(viewerPrefetch.has('i'+k))continue;
      viewerPrefetch.add('i'+k);
      client.downloadMedia(d).then(buf=>{
        if(buf&&buf.length)cacheFullMedia(k,URL.createObjectURL(new Blob([buf],{type:i.mime||'image/jpeg'})));
      }).catch(()=>{}).finally(()=>viewerPrefetch.delete('i'+k));
    }else if(i.type==='video'||i.type==='gif'){
      prefetchVideoHead(d,viewerEntity,k);
    }
  }
}
// 底部 5 个预览图：当前媒体居中第 3 位并加绿框，点击可直接跳转
function renderViewerThumbs(){
  const box=$('viewerThumbs');if(!box)return;
  box.innerHTML='';
  for(let off=-2;off<=2;off++){
    const idx=viewerIndex+off;
    const cell=document.createElement('div');
    cell.className='vt-cell';
    if(idx<0||idx>=viewerList.length){
      cell.classList.add('empty');box.appendChild(cell);continue;
    }
    if(off===0)cell.classList.add('active');
    const msg=viewerList[idx],info=mediaInfo(msg);
    const tk=getMediaKey(viewerEntity,msg,'t');
    if(mediaCache.has(tk))cell.style.backgroundImage=`url(${mediaCache.get(tk)})`;
    else if(info&&(info.type==='video'||info.type==='gif'||info.type==='image')){
      // 借用缩略图队列（视口优先、并发限流），避免与原图/视频抢带宽
      cell._thumbMsg=msg;cell._entity=viewerEntity;loadThumb(cell,msg);
    }
    if(info&&info.type==='video')cell.textContent='▶';
    else if(!info||info.type==='file'||info.type==='audio')cell.textContent='▤';
    cell.title='第 '+(idx+1)+' 个';
    cell.onclick=()=>{viewerIndex=idx;renderViewer();};
    box.appendChild(cell);
  }
}
let viewerToken=0;
let viewerMirror=null, viewerUserPaused=false, viewerLoadP=0;
function setViewerBars(load,play){
  const l=$('vvLoaded'),p=$('vvPlayed');
  if(l)l.style.width=(Math.max(0,Math.min(1,isFinite(load)?load:0))*100)+'%';
  if(p)p.style.width=(Math.max(0,Math.min(1,isFinite(play)?play:0))*100)+'%';
}
function viewerPlayedRatio(){
  const v=el.viewerVideo;const d=v.duration||0;
  return d&&isFinite(d)?Math.min(1,(v.currentTime||0)/d):0;
}
function viewerBufferedRatio(){
  const v=el.viewerVideo;try{
    const b=v.buffered,d=v.duration;
    if(!b||!b.length||!d||!isFinite(d))return 0;
    return Math.min(1,b.end(b.length-1)/d);
  }catch(e){return 0;}
}
function renderViewer(){
  const msg=viewerList[viewerIndex];if(!msg){closeViewer();return;}
  renderViewerThumbs();
  prefetchAround();                            // 每次切换立刻预取相邻缩略图/原图/视频头，左右切换更跟手
  const info=mediaInfo(msg);const key=getMediaKey(viewerEntity,msg,'full');
  playingFullKey=key;
  const myToken=++viewerToken;                 // 防抖：仅最新一次导航的下载生效，避免左右切换卡顿/串片
  // 彻底清理上一条：旧 blob/旧帧残留会让切换后看起来"没加载 / 显示破图"
  if(viewerMirror){viewerMirror.cleanup();viewerMirror=null;}
  viewerUserPaused=false;viewerLoadP=0;
  const videoCtl=$('viewerVideoCtl');if(videoCtl)videoCtl.classList.remove('show');
  el.viewerVideo.style.display='none';el.viewerMedia.style.display='none';el.viewerCap.textContent='';
  try{el.viewerVideo.pause();el.viewerVideo.removeAttribute('src');el.viewerVideo.poster='';el.viewerVideo.controls=false;el.viewerVideo.load();}catch(e){}
  try{el.viewerMedia.removeAttribute('src');}catch(e){}
  setViewerBars(0,0);
  const vt=$('vvTime');if(vt)vt.textContent='-0:00';
  async function safePlay(v){try{await v.play();}catch(e){
    if(e&&e.name==='NotAllowedError'){v.muted=true;try{await v.play();}catch(_){}}
    else if(e&&e.name!=='AbortError')console.warn('viewer play error',e);
  }}
  const setP=()=>{};

  if(info&&(info.type==='video'||info.type==='gif')){
    el.viewerVideo.style.display='block';
    el.viewerVideo.controls=false;             // 使用自定义控制条：播放/暂停+双色进度+倒计时+静音+全屏
    el.viewerVideo.muted=true;
    if(videoCtl)videoCtl.classList.add('show');
    // 海报：精确档位，避免字符串 'm' 缺失该档后退化下载整段原视频；与底部 5 格预览条共用缓存
    const tk=getMediaKey(viewerEntity,msg,'t');
    if(mediaCache.has(tk))el.viewerVideo.poster=mediaCache.get(tk);
    else{
      const size=pickThumbSizes(msg)[0];
      if(size)client.downloadMedia(msg,{thumb:size}).then(buf=>{
        if(buf&&buf.length&&myToken===viewerToken){
          const url=URL.createObjectURL(new Blob([buf],{type:'image/jpeg'}));
          cacheThumb(tk,url);el.viewerVideo.poster=url;
        }
      }).catch(()=>{});
    }
    if(mediaCache.has(key)){
      el.viewerVideo.src=mediaCache.get(key);
      setViewerBars(1,0);
      safePlay(el.viewerVideo);
      return;
    }
    el.viewerCap.textContent='缓冲中…';
    // 相邻预取已拿到头部字节：直接复用起播（零重复下载，左右切换秒开）
    const head=viewerHeads.get(key);
    const initialChunks=head&&head.chunks&&head.chunks.length?head.chunks:null;
    const mirror=makeStreamMirror(el.viewerVideo,{
      mime:(msg.video&&msg.video.mimeType)||(msg.document&&msg.document.mimeType)||'video/mp4',
      isUserPaused:()=>viewerUserPaused,
      onLoaded:()=>{if(myToken===viewerToken)el.viewerCap.textContent='';}
    });
    viewerMirror=mirror;
    if(initialChunks){mirror.setBuffer(initialChunks,head.got);mirror.ensure();}
    streamVideo(msg,viewerEntity,{
      headBytes:STREAM_HEAD,initialChunks,
      isStale:()=>{if(myToken!==viewerToken){try{el.viewerVideo.pause();}catch(e){}return true;}return false;},
      onProgress:(p)=>{
        if(myToken!==viewerToken)return;
        viewerLoadP=p;
        setViewerBars(p>0?p:viewerBufferedRatio(),viewerPlayedRatio());
        if(p>0.01)el.viewerCap.textContent='';
      },
      onTailChunk:(start,bytes)=>{
        if(myToken===viewerToken&&viewerMirror===mirror)mirror.setTail(start,bytes);
      },
      onBuffer:(c,g)=>{
        if(myToken!==viewerToken||viewerMirror!==mirror)return;
        mirror.setBuffer(c,g);
        mirror.ensure();       // 首片即起播；之后仅缓冲将尽时换源 → 边加载边播放
      },
      onFull:(blob)=>{
        if(myToken!==viewerToken||viewerMirror!==mirror)return;
        mirror.applyFull(blob,!viewerUserPaused,key);
        viewerLoadP=1;setViewerBars(1,viewerPlayedRatio());
        el.viewerCap.textContent='';
      },
      onError:()=>{if(myToken===viewerToken)el.viewerCap.textContent='❌ 加载失败';}
    });
  }else if(info&&info.type==='image'){
    el.viewerMedia.style.display='block';
    if(mediaCache.has(key)){el.viewerMedia.src=mediaCache.get(key);return;}
    client.downloadMedia(msg,{progressCallback:p=>{if(myToken===viewerToken)setP(p);}}).then(buf=>{if(myToken!==viewerToken)return;if(buf&&buf.length){const url=URL.createObjectURL(new Blob([buf],{type:'image/jpeg'}));cacheFullMedia(key,url);el.viewerMedia.src=url;}}).catch(()=>{if(myToken===viewerToken){el.viewerCap.textContent='❌ 加载失败';}});
  }else if(info&&info.type==='audio'){
    el.viewerVideo.style.display='block';el.viewerVideo.controls=false;el.viewerVideo.muted=true;
    if(videoCtl)videoCtl.classList.add('show');
    if(mediaCache.has(key)){el.viewerVideo.src=mediaCache.get(key);safePlay(el.viewerVideo);return;}
    setP(0);
    client.downloadMedia(msg,{progressCallback:p=>{if(myToken===viewerToken)setP(p);}}).then(buf=>{if(myToken!==viewerToken)return;if(buf&&buf.length){const url=URL.createObjectURL(new Blob([buf],{type:info.mime||'audio/mpeg'}));cacheFullMedia(key,url);el.viewerVideo.src=url;safePlay(el.viewerVideo);}}).catch(()=>{if(myToken===viewerToken){el.viewerCap.textContent='❌ 加载失败';}});
  }else{
    // 非音视频项：不显示 <img>（无 src 会显示破图/问号），只用文案提示
    el.viewerCap.textContent=(info?info.name:'文件')+'  ·  '+fmtSize(info?info.size:0);
  }
}
function closeViewer(){
  ++viewerToken;
  el.viewer.classList.remove('open');
  const videoCtl=$('viewerVideoCtl');if(videoCtl)videoCtl.classList.remove('show');
  if(viewerMirror){viewerMirror.cleanup();viewerMirror=null;}
  viewerUserPaused=false;
  try{el.viewerVideo.pause();el.viewerVideo.removeAttribute('src');el.viewerVideo.load();}catch(e){}
  try{el.viewerMedia.removeAttribute('src');}catch(e){}
}
// 全屏查看器自定义视频控制条：播放/暂停 + 蓝加载/绿播放合并进度 + 倒计时 + 静音 + 全屏播放
(function bindViewerVideoCtl(){
  const v=el.viewerVideo;
  const playBtn=$('vvPlay'),icon=$('vvPlayIcon'),muteBtn=$('vvMute'),fullBtn=$('vvFull');
  const track=$('vvTrack'),loaded=$('vvLoaded'),played=$('vvPlayed'),time=$('vvTime');
  if(!playBtn||!track||!v)return;
  const D_PLAY='M8 5v14l11-7z',D_PAUSE='M7 5h4v14H7zM13 5h4v14h-4z',D_REPLAY='M12 5V1L7 6l5 5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z';
  const setIcon=()=>{if(icon)icon.setAttribute('d',v.paused?(v.ended?D_REPLAY:D_PLAY):D_PAUSE);};
  v.addEventListener('play',setIcon);
  v.addEventListener('pause',setIcon);
  v.addEventListener('ended',setIcon);
  v.addEventListener('timeupdate',()=>{
    const d=v.duration||0,c=v.currentTime||0;
    if(played)played.style.width=((d&&isFinite(d)?Math.min(1,c/d):0)*100)+'%';
    if(time)time.textContent='-'+fmtClock(Math.max(0,(d&&isFinite(d)?d:0)-c));
    if(loaded){
      const r=viewerLoadP>0?viewerLoadP:viewerBufferedRatio();
      loaded.style.width=(r*100)+'%';
    }
    if(viewerMirror)viewerMirror.ensure();   // 缓冲快耗尽时自动换更大的前缀源
  });
  v.addEventListener('loadedmetadata',()=>{
    const d=v.duration||0;if(d&&isFinite(d)&&time)time.textContent='-'+fmtClock(d);
  });
  playBtn.onclick=(e)=>{
    e.stopPropagation();
    const stalled=!v.paused&&v.readyState<3;
    if(v.paused||v.ended||stalled){
      viewerUserPaused=false;
      if(v.ended)try{v.currentTime=0;}catch(_){}
      else if(v.readyState===0&&viewerMirror&&!viewerMirror.mse)viewerMirror.ensure(true);
      v.play().catch(()=>{});
    }else{
      viewerUserPaused=true;v.pause();
    }
  };
  // 静音按钮：图标（斜杠）与 class 必须跟随真实静音状态（含代码里初始化的 muted=true）
  const syncMute=()=>{if(!muteBtn)return;muteBtn.classList.toggle('muted',!!v.muted);muteBtn.title=v.muted?'取消静音':'静音';};
  v.addEventListener('volumechange',syncMute);
  if(muteBtn)muteBtn.onclick=(e)=>{e.stopPropagation();v.muted=!v.muted;syncMute();};
  if(fullBtn)fullBtn.onclick=(e)=>{
    e.stopPropagation();
    try{
      if(document.fullscreenElement)document.exitFullscreen();
      else if(el.viewer.requestFullscreen)el.viewer.requestFullscreen();
      else if(v.webkitEnterFullscreen)v.webkitEnterFullscreen();   // iOS Safari 兜底
    }catch(_){}
  };
  // 进度条拖动跳转：完整源与当前前缀源都可 seek，跳过后若缓冲不足 mirror 会自动补
  let dragging=false;
  const seekAt=(clientX)=>{
    const r=track.getBoundingClientRect();if(!r.width)return;
    const ratio=Math.max(0,Math.min(1,(clientX-r.left)/r.width));
    const d=v.duration||0;
    if(played)played.style.width=(ratio*100)+'%';
    if(time&&d&&isFinite(d))time.textContent='-'+fmtClock(Math.max(0,d-ratio*d));
    if(d&&isFinite(d)){try{v.currentTime=ratio*d;}catch(_){}}
  };
  track.addEventListener('pointerdown',e=>{dragging=true;try{track.setPointerCapture(e.pointerId);}catch(_){}seekAt(e.clientX);e.stopPropagation();});
  track.addEventListener('pointermove',e=>{if(dragging){seekAt(e.clientX);e.stopPropagation();}});
  track.addEventListener('pointerup',e=>{dragging=false;e.stopPropagation();});
  track.addEventListener('pointercancel',()=>{dragging=false;});
})();
el.viewerClose.onclick=closeViewer;
el.viewerPrev.onclick=()=>{if(viewerIndex>0){viewerIndex--;renderViewer();}};
el.viewerNext.onclick=()=>{if(viewerIndex<viewerList.length-1){viewerIndex++;renderViewer();}};
el.viewerDownload.onclick=()=>{if(viewerList&&viewerList[viewerIndex])downloadMedia(viewerList[viewerIndex],null,viewerEntity);};
el.viewerShare.onclick=()=>{if(viewerList&&viewerList[viewerIndex])shareMedia(viewerList[viewerIndex]);};
let touchX=null;
el.viewer.addEventListener('touchstart',e=>touchX=e.touches[0].clientX);
el.viewer.addEventListener('touchend',e=>{if(touchX===null)return;const dx=e.changedTouches[0].clientX-touchX;if(dx>60&&viewerIndex>0){viewerIndex--;renderViewer();}else if(dx<-60&&viewerIndex<viewerList.length-1){viewerIndex++;renderViewer();}touchX=null;});
document.addEventListener('keydown',e=>{if(!el.viewer.classList.contains('open'))return;if(e.key==='ArrowLeft'&&viewerIndex>0){viewerIndex--;renderViewer();}if(e.key==='ArrowRight'&&viewerIndex<viewerList.length-1){viewerIndex++;renderViewer();}if(e.key==='Escape')closeViewer();});

// ===== 媒体浏览器（全部视频/图片）=====
el.mediaBrowserClose.onclick=()=>el.mediaBrowser.classList.remove('open');
async function openMediaBrowser(type){
  if(!currentEntity)return;
  currentMediaBrowserType=type;
  el.mediaBrowserTitle.textContent=(type==='video'?'全部视频':type==='image'?'全部图片':type==='gif'?'全部GIF':type==='audio'?'全部音频':'全部文件');
  el.mediaBrowserGrid.className='list-mode';
  el.mediaBrowserGrid.innerHTML='<div class="loading-spinner"></div>';
  el.mediaBrowser.classList.add('open');
  try{
    // 分页抓取，避免最近 100 条里没图片/视频就显示为空
    const list=[];
    let offsetId=null,total=0;
    const MAX_TOTAL=500,TARGET=30;
    while(total<MAX_TOTAL && list.length<TARGET){
      const opts={limit:100};if(offsetId)opts.offsetId=offsetId;
      const msgs=await client.getMessages(currentEntity,opts);
      if(!msgs||!msgs.length)break;
      total+=msgs.length;
      for(const m of msgs){
        const i=mediaInfo(m);if(!i)continue;
        if(type==='video'&&i.type!=='video')continue;
        if(type==='image'&&i.type!=='image'&&i.type!=='gif')continue;
        if(type==='gif'&&i.type!=='gif')continue;
        if(type==='audio'&&i.type!=='audio')continue;
        if(type==='file'&&i.type!=='file')continue;
        list.push(m);
      }
      offsetId=msgs[msgs.length-1].id;
      if(msgs.length<100)break;  // 已到底
    }
    el.mediaBrowserGrid.innerHTML='';
    if(!list.length){el.mediaBrowserGrid.innerHTML='<div class="empty-hint">暂无</div>';return;}
    list.forEach((msg,i)=>{
      const info=mediaInfo(msg);
      const row=document.createElement('div');row.className='nk-row';
      const th=document.createElement('div');th.className='nk-thumb sm';
      if(info.type==='video')th.classList.add('play');else if(info.type!=='image'&&info.type!=='gif')th.innerHTML=ICONS.file;
      th._thumbMsg=msg;th._cacheKey='mb:'+msg.id;th._entity=currentEntity;
      const meta=document.createElement('div');meta.className='nk-meta';
      meta.innerHTML=`<div class="nk-name">${escapeHtml(info.name)}</div><div class="nk-sub">${info.type} · ${fmtSize(info.size)}</div>`;
      row.append(th,meta);row.onclick=()=>{el.mediaBrowser.classList.remove('open');openViewer(list,i,'browser',currentEntity);};
      el.mediaBrowserGrid.appendChild(row);
      if(th._thumbMsg)loadThumb(th,msg);
    });
  }catch(e){el.mediaBrowserGrid.innerHTML='<div class="empty-hint">加载失败</div>';}
}

// ===== 右侧详情 + 媒体统计 =====
async function loadDetails(entity){
  el.detailsPlaceholder.style.display='none';el.detailsContent.classList.add('show');
  el.dName.textContent=chatName(entity);
  el.dSub.textContent=entity.className==='User'?(entity.username?('@'+entity.username):(entity.phone||'')):(isBroadcast(entity)?'频道':'群组');
  await loadAvatarInto(el.dAvatar,entity);
  el.dAbout.textContent='加载中…';el.dStat.innerHTML='';
  let members=0;
  try{
    let about='';
    if(entity.className==='User'){const r=await client.invoke(new Api.users.GetFullUser({id:await client.getInputEntity(entity)}));about=r.fullUser.about||'';}
    else{const r=await client.invoke(new Api.channels.GetFullChannel({channel:await client.getInputEntity(entity)}));about=r.fullChat.about||'';members=r.fullChat.participantsCount||0;}
    el.dAbout.textContent=about||'暂无简介';
  }catch(e){el.dAbout.textContent='';}
  loadMediaStats(entity,false,members);
}
let mediaStatsState={video:{c:0,s:0},image:{c:0,s:0},gif:{c:0,s:0},audio:{c:0,s:0},file:{c:0,s:0},link:0,total:0,lastId:null,loading:false,entity:null,members:0};
async function loadMediaStats(entity,loadMore=false,members=0){
  if(!loadMore){
    mediaStatsState={video:{c:0,s:0},image:{c:0,s:0},gif:{c:0,s:0},audio:{c:0,s:0},file:{c:0,s:0},link:0,total:0,lastId:null,loading:false,entity,members,done:false};
    el.dStat.innerHTML='<div class="stat-row"><div class="stat-label">'+ICONS.refresh+'<span>正在统计…</span></div><div class="stat-val">—</div></div>';
    el.dStatMore.innerHTML='';el.dStatMore.style.display='none';
  }
  if(mediaStatsState.loading||mediaStatsState.total>=2000||mediaStatsState.done)return;
  mediaStatsState.loading=true;
  try{
    const opts={limit:100};if(mediaStatsState.lastId)opts.offsetId=mediaStatsState.lastId;
    const msgs=await client.getMessages(entity,opts);
    if(!msgs||!msgs.length){mediaStatsState.done=true;renderMediaStats(true);mediaStatsState.loading=false;return;}
    for(const m of msgs){
      const i=mediaInfo(m);
      if(i){mediaStatsState.total++;const st=mediaStatsState[i.type];if(st){st.c++;st.s+=i.size||0;}}
      if(m.message&&/https?:\/\//.test(m.message))mediaStatsState.link++;
    }
    mediaStatsState.lastId=msgs[msgs.length-1].id;
    renderMediaStats(false);
    // 自动继续统计，直到 2000 条、已到底或用户停止
    if(mediaStatsState.total<2000&&msgs.length>=100){setTimeout(()=>loadMediaStats(entity,true),30);}
    else{mediaStatsState.done=true;renderMediaStats(true);}
  }catch(e){
    el.dStatMore.innerHTML=`<span class="stat-sub" style="color:var(--tg-danger);">统计出错：${escapeHtml(e.message||e)}</span>`;
    el.dStatMore.style.display='block';
  }
  mediaStatsState.loading=false;
}
function renderMediaStats(done){
  const s=mediaStatsState;
  const rows=[
    ...(s.members?[{k:'members',l:'成员',icon:ICONS.users,clickable:false}]:[]),
    {k:'video',l:'视频',icon:ICONS.video,clickable:true},
    {k:'image',l:'图片',icon:ICONS.image,clickable:true},
    {k:'audio',l:'音频',icon:ICONS.audio,clickable:true},
    {k:'file',l:'文件',icon:ICONS.file,clickable:true},
    {k:'link',l:'链接',icon:ICONS.link,clickable:false},
  ];
  el.dStat.innerHTML=rows.map(r=>{
    let val,size='';
    if(r.k==='members'){val=s.members;}
    else if(r.k==='link'){val=s.link;}
    else{val=s[r.k].c;size=fmtSize(s[r.k].s);}
    const cls=r.clickable?'stat-row clickable':'stat-row';
    const data=r.clickable?`data-t="${r.k}"`:'',
          sizeHtml=size?`<div class="stat-sub">${size}</div>`:'';
    return `<div class="${cls}" ${data}><div class="stat-label">${r.icon}<span>${r.l}</span></div><div style="text-align:right;"><div class="stat-val">${val}</div>${sizeHtml}</div></div>`;
  }).join('');
  el.dStat.querySelectorAll('.clickable').forEach(d=>d.onclick=()=>openMediaBrowser(d.dataset.t));
  if(done||s.total>=2000){
    el.dStatMore.innerHTML=`<span class="stat-sub">已统计 ${s.total} 条消息${s.total>=2000?'（已达上限）':''}</span>`;
    el.dStatMore.style.display='block';
  }else{
    el.dStatMore.innerHTML=`<span class="stat-sub">已统计 ${s.total} 条… <button id="btnLoadMoreStats" style="color:var(--tg-blue);font-weight:600;">立即继续</button></span>`;
    el.dStatMore.style.display='block';
    const btn=$('btnLoadMoreStats');if(btn)btn.onclick=()=>loadMediaStats(mediaStatsState.entity,true);
  }
}

// ===== 聊天菜单：加入 / 退出 / 删除 / 详情 =====
el.btnChatMenu.onclick=(ev)=>{
  if(!currentEntity)return;const m=el.chatMenu;m.innerHTML='';
  if(isGroup(currentEntity)){
    if(isBroadcast(currentEntity)){const b=document.createElement('button');b.textContent=currentEntity.left?'加入频道':'退出频道';b.onclick=()=>{currentEntity.left?joinChannel(currentEntity):leaveChannel(currentEntity);hideMenu();};m.appendChild(b);}
    else{const b=document.createElement('button');b.textContent='退出群组';b.className='danger';b.onclick=()=>{leaveChannel(currentEntity);hideMenu();};m.appendChild(b);}
  }else{const b=document.createElement('button');b.textContent='删除对话';b.className='danger';b.onclick=()=>{deleteChat(currentEntity);hideMenu();};m.appendChild(b);}
  const b2=document.createElement('button');b2.textContent='查看详情';b2.onclick=()=>{hideMenu();openDetailsMobile();};m.appendChild(b2);
  const r=ev.target.getBoundingClientRect();m.style.top=(r.bottom+6)+'px';m.style.left=(r.left-160)+'px';m.classList.add('open');
};
function openDetailsMobile(){el.details.classList.add('mobile-open');loadDetails(currentEntity);}
function hideMenu(){el.chatMenu.classList.remove('open');}
document.addEventListener('click',e=>{if(!e.target.closest('#btnChatMenu')&&!e.target.closest('#chatMenu'))hideMenu();});
async function joinChannel(entity){try{await client.invoke(new Api.channels.JoinChannel({channel:await client.getInputEntity(entity)}));toast('已加入');loadDialogs();}catch(e){toast('加入失败：'+e.message);}}
async function leaveChannel(entity){if(!confirm('确定退出？'))return;try{await client.invoke(new Api.channels.LeaveChannel({channel:await client.getInputEntity(entity)}));toast('已退出');backToSidebar();loadDialogs();}catch(e){toast('退出失败：'+e.message);}}
async function deleteChat(entity){if(!confirm('确定删除该对话？'))return;try{await client.invoke(new Api.messages.DeleteHistory({peer:await client.getInputEntity(entity),maxId:0}));toast('已删除');backToSidebar();loadDialogs();}catch(e){toast('删除失败：'+e.message);}}

// ===== 设置面板（左侧）=====
el.btnMenu.onclick=()=>el.settings.classList.add('open');
el.btnSettingsClose.onclick=()=>el.settings.classList.remove('open');
el.segAccent.querySelectorAll('button').forEach(b=>b.onclick=()=>{sSet('tg_accent',b.dataset.v);applyTheme();});
const chkDark=document.getElementById('chkDark');
if(chkDark)chkDark.onchange=()=>{sSet('tg_theme',chkDark.checked?'dark':'light');applyTheme();};
const chkAutoOpen=document.getElementById('chkAutoOpen');
if(chkAutoOpen){ chkAutoOpen.checked=(sGet('tg_autoopen')==='1'); chkAutoOpen.onchange=()=>sSet('tg_autoopen',chkAutoOpen.checked?'1':'0'); }
// 外观分组：默认折叠，点击标题展开/收起
(function bindAppearanceFold(){
  const title=document.getElementById('secAppearance'), body=document.getElementById('appearanceBody');
  if(!title||!body)return;
  title.onclick=()=>{
    const collapsed=body.classList.toggle('collapsed');
    title.classList.toggle('open',!collapsed);
  };
})();
// 账号头部已移入 panel-body 内随内容滚动，无需固定/紧凑化
document.querySelectorAll('.bg-swatch').forEach(s=>s.onclick=()=>{sSet('tg_chat_bg',JSON.stringify({type:'color',value:s.dataset.bg}));applyChatBg();});
el.btnBgImage.onclick=()=>el.bgFileInput.click();
el.bgFileInput.onchange=async(e)=>{const f=e.target.files[0];if(!f)return;const url=await new Promise(r=>{const fr=new FileReader();fr.onload=()=>r(fr.result);fr.readAsDataURL(f);});sSet('tg_chat_bg',JSON.stringify({type:'image',value:url}));applyChatBg();e.target.value='';};
el.btnBgReset.onclick=()=>{sDel('tg_chat_bg');applyChatBg();};
const btnErrClear=document.getElementById('btnErrClear');
if(btnErrClear)btnErrClear.onclick=()=>{const l=document.getElementById('errReportList');if(l)l.innerHTML='';window.__errLog=[];const b=document.getElementById('errBadge');if(b)b.style.display='none';};
const btnErrCopy=document.getElementById('btnErrCopy');
if(btnErrCopy)btnErrCopy.onclick=async()=>{
  const logs=(window.__errLog||[]);
  const cfg=window.__CFG||{};
  let text='[构建] '+BUILD+' · '+BUILD_TIME
    +'\n[代理] '+(PROXY_DOMAIN||'未设置')
    +'\n[导出时间] '+new Date().toLocaleString()
    +'\n[UA] '+navigator.userAgent+'\n';
  if(!logs.length)text+='\n（暂无错误记录）';
  logs.forEach((l,i)=>{text+='\n['+(i+1)+'] '+l.ts+' '+l.title+'\n'+(l.detail||'')+'\n';});
  const ok=await copyText(text);
  toast(ok?('已复制 '+(logs.length?logs.length+' 条错误日志':'当前状态')):'复制失败，请长按日志手动复制');
};
el.btnLogout.onclick=(e)=>{if(e&&e.stopPropagation)e.stopPropagation();if(confirm('退出登录将清除本地登录态')){sDel('tg_session');sDel('tg_self');location.reload();}};

// ===== 网盘（全屏）=====
function fillNetdiskSelect(){
  const saved=sGet('tg_netdisk')||'';
  el.netdiskSelect.innerHTML='<option value="">— 请选择频道 —</option>';
  for(const d of currentDialogs){if(d.entity.className==='Channel'){const o=document.createElement('option');o.value=String(d.id);o.textContent=chatName(d.entity);el.netdiskSelect.appendChild(o);}}
  if(saved)el.netdiskSelect.value=saved;
}
el.btnEnterNetdisk.onclick=()=>{
  let id=el.netdiskSelect.value||sGet('tg_netdisk');
  if(!id){toast('请先在上方选择网盘频道');return;}
  const ent=currentDialogs.find(d=>String(d.id)===id)?.entity;if(!ent){toast('未找到该频道');return;}
  netdiskChannel=ent;sSet('tg_netdisk',id);
  el.settings.classList.remove('open');
  el.netdisk.classList.add('open');
  loadNetdisk(el.netdiskTabs.querySelector('.sel').dataset.cat);
};
el.btnNetdiskMenu.onclick=()=>{el.netdisk.classList.remove('open');el.settings.classList.add('open');};
el.netdiskTabs.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;el.netdiskTabs.querySelectorAll('button').forEach(x=>x.classList.remove('sel'));b.classList.add('sel');loadNetdisk(b.dataset.cat);});
$('netdiskSearchInput').addEventListener('input',()=>renderNetdisk(currentNetdiskCat));
async function loadNetdisk(cat){
  if(!netdiskChannel)return;
  currentNetdiskCat=cat;
  el.netdiskGrid.innerHTML='<div class="loading-spinner"></div>';
  try{
    // 分页拉全量历史（此前只取 100 条导致网盘显示不全）
    const all=[];let offsetId=0;
    for(let guard=0;guard<20;guard++){           // 上限 2000 条，防卡死
      const opts={limit:100};if(offsetId)opts.offsetId=offsetId;
      const msgs=await client.getMessages(netdiskChannel,opts);
      if(!msgs||!msgs.length)break;
      all.push(...msgs);
      if(msgs.length<100)break;
      offsetId=msgs[msgs.length-1].id;
    }
    netdiskMediaList=all.filter(m=>mediaInfo(m)).sort((a,b)=>(b.date||0)-(a.date||0)); // 网盘：从新到旧
    renderNetdisk(cat);
  }
  catch(e){el.netdiskGrid.innerHTML='<div class="empty-hint">加载失败：'+e.message+'</div>';}
}
// 网盘卡片类型短码：pic / vid / txt / doc / aud / zip / app / file
function mediaShortType(info){
  if(!info)return 'file';
  if(info.type==='video')return 'vid';
  if(info.type==='image'||info.type==='gif')return 'pic';
  if(info.type==='audio')return 'aud';
  const ext=(info.name||'').split('.').pop().toLowerCase();
  if(['txt','md','csv','json','log','ini','xml','yaml','yml'].includes(ext))return 'txt';
  if(['pdf','doc','docx','xls','xlsx','ppt','pptx','epub','pages','numbers','key'].includes(ext))return 'doc';
  if(['zip','rar','7z','tar','gz','bz2','xz','iso'].includes(ext))return 'zip';
  if(['apk','xapk','ipa','exe','dmg','deb','rpm','msi','app'].includes(ext))return 'app';
  return 'file';
}
function getNetdiskFiltered(cat){
  const q=($('netdiskSearchInput').value||'').trim().toLowerCase();
  let list=cat==='all'?netdiskMediaList:netdiskMediaList.filter(m=>netdiskCategory(m)===cat);
  if(q)list=list.filter(m=>displayName(m).toLowerCase().includes(q));
  return list;
}
// 长按：贴近卡片的操作气泡（带遮罩与不透明背景，完整显示不被顶栏/屏幕裁切）
let nkPopDown=null;
function closeNkPop(){
  const p=$('nkPop'),mask=$('nkPopMask');
  if(p)p.classList.remove('open');
  if(mask)mask.classList.remove('open');
  if(nkPopDown){document.removeEventListener('pointerdown',nkPopDown,true);nkPopDown=null;}
}
function showNkSheet(msg,anchor,actions){
  const p=$('nkPop'),mask=$('nkPopMask'); if(!p)return;
  closeNkPop();
  p.innerHTML='';
  const acts=actions||[['下载',()=>downloadMedia(msg,displayName(msg),netdiskChannel),false],
                       ['重命名',()=>renameItem(msg),false],
                       ['分享',()=>shareMedia(msg,displayName(msg)),false],
                       ['删除',()=>deleteNetdiskItem(msg),true]];
  acts.forEach(([label,fn,danger])=>{
    const b=document.createElement('button');b.textContent=label;if(danger)b.className='danger';
    b.onclick=(ev)=>{ev.stopPropagation();closeNkPop();fn();};
    p.appendChild(b);
  });
  p.classList.add('open');if(mask)mask.classList.add('open');
  // 定位：优先显示在卡片上方（避开顶部栏），否则下方；强制完整落在视口内
  const card=anchor&&anchor.closest?anchor.closest('.nk-card,.msg'):null;
  const r=(card||anchor||{left:innerWidth/2,top:innerHeight/2,right:innerWidth/2,bottom:innerHeight/2,width:0,height:0}).getBoundingClientRect();
  const w=p.offsetWidth||148,h=p.offsetHeight||160;
  let top=Math.round(r.top-h-10);
  if(top<60)top=Math.round(r.bottom+10);
  if(top+h>innerHeight-10)top=Math.round(r.top-h-10);
  if(top<10||top+h>innerHeight-10)top=Math.max(10,Math.min(Math.round((innerHeight-h)/2),innerHeight-h-10));
  const left=Math.max(8,Math.min(Math.round(r.left+r.width/2-w/2),innerWidth-w-8));
  p.style.left=left+'px';p.style.top=top+'px';
  // 点遮罩或空白处关闭（capture，避免被卡片点击拦截）
  nkPopDown=(ev)=>{if(ev.target.closest('#nkPop'))return;closeNkPop();};
  document.addEventListener('pointerdown',nkPopDown,true);
}
// 统一长按手势：600ms 且位移不超过 8px 才唤醒；单击、滑动、触摸产生的 contextmenu 均不误触发
function bindCardLongPress(card,msg,actions){
  let timer=null,sx=0,sy=0,active=false;
  const clear=()=>{active=false;if(timer){clearTimeout(timer);timer=null;}};
  card._longPressed=false;
  card.addEventListener('pointerdown',e=>{
    if(e.pointerType==='mouse'&&e.button!==0)return;
    closeNkPop();
    card._longPressed=false;active=true;sx=e.clientX;sy=e.clientY;
    timer=setTimeout(()=>{
      timer=null;active=false;
      if(!card.isConnected)return;
      card._longPressed=true;
      try{navigator.vibrate&&navigator.vibrate(12);}catch(_){}
      showNkSheet(msg,card,actions);
    },600);
  });
  card.addEventListener('pointermove',e=>{if(active&&(Math.abs(e.clientX-sx)>8||Math.abs(e.clientY-sy)>8))clear();});
  card.addEventListener('pointerup',clear);
  card.addEventListener('pointercancel',clear);
  card.addEventListener('pointerleave',clear);
  // 仅桌面鼠标右键可呼出；触摸长按的 contextmenu 忽略，避免与 600ms 长按重复/单击误触
  card.addEventListener('contextmenu',e=>{
    e.preventDefault();
    const fromTouch=e.sourceCapabilities&&e.sourceCapabilities.firesTouchEvents;
    if(!fromTouch){card._longPressed=true;showNkSheet(msg,card,actions);}
  });
}
// 对话卡片长按菜单（触屏端替代 hover 工具条）
(function bindMessagesLongPress(){
  let timer=null,sx=0,sy=0,target=null;
  const clear=()=>{if(timer){clearTimeout(timer);timer=null;}target=null;};
  el.messages.addEventListener('pointerdown',e=>{
    if(e.pointerType==='mouse'&&e.button!==0)return;
    closeNkPop();
    const b=e.target.closest('.msg');if(!b)return;
    target=b;sx=e.clientX;sy=e.clientY;
    timer=setTimeout(async()=>{
      timer=null;const bubble=target;target=null;
      if(!bubble||!bubble.isConnected)return;
      const id=parseInt(bubble.dataset.id);
      const msg=currentMediaList.find(m=>m.id===id)||await findMsg(id);
      if(!msg)return;
      bubble._longPressed=true;
      try{navigator.vibrate&&navigator.vibrate(12);}catch(_){}
      const acts=[['查看',()=>{const idx=currentMediaList.findIndex(m=>m.id===id);if(idx>=0)openViewer(currentMediaList,idx,'chat',currentEntity);},false],
                  ['下载',()=>downloadMedia(msg),false],
                  ['分享',()=>shareMedia(msg),false],
                  ['回复',()=>{el.msgInput.value='回复 #'+id+' ';el.msgInput.focus();},false],
                  ['删除',()=>deleteMessage(id),true]];
      showNkSheet(msg,bubble,acts);
    },600);
  });
  el.messages.addEventListener('pointermove',e=>{if(timer&&(Math.abs(e.clientX-sx)>8||Math.abs(e.clientY-sy)>8))clear();});
  el.messages.addEventListener('pointerup',clear);
  el.messages.addEventListener('pointercancel',clear);
  el.messages.addEventListener('scroll',()=>{clear();closeNkPop();},{passive:true});
})();
function observeNkThumb(node,msg){
  if(!('IntersectionObserver'in window)){loadThumb(node,msg);return;}
  if(!nkThumbObserver){
    nkThumbObserver=new IntersectionObserver(entries=>{
      for(const en of entries){
        if(en.isIntersecting){
          const t=en.target;nkThumbObserver.unobserve(t);
          loadThumb(t,t._thumbMsg);
        }
      }
    },{root:el.netdiskGrid,rootMargin:'800px 0px'});
  }
  nkThumbObserver.observe(node);
}
function netdiskOpenItem(msg){
  const info=mediaInfo(msg);
  if(info&&(info.type==='image'||info.type==='video'||info.type==='gif')){
    const ni=netdiskNvMap.get(msg.id);
    if(ni!=null)openNetdiskViewer(ni);
  }else{
    openViewer([msg],0,'netdisk',netdiskChannel);   // 非图片/视频：全屏文件预览（含下载/分享）
  }
}
function appendNkGridCards(list,start,end){
  const frag=document.createDocumentFragment();
  for(let i=start;i<end&&i<list.length;i++){
    const msg=list[i],info=mediaInfo(msg);
    const card=document.createElement('div');card.className='nk-card';
    const th=document.createElement('div');th.className='nk-card-thumb'+(info.type==='video'?' video':'');
    th._thumbMsg=msg;th._cacheKey=netdiskChannel.id+':'+msg.id;th._entity=netdiskChannel;
    const meta=document.createElement('div');meta.className='nk-card-meta';
    meta.innerHTML=`<span class="nk-card-type">${mediaShortType(info)}</span><span class="nk-card-size">${fmtSize(info.size)}</span>`;
    card.append(th,meta);
    bindCardLongPress(card,msg);
    card.onclick=()=>{
      closeNkPop();
      if(card._longPressed){card._longPressed=false;return;}
      netdiskOpenItem(msg);
    };
    frag.appendChild(card);
    observeNkThumb(th,msg);
  }
  el.netdiskGrid.appendChild(frag);
}
function renderNetdisk(cat){
  closeNkPop();
  resetThumbBackoff();   // 重新进入/切换网盘分类：重置失败冷却，避免整页灰块
  if(nkThumbObserver)nkThumbObserver.disconnect();
  const q=($('netdiskSearchInput').value||'').trim().toLowerCase();
  const list=getNetdiskFiltered(cat);
  netdiskRenderedList=list;
  netdiskNvMap=new Map(nvFilteredMedia().map((m,i)=>[m.id,i]));
  el.netdiskGrid.innerHTML='';
  el.netdiskGrid.className='grid-mode';
  if(!list.length){el.netdiskGrid.innerHTML='<div class="empty-hint">'+(q?'未找到匹配的文件':'暂无文件')+'</div>';return;}
  // 仅九宫格；不显示日期分隔。首批 60 张，滚动时继续追加
  nvRenderLimit=Math.min(list.length,36);
  appendNkGridCards(list,0,nvRenderLimit);
}
// 滚动分批加载（九宫格）
el.netdiskGrid.addEventListener('scroll',()=>{
  closeNkPop();
  if(nvRenderLimit>=netdiskRenderedList.length)return;
  const g=el.netdiskGrid;
  if(g.scrollTop+g.clientHeight>=g.scrollHeight-600){
    const from=nvRenderLimit;nvRenderLimit=Math.min(netdiskRenderedList.length,from+36);
    appendNkGridCards(netdiskRenderedList,from,nvRenderLimit);
  }
});
// 重命名 = 编辑消息 caption（Telegram 无法直接改文件底层文件名，caption 即显示名/下载名）
async function renameItem(msg){
  const cur=displayName(msg);
  const nn=prompt('重命名（将作为显示名与下载名）：',cur);
  if(nn==null)return; const name=nn.trim(); if(!name)return;
  try{ await client.editMessage(netdiskChannel,{message:msg.id,text:name}); msg.message=name; toast('已重命名'); renderNetdisk(currentNetdiskCat); }
  catch(e){ toast('重命名失败：'+e.message); }
}
async function deleteNetdiskItem(msg){
  if(!confirm('确定删除「'+displayName(msg)+'」？'))return;
  try{ await client.deleteMessages(netdiskChannel,[msg.id],{revoke:true});
    netdiskMediaList=netdiskMediaList.filter(m=>m.id!==msg.id);
    renderNetdisk(currentNetdiskCat); toast('已删除'); }
  catch(e){ toast('删除失败：'+e.message); }
}
el.btnNetdiskUpload.onclick=()=>el.netdiskFileInput.click();
el.netdiskFileInput.addEventListener('change',async(e)=>{
  if(!netdiskChannel)return;
  for(const f of e.target.files){
    await uploadFileWithProgress(f,netdiskChannel);   // 与聊天同款：进度圆环 + 取消按钮
  }
  e.target.value='';loadNetdisk(el.netdiskTabs.querySelector('.sel').dataset.cat);
});

// ===== 实时消息 =====
async function onNewMessage(event){
  const msg=event.message;if(!msg||!msg.message&&!msg.media)return;
  const inThisChat=currentEntity&&msg.chat&&msg.chat.id===currentEntity.id;
  if(inThisChat){
    // 重复推送或服务端补齐的旧消息：id 不大于本地最新消息时直接忽略，避免重复渲染与误报角标
    const maxKnown=currentMediaList.length?currentMediaList[currentMediaList.length-1].id:0;
    if(msg.id<=maxKnown)return;
    const wasBottom=isAtBottom();const myNav=chatNavToken;
    await appendMessage(msg,false);flushAlbum(false);
    if(myNav!==chatNavToken||!currentEntity||currentEntity.id!==msg.chat.id)return;   // 渲染期间已切走
    if(wasBottom)el.messages.scrollTop=el.messages.scrollHeight; else newMsgCount++;
    refreshScrollBtn();
  }else{
    // 收到其它对话的新消息 → 主页该对话未读角标 +1
    const d=msg.chat&&currentDialogs.find(x=>String(x.id)===String(msg.chat.id));
    if(d){d.unread=(d.unread||0)+1;const row=el.dialogs.querySelector('.dialog[data-id="'+msg.chat.id+'"]');if(row){let ub=row.querySelector('.unread-badge');if(!ub){ub=document.createElement('div');ub.className='unread-badge';const rt=row.querySelector('.right');const tm=rt&&rt.querySelector('.time');if(tm)rt.insertBefore(ub,tm);else if(rt)rt.appendChild(ub);}ub.textContent=d.unread>99?'99+':String(d.unread);}}
  }
  if(netdiskChannel&&msg.chat&&msg.chat.id===netdiskChannel.id){if(mediaInfo(msg)){netdiskMediaList.unshift(msg);renderNetdisk(el.netdiskTabs.querySelector('.sel').dataset.cat);}}
}

// ===== 移动端：详情关闭按钮 / 额外样式 =====
function setupDetailsClose(){
  const head=document.createElement('div');head.className='panel-head';head.style.cssText='display:none;';
  head.innerHTML=`<button class="icon-btn" id="detailsBack"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg></button> 详情`;
  el.details.insertBefore(head,el.details.firstChild);
  $('detailsBack').onclick=()=>el.details.classList.remove('mobile-open');
}
function injectMobileCss(){
  const s=document.createElement('style');
  s.textContent=`@media(max-width:768px){#details.mobile-open{display:flex !important;}#details.mobile-open .panel-head{display:flex !important;}#details .panel-head{background:var(--tg-panel);border-bottom:1px solid var(--tg-border);}}`;
  document.head.appendChild(s);
}

// ===== 返回（移动端）=====
function backToSidebar(){++chatNavToken;saveChatSnapshot();currentEntity=null;document.body.classList.remove('chat-open');el.chatHeader.style.display='none';el.composer.style.display='none';el.messages.innerHTML='<div class="empty-hint">选择左侧对话开始聊天</div>';el.detailsContent.classList.remove('show');el.detailsPlaceholder.style.display='flex';el.details.classList.remove('mobile-open');}
el.btnBack.onclick=backToSidebar;

// ===== 主界面滑动/系统返回拦截：避免手机左右滑动手势误退出（弹窗确认/取消）=====
function showExitConfirm(){
  const box=document.getElementById('exitConfirm');if(!box)return;
  box.classList.add('open');
  const ok=box.querySelector('.ec-ok');const cancel=box.querySelector('.ec-cancel');
  function cleanup(){ok.removeEventListener('click',onOk);cancel.removeEventListener('click',onCancel);}
  function onOk(){box.classList.remove('open');cleanup();try{window.close();}catch(e){}toast('已取消退出（浏览器需手动关闭标签页）');}
  function onCancel(){box.classList.remove('open');cleanup();}
  ok.addEventListener('click',onOk);cancel.addEventListener('click',onCancel);
}
function installSwipeGuard(){
  // 增加一条历史，使“滑动返回/系统返回”先触发 popstate 而非直接关闭页面
  history.pushState({tgGuard:true},'',location.href);
  window.addEventListener('popstate',()=>{
    // 已打开浮层时，先用返回手势关闭浮层（消耗一次返回），不再弹退出确认
    const closeIf=(sel)=>{const n=document.querySelector(sel);if(n&&n.classList.contains('open')){n.classList.remove('open');history.pushState({tgGuard:true},'',location.href);return true;}return false;};
    const nkPopEl=document.getElementById('nkPop');
    if(nkPopEl&&nkPopEl.classList.contains('open')){closeNkPop();history.pushState({tgGuard:true},'',location.href);return;}
    const nvEl=document.getElementById('netdiskViewer');
    if(nvEl&&nvEl.classList.contains('open')){closeNetdiskViewer();history.pushState({tgGuard:true},'',location.href);return;}
    const vwEl=document.getElementById('viewer');
    if(vwEl&&vwEl.classList.contains('open')){closeViewer();history.pushState({tgGuard:true},'',location.href);return;}
    if(closeIf('#tgLinkModal'))return;
    if(closeIf('#profilePanel'))return;
    if(closeIf('#settings'))return;
    if(closeIf('#mediaBrowser'))return;
    const cs=document.getElementById('chatSearch');if(cs&&!cs.classList.contains('hidden')){cs.classList.add('hidden');history.pushState({tgGuard:true},'',location.href);return;}
    // 主界面（网盘打开）时，返回意图 = 退出应用 → 弹确认框
    if(document.getElementById('netdisk').classList.contains('open')){
      history.pushState({tgGuard:true},'',location.href);
      showExitConfirm();
      return;
    }
    // 其它情况（聊天页/侧边栏/登录）：保持在应用内，避免误退出
    history.pushState({tgGuard:true},'',location.href);
  });
}

// ===== 网盘全屏浏览：上下滑切换图片/视频，流式边下边播（原观影引擎已并入网盘）=====
function nvFmt(s){if(!s||!isFinite(s))return '0:00';const m=Math.floor(s/60);const sec=Math.floor(s%60);return m+':'+String(sec).padStart(2,'0');}
function nvDur(v){return (v&&v.duration&&isFinite(v.duration))?v.duration:0;}
function syncNvMute(){
  const m=$('nvMute');if(!m)return;
  const muted=m.dataset.muted!=='0';
  m.classList.toggle('muted',muted);
  m.classList.toggle('unmuted',!muted);
  m.title=muted?'当前静音，点击开启声音':'当前有声，点击静音';
}
function nvFilteredMedia(){
  const q=($('netdiskSearchInput').value||'').trim().toLowerCase();
  let list=currentNetdiskCat==='all'?netdiskMediaList:netdiskMediaList.filter(m=>netdiskCategory(m)===currentNetdiskCat);
  if(q)list=list.filter(m=>displayName(m).toLowerCase().includes(q));
  return list.filter(m=>{const i=mediaInfo(m);return i&&(i.type==='image'||i.type==='video'||i.type==='gif');});
}
let nvDir=1;
const nvHeads=new Map();   // idx -> {chunks,got} 预取的视频头部原始字节，切换时秒开且零重复下载
const NV_HEAD=256*1024;    // 相邻视频预取 256KB 头部：够起播且尽量不抢当前视频带宽，切换即复用、零重复下载
let nvPrefetchTimer=null;
function openNetdiskViewer(idx){
  nvList=nvFilteredMedia();
  if(!nvList.length){toast('暂无图片或视频');return;}
  nvIndex=Math.max(0,Math.min(idx,nvList.length-1));
  nvEntity=netdiskChannel;nvDir=1;
  $('netdiskViewer').classList.add('open');
  nvRender();
}
function closeNetdiskViewer(){
  $('netdiskViewer').classList.remove('open');
  clearTimeout(nvPrefetchTimer);nvPrefetchTimer=null;
  nvNodes.forEach(nd=>{
    if(nd.mirror){nd.mirror.cleanup();nd.mirror=null;}
    if(nd.video){try{nd.video.pause();nd.video.removeAttribute('src');nd.video.load();}catch(e){}}
  });
  $('nvStage').innerHTML='';
  nvNodes=new Map();nvPrefetch=new Set();nvList=[];nvHeads.clear();nvDir=1;
}
function ensureNvNode(idx){
  let nd=nvNodes.get(idx);
  if(nd)return nd;
  const node=document.createElement('div');node.className='nv-item';node.style.display='none';
  $('nvStage').appendChild(node);
  nd={node,idx,img:null,video:null,url:null,full:false,loading:false,loadRatio:0,type:null,seeking:null,mirror:null,bufChunks:null,bufGot:0};
  nvNodes.set(idx,nd);
  return nd;
}
function pruneNvNodes(){
  for(const [idx,nd] of nvNodes){
    if(Math.abs(idx-nvIndex)>3){
      if(nd.mirror){nd.mirror.cleanup();nd.mirror=null;}
      if(nd.video){try{nd.video.pause();nd.video.removeAttribute('src');nd.video.load();}catch(e){}}
      if(nd.node.parentNode)nd.node.parentNode.removeChild(nd.node);
      nvNodes.delete(idx);
      nvPrefetch.delete('h'+idx);nvPrefetch.delete('i'+idx);
      nvHeads.delete(idx);
    }
  }
}
// 换源后等新源 loadedmetadata 就绪再 seek 回原位置，避免"跳回首帧重新播放"
function applyNvSrc(nd,url,complete){
  if(!nd.video||!url)return;
  const v=nd.video;const keep=v.currentTime||0;
  // 只回收自己创建的临时 URL；mediaCache 里的完整源 URL 需长期复用，绝不能 revoke
  if(nd.url&&nd.url!==url){
    let cached=false;
    try{for(const u of mediaCache.values()){if(u===nd.url){cached=true;break;}}}catch(e){}
    if(!cached){try{URL.revokeObjectURL(nd.url);}catch(e){}}
  }
  nd.url=url;
  const restore=()=>{
    let target=keep;
    if(complete&&nd.seeking!=null){target=nd.seeking*nvDur(v);nd.seeking=null;}
    try{
      const dur=nvDur(v);
      if(dur&&target>dur)target=Math.max(0,dur-0.1);
      if(target>0.05)v.currentTime=target;
    }catch(e){}
    if(nd.idx===nvIndex&&!v.__userPaused)v.play().catch(()=>{});
  };
  v.addEventListener('loadedmetadata',restore,{once:true});
  v.src=url;
}
// 预取相邻项：图片缓存原图；视频只取前 256KB 原始字节（用于切换瞬间起播，并在正式播放时复用，不重复下载）
function nvPrefetchItem(idx){
  if(idx<0||idx>=nvList.length)return;
  const msg=nvList[idx];if(!msg)return;
  const info=mediaInfo(msg);if(!info)return;
  const key=getMediaKey(nvEntity,msg,'full');
  if(mediaCache.has(key))return;
  if(info.type==='image'||info.type==='gif'){
    if(nvPrefetch.has('i'+idx))return;
    nvPrefetch.add('i'+idx);
    client.downloadMedia(msg).then(buf=>{
      if(!buf||!buf.length||mediaCache.has(key))return;
      const u=URL.createObjectURL(new Blob([buf],{type:info.mime||'image/jpeg'}));
      cacheFullMedia(key,u);
    }).catch(()=>{});
    return;
  }
  if(info.type!=='video')return;
  if(nvPrefetch.has('h'+idx)||nvHeads.has(idx))return;
  nvPrefetch.add('h'+idx);nvHeads.set(idx,null);
  (async()=>{
    try{
      const chunks=[];let got=0;
      const iter=client.iterDownload({file:msg.media,requestSize:262144,msgData:[nvEntity,msg.id]});
      for await(const c of iter){
        chunks.push(c);got+=c.length;
        if(got>=NV_HEAD)break;
        if(idx!==nvIndex&&!nvList[idx])break;
      }
      try{await iter.close();}catch(e){}
      if(chunks.length&&nvList[idx]&&$('netdiskViewer').classList.contains('open'))nvHeads.set(idx,{chunks,got});
      else nvHeads.delete(idx);
    }catch(e){nvHeads.delete(idx);}
  })();
}
function nvLoad(idx,nd){
  if(!nd)return;
  const msg=nvList[idx];if(!msg)return;
  const info=mediaInfo(msg);const mime=(info&&info.mime)||'video/mp4';
  const key=getMediaKey(nvEntity,msg,'full');
  playingFullKey=key;
  const isVideo=info&&(info.type==='video'||info.type==='gif');
  const makeVideo=()=>{
    if(nd.video)return nd.video;
    const v=document.createElement('video');v.className='nv-video';v.playsInline=true;v.muted=($('nvMute').dataset.muted!=='0');v.loop=true;v.preload='auto';
    v.addEventListener('timeupdate',()=>{if(idx===nvIndex){updateNvPlayed(v);if(nd.mirror)nd.mirror.ensure();}});
    v.addEventListener('loadedmetadata',()=>{if(idx===nvIndex)updateNvPlayed(v);});
    nd.node.appendChild(v);nd.video=v;nd.type='video';return v;
  };
  if(mediaCache.has(key)){
    const url=mediaCache.get(key);nd.full=true;nd.loadRatio=1;nd.loading=false;
    if(nd.mirror){nd.mirror.cleanup();nd.mirror=null;}
    if(isVideo){makeVideo();applyNvSrc(nd,url,true);}
    else{
      if(!nd.img){nd.img=document.createElement('img');nd.img.alt='图片';nd.node.appendChild(nd.img);nd.type='image';}
      nd.img.src=url;nd.url=url;
    }
    if(idx===nvIndex)updateNvLoaded(1);
    return;
  }
  if(nd.loading)return;   // 正在加载（含流式播放中），避免重复起流
  if(isVideo){
    makeVideo();nd.loading=true;
    // MSE 管线可以原地复用（已缓冲的内容仍在），切走再切回不需要重建、不需要重新解析已下字节；
    // 只有整段 Blob 回退模式才必须重建播放源。
    let mirror=nd.mirror;
    if(!mirror||!mirror.mse){
      if(mirror)mirror.cleanup();
      mirror=makeStreamMirror(nd.video,{
        mime,
        isUserPaused:()=>!!nd.video.__userPaused,
        onSwap:()=>{},
        onLoaded:()=>{if(idx===nvIndex)updateNvPlayed(nd.video);}
      });
      nd.mirror=mirror;
    }
    // 可用字节：优先本轮已下载续传缓存（切走再切回不重下），否则用相邻预取的头部
    let initialChunks=null;
    if(nd.bufChunks&&nd.bufChunks.length)initialChunks=nd.bufChunks;
    else{
      const h=nvHeads.get(idx);
      if(h&&h.chunks&&h.chunks.length){initialChunks=h.chunks;nd.bufChunks=h.chunks;nd.bufGot=h.got;}
    }
    if(initialChunks&&initialChunks.length){
      mirror.setBuffer(initialChunks,nd.bufGot||initialChunks.reduce((s,c)=>s+c.length,0));
      if(idx===nvIndex)mirror.ensure();     // 有缓存/预取头：切到该项立即起播，零等待
    }
    streamVideo(msg,nvEntity,{
      holdLock:false,cacheKey:null,headBytes:128*1024,initialChunks,
      // 切走后立即中止旧视频的下载，带宽全部让给新选中的视频
      isStale:()=>idx!==nvIndex||!nvNodes.has(idx),
      onProgress:(p)=>{nd.loadRatio=p;if(idx===nvIndex)updateNvLoaded(p);},
      onTailChunk:(start,bytes)=>{
        if(idx===nvIndex&&nd.mirror)nd.mirror.setTail(start,bytes);
      },
      onBuffer:(c,g)=>{
        nd.bufChunks=c;nd.bufGot=g;       // 保存已下字节，切走再切回可直接续播
        if(idx!==nvIndex||!nd.mirror)return;
        nd.mirror.setBuffer(c,g);
        nd.mirror.ensure();               // 首片即起播；之后仅缓冲将尽时换源 → 边加载边播放
      },
      onFull:(blob)=>{
        nd.full=true;nd.loadRatio=1;nd.loading=false;nd.retryCount=0;
        if(nd.mirror)nd.mirror.applyFull(blob,!(nd.video&&nd.video.__userPaused),key);
        if(idx===nvIndex)updateNvLoaded(1);
      },
      onError:()=>{
        nd.loading=false;
        // 网络抖动导致断流：仍停留在该项时 1.2 秒后自动重试一次，避免停在黑屏
        if(idx===nvIndex&&(nd.retryCount||0)<1&&$('netdiskViewer').classList.contains('open')){
          nd.retryCount=(nd.retryCount||0)+1;
          setTimeout(()=>{if(idx===nvIndex&&$('netdiskViewer').classList.contains('open')){nd.loading=false;nvRender();}},1200);
        }
      }
    });
  }else{
    nd.loading=true;
    if(!nd.img){nd.img=document.createElement('img');nd.img.alt='图片';nd.node.appendChild(nd.img);nd.img.__nd=nd;nd.type='image';}
    const img=nd.img;nd.node.__nd=nd;
    // 先用已缓存的小缩略图占位，切换瞬间即有画面
    const tk=getMediaKey(nvEntity,msg,'t');
    if(mediaCache.has(tk))img.src=mediaCache.get(tk);
    client.downloadMedia(msg).then(buf=>{
      nd.loading=false;
      if(!nvNodes.has(idx)||!(buf&&buf.length))return;
      const u=URL.createObjectURL(new Blob([buf],{type:mime}));cacheFullMedia(key,u);nd.full=true;nd.loadRatio=1;nd.url=u;img.src=u;
    }).catch(()=>{nd.loading=false;});
  }
}
function updateNvLoaded(p){
  const el=$('csLoaded');if(el)el.style.width=(Math.max(0,Math.min(1,isFinite(p)?p:0))*100)+'%';
}
function updateNvPlayed(v){
  const d=nvDur(v);const ratio=d?v.currentTime/d:0;
  const played=$('csPlayed'),knob=$('csKnob'),time=$('csTime');
  if(played)played.style.width=(Math.max(0,Math.min(1,ratio))*100)+'%';
  if(knob)knob.style.left=(Math.max(0,Math.min(1,ratio))*100)+'%';
  if(time)time.textContent=nvFmt(v.currentTime||0)+' / '+nvFmt(d);
}
function nvRender(){
  if(!nvList.length)return;
  const cur=ensureNvNode(nvIndex);
  nvNodes.forEach((nd,idx)=>{
    const active=idx===nvIndex;
    nd.node.classList.toggle('active',active);
    nd.node.style.display=active?'flex':'none';
    if(!active){
      if(nd.video){try{nd.video.pause();}catch(e){}}
      nd.loading=false;   // 视频离开即停流（旧流会因 isStale 自动关闭），允许下次重新起流
    }
  });
  nvLoad(nvIndex,cur);
  // 已有缓冲（预取头/续传缓存）时立刻挂源并自动播放，不等新数据
  if(cur.video&&!cur.video.__userPaused){
    if(cur.mirror)cur.mirror.ensure();
    if(cur.video.src&&cur.video.paused)cur.video.play().catch(()=>{});
  }
  updateNvLoaded(cur.loadRatio||0);
  if(cur.video)updateNvPlayed(cur.video);
  else{const t=$('csTime');if(t)t.textContent='— / —';if($('csPlayed'))$('csPlayed').style.width='0';if($('csLoaded'))$('csLoaded').style.width='0';if($('csKnob'))$('csKnob').style.left='0';}
  $('nvCount').textContent=(nvIndex+1)+' / '+nvList.length;
  // 当前视频先起播再预取相邻（只取 256KB 头部），避免预取与当前视频抢带宽
  clearTimeout(nvPrefetchTimer);
  nvPrefetchTimer=setTimeout(()=>{
    if(!$('netdiskViewer').classList.contains('open'))return;
    nvPrefetchItem(nvIndex+nvDir);
    nvPrefetchItem(nvIndex-nvDir);
  },900);
  pruneNvNodes();
}
function nvMove(delta){
  const ni=nvIndex+delta;
  if(ni<0){toast('已经是第一张');return;}
  if(ni>=nvList.length){toast('已经是最后一张');return;}
  nvDir=delta>0?1:-1;
  nvIndex=ni;nvRender();
}
(function bindNvSeek(){
  const track=$('csTrack');if(!track)return;
  let dragging=false;
  const seekAt=(clientX)=>{
    const r=track.getBoundingClientRect();if(!r.width)return;
    const ratio=Math.max(0,Math.min(1,(clientX-r.left)/r.width));
    const nd=nvNodes.get(nvIndex);const v=nd&&nd.video;const d=v?nvDur(v):0;
    if($('csPlayed'))$('csPlayed').style.width=(ratio*100)+'%';
    if($('csKnob'))$('csKnob').style.left=(ratio*100)+'%';
    if($('csTime'))$('csTime').textContent=nvFmt(ratio*d)+' / '+nvFmt(d);
    if(v&&d){
      if(nd.full){try{v.currentTime=ratio*d;}catch(e){}}
      else nd.seeking=ratio;
    }
  };
  track.addEventListener('pointerdown',e=>{dragging=true;try{track.setPointerCapture(e.pointerId);}catch(_){}seekAt(e.clientX);e.stopPropagation();});
  track.addEventListener('pointermove',e=>{if(dragging){seekAt(e.clientX);e.stopPropagation();}});
  track.addEventListener('pointerup',e=>{dragging=false;e.stopPropagation();});
})();
(function bindNv(){
  const c=$('netdiskViewer');if(!c)return;
  $('nvClose').onclick=closeNetdiskViewer;
  $('nvShare').onclick=()=>{const m=nvList[nvIndex];if(m)shareMedia(m,displayName(m));};
  $('nvDownload').onclick=()=>{const m=nvList[nvIndex];if(m)downloadMedia(m,displayName(m),nvEntity||netdiskChannel);};
  const mute=$('nvMute');mute.dataset.muted='1';syncNvMute();
  mute.onclick=()=>{const m=mute.dataset.muted!=='0';mute.dataset.muted=m?'0':'1';nvNodes.forEach(nd=>{if(nd.video)nd.video.muted=m;});syncNvMute();};
  $('nvStage').addEventListener('click',e=>{
    if(e.target.closest('#nvSeek'))return;
    // 点击屏幕任意位置（含黑边/图片）都能切换播放：旧实现只在点到 <video> 元素本身才响应，
    // 画面按 contain 缩放后四周黑边、或视频未挂源时点哪儿都没反应 → 用户感觉"点屏幕没反应"
    const nd=nvNodes.get(nvIndex);const v=nd&&nd.video;
    if(!v)return;
    const stalled=!v.paused&&v.readyState<3;
    if(v.paused||v.ended||stalled){
      v.__userPaused=false;
      if(v.ended)try{v.currentTime=0;}catch(_){}
      v.play().catch(()=>{});
    }else{
      v.__userPaused=true;v.pause();
    }
  });
  let sy=null;
  c.addEventListener('touchstart',e=>{if(e.target.closest('#nvSeek'))return;sy=e.touches[0].clientY;},{passive:true});
  c.addEventListener('touchend',e=>{if(sy===null)return;const dy=e.changedTouches[0].clientY-sy;sy=null;if(Math.abs(dy)<40)return;if(dy<0)nvMove(1);else nvMove(-1);},{passive:true});
  c.addEventListener('wheel',e=>{if(e.target.closest('#nvSeek'))return;e.preventDefault();nvMove(e.deltaY>0?1:-1);},{passive:false});
  document.addEventListener('keydown',e=>{if(!c.classList.contains('open'))return;if(e.key==='ArrowDown')nvMove(1);else if(e.key==='ArrowUp')nvMove(-1);else if(e.key==='Escape')closeNetdiskViewer();});
})();

// ===== 个人信息设置 =====
function openProfilePanel(){
  if(!selfMe){toast('请先登录');return;}
  const p=$('profilePanel');if(!p)return;
  p.classList.add('open');
  $('pfFirst').value=selfMe.firstName||'';
  $('pfLast').value=selfMe.lastName||'';
  // 头像
  const av=$('pfAvatar');
  if(client)loadAvatarInto(av,selfMe);else av.textContent=getInitials(chatName(selfMe));
  // 横幅（本地保存的 dataURL）
  try{const b=sGet('tg_profile_banner');if(b)$('pfBanner').style.backgroundImage='url("'+b+'")';else $('pfBanner').style.backgroundImage='';}catch(e){}
  // 简介：尝试从服务端拉取
  $('pfAbout').value=sGet('tg_profile_about')||'';
  if(client){try{client.invoke(new Api.users.GetFullUser({id:'me'})).then(fu=>{
    const about=fu&&fu.user&&fu.user.about;if(about){$('pfAbout').value=about;sSet('tg_profile_about',about);}
  }).catch(()=>{});}catch(e){}}
}
function closeProfilePanel(){const p=$('profilePanel');if(p)p.classList.remove('open');}
async function uploadFileToInput(file){
  // 复用统一上传通道：读成二进制包成 CustomFile，拿到 InputFile 句柄
  const buf=await file.arrayBuffer();
  const cf=new CustomFile(file.name||'photo.jpg',buf.byteLength,'',new Uint8Array(buf));
  return await client.uploadFile({file:cf});
}
(function bindProfile(){
  const acc=document.getElementById('accountHeader');
  if(acc)acc.addEventListener('click',openProfilePanel);
  const back=$('pfBack');if(back)back.onclick=closeProfilePanel;
  // 横幅：本地保存（仅本应用展示，不动 Telegram 账号）
  const bannerInput=$('pfBannerInput');
  if($('pfBannerBtn'))$('pfBannerBtn').onclick=(e)=>{e.stopPropagation();bannerInput.click();};
  if(bannerInput)bannerInput.onchange=async(e)=>{
    const f=e.target.files[0];if(!f)return;
    try{const dataUrl=await new Promise(r=>{const fr=new FileReader();fr.onload=()=>r(fr.result);fr.readAsDataURL(f);});
      sSet('tg_profile_banner',dataUrl);$('pfBanner').style.backgroundImage='url("'+dataUrl+'")';toast('横幅已更新（仅在本应用显示）');
    }catch(err){toast('横幅设置失败：'+(err&&err.message||err));}
    e.target.value='';
  };
  // 头像：上传到 Telegram 账号
  const avatarInput=$('pfAvatarInput');
  if($('pfAvatarWrap'))$('pfAvatarWrap').onclick=()=>avatarInput.click();
  if(avatarInput)avatarInput.onchange=async(e)=>{
    const f=e.target.files[0];if(!f||!client)return;
    toast('正在更新头像…');
    try{
      const inputFile=await uploadFileToInput(f);
      await client.invoke(new Api.photos.UploadProfilePhoto({file:inputFile}));
      const me=await client.getMe();selfMe=me;
      try{sSet('tg_self',JSON.stringify({id:me.id,firstName:me.firstName,lastName:me.lastName,username:me.username,phone:me.phone}));}catch(err){}
      showAccount(me);loadAvatarInto($('pfAvatar'),me);loadDialogs();
      toast('头像已更新');
    }catch(err){toast('头像更新失败：'+(err&&err.message||err));}
    e.target.value='';
  };
  // 保存名字/姓氏/简介 → Telegram 账号
  if($('pfSave'))$('pfSave').onclick=async()=>{
    if(!client)return;
    const first=$('pfFirst').value.trim();
    if(!first){toast('名字不能为空');return;}
    const last=$('pfLast').value.trim();
    const about=$('pfAbout').value.trim();
    const btn=$('pfSave');btn.disabled=true;
    try{
      const me=await client.invoke(new Api.account.UpdateProfile({firstName:first,lastName:last,about}));
      selfMe=me;
      try{sSet('tg_self',JSON.stringify({id:me.id,firstName:me.firstName,lastName:me.lastName,username:me.username,phone:me.phone}));}catch(err){}
      sSet('tg_profile_about',about);
      showAccount(me);toast('资料已保存');closeProfilePanel();loadDialogs();
    }catch(err){toast('保存失败：'+(err&&err.message||err));}
    finally{btn.disabled=false;}
  };
})();

init();
installSwipeGuard();
