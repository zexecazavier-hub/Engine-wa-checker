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
let generation = 0;

let socketReadyPromise = null;
let socketReadyResolve = null;
let socketReadyReject = null;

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
  if (!phone || phone.length < 6) {
    return "hidden";
  }

  return (
    phone.slice(0, 4) +
    "****" +
    phone.slice(-3)
  );
}

function errorMessage(error) {
  return (
    error?.message ||
    String(error || "Unknown error")
  );
}

function disconnectDetails(error) {
  return {
    statusCode:
      error?.output?.statusCode || null,
    message:
      errorMessage(error),
    data:
      error?.data || null
  };
}

function waitWithTimeout(
  promise,
  timeoutMs,
  message
) {
  let timer;

  return Promise.race([
    promise,

    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(message));
      }, timeoutMs);
    })
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function createReadyPromise() {
  socketReadyPromise = new Promise(
    (resolve, reject) => {
      socketReadyResolve = resolve;
      socketReadyReject = reject;
    }
  );

  return socketReadyPromise;
}

function resolveSocketReady() {
  if (socketReadyResolve) {
    socketReadyResolve(true);
    socketReadyResolve = null;
    socketReadyReject = null;
  }
}

function rejectSocketReady(error) {
  if (socketReadyReject) {
    socketReadyReject(error);
    socketReadyResolve = null;
    socketReadyReject = null;
  }
}

async function closeCurrentSocket() {
  const old = sock;

  sock = null;
  generation++;

  socketReadyPromise = null;
  socketReadyResolve = null;
  socketReadyReject = null;

  if (old) {
    try {
      old.end(
        new Error("Socket replaced by owner")
      );
    } catch (error) {
      logger.warn(
        { error: errorMessage(error) },
        "Could not close old socket"
      );
    }

    await sleep(1000);
  }

  connection = "disconnected";
  pairingCode = null;
  qrText = null;
}

async function startSocket() {
  if (sock) {
    return sock;
  }

  if (starting) {
    throw new Error(
      "Socket startup is already in progress"
    );
  }

  starting = true;

  const myGeneration = ++generation;

  try {
    fs.mkdirSync(AUTH_DIR, {
      recursive: true
    });

    const {
      state,
      saveCreds
    } = await useMultiFileAuthState(AUTH_DIR);

    const {
      version
    } = await fetchLatestBaileysVersion();

    createReadyPromise();

    const wa = makeWASocket({
      version,
      logger,
      auth: state,

      browser: Browsers.macOS("REXY"),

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
          "Failed to save credentials"
        );
      }
    });

    wa.ev.on("connection.update", update => {
      if (
        sock !== wa ||
        generation !== myGeneration
      ) {
        return;
      }

      const {
        connection: stateName,
        lastDisconnect: disc,
        qr
      } = update;

      if (qr) {
        qrText = qr;

        logger.info(
          "WhatsApp QR received"
        );

        resolveSocketReady();
      }

      if (stateName) {
        connection = stateName;

        logger.info(
          { stateName },
          "WhatsApp connection update"
        );
      }

      if (stateName === "connecting") {
        resolveSocketReady();
      }

      if (disc?.error) {
        const details = disconnectDetails(
          disc.error
        );

        lastDisconnect = JSON.stringify(details);

        logger.error(
          details,
          "WhatsApp disconnect detail"
        );
      }

      if (stateName === "open") {
        connection = "connected";

        pairingCode = null;
        qrText = null;
        lastDisconnect = null;

        resolveSocketReady();

        logger.info(
          "WhatsApp connected successfully"
        );
      }

      if (stateName === "close") {
        const status =
          disc?.error?.output?.statusCode;

        connection =
          status === DisconnectReason.loggedOut
            ? "logged_out"
            : "disconnected";

        pairingCode = null;
        qrText = null;

        const closeError = new Error(
          lastDisconnect ||
          "WhatsApp WebSocket connection closed"
        );

        rejectSocketReady(closeError);

        sock = null;

        logger.error(
          {
            statusCode: status || null,
            lastDisconnect
          },
          "WhatsApp socket closed"
        );
      }
    });

    return wa;

  } catch (error) {
    sock = null;
    connection = "error";

    lastDisconnect = errorMessage(error);

    rejectSocketReady(error);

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
  }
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

    senderPhone: senderPhone
      ? maskPhone(senderPhone)
      : null,

    lastDisconnect
  });
});

// PAIRING CODE
app.post(
  "/pairing-code",
  authorized,
  async (req, res) => {
    if (pairingBusy) {
      return res.status(409).json({
        ok: false,
        error: "Pairing sedang diproses"
      });
    }

    const phone = cleanPhone(
      req.body?.phone || OWNER_WA_NUMBER
    );

    if (
      phone.length < 8 ||
      phone.length > 15
    ) {
      return res.status(400).json({
        ok: false,
        error: "Nomor WhatsApp tidak valid"
      });
    }

    pairingBusy = true;

    let wa = null;

    try {
      logger.info(
        { phone: maskPhone(phone) },
        "Starting new pairing request"
      );

      // Tutup socket sebelumnya.
      await closeCurrentSocket();

      // Bersihkan sesi pairing lama.
      fs.rmSync(AUTH_DIR, {
        recursive: true,
        force: true
      });

      fs.mkdirSync(AUTH_DIR, {
        recursive: true
      });

      senderPhone = phone;

      pairingCode = null;
      qrText = null;
      lastDisconnect = null;

      connection = "connecting";

      // Buat socket baru.
      wa = await startSocket();

      const readyPromise = socketReadyPromise;

      // Tunggu event awal.
      await waitWithTimeout(
        readyPromise,
        35000,
        "Timeout menunggu WhatsApp mulai menghubungkan"
      );

      if (
        sock !== wa ||
        connection === "disconnected" ||
        connection === "logged_out"
      ) {
        throw new Error(
          lastDisconnect ||
          "WhatsApp socket closed before pairing"
        );
      }

      // Beri waktu untuk handshake.
      await sleep(5000);

      if (
        sock !== wa ||
        connection === "disconnected" ||
        connection === "logged_out"
      ) {
        throw new Error(
          lastDisconnect ||
          "WhatsApp connection closed before code request"
        );
      }

      if (connection === "connected") {
        return res.status(409).json({
          ok: false,
          error: "WhatsApp sudah terhubung"
        });
      }

      logger.info(
        "Requesting WhatsApp pairing code"
      );

      // Minta pairing code.
      const code = await waitWithTimeout(
        wa.requestPairingCode(phone),
        45000,
        "Timeout saat meminta pairing code"
      );

      if (!code) {
        throw new Error(
          "WhatsApp tidak mengembalikan pairing code"
        );
      }

      if (sock !== wa) {
        throw new Error(
          lastDisconnect ||
          "WhatsApp socket closed after code request"
        );
      }

      pairingCode = code;

      logger.info(
        {
          phone: maskPhone(phone),
          codeGenerated: true
        },
        "Pairing code generated"
      );

      return res.json({
        ok: true,
        phone,
        pairingCode: code
      });

    } catch (error) {
      const requestError = errorMessage(error);

      if (!lastDisconnect) {
        lastDisconnect = requestError;
      }

      logger.error(
        {
          phone: maskPhone(phone),
          error: requestError,
          disconnectReason: lastDisconnect,
          stack: error?.stack
        },
        "PAIRING REQUEST FAILED"
      );

      if (wa && sock === wa) {
        sock = null;

        try {
          wa.end(
            new Error("Pairing request failed")
          );
        } catch {}
      }

      pairingCode = null;
      qrText = null;

      if (connection !== "logged_out") {
        connection = "disconnected";
      }

      return res.status(500).json({
        ok: false,
        error: "Gagal meminta pairing code",
        detail: lastDisconnect
      });

    } finally {
      pairingBusy = false;
    }
  }
);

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

    return res.json({
      ok: true,
      qr
    });

  } catch (error) {
    return res.status(500).json({
      ok: false,
      error: errorMessage(error)
    });
  }
});

// LOGOUT
app.post(
  "/logout",
  authorized,
  async (_req, res) => {
    if (pairingBusy) {
      return res.status(409).json({
        ok: false,
        error: "Pairing sedang diproses"
      });
    }

    pairingBusy = true;

    try {
      const old = sock;

      await closeCurrentSocket();

      if (old) {
        try {
          await old.logout();
        } catch (error) {
          logger.warn(
            { error: errorMessage(error) },
            "WhatsApp logout returned an error"
          );
        }
      }

      fs.rmSync(AUTH_DIR, {
        recursive: true,
        force: true
      });

      senderPhone = null;
      pairingCode = null;
      qrText = null;
      lastDisconnect = null;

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
  }
);

// SERVER
app.listen(PORT, "0.0.0.0", () => {
  logger.info(
    `REXY engine listening on ${PORT}`
  );
});
