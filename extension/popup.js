const AVATARS = ['🍿', '😎', '🦁', '🐼', '👑', '🔥', '🤖', '🦄', '🐸', '💀'];
const DEFAULT_SERVER = 'wss://couchcrew-bqjp.onrender.com';
const $ = id => document.getElementById(id);
let avatar = AVATARS[0];

function drawAvatars() {
  $('avatars').innerHTML = '';
  for (const a of AVATARS) {
    const b = document.createElement('button');
    b.textContent = a;
    if (a === avatar) b.className = 'on';
    b.onclick = () => { avatar = a; drawAvatars(); };
    $('avatars').appendChild(b);
  }
}

function code() {
  const c = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => c[Math.floor(Math.random() * c.length)]).join('');
}

chrome.storage.local.get(['name', 'avatar', 'room', 'server', 'active'], s => {
  $('name').value = s.name || '';
  $('room').value = s.room || '';
  $('server').value = s.server || DEFAULT_SERVER;
  avatar = s.avatar || AVATARS[0];
  drawAvatars();
  $('status').textContent = s.active && s.room ? `In room ${s.room} — open Prime or Disney+` : 'Not in a room';
});

$('newRoom').onclick = () => { $('room').value = code(); };

$('join').onclick = () => {
  const name = $('name').value.trim() || 'Guest';
  const room = ($('room').value.trim() || code()).toUpperCase();
  $('room').value = room;
  chrome.storage.local.set({ name, avatar, room, server: $('server').value.trim() || DEFAULT_SERVER, active: true }, () => {
    $('status').textContent = `In room ${room} — share this code with your crew!`;
  });
};

$('leave').onclick = () => {
  chrome.storage.local.set({ active: false }, () => { $('status').textContent = 'Left the room'; });
};
