/**
 * E2E：用真實瀏覽器（iPhone 尺寸）跑完整流程。
 *
 * 為什麼需要它：單元測試證明「規則正確」，但證明不了「畫面真的照規則走」。
 * 實際發生過的 bug 有一半是規則對、接線錯（hidden 被 flex 蓋掉、載入順序反了）。
 *
 * 用法：
 *   node tests/e2e/run.js              # 自動啟伺服器
 *   BASE=http://127.0.0.1:8791 node tests/e2e/run.js
 */
const { chromium, devices } = require("playwright");
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const PORT = Number(process.env.PORT || 8792);
const BASE = process.env.BASE || `http://127.0.0.1:${PORT}`;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".mp3": "audio/mpeg",
};

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split("?")[0]);
      const file = path.join(ROOT, rel === "/" ? "index.html" : rel);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    srv.listen(PORT, "127.0.0.1", () => resolve(srv));
  });
}

const SEED = (overrides) => ({
  __v: 2, name: "", sound: false, vol: 80, tone: "line", ringSecs: 30,
  contacts: [{ id: "c1", name: "王經理", avatar: "" }],
  schedules: [], log: [], ...overrides,
});

let pass = 0, fail = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) pass++; else fail++;
  console.log(`${ok ? "  ok" : "FAIL"}  ${label}${ok ? "" : `  期望 ${JSON.stringify(expected)}，得到 ${JSON.stringify(actual)}`}`);
}

async function newPage(browser) {
  const ctx = await browser.newContext({ ...devices["iPhone 13"] });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => { console.log("  PAGEERROR", e.message); fail++; });
  return { ctx, p };
}

async function seed(p, data) {
  await p.goto(`${BASE}/index.html`, { waitUntil: "load", timeout: 20000 });
  await p.evaluate((d) => localStorage.setItem("lineCallSim.v1", JSON.stringify(d)), data);
  await p.reload({ waitUntil: "load", timeout: 20000 });
  await p.waitForTimeout(700);
}

const readState = (p) => p.evaluate(() => JSON.parse(localStorage.getItem("lineCallSim.v1")));
const MIN = 60 * 1000, HOUR = 60 * MIN;

async function main() {
  const srv = process.env.BASE ? null : await serve();
  const browser = await chromium.launch();

  try {
    // ── 1. 過期預約不能偽裝成即時來電（實際發生過的誤導 bug）────────
    console.log("\n[1] 凍結三小時後回到前景");
    {
      const { ctx, p } = await newPage(browser);
      const now = Date.now();
      await seed(p, SEED({
        schedules: [
          { id: "stale", at: now - 3 * HOUR, cid: "c1", name: "王經理" },
          { id: "future", at: now + HOUR, cid: "c1", name: "王經理" },
        ],
      }));
      check("不該響鈴", await p.isVisible("#callLayer"), false);
      const st = await readState(p);
      check("過期排程已清除", st.schedules.map((s) => s.id), ["future"]);
      check("留下未接紀錄", st.log.length, 1);
      check("標記為遲到", st.log[0].stale, true);
      check("紀錄時間是原定時間", st.log[0].at <= now - 3 * HOUR + 2000, true);
      check("有提示使用者", (await p.textContent("body")).includes("錯過"), true);
      await ctx.close();
    }

    // ── 2. 五筆全過期：一次記完，不連環響 ────────────────────────
    console.log("\n[2] 出差一週回來，五筆預約全過期");
    {
      const { ctx, p } = await newPage(browser);
      const now = Date.now();
      await seed(p, SEED({
        schedules: [1, 2, 3, 4, 5].map((i) => ({ id: `s${i}`, at: now - i * 24 * HOUR, cid: "c1", name: `客戶${i}` })),
      }));
      check("沒有響鈴", await p.isVisible("#callLayer"), false);
      const st = await readState(p);
      check("五筆都記成未接", st.log.length, 5);
      check("排程清空", st.schedules.length, 0);
      check("全部是 missed", st.log.every((l) => l.result === "missed"), true);
      await ctx.close();
    }

    // ── 3. 範圍內（遲到 1 分鐘）要正常響 ─────────────────────────
    console.log("\n[3] 遲到 1 分鐘內仍要正常來電");
    {
      const { ctx, p } = await newPage(browser);
      const now = Date.now();
      await seed(p, SEED({ schedules: [{ id: "s1", at: now - 60 * 1000, cid: "c1", name: "王經理" }] }));
      await p.waitForSelector("#callLayer.show", { timeout: 6000 }).catch(() => {});
      check("有響鈴", await p.isVisible("#callLayer"), true);
      check("顯示來電者", (await p.textContent("#callerName")).trim(), "王經理");
      await ctx.close();
    }

    // ── 4. 舊資料升級 ─────────────────────────────────────────
    console.log("\n[4] 舊版資料升級");
    {
      const { ctx, p } = await newPage(browser);
      await p.goto(`${BASE}/index.html`, { waitUntil: "load", timeout: 20000 });
      await p.evaluate(() => localStorage.setItem("lineCallSim.v1", JSON.stringify({
        name: "舊版", standby: false, sbWall: "old.jpg",
        contacts: [{ id: "c1", name: "舊聯絡人" }], schedules: [], log: [],
      })));
      await p.reload({ waitUntil: "load", timeout: 20000 });
      await p.waitForTimeout(800);
      const st = await readState(p);
      check("版本升到 2", st.__v, 2);
      check("standby 轉為 autoStandby", st.autoStandby, false);
      check("sbWall 轉為 wallName", st.wallName, "old.jpg");
      check("舊欄位已清除", "standby" in st || "sbWall" in st, false);
      check("資料保留", st.contacts.length, 1);
      await ctx.close();
    }

    // ── 5. 損壞資料不崩 ───────────────────────────────────────
    console.log("\n[5] 儲存內容損壞");
    {
      const { ctx, p } = await newPage(browser);
      await p.goto(`${BASE}/index.html`, { waitUntil: "load", timeout: 20000 });
      await p.evaluate(() => localStorage.setItem("lineCallSim.v1", "{壞掉的 json"));
      await p.reload({ waitUntil: "load", timeout: 20000 });
      await p.waitForTimeout(600);
      check("App 仍可用", await p.isVisible("#btnStandby"), true);
      await ctx.close();
    }

    // ── 6. 掛斷只記一次 ──────────────────────────────────────
    console.log("\n[6] 連按掛斷");
    {
      const { ctx, p } = await newPage(browser);
      await seed(p, SEED());
      await p.click("#btnRingNow");
      await p.waitForSelector("#callLayer.show", { timeout: 6000 });
      await p.click("#btnAccept");
      await p.waitForTimeout(600);
      await p.evaluate(() => { const h = document.getElementById("btnHangup"); h.click(); h.click(); h.click(); });
      await p.waitForTimeout(800);
      const st = await readState(p);
      check("只留一筆紀錄", st.log.length, 1);
      await ctx.close();
    }

    // ── 7. 通知：沒有權限時要說實話，不能假裝已開啟 ─────────────
    console.log("\n[7] 通知狀態顯示");
    {
      const { ctx, p } = await newPage(browser);
      await seed(p, SEED());
      // 測試環境（http://127.0.0.1）下 Notification 存在但預設為 default
      const state = await p.textContent("#notifState");
      check("狀態不是空字串", state.trim().length > 0, true);
      check("按鈕可按", await p.isEnabled("#btnNotif"), true);
      await ctx.close();
    }

    // ── 8. 通知文字只能有「LINE 來電」，不能出現「模擬／測試」───
    console.log("\n[8] 通知文字");
    {
      const { ctx, p } = await newPage(browser);
      await seed(p, SEED());
      // 攔截實際送出的通知，檢查真正顯示給使用者的字
      await p.addInitScript(() => {
        // 偽裝成「已授權」，否則 notify() 會在第一行就 return，測不到文字
        window.__sent = [];
        Object.defineProperty(window.Notification, "permission", { get: () => "granted", configurable: true });
        const fake = async (title, options) => { window.__sent.push({ title, body: options?.body }); };
        if (window.ServiceWorkerRegistration) {
          window.ServiceWorkerRegistration.prototype.showNotification = fake;
        }
      });
      await p.reload({ waitUntil: "load", timeout: 20000 });
      await p.waitForTimeout(900);
      // 從聯絡人發起來電：才會帶真實姓名（手動「立即來電」沒有指定人，
      // 顯示「未知號碼」是正確行為，不能用來驗人名有沒有被字串化成物件）
      await p.click('[data-call="c1"]');
      await p.waitForTimeout(1200);

      const sent = await p.evaluate(() => window.__sent);
      check("有送出通知", sent.length > 0, true);
      if (sent.length) {
        check("標題是 LINE 來電", sent[0].title, "LINE 來電");
        // 這條是關鍵：只驗「不含某些字」會放過 [object Object]。
        // 必須驗「等於那個人名」，否則物件被字串化仍然會通過。
        check("內文就是人名（不是 [object Object]）", sent[0].body, "王經理");
        check("內文不含 object", /object/i.test(sent[0].body || ""), false);
        check("內文不含「模擬」", /模擬/.test(sent[0].body || ""), false);
        check("內文不含「測試」", /測試/.test(sent[0].body || ""), false);
      }
      await ctx.close();
    }

    // ── 9. 接聽後不該還有接聽鈕 ─────────────────────────────────
    console.log("\n[9] 接聽後的按鈕狀態");
    {
      const { ctx, p } = await newPage(browser);
      await seed(p, SEED());
      await p.click("#btnRingNow");
      await p.waitForSelector("#callLayer.show", { timeout: 6000 });
      await p.click("#btnAccept");
      await p.waitForTimeout(700);
      const visible = await p.evaluate(() => [...document.querySelectorAll(".circle")]
        .filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.id));
      check("只剩通話中按鈕", visible, ["btnMute", "btnSpeaker", "btnHangup"]);
      await ctx.close();
    }
    // ── 10. 自訂鈴聲：開啟後就已解好，第一次點擊不必重解 ────────────
    console.log("\n[10] 自訂鈴聲第一次開啟就緒");
    {
      const { ctx, p } = await newPage(browser);
      // 記錄解碼次數與「真正的音檔」播放（解鎖用的 1 sample 靜音 buffer 不算）
      await p.addInitScript(() => {
        const L = (window.__audio = { decodes: 0, customPlays: 0 });
        const AC = window.AudioContext;
        const od = AC.prototype.decodeAudioData;
        AC.prototype.decodeAudioData = function (...a) { L.decodes++; return od.apply(this, a); };
        const os = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...a) {
          if (this.buffer && this.buffer.duration > 1.5) L.customPlays++;
          return os.apply(this, a);
        };
      });
      await p.goto(`${BASE}/index.html`, { waitUntil: "load", timeout: 20000 });
      // 放一個 2 秒的 WAV 到 IndexedDB（跟 App 用同一個 store）
      await p.evaluate(async () => {
        const sr = 22050, n = sr * 2, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
        const ws = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
        ws(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); ws(8, "WAVE"); ws(12, "fmt ");
        dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
        dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
        ws(36, "data"); dv.setUint32(40, n * 2, true);
        for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 440 * i / sr) * 8000, true);
        const blob = new Blob([buf], { type: "audio/wav" });
        await new Promise((res, rej) => {
          const r = indexedDB.open("lineCallSim", 1);
          r.onupgradeneeded = () => r.result.createObjectStore("files");
          r.onsuccess = () => {
            const tx = r.result.transaction("files", "readwrite");
            tx.objectStore("files").put(blob, "ring");
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
          };
        });
      });
      await p.evaluate((d) => localStorage.setItem("lineCallSim.v1", JSON.stringify(d)),
        SEED({ sound: true, tone: "custom", ringName: "test.wav" }));
      await p.reload({ waitUntil: "load", timeout: 20000 });
      await p.waitForTimeout(900);
      const before = await p.evaluate(() => ({ ...window.__audio }));
      await p.evaluate(() => { window.__audio.customPlays = 0; });

      await p.click("#btnRingNow");
      await p.waitForSelector("#callLayer.show", { timeout: 6000 });
      await p.waitForTimeout(400);
      const after = await p.evaluate(() => ({ ...window.__audio }));
      check("開啟時就解好自訂鈴聲", before.decodes, 1);
      check("第一次點擊不必重解（context 沒被重建）", after.decodes - before.decodes, 0);
      check("第一次來電就響自訂鈴聲", after.customPlays > 0, true);
      await ctx.close();
    }
    // ── 11. 畫面最下方有版本資訊（讓使用者確認已更新）──────────────
    console.log("\n[11] 版本資訊");
    {
      const { ctx, p } = await newPage(browser);
      await seed(p, SEED());
      const ver = (await p.textContent("#appVer") || "").trim();
      check("顯示版本", ver, `版本 ${require("../../core.js").VERSION}`);
      check("在畫面最下方看得到", await p.isVisible("#appVer"), true);
      await ctx.close();
    }
  } finally {
    await browser.close();
    if (srv) srv.close();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
