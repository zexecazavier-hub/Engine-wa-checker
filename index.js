import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import fs from "node:fs";
import path from "node:path";

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const AUTH_DIR = process.env.AUTH_DIR || "/data/auth";
const ENGINE_KEY = process.env.ENGINE_KEY;
const OWNER_WA_NUMBER = (process.env.OWNER_WA_NUMBER || "").replace(/\D/g, "");
const logger = pino({ level: process.env.LOG_LEVEL || "info" });

let sock = null;
let connection = "disconnected";
let lastDisconnect = null;
let qrText = null;
let pairingCode = null;
let starting = false;

function authorized(req, res, next) {
  if (!ENGINE_KEY || req.get("x-engine-key") !== ENGINE_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}

function cleanPhone(value) {
  return String(value || "").replace(/\D/g, "");
}

async function startSocket() {
  if (starting || sock) return;
  starting = true;
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    const wa = makeWASocket({
      version,
      logger,
      auth: state,
      browser: Browsers.ubuntu("REXY Engine"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });
    sock = wa;
    wa.ev.on("creds.update", saveCreds);
    wa.ev.on("connection.update", async (update) => {
      const { connection: stateName, lastDisconnect: disc, qr } = update;
      if (qr) {
        qrText = qr;
        pairingCode = null;
      }
      if (stateName) connection = stateName;
      if (disc) {
        lastDisconnect = disc?.error?.message || "Connection closed";
      }
      if (stateName === "close") {
        sock = null;
        const status = disc?.error?.output?.statusCode;
        if (status !== DisconnectReason.loggedOut) {
          setTimeout(() => startSocket().catch(err => logger.error(err)), 3000);
        } else {
          connection = "logged_out";
          qrText = null;
          pairingCode = null;
        }
      }
      if (stateName === "open") {
        connection = "connected";
        qrText = null;
        pairingCode = null;
        lastDisconnect = null;
      }
    });
  } catch (err) {
    sock = null;
    connection = "error";
    lastDisconnect = err?.message || String(err);
    logger.error(err);
  } finally {
    starting = false;
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "rexy-whatsapp-engine", connection });
});

app.get("/status", authorized, (_req, res) => {
  res.json({
    ok: true,
    connection,
    hasSocket: Boolean(sock),
    hasQr: Boolean(qrText),
    hasPairingCode: Boolean(pairingCode),
    lastDisconnect
  });
});

app.post("/pairing-code", authorized, async (req, res) => {
  const phone = cleanPhone(req.body?.phone || OWNER_WA_NUMBER);
  if (!phone || phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ ok: false, error: "Nomor harus format internasional, contoh 6281234567890" });
  }
  if (connection === "connected") {
    return res.status(409).json({ ok: false, error: "WhatsApp sudah terhubung" });
  }
  await startSocket();
  if (!sock) {
    return res.status(503).json({ ok: false, error: "Socket belum siap", detail: lastDisconnect });
  }
  try {
    const code = await sock.requestPairingCode(phone);
    pairingCode = code;
    return res.json({ ok: true, phone, pairingCode: code });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Gagal meminta pairing code", detail: err?.message || String(err) });
  }
});

app.get("/qr", authorized, async (_req, res) => {
  if (!qrText) return res.status(404).json({ ok: false, error: "QR belum tersedia" });
  const dataUrl = await QRCode.toDataURL(qrText);
  res.json({ ok: true, qr: dataUrl });
});

app.post("/logout", authorized, async (_req, res) => {
  try {
    if (sock) {
      await sock.logout();
      sock = null;
    }
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    connection = "logged_out";
    qrText = null;
    pairingCode = null;
    return res.json({ ok: true, message: "Sesi WhatsApp dihapus" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  logger.info(`REXY engine listening on ${PORT}`);
  // Do not initiate a WhatsApp session until the owner requests pairing.
});
