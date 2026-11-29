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
