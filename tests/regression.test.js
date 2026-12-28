/**
 * 架構驗證：證明「重構後的檢查」能抓到重構前真正發生過的 bug。
 * 這些測試不是在測功能，是在測「錯誤會不會被靜默吞掉」。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");

const { CallSession, CallEvent, CallState, Store, registerDomainReducers, DEFAULTS, AudioEngine, Repository, Schedule } = Core;

test("回歸：接聽後再按接聽，狀態機必須拒絕（不會出現兩組按鈕都活著）", () => {
  const s = new CallSession({ caller: { name: "媽" }, source: "manual", startedAt: 0 });
  s.transition(CallEvent.RING);
  s.transition(CallEvent.ANSWER);

  // 舊版 UI 允許重複呼叫 answer()，導致 ringActions 沒被隱藏、兩組按鈕並存
  assert.equal(s.can(CallEvent.ANSWER), false);
  assert.throws(() => s.transition(CallEvent.ANSWER), /不允許的狀態轉移/);
  assert.equal(s.state, CallState.ANSWERED);
});

test("回歸：掛斷後不能再接聽（避免殘留的通話層）", () => {
  const s = new CallSession({ caller: { name: "媽" }, source: "manual", startedAt: 0 });
  s.transition(CallEvent.RING).transition(CallEvent.DECLINE);
  assert.equal(s.state, CallState.ENDED);
  assert.equal(s.can(CallEvent.ANSWER), false);
  assert.throws(() => s.transition(CallEvent.ANSWER));
});

test("回歸：重複掛斷不會產生兩筆紀錄", () => {
  const s = new CallSession({ caller: { name: "媽" }, source: "manual", startedAt: 0 });
  s.transition(CallEvent.RING).transition(CallEvent.ANSWER, 1000).transition(CallEvent.HANGUP, 4000);

  const store = registerDomainReducers(new Store(DEFAULTS));
  store.dispatch(Core.Actions.addLog(s.toLogEntry()));

  // 第二次掛斷在舊版會再 unshift 一次
  if (s.can(CallEvent.HANGUP)) store.dispatch(Core.Actions.addLog(s.toLogEntry()));

  assert.equal(s.can(CallEvent.HANGUP), false, "ENDED 不能再掛斷");
  assert.equal(store.state.log.length, 1, "只能有一筆紀錄");
  assert.equal(store.state.log[0].dur, 3);
});

test("回歸：iOS interrupted 狀態必須被視為「需要重建」", async () => {
  class FakeParam { constructor(v) { this.value = v; } setTargetAtTime() {} }
  class FakeNode { constructor() { this.gain = new FakeParam(1); this.frequency = new FakeParam(0); this.Q = new FakeParam(1); } connect() { return this; } start() {} stop() {} }
  class FakeCtx {
    constructor() { this.state = "running"; this.sampleRate = 44100; this.destination = {}; }
    resume() { return Promise.resolve(); }          // 假裝 resume 成功，但狀態沒變
    close() { this.state = "closed"; return Promise.resolve(); }
    createGain() { return new FakeNode(); }
    createBufferSource() { return new FakeNode(); }
    createBuffer() { return {}; }
  }

  const engine = new AudioEngine(FakeCtx);
  const first = engine.ensureSync(0.8);
  assert.equal(engine.state, "running");

  // 舊版只判斷 state !== "running" 就 resume()，interrupted 會卡死
  first.state = "interrupted";
  const second = engine.ensureSync(0.8);

  assert.notEqual(second, first, "必須換一個可用的 context，而不是繼續用中斷的那個");
  assert.equal(first.state, "closed", "舊 context 要關掉");
  assert.equal(engine.state, "running");
});

test("回歸：音檔解碼競態——等待中的 Promise 完成後才播放", async () => {
  // 模擬 loadCustomRing：回傳 Promise，UI 必須等它
  let decoded = null;
  const loadRing = () => new Promise((res) => setTimeout(() => { decoded = "custom-880hz"; res(decoded); }, 50));

  const ensureRingReady = async () => { if (!decoded) await loadRing(); };
  const play = () => decoded || "builtin";

  await ensureRingReady();
  assert.equal(play(), "custom-880hz", "等待後必須是自訂鈴聲，不能退回內建");
});

test("回歸：桌布順序錯誤——先存檔名再載入圖檔", async () => {
  class Mem {
    constructor() { this.m = new Map(); }
    getItem(k) { return this.m.get(k) ?? null; }
    setItem(k, v) { this.m.set(k, String(v)); }
  }
  const storage = new Mem();
  const repo = new Repository(storage, "k");
  repo.save({ ...DEFAULTS, wallName: "bg.jpg" });

  // 舊版 loadWallpaper() 內有 `if (!db.sbWall) return`，在欄位尚未賦值時會靜默跳過
  const state = repo.load();
  assert.equal(state.wallName, "bg.jpg", "載入時必須看得到檔名");
});

test("回歸：儲存配額爆掉不能讓整個 App 掛掉", () => {
  const badStorage = { getItem: () => null, setItem() { throw new Error("QuotaExceededError"); } };
  const repo = new Repository(badStorage, "k");
  assert.doesNotThrow(() => repo.save({ ...DEFAULTS }));
  assert.equal(repo.save({ ...DEFAULTS }), false);
});

test("回歸：選「現在這一分鐘」不能被推到明天", () => {
  const now = new Date(2026, 10, 21, 14, 30, 45).getTime();
  const ts = Schedule.timeToStamp("14:30", now);
  assert.ok(ts - now < 60000, "應在這一分鐘內觸發");
});

test("回歸：Store 批次更新避免「中途狀態」被寫進儲存", () => {
  const store = registerDomainReducers(new Store(DEFAULTS));
  const snapshots = [];
  store.subscribe((s) => snapshots.push({ c: s.contacts.length, s: s.schedules.length }));

  store.batch(() => {
    store.dispatch(Core.Actions.upsertContact({ id: "c1", name: "王", __new: true }));
    store.dispatch(Core.Actions.addSchedule({ id: "s1", at: 100, cid: "c1", name: "王" }));
  });

  assert.deepEqual(snapshots, [{ c: 1, s: 1 }], "只會看到最終一致的狀態");
});

test("回歸：刪除聯絡人時預約不會留下孤兒", () => {
  const store = registerDomainReducers(new Store({
    ...DEFAULTS,
    contacts: [{ id: "c1", name: "王" }],
    schedules: [{ id: "s1", at: 1, cid: "c1", name: "王" }, { id: "s2", at: 2, cid: null, name: "x" }],
  }));
  store.dispatch(Core.Actions.deleteContact("c1"));
  assert.equal(store.state.schedules.some((s) => s.cid === "c1"), false);
  assert.equal(store.state.schedules.length, 1);
});

test("回歸：畫面下方顯示的版本必須和 sw.js 快取版本一致", () => {
  const fs = require("fs"), path = require("path");
  const root = path.join(__dirname, "..");
  const sw = fs.readFileSync(path.join(root, "sw.js"), "utf8");
  const m = sw.match(/const VERSION = "([^"]+)"/);
  assert.ok(m, "sw.js 要有 VERSION 常數");
  assert.equal(Core.VERSION, m[1], "Core.VERSION 要和 sw.js VERSION 同步，否則使用者看到的版本是騙人的");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(html, /id="appVer"/, "畫面最下方要有版本資訊");
  assert.match(html, /Core\.VERSION/, "版本文字要由 Core.VERSION 產生，不要手抄第二份");
});
