const admin = require("firebase-admin");

const APP_ID = (process.env.ONESIGNAL_APP_ID || "").trim();
const API_KEY = (process.env.ONESIGNAL_REST_API_KEY || "").trim();
const MODE = process.argv[2] || "custom"; // "custom" | "morning" | "evening"

if (!APP_ID || !API_KEY || !process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("Missing required environment secrets.");
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
});
const db = admin.firestore();

const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

function normalizeSearchText(str) {
  return String(str || "").toLowerCase().replace(/[.,()\-]/g, " ").replace(/\s+/g, " ").trim();
}
function stripTitle(norm) {
  return norm.replace(/^(tv|nl|pu|pi|t upa|upa|rev|pastor|pro pastor|dr|prof)\s+/, "").trim();
}

function getISTDate(offsetDays = 0) {
  const now = new Date();
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000 + offsetDays * 86400000;
  const d = new Date(istMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon
  return {
    year: y,
    month: m,
    day,
    dow,
    iso: `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    monthKey: `${y}-${String(m).padStart(2, "0")}`,
    monthName: MONTHS[m - 1]
  };
}

async function sendOneSignal(payload) {
  const res = await fetch("https://api.onesignal.com/notifications", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Authorization": `Key ${API_KEY}`
    },
    body: JSON.stringify(Object.assign({ app_id: APP_ID }, payload))
  });
  const data = await res.json();
  console.log("OneSignal response:", JSON.stringify(data));
  return data;
}

/* 1. DISPATCH QUEUED CUSTOM NOTIFICATIONS */
async function runCustomNoti() {
  const snap = await db.collection("custom_notifications").where("status", "==", "queued").get();
  if (snap.empty) { console.log("No queued custom notifications."); return; }

  for (const docSnap of snap.docs) {
    const n = docSnap.data();
    const payload = {
      headings: { en: n.title || "KTP Lawipu Veng Branch" },
      contents: { en: n.message || "" }
    };
    if (n.audience === "members") {
      payload.filters = [{ field: "tag", key: "role", relation: "!=", value: "guest" }];
    } else {
      payload.included_segments = ["Subscribed Users"];
    }
    await sendOneSignal(payload);
    await docSnap.ref.update({ status: "sent", sentAt: new Date().toISOString() });
    console.log("Sent custom noti:", n.title);
  }
}

/* 2. SEND MONTHLY ROSTER REMINDERS */
async function sendMonthlyRosterReminders(monthKey, monthName) {
  const rosterSnap = await db.doc("config/roster").get();
  if (!rosterSnap.exists) return;
  const roster = rosterSnap.data();
  const mDuty = roster.months && roster.months[monthKey];
  if (!mDuty) return;

  const memberRoles = new Map();
  const addRole = (rawName, roleLabel) => {
    const norm = normalizeSearchText(rawName);
    if (!norm) return;
    if (!memberRoles.has(norm)) memberRoles.set(norm, new Set());
    memberRoles.get(norm).add(roleLabel);
  };

  if (mDuty.thawhlawmEnabled && Array.isArray(mDuty.thawhlawmGroups)) {
    mDuty.thawhlawmGroups.forEach(g => {
      const members = Array.isArray(g) ? g : (g && g.members) || [];
      members.forEach(name => addRole(name, "Thawhlawm Khawntu"));
    });
  }
  Object.entries(mDuty.roles || {}).forEach(([role, rObj]) => {
    if (rObj && rObj.enabled && Array.isArray(rObj.names)) {
      rObj.names.forEach(name => addRole(name, role));
    }
  });

  for (const [normName, rolesSet] of memberRoles.entries()) {
    const rolesList = Array.from(rolesSet).join(", ");
    const msg = `${monthName} thla ${rolesList} i ni a, tun thla chhung i rawngbawlna tha taka hlen turin kan in ngen in kan in hriattir e.`;
    await sendOneSignal({
      headings: { en: `📋 ${monthName} Thla Duty Hriattirna` },
      contents: { en: msg },
      filters: [{ field: "tag", key: "member_name", relation: "=", value: normName }]
    });
  }
  console.log(`Processed monthly roster reminders for ${monthKey} (${memberRoles.size} members).`);
}

/* 3. SEND 24-HOUR PROGRAM & PERSONAL ROLE REMINDERS */
async function sendProgramReminders(targetDate) {
  const yearSnap = await db.doc(`years/${targetDate.year}`).get();
  if (!yearSnap.exists) return;
  const yData = yearSnap.data();
  const recs = (yData.records || []).filter(r => r.date === targetDate.iso);
  if (!recs.length) return;

  const first = recs[0];
  if (/^cancelled$/i.test(String(first.program || "").trim())) return;

  const summaryLines = recs.map(r => {
    const head = `${r.programHming || r.program || "Inkhawm"} (${r.aHun || ""} | ${r.aHmun || ""})`;
    const fields = (r.orderedFields || []).map(f => `${f.label}: ${f.value}`).join("\n");
    return `${head}\n${fields}`;
  }).join("\n\n");

  // A. General Program Notice (Everyone: Members + Guests)
  await sendOneSignal({
    headings: { en: `📅 KTP Inkhawm — Ni ${targetDate.day} ${targetDate.monthName}` },
    contents: { en: summaryLines.slice(0, 350) },
    included_segments: ["Subscribed Users"]
  });

  // B. Personal Role Reminders (Matched signed-in Members only)
  const usersSnap = await db.collection("users").get();
  const memberTags = [];
  usersSnap.forEach(s => {
    const d = s.data();
    if (d && d.name) memberTags.push({ norm: normalizeSearchText(d.name), short: stripTitle(normalizeSearchText(d.name)), display: d.name });
  });

  for (const r of recs) {
    for (const f of (r.orderedFields || [])) {
      if (!f.value) continue;
      const valShort = stripTitle(normalizeSearchText(f.value));
      const matched = memberTags.find(m => m.short && valShort.includes(m.short));
      if (!matched) continue;

      const personalMsg = `${matched.display} - ${f.label}\nNi ${targetDate.day} ${targetDate.monthName}, ${targetDate.year} hian ${f.label} i ni a, lo inkhawm ngei turin kan in ngen in kan inhriattir e.\n\n${summaryLines}`;
      await sendOneSignal({
        headings: { en: `🔔 Chanvo Hriattirna: ${f.label}` },
        contents: { en: personalMsg.slice(0, 450) },
        filters: [{ field: "tag", key: "member_name", relation: "=", value: matched.norm }]
      });
    }
  }
  console.log(`Processed program & role reminders for ${targetDate.iso}.`);
}

(async () => {
  try {
    if (MODE === "custom") {
      await runCustomNoti();
    } else if (MODE === "morning") {
      const today = getISTDate(0);
      if (today.day === 1 && today.dow !== 1) {
        await sendMonthlyRosterReminders(today.monthKey, today.monthName);
      }
    } else if (MODE === "evening") {
      const tomorrow = getISTDate(1);
      await sendProgramReminders(tomorrow);
      if (tomorrow.day === 1 && tomorrow.dow === 1) {
        await sendMonthlyRosterReminders(tomorrow.monthKey, tomorrow.monthName);
      }
    }
  } catch (err) {
    console.error("Notification runner failed:", err);
    process.exit(1);
  }
})();

