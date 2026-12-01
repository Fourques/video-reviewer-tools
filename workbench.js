'use strict';
/* UI state, persistence queue, list and editor are independent of media loading. */
const $ = id => document.getElementById(id);
const clone = value => JSON.parse(JSON.stringify(value));
const escapeText = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const time = value => {
  const centiseconds = Math.round(Math.max(0, Number(value) || 0) * 100);
  const minutes = Math.floor(centiseconds / 6000);
  const hours = minutes >= 60 ? `${String(Math.floor(minutes/60)).padStart(2,'0')}:` : '';
  return `${hours}${String(minutes%60).padStart(2,'0')}:${(centiseconds%6000/100).toFixed(2).padStart(5,'0')}`;
};
const keyName = key => ({space:'Space',enter:'Enter',backspace:'⌫',arrowleft:'←',arrowright:'→'}[key] || String(key||'—').toUpperCase());
const statusName = value => ({pending:'未审核',done:'已完成',review:'待复核'}[value] || value);
const collator = new Intl.Collator(undefined, {numeric:true});
const ACTIONS = {play:'播放 / 暂停',loop:'循环',back:'按秒快退',forward:'按秒快进',stepBack:'后退 1 秒',stepForward:'前进 1 秒',previous:'上一视频',next:'下一视频',addSegment:'添加区间',complete:'完成并下一条',undo:'撤销上一步',review:'待复核并下一条'};
Object.assign(ACTIONS,{settings:'项目设置',organize:'整理文件',search:'搜索视频',rescan:'刷新列表',proxy:'兼容当前视频',proxyAll:'后台兼容全部',fullscreen:'视频全屏',mute:'静音',setStart:'用当前画面设起点',setEnd:'用当前画面设终点',previewSegment:'预览区间',saveView:'保存筛选视图',switchProject:'切换项目',clearLabel:'清除整段标签',previousDevice:'上一设备',nextDevice:'下一设备'});
const state = {videos:[], config:null, current:null, seq:0, pending:[], draining:false, failed:false, info:null, infoPromise:null, settings:null, keys:null, draftId:null, folderTarget:null, folderMode:'directory', visibleRows:[], rowOffsets:[], personal:{}};
const eventCaptureGrid = () => state.config?.preset === 'fall_events' && state.config.freeSegments ? 8 : 0;

async function api(path, options={}) {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  let response;
  try {response = await fetch(path, {...options, body, headers:{'Content-Type':'application/json',...options.headers}});}
  catch (error) {if(error.name==='AbortError') throw error;throw new Error('无法连接审核服务，请确认程序仍在运行。未保存记录已保留，可重启后恢复。');}
  const data = await response.json();
  if (!response.ok) {const error = new Error(data.error || `请求失败 ${response.status}`);error.conflict = data.conflict;throw error;}
  if (data.seq) state.seq = Math.max(state.seq, data.seq);
  return data;
}
const post = (path, body={}) => api(path, {method:'POST',body});
let noticeTimer;
function notice(message, persistent=false) {
  clearTimeout(noticeTimer); $('notice').hidden=false; $('notice').textContent=message;
  if (!persistent) noticeTimer=setTimeout(()=>$('notice').hidden=true,6500);
}
function labelName(id) {return state.config?.labels.find(item=>item.id===id)?.name || id || '未标注';}
function labelColor(id) {return state.config?.labels.find(item=>item.id===id)?.color || '#8291a5';}
function projectKey(suffix) {return `videoReviewer.v2.${state.config.id}.${suffix}`;}
// WORKSPACE_RESUME_BEGIN — pure selection logic, covered by node tests.
function chooseWorkspace(project, local) {
  const labels=new Set(['',...project.config.labels.map(label=>label.id)]);
  const ids=new Set(project.videos.map(video=>video.id));
  return [local,project.workspace].filter(value=>value&&value.projectId===project.config.id&&value.round===project.round&&ids.has(value.id)&&
    Number.isSafeInteger(value.updatedAt)&&value.updatedAt>0&&value.filters&&typeof value.filters.search==='string'&&value.filters.search.length<=2000&&
    ['all','pending','review','done'].includes(value.filters.status)&&labels.has(value.filters.label)&&['filename','device'].includes(value.filters.sort))
    .sort((a,b)=>b.updatedAt-a.updatedAt)[0]||null;
}
// WORKSPACE_RESUME_END
function currentFilters() {return {search:$('search').value,status:$('statusFilter').value,label:$('labelFilter').value,sort:$('sort').value};}
function applyFilters(filters) {for(const [key,id] of [['search','search'],['status','statusFilter'],['label','labelFilter'],['sort','sort']])$(id).value=filters[key];}
async function saveBrowseRemote(workspace, keepalive=false) {
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),8000);
  try {
    await api('/api/cursor',{method:'POST',body:{id:workspace.id,workspace},signal:controller.signal,keepalive});
    if(state.workspace?.updatedAt===workspace.updatedAt){state.workspaceUnsynced=false;$('browseSaved').textContent='浏览断点已保存';}
  } catch {
    if(state.workspace?.updatedAt===workspace.updatedAt){state.workspaceUnsynced=true;$('browseSaved').textContent=state.workspaceLocal?'本机已记住 · 等待服务连接':'断点未保存，请保持页面';}
  } finally {clearTimeout(timer);}
}
function rememberWorkspace() {
  if(!state.config||!state.current)return;
  const workspace={projectId:state.config.id,round:state.document.round,id:state.current.id,filters:currentFilters(),updatedAt:Math.max(Date.now(),(state.workspace?.updatedAt||0)+1)};
  state.workspace=workspace;state.workspaceUnsynced=true;state.workspaceLocal=false;
  try {localStorage.setItem(projectKey('workspace'),JSON.stringify(workspace));state.workspaceLocal=true;}catch{}
  $('browseSaved').textContent=state.workspaceLocal?'本机已记住 · 正在同步':'正在保存浏览断点';
  clearTimeout(cursorTimer);cursorTimer=setTimeout(()=>saveBrowseRemote(workspace),600);
}
function renderBrowsePosition(list) {
  if(!state.current)return;
  const index=list.findIndex(video=>video.id===state.current.id),filter=$('labelFilter').value;
  $('position').textContent=`全库 ${state.videos.indexOf(state.current)+1} / ${state.videos.length}`;
  $('browsePosition').textContent=`${filter?labelName(filter):'全部标签'} · 复筛位置 ${index<0?'当前在筛选外':`${index+1} / ${list.length}`}`;
}
function effectiveKeys() {
  return {shortcuts:{...state.config.shortcuts,...state.personal.shortcuts},labels:Object.fromEntries(state.config.labels.filter(item=>item.active).map(item=>[item.id,state.personal.labels?.[item.id]??item.key])),seekSeconds:state.personal.seekSeconds??state.config.seekSeconds};
}
function validKeys(keys) {
  const values = [...Object.values(keys.shortcuts),...Object.values(keys.labels)].filter(Boolean);
  if(new Set(values).size!==values.length) throw new Error('有快捷键冲突，请为各操作选择不同的键');
}
function persistPending() {
  const payload = JSON.stringify(state.pending);
  try {localStorage.setItem(projectKey('pending'),payload);}
  catch {notice('浏览器无法保存未确认队列；请暂停连续标注并检查浏览器存储空间。',true);}
  updateSaveState();
}
function updateSaveState() {
  $('saveState').textContent=state.failed?`保存失败 ${state.pending.length}`:state.pending.length?`保存中 ${state.pending.length}`:'已保存';
  $('saveState').classList.toggle('error',state.failed);
}
function enqueue(annotation, advance=false) {
  if(state.exportRunning){notice('整理中暂不能修改标注，请等待本批完成',true);return;}
  if(!state.current) return;
  const video=state.current, before=clone(video.annotation);
  const next=advance?nextVideo(1):null;
  const task={id:video.id, annotation:clone(annotation), revision:before.revision, token:uid()};
  state.pending.push(task); video.annotation={...clone(annotation),revision:before.revision+1};
  persistPending(); renderAnnotation(); renderList(); renderProgress();
  drain();
  if(next) selectVideo(next.id);
  else if(advance) notice('已到当前队列末尾；可调整筛选或复核待确认内容');
}
async function drain() {
  if(state.draining||state.failed) return;
  state.draining=true;
  try {
    while(state.pending.length) {
      const task=state.pending[0];
      try {
        const data=await post('/api/annotation',task);
        state.pending.shift();
        const video=state.videos.find(item=>item.id===task.id);
        if(video&&!state.pending.some(item=>item.id===task.id)) video.annotation=data.annotation;
        persistPending(); renderProgress(); renderList();
      } catch(error) {
        state.failed=true; task.error=error.message; task.conflict=Boolean(error.conflict); persistPending();
        notice(`“${state.videos.find(v=>v.id===task.id)?.name||task.id}”保存失败：${error.message}`,true);
        break;
      }
    }
  } finally {state.draining=false;updateSaveState();}
}
async function flush() {
  if(state.failed) throw new Error('有标注保存失败，请先点击顶栏错误提示处理');
  await drain();
  while(state.draining) await new Promise(resolve=>setTimeout(resolve,50));
  if(state.pending.length) throw new Error('仍有未保存标注，暂不能执行此操作');
}
function patchAnnotation(changes, advance=false) {
  if(!state.current||(!deck.readyToReview&&changes.status!=='review')) {notice('请等待当前视频首帧载入后再标注；无法播放可标记待复核');return;}
  enqueue({...clone(state.current.annotation),...changes},advance);
}
function chooseLabel(id) {
  if(state.config.clipOnly) {
    if([...$('segmentLabel').options].some(option=>option.value===id))$('segmentLabel').value=id;
    renderAnnotation();
    return;
  }
  if(state.current?.annotation.segments.length&&state.config.negativeLabels.includes(id)) {notice('已有区间，与负类标签冲突；请确认后删除区间再选择');return;}
  patchAnnotation({label:id,status:state.config.quickSubmit?'done':state.current.annotation.status},state.config.quickSubmit);
}
function complete() {
  const annotation=state.current?.annotation;
  if(!annotation) return;
  if(!state.config.clipOnly&&!annotation.label&&!annotation.segments.length) {notice('请选择标签或添加区间；没有片段不代表无跌倒。无法判断可按 U 待复核。');return;}
  patchAnnotation({status:'done'},true);
}
function device(video) {
  if(video.sourceIdentity?.conflict) return "设备关联冲突";
  if(video.metadataDeviceId) return video.metadataDeviceId;
  if(state.config.deviceRegex) {try{return new RegExp(state.config.deviceRegex).exec(video.name)?.[1]||'';}catch{}}
  return '';
}
function matching(video) {
  const query=$('search').value.trim().toLocaleLowerCase();
  const searchable=[video.name,device(video),...video.metadataLabels.map(item=>`${item.column} ${item.value}`),video.annotation.note].join(' ').toLocaleLowerCase();
  return (!query||searchable.includes(query))&&($('statusFilter').value==='all'||video.annotation.status===$('statusFilter').value)&&(!$('labelFilter').value||video.annotation.label===$('labelFilter').value||video.annotation.segments.some(item=>item.label===$('labelFilter').value));
}
function ordered() {const grouped=$('sort').value==='device';return [...state.videos].sort((a,b)=>(grouped?collator.compare(device(a),device(b)):0)||collator.compare(a.name,b.name)||collator.compare(a.relative,b.relative));}
function filtered() {return ordered().filter(matching);}
function nextVideo(delta) {
  const list=ordered(),position=list.findIndex(item=>item.id===state.current?.id);
  const candidates=delta>0?list.slice(position+1):list.slice(0,position).reverse();
  return candidates.find(matching)||null;
}
function renderProgress() {
  const done=state.videos.filter(video=>video.annotation.status==='done').length;
  const review=state.videos.filter(video=>video.annotation.status==='review').length;
  const pending=state.videos.length-done-review;
  $('progressText').textContent=`${done} / ${state.videos.length} 完成 · ${review} 待复核 · ${pending} 未审`;
  $('liveState').textContent=`已审 ${done+review}/${state.videos.length}`;
  $('reviewProgress').value=state.videos.length?100*done/state.videos.length:0;
}
function renderList(scrollToCurrent=false) {
  const list=filtered(),rows=[];let group=null;
  if(state.current&&!matching(state.current)) rows.push({video:state.current,pinned:true});
  for(const video of list) {
    const value=device(video)||'设备未知';
    if($('sort').value==='device'&&value!==group) {group=value;rows.push({group:value});}
    rows.push({video});
  }
  state.visibleRows=rows; state.rowOffsets=[];let height=0;
  for(const row of rows) {state.rowOffsets.push(height);height+=row.group?28:76;}
  state.listHeight=height;
  $('queueCount').textContent=`${list.length} 条`;
  renderBrowsePosition(list);
  $('deviceSummary').textContent=`${new Set(state.videos.map(device).filter(Boolean)).size} 个设备 · 第一层视频`;
  if(scrollToCurrent&&state.current) {
    const index=rows.findIndex(row=>row.video?.id===state.current.id);
    const offset=state.rowOffsets[index];
    const element=$('videoList');
    if(offset<element.scrollTop||offset+76>element.scrollTop+element.clientHeight) element.scrollTop=Math.max(0,offset-element.clientHeight/2+38);
  }
  paintList();
}
function paintList() {
  const list=$('videoList'),top=list.scrollTop,bottom=top+list.clientHeight;
  if(!state.visibleRows.length) {list.innerHTML='<div class="empty-list">没有符合条件的视频<br>可清除搜索或调整筛选</div>';return;}
  const entries=[];
  for(let index=0;index<state.visibleRows.length;index++) {
    const offset=state.rowOffsets[index];
    if(offset<top-180||offset>bottom+180) continue;
    const row=state.visibleRows[index];
    if(row.group) entries.push(`<div class="device-group" style="position:absolute;top:${offset}px;left:0;right:0;height:28px">${escapeText(row.group)}</div>`);
    else {
      const video=row.video,a=video.annotation;
      entries.push(`<button class="video-item ${video.id===state.current?.id?'active':''}" data-video="${video.id}" style="position:absolute;top:${offset}px;left:0;height:76px" role="option" aria-selected="${video.id===state.current?.id}" title="${escapeText(video.relative)}"><div class="filename">${escapeText(video.name)}</div><div class="item-bottom"><span class="device">${escapeText(device(video)||'—')}</span><span class="badge ${a.status}">${row.pinned?'当前 · 筛选外':statusName(a.status)}</span></div><div style="font-size:11px;color:${labelColor(a.label)};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeText(labelName(a.label))}${a.segments.length?` · ${a.segments.length} 区间`:''}${video.originLabel&&!a.label?` · 原分类：${escapeText(labelName(video.originLabel))}`:''}</div></button>`);
    }
  }
  list.innerHTML=`<div style="height:${state.listHeight}px;position:relative">${entries.join('')}</div>`;
}
$('videoList').addEventListener('scroll',()=>requestAnimationFrame(paintList));
$('videoList').addEventListener('click',event=>{const button=event.target.closest('[data-video]');if(button)selectVideo(button.dataset.video);});

let cursorTimer;
let playbackSavedAt = 0;
function savePlaybackPoint() {
  if(!state.config?.clipOnly || !state.current || !deck.readyToReview || deck.boundary || deck.seeking !== null) return;
  try { localStorage.setItem(projectKey(`playback.${state.current.id}`), String(deck.player.currentTime)); } catch {}
}
function selectVideo(id) {
  const video=state.videos.find(item=>item.id===id);if(!video)return;
  savePlaybackPoint();
  state.restorePlayback=state.config.clipOnly;
  state.current=video;state.info=null;state.draftId=null;
  window.cameraRegions?.select(video);
  $('videoName').textContent=video.name;$('videoName').title=video.name;
  $('videoDetails').textContent=[device(video)&&`设备 ${device(video)}`,video.relative].filter(Boolean).join(' · ');$('videoDetails').title=video.relative;
  $('segmentStart').value=0;$('segmentEnd').value=state.config.segmentSeconds;
  renderMetadata();renderAnnotation();renderList(true);
  rememberWorkspace(); // Save locally before a media/network failure can interrupt navigation.
  deck.select(id,nextVideo(1)?.id);
  state.infoPromise=state.config.intervals?api(`/api/video-info?id=${encodeURIComponent(id)}`).then(info=>{if(state.current?.id===id){state.info=info;updateDraft();}return info;}).catch(error=>{if(state.current?.id===id)notice(`无法读取原视频区间信息：${error.message}`);return null;}):null;
}
function renderMetadata() {
  const video=state.current;if(!video)return;
  let show=true;try{show=localStorage.getItem(projectKey('showPriors'))!=='false';}catch{}
  const badges=[];
  if(video.originLabel)badges.push(`<span class="badge" title="目录带入的原分类，不自动计为本轮完成">原分类：${escapeText(labelName(video.originLabel))}</span>`);
  if(show) for(const item of video.metadataLabels)badges.push(`<span class="badge" title="${escapeText(`${item.column}: ${item.value}`)}">${escapeText(item.column)}：${escapeText(item.value)}</span>`);
  $('metadata').innerHTML=badges.join('');
}
function renderAnnotation() {
  const a=state.current?.annotation;
  if(!a)return;
  $('annotationStatus').textContent=statusName(a.status);$('annotationStatus').className=`badge ${a.status}`;
  const clipOnly=state.config.clipOnly;
  $('labelScope').textContent=clipOnly?'区间标签':'整段视频标签';
  const keys=effectiveKeys();
  $('quickHint').textContent=clipOnly?`${keyName(keys.shortcuts.setStart)} 起点 · ${keyName(keys.shortcuts.setEnd)} 终点`:'选择后下一条';
  if(eventCaptureGrid())$('quickHint').textContent+=' · 8 秒对齐';
  if(!clipOnly&&!state.config.quickSubmit)$('quickHint').textContent='Enter 完成';
  $('complete').textContent=clipOnly?'看完原片 →':'完成 →';
  const query=$('labelSearch').value.toLocaleLowerCase();
  $('labelSearch').hidden=state.config.labels.filter(item=>item.active).length<=8;
  const selected=clipOnly?$('segmentLabel').value:a.label;
  $('labelButtons').innerHTML=state.config.labels.filter(item=>item.active&&(!clipOnly||!state.config.negativeLabels.includes(item.id))&&item.name.toLocaleLowerCase().includes(query)).map(item=>`<button class="label-button ${selected===item.id?'selected':''}" data-label="${item.id}" style="--label-color:${item.color}" title="${escapeText(item.description)}" ${deck&&!deck.readyToReview?'disabled':''}><span>${escapeText(item.name)}</span><kbd>${keyName(keys.labels[item.id])}</kbd></button>`).join('');
  $('auxTags').innerHTML=state.config.tags.map(tag=>`<button class="aux-tag ${a.tags.includes(tag)?'active':''}" data-tag="${escapeText(tag)}">${escapeText(tag)}</button>`).join('');
  if(document.activeElement!==$('note'))$('note').value=a.note;
  $('segmentSection').hidden=!state.config.intervals;$('intervalTools').hidden=!state.config.intervals;
  $('setEnd').hidden=!state.config.freeSegments;
  $('segmentCount').textContent=a.segments.length;
  $('segmentList').innerHTML=a.segments.length?a.segments.map(item=>`<div class="segment-card"><span style="color:${labelColor(item.label)}">${escapeText(labelName(item.label))}</span> · ${time(item.start)}–${time(item.end)}<div class="row"><button data-preview="${item.id}">预览</button><button data-edit="${item.id}">编辑</button><button data-remove="${item.id}">删除</button></div></div>`).join(''):'<p class="hint">Space 添加当前区间</p>';
  $('segmentEnd').readOnly=!state.config.freeSegments;
  renderTimeline();
}
$('labelButtons').onclick=event=>{const button=event.target.closest('[data-label]');if(button)chooseLabel(button.dataset.label);};
$('auxTags').onclick=event=>{const button=event.target.closest('[data-tag]');if(!button)return;const tags=new Set(state.current.annotation.tags);tags.has(button.dataset.tag)?tags.delete(button.dataset.tag):tags.add(button.dataset.tag);patchAnnotation({tags:[...tags]});};
$('segmentList').onclick=event=>{const button=event.target.closest('button');if(!button)return;const id=button.dataset.preview||button.dataset.edit||button.dataset.remove;const segment=state.current.annotation.segments.find(item=>item.id===id);if(!segment)return;if(button.dataset.remove)patchAnnotation({segments:state.current.annotation.segments.filter(item=>item.id!==id)});else if(button.dataset.preview)deck.preview(segment.start,segment.end);else{state.draftId=id;$('segmentStart').value=segment.start;$('segmentEnd').value=segment.end;$('segmentLabel').value=segment.label;$('addSegment').textContent='保存修改';updateDraft();deck.seek(segment.start,true);}};
function renderTimeline() {
  const duration=state.info?.duration||deck?.player.duration||0;
  if(!duration||!Number.isFinite(duration))return;
  $('segmentMarkers').innerHTML=state.current.annotation.segments.map(item=>`<button class="segment-marker" data-marker="${item.id}" style="left:${100*item.start/duration}%;width:${100*(item.end-item.start)/duration}%;background:${labelColor(item.label)}" title="${escapeText(labelName(item.label))} ${time(item.start)}–${time(item.end)}"></button>`).join('');updateDraft();
}
$('segmentMarkers').onclick=event=>{const id=event.target.dataset.marker;const segment=state.current.annotation.segments.find(item=>item.id===id);if(segment)deck.preview(segment.start,segment.end);};
function updateDraft() {
  if(!state.config?.intervals)return;
  const duration=state.info?.duration||deck?.player.duration;
  let start=Number($('segmentStart').value)||0;
  if(duration>0)start=Math.min(Math.max(0,start),Math.max(0,duration-(state.config.freeSegments?0.04:Math.min(state.config.segmentSeconds,duration))));
  $('segmentStart').value=Number(start.toFixed(3));
  if(!state.config.freeSegments)$('segmentEnd').value=Number(Math.min(duration||Infinity,start+state.config.segmentSeconds).toFixed(3));
  const end=Number($('segmentEnd').value);
  $('draftMarker').hidden=!(duration>0);
  if(duration>0){$('draftMarker').style.left=`${100*start/duration}%`;$('draftMarker').style.width=`${100*Math.max(0,end-start)/duration}%`;}
}
async function addSegment() {
  if(!state.current||!deck.readyToReview||!state.config.intervals)return;
  const id=state.current.id;
  if(state.infoPromise)await state.infoPromise;
  if(state.current?.id!==id)return;
  if(!state.info||!(state.info.duration>0)){notice('原视频时长未读到，不能保存区间');return;}
  let start=Number($('segmentStart').value),end=Number($('segmentEnd').value);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||start<0||end>state.info.duration+0.08){notice('请检查区间起止时间');return;}
  if(state.config.clipCutMode!=='precise'&&state.config.snapKeyframes&&state.info.keyframes.length){const nearest=[...state.info.keyframes].reverse().find(value=>value<=start+1e-6)??0;if(Math.abs(start-nearest)>.02){const length=end-start;start=nearest;end=Math.min(state.info.duration,start+length);notice(`零重编码起点已对齐关键帧：${time(start)}`);}}
  const segments=clone(state.current.annotation.segments).filter(item=>item.id!==state.draftId);
  if(segments.some(item=>start<item.end-.001&&item.start<end-.001)){notice('区间与已有区间重叠，请调整范围');return;}
  segments.push({id:state.draftId||uid(),start,end,label:$('segmentLabel').value});segments.sort((a,b)=>a.start-b.start);
  const label=state.config.negativeLabels.includes(state.current.annotation.label)?null:state.current.annotation.label;
  patchAnnotation({segments,label});state.draftId=null;$('addSegment').textContent='添加区间';$('segmentStart').value=start;$('segmentEnd').value=end;updateDraft();
  if(state.config.clipOnly)deck.clearBoundary();
}
function seek(delta) {deck.clearBoundary();deck.seek(delta);if(state.config.intervals&&!state.config.freeSegments){$('segmentStart').value=deck.seeking??deck.player.currentTime;updateDraft();}}

let deck=new MediaDeck([$ ('videoA'),$('videoB')],api,{
  onFramePreview:active=>{$('rateStatus').textContent=active ? '按所选倍速抽帧预览' : '';},
  onPreferences:(preferences,playing)=>{$('rate').value=String(preferences.rate);$('loop').classList.toggle('active',preferences.loop);$('mute').classList.toggle('active',preferences.muted);$('play').textContent=playing?'Ⅱ 暂停':'▶ 播放';$('autoplay').checked=preferences.autoplay;},
  onLoading:message=>{$('mediaOverlay').hidden=false;$('mediaOverlay').textContent=message;$('mediaOverlay').classList.remove('error');if(state.config)renderAnnotation();},
  onReady:(id,proxy,duration)=>{
    if(state.current?.id!==id)return;
    if(state.restorePlayback) {
      state.restorePlayback=false;
      try {
        const saved=Number(localStorage.getItem(projectKey(`playback.${id}`)));
        if(saved>0&&saved<duration)deck.seek(saved,true);
      } catch {}
    }
    $('mediaOverlay').hidden=true;$('previewKind').textContent=proxy?'兼容预览 · 导出使用原视频':'原视频预览 · 不改变源文件';state.current.duration=duration;$('clock').textContent=`${time(deck.player.currentTime)} / ${time(duration)}`;renderAnnotation();renderTimeline();
  },
  onError:message=>{$('mediaOverlay').hidden=false;$('mediaOverlay').textContent=message;$('mediaOverlay').classList.add('error');},
  onTime:(current,duration)=>{
    $('clock').textContent=`${time(current)} / ${time(duration)}`;if(duration>0){$('seek').value=100*current/duration;$('playhead').style.left=`${100*current/duration}%`;}
    if(state.config?.clipOnly&&Date.now()-playbackSavedAt>=3000){playbackSavedAt=Date.now();savePlaybackPoint();}
  }
});
$('mediaOverlay').onclick=()=>deck.play();$('play').onclick=()=>deck.toggle();$('loop').onclick=()=>deck.set('loop',!deck.preferences.loop);$('mute').onclick=()=>deck.set('muted',!deck.preferences.muted);$('rate').onchange=()=>{deck.set('rate',Number($('rate').value));$('rate').blur();};$('autoplay').onchange=()=>deck.set('autoplay',$('autoplay').checked);
$('back').onclick=()=>seek(-effectiveKeys().seekSeconds);$('forward').onclick=()=>seek(effectiveKeys().seekSeconds);
$('seek').oninput=()=>{deck.clearBoundary();deck.seek(Number($('seek').value)*deck.player.duration/100,true);};
$('previous').onclick=()=>{const next=nextVideo(-1);if(next)selectVideo(next.id);};$('next').onclick=()=>{const next=nextVideo(1);if(next)selectVideo(next.id);};
$('complete').onclick=complete;$('markReview').onclick=()=>patchAnnotation({status:'review'},true);$('addSegment').onclick=()=>addSegment().catch(error=>notice(error.message));
function captureBoundary(edge) {
  if(!deck.readyToReview)return;
  let point=deck.player.currentTime;
  const grid=eventCaptureGrid();
  if(grid) {
    const duration=state.info?.duration||deck.player.duration;
    const lastBoundary=Math.floor(duration/grid)*grid;
    point=(edge==='start'?Math.floor(point/grid):Math.ceil(point/grid))*grid;
    if(point>lastBoundary || (edge==='start'&&point===lastBoundary)) {
      notice('原片剩余不足一个 8 秒窗口，若需保留尾段，请手动填写时间。');
      return;
    }
  }
  $(edge==='start'?'segmentStart':'segmentEnd').value=Number(point.toFixed(3));
  updateDraft();
}
$('setStart').onclick=()=>captureBoundary('start');
$('setEnd').onclick=()=>{if(state.config.freeSegments)captureBoundary('end');};
$('segmentLabel').onchange=renderAnnotation;
$('segmentStart').onchange=()=>{updateDraft();deck.clearBoundary();deck.seek(Number($('segmentStart').value),true);};$('segmentEnd').onchange=updateDraft;
$('previewSegment').onclick=()=>{
  const start=Number($('segmentStart').value),end=Number($('segmentEnd').value);
  if(!deck.readyToReview||start<0||end<=start||end>deck.player.duration){notice('请先选好有效的起止时间');return;}
  deck.preview(start,end);
};
$('note').onblur=()=>{if(state.current&&$('note').value!==state.current.annotation.note)patchAnnotation({note:$('note').value});};
$('undo').onclick=async()=>{try{await flush();const result=await post('/api/undo');const video=state.videos.find(item=>item.id===result.id);if(video){video.annotation=result.annotation;selectVideo(video.id);}renderProgress();}catch(error){notice(error.message);}};
$('retryPreview').onclick=()=>deck.proxy(deck.slot,true);
let proxyAllTimer;
$('proxyAll').onclick=async()=>{try{await post('/api/proxy-all');$('proxyAll').disabled=true;const poll=async()=>{try{const job=await api('/api/proxy-all-status');$('proxyAllStatus').textContent=`${job.done||0}/${job.total||0} · 成功 ${job.ready||0} · 失败 ${job.failed||0}`;if(job.status==='running')proxyAllTimer=setTimeout(poll,1000);else{$('proxyAll').disabled=false;$('proxyAllStatus').textContent=job.message;}}catch(error){$('proxyAllStatus').textContent=error.message;$('proxyAll').disabled=false;}};clearTimeout(proxyAllTimer);poll();}catch(error){notice(error.message);}};
$('fullscreen').onclick=()=>{$('videoStage').requestFullscreen?.().catch(()=>notice('此浏览器暂不支持全屏'));};
for(const id of ['search','statusFilter','labelFilter','sort'])$(id).addEventListener(id==='search'?'input':'change',()=>{renderList(true);rememberWorkspace();deck.warm(nextVideo(1)?.id);});
$('labelSearch').oninput=renderAnnotation;
$('collapseList').onclick=()=>{document.body.classList.toggle('queue-hidden');try{localStorage.setItem('videoReviewer.v2.queueHidden',document.body.classList.contains('queue-hidden'));}catch{}};
try{document.body.classList.toggle('queue-hidden',localStorage.getItem('videoReviewer.v2.queueHidden')==='true');const width=Number(localStorage.getItem('videoReviewer.v2.queueWidth'));if(width>=200&&width<=420)document.documentElement.style.setProperty('--side',width+'px');}catch{}
$('resizeHandle').onpointerdown=event=>{event.preventDefault();const handle=event.currentTarget;handle.setPointerCapture(event.pointerId);handle.onpointermove=e=>{const width=Math.min(420,Math.max(200,e.clientX));document.documentElement.style.setProperty('--side',width+'px');try{localStorage.setItem('videoReviewer.v2.queueWidth',width);}catch{}};handle.onpointerup=()=>handle.onpointermove=null;};
$('resizeHandle').onkeydown=event=>{if(!['ArrowLeft','ArrowRight'].includes(event.key))return;event.preventDefault();const width=$('videoList').clientWidth+(event.key==='ArrowRight'?10:-10);document.documentElement.style.setProperty('--side',Math.min(420,Math.max(200,width))+'px');};
function adopt(document, keepCurrent=true) {
  const id=keepCurrent?state.current?.id:null;
  state.config=document.config;state.videos=document.videos;state.seq=Math.max(state.seq,document.seq);state.document=document;
  state.liveSeq=document.seq;state.liveInstance=document.liveInstance;
  try{state.personal=JSON.parse(localStorage.getItem(projectKey('keys'))||'{}');validKeys(effectiveKeys());}catch{state.personal={};}
  $('projectName').textContent=state.config.name;$('projectName').title=document.source;
  const selected=$('labelFilter').value;
  $('labelFilter').innerHTML='<option value="">全部标签</option>'+state.config.labels.map(item=>`<option value="${item.id}">${escapeText(item.name)}</option>`).join('');$('labelFilter').value=selected;
  $('segmentLabel').innerHTML=state.config.labels.filter(item=>item.active&&!state.config.negativeLabels.includes(item.id)).map(item=>`<option value="${item.id}">${escapeText(item.name)}</option>`).join('');
  if(!$('segmentLabel').options.length)$('segmentLabel').innerHTML=state.config.labels.filter(item=>item.active).map(item=>`<option value="${item.id}">${escapeText(item.name)}</option>`).join('');
  $('views').innerHTML='<option value="">已保存视图…</option>'+document.views.map((view,index)=>`<option value="${index}">${escapeText(view.name)}</option>`).join('');
  $('back').textContent=`−${effectiveKeys().seekSeconds}s`;$('forward').textContent=`+${effectiveKeys().seekSeconds}s`;
  $('shortcutHelp').innerHTML=Object.entries(effectiveKeys().shortcuts).filter(([,key])=>key).map(([action,key])=>`<span><kbd>${keyName(key)}</kbd> ${escapeText(ACTIONS[action]||action)}</span>`).join('');
  let resume=null;
  if(!keepCurrent){let local;try{local=JSON.parse(localStorage.getItem(projectKey('workspace'))||'null');}catch{}resume=chooseWorkspace(document,local);if(resume){applyFilters(resume.filters);state.workspace=resume;}}
  renderProgress();
  const current=state.videos.find(item=>item.id===(id||resume?.id||document.cursor))||state.videos.find(item=>item.annotation.status==='pending')||state.videos[0];
  if(current)selectVideo(current.id);else{$('mediaOverlay').textContent='当前目录没有视频，可在项目设置添加输入目录';renderList();}
  if(document.warning)notice(document.warning,true);
  else if(document.inputWarnings?.length)notice(document.inputWarnings.join('；'),true);
  else if(document.metadataWarning)notice(document.metadataWarning,true);
  else if(document.missing.length)notice(`有 ${document.missing.length} 个已记录视频不在当前目录中；标注保留。请检查挂载或额外输入目录。`,true);
}
async function refresh() {await flush();adopt(await api('/api/project'));}

// LIVE_MERGE_BEGIN — also exercised without a browser in tests/live-sync.test.cjs.
function mergeLiveAnnotations(videos, changes, protectedIds=new Set()) {
  const byId=new Map(videos.map(video=>[video.id,video]));let changed=false;
  for(const item of changes) {
    const video=byId.get(item.id);
    if(!video||protectedIds.has(item.id)||item.annotation.revision<=video.annotation.revision)continue;
    video.annotation=item.annotation;video.label=item.annotation.label;changed=true;
  }
  return changed;
}
// LIVE_MERGE_END
let liveTimer;
function liveBusy() {
  return state.pending.length||state.draining||state.failed||state.exportRunning||document.querySelector('dialog[open]')||
    (document.activeElement===$('note')&&state.current&&$('note').value!==state.current.annotation.note);
}
async function pollLive() {
  if(state.liveStopped)return;
  let timeout;
  try {
    if(!state.config||liveBusy()||document.hidden)return;
    const controller=new AbortController();timeout=setTimeout(()=>controller.abort(),8000);
    const data=await api(`/api/project-live?after=${state.liveSeq||0}&instance=${encodeURIComponent(state.liveInstance||'')}&configRevision=${state.config.revision||0}&round=${state.document.round}`,{signal:controller.signal});
    // A local edit may have begun during the request. Do not consume this
    // cursor until it is safe: the next poll must replay the missed changes.
    if(liveBusy()||state.liveStopped)return;
    if(data.projectId!==state.config.id){$('liveState').textContent='项目已切换，请刷新';return;}
    if(data.reset){adopt(await api('/api/project'));return;}
    const changed=mergeLiveAnnotations(state.videos,data.changes);
    state.liveSeq=data.seq;state.liveInstance=data.instance;
    state.connectionLost=false;
    if(state.workspaceUnsynced&&Date.now()-(state.workspaceRetryAt||0)>10000){state.workspaceRetryAt=Date.now();saveBrowseRemote(state.workspace);}
    if(changed){renderProgress();renderList();renderAnnotation();}
    $('progressText').title=state.config.labels.map(label=>`${label.name} ${data.labels[label.id]||0}`).join(' · ');
    $('liveState').textContent=`实时 ${data.counts.done+data.counts.review}/${data.total}`;$('liveState').title=`每2秒同步；${data.counts.done}完成，${data.counts.review}待复核；最近成功 ${new Date().toLocaleTimeString()}`;
  } catch(error) {
    if(!state.liveStopped){$('liveState').textContent='同步重连中';$('liveState').title=error.message;if(!state.connectionLost){notice('审核服务连接中断。浏览断点和未保存标注在本机保留；恢复服务后刷新可继续。',true);state.connectionLost=true;}}
  } finally {
    clearTimeout(timeout);
    if(!state.liveStopped)liveTimer=setTimeout(pollLive,2000);
  }
}
$('rescan').onclick=async()=>{try{await flush();adopt(await post('/api/rescan'));notice('列表已刷新，原标注保留');}catch(error){notice(error.message);}};
$('saveView').onclick=async()=>{const name=prompt('视图名称，例如“设备 A 的未审核视频”');if(!name)return;try{const views=[...state.document.views,{name,search:$('search').value,status:$('statusFilter').value,label:$('labelFilter').value,sort:$('sort').value}];await post('/api/views',{views});state.document.views=views;$('views').innerHTML='<option value="">已保存视图…</option>'+views.map((view,index)=>`<option value="${index}">${escapeText(view.name)}</option>`).join('');}catch(error){notice(error.message);}};
$('views').onchange=()=>{const view=state.document.views[Number($('views').value)];if(!view||$('views').value==='')return;$('search').value=view.search;$('statusFilter').value=view.status;$('labelFilter').value=view.label;$('sort').value=view.sort;renderList(true);rememberWorkspace();};

// Project settings are edited as a draft; Cancel never mutates saved rules.
function showTab(name) {document.querySelectorAll('[data-tab]').forEach(element=>element.classList.toggle('active',element.dataset.tab===name));document.querySelectorAll('[data-pane]').forEach(element=>element.hidden=element.dataset.pane!==name);}
document.querySelectorAll('[data-tab]').forEach(element=>element.onclick=()=>showTab(element.dataset.tab));
document.querySelectorAll('[data-close]').forEach(button=>button.onclick=()=>$(button.dataset.close).close());
async function openSettings(tab='labels') {
  try {
    clearTimeout(cursorTimer);await flush();const document=await api('/api/project');state.seq=document.seq;state.document=document;state.settings=clone(document.config);state.keys=projectKeys(state.settings);
    populateSettings();
    try{$('showPriors').checked=localStorage.getItem(projectKey('showPriors'))!=='false';}catch{}
    $('settingsError').textContent='';renderLabelEditor();renderKeyEditor();loadMetadataFields(document);showTab(tab);$('settingsDialog').showModal();
  }catch(error){notice(error.message);}
}
function projectKeys(config) {return {shortcuts:clone(config.shortcuts),labels:Object.fromEntries(config.labels.filter(item=>item.active).map(item=>[item.id,item.key])),seekSeconds:config.seekSeconds};}
function populateSettings() {
    $('configName').value=state.settings.name;$('configTags').value=state.settings.tags.join(', ');
    for(const [id,key] of Object.entries({configIntervals:'intervals',configFree:'freeSegments',configSnap:'snapKeyframes',configQuick:'quickSubmit',configFlat:'clipFlat',configClipOnly:'clipOnly'}))$(id).checked=state.settings[key];
    for(const [id,key] of Object.entries({configSeconds:'segmentSeconds',configExport:'exportMode',configOutput:'output',configClipOutput:'clipOutput',configCutMode:'clipCutMode'}))$(id).value=state.settings[key];
    $('configCutMode').onchange();
    $('configInputs').value=state.settings.inputs.join('\n');$('configWhole').value=state.settings.wholeLabels.join(',');$('configNegative').value=state.settings.negativeLabels.join(',');$('configSeek').value=state.keys.seekSeconds;$('deviceRegex').value=state.settings.deviceRegex||'';
}
$('configCutMode').onchange=()=>{$('configSnap').disabled=$('configCutMode').value==='precise';};
function renderLabelEditor() {
  $('labelEditor').innerHTML=state.settings.labels.map((item,index)=>`<div class="label-edit-row" data-index="${index}"><input type="checkbox" data-field="active" ${item.active?'checked':''} aria-label="启用 ${escapeText(item.name)}"><input type="color" data-field="color" value="${item.color}" aria-label="颜色"><div class="name-fields"><input data-field="name" value="${escapeText(item.name)}" aria-label="标签名称"><input data-field="description" value="${escapeText(item.description)}" placeholder="判定说明" aria-label="标签说明"></div><input class="shortcut-key" data-field="key" value="${keyName(item.key===' '? 'space':item.key)}" readonly aria-label="标签快捷键"><input data-field="folder" value="${escapeText(item.folder)}" title="标签 ID：${item.id}" aria-label="输出子目录"><button data-delete="${index}" title="删除未使用标签；已使用标签请停用">×</button></div>`).join('');
  $('destinationEditor').innerHTML=state.settings.labels.map(item=>`<label class="field">${escapeText(item.name)} 的独立目录（空表示默认）<input data-destination="${item.id}" value="${escapeText(state.settings.destinations[item.id]||'')}"></label>`).join('');
  document.querySelectorAll('#labelEditor [data-field]').forEach(input=>{const item=state.settings.labels[Number(input.closest('[data-index]').dataset.index)];const field=input.dataset.field;if(field==='key')input.onkeydown=event=>{event.preventDefault();event.stopPropagation();if(event.key==='Delete'||event.key==='Backspace')item.key='';else if(event.key.length===1&&!event.ctrlKey&&!event.metaKey&&!event.altKey)item.key=event.key.toLowerCase();state.keys.labels[item.id]=item.key;input.value=keyName(item.key);};else input.oninput=()=>item[field]=field==='active'?input.checked:input.value;});
}
$('labelEditor').onclick=event=>{const index=event.target.dataset.delete;if(index===undefined)return;const item=state.settings.labels[Number(index)];if(state.videos.some(video=>video.annotation.label===item.id||video.annotation.segments.some(segment=>segment.label===item.id))){$('settingsError').textContent='该标签已使用，请取消启用，不要删除';return;}state.settings.labels.splice(Number(index),1);delete state.keys.labels[item.id];state.settings.wholeLabels=state.settings.wholeLabels.filter(id=>id!==item.id);state.settings.negativeLabels=state.settings.negativeLabels.filter(id=>id!==item.id);$('configWhole').value=state.settings.wholeLabels.join(',');$('configNegative').value=state.settings.negativeLabels.join(',');renderLabelEditor();renderKeyEditor();};
$('newLabel').onclick=()=>{const id=`label_${uid().replace(/-/g,'').slice(0,12)}`;state.settings.labels.push({id,name:'新标签',description:'',color:'#86afe9',key:'',folder:id,active:true});renderLabelEditor();};
function captureKey(event) {if(event.ctrlKey||event.metaKey||event.altKey)return null;if(['Shift','Control','Alt','Meta','Tab','Escape','CapsLock'].includes(event.key))return null;return event.key===' '?'space':event.key.toLowerCase();}
function renderKeyEditor() {
  state.keys.labels=Object.fromEntries(state.settings.labels.filter(item=>item.active).map(item=>[item.id,state.keys.labels[item.id]??item.key]));
  const fields=[...Object.entries(ACTIONS).map(([id,name])=>({id,name,kind:'shortcuts'})),...state.settings.labels.filter(item=>item.active).map(item=>({id:item.id,name:item.name,kind:'labels'}))];
  $('shortcutEditor').innerHTML=fields.map(field=>`<label>${escapeText(field.name)}<input class="shortcut-key" readonly data-kind="${field.kind}" data-action="${field.id}" value="${keyName(state.keys[field.kind][field.id])}" aria-label="${escapeText(field.name)}的快捷键"></label>`).join('');
  document.querySelectorAll('#shortcutEditor input').forEach(input=>input.onkeydown=event=>{event.preventDefault();event.stopPropagation();const key=event.key==='Delete'?'':captureKey(event);if(key===null)return;const before=state.keys[input.dataset.kind][input.dataset.action];state.keys[input.dataset.kind][input.dataset.action]=key;try{validKeys(state.keys);$('settingsError').textContent='';input.value=keyName(key);}catch(error){state.keys[input.dataset.kind][input.dataset.action]=before;$('settingsError').textContent=error.message;}});
}
function readConfig() {
  const config=clone(state.settings);config.name=$('configName').value;config.tags=$('configTags').value.split(/[,，]/).map(item=>item.trim()).filter(Boolean);
  for(const [id,key] of Object.entries({configIntervals:'intervals',configFree:'freeSegments',configSnap:'snapKeyframes',configQuick:'quickSubmit',configFlat:'clipFlat',configClipOnly:'clipOnly'}))config[key]=$(id).checked;
  for(const [id,key] of Object.entries({configSeconds:'segmentSeconds',configExport:'exportMode',configOutput:'output',configClipOutput:'clipOutput',configCutMode:'clipCutMode'}))config[key]=$(id).value;
  config.inputs=$('configInputs').value.split('\n').map(item=>item.trim()).filter(Boolean);config.wholeLabels=$('configWhole').value.split(',').map(item=>item.trim()).filter(Boolean);config.negativeLabels=$('configNegative').value.split(',').map(item=>item.trim()).filter(Boolean);
  config.seekSeconds=Number($('configSeek').value);config.shortcuts=clone(state.keys.shortcuts);
  for(const label of config.labels) {if(state.keys.labels[label.id]!==undefined)label.key=state.keys.labels[label.id];}
  config.destinations={};document.querySelectorAll('[data-destination]').forEach(input=>{if(input.value.trim())config.destinations[input.dataset.destination]=input.value.trim();});
  config.deviceRegex=$('deviceRegex').value.trim();if(config.deviceRegex)new RegExp(config.deviceRegex);
  return config;
}
$('settings').onclick=()=>openSettings();$('playbackSettings').onclick=()=>$('playbackDialog').showModal();$('openKeys').onclick=()=>{$('playbackDialog').close();openSettings('keys');};
$('saveConfig').onclick=async()=>{try{await flush();const config=readConfig();const fresh=await api('/api/project');adopt(await post('/api/project-config',{seq:fresh.seq,configRevision:state.settings.revision||0,config}));$('settingsDialog').close();notice('项目规则已保存，原有标注保留');}catch(error){$('settingsError').textContent=error.message;}};
$('savePersonalKeys').onclick=()=>{try{state.keys.seekSeconds=Number($('configSeek').value);if(!Number.isFinite(state.keys.seekSeconds)||state.keys.seekSeconds<.04||state.keys.seekSeconds>86400)throw new Error('跳转秒数需在 0.04–86400 之间');validKeys(state.keys);state.personal=clone(state.keys);localStorage.setItem(projectKey('keys'),JSON.stringify(state.personal));$('settingsError').textContent='个人快捷键已保存；不影响同事的项目默认值';$('back').textContent=`−${effectiveKeys().seekSeconds}s`;$('forward').textContent=`+${effectiveKeys().seekSeconds}s`;renderAnnotation();}catch(error){$('settingsError').textContent=error.message;}};
$('resetPersonalKeys').onclick=()=>{state.personal={};localStorage.removeItem(projectKey('keys'));state.keys=clone(effectiveKeys());$('configSeek').value=state.keys.seekSeconds;renderKeyEditor();renderAnnotation();};
function download(name,data) {const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const anchor=document.createElement('a');anchor.href=url;anchor.download=name;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
$('saveReusableRule').onclick=async()=>{try{const config=readConfig();const name=prompt('配置名称',config.name||'');if(!name?.trim())return;const library=await api('/api/rule-templates');if(library.templates.some(t=>t.name===name.trim())&&!confirm('替换同名配置？已有项目不受影响。'))return;await post('/api/rule-templates',{name:name.trim(),config,revision:library.revision});$('settingsError').textContent='已保存为常用配置，新项目可直接选择；当前项目仍需单独保存规则';}catch(error){$('settingsError').textContent=error.message;}};
$('exportTemplate').onclick=()=>{try{const config=readConfig();for(const key of ['id','metadataConfig','destinations','inputs'])delete config[key];config.output='output';config.clipOutput='output/clips';download('video-reviewer-template.json',config);}catch(error){$('settingsError').textContent=error.message;}};
$('importTemplate').onchange=async event=>{try{const template=JSON.parse(await event.target.files[0].text());if(template.version!==2||!Array.isArray(template.labels))throw new Error('不是有效的 v2 规则模板');state.settings={...state.settings,...template,id:state.config.id,destinations:state.settings.destinations,inputs:state.settings.inputs,metadataConfig:state.settings.metadataConfig};state.keys=projectKeys(state.settings);populateSettings();renderLabelEditor();renderKeyEditor();$('settingsError').textContent='模板已载入草稿，点击保存才生效；已有标签不可删除';}catch(error){$('settingsError').textContent=error.message;}event.target.value='';};
$('showPriors').onchange=()=>{localStorage.setItem(projectKey('showPriors'),$('showPriors').checked);renderMetadata();};
$('newRound').onclick=async()=>{if(!confirm('保留标签和片段，将全部视频作为新一轮未审核内容继续复核？'))return;try{await flush();adopt(await post('/api/new-round'));$('settingsDialog').close();notice('新一轮已开始，原标签与区间保留');}catch(error){$('settingsError').textContent=error.message;}};

function loadMetadataFields(document) {
  const config=document.metadataConfig||{};state.csvColumns=document.metadataColumns||[];$('csvPath').value=document.metadataCsv||'';
  populateColumns(config);$('metadataSummary').textContent=`已匹配 ${document.metadataMatched||0}/${document.videos.length}；冲突 ${document.metadataConflicts||0}。CSV 不会写入修改。`;
}
function populateColumns(config={}) {
  for(const id of ['csvFile','csvDevice','csvLabel1','csvLabel2','csvLabel3'])$(id).innerHTML='<option value="">不选择</option>'+state.csvColumns.map(column=>`<option value="${escapeText(column)}">${escapeText(column)}</option>`).join('');
  $('csvFile').value=config.fileColumn||'';$('csvDevice').value=config.deviceColumn||'';(config.labelColumns||[]).slice(0,3).forEach((column,index)=>$('csvLabel'+(index+1)).value=column);
}
  $('readCsv').onclick=async()=>{try{const data=await api('/api/csv-columns?'+new URLSearchParams({path:$('csvPath').value}));state.csvColumns=data.columns;populateColumns(data.guess||{});}catch(error){$('settingsError').textContent=error.message;}};
async function applyMetadata(payload) {try{await flush();const document=await post('/api/metadata-config',payload);adopt(document);loadMetadataFields(document);state.settings.metadataConfig=document.config.metadataConfig;state.settings.revision=document.config.revision;notice('CSV 对照已更新；人工标注没有改变');}catch(error){$('settingsError').textContent=error.message;}}
$('applyCsv').onclick=()=>applyMetadata({path:$('csvPath').value,fileColumn:$('csvFile').value,deviceColumn:$('csvDevice').value,labelColumns:[$('csvLabel1').value,$('csvLabel2').value,$('csvLabel3').value].filter(Boolean)});
$('autoCsv').onclick=()=>applyMetadata({auto:true});$('disableCsv').onclick=()=>applyMetadata({disabled:true});

async function browseFolder(target,mode='directory') {state.folderTarget=target;state.folderMode=mode;$('folderTitle').textContent=mode==='csv'?'选择 CSV 文件':'选择目录';$('chooseFolder').hidden=mode==='csv';$('folderDialog').showModal();await loadFolder($(target).value||state.document.source);}
async function loadFolder(path) {
  try {
    const data=await api((state.folderMode==='csv'?'/api/csv-browser':'/api/directories')+'?'+new URLSearchParams({path}));state.folder=data;$('folderPath').value=data.path;$('folderSelection').textContent=data.path;$('parentFolder').disabled=!data.parent;$('folderError').textContent='';
    $('folderList').innerHTML=data.directories.map(item=>`<button class="folder-entry" data-folder="${escapeText(item.path)}">▸ ${escapeText(item.name)}</button>`).join('')+(data.csvFiles||[]).map(item=>`<button class="folder-entry" data-file="${escapeText(item.path)}">▦ ${escapeText(item.name)}</button>`).join('');
  }catch(error){$('folderError').textContent=error.message;}
}
document.querySelectorAll('[data-browse]').forEach(button=>button.onclick=()=>browseFolder(button.dataset.browse));$('browseCsv').onclick=()=>browseFolder('csvPath','csv');$('goFolder').onclick=()=>loadFolder($('folderPath').value);$('parentFolder').onclick=()=>loadFolder(state.folder.parent);$('folderPath').onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();loadFolder(event.target.value);}};
$('folderList').onclick=event=>{const button=event.target.closest('button');if(button?.dataset.folder)loadFolder(button.dataset.folder);else if(button?.dataset.file){$('csvPath').value=button.dataset.file;$('folderDialog').close();$('readCsv').click();}};
$('chooseFolder').onclick=()=>{$(state.folderTarget).value=state.folder.path;$('folderDialog').close();};

let exportTimer, exportView=0;
const historyButton=document.createElement('button');historyButton.id='organizeHistory';historyButton.textContent='整理历史';$('organize').before(historyButton);
function renderExportJob(job) {
  $('exportProgress').value=job.total?100*job.done/job.total:0;
  $('exportMessage').textContent=job.status==='running'?`${job.done}/${job.total} 已处理 · 失败 ${job.failureCount||0} · ${job.name||'准备中'}`:job.message;
  const bytes=job.phaseBytes?` · 本阶段 ${(job.phaseBytes/1048576).toFixed(1)} MB${job.size?` / ${(job.size/1048576).toFixed(1)} MB`:''}`:'';
  $('exportPhase').textContent=job.status==='running'?`${job.phase||'准备整理'}${bytes} · 已用 ${job.elapsedSeconds||0} 秒${job.idleSeconds>=10?' · 正在等待磁盘/网络响应，请勿重复启动':''}`:'确认后重新检查可继续导出新增区间。';
  $('exportedClips').hidden=!state.config.intervals || job.status==='running';
  $('exportErrors').textContent=(job.failures||[]).map(item=>`${item.name}\n${item.phase?item.phase+'：':''}${item.error}`).join('\n\n')+(job.failuresTruncated?`\n仅展示前 50 条，共 ${job.failureCount} 条；可下载完整清单。`:'');
  $('downloadExportErrors').hidden=!job.failureCount;$('startExport').disabled=job.status==='running';$('startExport').textContent=job.status==='running'?'整理中…':'重新检查 / 继续';
}
async function showExport() {
  clearTimeout(cursorTimer); // Navigation position is not part of the confirmed file plan.
  const view=++exportView;clearTimeout(exportTimer);$('exportHistoryDialog').close();if(!$('exportDialog').open)$('exportDialog').showModal();
  state.exportPlan=null;$('startExport').disabled=true;$('startExport').textContent='准备中…';$('exportCounts').textContent='';$('exportErrors').textContent='';$('downloadExportErrors').hidden=true;$('exportProgress').removeAttribute('value');$('exportMessage').textContent='正在准备计划，等待未保存标签确认…';$('exportPhase').textContent='此窗口可关闭；关闭窗口不会中断已经开始的整理。';
  $('exportedClips').hidden=!state.config.intervals;
  $('exportDescription').textContent=state.config.clipOnly
    ?`只导出已选区间，保留原视频。输出：${state.config.clipOutput}`
    :(state.config.exportMode==='move'?'确认后移动已完成整段视频；区间导出保留原视频。':'确认后复制整段视频或导出区间；原视频保留。')+` 输出：${state.config.output}`;
  try {
    const job=await api('/api/export-status');if(view!==exportView)return;
    if(job.status==='running'){state.exportRunning=true;renderExportJob(job);pollExport();return;}
    await flush();const plan=await api('/api/export-plan');if(view!==exportView)return;
    state.exportRunning=false;state.exportPlan=plan;$('exportCounts').innerHTML=Object.entries(plan.counts).map(([label,count])=>`<span class="badge">${escapeText(labelName(label))}：${count}</span>`).join('');$('exportProgress').value=0;$('exportMessage').textContent=plan.message;$('exportErrors').textContent=plan.conflicts.join('\n');$('startExport').disabled=!!plan.conflicts.length||!(plan.itemCount+plan.checkCount);$('startExport').textContent='确认整理';
  }catch(error){if(view===exportView){$('exportProgress').value=0;$('exportErrors').textContent=error.message;$('startExport').textContent='重新检查';$('startExport').disabled=false;}}
}
async function pollExport() {
  clearTimeout(exportTimer);
  try {
    const job=await api('/api/export-status');if(job.status==='idle')return;renderExportJob(job);
    if(job.status==='running'){state.exportRunning=true;exportTimer=setTimeout(pollExport,750);}
    else {const wasRunning=state.exportRunning;state.exportRunning=false;state.exportPlan=null;if(wasRunning){adopt(await api('/api/project'));historyButton.textContent=job.failureCount?`整理历史 · ${job.failureCount} 失败`:'整理历史';}}
  }catch(error){$('exportErrors').textContent=error.message;if(state.exportRunning)exportTimer=setTimeout(pollExport,2000);}
}
$('organize').onclick=showExport;$('startExport').onclick=async()=>{
  if(state.exportRunning)return;if(!state.exportPlan){showExport();return;}
  const plan=state.exportPlan;$('startExport').disabled=true;$('startExport').textContent='正在提交…';$('exportMessage').textContent='正在保存批次并启动，等待磁盘响应；请勿重复点击。';$('exportProgress').removeAttribute('value');state.exportRunning=true;
  try {await flush();await post('/api/export',{seq:plan.seq});state.exportPlan=null;pollExport();}
  catch(error){state.exportPlan=null;try{const job=await api('/api/export-status');if(job.status==='running'){pollExport();return;}}catch{}state.exportRunning=false;$('startExport').disabled=false;$('startExport').textContent='重新检查';$('exportErrors').textContent=error.message;$('exportProgress').value=0;}
};
async function showExportHistory() {
  ++exportView;clearTimeout(exportTimer);$('exportDialog').close();if(!$('exportHistoryDialog').open)$('exportHistoryDialog').showModal();$('exportHistoryHint').textContent='正在读取项目中的整理记录…';$('exportHistoryList').textContent='';
  try {const data=await api('/api/export-history');$('exportHistoryHint').textContent=data.message;$('exportHistoryList').innerHTML=data.runs.length?data.runs.map(run=>`<article class="export-run"><div class="section-title"><span>${escapeText(({done:'已完成',error:'有失败项',interrupted:'上次中断',running:'正在整理',legacy:'旧版记录'})[run.status]||run.status)}</span><span class="muted">${run.startedAt?escapeText(new Date(run.startedAt*1000).toLocaleString()):'旧版时间未记录'}</span></div><p>总计 ${run.total} · 新整理 ${run.succeeded||0} · 已核验 ${run.verified||0} · 失败 ${run.failureCount||0}${run.status==='interrupted'?` · 未处理 ${Math.max(0,run.total-run.done)}`:''}</p>${run.output?`<p class="hint">输出：${escapeText(run.output)}</p>`:''}${run.message?`<p class="hint">${escapeText(run.message)}</p>`:''}${run.failures?.length?`<details><summary>查看失败记录（最多 50 条）</summary><div class="error-list">${run.failures.map(item=>escapeText(item.name+'：'+item.error)).join('\n\n')}</div></details>`:''}</article>`).join(''):'<p class="hint">暂无整理记录。旧标签仍保存在项目中，可以直接检查并开始整理。</p>';}catch(error){$('exportHistoryHint').textContent=error.message;}
}
historyButton.onclick=$('openExportHistory').onclick=showExportHistory;$('continueExport').onclick=showExport;
$('downloadExportErrors').onclick=async()=>{try{download('video-reviewer-export-errors.json',await api('/api/export-errors'));}catch(error){$('exportErrors').textContent=error.message;}};

$('saveState').onclick=()=>{if(!state.failed)return;$('failedSaves').innerHTML=state.pending.map(item=>`<p>${escapeText(state.videos.find(video=>video.id===item.id)?.name||item.id)}：${escapeText(item.error||'排队中')}</p>`).join('');$('failureDialog').showModal();};
$('retrySaves').onclick=async()=>{if(state.pending.some(item=>item.conflict)){notice('存在修改冲突，不能自动覆盖。请下载未保存记录，刷新后确认服务器版本再重新标注。',true);return;}state.failed=false;await drain();if(!state.failed)$('failureDialog').close();};$('downloadFailed').onclick=()=>download('video-reviewer-unsaved.json',{projectId:state.config.id,records:state.pending});
const resolveButton=document.createElement('button');resolveButton.textContent='采用服务器版本解决冲突';$('failureDialog').querySelector('.dialog-footer').append(resolveButton);
resolveButton.onclick=async()=>{const ids=new Set(state.pending.filter(item=>item.conflict).map(item=>item.id));if(!ids.size){notice('没有版本冲突；连接错误请重试保存');return;}if(!confirm('将先下载本地未保存记录，再采用服务器上的这些视频标注。其他视频的排队记录保留。是否继续？'))return;download('video-reviewer-unsaved.json',{projectId:state.config.id,records:state.pending});try{const document=await api('/api/project');state.pending=state.pending.filter(item=>!ids.has(item.id));state.failed=false;adopt(document);for(const task of state.pending){const video=state.videos.find(item=>item.id===task.id);if(video)video.annotation={...task.annotation,revision:task.revision+1};}persistPending();await drain();renderAnnotation();renderList();renderProgress();if(!state.failed)$('failureDialog').close();}catch(error){notice(error.message,true);}};
$('switchProject').onclick=async()=>{try{clearTimeout(cursorTimer);await flush();await post('/api/project-switch');deck.dispose();location.assign('/');}catch(error){notice(error.message);}};
$('quit').onclick=async()=>{try{await flush();if(!confirm('退出工具并释放服务端口？已保存进度会保留。'))return;await post('/api/shutdown');deck.dispose();$('mediaOverlay').hidden=false;$('mediaOverlay').textContent='工具已退出，进度已保存。下次重新运行程序即可继续。';}catch(error){notice(error.message);}};
document.addEventListener('keydown',event=>{
  if(event.ctrlKey||event.altKey||event.metaKey||document.querySelector('dialog[open]')||event.target.closest('input,textarea,select,[contenteditable=true]'))return;
  const key=captureKey(event);if(!key||!state.config)return;
  const keys=effectiveKeys(),label=Object.entries(keys.labels).find(([,value])=>value===key)?.[0],action=Object.entries(keys.shortcuts).find(([,value])=>value===key)?.[0];
  if(!label&&!action)return;if(event.repeat&&!['back','forward','stepBack','stepForward'].includes(action))return;event.preventDefault();
  if(label){chooseLabel(label);return;}
  const actions={play:()=>deck.toggle(),loop:()=>deck.set('loop',!deck.preferences.loop),back:()=>seek(-keys.seekSeconds),forward:()=>seek(keys.seekSeconds),stepBack:()=>seek(-1),stepForward:()=>seek(1),previous:()=>$('previous').click(),next:()=>$('next').click(),addSegment:()=>addSegment().catch(error=>notice(error.message)),complete,undo:()=>$('undo').click(),review:()=>patchAnnotation({status:'review'},true)};
  Object.assign(actions,{settings:()=>$('settings').click(),organize:()=>$('organize').click(),search:()=>$('search').focus(),rescan:()=>$('rescan').click(),proxy:()=>$('retryPreview').click(),proxyAll:()=>post('/api/proxy-all').then(()=>notice('已开始后台兼容，当前视频优先')).catch(error=>notice(error.message)),fullscreen:()=>$('fullscreen').click(),mute:()=>$('mute').click(),setStart:()=>$('setStart').click(),setEnd:()=>$('setEnd').click(),previewSegment:()=>$('previewSegment').click(),saveView:()=>$('saveView').click(),switchProject:()=>$('switchProject').click(),clearLabel:()=>patchAnnotation({label:null,status:'pending'}),previousDevice:()=>moveDevice(-1),nextDevice:()=>moveDevice(1)});
  actions[action]?.();
});
function moveDevice(delta) {const current=device(state.current),devices=[...new Set(ordered().map(device).filter(Boolean))];const index=devices.indexOf(current)+delta;if(index>=0&&index<devices.length){$('search').value=devices[index];renderList();const video=filtered()[0];if(video)selectVideo(video.id);}}
addEventListener('beforeunload',event=>{if(state.pending.length){event.preventDefault();event.returnValue='';}});
addEventListener('pagehide',()=>{savePlaybackPoint();state.liveStopped=true;clearTimeout(liveTimer);clearTimeout(cursorTimer);if(state.workspace)saveBrowseRemote(state.workspace,true);deck.dispose();});
async function init() {
  const document=await api('/api/project');adopt(document,false);
  try{state.pending=JSON.parse(localStorage.getItem(projectKey('pending'))||'[]');if(!Array.isArray(state.pending))state.pending=[];}catch{state.pending=[];}
  for(const task of state.pending){const video=state.videos.find(item=>item.id===task.id);if(video)video.annotation={...task.annotation,revision:task.revision+1};}
  if(state.pending.length){renderAnnotation();renderProgress();renderList();notice(`恢复 ${state.pending.length} 条上次未确认保存的记录，正在重试`);drain();}
  updateSaveState();
  state.liveStopped=false;pollLive();
  if(document.migration.imported)notice(`已迁入 ${document.migration.imported} 条旧进度，旧文件保留。目录原分类与本轮完成状态已分开。`);
  const warnings=[document.warning,document.metadataWarning,...(document.migration.warnings||[])].filter(Boolean);if(warnings.length)notice(warnings.slice(0,4).join('；'),true);
  api('/api/export-history').then(data=>{const latest=data.runs[0];if(latest&&(latest.failureCount||latest.status==='interrupted')){historyButton.textContent='整理历史 · 待处理';if(!warnings.length)notice('检测到上次整理有失败或中断。点击“整理历史”可查看并继续，已保存标签保留。',true);}return api('/api/export-status');}).then(job=>{if(job.status==='running'){state.exportRunning=true;pollExport();}}).catch(()=>{});
}
init().catch(error=>{$('mediaOverlay').textContent=`打开项目失败：${error.message}`;$('mediaOverlay').classList.add('error');});
