# WhatsApp Integration — deploy guide (standalone, ahstore.site.je se alag)

## Kya bana hai
Node.js + Baileys 7.0.0-rc14 + Socket.IO + Express. Guide ke mutabiq:
- QR code + 8-char pairing code se link
- Multi-tenant: `?tenant=xxx` ya `X-Tenant-Id` header
- API: GET /api/whatsapp/status, POST /connect, POST /pair-code, POST /send, POST /disconnect
- Frontend: `/` — QR, pairing code, status, send form
- Session data: `.wa_sessions/session_<tenant>/` — persistent volume par rakhna zaroori hai, warna restart par logout ho jayega
- Pacing: sends ke beech 3-8 sec random delay (guide rule)

## Local test (is VM par)
- `npm install`, `npm start` → http://localhost:3000
- Verified live: /health OK, /status OK, frontend 200
- **QR is VM par nahi bana:** Baileys ka WebSocket is VM ke egress proxy se block hota hai
  (`WebSocket Error`, phir `Connection closed`). Ye code ka masla nahi — network ka hai.
  VPS / Render par direct internet hoga to QR foran banega.

## VPS deploy (Ubuntu, recommended)
```bash
# server par
git clone <repo> whatsapp-integration   # ya zip upload karke unzip karo
cd whatsapp-integration
npm install --omit=dev
# PM2 se hamesha chalu rakho
npm i -g pm2
pm2 start src/server.js --name whatsapp-integration
pm2 startup
pm2 save
# port 3000, reverse proxy (Nginx) se domain lagao, HTTPS zaroori hai Socket.IO ke liye
```
Env: `PORT=3000`, `CORS_ORIGIN=https://aapka-domain.com`
Proxy wali jagah par `HTTPS_PROXY` set ho to code khud use kar leta hai; VPS par aam tor par proxy nahi hota.

## Render (free / cheap, no VPS)
- Repo GitHub par push karo → Render → New Web Service → Node
- Build: `npm install`, Start: `npm start`
- **Persistent Disk** add karo, mount path `/opt/render/project/src/.wa_sessions` — warna har deploy par logout
- Free tier sota hai (sleep) — is liye paid / VPS behtar hai agar 24/7 chahiye

## Use
1. Site kholo → Connect dabao → QR aayega
2. WhatsApp > Linked Devices > Link a device > QR scan karo
   — ya phone number daal kar pairing code lo
3. Connected hone par number dikhega, phir Send form se message bhejo

---

## v5 — WhatsApp Business Management Platform (2026-11-29)

Premium dashboard (`/`): sidebar with Dashboard, Connections, Live Chat Inbox, Contacts,
Groups, Create Post, Scheduler, Templates, Recurring, Scheduled Posts, Posting History,
Quick Replies, Automations, CRM, Team Inbox, Notifications, Analytics, Settings.
Dark/light mode, responsive, plain HTML (no React build step).

### New APIs (all under /api/platform, tenant via ?tenant= / X-Tenant-Id)
- Conversations: GET /conversations (?filter=unread|individual|group|archived&q=), GET /conversations/:chatId/messages, POST .../read, .../unread, .../pin, .../archive, DELETE ... , POST .../notes, POST .../react, POST .../transfer, POST /messages/forward
- Presence (real only): GET /presence/:chatId → {presence: available|unavailable|unknown, lastSeen}; Socket.IO `whatsapp:presence`, `whatsapp:typing` (composing/recording/paused)
- Templates: GET/POST/DELETE /templates
- Recurring: GET/POST /recurring, POST /recurring/:id/pause|resume|cancel
- Quick replies: GET/POST/DELETE /quick-replies
- Automation: GET/POST /automation (welcome, away + business hours), GET/POST /followups
- Staff: GET/POST/DELETE /staff, GET /activity
- Notifications: GET /notifications, POST /notifications/read; Socket.IO `whatsapp:notification`
- Search: GET /search?q=&from=&to=&type=
- Analytics: GET /analytics (accounts, contacts, groups, incoming/outgoing, unread, scheduled/success/failed, daily/weekly/monthly series)
- Campaigns extended (/api/crm/campaigns): PUT edit/pause/resume, POST /:id/duplicate, POST /:id/retry, per-target results[] on the campaign
- Sessions: GET /api/whatsapp/sessions (all accounts + status)

### Data model
JSON-file store in `data/*.json` (no external DB): messages, conversations, templates,
recurring, quickReplies, staff, notifications, activityLog, followups, automation,
presence, groupsCache + v4 collections (contacts, campaigns, chatbot, analytics, inbox,
settings). Messages deduped by WhatsApp message id. Media attachments downloaded to
`data/uploads/` and served at /uploads/ (best effort). Every tenant's data is separate.

### Scheduler
30s interval: due campaigns (individual + groups, per-target results, retry only failed)
and recurring schedules (creates next campaign occurrence, nextRun computed, stops at
repeatUntil). Scheduled jobs survive restart because they are persisted in data/*.json.

### Baileys honesty notes (real limits)
- Presence/typing/read receipts: only what WhatsApp actually reports. Most contacts show
  Unknown; Baileys `presenceSubscribe` is best-effort and WhatsApp often does not deliver
  presence for non-contacts. Never faked in the UI.
- Profile pictures: `profilePictureUrl` usually fails (privacy / non-contact) → UI shows
  initials, no fake photo.
- Message history: Baileys does not give full chat history sync in this setup
  (syncFullHistory: false); history is stored from connection time onward only.
- Forward: the original protobuf is not persisted, so forward re-sends the same
  text/content as a new message (marked "Forwarded").
- Reactions: sent via Baileys react; WhatsApp may not display them in all clients.
- Voice messages: sending a voice note needs an audio file URL (ptt flag); recording
  in the browser is not implemented.
- Persistent login: needs a persistent disk (Render Starter + disk). On Free, a restart
  wipes .wa_sessions and data/ — accounts must re-scan QR.
