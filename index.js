
import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const AUTH_DIR = process.env.AUTH_DIR || "/data/auth";
const ENGINE_KEY = process.env.ENGINE_KEY;
const OWNER_WA_NUMBER = String(
  process.env.OWNER_WA_NUMBER || ""
).replace(/\D/g, "");

const logger = pino({
  level: process.env.LOG_LEVEL || "info"
});

let sock = null;
let connection = "disconnected";
let lastDisconnect = null;
let pairingCode = null;
let qrText = null;
let senderPhone = null;

let pairingBusy = false;
let starting = false;
let startupPromise = null;
let generation = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;
let shuttingDown = false;

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function authorized(req, res, next) {
  if (
    !ENGINE_KEY ||
    req.get("x-engine-key") !== ENGINE_KEY
  ) {
    return res.status(401).json({
      ok: false,
      error: "Unauthorized"
    });
  }
  next();
}

function cleanPhone(value) {
  return String(value || "").replace(/\D/g, "");
}

function maskPhone(phone) {
  if (!phone || phone.length < 6) return "hidden";
  return phone.slice(0, 4) + "****" + phone.slice(-3);
}

function errorMessage(error) {
  return error?.message || String(error || "Unknown error");
}

function disconnectDetails(error) {
  return {
    statusCode: error?.output?.statusCode || null,
    message: errorMessage(error),
    data: error?.data || null
  };
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer || connection === "logged_out") {
    return;
  }

  reconnectAttempts++;
  const delay = Math.min(
    15000,
    1500 * Math.pow(2, Math.min(reconnectAttempts - 1, 4))
  );

  logger.warn(
    { attempt: reconnectAttempts, delay },
    "Scheduling WhatsApp reconnection"
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    if (shuttingDown || sock || connection === "logged_out") {
      return;
    }

    try {
      await connectSocket();
    } catch (error) {
      lastDisconnect = errorMessage(error);
      logger.error(
        { error: lastDisconnect },
        "Automatic reconnection failed"
      );
      scheduleReconnect();
    }
  }, delay);
}

async function closeCurrentSocket() {
  clearReconnect();

  const old = sock;
  sock = null;
  generation++;

  if (old) {
    try {
      old.end(new Error("Socket replaced"));
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "Socket close warning"
      );
    }

    await sleep(800);
  }

  connection = "disconnected";
  pairingCode = null;
  qrText = null;
}

async function connectSocket() {
  if (sock) return sock;
  if (startupPromise) return startupPromise;

  startupPromise = (async () => {
    starting = true;
    const myGeneration = ++generation;

    try {
      fs.mkdirSync(AUTH_DIR, { recursive: true });

      const { state, saveCreds } =
        await useMultiFileAuthState(AUTH_DIR);

      const { version } = await fetchLatestBaileysVersion();

      const wa = makeWASocket({
        version,
        logger,
        auth: state,

        // Gunakan identitas browser desktop yang umum didukung.
        browser: Browsers.macOS("Chrome"),

        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,

        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 20000,
        retryRequestDelayMs: 2000
      });

      sock = wa;
      connection = "connecting";

      wa.ev.on("creds.update", async () => {
        try {
          await saveCreds();
        } catch (error) {
          logger.error(
            { error: errorMessage(error) },
            "Failed saving WhatsApp credentials"
          );
        }
      });

      wa.ev.on("connection.update", update => {
        if (sock !== wa || generation !== myGeneration) {
          return;
        }

        const { connection: stateName, lastDisconnect: disc, qr } = update;

        if (qr) {
          qrText = qr;
          logger.info("WhatsApp QR received");
        }

        if (stateName) {
          connection = stateName;
          logger.info({ stateName }, "WhatsApp connection update");
        }

        if (disc?.error) {
          lastDisconnect = JSON.stringify(
            disconnectDetails(disc.error)
          );

          logger.error(
            disconnectDetails(disc.error),
            "WhatsApp disconnect detail"
          );
        }

        if (stateName === "open") {
          connection = "connected";
          pairingCode = null;
          qrText = null;
          lastDisconnect = null;
          reconnectAttempts = 0;

          logger.info("WhatsApp connected successfully");
        }

        if (stateName === "close") {
          const status = disc?.error?.output?.statusCode;

          sock = null;
          pairingCode = null;
          qrText = null;

          if (status === DisconnectReason.loggedOut) {
            connection = "logged_out";
            logger.error("WhatsApp session logged out");
            return;
          }

          connection = "disconnected";

          logger.warn(
            { statusCode: status || null, lastDisconnect },
            "WhatsApp socket closed; reconnecting"
          );

          // Penting: jangan hapus AUTH_DIR di sini.
          // WhatsApp dapat memutus socket sementara setelah pairing.
          scheduleReconnect();
        }
      });

      return wa;

    } catch (error) {
      sock = null;
      connection = "disconnected";
      lastDisconnect = errorMessage(error);

      logger.error(
        {
          error: lastDisconnect,
          stack: error?.stack
        },
        "Socket startup failed"
      );

      throw error;

    } finally {
      starting = false;
      startupPromise = null;
    }
  })();

  return startupPromise;
}

async function waitForWebSocket(wa, timeoutMs = 45000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (sock !== wa) {
      throw new Error(
        lastDisconnect || "WhatsApp socket closed before pairing"
      );
    }

    if (connection === "logged_out") {
      throw new Error("WhatsApp session logged out");
    }

    // Tunggu WebSocket benar-benar terbuka, bukan hanya
    // menerima event status connecting.
    if (wa.ws && wa.ws.isOpen) {
      return true;
    }

    await sleep(250);
  }

  throw new Error("Timeout menunggu WebSocket WhatsApp terbuka");
}

// HEALTH
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "rexy-whatsapp-engine",
    connection,
    timestamp: new Date().toISOString()
  });
});

// STATUS
app.get("/status", authorized, (_req, res) => {
  res.json({
    ok: true,
    connection,
    hasSocket: Boolean(sock),
    hasQr: Boolean(qrText),
    hasPairingCode: Boolean(pairingCode),
    senderPhone: senderPhone ? maskPhone(senderPhone) : null,
    reconnectAttempts,
    lastDisconnect
  });
});

// PAIRING CODE
app.post("/pairing-code", authorized, async (req, res) => {
  if (pairingBusy) {
    return res.status(409).json({
      ok: false,
      error: "Pairing sedang diproses"
    });
  }

  const phone = cleanPhone(req.body?.phone || OWNER_WA_NUMBER);

  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({
      ok: false,
      error: "Nomor WhatsApp tidak valid"
    });
  }

  if (connection === "connected") {
    return res.status(409).json({
      ok: false,
      error: "WhatsApp sudah terhubung"
    });
  }

  pairingBusy = true;

  try {
    logger.info(
      { phone: maskPhone(phone) },
      "Starting pairing request"
    );

    shuttingDown = false;
    clearReconnect();

    // Tutup socket lama, tetapi pertahankan kredensial.
    await closeCurrentSocket();

    senderPhone = phone;
    pairingCode = null;
    qrText = null;
    lastDisconnect = null;
    reconnectAttempts = 0;

    const wa = await connectSocket();

    // Tunggu WebSocket terbuka sungguhan.
    await waitForWebSocket(wa, 45000);

    if (sock !== wa) {
      throw new Error("Socket berubah sebelum pairing code diminta");
    }

    logger.info("WebSocket ready; requesting pairing code");

    const code = await Promise.race([
      wa.requestPairingCode(phone),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Timeout meminta pairing code")),
          45000
        )
      )
    ]);

    if (!code) {
      throw new Error("WhatsApp tidak mengembalikan pairing code");
    }

    if (sock !== wa) {
      throw new Error(
        lastDisconnect || "Socket tertutup setelah meminta kode"
      );
    }

    pairingCode = code;

    logger.info(
      { phone: maskPhone(phone) },
      "Pairing code generated successfully"
    );

    return res.json({
      ok: true,
      phone,
      pairingCode: code
    });

  } catch (error) {
    const detail = errorMessage(error);

    if (!lastDisconnect) {
      lastDisconnect = detail;
    }

    logger.error(
      {
        phone: maskPhone(phone),
        error: detail,
        lastDisconnect
      },
      "PAIRING REQUEST FAILED"
    );

    pairingCode = null;

    return res.status(500).json({
      ok: false,
      error: "Gagal meminta pairing code",
      detail: lastDisconnect
    });

  } finally {
    pairingBusy = false;
  }
});

// QR
app.get("/qr", authorized, async (_req, res) => {
  if (!qrText) {
    return res.status(404).json({
      ok: false,
      error: "QR belum tersedia"
    });
  }

  try {
    const qr = await QRCode.toDataURL(qrText);
    return res.json({ ok: true, qr });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: errorMessage(error)
    });
  }
});

// LOGOUT
app.post("/logout", authorized, async (_req, res) => {
  if (pairingBusy) {
    return res.status(409).json({
      ok: false,
      error: "Pairing sedang diproses"
    });
  }

  pairingBusy = true;
  shuttingDown = true;

  try {
    await closeCurrentSocket();

    fs.rmSync(AUTH_DIR, {
      recursive: true,
      force: true
    });

    senderPhone = null;
    pairingCode = null;
    qrText = null;
    lastDisconnect = null;
    reconnectAttempts = 0;
    connection = "logged_out";

    return res.json({
      ok: true,
      message: "Sesi WhatsApp berhasil dihapus"
    });

  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: errorMessage(error)
    });

  } finally {
    pairingBusy = false;
  }
});

// SERVER
app.listen(PORT, "0.0.0.0", () => {
  logger.info(`REXY engine listening on ${PORT}`);
});
