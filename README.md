# 🛋️ CouchCrew: watch together from your own couches

Everyone streams from their own login (sharing one account works too). CouchCrew only syncs
play, pause and seek between you, so the movie itself is never re-streamed.

## Works with (desktop Chrome, Edge or Brave)
Netflix · Prime Video · Disney+ · Hulu · Max / HBO Max · Apple TV+ · Paramount+ · Peacock · YouTube ·
Crunchyroll · Showmax · Tubi · Pluto TV · Plex · MUBI · Vimeo

## Phones (iPhone & Android)
The Netflix, Prime and Disney+ phone apps can't be controlled by any outside app (Teleparty has the same limit),
and those services mostly won't play movies in a phone's browser. So phone users join through the **phone companion page**:
- Open the link from the desktop panel (**📱 Copy phone link**) and send it on WhatsApp. Or open your server URL and type the room code.
- Phone users get everything social: the crew list, pause reasons (which pause every laptop), voice notes (which pause every laptop and auto-play), reactions and chat.
- A big **crew clock** shows exactly where the movie is, so phone or TV watchers can keep their own app matched.
  The phone buzzes when the crew pauses and gives a 3‑2‑1 countdown to press play (buzzing is Android only; iPhones don't allow it).

## 📺 Watching on a TV?
CouchCrew can't detect a TV by itself, because TV apps don't share what they're playing. On the phone page, tap **📺 On a TV** (or **📱 Phone app**, or **💬 Just chatting**).
Everyone sees a 📺 badge next to your name. Your phone then tells you exactly when to grab the remote and what time to pause at,
and the resume countdown becomes 5 seconds for the whole crew so you can press play in time. You can still chat, react,
call bathroom breaks and send voice notes from the phone. You can switch modes anytime at the top of the room screen.

## 🎬 Now playing
The extension reads the movie or episode title from the streaming site and shows it at the top of everyone's panel and phone page.
If your laptop is on a different title than the crew, you get a ⚠️ warning. Anyone on the phone page can tap ✏️ to type the movie name,
which is handy when everyone's watching on TVs.

## 📲 iPhone auto-share
Open **https://couchcrew-bqjp.onrender.com/iphone** on your iPhone, or tap the link on the phone page. Set up the one-time Shortcut and its app automations there.
After that, opening Netflix, Prime, Disney+ and the others tells the crew which app you opened, plus the movie name if you type it in the quick popup.
Shortcuts can send to `POST /api/nowplaying` with JSON `{ room, name, site, title }`.

## Features
- **Perfect sync:** the host (👑) sends a heartbeat every 4s, and anyone more than 2s off gets nudged back.
- **Pause reasons:** 🚽 Bathroom, 🍿 Snacks, 📞 Call or ✋ Hold up. These show a banner with who paused and a timer, and "I'm back" starts a 3‑2‑1 countdown.
- **Voice notes that pause the movie:** tap 🎙️ and everyone pauses. The note auto-plays for everyone, and the movie resumes about 5s later unless someone taps ✋ Hold up or 🎙️ Reply.
- **Reactions, chat bubbles and the crew bar** stay visible in fullscreen.
- **☕ Buy Clint a coffee:** opens an email to clint@youngrichfamous.co.za (in the popup, the panel and the phone page).

## 1. Sync server
Live at **https://couchcrew-bqjp.onrender.com** (already the extension's default).
Phone link: `https://couchcrew-bqjp.onrender.com/?room=CODE`

### Running your own copy
Push the `server` folder to a GitHub repo. On render.com, choose *New → Web Service* and pick that repo (the included `render.yaml` sets it up).
- Extension server setting: `wss://YOUR-APP.onrender.com`
- Phone page: `https://YOUR-APP.onrender.com/?room=CODE`

The free plan sleeps after 15 min idle, so the first join can take about 30s.
For a quick local test, run `cd server && npm install && npm start`, which serves `ws://localhost:8787`.

## 2. Install the extension (each laptop)
1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.
2. Click 🛋️, enter your name and avatar, press 🎲 for a room code, then paste the server URL under *Server settings* and press **Join room**.
3. Open the same movie on any supported service and press play once.

## Known limits
- Tested end-to-end on a sample video page; each streaming site's player is only fully proven once you use it there.
- Netflix seeks go through Netflix's own player API (setting the time directly crashes Netflix with error M7375).
- Voice notes inside Crunchyroll's embedded player may be blocked from using the mic.
- Ads (Prime, Hulu, Peacock, YouTube) can play at different times for different people. Use ✋ Hold up while someone finishes theirs.
- iPhone ↔ desktop voice notes use different audio formats. Recent Chrome and Safari play both.
