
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

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function authorized(req, res, next) {
  if (!ENGINE_KEY || req.get("x-engine-key") !== ENGINE_KEY) {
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

function disconnectDetails(error) {
  return {
    statusCode: error?.output?.statusCode || null,
    message: error?.message || "Connection closed",
    data: error?.data || null
  };
}

function waitWithTimeout(promise, timeoutMs, message) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(message)),
        timeoutMs
      );
    })
  ]).finally(() => clearTimeout(timer));
}

async function closeCurrentSocket() {
  const old = sock;

  sock = null;
  generation++;
  socketReadyPromise = null;

  if (old) {
    try {
      old.end(new Error("Socket replaced by owner"));
    } catch (error) {
      logger.warn(
        { message: error?.message },
        "Could not close previous socket"
      );
    }

    await sleep(800);
  }

  connection = "disconnected";
  pairingCode = null;
  qrText = null;
}

async function startSocket() {
  if (sock) return sock;

  if (starting) {
    for (let i = 0; i < 100; i++) {
      await sleep(200);

      if (sock) return sock;
      if (!starting) break;
    }

    if (sock) return sock;

    throw new Error("Socket startup is already in progress");
  }

  starting = true;
  const myGeneration = ++generation;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    const { version } =
      await fetchLatestBaileysVersion();

    let readyResolve;
    let readyReject;
    let readySettled = false;

    socketReadyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });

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
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 2000
    });

    sock = wa;
    connection = "connecting";

    wa.ev.on("creds.update", saveCreds);

    wa.ev.on("connection.update", update => {
      if (
        sock !== wa ||
        generation !== myGeneration
      ) return;

      const {
        connection: stateName,
        lastDisconnect: disc,
        qr
      } = update;

      if (qr) {
        qrText = qr;
        logger.info("WhatsApp emitted QR event");
      }

      if (stateName) {
        connection = stateName;

        logger.info(
          { stateName },
          "WhatsApp connection state changed"
        );
      }

      // Baileys readiness uses connection.update.
      // Do not depend on wa.ws.readyState.
      if (
        !readySettled &&
        (stateName === "connecting" || Boolean(qr))
      ) {
        readySettled = true;
        readyResolve(true);
      }

      if (disc?.error) {
        const details = disconnectDetails(disc.error);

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

        logger.info("WhatsApp connected successfully");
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

        if (!readySettled) {
          readySettled = true;

          readyReject(
            new Error(
              lastDisconnect ||
              "WhatsApp closed before pairing became ready"
            )
          );
        }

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

    lastDisconnect =
      error?.message || String(error);

    logger.error(
      {
        message: lastDisconnect,
        stack: error?.stack
      },
      "Could not start WhatsApp socket"
    );

    throw error;

  } finally {
    starting = false;
  }
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "rexy-whatsapp-engine",
    connection
  });
});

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

app.post("/pairing-code", authorized, async (req, res) => {
  if (pairingBusy) {
    return res.status(409).json({
      ok: false,
      error: "Pairing sedang diproses"
    });
  }

  const phone = cleanPhone(
    req.body?.phone || OWNER_WA_NUMBER
  );

  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({
      ok: false,
      error:
        "Nomor tidak valid. Gunakan format internasional tanpa tanda +, contoh 6281234567890"
    });
  }

  pairingBusy = true;
  let wa = null;

  try {
    logger.info(
      { phone: maskPhone(phone) },
      "New owner pairing request"
    );

    // Start each retry with a fresh auth state.
    await closeCurrentSocket();

    fs.rmSync(AUTH_DIR, {
      recursive: true,
      force: true
    });

    fs.mkdirSync(AUTH_DIR, {
      recursive: true
    });

    senderPhone = phone;
    lastDisconnect = null;
    connection = "connecting";

    wa = await startSocket();

    // Wait for Baileys connection.update event.
    await waitWithTimeout(
      socketReadyPromise,
      35000,
      "Timeout menunggu event connecting/QR dari WhatsApp"
    );

    if (sock !== wa) {
      throw new Error(
        lastDisconnect ||
        "WhatsApp socket closed before pairing request"
      );
    }

    if (connection === "connected") {
      return res.status(409).json({
        ok: false,
        error: "WhatsApp sudah terhubung"
      });
    }

    const code = await waitWithTimeout(
      wa.requestPairingCode(phone),
      45000,
      "Timeout saat WhatsApp memproses pairing code"
    );

    if (
      !code ||
      sock !== wa ||
      connection === "disconnected" ||
      connection === "logged_out"
    ) {
      throw new Error(
        lastDisconnect ||
        "WhatsApp disconnected while generating pairing code"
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
    lastDisconnect =
      error?.message || String(error);

    logger.error(
      {
        phone: maskPhone(phone),
        error: lastDisconnect,
        stack: error?.stack
      },
      "PAIRING REQUEST FAILED"
    );

    if (wa && sock === wa) {
      sock = null;

      try {
        wa.end(new Error("Pairing request failed"));
      } catch {}
    }

    pairingCode = null;
    qrText = null;
    connection = "disconnected";

    return res.status(500).json({
      ok: false,
      error: "Gagal meminta pairing code",
      detail: lastDisconnect
    });

  } finally {
    pairingBusy = false;
  }
});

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
      error: error?.message || String(error)
    });
  }
});

app.post("/logout", authorized, async (_req, res) => {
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
          { message: error?.message },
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
      error: error?.message || String(error)
    });

  } finally {
    pairingBusy = false;
  }
});

app.listen(PORT, "0.0.0.0", () => {
  logger.info(`REXY engine listening on ${PORT}`);
});
