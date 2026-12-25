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
let qrText = null;
let pairingCode = null;
let senderPhone = null;
let starting = false;
let pairingBusy = false;
let reconnectTimer = null;

const intentionallyClosed = new WeakSet();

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

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

async function waitForPairingWindow(
  wa,
  timeoutMs = 8000
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (sock !== wa) {
      throw new Error(
        "Socket berubah sebelum pairing code diminta"
      );
    }

    const state = wa.ws?.readyState;

    if (state === 0 || state === 1) {
      await sleep(1800);

      if (sock !== wa) {
        throw new Error(
          "Socket berubah sebelum pairing code diminta"
        );
      }

      const afterWait = wa.ws?.readyState;

      if (afterWait === 0 || afterWait === 1) {
        return;
      }

      if (afterWait === 2 || afterWait === 3) {
        throw new Error(
          lastDisconnect ||
          "Connection Closed sebelum pairing"
        );
      }
    }

    if (state === 2 || state === 3) {
      throw new Error(
        lastDisconnect ||
        "Connection Closed sebelum pairing"
      );
    }

    await sleep(200);
  }

  throw new Error(
    "Timeout menunggu socket WhatsApp siap untuk pairing"
  );
}

async function startSocket() {
  if (sock) return sock;

  if (starting) {
    for (let i = 0; i < 120 && starting; i++) {
      await sleep(250);

      if (sock) return sock;
    }

    if (starting) {
      throw new Error("Socket masih dalam proses start");
    }

    if (sock) return sock;
  }

  starting = true;

  try {
    fs.mkdirSync(AUTH_DIR, {
      recursive: true
    });

    const {
      state,
      saveCreds
    } = await useMultiFileAuthState(AUTH_DIR);

    const { version } =
      await fetchLatestBaileysVersion();

    const wa = makeWASocket({
      version,
      logger,
      auth: state,
      browser: Browsers.ubuntu("REXY Engine"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock = wa;
    connection = "connecting";

    wa.ev.on("creds.update", saveCreds);

    wa.ev.on("connection.update", update => {
      const {
        connection: stateName,
        lastDisconnect: disc,
        qr
      } = update;

      const isCurrent = sock === wa;

      if (qr && isCurrent) {
        qrText = qr;
        pairingCode = null;
      }

      if (stateName && isCurrent) {
        connection = stateName;
      }

      if (disc) {
        const err = disc.error;
        const status = err?.output?.statusCode;

        lastDisconnect =
          `${status || "unknown"}: ${
            err?.message || "Connection closed"
          }`;

        logger.warn(
          {
            statusCode: status,
            message: err?.message
          },
          "WhatsApp connection update"
        );
      }

      if (stateName === "close") {
        const wasIntentionallyClosed =
          intentionallyClosed.has(wa);

        if (isCurrent) {
          sock = null;
        }

        if (wasIntentionallyClosed || !isCurrent) {
          return;
        }

        qrText = null;
        pairingCode = null;

        const status =
          disc?.error?.output?.statusCode;

        if (status === DisconnectReason.loggedOut) {
          connection = "logged_out";

          logger.error(
            "WhatsApp logged out. Pairing required."
          );
        } else {
          connection = "disconnected";

          if (!reconnectTimer && !pairingBusy) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;

              if (!sock && !pairingBusy) {
                startSocket().catch(err => {
                  lastDisconnect =
                    err?.message || String(err);

                  logger.error(
                    { err },
                    "Automatic reconnect failed"
                  );
                });
              }
            }, 5000);
          }
        }
      }

      if (stateName === "open" && isCurrent) {
        connection = "connected";
        qrText = null;
        pairingCode = null;
        lastDisconnect = null;

        logger.info(
          { phone: senderPhone },
          "WhatsApp connected"
        );
      }
    });

    return wa;

  } catch (err) {
    sock = null;
    connection = "error";
    lastDisconnect = err?.message || String(err);

    logger.error(
      { err },
      "Socket startup failed"
    );

    throw err;

  } finally {
    starting = false;
  }
}

async function closeCurrentSocket() {
  clearReconnect();

  for (let i = 0; i < 120 && starting; i++) {
    await sleep(250);
  }

  const old = sock;
  sock = null;

  if (old) {
    intentionallyClosed.add(old);

    try {
      old.end(
        new Error("Sender replaced by owner")
      );
    } catch (err) {
      logger.warn(
        { err },
        "Error while closing old socket"
      );
    }

    await sleep(800);
  }

  qrText = null;
  pairingCode = null;
  connection = "logged_out";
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
    senderPhone,
    lastDisconnect
  });
});

app.post(
  "/pairing-code",
  authorized,
  async (req, res) => {
    const phone = cleanPhone(
      req.body?.phone || OWNER_WA_NUMBER
    );

    if (
      !phone ||
      phone.length < 8 ||
      phone.length > 15
    ) {
      return res.status(400).json({
        ok: false,
        error:
          "Nomor harus format internasional, contoh 6281234567890"
      });
    }

    if (pairingBusy) {
      return res.status(409).json({
        ok: false,
        error: "Permintaan pairing sedang diproses"
      });
    }

    pairingBusy = true;
    let newSocket = null;

    try {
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

      newSocket = await startSocket();

      await waitForPairingWindow(
        newSocket,
        12000
      );

      if (sock !== newSocket) {
        throw new Error(
          "Socket berubah sebelum pairing code dibuat"
        );
      }

      if (connection === "connected") {
        return res.status(409).json({
          ok: false,
          error: "WhatsApp sudah terhubung"
        });
      }

      const code =
        await newSocket.requestPairingCode(phone);

      if (sock !== newSocket) {
        throw new Error(
          "Socket terputus saat pairing code dibuat"
        );
      }

      pairingCode = code;

      logger.info(
        { phone },
        "Pairing code generated"
      );

      return res.json({
        ok: true,
        phone,
        pairingCode: code
      });

    } catch (err) {
      lastDisconnect =
        err?.message || String(err);

      logger.error(
        { err, phone },
        "Pairing code request failed"
      );

      if (
        newSocket &&
        sock === newSocket
      ) {
        intentionallyClosed.add(newSocket);
        sock = null;

        try {
          newSocket.end(
            new Error(
              "Pairing failed; ready for owner retry"
            )
          );
        } catch {}
      }

      qrText = null;
      pairingCode = null;
      connection = "logged_out";

      clearReconnect();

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

app.get("/qr", authorized, async (_req, res) => {
  if (!qrText) {
    return res.status(404).json({
      ok: false,
      error: "QR belum tersedia"
    });
  }

  try {
    const dataUrl =
      await QRCode.toDataURL(qrText);

    return res.json({
      ok: true,
      qr: dataUrl
    });

  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || String(err)
    });
  }
});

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
      await closeCurrentSocket();

      fs.rmSync(AUTH_DIR, {
        recursive: true,
        force: true
      });

      senderPhone = null;
      lastDisconnect = null;
      connection = "logged_out";

      return res.json({
        ok: true,
        message: "Sesi WhatsApp dihapus"
      });

    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err?.message || String(err)
      });

    } finally {
      pairingBusy = false;
    }
  }
);

app.listen(PORT, "0.0.0.0", () => {
  logger.info(
    `REXY engine listening on ${PORT}`
  );
});
