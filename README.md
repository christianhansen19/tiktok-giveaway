# TikTok LIVE giveaway tracker

Counts coins per viewer from TikTok LIVE gifts and draws one $100 gift card winner weighted by entries.

**Rules** (see `server/logic.js`): only a single gift of 1,000+ coins counts, and small gifts never add up. Each qualifying gift earns one ornament (1,000-9,999 coins = medium, 10,000+ = large) and 1 entry per 1,000 coins, rounded down (15,000 = 1 large ornament, 15 entries).

## Run the server
```bash
npm install
TIKTOK_USERNAME=streamerhandle ADMIN_TOKEN=pick-a-long-secret npm start
```
Optional env: `PORT`, `DATA_DIR` (keep on a persistent volume), `ALLOW_ORIGIN` (your GitHub Pages origin), `EXCLUDED_USER_IDS` (comma list: streamer, mods, bots; they stay on the board but are removed from the draw).

## Run a giveaway (replace URL and token)
```bash
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $API/admin/start
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $API/admin/stop
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $API/admin/draw
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"userId":"123","coins":500,"note":"missed gift"}' $API/admin/adjust
```
Gifts only count while the giveaway is running. **Stop** pauses counting, **Resume** (`POST /admin/resume`) continues with everyone's totals, and **Start** begins a new giveaway and wipes the board (refused while one is running). The draw seed is returned and stored so the result can be re-verified.

## Double entries (LIVE Fest and bonus time)
A qualifying gift earns **2x entries** when its name contains "Fest" (TikTok LIVE Fest gifts) or when it arrives during the daily bonus window (default 9-10 PM Eastern, through 2026-12-21). It is never 4x, the 1,000-coin minimum and ornament size always use the real coins, and the decision is stored on the gift when it's logged, so changing settings never rewrites past gifts. Settings: `POST /admin/bonus` (read), `POST /admin/bonus-settings` `{"festDouble":true,"daily":{"on":true,"start":"21:00","end":"22:00","untilDate":"2026-12-21"}}`. Fix a gift afterwards with `POST /admin/set-mult` `{"id":"<history id>","mult":2}` (the **Make 2x / Make 1x** button in the Ornament history; refused once a winner is drawn). `adjust` takes `"double": true` for a manual 2x gift; removing a gift takes back the entries it actually earned. `/leaderboard` includes `bonus: {active, endsAt, nextStart, festDouble}`, and overlay popups carry `mult` and `why` (`fest`, `bonus` or `manual`).

## Ornament history (admin page)
A read-only list of every gift that earned an ornament, newest first, with totals (ornaments, medium, large, people) and a name filter. It updates on its own. A gift removed with "add or remove a gift" drops off the list. Endpoint: `POST /admin/history` (latest 300; `{"all": true}` for everything; password required).

## Remove a winner
`POST /admin/remove-winner` (the **Remove winner** button on the admin page) takes the win away completely, unlike a respin: there is no winner until you draw again, entries unlock (Make 2x works again), and the next draw is a fresh draw with nobody skipped. The removed draw stays in the log.

## Draw show (`docs/draw.html`)
A recordable reveal of the real draw for Discord. Stop the giveaway, open the draw show from the admin page, start a screen recording, press **Clean view**, then **Space**. The server picks the winner (saved, can't be redone; `POST /admin/draw` with `{"force": true}` overrides in an emergency). The page shows every entry as a slice of a bar, sweeps a pointer across it and lands on the server's exact pick, then recomputes the pick from the seed in the browser and shows "✓ Verified". **Replay the reveal** (`POST /admin/drawinfo`) re-shows the same result for another take. A **Practice run** uses current entries and a random seed, is watermarked PRACTICE, and picks nobody. **Respin** (`{"force": true}`, with `skipPrevious` defaulting to true) picks a new winner, by default leaving out everyone who already won. Every spin is kept in the log and the newest one is the official winner.

## OBS gift popups (`docs/overlay.html`)
A thank-you card pops up on stream for every qualifying gift (a single gift of 1,000+ coins while the giveaway runs): name, gift, ornament size and entries gained. Large ornaments get a gold card and confetti. Popups queue one at a time, no sound.

In OBS: **Sources → + → Browser**, URL `https://christianhansen19.github.io/tiktok-giveaway/overlay.html`, width 1920, height 1080 (the page is transparent). Options: `?pos=bottom-left|bottom-right|top-left|top-right|center`, `?scale=1.25`, `?hold=6` (seconds), `?test=1` (sample popups for positioning), `?idle=0` (hide the resting card). Between gifts it shows a resting card, "1,000+ coins = your name on an ornament", which fades out while a gift popup plays. Popups show the name, gift, ornament size and entries gained. The admin page builds the URL and has **Test popup** buttons.

Under the hood: `GET /overlay/stream` (Server-Sent Events, heartbeat every 20s) and `GET /overlay/recent?since=<ms>` so a reconnecting overlay catches up on the last 2 minutes (not across a server restart).

## Subathon timer (`docs/subathon.html`)
A countdown for OBS where TikTok gifts and Twitch subs and bits add time. Default rates (edit them on the admin page): **TikTok 1 minute per 250 coins** (a Universe, 44,999 coins, adds about 3 hours), **Twitch Tier 1 / Prime sub 5 min, Tier 2 10 min, Tier 3 25 min** (each gifted sub counts), **100 bits = 1 minute**. Every TikTok gift counts, with no minimum, whether or not the giveaway is running. Gifts only add time while the timer is running or paused; after it hits zero nothing adds until a new start. An optional **max total length** drops time beyond the cap.

Twitch is read from her chat anonymously (no app or token): set `TWITCH_CHANNEL=oliviatheogtt` on the server. TikTok uses the same `TIKTOK_USERNAME` connection as the giveaway.

Run it from its own control page, `docs/subathon-admin.html` (same password as the giveaway admin; the giveaway admin links to it): start (length in minutes), pause/resume, end, quick +5/+30/+60/−5 min, custom add/remove with an optional on-stream popup, rates and cap, test popups, and the OBS URL. In OBS: Browser Source, 1920x1080, `https://christianhansen19.github.io/tiktok-giveaway/subathon.html`. Options: `?pos=top-right|top-left|bottom-right|bottom-left|center` (default top-right, away from the gift popups), `?scale=1.2`, `?hold=5`, `?rates=0`, `?test` (local sample timer and adds, no server), `?test&state=paused|ended|idle`.

Under the hood: its own log `data/subathon.jsonl` (rebuilt on restart; each add stores the time it actually applied, so changing rates never rewrites the past), `event: subathon` (state) and `event: timeadd` on `/overlay/stream`, `timeadds` + `subathon` on `/overlay/recent`, public `GET /subathon/state`, admin actions `subathon`, `subathon-start {minutes}`, `subathon-pause`, `subathon-resume`, `subathon-end`, `subathon-add {seconds, note, announce}`, `subathon-settings {rates, capHours}`, `subathon-test {platform, big}`. `/health` includes `twitch`.

## Leaderboard page
`docs/index.html` is static. Set `API` near the bottom to your server URL, then enable GitHub Pages on the `/docs` folder.

## Notes
- TikTok has no official gift webhook; this uses the unofficial `tiktok-live-connector`, which can break when TikTok changes things. Test on a real stream first.
- Coins are counted as the gift's `diamondCount` x repeat count, assumed equal to the coin price. Verify against a real test gift.
- `data/events.jsonl` is the append-only source of truth; state is rebuilt from it on restart.
