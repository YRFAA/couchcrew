// Runs inside Netflix's own page so we can use its player API.
// Setting video.currentTime directly on Netflix triggers error M7375, so seeks go through here.
window.addEventListener('message', e => {
  if (e.source !== window || !e.data || !e.data.__couchcrew) return;
  try {
    const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
    const player = vp.getVideoPlayerBySessionId(vp.getAllPlayerSessionIds()[0]);
    if (e.data.__couchcrew === 'seek') player.seek(Math.round(e.data.time * 1000));
    if (e.data.__couchcrew === 'play') player.play();
    if (e.data.__couchcrew === 'pause') player.pause();
  } catch (err) {
    console.warn('[CouchCrew] Netflix player not ready', err);
  }
});
