// CouchCrew content script — runs on Prime Video / Disney+ and syncs the page's <video> with the room.
(() => {
  if (window.__couchcrew) return;
  window.__couchcrew = true;

  const REACTIONS = ['😂', '😱', '😭', '🔥', '❤️', '👀'];
  const PAUSES = [
    { id: 'bathroom', label: '🚽 Bathroom', text: 'is on a bathroom break' },
    { id: 'snacks', label: '🍿 Snacks', text: 'is grabbing snacks' },
    { id: 'call', label: '📞 Call', text: 'is taking a call' },
    { id: 'wait', label: '✋ Hold up', text: 'said hold up!' },
  ];
  const COFFEE = 'mailto:clint@youngrichfamous.co.za?subject=' + encodeURIComponent('☕ Coffee for CouchCrew') + '&body=' + encodeURIComponent('Hi Clint, I love CouchCrew and want to buy you a coffee! How can I donate?');
  const H = location.hostname;
  const SITE = [
    ['netflix', 'Netflix'], ['primevideo', 'Prime Video'], ['amazon.', 'Prime Video'], ['disneyplus', 'Disney+'],
    ['hulu', 'Hulu'], ['max.com', 'Max'], ['hbomax', 'HBO Max'], ['tv.apple', 'Apple TV+'], ['paramountplus', 'Paramount+'],
    ['peacocktv', 'Peacock'], ['youtube', 'YouTube'], ['crunchyroll', 'Crunchyroll'], ['showmax', 'Showmax'],
    ['tubitv', 'Tubi'], ['pluto.tv', 'Pluto TV'], ['plex.tv', 'Plex'], ['mubi', 'MUBI'], ['vimeo', 'Vimeo'], ['localhost', 'Test page'],
  ].find(([k]) => H.includes(k))?.[1] || H;
  const IS_NETFLIX = H.includes('netflix');
  const WATCH = { tv: ['📺', 'watching on TV'], phone: ['📱', 'watching on phone app'], chat: ['💬', 'just chatting'] };
  const MAX_VOICE_SEC = 60;
  const DRIFT_LIMIT = 2; // seconds before we correct someone's position

  let cfg = {};
  let ws = null, me = null, members = [], reconnectTimer = null;
  let video = null;
  let suppressUntil = 0; // ignore video events we caused ourselves
  let expectSeek = false; // a seek we started may finish late on slow streams
  let pauseInfo = null; // { by, reason, since }
  let autoResumeTimer = null;
  let recorder = null, recordStart = 0, recordTimer = null;

  // ---------- helpers ----------
  const now = () => Date.now();
  const quiet = fn => { suppressUntil = now() + 900; try { fn(); } catch (e) { console.warn('[CouchCrew]', e); } };
  const fmt = s => { if (!isFinite(s)) return "now"; s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isHost = () => members.find(m => m.id === me?.id)?.host;
  function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

  // ---------- find the movie player (handles shadow DOM, picks the real one) ----------
  function allVideos(root = document, out = []) {
    root.querySelectorAll('video').forEach(v => out.push(v));
    root.querySelectorAll('*').forEach(el => { if (el.shadowRoot) allVideos(el.shadowRoot, out); });
    return out;
  }
  function pickVideo() {
    const vids = allVideos().filter(v => v.readyState > 0 || v.src || v.currentSrc);
    if (!vids.length) return null;
    return vids.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.width * rb.height + (rb.width ? 0 : -1e9) + (b.duration || 0)) - (ra.width * ra.height + (ra.width ? 0 : -1e9) + (a.duration || 0));
    })[0];
  }
  const ctl = {
    seek(t) {
      if (IS_NETFLIX) window.postMessage({ __couchcrew: 'seek', time: t }, '*');
      else video.currentTime = t;
    },
    play() {
      if (IS_NETFLIX) { window.postMessage({ __couchcrew: 'play' }, '*'); return Promise.resolve(); }
      return video.play();
    },
    pause() {
      if (IS_NETFLIX) window.postMessage({ __couchcrew: 'pause' }, '*');
      else video.pause();
    },
  };
  let started = false;
  function attachVideo(v) {
    if (v === video) return;
    video = v;
    if (!started) { started = true; mount(); render(); connect(); }
    v.addEventListener('play', () => { if (now() > suppressUntil) { send({ type: 'play', time: v.currentTime }); clearPause(); } });
    v.addEventListener('pause', () => { if (now() > suppressUntil && !v.ended) send({ type: 'pause', time: v.currentTime }); });
    v.addEventListener('seeked', () => { if (expectSeek) { expectSeek = false; return; } if (now() > suppressUntil) send({ type: 'seek', time: v.currentTime, playing: !v.paused }); });
    v.addEventListener('waiting', () => send({ type: 'status', status: 'buffering' }));
    v.addEventListener('playing', () => send({ type: 'status', status: 'watching' }));
    toast('🎬 Player found — you’re synced');
    reportTitle();
  }
  setInterval(() => { const v = pickVideo(); if (v) attachVideo(v); }, 1500);

  // ---------- what's playing ----------
  const TITLE_SELECTORS = [
    '[data-uia="video-title"]',                                         // Netflix
    '.atvwebplayersdk-title-text', '.atvwebplayersdk-subtitle-text',    // Prime Video
    '.title-field', '.subtitle-field',                                  // Disney+
    'h1.ytd-watch-metadata', '#title h1',                               // YouTube
    '[data-testid="player-title"]', '[data-testid="player-subtitle"]',  // Max, Hulu & others
  ];
  function deepText(sel, root = document) {
    const el = root.querySelector(sel);
    if (el && el.textContent.trim()) return el.textContent.trim();
    for (const h of root.querySelectorAll('*')) if (h.shadowRoot) { const t = deepText(sel, h.shadowRoot); if (t) return t; }
    return '';
  }
  function cleanTitle(t) {
    return t.replace(/\s*[|\-–—:]\s*(Netflix|Prime Video|Amazon\.?\w*|Disney\+|Hulu|Max|HBO Max|YouTube|Apple TV\+?|Paramount\+|Peacock|Crunchyroll|Showmax|Tubi|Pluto TV|Plex|MUBI|Vimeo)\s*$/i, '')
      .replace(/^(Watch|Prime Video:|Amazon\.com:)\s*/i, '').replace(/\s*\|\s*.*$/, '').replace(/\s+/g, ' ').trim();
  }
  function findTitle() {
    const parts = [];
    for (const sel of TITLE_SELECTORS) { const t = deepText(sel); if (t && !parts.includes(t)) parts.push(t); if (parts.length === 2) break; }
    if (parts.length) return parts.join(' · ').slice(0, 120);
    const og = document.querySelector('meta[property="og:title"]')?.content;
    return cleanTitle(og || document.title || '').slice(0, 120);
  }
  let lastTitle = '', nowPlaying = null;
  function reportTitle() {
    const t = findTitle();
    if (t && t !== lastTitle) { lastTitle = t; send({ type: 'nowplaying', title: t, site: SITE }); }
  }
  setInterval(() => { if (video) reportTitle(); }, 5000);
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  function renderNow() {
    const box = root.querySelector('.now');
    if (!box) return;
    if (!nowPlaying) { box.innerHTML = '🎬 <i>Press play and we’ll show what you’re watching</i>'; return; }
    const off = lastTitle && norm(lastTitle) !== norm(nowPlaying.title) && !norm(nowPlaying.title).includes(norm(lastTitle)) && !norm(lastTitle).includes(norm(nowPlaying.title));
    box.innerHTML = `🎬 <b>${esc(nowPlaying.title)}</b>${nowPlaying.site && !nowPlaying.title.endsWith(nowPlaying.site) ? ` <span>· ${esc(nowPlaying.site)}</span>` : ''}` +
      (off ? `<div class="warn">⚠️ You’re on <b>${esc(lastTitle)}</b> — the crew is watching the title above</div>` : '');
  }

  // Host sends a heartbeat so everyone stays within a couple of seconds
  setInterval(() => {
    if (video && isHost() && !video.paused) send({ type: 'heartbeat', time: video.currentTime, playing: true });
  }, 4000);

  function applyRemote(time, playing) {
    if (!video) return;
    quiet(() => {
      if (typeof time === 'number' && Math.abs(video.currentTime - time) > 1) { expectSeek = true; ctl.seek(time); }
      if (playing === true && video.paused) ctl.play().catch(() => toast('Tap play once to allow sync'));
      if (playing === false && !video.paused) ctl.pause();
    });
  }

  // ---------- connection ----------
  function connect() {
    disconnect();
    if (!cfg.active || !cfg.room) { render(); return; }
    try { ws = new WebSocket(cfg.server || 'wss://couchcrew-bqjp.onrender.com'); } catch { return; }
    ws.onopen = () => send({ type: 'join', room: cfg.room, name: cfg.name || 'Guest', avatar: cfg.avatar || '🍿', device: 'desktop', site: SITE });
    ws.onmessage = e => { try { onMessage(JSON.parse(e.data)); } catch (err) { console.warn('[CouchCrew]', err); } };
    ws.onclose = () => { ws = null; render(); if (cfg.active) reconnectTimer = setTimeout(connect, 3000); };
    render();
  }
  function disconnect() {
    clearTimeout(reconnectTimer);
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    me = null; members = [];
  }

  function onMessage(m) {
    const who = m.from ? `${m.from.avatar} ${m.from.name}` : '';
    if (m.estimated) delete m.time; // came from a phone — pause/play where we are, don't jump
    switch (m.type) {
      case 'welcome':
        me = m.you; members = m.members; nowPlaying = m.nowPlaying; render(); lastTitle = ''; reportTitle();
        feed(`🛋️ You joined room <b>${esc(m.room)}</b>`);
        if (m.state && video) {
          const t = m.state.time + (m.state.playing ? (now() - m.state.at) / 1000 : 0);
          applyRemote(t, m.state.playing);
        }
        break;
      case 'members':
        members = m.members; nowPlaying = m.nowPlaying; renderMembers(); renderNow();
        if (m.announce) { feed(esc(m.announce)); toast(m.announce); }
        else if (m.titleChanged && nowPlaying) { feed(`🎬 Now playing: <b>${esc(nowPlaying.title)}</b>`); toast(`🎬 Now playing: ${nowPlaying.title}`); }
        if (m.joined) { feed(`👋 ${esc(m.joined)} joined`); toast(`👋 ${m.joined} joined the couch`); }
        if (m.left) feed(`🚪 ${esc(m.left)} left`);
        if (m.switched && WATCH[m.switched.watchOn]) feed(`${WATCH[m.switched.watchOn][0]} ${esc(m.switched.name)} is now ${WATCH[m.switched.watchOn][1]}`);
        break;
      case 'play':
        applyRemote(m.time, true); clearPause(); feed(`▶️ ${esc(who)} pressed play`);
        break;
      case 'pause':
        applyRemote(m.time, false);
        if (m.reason) showPause(m.from, m.reason);
        else feed(`⏸️ ${esc(who)} paused at ${fmt(m.time)}`);
        break;
      case 'seek':
        applyRemote(m.time, m.playing); feed(`⏩ ${esc(who)} jumped to ${fmt(m.time)}`);
        break;
      case 'heartbeat':
        if (video && !video.paused && Math.abs(video.currentTime - m.time) > DRIFT_LIMIT) applyRemote(m.time, true);
        break;
      case 'resume':
        countdownThenPlay(m.time, who);
        break;
      case 'hold':
        cancelAutoResume(); feed(`✋ ${esc(who)} wants a sec`); toast(`✋ ${m.from.name}: hold up!`);
        break;
      case 'recording':
        cancelAutoResume(); applyRemote(m.time, false);
        showBanner(`🎙️ <b>${esc(who)}</b> is recording a voice note…`, 'Movie paused so you don’t miss anything', false);
        break;
      case 'recording-cancel':
        hideBanner();
        break;
      case 'voice':
        cancelAutoResume(); applyRemote(m.time, false); playVoice(m);
        break;
      case 'react':
        floatEmoji(m.emoji);
        break;
      case 'chat':
        feed(`<b>${esc(who)}:</b> ${esc(m.text)}`); bubble(who, m.text);
        break;
    }
  }

  // ---------- pause reasons ----------
  function pauseFor(reasonId) {
    if (!video) return toast('Start the movie first 🎬');
    quiet(() => ctl.pause());
    send({ type: 'pause', time: video.currentTime, reason: reasonId });
    showPause({ id: me?.id, name: 'You', avatar: cfg.avatar }, reasonId, true);
  }
  function showPause(by, reasonId, mine) {
    const r = PAUSES.find(p => p.id === reasonId) || PAUSES[3];
    pauseInfo = { by, reason: r, since: now() };
    const txt = mine ? r.text.replace(/^is /, 'are ') : r.text;
    feed(`${r.label.split(' ')[0]} ${esc(by.avatar + ' ' + by.name)} ${txt}`);
    showBanner(`${r.label.split(' ')[0]} <b>${esc(by.avatar + ' ' + by.name)}</b> ${txt}`, '<span data-timer>0:00</span> on the clock', true, mine ? 'I’m back ▶' : 'Resume ▶');
  }
  function clearPause() { pauseInfo = null; hideBanner(); }

  function resumeAll() {
    if (!video) return;
    const t = video.currentTime;
    send({ type: 'resume', time: t });
    countdownThenPlay(t, 'You');
  }
  function countdownThenPlay(time, who) {
    cancelAutoResume();
    pauseInfo = null;
    // Give TV / phone-app watchers time to grab the remote
    const manual = members.filter(m => m.watchOn === 'tv' || m.watchOn === 'phone');
    let n = manual.length ? 5 : 3;
    showBanner(`<span class="big">${n}</span>`, manual.length ? `${esc(who)} hit resume — ${esc(manual.map(m => m.name).join(', '))} pressing play on the remote` : `${esc(who)} hit resume — get comfy`, false);
    const tick = setInterval(() => {
      n--;
      if (n > 0) { const b = ui.banner.querySelector('.big'); if (b) b.textContent = n; return; }
      clearInterval(tick); hideBanner(); applyRemote(time, true);
    }, 1000);
  }
  function cancelAutoResume() { clearTimeout(autoResumeTimer); autoResumeTimer = null; }

  // ---------- voice notes ----------
  async function toggleRecord() {
    if (recorder) return stopRecord();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { return toast('🎙️ Mic blocked — allow it in the address bar'); }
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'].find(t => MediaRecorder.isTypeSupported(t)) || '';
    recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 });
    const chunks = [];
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const dur = (now() - recordStart) / 1000;
      recorder = null; clearInterval(recordTimer); renderMic();
      if (dur < 0.7) { send({ type: 'recording-cancel' }); return toast('Too short — hold on a bit longer'); }
      const blob = new Blob(chunks, { type: mime || 'audio/webm' });
      const audio = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
      const msg = { type: 'voice', audio, duration: dur, time: video ? video.currentTime : 0 };
      send(msg);
      addVoiceToFeed('You', URL.createObjectURL(blob), dur);
      // Sender's client resumes everyone after the note has played, unless someone says hold up / replies
      autoResumeTimer = setTimeout(() => {
        autoResumeTimer = null;
        hideBanner(); resumeAll();
      }, (dur + 5) * 1000);
      showBanner('🎙️ Voice note sent!', `Movie resumes after everyone hears it`, false, null, true);
    };
    if (video) quiet(() => ctl.pause());
    send({ type: 'recording', time: video ? video.currentTime : 0 });
    recorder.start();
    recordStart = now();
    recordTimer = setInterval(() => {
      const s = (now() - recordStart) / 1000;
      ui.mic.querySelector('span').textContent = fmt(s);
      if (s >= MAX_VOICE_SEC) stopRecord();
    }, 250);
    renderMic();
  }
  function stopRecord() { if (recorder && recorder.state !== 'inactive') recorder.stop(); }

  function playVoice(m) {
    const who = `${m.from.avatar} ${m.from.name}`;
    const url = m.audio;
    addVoiceToFeed(who, url, m.duration);
    showBanner(`🎙️ <b>${esc(who)}</b> left a voice note`, `<span class="wave"><i></i><i></i><i></i><i></i><i></i></span> ${fmt(m.duration)}`, false, null, true);
    const a = new Audio(url);
    a.play().catch(() => {
      ui.banner.querySelector('.sub').insertAdjacentHTML('beforeend', ' — <button class="mini" data-play>▶ Play it</button>');
      ui.banner.querySelector('[data-play]').onclick = () => a.play();
    });
    a.onended = () => showBanner(`🎙️ ${esc(who)} said their piece`, 'Resuming shortly…', true, 'Resume now ▶', true);
  }

  // ---------- UI ----------
  const host = document.createElement('div');
  host.id = 'couchcrew-root';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  // Stop Prime/Disney hotkeys (space, f, arrows) from firing while typing in our panel
  ['keydown', 'keyup', 'keypress'].forEach(t => host.addEventListener(t, e => e.stopPropagation()));

  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
    .panel { position:absolute; right:16px; top:80px; width:300px; max-height:calc(100vh - 120px); display:flex; flex-direction:column;
      background:rgba(18,9,31,.92); color:#f5ecff; border:1px solid rgba(255,61,139,.35); border-radius:18px; pointer-events:auto;
      box-shadow:0 12px 40px rgba(0,0,0,.5); backdrop-filter:blur(10px); overflow:hidden; transition:transform .25s, opacity .25s; }
    .panel.min { transform:translateX(250px); opacity:.85; }
    .head { display:flex; align-items:center; gap:8px; padding:10px 12px; background:linear-gradient(120deg,#ff3d8b,#7a3dff); cursor:pointer; }
    .head b { font-size:15px; flex:1; }
    .code { font:700 12px ui-monospace,monospace; background:rgba(0,0,0,.25); padding:3px 7px; border-radius:7px; letter-spacing:1px; }
    .dot { width:9px; height:9px; border-radius:50%; background:#666; }
    .dot.on { background:#3dff9a; box-shadow:0 0 8px #3dff9a; }
    .now { padding:9px 12px 0; font-size:13px; line-height:1.35; } .now span { color:#a993c7; font-size:11.5px; } .now i { color:#a993c7; }
    .now .warn { margin-top:5px; background:#4a2a12; color:#ffd23f; border-radius:9px; padding:5px 8px; font-size:11.5px; }
    .members { display:flex; gap:6px; padding:10px 12px 4px; flex-wrap:wrap; }
    .m { display:flex; align-items:center; gap:4px; background:#2a1845; border-radius:20px; padding:3px 9px 3px 4px; font-size:12px; }
    .m .av { font-size:16px; }
    .m.buffering { opacity:.6; } .m.host::after { content:'👑'; font-size:10px; }
    .sec { padding:6px 12px; }
    .lbl { font-size:10px; text-transform:uppercase; letter-spacing:1.2px; color:#a993c7; margin-bottom:5px; }
    .grid { display:grid; grid-template-columns:1fr 1fr; gap:6px; }
    .btn { background:#2a1845; color:#f5ecff; border:1px solid #3d2563; border-radius:11px; padding:7px 6px; font-size:12px; font-weight:600; cursor:pointer; transition:transform .1s, background .15s; }
    .btn:hover { background:#3d2563; } .btn:active { transform:scale(.95); }
    .reacts { display:flex; justify-content:space-between; }
    .reacts button { font-size:21px; background:none; border:0; cursor:pointer; transition:transform .1s; padding:2px; }
    .reacts button:hover { transform:scale(1.3) rotate(-8deg); }
    .feed { flex:1; overflow-y:auto; padding:6px 12px; display:flex; flex-direction:column; gap:5px; min-height:90px; font-size:12.5px; }
    .feed .item { background:#21133a; border-radius:10px; padding:6px 8px; line-height:1.35; word-wrap:break-word; }
    .feed .item.sys { background:none; color:#a993c7; padding:1px 2px; font-size:11.5px; }
    .feed audio { width:100%; height:30px; margin-top:4px; }
    .compose { display:flex; gap:6px; padding:10px 12px; border-top:1px solid #2a1845; }
    .compose input { flex:1; min-width:0; background:#21133a; border:1px solid #3d2563; color:#f5ecff; border-radius:12px; padding:8px 10px; font-size:13px; outline:none; }
    .mic { background:#ff3d8b; color:#fff; border:0; border-radius:12px; padding:0 11px; font-size:16px; cursor:pointer; display:flex; align-items:center; gap:4px; }
    .mic span { font-size:11px; font-weight:700; display:none; }
    .mic.rec { background:#ff2240; animation:pulse 1s infinite; } .mic.rec span { display:inline; }
    @keyframes pulse { 50% { box-shadow:0 0 0 7px rgba(255,34,64,.25); } }
    .foot { display:flex; gap:8px; align-items:center; justify-content:space-between; padding:7px 12px 9px; font-size:11px; color:#a993c7; border-top:1px solid #2a1845; }
    .foot a, .foot button { color:#ffd23f; text-decoration:none; font-weight:700; background:none; border:0; cursor:pointer; font-size:11px; padding:0; }
    .m .via { font-size:11px; }
    .empty { padding:18px 14px; font-size:13px; color:#cdb9ea; text-align:center; line-height:1.5; }
    .banner { position:absolute; top:28px; left:50%; transform:translate(-50%,-150%); min-width:320px; max-width:520px; text-align:center;
      background:rgba(18,9,31,.95); color:#fff; border:2px solid #ffd23f; border-radius:20px; padding:16px 22px; pointer-events:auto;
      box-shadow:0 14px 50px rgba(0,0,0,.6); transition:transform .35s cubic-bezier(.2,1.4,.4,1); }
    .banner.show { transform:translate(-50%,0); }
    .banner .main { font-size:18px; } .banner .sub { font-size:13px; color:#cdb9ea; margin-top:4px; }
    .banner .big { font-size:64px; font-weight:900; color:#ffd23f; display:inline-block; animation:pop .9s infinite; }
    @keyframes pop { 0% { transform:scale(1.6); opacity:0; } 30% { transform:scale(1); opacity:1; } }
    .banner .actions { margin-top:10px; display:flex; gap:8px; justify-content:center; }
    .go { background:#ffd23f; color:#12091f; border:0; border-radius:12px; padding:8px 16px; font-weight:800; cursor:pointer; }
    .mini { background:#ffd23f; border:0; border-radius:8px; padding:2px 8px; font-weight:700; cursor:pointer; }
    .wave { display:inline-flex; gap:2px; vertical-align:middle; } .wave i { width:3px; height:12px; background:#ff3d8b; border-radius:2px; animation:wv .8s infinite ease-in-out; }
    .wave i:nth-child(2){animation-delay:.1s}.wave i:nth-child(3){animation-delay:.2s}.wave i:nth-child(4){animation-delay:.3s}.wave i:nth-child(5){animation-delay:.4s}
    @keyframes wv { 50% { transform:scaleY(.3); } }
    .float { position:absolute; bottom:60px; font-size:44px; animation:up 2.8s ease-out forwards; pointer-events:none; }
    @keyframes up { 0% { transform:translateY(0) scale(.6); opacity:0; } 15% { opacity:1; transform:translateY(-40px) scale(1.15); } 100% { transform:translateY(-62vh) translateX(var(--dx)) scale(1); opacity:0; } }
    .toast { position:absolute; left:20px; bottom:90px; background:rgba(18,9,31,.92); color:#fff; padding:9px 14px; border-radius:12px; font-size:13px; border-left:4px solid #ff3d8b; animation:tin .3s, tout .4s 3.2s forwards; }
    .bubble { position:absolute; left:20px; background:#fff; color:#12091f; padding:8px 12px; border-radius:16px 16px 16px 4px; font-size:14px; max-width:340px; box-shadow:0 6px 20px rgba(0,0,0,.4); animation:tin .3s, tout .4s 5s forwards; }
    .bubble b { color:#ff3d8b; }
    @keyframes tin { from { transform:translateX(-20px); opacity:0; } } @keyframes tout { to { opacity:0; transform:translateY(10px); } }
  </style>
  <div class="panel" part="panel">
    <div class="head" data-collapse><span class="dot"></span><b>🛋️ CouchCrew</b><span class="code"></span></div>
    <div class="body"></div>
  </div>
  <div class="banner"><div class="main"></div><div class="sub"></div><div class="actions"></div></div>
  <div class="fx"></div>`;

  const ui = {
    panel: root.querySelector('.panel'), body: root.querySelector('.body'), code: root.querySelector('.code'),
    dot: root.querySelector('.dot'), banner: root.querySelector('.banner'), fx: root.querySelector('.fx'),
  };
  ui.panel.querySelector('[data-collapse]').onclick = () => ui.panel.classList.toggle('min');

  function render() {
    ui.code.textContent = cfg.active && cfg.room ? cfg.room : '';
    ui.dot.classList.toggle('on', !!(ws && ws.readyState === 1 && me));
    if (!cfg.active || !cfg.room) {
      ui.body.innerHTML = `<div class="empty">Click the <b>CouchCrew</b> extension icon, pick a name and join a room.<br><br>Share the room code with your crew 🍿</div><div class="foot"><span>📺 ${esc(SITE)}</span><a href="${COFFEE}" target="_blank">☕ Buy Clint a coffee</a></div>`;
      ui.panel.style.display = 'flex';
      return;
    }
    ui.body.innerHTML = `
      <div class="now"></div>
      <div class="members"></div>
      <div class="sec"><div class="lbl">Pause for…</div><div class="grid">${PAUSES.map(p => `<button class="btn" data-pause="${p.id}">${p.label}</button>`).join('')}</div></div>
      <div class="sec"><div class="lbl">React</div><div class="reacts">${REACTIONS.map(r => `<button data-react="${r}">${r}</button>`).join('')}</div></div>
      <div class="feed"></div>
      <div class="compose"><input placeholder="Say something…" maxlength="300"><button class="mic" title="Voice note (tap to start / stop)">🎙️<span>0:00</span></button></div>
      <div class="foot"><span>📺 ${esc(SITE)}</span><button data-invite>📱 Copy phone link</button><a href="${COFFEE}" target="_blank">☕ Buy Clint a coffee</a></div>`;
    ui.body.style.cssText = 'display:flex;flex-direction:column;min-height:0;flex:1';
    ui.feed = ui.body.querySelector('.feed');
    ui.mic = ui.body.querySelector('.mic');
    ui.body.querySelectorAll('[data-pause]').forEach(b => (b.onclick = () => pauseFor(b.dataset.pause)));
    ui.body.querySelectorAll('[data-react]').forEach(b => (b.onclick = () => { floatEmoji(b.dataset.react); send({ type: 'react', emoji: b.dataset.react }); }));
    ui.mic.onclick = toggleRecord;
    ui.body.querySelector('[data-invite]').onclick = () => {
      const base = (cfg.server || 'wss://couchcrew-bqjp.onrender.com').replace(/^ws/, 'http').replace(/\/$/, '');
      const link = `${base}/?room=${encodeURIComponent(cfg.room)}`;
      navigator.clipboard.writeText(link).then(() => toast('📱 Phone link copied — send it on WhatsApp'), () => feed(`📱 Phone link: ${esc(link)}`));
    };
    const input = ui.body.querySelector('input');
    input.onkeydown = e => {
      if (e.key !== 'Enter' || !input.value.trim()) return;
      const text = input.value.trim(); input.value = '';
      send({ type: 'chat', text }); feed(`<b>You:</b> ${esc(text)}`);
    };
    renderMembers(); renderNow();
    if (!ws || ws.readyState !== 1) feed('Connecting to the couch…');
  }
  function renderMembers() {
    const box = ui.body.querySelector('.members');
    if (!box) return;
    ui.dot.classList.toggle('on', !!(ws && ws.readyState === 1 && me));
    box.innerHTML = members.map(m => `<div class="m ${m.status} ${m.host ? 'host' : ''} " title="${esc(m.status + (m.site ? ' · ' + m.site : '') + (WATCH[m.watchOn] ? ' · ' + WATCH[m.watchOn][1] : ''))}"><span class="av">${esc(m.avatar)}</span>${esc(m.id === me?.id ? 'You' : m.name)}${WATCH[m.watchOn] ? `<span class="via">${WATCH[m.watchOn][0]}</span>` : ''}</div>`).join('');
  }
  function renderMic() { if (ui.mic) ui.mic.classList.toggle('rec', !!recorder); }

  function feed(html, sys = !html.includes('<b>You:') && !html.includes(':</b>')) {
    if (!ui.feed) return;
    const d = document.createElement('div');
    d.className = 'item' + (sys ? ' sys' : '');
    d.innerHTML = html;
    ui.feed.appendChild(d);
    ui.feed.scrollTop = ui.feed.scrollHeight;
    while (ui.feed.children.length > 120) ui.feed.firstChild.remove();
  }
  function addVoiceToFeed(who, url, dur) {
    feed(`<b>🎙️ ${esc(who)}</b> · ${fmt(dur)}<audio controls src="${url}"></audio>`, false);
  }

  let bannerTimer = null;
  function showBanner(main, sub, withResume, resumeLabel = 'Resume ▶', withHold = false) {
    clearInterval(bannerTimer);
    const b = ui.banner;
    b.querySelector('.main').innerHTML = main;
    b.querySelector('.sub').innerHTML = sub;
    const actions = b.querySelector('.actions');
    actions.innerHTML = '';
    if (withHold) {
      const h = document.createElement('button'); h.className = 'btn'; h.textContent = '✋ Hold up';
      h.onclick = () => { cancelAutoResume(); send({ type: 'hold' }); h.textContent = '✋ Waiting…'; };
      actions.appendChild(h);
      const r = document.createElement('button'); r.className = 'btn'; r.textContent = '🎙️ Reply';
      r.onclick = () => { cancelAutoResume(); send({ type: 'hold' }); toggleRecord(); };
      actions.appendChild(r);
    }
    if (withResume) {
      const g = document.createElement('button'); g.className = 'go'; g.textContent = resumeLabel;
      g.onclick = resumeAll;
      actions.appendChild(g);
    }
    b.classList.add('show');
    const t = b.querySelector('[data-timer]');
    if (t && pauseInfo) bannerTimer = setInterval(() => { t.textContent = fmt((now() - pauseInfo.since) / 1000); }, 500);
  }
  function hideBanner() { clearInterval(bannerTimer); ui.banner.classList.remove('show'); }

  function floatEmoji(e) {
    for (let i = 0; i < 3; i++) {
      const s = document.createElement('div');
      s.className = 'float'; s.textContent = e;
      s.style.left = (10 + Math.random() * 70) + '%';
      s.style.setProperty('--dx', (Math.random() * 120 - 60) + 'px');
      s.style.animationDelay = (i * 0.18) + 's';
      ui.fx.appendChild(s);
      setTimeout(() => s.remove(), 3400);
    }
  }
  function toast(text) {
    const t = document.createElement('div'); t.className = 'toast'; t.textContent = text;
    ui.fx.appendChild(t); setTimeout(() => t.remove(), 3700);
  }
  function bubble(who, text) {
    const b = document.createElement('div'); b.className = 'bubble';
    b.style.bottom = (140 + ui.fx.querySelectorAll('.bubble').length * 52) + 'px';
    b.innerHTML = `<b>${esc(who)}</b> ${esc(text)}`;
    ui.fx.appendChild(b); setTimeout(() => b.remove(), 5500);
  }

  // Keep the overlay visible in fullscreen
  function mount() { (document.fullscreenElement || document.body).appendChild(host); }
  document.addEventListener('fullscreenchange', () => started && mount());

  // ---------- settings from the popup ----------
  chrome.storage.local.get(['name', 'avatar', 'room', 'server', 'active'], s => { cfg = s; });
  chrome.storage.onChanged.addListener(() => {
    chrome.storage.local.get(['name', 'avatar', 'room', 'server', 'active'], s => { cfg = s; if (started) { render(); connect(); } });
  });
})();
