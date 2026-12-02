/**
 * 平台現實測試：這些 bug 不是「寫錯語法」，而是「平台行為 × 程式假設」碰撞出來的。
 * 單純 code review 看不出來，必須把限制寫成測試。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../core.js");
const { Schedule, DEFAULTS } = Core;

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test("凍結 3 小時後回到前景：過期預約不能被當成即時來電", () => {
  const now = Date.now();
  const stale = { id: "s1", at: now - 3 * HOUR, cid: "c1", name: "王經理" };
  const live = { id: "s2", at: now + HOUR, cid: "c1", name: "王經理" };

  const { live: L, stale: S } = Schedule.split([stale, live], now);
  assert.equal(S.length, 1, "3 小時前的預約要被判定為過期");
  assert.equal(L.length, 1, "未來的預約要保留");
  assert.equal(S[0].id, "s1");
});

test("遲到容許值邊界：2 分鐘內算正常，超過就算過期", () => {
  const now = Date.now();
  assert.equal(Schedule.isStale({ at: now - 2 * MIN + 1000 }, now), false, "1分59秒前仍算即時");
  assert.equal(Schedule.isStale({ at: now - 2 * MIN - 1000 }, now), true, "2分01秒前算過期");
  assert.equal(Schedule.isStale({ at: now - 1000 }, now), false, "剛過 1 秒是正常的");
  assert.equal(Schedule.isStale({ at: now + MIN }, now), false, "未來的不是過期");
});

test("過期預約不能蒸發：必須留下未接紀錄", () => {
  const now = Date.now();
  const store = Core.registerDomainReducers(new Core.Store({ ...DEFAULTS }));
  store.dispatch(Core.Actions.addSchedule({ id: "s1", at: now - 5 * HOUR, cid: null, name: "客戶A" }));

  const { live, stale } = Schedule.split(store.state.schedules, now);
  assert.equal(stale.length, 1);

  // 舊行為：removeSchedule 之後什麼都不留——使用永遠不知道有這通
  store.batch(() => {
    for (const s of stale) {
      store.dispatch(Core.Actions.removeSchedule(s.id));
      store.dispatch(Core.Actions.addLog({ at: s.at, name: s.name, cid: s.cid, result: "missed", dur: 0, stale: true }));
    }
  });

  assert.equal(store.state.schedules.length, 0, "排程要清掉");
  assert.equal(store.state.log.length, 1, "但必須留下紀錄");
  assert.equal(store.state.log[0].result, "missed");
  assert.equal(store.state.log[0].stale, true, "要標記是遲到的，不是真的有人打來");
  assert.equal(store.state.log[0].at, now - 5 * HOUR, "紀錄時間要是原定時間，不是發現的時間");
});

test("五筆過期預約要一次記成五筆未接，不能只處理第一筆", () => {
  const now = Date.now();
  const store = Core.registerDomainReducers(new Core.Store({ ...DEFAULTS }));
  for (let i = 1; i <= 5; i++) {
    store.dispatch(Core.Actions.addSchedule({ id: `s${i}`, at: now - i * 24 * HOUR, cid: null, name: `客戶${i}` }));
  }
  const { stale } = Schedule.split(store.state.schedules, now);
  assert.equal(stale.length, 5);

  store.batch(() => {
    for (const s of stale) {
      store.dispatch(Core.Actions.removeSchedule(s.id));
      store.dispatch(Core.Actions.addLog({ at: s.at, name: s.name, cid: s.cid, result: "missed", dur: 0, stale: true }));
    }
  });
  assert.equal(store.state.log.length, 5);
  assert.equal(store.state.schedules.length, 0);
});

test("時間戳壞掉的資料不該讓判定爆掉", () => {
  const now = Date.now();
  assert.equal(Schedule.isStale({ at: NaN }, now), false);
  assert.equal(Schedule.isStale({ at: "abc" }, now), false);
  assert.equal(Schedule.isStale(null, now), false);
  const { live, stale } = Schedule.split([{ id: "x", at: NaN }, { id: "y", at: now - 5 * HOUR }, null], now);
  assert.equal(live.length, 0);
  assert.equal(stale.length, 1);
});

test("平台限制的紀錄：iOS PWA 的背景計時器會停", () => {
  // 這不是程式 bug，是必須在設計上承認的現實。
  // 依據：WebKit 在背景暫停計時器；iOS PWA 除 push 外無背景執行。
  // 因此「預約來電」只能在 App 處於前景、或回到前景時補算。
  // 若要做到「關著也能響」，唯一路徑是 Web Push（iOS 16.4+，需加入主畫面與伺服器）。
  const capability = {
    backgroundTimers: false,      // iOS PWA：無背景執行
    webPush: "16.4+ 且需加入主畫面 + 伺服器",
    wakeLock: "18.4+ 才在 PWA 生效",
  };
  assert.equal(capability.backgroundTimers, false);
  // 這條測試的價值在於：任何人想「用 setInterval 做準時鬧鐘」時，會在這裡被提醒。
});
