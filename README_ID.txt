REXY WHATSAPP ENGINE

Runtime: Node.js 20
Persistent auth folder: /data/auth
Required environment variables:
- PORT=3000
- AUTH_DIR=/data/auth
- ENGINE_KEY=<secret key shared only with your bot backend>
- OWNER_WA_NUMBER=628xxxxxxxxxx (optional)

Endpoints:
GET  /health
GET  /status              header: x-engine-key
POST /pairing-code        header: x-engine-key; JSON {"phone":"628..."}
GET  /qr                  header: x-engine-key
POST /logout              header: x-engine-key

IMPORTANT:
- Attach a persistent Railway Volume at /data.
- Keep ENGINE_KEY private; never put it in frontend code or Telegram messages.
- This service creates a single WhatsApp Web session and stores auth in /data/auth.
- It does not perform bulk messaging or verify arbitrary WhatsApp accounts.
