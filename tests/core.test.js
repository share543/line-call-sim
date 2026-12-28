/**
 * 領域層測試（node --test，零依賴）
 * 只測 core.js：不碰 DOM、不需要瀏覽器。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");

const { CallSession, CallState, CallEvent, Store, Repository, Schedule, Fmt, Actions, registerDomainReducers, DEFAULTS } = Core;

/* ---------------- 狀態機 ---------------- */
test("通話狀態機：正常生命週期", () => {
  const s = new CallSession({ caller: { name: "媽媽" }, source: "manual", startedAt: 1000 });
  assert.equal(s.state, CallState.IDLE);

  s.transition(CallEvent.RING);
  assert.equal(s.state, CallState.RINGING);

  s.transition(CallEvent.ANSWER, 5000);
  assert.equal(s.state, CallState.ANSWERED);
  assert.equal(s.answeredAt, 5000);

  s.transition(CallEvent.HANGUP, 8000);
  assert.equal(s.state, CallState.ENDED);
  assert.equal(s.result, "answered");
  assert.equal(s.durationSec(), 3);
});

test("通話狀態機：非法轉移必須拋錯，不能靜默", () => {
  const s = new CallSession({ caller: { name: "x" }, source: "manual", startedAt: 0 });
  assert.throws(() => s.transition(CallEvent.ANSWER), /不允許的狀態轉移/);
  assert.equal(s.state, CallState.IDLE, "失敗後狀態不能改變");

  s.transition(CallEvent.RING);
  s.transition(CallEvent.DECLINE);
  assert.throws(() => s.transition(CallEvent.ANSWER), /不允許的狀態轉移/);
});

test("通話狀態機：未接與拒接的分類", () => {
  const miss = new CallSession({ caller: { name: "a" }, source: "scheduled", startedAt: 0 }).transition(CallEvent.RING).transition(CallEvent.MISS, 25000);
  assert.equal(miss.result, "missed");
  assert.equal(miss.durationSec(), 0, "未接聽長度為 0");

  const decl = new CallSession({ caller: { name: "b" }, source: "manual", startedAt: 0 }).transition(CallEvent.RING).transition(CallEvent.DECLINE);
  assert.equal(decl.result, "declined");
});

test("通話狀態機：isActive 邊界", () => {
  const s = new CallSession({ caller: { name: "a" }, source: "manual", startedAt: 0 });
  assert.equal(s.isActive, false);
  s.transition(CallEvent.RING);
  assert.equal(s.isActive, true);
  s.transition(CallEvent.ANSWER);
  assert.equal(s.isActive, true);
  s.transition(CallEvent.HANGUP);
  assert.equal(s.isActive, false);
});

/* ---------------- Store ---------------- */
test("Store：不可變更新（舊 state 不會被改）", () => {
  const store = registerDomainReducers(new Store({ ...DEFAULTS, schedules: [] }));
  const before = store.state;

  store.dispatch(Core.Actions.addSchedule({ id: "s1", at: 100, cid: null, name: "A" }));

  assert.equal(before.schedules.length, 0, "舊快照必須保持原樣");
  assert.equal(store.state.schedules.length, 1);
  assert.notEqual(before, store.state, "必須是新的物件");
});

test("Store：subscribe 收到快照且可退訂", () => {
  const store = registerDomainReducers(new Store(DEFAULTS));
  const seen = [];
  const off = store.subscribe((s) => seen.push(s.log.length));

  store.dispatch(Core.Actions.addLog({ at: 1, name: "a", result: "answered", dur: 3 }));
  assert.deepEqual(seen, [1]);

  off();
  store.dispatch(Core.Actions.addLog({ at: 2, name: "b", result: "missed", dur: 0 }));
  assert.deepEqual(seen, [1], "退訂後不應再收到通知");
  assert.equal(store.state.log.length, 2);
});

test("Store：batch 只通知一次", () => {
  const store = registerDomainReducers(new Store(DEFAULTS));
  let calls = 0;
  store.subscribe(() => calls++);

  store.batch(() => {
    store.dispatch(Core.Actions.addLog({ at: 1, name: "a", result: "answered", dur: 1 }));
    store.dispatch(Core.Actions.addLog({ at: 2, name: "b", result: "missed", dur: 0 }));
    store.dispatch(Core.Actions.clearLog());
  });

  assert.equal(calls, 1, "批次內三次變更只重繪一次");
  assert.equal(store.state.log.length, 0);
});

test("Store：未註冊的 action 要拋錯", () => {
  const store = new Store(DEFAULTS);
  assert.throws(() => store.dispatch({ type: "nope" }), /未註冊的 action/);
});

test("Store：log 上限 20 筆", () => {
  const store = registerDomainReducers(new Store(DEFAULTS));
  for (let i = 0; i < 30; i++) {
    store.dispatch(Core.Actions.addLog({ at: i, name: "n" + i, result: "answered", dur: 1 }));
  }
  assert.equal(store.state.log.length, 20);
  assert.equal(store.state.log[0].name, "n29", "最新的在最前面");
});

test("Store：contacts/delete 會連帶清掉該聯絡人的預約", () => {
  const store = registerDomainReducers(new Store({
    ...DEFAULTS,
    contacts: [{ id: "c1", name: "王" }],
    schedules: [
      { id: "s1", at: 100, cid: "c1", name: "王" },
      { id: "s2", at: 200, cid: null, name: "其他" },
    ],
  }));
  store.dispatch(Core.Actions.deleteContact("c1"));
  assert.equal(store.state.contacts.length, 0);
  assert.deepEqual(store.state.schedules.map((s) => s.id), ["s2"]);
});

test("Store：settings/set 只接受白名單欄位", () => {
  const store = registerDomainReducers(new Store(DEFAULTS));
  store.dispatch(Core.Actions.setSettings({ name: "阿明", evil: "x", ringSecs: 30 }));
  assert.equal(store.state.name, "阿明");
  assert.equal(store.state.ringSecs, 30);
  assert.equal("evil" in store.state, false, "未知欄位不得寫入");
});

/* ---------------- Repository ---------------- */
class MemStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
}

test("Repository：存讀往返", () => {
  const repo = new Repository(new MemStorage(), "k");
  const state = { ...DEFAULTS, name: "王經理", schedules: [{ id: "s", at: 5, cid: null, name: "a" }] };
  assert.equal(repo.save(state), true);
  const back = repo.load();
  assert.equal(back.name, "王經理");
  assert.equal(back.schedules.length, 1);
});

test("Repository：v1 舊資料自動升級（standby -> autoStandby, sbWall -> wallName）", () => {
  const storage = new MemStorage();
  storage.setItem("k", JSON.stringify({ name: "舊", standby: false, sbWall: "bg.jpg", schedules: "壞掉" }));
  const repo = new Repository(storage, "k");
  const s = repo.load();
  assert.equal(s.autoStandby, false);
  assert.equal(s.wallName, "bg.jpg");
  assert.deepEqual(s.schedules, [], "非陣列要修正成空陣列");
  assert.equal(s.__v, 2);
});

test("Repository：紀錄上限在記憶體與磁碟上要一致", () => {
  const storage = new MemStorage();
  const repo = new Repository(storage, "k");
  const store = registerDomainReducers(new Store(DEFAULTS));

  for (let i = 0; i < 25; i++) {
    store.dispatch(Actions.addLog({ at: i, name: `第${i}通`, cid: null, result: "missed", dur: 0 }));
  }
  repo.save(store.state);

  const kept = JSON.parse(storage.getItem("k")).log;
  assert.equal(store.state.log.length, 20, "記憶體保留 20 筆");
  assert.equal(kept.length, 20, "磁碟也保留 20 筆");
  assert.equal(kept[0].name, "第24通", "最新的一筆在最前面");
});

test("Repository：載入舊資料後會立刻寫回，不必每次重新遷移", () => {
  const storage = new MemStorage();
  storage.setItem("k", JSON.stringify({ standby: false, schedule: [] }));
  const repo = new Repository(storage, "k");
  repo.load();
  const written = JSON.parse(storage.getItem("k"));
  assert.equal(written.__v, 2, "遷移結果必須落地");
  assert.equal("standby" in written, false, "舊欄位不該留在磁碟");
});

test("Repository：損壞的 JSON 不該讓 App 掛掉", () => {
  const storage = new MemStorage();
  storage.setItem("k", "{oops");
  const s = new Repository(storage, "k").load();
  assert.equal(s.name, DEFAULTS.name);
});

test("Repository：儲存失敗回傳 false 而不是拋錯", () => {
  const storage = { getItem: () => null, setItem() { throw new Error("QuotaExceeded"); } };
  const repo = new Repository(storage, "k");
  assert.equal(repo.save({ ...DEFAULTS, schedules: [], log: [], contacts: [] }), false);
});

/* ---------------- Schedule ---------------- */
test("Schedule.timeToStamp：本分鐘內視為現在", () => {
  const now = new Date(2026, 0, 5, 14, 30, 20).getTime();   // 14:30:20
  const ts = Schedule.timeToStamp("14:30", now);
  assert.ok(ts <= now + 800 + 1, "應是立刻，不是明天");
  assert.ok(now - ts < 60000);
});

test("Schedule.timeToStamp：真的過去了才排明天", () => {
  const now = new Date(2026, 0, 5, 14, 30, 0).getTime();
  const ts = Schedule.timeToStamp("09:00", now);
  const diffH = (ts - now) / 3600000;
  assert.ok(diffH > 18 && diffH < 19, `應約 18.5 小時後，實際 ${diffH}`);
});

test("Schedule.timeToStamp：非法輸入回傳 null", () => {
  assert.equal(Schedule.timeToStamp("", 0), null);
  assert.equal(Schedule.timeToStamp("ab:cd", 0), null);
});

test("Schedule.due 取最早到期的一筆", () => {
  const now = 1000;
  const list = [{ id: "a", at: 900 }, { id: "b", at: 800 }, { id: "c", at: 5000 }];
  assert.equal(Schedule.due(list, now).id, "b");
  assert.equal(Schedule.due([{ id: "x", at: 5000 }], now), null);
});

/* ---------------- Fmt ---------------- */
test("Fmt：時間與長度格式", () => {
  assert.equal(Fmt.pad(5), "05");
  assert.equal(Fmt.duration(0), "00:00");
  assert.equal(Fmt.duration(65), "01:05");
  assert.equal(Fmt.duration(3600), "60:00");
});

test("Fmt.dayLabel：今天／明天／月日", () => {
  const now = new Date(2026, 0, 5, 12, 0, 0).getTime();
  assert.equal(Fmt.dayLabel(now, now), "今天");
  assert.equal(Fmt.dayLabel(now + 86400000, now), "明天");
  assert.equal(Fmt.dayLabel(now + 3 * 86400000, now), "1/8");
});

test("Fmt.eta", () => {
  assert.equal(Fmt.eta(-5000), "現在");
  assert.equal(Fmt.eta(5 * 60000), "5 分鐘後");
  assert.equal(Fmt.eta(90 * 60000), "2 小時後");
});

test("Fmt.esc 阻擋 HTML 注入", () => {
  assert.equal(Fmt.esc('<img src=x onerror="alert(1)">'),
    "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
});

/* ---------------- AudioEngine ---------------- */
class FakeParam { constructor(v) { this.value = v; } setTargetAtTime() {} }
class FakeNode {
  constructor(ctx) { this.ctx = ctx; this.gain = new FakeParam(1); this.frequency = new FakeParam(0); this.Q = new FakeParam(1); this.type = ""; }
  connect() { return this; }
  start() {}
  stop() {}
}
class FakeCtx {
  constructor() { this.state = "suspended"; this.sampleRate = 44100; this.destination = {}; this.onstatechange = null; this.closed = false; }
  resume() { this.state = "running"; return Promise.resolve(); }
  close() { this.closed = true; this.state = "closed"; return Promise.resolve(); }
  createGain() { return new FakeNode(this); }
  createBufferSource() { return new FakeNode(this); }
  createBuffer() { return {}; }
  createBiquadFilter() { return new FakeNode(this); }
  createOscillator() { return new FakeNode(this); }
}

test("AudioEngine：interrupted 狀態會被辨識並重建", async () => {
  const engine = new Core.AudioEngine(FakeCtx);
  const ctx1 = engine.ensureSync(0.8);
  assert.equal(engine.state, "suspended");

  ctx1.state = "running";
  assert.equal(engine.isRunning, true);

  // 模擬 iOS 把手勢外的 context 打成 interrupted，且 resume 救不回來
  ctx1.state = "interrupted";
  ctx1.resume = () => Promise.resolve();     // 沒有真的變成 running
  const ctx2 = engine.ensureSync(0.8);

  assert.notEqual(ctx2, ctx1, "救不回來就必須換一個新的 context");
  assert.equal(ctx1.closed, true, "舊的要關掉，避免洩漏");
});

test("AudioEngine：closed 之後會重建", () => {
  const engine = new Core.AudioEngine(FakeCtx);
  const a = engine.ensureSync(0.5);
  a.close();
  const b = engine.ensureSync(0.5);
  assert.notEqual(a, b);
  assert.notEqual(engine.state, "closed");
});

test("AudioEngine：setVolume 夾在 0..1", () => {
  const engine = new Core.AudioEngine(FakeCtx);
  engine.ensureSync(0.85);
  engine.setVolume(2);
  assert.equal(engine.master.gain.value, 1);
  engine.setVolume(-3);
  assert.equal(engine.master.gain.value, 0);
});

test("AudioEngine：沒有 AudioContext 時安全退化", () => {
  const engine = new Core.AudioEngine(null);
  assert.equal(engine.ensureSync(1), null);
  assert.equal(engine.unlock(), null);
  assert.equal(engine.state, "none");
});

/* resume() 的狀態改變是非同步的：同一個手勢內 unlock() / ensureRunning() 會連續呼叫
   ensureSync。以前每次都讀到還沒變的 "suspended" 就重建 context，剛解好的自訂鈴聲
   就被丟掉、手勢之後才重解一次——首次開啟 App 時聽起來像「設定沒生效」。 */
class PendingCtx extends FakeCtx {
  constructor() { super(); this.resumeCalls = 0; this.finishResume = null; }
  resume() {
    this.resumeCalls++;
    return new Promise((res) => { this.finishResume = () => { this.state = "running"; res(); }; });
  }
}

test("AudioEngine：suspended 時等 resume() 結果，同一拍內不重建 context", async () => {
  const engine = new Core.AudioEngine(PendingCtx);
  const ctx1 = engine.ensureSync(0.8);
  assert.equal(ctx1.state, "suspended");

  // 同一次手勢的連續呼叫：必須還是同一個 context，也不能重複 resume
  assert.equal(engine.ensureSync(0.8), ctx1);
  assert.equal(engine.ensureSync(0.8), ctx1);
  assert.equal(ctx1.resumeCalls, 1, "一次手勢只 resume 一次");

  ctx1.finishResume();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(engine.context, ctx1, "resume 成功就沿用舊 context");
  assert.equal(engine.state, "running");
  assert.equal(ctx1.closed, false, "不能把剛解鎖的 context 關掉");
});

test("AudioEngine：suspended 且 resume 真的救不回來才重建", async () => {
  class StuckCtx extends FakeCtx { resume() { return Promise.resolve(); } }
  const engine = new Core.AudioEngine(StuckCtx);
  const a = engine.ensureSync(0.8);
  assert.equal(engine.ensureSync(0.8), a, "等待 resume 結果前先沿用");
  await new Promise((r) => setTimeout(r, 0));
  const b = engine.context;
  assert.notEqual(b, a, "救不回來才換新的 context");
  assert.equal(a.closed, true, "舊的要關掉");
  assert.equal(b.state, "suspended", "新 context 留給下一次手勢 resume");
});

/* iOS/Safari 的 AudioContext 啟動規則是「必須在手勢內」。在計時器、visibilitychange
   裡 resume() 會被拒絕，Safari 甚至會把 state 打成 interrupted；所以手勢外不要碰。 */
function withUserActivation(isActive, fn) {
  const prev = Object.getOwnPropertyDescriptor(navigator, "userActivation");
  Object.defineProperty(navigator, "userActivation", { value: { isActive }, configurable: true });
  try { return fn(); } finally {
    if (prev) Object.defineProperty(navigator, "userActivation", prev);
    else delete navigator.userActivation;
  }
}

test("AudioEngine：手勢外不 resume()、也不重建 context（避免把 state 打成 interrupted）", () => {
  withUserActivation(false, () => {
    const engine = new Core.AudioEngine(FakeCtx);
    const ctx1 = engine.ensureSync(0.8);
    assert.equal(ctx1.state, "suspended");
    assert.equal(engine.ensureSync(0.8), ctx1);
    assert.equal(ctx1.state, "suspended", "手勢外不能叫 resume()");
    assert.equal(ctx1.closed, false);

    ctx1.state = "interrupted";
    assert.equal(engine.ensureSync(0.8), ctx1, "手勢外也不要重建（建出來一樣不能啟動）");
    assert.equal(ctx1.closed, false);
  });
});

test("AudioEngine：手勢內 interrupted 立即重建、suspended 則 resume", () => {
  withUserActivation(true, () => {
    class CountingCtx extends FakeCtx {
      constructor() { super(); this.resumeCalls = 0; }
      resume() { this.resumeCalls++; this.state = "running"; return Promise.resolve(); }
    }
    const engine = new Core.AudioEngine(CountingCtx);
    const a = engine.ensureSync(0.8);
    assert.equal(engine.ensureSync(0.8).resumeCalls, 1, "手勢內要 resume");
    assert.equal(engine.context, a);

    a.state = "interrupted";
    const b = engine.ensureSync(0.8);
    assert.notEqual(b, a, "手勢內 interrupted 要重建");
    assert.equal(a.closed, true);
  });
});
