require("dotenv").config();
const dns = require("dns").promises;
const nodemailer = require("nodemailer");
const express = require("express");
const cors = require("cors");
const path = require("path");
const mqtt = require("mqtt");
const { createClient } = require("@supabase/supabase-js");

const mailTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: Number(process.env.SMTP_PORT || 465),
  secure: Number(process.env.SMTP_PORT || 465) === 465,
  family: 4,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "web")));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY,
);
const mqttClient = mqtt.connect("mqtt://broker.hivemq.com:1883");
const topicCmd = "umbllocker/command";
const topicStatus = "umbllocker/status";

let sseClients = [];
let irState = { ir1: 1, ir2: 1, ir4: 0, ir5: 0 };
let irConnected = false;

let activeNfcSession = {
  unlocked: false,
  uid: null,
  expiresAt: 0,
  waitingRfidReturn: false,
};

function isNfcSessionValid() {
  if (activeNfcSession.unlocked && Date.now() < activeNfcSession.expiresAt) {
    return true;
  }
  activeNfcSession = {
    unlocked: false,
    uid: null,
    expiresAt: 0,
    waitingRfidReturn: false,
  };
  return false;
}

const activeTxEmails = new Set();
const lockedSlots = new Set();
const otpRequestCooldown = new Map();
const verifiedEmailsCache = new Set();
const pendingEmailVerifications = new Map(); 
const remindedTxCache = new Set();

const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "tempmail.com",
  "10minutemail.com",
  "guerrillamail.com",
  "yopmail.com",
  "trashmail.com",
  "throwawaymail.com",
  "getnada.com",
  "fakeinbox.com",
  "dispostable.com",
]);

async function validateRealEmailDomain(email) {
  const clean = String(email || "").trim().toLowerCase();
  const basicRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!basicRegex.test(clean)) {
    return { valid: false, reason: "Format penulisan email tidak valid." };
  }

  const domain = clean.split("@")[1];
  if (DISPOSABLE_DOMAINS.has(domain)) {
    return {
      valid: false,
      reason: "Email sementara (disposable) tidak diizinkan. Gunakan email pribadi aktif.",
    };
  }

  try {
    const mxRecords = await dns.resolveMx(domain);
    if (!mxRecords || mxRecords.length === 0) {
      return {
        valid: false,
        reason: `Domain '@${domain}' tidak memiliki server penerima email yang aktif.`,
      };
    }
    return { valid: true };
  } catch (err) {
    return {
      valid: false,
      reason: `Domain '@${domain}' tidak ditemukan. Periksa kembali kemungkinan salah ketik.`,
    };
  }
}

async function isEmailVerifiedInSystem(cleanEmail) {
  if (verifiedEmailsCache.has(cleanEmail)) return true;
  try {
    const { data } = await supabase
      .from("users")
      .select("id, email_verified")
      .ilike("email", cleanEmail)
      .eq("email_verified", true)
      .limit(1);

    if (data && data.length > 0) {
      verifiedEmailsCache.add(cleanEmail);
      return true;
    }
  } catch (_) {}
  return false;
}

function calculateSewaPenalty(tx, now = new Date()) {
  const tenggat = new Date(tx.waktu_tenggat);
  const depositAwal = Number(tx.deposit_jaminan || 20000);
  if (now <= tenggat) {
    return {
      isLate: false,
      hariTerlambat: 0,
      denda: 0,
      depositKembali: depositAwal,
      isForfeited: false,
    };
  }

  const diffMs = now.getTime() - tenggat.getTime();
  const hariTerlambat = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  const isForfeited = hariTerlambat > 10;
  const denda = Math.min(depositAwal, hariTerlambat * 2000);
  const depositKembali = Math.max(0, depositAwal - denda);

  return {
    isLate: true,
    hariTerlambat,
    denda,
    depositKembali,
    isForfeited,
  };
}

function calculateTitipPenalty(tx, now = new Date()) {
  const tenggat = new Date(tx.waktu_tenggat);
  const depositAwal = Number(tx.deposit_jaminan || 3000);
  if (now <= tenggat) {
    return {
      isLate: false,
      hariTerlambat: 0,
      denda: 0,
      depositKembali: depositAwal,
      isConfiscated: false,
      biayaTebusTotal: 0,
    };
  }

  const diffMs = now.getTime() - tenggat.getTime();
  const hariTerlambat = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  const isConfiscated = hariTerlambat >= 4 || tx.status_transaksi === "CONFISCATED";
  const denda = Math.min(3000, hariTerlambat * 1000);
  const depositKembali = Math.max(0, depositAwal - denda);
  const biayaTebusTotal = isConfiscated ? 3000 + 10000 : 0; // Denda 3 hari (3.000) + Tebusan (10.000)

  return {
    isLate: true,
    hariTerlambat,
    denda,
    depositKembali,
    isConfiscated,
    biayaTebusTotal,
  };
}

async function forfeitSewaTransaction(tx, reasonNote = "Melewati batas denda 10 hari") {
  const nowIso = new Date().toISOString();
  await supabase
    .from("transactions")
    .update({
      status_transaksi: "FORFEITED",
      denda_amount: Number(tx.deposit_jaminan || 20000),
      refund_amount: 0,
      waktu_selesai: nowIso,
    })
    .eq("id", tx.id);

  // Nonaktifkan stiker RFID payung tersebut agar tidak bisa dipakai kembali
  if (tx.umbrella_id) {
    await supabase
      .from("umbrellas")
      .update({ status: "FORFEITED", slot_name: null })
      .eq("id", tx.umbrella_id);
  } else if (tx.locker_id) {
    const { data: locker } = await supabase
      .from("lockers")
      .select("slot_name")
      .eq("id", tx.locker_id)
      .limit(1);
    if (locker && locker.length > 0) {
      await supabase
        .from("umbrellas")
        .update({ status: "FORFEITED", slot_name: null })
        .eq("slot_name", locker[0].slot_name)
        .eq("status", "RENTED");
    }
  }

  if (tx.user_id) {
    await supabase.from("otp_codes").delete().eq("user_id", tx.user_id);
  }
  console.log(`⚠️ Transaksi SEWA #${tx.id} diubah ke FORFEITED (${reasonNote}).`);
}

async function confiscateTitipTransaction(tx) {
  const nowIso = new Date().toISOString();
  await supabase
    .from("transactions")
    .update({
      status_transaksi: "CONFISCATED",
      denda_amount: 3000,
      refund_amount: 0,
      waktu_selesai: nowIso,
    })
    .eq("id", tx.id);

  if (tx.user_id) {
    await supabase.from("otp_codes").delete().eq("user_id", tx.user_id);
  }
  console.log(`⚠️ Transaksi TITIP #${tx.id} diubah ke CONFISCATED (Diamankan Admin).`);
}

async function calculateLiveAvailability() {
  const irSewa = (irState.ir1 === 1 ? 1 : 0) + (irState.ir2 === 1 ? 1 : 0);
  const irTitip = (irState.ir4 === 0 ? 1 : 0) + (irState.ir5 === 0 ? 1 : 0);

  if (irConnected) {
    return { sewaTersedia: irSewa, titipKosong: irTitip, irConnected: true };
  }

  try {
    const { data: activeTx } = await supabase
      .from("transactions")
      .select("type")
      .eq("status_transaksi", "ACTIVE");

    const activeSewaCount = (activeTx || []).filter((t) => t.type === "SEWA").length;
    const activeTitipCount = (activeTx || []).filter((t) => t.type === "TITIP").length;

    return {
      sewaTersedia: Math.max(0, 2 - activeSewaCount),
      titipKosong: Math.max(0, 2 - activeTitipCount),
      irConnected: false,
    };
  } catch (err) {
    return { sewaTersedia: irSewa, titipKosong: irTitip, irConnected: false };
  }
}

mqttClient.on("connect", () => {
  console.log("✅ Connected to HiveMQ Broker!");
  mqttClient.subscribe(topicStatus);
});

mqttClient.on("message", async (topic, message) => {
  const msg = message.toString();
  console.log(`📡 MQTT Received [${topic}]: ${msg}`);

  if (msg.startsWith("IR_STATE:")) {
    const parts = msg.replace("IR_STATE:", "").split(",").map(Number);
    irState.ir1 = parts[0];
    irState.ir2 = parts[1];
    irState.ir4 = parts[2];
    irState.ir5 = parts[3];
    irConnected = true;

    const live = await calculateLiveAvailability();
    broadcastSSE({ type: "IR_UPDATE", ...live });
  } else if (msg === "SYSTEM_ACTIVATED") {
    activeNfcSession = {
      unlocked: true,
      uid: "PUSH_BUTTON_NFC",
      expiresAt: Date.now() + 3 * 60 * 1000,
      waitingRfidReturn: false,
    };
    broadcastSSE({
      type: "SYSTEM_ACTIVATED",
      message: "🔘 Tombol ditekan! Silakan tempelkan HP NFC ke reader RC522.",
    });
  } else if (msg.startsWith("NFC_SESSION_START:")) {
    const uid = msg.split(":")[1] || "HP_NFC";
    activeNfcSession = {
      unlocked: true,
      uid,
      expiresAt: Date.now() + 5 * 60 * 1000,
      waitingRfidReturn: false,
    };
    broadcastSSE({
      type: "NFC_UNLOCKED",
      uid,
      message: "📱 NFC HP Terdeteksi! Silakan isi keperluan Anda.",
    });
  } else if (msg.startsWith("RFID_CHECK:")) {
    const uid = msg.replace("RFID_CHECK:", "").trim().toUpperCase();
    try {
      // Cek status stiker RFID pada tabel umbrellas
      const { data: umbrellaList } = await supabase
        .from("umbrellas")
        .select("*")
        .eq("rfid_uid", uid)
        .limit(1);

      const umbrella = umbrellaList && umbrellaList[0];
      if (!umbrella || umbrella.status === "FORFEITED") {
        mqttClient.publish(topicCmd, "RFID_DENIED:STIKER_HANGUS");
        broadcastSSE({
          type: "RFID_FAILED",
          message:
            "❌ Stiker RFID sudah tidak berlaku! Payung telah melewati batas denda 10 hari dan resmi menjadi hak milik pengguna.",
        });
        return;
      }

      // Cari transaksi SEWA yang masih ACTIVE untuk payung tersebut
      let { data: activeSewa } = await supabase
        .from("transactions")
        .select("*")
        .eq("type", "SEWA")
        .eq("status_transaksi", "ACTIVE")
        .eq("umbrella_id", umbrella.id)
        .order("id", { ascending: false })
        .limit(1);

      // Fallback untuk transaksi lama sebelum umbrella_id terisi
      if (!activeSewa || activeSewa.length === 0) {
        const fallbackRes = await supabase
          .from("transactions")
          .select("*")
          .eq("type", "SEWA")
          .eq("status_transaksi", "ACTIVE")
          .order("id", { ascending: false })
          .limit(1);
        activeSewa = fallbackRes.data;
      }

      if (!activeSewa || activeSewa.length === 0) {
        mqttClient.publish(topicCmd, "RFID_DENIED:NO_ACTIVE_TX");
        broadcastSSE({
          type: "RFID_FAILED",
          message: "⚠️ Stiker terbaca, tetapi tidak ditemukan transaksi SEWA yang aktif.",
        });
        return;
      }

      const tx = activeSewa[0];
      const penaltyInfo = calculateSewaPenalty(tx);

      // Jika terlambat > 10 hari, hanguskan stiker & tolak pengembalian
      if (penaltyInfo.isForfeited) {
        await forfeitSewaTransaction(tx, `Terlambat ${penaltyInfo.hariTerlambat} hari saat scan RFID`);
        mqttClient.publish(topicCmd, "RFID_DENIED:STIKER_HANGUS");
        broadcastSSE({
          type: "RFID_FAILED",
          message: `❌ Pengembalian ditolak! Keterlambatan (${penaltyInfo.hariTerlambat} hari) melebihi batas 10 hari. Deposit Rp 20.000 habis dan payung telah menjadi hak milik Anda.`,
        });
        return;
      }

      // Cari slot SEWA yang fisik lokernya kosong (IR == 0 -> sensor HIGH di ESP32)
      let targetSlotName = null;
      if (irState.ir1 === 0) targetSlotName = "SEWA_1";
      else if (irState.ir2 === 0) targetSlotName = "SEWA_2";

      if (!targetSlotName) {
        mqttClient.publish(topicCmd, "RFID_DENIED:SLOT_PENUH");
        broadcastSSE({
          type: "RFID_FAILED",
          message: "❌ Semua loker pengembalian sedang penuh. Silakan hubungi Customer Service/Admin.",
        });
        return;
      }

      const { data: targetLocker } = await supabase
        .from("lockers")
        .select("*")
        .eq("slot_name", targetSlotName)
        .limit(1);
      const targetLockerId = targetLocker && targetLocker[0] ? targetLocker[0].id : tx.locker_id;

      const nowIso = new Date().toISOString();
      await supabase
        .from("transactions")
        .update({
          status_transaksi: "COMPLETED",
          waktu_kembali: nowIso,
          waktu_selesai: nowIso,
          denda_amount: penaltyInfo.denda,
          refund_amount: penaltyInfo.depositKembali,
        })
        .eq("id", tx.id);

      await supabase
        .from("umbrellas")
        .update({ status: "IN_LOCKER", slot_name: targetSlotName })
        .eq("id", umbrella.id);

      await supabase
        .from("lockers")
        .update({ is_occupied: true, last_status_change: new Date() })
        .eq("id", targetLockerId);

      await supabase.from("otp_codes").delete().eq("user_id", tx.user_id);

      // Catat log pengembalian deposit jika masih ada sisa deposit
      if (penaltyInfo.depositKembali > 0) {
        const { data: uData } = await supabase
          .from("users")
          .select("bank_wallet, nomor_rekening")
          .eq("id", tx.user_id)
          .limit(1);
        if (uData && uData[0]) {
          await supabase.from("refund_logs").insert([
            {
              transaction_id: tx.id,
              bank_wallet: uData[0].bank_wallet,
              nomor_rekening: uData[0].nomor_rekening,
              jumlah_refund: penaltyInfo.depositKembali,
              status_transfer: "SUCCESS",
            },
          ]);
        }
      }

      activeNfcSession.waitingRfidReturn = false;
      mqttClient.publish(topicCmd, `RFID_APPROVED:${targetSlotName}:${uid}`);

      const live = await calculateLiveAvailability();
      broadcastSSE({ type: "IR_UPDATE", ...live });

      const infoDenda = penaltyInfo.isLate
        ? ` Terlambat ${penaltyInfo.hariTerlambat} hari (Denda Rp ${penaltyInfo.denda.toLocaleString("id-ID")}). Sisa deposit Rp ${penaltyInfo.depositKembali.toLocaleString("id-ID")} dikembalikan.`
        : ` Tepat waktu! Deposit Rp ${penaltyInfo.depositKembali.toLocaleString("id-ID")} dikembalikan penuh.`;

      broadcastSSE({
        type: "RFID_SUCCESS",
        uid,
        message: `🎉 Stiker Valid! Loker ${targetSlotName} terbuka, silakan masukkan payung lalu tutup pintu.${infoDenda}`,
      });
    } catch (err) {
      console.error("Gagal memproses RFID_CHECK:", err.message);
      mqttClient.publish(topicCmd, "RFID_DENIED:SERVER_ERROR");
    }
  } else if (msg === "RFID_REJECTED_FLOW") {
    broadcastSSE({
      type: "RFID_FAILED",
      message: "❌ Ikuti urutan: Tekan Push Button → Tap HP NFC → Pilih menu Scan RFID di Web terlebih dahulu.",
    });
  } else if (msg === "RFID_INVALID") {
    broadcastSSE({
      type: "RFID_FAILED",
      message: "❌ Tekan tombol push button terlebih dahulu sebelum tap HP.",
    });
  } else if (msg === "DOOR_TAMPER") {
    broadcastSSE({
      type: "DOOR_TAMPER",
      message: "⚠️ PERINGATAN: Terdeteksi pintu dibuka-tutup berulang kali! Segera tutup pintu dengan rapat.",
    });
  } else if (msg === "DOOR_CLOSED") {
    activeNfcSession = { unlocked: false, uid: null, expiresAt: 0, waitingRfidReturn: false };
    broadcastSSE({
      type: "DOOR_CLOSED",
      message: "🔒 Pintu loker telah ditutup dan dikunci aman. Sesi selesai, terima kasih!",
    });
  } else if (msg === "DOOR_CLOSED_WARN") {
    activeNfcSession = { unlocked: false, uid: null, expiresAt: 0, waitingRfidReturn: false };
    broadcastSSE({
      type: "DOOR_CLOSED",
      message: "⚠️ Pintu loker dikunci, namun sensor mendeteksi payung belum diambil/dimasukkan. Hubungi CS jika butuh bantuan.",
    });
  } else if (msg === "DOOR_TIMEOUT") {
    activeNfcSession = { unlocked: false, uid: null, expiresAt: 0, waitingRfidReturn: false };
    broadcastSSE({
      type: "DOOR_TIMEOUT",
      message: "⏱️ Batas waktu pintu habis! Segera tutup pintu loker hingga rapat.",
    });
  }
});

app.post("/api/verify-email/check", async (req, res) => {
  const cleanEmail = String(req.body.email || "").trim().toLowerCase();
  if (!cleanEmail) {
    return res.status(400).json({ success: false, message: "Email wajib diisi." });
  }
  const verified = await isEmailVerifiedInSystem(cleanEmail);
  return res.json({ success: true, verified });
});

app.post("/api/verify-email/request", async (req, res) => {
  if (!isNfcSessionValid()) {
    return res.status(403).json({
      success: false,
      message: "Sesi NFC belum aktif. Tekan Push Button & tap HP NFC terlebih dahulu.",
    });
  }

  const cleanEmail = String(req.body.email || "").trim().toLowerCase();
  const domainCheck = await validateRealEmailDomain(cleanEmail);
  if (!domainCheck.valid) {
    return res.status(400).json({ success: false, message: domainCheck.reason });
  }

  if (await isEmailVerifiedInSystem(cleanEmail)) {
    return res.json({
      success: true,
      alreadyVerified: true,
      message: "Email Anda sudah terverifikasi aktif.",
    });
  }

  const cooldownKey = `VERIFY_EMAIL:${cleanEmail}`;
  const now = Date.now();
  const nextAllowedAt = otpRequestCooldown.get(cooldownKey) || 0;
  if (now < nextAllowedAt) {
    const sisaDetik = Math.ceil((nextAllowedAt - now) / 1000);
    return res.status(429).json({
      success: false,
      message: `Mohon tunggu ${sisaDetik} detik sebelum meminta kode verifikasi baru.`,
    });
  }

  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  pendingEmailVerifications.set(cleanEmail, { otp, expiresAt });

  try {
    await supabase.from("otp_codes").insert([
      {
        email: cleanEmail,
        otp_code: otp,
        expires_at: new Date(expiresAt).toISOString(),
      },
    ]);

    await mailTransporter.sendMail({
      from: `"PayungTeduh Smart Locker" <${process.env.SMTP_USER}>`,
      to: cleanEmail,
      subject: `[PayungTeduh] Kode Verifikasi Email Pendaftaran: ${otp}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 20px; border: 1px solid #cbd5e1; border-radius: 12px;">
          <h2 style="color: #075985; margin-bottom: 8px;">☂️ Verifikasi Email PayungTeduh</h2>
          <p style="color: #334155; font-size: 14px;">Gunakan kode OTP berikut untuk memastikan email Anda aktif menerima pengingat batas waktu dan kode pengambilan loker:</p>
          <div style="background: #f1f5f9; padding: 16px; text-align: center; border-radius: 8px; margin: 16px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #0f172a;">${otp}</span>
          </div>
          <p style="color: #64748b; font-size: 12px;">Berlaku selama 5 menit.</p>
        </div>
      `,
    });

    otpRequestCooldown.set(cooldownKey, Date.now() + 30 * 1000);
    return res.json({
      success: true,
      message: `Kode verifikasi 4 digit telah dikirim ke ${cleanEmail}. Cek kotak masuk/spam Anda!`,
    });
  } catch (err) {
    console.error("Gagal kirim email verifikasi:", err.message);
    return res.status(500).json({
      success: false,
      message: "Gagal mengirim email verifikasi. Pastikan alamat email aktif dan benar.",
    });
  }
});

app.post("/api/verify-email/confirm", async (req, res) => {
  const cleanEmail = String(req.body.email || "").trim().toLowerCase();
  const otp = String(req.body.otp || "").trim();

  const record = pendingEmailVerifications.get(cleanEmail);
  if (!record || Date.now() > record.expiresAt || record.otp !== otp) {
    return res.status(400).json({
      success: false,
      message: "Kode verifikasi email salah atau sudah kadaluwarsa.",
    });
  }

  pendingEmailVerifications.delete(cleanEmail);
  verifiedEmailsCache.add(cleanEmail);
  await supabase.from("otp_codes").delete().eq("email", cleanEmail);

  return res.json({
    success: true,
    message: "Email berhasil terverifikasi nyata! Silakan lanjutkan pembayaran.",
  });
});

app.get("/api/session-status", (req, res) => {
  const isValid =
    activeNfcSession.unlocked && Date.now() < activeNfcSession.expiresAt;
  if (!isValid) activeNfcSession.unlocked = false;
  res.json({ unlocked: isValid, expiresAt: activeNfcSession.expiresAt });
});

app.get("/api/availability", async (req, res) => {
  const live = await calculateLiveAvailability();
  res.json({ success: true, ...live });
});

app.post("/api/session-lock", (req, res) => {
  activeNfcSession = { unlocked: false, uid: null, expiresAt: 0 };
  res.json({ success: true });
});

app.post("/api/oled-status", (req, res) => {
  const { status } = req.body;
  if (status === "WAIT_RFID_RETURN") {
    if (!isNfcSessionValid()) {
      return res.status(403).json({
        success: false,
        message: "Sesi NFC belum aktif. Tekan Push Button dan tap HP NFC terlebih dahulu.",
      });
    }
    activeNfcSession.waitingRfidReturn = true;
  } else if (status === "CANCEL_RFID_RETURN") {
    activeNfcSession.waitingRfidReturn = false;
  }

  if (status) {
    mqttClient.publish(topicCmd, `OLED:${status}`);
  }
  res.json({ success: true });
});

function broadcastSSE(data) {
  sseClients.forEach((client) =>
    client.res.write(`data: ${JSON.stringify(data)}\n\n`),
  );
}

app.get("/api/events", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const clientId = Date.now();
  const newClient = { id: clientId, res };
  sseClients.push(newClient);

  const live = await calculateLiveAvailability();
  res.write(`data: ${JSON.stringify({ type: "IR_UPDATE", ...live })}\n\n`);

  req.on("close", () => {
    sseClients = sseClients.filter((c) => c.id !== clientId);
  });
});

function generateOTP() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

app.post("/api/transaction", async (req, res) => {
  if (!isNfcSessionValid()) {
    return res.status(403).json({
      success: false,
      message: "Sesi NFC belum aktif atau sudah selesai. Tekan Push Button & tap HP NFC terlebih dahulu.",
    });
  }

  const { nama, email, bank, no_rek, type } = req.body;
  if (!nama || !email || !bank || !no_rek || !type) {
    return res.status(400).json({ success: false, message: "Data transaksi belum lengkap!" });
  }

  const cleanEmail = email.trim().toLowerCase();
  const domainCheck = await validateRealEmailDomain(cleanEmail);
  if (!domainCheck.valid) {
    return res.status(400).json({ success: false, message: domainCheck.reason });
  }

  const emailVerified = await isEmailVerifiedInSystem(cleanEmail);
  if (!emailVerified) {
    return res.status(400).json({
      success: false,
      message: "Email belum diverifikasi! Klik tombol 'Verifikasi Email' dan masukkan kode OTP yang masuk ke email Anda.",
    });
  }

  if (activeTxEmails.has(cleanEmail)) {
    return res.status(429).json({
      success: false,
      message: "Transaksi untuk email ini sedang diproses. Mohon tunggu sebentar...",
    });
  }

  activeTxEmails.add(cleanEmail);
  let reservedSlotName = null;

  try {
    const isSewa = type === "SEWA";
    const [{ data: lockers }, { data: activeTxs }] = await Promise.all([
      supabase.from("lockers").select("*"),
      supabase
        .from("transactions")
        .select("locker_id")
        .eq("status_transaksi", "ACTIVE"),
    ]);

    const lockerByName = {};
    (lockers || []).forEach((l) => {
      lockerByName[l.slot_name] = l;
    });
    const activeLockerIds = new Set((activeTxs || []).map((t) => t.locker_id));

    const candidates = isSewa
      ? [
          { slotName: "SEWA_1", irReady: irState.ir1 === 1 },
          { slotName: "SEWA_2", irReady: irState.ir2 === 1 },
        ]
      : [
          { slotName: "TITIP_1", irReady: irState.ir4 === 0 },
          { slotName: "TITIP_2", irReady: irState.ir5 === 0 },
        ];

    let selectedLocker = null;
    for (const c of candidates) {
      const locker = lockerByName[c.slotName];
      if (
        locker &&
        c.irReady &&
        !lockedSlots.has(c.slotName) &&
        !activeLockerIds.has(locker.id)
      ) {
        selectedLocker = locker;
        reservedSlotName = c.slotName;
        lockedSlots.add(reservedSlotName);
        break;
      }
    }

    if (!selectedLocker) {
      return res.status(400).json({
        success: false,
        message: isSewa
          ? "Stok Payung Habis atau sedang diproses pengguna lain!"
          : "Loker Titip Penuh atau sedang diproses pengguna lain!",
      });
    }

    let userId;
    const { data: existingUsers } = await supabase
      .from("users")
      .select("id")
      .ilike("email", cleanEmail)
      .limit(1);

    if (existingUsers && existingUsers.length > 0) {
      userId = existingUsers[0].id;
      await supabase
        .from("users")
        .update({
          nama_lengkap: nama,
          bank_wallet: bank,
          nomor_rekening: no_rek,
          email_verified: true,
        })
        .eq("id", userId);
    } else {
      const { data: newUser, error: uErr } = await supabase
        .from("users")
        .insert([
          {
            nama_lengkap: nama,
            email: cleanEmail,
            bank_wallet: bank,
            nomor_rekening: no_rek,
            email_verified: true,
          },
        ])
        .select();

      if (uErr)
        return res.status(400).json({ success: false, message: uErr.message });
      userId = newUser[0].id;
    }

    // Kaitkan umbrella_id jika transaksi SEWA
    let umbrellaId = null;
    if (isSewa) {
      const { data: umbList } = await supabase
        .from("umbrellas")
        .select("id")
        .eq("slot_name", selectedLocker.slot_name)
        .eq("status", "IN_LOCKER")
        .limit(1);

      if (umbList && umbList[0]) {
        umbrellaId = umbList[0].id;
        await supabase
          .from("umbrellas")
          .update({ status: "RENTED" })
          .eq("id", umbrellaId);
      }
    }

    // SEWA = 48 jam (2 hari), TITIP = 24 jam (1 hari)
    const jamTenggat = isSewa ? 48 : 24;
    const waktuTenggat = new Date(Date.now() + jamTenggat * 60 * 60 * 1000);
    const biaya = isSewa ? 5000 : 3000;
    const deposit = isSewa ? 20000 : 3000;
    const totalBayar = biaya + deposit;

    const { error: tErr } = await supabase.from("transactions").insert([
      {
        user_id: userId,
        umbrella_id: umbrellaId,
        locker_id: selectedLocker.id,
        type: type,
        biaya_layanan: biaya,
        deposit_jaminan: deposit,
        total_bayar: totalBayar,
        waktu_tenggat: waktuTenggat.toISOString(),
        status_transaksi: "ACTIVE",
      },
    ]);

    if (tErr)
      return res.status(400).json({ success: false, message: tErr.message });

    await supabase
      .from("lockers")
      .update({ is_occupied: !isSewa, last_status_change: new Date() })
      .eq("id", selectedLocker.id);

    const commandPayload = `UNLOCK:${selectedLocker.slot_name}:${type}`;
    mqttClient.publish(topicCmd, commandPayload);

    const live = await calculateLiveAvailability();
    broadcastSSE({ type: "IR_UPDATE", ...live });

    return res.json({
      success: true,
      message: `Pembayaran Berhasil! Membuka Pintu ${selectedLocker.slot_name}`,
      receipt: {
        nama,
        type,
        slot_name: selectedLocker.slot_name,
        bank,
        no_rek,
        biaya,
        deposit,
        total_bayar: totalBayar,
        waktu_tenggat: waktuTenggat.toISOString(),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Server error" });
  } finally {
    activeTxEmails.delete(cleanEmail);
    if (reservedSlotName) {
      lockedSlots.delete(reservedSlotName);
    }
  }
});

app.post("/api/request-otp", async (req, res) => {
  if (!isNfcSessionValid()) {
    return res.status(403).json({
      success: false,
      message: "Sesi NFC belum aktif. Silakan tekan Push Button & tap HP NFC ke loker terlebih dahulu.",
    });
  }

  const { email, type } = req.body;
  if (!email)
    return res.status(400).json({ success: false, message: "Email wajib diisi!" });
  const cleanEmail = email.trim().toLowerCase();

  try {
    const { data: users } = await supabase
      .from("users")
      .select("id")
      .ilike("email", cleanEmail)
      .order("id", { ascending: false });
    if (!users || users.length === 0)
      return res.status(404).json({ success: false, message: "Email tidak ditemukan!" });

    const userIds = users.map((u) => u.id);
    const { data: trans } = await supabase
      .from("transactions")
      .select("*")
      .in("user_id", userIds)
      .eq("type", type)
      .in("status_transaksi", ["ACTIVE", "CONFISCATED", "FORFEITED"])
      .order("id", { ascending: false })
      .limit(1);

    if (!trans || trans.length === 0) {
      return res.status(400).json({
        success: false,
        message: `Tidak ada transaksi ${type} yang aktif untuk email ini.`,
      });
    }

    const activeTx = trans[0];

    // Cek aturan batas denda sebelum mengirim OTP
    if (type === "SEWA") {
      const p = calculateSewaPenalty(activeTx);
      if (activeTx.status_transaksi === "FORFEITED" || p.isForfeited) {
        if (activeTx.status_transaksi === "ACTIVE") {
          await forfeitSewaTransaction(activeTx, "Melewati 10 hari denda saat request OTP");
        }
        return res.status(403).json({
          success: false,
          forfeited: true,
          message:
            "⛔ Masa sewa (48 jam) dan batas denda 10 hari telah terlewati. Deposit Rp 20.000 telah habis dan payung resmi menjadi hak milik Anda.",
        });
      }
    } else if (type === "TITIP") {
      const p = calculateTitipPenalty(activeTx);
      if (activeTx.status_transaksi === "CONFISCATED" || p.isConfiscated) {
        if (activeTx.status_transaksi === "ACTIVE") {
          await confiscateTitipTransaction(activeTx);
        }
        return res.status(403).json({
          success: false,
          confiscated: true,
          message:
            "⛔ Batas penitipan (24 jam) dan masa denda 3 hari telah berakhir. Payung pribadi Anda telah diamankan oleh Admin. Silakan hubungi WhatsApp Admin untuk melunasi denda Rp 3.000 + tebusan Rp 10.000 (Total Rp 13.000).",
        });
      }
    }

    if (activeTx.status_transaksi !== "ACTIVE") {
      return res.status(400).json({
        success: false,
        message: `Transaksi ${type} Anda sudah berstatus ${activeTx.status_transaksi}.`,
      });
    }

    const cooldownKey = `${cleanEmail}:${type}`;
    const now = Date.now();
    const nextAllowedAt = otpRequestCooldown.get(cooldownKey) || 0;
    if (now < nextAllowedAt) {
      const sisaDetik = Math.ceil((nextAllowedAt - now) / 1000);
      return res.status(429).json({
        success: false,
        message: `Mohon tunggu ${sisaDetik} detik sebelum meminta kode OTP baru.`,
      });
    }

    const activeUserId = activeTx.user_id;
    await supabase.from("otp_codes").delete().in("user_id", userIds);

    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    const { error: otpErr } = await supabase.from("otp_codes").insert([
      {
        user_id: activeUserId,
        email: cleanEmail,
        otp_code: otp,
        expires_at: expiresAt.toISOString(),
      },
    ]);

    if (otpErr) {
      return res.status(400).json({
        success: false,
        message: "Gagal membuat OTP: " + otpErr.message,
      });
    }

    const subjekLayanan =
      type === "SEWA" ? "Pengembalian Payung Sewa" : "Pengambilan Payung Titipan";

    await mailTransporter.sendMail({
      from: `"PayungTeduh Smart Locker" <${process.env.SMTP_USER}>`,
      to: cleanEmail,
      subject: `[PayungTeduh] Kode OTP ${subjekLayanan}: ${otp}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 20px; border: 1px solid #cbd5e1; border-radius: 12px;">
          <h2 style="color: #075985; margin-bottom: 8px;">☂️ PayungTeduh Smart Locker</h2>
          <p style="color: #334155; font-size: 14px;">Halo, berikut adalah kode OTP verifikasi Anda untuk layanan <b>${subjekLayanan}</b>:</p>
          <div style="background: #f1f5f9; padding: 16px; text-align: center; border-radius: 8px; margin: 16px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #0f172a;">${otp}</span>
          </div>
          <p style="color: #64748b; font-size: 12px;">Kode ini berlaku selama <b>5 menit</b> dan hanya dapat digunakan satu kali.</p>
        </div>
      `,
    });

    otpRequestCooldown.set(cooldownKey, Date.now() + 30 * 1000);
    return res.json({
      success: true,
      message: `Kode OTP 4 digit telah dikirim ke email ${cleanEmail}. Silakan cek kotak masuk/spam di HP Anda!`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Gagal meminta kode OTP." });
  }
});

app.post("/api/verify-otp", async (req, res) => {
  if (!isNfcSessionValid()) {
    return res.status(403).json({
      success: false,
      message: "Sesi NFC belum aktif atau sudah selesai. Tekan Push Button & tap HP NFC terlebih dahulu.",
    });
  }

  const { email, otp, type } = req.body;
  if (!email || !otp)
    return res.status(400).json({ success: false, message: "Email dan OTP wajib diisi!" });
  const cleanEmail = email.trim().toLowerCase();

  try {
    const { data: users } = await supabase
      .from("users")
      .select("*")
      .ilike("email", cleanEmail);
    if (!users || users.length === 0)
      return res.status(404).json({ success: false, message: "Email tidak ditemukan!" });
    const userIds = users.map((u) => u.id);

    const { data: validOtp } = await supabase
      .from("otp_codes")
      .select("*")
      .in("user_id", userIds)
      .eq("otp_code", otp.trim())
      .gt("expires_at", new Date().toISOString())
      .order("id", { ascending: false })
      .limit(1);

    if (!validOtp || validOtp.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Kode OTP Salah, Sudah Dipakai, atau Kadaluwarsa!",
      });
    }

    const { data: trans } = await supabase
      .from("transactions")
      .select("*")
      .in("user_id", userIds)
      .eq("type", type)
      .in("status_transaksi", ["ACTIVE", "CONFISCATED", "FORFEITED"])
      .order("id", { ascending: false })
      .limit(1);

    if (!trans || trans.length === 0) {
      await supabase.from("otp_codes").delete().in("user_id", userIds);
      return res.status(400).json({
        success: false,
        message: `Tidak ada transaksi ${type} aktif.`,
      });
    }

    const activeTrans = trans[0];
    const isSewa = type === "SEWA";

    if (isSewa) {
      const penaltyInfo = calculateSewaPenalty(activeTrans);
      if (activeTrans.status_transaksi === "FORFEITED" || penaltyInfo.isForfeited) {
        if (activeTrans.status_transaksi === "ACTIVE") {
          await forfeitSewaTransaction(activeTrans, "Melewati 10 hari denda saat verify OTP");
        }
        return res.status(403).json({
          success: false,
          forfeited: true,
          message:
            "⛔ Masa sewa (48 jam) dan batas denda 10 hari telah habis. Deposit Rp 20.000 telah hangus dan payung resmi menjadi hak milik Anda.",
        });
      }

      // Cari slot SEWA yang fisik lokernya kosong saat pengembalian
      let slotName = null;
      if (irState.ir1 === 0) slotName = "SEWA_1";
      else if (irState.ir2 === 0) slotName = "SEWA_2";

      if (!slotName) {
        return res.status(400).json({
          success: false,
          message: "Semua loker sewa sedang penuh! Hubungi Admin untuk bantuan.",
        });
      }

      const { data: targetLocker } = await supabase
        .from("lockers")
        .select("*")
        .eq("slot_name", slotName)
        .limit(1);
      const targetLockerId = targetLocker && targetLocker[0] ? targetLocker[0].id : activeTrans.locker_id;

      const nowIso = new Date().toISOString();
      await supabase
        .from("transactions")
        .update({
          status_transaksi: "COMPLETED",
          waktu_kembali: nowIso,
          waktu_selesai: nowIso,
          denda_amount: penaltyInfo.denda,
          refund_amount: penaltyInfo.depositKembali,
        })
        .eq("id", activeTrans.id);

      if (activeTrans.umbrella_id) {
        await supabase
          .from("umbrellas")
          .update({ status: "IN_LOCKER", slot_name: slotName })
          .eq("id", activeTrans.umbrella_id);
      }

      await supabase
        .from("lockers")
        .update({ is_occupied: true, last_status_change: new Date() })
        .eq("id", targetLockerId);
      await supabase.from("otp_codes").delete().in("user_id", userIds);

      if (penaltyInfo.depositKembali > 0) {
        const u = users[0];
        await supabase.from("refund_logs").insert([
          {
            transaction_id: activeTrans.id,
            bank_wallet: u.bank_wallet,
            nomor_rekening: u.nomor_rekening,
            jumlah_refund: penaltyInfo.depositKembali,
            status_transfer: "SUCCESS",
          },
        ]);
      }

      const refundMessage = penaltyInfo.isLate
        ? `⚠️ Terlambat ${penaltyInfo.hariTerlambat} hari! Denda Rp ${penaltyInfo.denda.toLocaleString("id-ID")} dipotong dari deposit. Sisa deposit Rp ${penaltyInfo.depositKembali.toLocaleString("id-ID")} dikembalikan.`
        : `🎉 Pengembalian Tepat Waktu! Deposit Rp ${penaltyInfo.depositKembali.toLocaleString("id-ID")} dikembalikan 100%.`;

      mqttClient.publish(topicCmd, `UNLOCK:${slotName}:RETURN`);
      const live = await calculateLiveAvailability();
      broadcastSSE({ type: "IR_UPDATE", ...live });

      return res.json({
        success: true,
        message: `Verifikasi Berhasil! Membuka Pintu ${slotName}`,
        info_refund: refundMessage,
      });
    } else {
      // Layanan TITIP
      const titipPenalty = calculateTitipPenalty(activeTrans);
      if (activeTrans.status_transaksi === "CONFISCATED" || titipPenalty.isConfiscated) {
        if (activeTrans.status_transaksi === "ACTIVE") {
          await confiscateTitipTransaction(activeTrans);
        }
        return res.status(403).json({
          success: false,
          confiscated: true,
          message:
            "⛔ Batas penitipan (24 jam) dan masa denda 3 hari telah berakhir. Payung Anda telah diamankan oleh Admin. Silakan hubungi WhatsApp Admin untuk melunasi denda Rp 3.000 + tebusan Rp 10.000 (Total Rp 13.000).",
        });
      }

      const { data: lockerData } = await supabase
        .from("lockers")
        .select("*")
        .eq("id", activeTrans.locker_id)
        .limit(1);
      const slotName =
        lockerData && lockerData.length > 0 ? lockerData[0].slot_name : "TITIP_1";

      const nowIso = new Date().toISOString();
      await supabase
        .from("transactions")
        .update({
          status_transaksi: "COMPLETED",
          waktu_kembali: nowIso,
          waktu_selesai: nowIso,
          denda_amount: titipPenalty.denda,
          refund_amount: titipPenalty.depositKembali,
        })
        .eq("id", activeTrans.id);

      await supabase
        .from("lockers")
        .update({ is_occupied: false, last_status_change: new Date() })
        .eq("id", activeTrans.locker_id);
      await supabase.from("otp_codes").delete().in("user_id", userIds);

      if (titipPenalty.depositKembali > 0) {
        const u = users[0];
        await supabase.from("refund_logs").insert([
          {
            transaction_id: activeTrans.id,
            bank_wallet: u.bank_wallet,
            nomor_rekening: u.nomor_rekening,
            jumlah_refund: titipPenalty.depositKembali,
            status_transfer: "SUCCESS",
          },
        ]);
      }

      const refundMessage = titipPenalty.isLate
        ? `⚠️ Terlambat ${titipPenalty.hariTerlambat} hari (Denda Rp ${titipPenalty.denda.toLocaleString("id-ID")} ditarik dari deposit). Sisa deposit Rp ${titipPenalty.depositKembali.toLocaleString("id-ID")} dikembalikan.`
        : `🎉 Pengambilan Tepat Waktu! Deposit Rp ${titipPenalty.depositKembali.toLocaleString("id-ID")} dikembalikan penuh.`;

      mqttClient.publish(topicCmd, `UNLOCK:${slotName}:RETRIEVE`);
      const live = await calculateLiveAvailability();
      broadcastSSE({ type: "IR_UPDATE", ...live });

      return res.json({
        success: true,
        message: `Verifikasi Berhasil! Membuka Pintu ${slotName}`,
        info_refund: refundMessage,
      });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: "Gagal memproses verifikasi." });
  }
});

async function runLifecycleMonitor() {
  try {
    const { data: activeTxs } = await supabase
      .from("transactions")
      .select("*")
      .eq("status_transaksi", "ACTIVE");

    if (!activeTxs || activeTxs.length === 0) return;

    const now = new Date();
    for (const tx of activeTxs) {
      const tenggat = new Date(tx.waktu_tenggat);
      const sisaMs = tenggat.getTime() - now.getTime();
      const sisaJam = sisaMs / (1000 * 60 * 60);

      // Kirim pengingat email menjelang habis waktu (H-3 jam untuk SEWA, H-2 jam untuk TITIP)
      const batasPengingatJam = tx.type === "SEWA" ? 3 : 2;
      if (
        sisaMs > 0 &&
        sisaJam <= batasPengingatJam &&
        !tx.reminder_sent &&
        !remindedTxCache.has(tx.id)
      ) {
        remindedTxCache.add(tx.id);
        await supabase
          .from("transactions")
          .update({ reminder_sent: true })
          .eq("id", tx.id);

        const { data: uList } = await supabase
          .from("users")
          .select("nama_lengkap, email")
          .eq("id", tx.user_id)
          .limit(1);

        if (uList && uList[0] && uList[0].email) {
          const user = uList[0];
          const waktuFormat = tenggat.toLocaleString("id-ID", {
            timeZone: "Asia/Jakarta",
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });

          const detailAturan =
            tx.type === "SEWA"
              ? "Jika melewati batas waktu 48 jam, deposit Rp 20.000 akan dipotong <b>Rp 2.000/hari</b> hingga maksimal 10 hari (setelah 10 hari payung menjadi hak milik Anda dan stiker RFID dinonaktifkan)."
              : "Jika melewati batas waktu 24 jam, akan dikenakan denda <b>Rp 1.000/hari</b> hingga maksimal 3 hari. Jika melewati 3 hari masa denda, payung akan diamankan Admin dengan biaya tebusan <b>Rp 13.000</b> (denda Rp 3.000 + tebusan Rp 10.000).";

          mailTransporter
            .sendMail({
              from: `"PayungTeduh Smart Locker" <${process.env.SMTP_USER}>`,
              to: user.email,
              subject: `[PayungTeduh] Pengingat Batas Waktu ${tx.type} Segera Habis!`,
              html: `
                <div style="font-family: Arial, sans-serif; max-width: 480px; margin: auto; padding: 20px; border: 1px solid #cbd5e1; border-radius: 12px;">
                  <h2 style="color: #075985; margin-bottom: 8px;">⏰ Pengingat Waktu ${tx.type} PayungTeduh</h2>
                  <p style="color: #334155; font-size: 14px;">Halo <b>${user.nama_lengkap}</b>, durasi layanan <b>${tx.type}</b> Anda akan segera berakhir pada:</p>
                  <div style="background: #fef3c7; border: 1px solid #f59e0b; padding: 12px; text-align: center; border-radius: 8px; margin: 14px 0; font-weight: bold; color: #92400e;">
                    ${waktuFormat} WIB
                  </div>
                  <p style="color: #475569; font-size: 13px; line-height: 1.5;">${detailAturan}</p>
                </div>
              `,
            })
            .catch((e) => console.error("Gagal kirim email pengingat:", e.message));
        }
      }

      // Cek otomatis jika melewati batas maksimal masa denda
      if (tx.type === "SEWA") {
        const p = calculateSewaPenalty(tx, now);
        if (p.isForfeited) {
          await forfeitSewaTransaction(tx, "Otomatis oleh scheduler (>10 hari telat)");
        }
      } else if (tx.type === "TITIP") {
        const p = calculateTitipPenalty(tx, now);
        if (p.isConfiscated) {
          await confiscateTitipTransaction(tx);
        }
      }
    }
  } catch (err) {
    console.error("Lifecycle monitor error:", err.message);
  }
}

setInterval(runLifecycleMonitor, 60 * 1000);

function verifyAdmin(req, res) {
  const adminPass = req.headers["x-admin-password"];
  const validPass = process.env.ADMIN_PASSWORD || "admin123";
  if (!adminPass || adminPass !== validPass) {
    res.status(401).json({ success: false, message: "Password Admin Salah!" });
    return false;
  }
  return true;
}

app.get("/api/admin/dashboard", async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  try {
    await runLifecycleMonitor();

    const [lockersRes, usersRes, transRes, umbRes] = await Promise.all([
      supabase.from("lockers").select("*").order("id", { ascending: true }),
      supabase.from("users").select("*"),
      supabase
        .from("transactions")
        .select("*")
        .order("id", { ascending: false })
        .limit(50),
      supabase.from("umbrellas").select("*").order("created_at", { ascending: false }),
    ]);

    const lockers = lockersRes.data || [];
    const users = usersRes.data || [];
    const rawTransactions = transRes.data || [];
    const umbrellas = umbRes.data || [];

    const userMap = {};
    users.forEach((u) => {
      userMap[u.id] = u;
    });

    const lockerMap = {};
    lockers.forEach((l) => {
      lockerMap[l.id] = l;
    });

    const transactions = rawTransactions.map((t) => {
      const penalty =
        t.type === "SEWA" ? calculateSewaPenalty(t) : calculateTitipPenalty(t);
      return {
        ...t,
        penalty_preview: penalty,
        users: userMap[t.user_id] || {
          nama_lengkap: "User #" + t.user_id,
          email: "-",
          bank_wallet: "-",
          nomor_rekening: "-",
        },
        lockers: lockerMap[t.locker_id] || {
          slot_name: "Loker #" + t.locker_id,
          category: t.type,
        },
      };
    });

    return res.json({
      success: true,
      lockers,
      umbrellas,
      irState,
      transactions,
    });
  } catch (err) {
    console.error("Admin Dashboard Error:", err);
    res.status(500).json({ success: false, message: "Gagal memuat data dashboard admin." });
  }
});

// Admin mendaftarkan ulang payung baru + stiker RFID baru pada slot SEWA kosong
app.post("/api/admin/umbrellas/restock", async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  const slotName = String(req.body.slot_name || "").trim();
  const rfidUid = String(req.body.rfid_uid || "").trim().toUpperCase();

  if (!["SEWA_1", "SEWA_2"].includes(slotName) || !rfidUid) {
    return res.status(400).json({
      success: false,
      message: "Pilih slot SEWA_1/SEWA_2 dan masukkan UID Stiker RFID yang valid.",
    });
  }

  try {
    // Pastikan slot tersebut tidak sedang ditempati payung aktif lain
    await supabase
      .from("umbrellas")
      .update({ slot_name: null })
      .eq("slot_name", slotName)
      .eq("status", "IN_LOCKER");

    const { error } = await supabase.from("umbrellas").upsert(
      [
        {
          rfid_uid: rfidUid,
          owner_type: "SYSTEM",
          status: "IN_LOCKER",
          slot_name: slotName,
        },
      ],
      { onConflict: "rfid_uid" },
    );

    if (error) {
      return res.status(400).json({ success: false, message: error.message });
    }

    await supabase
      .from("lockers")
      .update({ is_occupied: true, last_status_change: new Date() })
      .eq("slot_name", slotName);

    const live = await calculateLiveAvailability();
    broadcastSSE({ type: "IR_UPDATE", ...live });

    return res.json({
      success: true,
      message: `Payung pengganti dengan RFID [${rfidUid}] berhasil didaftarkan ke ${slotName}.`,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

app.put("/api/admin/transactions/:id", async (req, res) => {
  if (!verifyAdmin(req, res)) return;

  const txId = req.params.id;
  const {
    action,
    nama_lengkap,
    email,
    bank_wallet,
    nomor_rekening,
    waktu_tenggat,
    status_transaksi,
  } = req.body;

  try {
    const { data: txList, error: fetchErr } = await supabase
      .from("transactions")
      .select("*")
      .eq("id", txId)
      .limit(1);

    if (fetchErr) return res.status(400).json({ success: false, message: fetchErr.message });
    if (!txList || txList.length === 0)
      return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan." });
    const tx = txList[0];

    if (action === "COMPLETE" || action === "REDEEM") {
      const isSewa = tx.type === "SEWA";
      const nowIso = new Date().toISOString();
      const dendaFinal = action === "REDEEM" ? 13000 : Number(tx.denda_amount || 0);

      const { error: updErr } = await supabase
        .from("transactions")
        .update({
          status_transaksi: "COMPLETED",
          waktu_kembali: nowIso,
          waktu_selesai: nowIso,
          denda_amount: dendaFinal,
        })
        .eq("id", txId);

      if (updErr) return res.status(400).json({ success: false, message: updErr.message });

      if (isSewa && tx.umbrella_id) {
        await supabase
          .from("umbrellas")
          .update({ status: "IN_LOCKER" })
          .eq("id", tx.umbrella_id);
      }

      await supabase
        .from("lockers")
        .update({ is_occupied: isSewa, last_status_change: new Date() })
        .eq("id", tx.locker_id);

      await supabase.from("otp_codes").delete().eq("user_id", tx.user_id);

      const live = await calculateLiveAvailability();
      broadcastSSE({ type: "IR_UPDATE", ...live });

      return res.json({
        success: true,
        message:
          action === "REDEEM"
            ? `Penebusan payung titipan #${txId} (Rp 13.000) berhasil diselesaikan.`
            : `Transaksi #${txId} berhasil diselesaikan.`,
      });
    }

    if (
      tx.user_id &&
      (nama_lengkap !== undefined ||
        email !== undefined ||
        bank_wallet !== undefined ||
        nomor_rekening !== undefined)
    ) {
      const userUpdates = {};
      if (nama_lengkap !== undefined) userUpdates.nama_lengkap = nama_lengkap.trim();
      if (email !== undefined) userUpdates.email = email.trim().toLowerCase();
      if (bank_wallet !== undefined) userUpdates.bank_wallet = bank_wallet.trim();
      if (nomor_rekening !== undefined) userUpdates.nomor_rekening = nomor_rekening.trim();

      await supabase.from("users").update(userUpdates).eq("id", tx.user_id);
    }

    const txUpdates = {};
    if (waktu_tenggat) {
      const parsedDate = new Date(waktu_tenggat);
      if (!isNaN(parsedDate.getTime())) {
        txUpdates.waktu_tenggat = parsedDate.toISOString();
      }
    }
    if (status_transaksi && status_transaksi !== tx.status_transaksi) {
      txUpdates.status_transaksi = status_transaksi;
    }

    if (Object.keys(txUpdates).length > 0) {
      await supabase.from("transactions").update(txUpdates).eq("id", txId);
    }

    const live = await calculateLiveAvailability();
    broadcastSSE({ type: "IR_UPDATE", ...live });

    return res.json({ success: true, message: `Data transaksi #${txId} berhasil diperbarui.` });
  } catch (err) {
    console.error("Admin Update Error:", err);
    res.status(500).json({ success: false, message: "Gagal memperbarui data transaksi: " + err.message });
  }
});

app.delete("/api/admin/transactions/:id", async (req, res) => {
  if (!verifyAdmin(req, res)) return;
  const txId = req.params.id;

  try {
    const { data: txList } = await supabase
      .from("transactions")
      .select("*")
      .eq("id", txId)
      .limit(1);
    if (!txList || txList.length === 0)
      return res.status(404).json({ success: false, message: "Transaksi tidak ditemukan." });
    const tx = txList[0];

    if (tx.status_transaksi === "ACTIVE") {
      const isSewa = tx.type === "SEWA";
      await supabase
        .from("lockers")
        .update({ is_occupied: isSewa, last_status_change: new Date() })
        .eq("id", tx.locker_id);
      await supabase.from("otp_codes").delete().eq("user_id", tx.user_id);
    }

    await supabase.from("transactions").delete().eq("id", txId);

    const live = await calculateLiveAvailability();
    broadcastSSE({ type: "IR_UPDATE", ...live });

    return res.json({ success: true, message: `Transaksi #${txId} berhasil dihapus.` });
  } catch (err) {
    res.status(500).json({ success: false, message: "Gagal menghapus transaksi: " + err.message });
  }
});

app.post("/api/admin/lockers/:slot_name/unlock", async (req, res) => {
  if (!verifyAdmin(req, res)) return;
  const slotName = req.params.slot_name;
  mqttClient.publish(topicCmd, `UNLOCK:${slotName}:ADMIN`);
  return res.json({ success: true, message: `Perintah buka pintu dikirim ke ${slotName}.` });
});

app.get("/health", (req, res) => {
  res.status(200).json({ status: "OK", uptime: process.uptime() });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 Server PayungTeduh Running on http://0.0.0.0:${PORT}`);
});
