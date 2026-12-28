/**
 * core.js — 來電模擬器的領域層（不碰 DOM、不碰 window）
 *
 * 設計原則
 * 1. 單一資料來源（Store）：UI 只能讀 state、只能透過 action 改狀態，不能直接寫入。
 * 2. 單向資料流（Flux/Redux）：view → action → store → notify → view 重繪。
 * 3. 狀態機（State Machine）：通話生命週期是一組明確的狀態與合法轉移，不是一堆 boolean。
 * 4. 儲存與邏輯分離（Repository）：domain 不知道 localStorage / IndexedDB 的存在。
 * 5. 不可變更新（Immutability）：每次變更產生新 state，讓「誰改了什麼」可追蹤。
 */
(function (root) {
  "use strict";

  /* 版本標記：必須和 sw.js 的 VERSION 一致（有測試鎖住）。
     顯示在畫面最下方，讓使用者確認自己拿到的是哪一版。 */
  const VERSION = "v16";

  /* ============================================================
   * 1. 通話狀態機
   * ============================================================ */
  const CallState = Object.freeze({
    IDLE: "idle",
    RINGING: "ringing",
    ANSWERED: "answered",
    ENDED: "ended",
  });

  // 合法轉移表：state -> 允許的 event
  const TRANSITIONS = Object.freeze({
    [CallState.IDLE]: ["RING"],
    [CallState.RINGING]: ["ANSWER", "DECLINE", "MISS"],
    [CallState.ANSWERED]: ["HANGUP"],
    [CallState.ENDED]: ["RESET"],
  });

  const CallEvent = Object.freeze({
    RING: "RING",
    ANSWER: "ANSWER",
    DECLINE: "DECLINE",
    MISS: "MISS",
    HANGUP: "HANGUP",
    RESET: "RESET",
  });

  class InvalidTransitionError extends Error {
    constructor(state, event) {
      super(`不允許的狀態轉移：${state} --${event}-->`);
      this.name = "InvalidTransitionError";
      this.state = state;
      this.event = event;
    }
  }

  class CallSession {
    constructor({ caller, source, startedAt }) {
      this.state = CallState.IDLE;
      this.caller = caller;          // { name, cid, avatar }
      this.source = source;          // manual | scheduled | contact
      this.startedAt = startedAt;
      this.answeredAt = null;
      this.endedAt = null;
      this.result = null;            // answered | declined | missed
      this.speaker = false;          // 預設聽筒
      this.muted = false;
    }

    static from(session) {
      // 值物件式複製，避免外部改到內部狀態
      const s = new CallSession({ caller: session.caller, source: session.source, startedAt: session.startedAt });
      Object.assign(s, session);
      return s;
    }

    can(event) {
      return (TRANSITIONS[this.state] || []).includes(event);
    }

    /** 唯一的狀態入口。非法轉移會拋錯，而不是靜默忽略。 */
    transition(event, at = Date.now()) {
      if (!this.can(event)) throw new InvalidTransitionError(this.state, event);

      switch (event) {
        case CallEvent.RING:
          this.state = CallState.RINGING;
          break;
        case CallEvent.ANSWER:
          this.state = CallState.ANSWERED;
          this.answeredAt = at;
          break;
        case CallEvent.DECLINE:
          this.result = "declined";
          this.endedAt = at;
          this.state = CallState.ENDED;
          break;
        case CallEvent.MISS:
          this.result = "missed";
          this.endedAt = at;
          this.state = CallState.ENDED;
          break;
        case CallEvent.HANGUP:
          this.result = "answered";
          this.endedAt = at;
          this.state = CallState.ENDED;
          break;
        case CallEvent.RESET:
          this.state = CallState.IDLE;
          break;
      }
      return this;
    }

    get isActive() {
      return this.state === CallState.RINGING || this.state === CallState.ANSWERED;
    }

    /** 通話長度（秒）；未接聽一律 0。 */
    durationSec(now = Date.now()) {
      if (!this.answeredAt) return 0;
      const end = this.endedAt || now;
      return Math.max(0, Math.round((end - this.answeredAt) / 1000));
    }

    toLogEntry() {
      return {
        at: this.startedAt,
        name: this.caller.name,
        cid: this.caller.cid || null,
        result: this.result || "missed",
        dur: this.durationSec(this.endedAt || this.startedAt),
      };
    }
  }

  /* ============================================================
   * 2. Store（單一資料來源 + 不可變更新）
   * ============================================================ */
  const DEFAULTS = Object.freeze({
    name: "媽媽",
    ringSecs: 25,
    sound: true,
    vibe: true,
    tone: "line",
    vol: 85,
    voiceName: "",
    ringName: "",
    autoStandby: true,
    wallName: "",
    schedules: [],
    log: [],
    contacts: [],
    nextCid: 1,
  });

  class Store {
    #state;
    #listeners = new Set();
    #reducers = new Map();
    #batching = 0;
    #dirty = false;

    constructor(initial) {
      this.#state = Object.freeze({ ...DEFAULTS, ...initial });
    }

    get state() {
      return this.#state;
    }

    /** 註冊 reducer：action.type -> (state, action) => patch */
    register(type, reducer) {
      this.#reducers.set(type, reducer);
      return this;
    }

    subscribe(fn) {
      this.#listeners.add(fn);
      return () => this.#listeners.delete(fn);
    }

    /**
     * 派發 action。reducer 回傳的 patch 會與現有 state 合併成「新物件」，
     * 因此任何持有舊 state 的參考都不會被偷偷改掉。
     */
    dispatch(action) {
      const reducer = this.#reducers.get(action.type);
      if (!reducer) throw new Error(`未註冊的 action：${action.type}`);

      const patch = reducer(this.#state, action);
      if (patch && Object.keys(patch).length) {
        this.#state = Object.freeze({ ...this.#state, ...patch });
        this.#dirty = true;
      }
      if (!this.#batching) this.#flush();
      return this.#state;
    }

    /** 批次多次 dispatch，只通知一次（避免連續重繪）。 */
    batch(fn) {
      this.#batching++;
      try { fn(); } finally { this.#batching--; }
      if (!this.#batching) this.#flush();
      return this.#state;
    }

    #flush() {
      if (!this.#dirty) return;
      this.#dirty = false;
      const snapshot = this.#state;
      for (const fn of [...this.#listeners]) {
        try { fn(snapshot); } catch (err) { console.error("listener 失敗", err); }
      }
    }
  }

  /* ============================================================
   * 3. Repository（把儲存細節隔離在 domain 之外）
   * ============================================================ */
  class Repository {
    /** @param {{getItem(k:string):string|null,setItem(k:string,v:string):void}} storage */
    constructor(storage, key) {
      this.storage = storage;
      this.key = key;
    }

    load() {
      try {
        const raw = JSON.parse(this.storage.getItem(this.key) || "{}");
        const state = Repository.normalize(raw);
        // 遷移後立刻寫回：否則每次啟動都要重新遷移，且舊欄位一直留在磁碟上
        if (raw.__v !== 2) this.save(state);
        return state;
      } catch {
        return { ...DEFAULTS };
      }
    }

    save(state) {
      try {
        const { schedules, log, contacts, ...rest } = state;
        this.storage.setItem(this.key, JSON.stringify({
          ...rest,
          schedules: schedules.slice(0, 50),
          log: log.slice(0, 20),
          contacts,
        }));
        return true;
      } catch (err) {
        // 配額爆掉時不要讓整個 App 掛掉
        console.warn("儲存失敗（可能超過配額）", err);
        return false;
      }
    }

    static normalize(raw) {
      const version = raw.__v === 2 ? 2 : 1;
      const out = {
        ...DEFAULTS,
        ...raw,
        schedules: Array.isArray(raw.schedules) ? raw.schedules.filter((s) => s && Number.isFinite(s.at)) : [],
        log: Array.isArray(raw.log) ? raw.log.filter((l) => l && typeof l.name === "string") : [],
        contacts: Array.isArray(raw.contacts) ? raw.contacts.filter((c) => c && c.id && c.name) : [],
      };
      // v1 的欄位改名（standby -> autoStandby, sbWall -> wallName）
      if (version === 1) {
        if (raw.standby !== undefined && raw.autoStandby === undefined) out.autoStandby = !!raw.standby;
        if (raw.sbWall !== undefined && !raw.wallName) out.wallName = raw.sbWall;
      }
      delete out.standby;
      delete out.sbWall;
      delete out.sbBg;
      out.__v = 2;
      return out;
    }
  }

  /* ============================================================
   * 4. 排程規則（純函式，好測）
   * ============================================================ */
  const Schedule = {
    /**
     * 系統把 App 凍結（鎖屏、切到別的 App）後計時器會停。
     * 回到前景時才發現「預約時間已過」—— 這是常態，不是例外。
     *
     * 規則：
     *   lateness <= GRACE_MS  → 視為「剛好響」，正常來電
     *   lateness >  GRACE_MS  → 遲到，不能偽裝成即時來電
     *
     * 為什麼要分界：使用者看到「王經理 來電」會以為對方正在打，
     * 但實際上對方可能三小時前就掛了。這會誤導使用者去接一通不存在的電話。
     */
    GRACE_MS: 2 * 60 * 1000,

    /** 這筆預約是不是「已經過頭、只能記成未接」的。 */
    isStale(entry, now = Date.now()) {
      return !!entry && Number.isFinite(entry.at) && now - entry.at > Schedule.GRACE_MS;
    },

    /** 把清單分成「該響的」與「過期的」。過期項目要留下紀錄，不能靜默刪除。 */
    split(schedules, now = Date.now()) {
      const live = [], stale = [];
      for (const s of schedules) {
        if (!s || !Number.isFinite(s.at)) continue;
        if (Schedule.isStale(s, now)) stale.push(s);
        else live.push(s);
      }
      return { live, stale };
    },

    /** 選到本分鐘內就是「現在」，真的過了才排到隔天。 */
    timeToStamp(timeStr, now = Date.now()) {
      const [h, m] = String(timeStr).split(":").map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      const ts = d.getTime();
      if (ts + 60000 > now) return Math.max(ts, now + 800);
      d.setDate(d.getDate() + 1);
      return d.getTime();
    },

    make(at, cid, contacts, id = null) {
      const c = contacts.find((x) => x.id === cid) || null;
      return {
        id: id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        at,
        cid: c ? c.id : null,
        name: c ? c.name : "",
      };
    },

    due(schedules, now = Date.now()) {
      return schedules.filter((s) => s.at <= now).sort((a, b) => a.at - b.at)[0] || null;
    },

    next(schedules) {
      return schedules.slice().sort((a, b) => a.at - b.at)[0] || null;
    },
  };

  /* ============================================================
   * 5. 顯示用格式（純函式）
   * ============================================================ */
  const Fmt = {
    pad: (n) => String(n).padStart(2, "0"),
    clock(ts) {
      const d = new Date(ts);
      return `${Fmt.pad(d.getHours())}:${Fmt.pad(d.getMinutes())}`;
    },
    duration(sec) {
      return `${Fmt.pad(Math.floor(sec / 60))}:${Fmt.pad(sec % 60)}`;
    },
    dayLabel(ts, now = Date.now()) {
      const d = new Date(ts), n = new Date(now);
      const same = (a, b) => a.toDateString() === b.toDateString();
      if (same(d, n)) return "今天";
      const t = new Date(n); t.setDate(t.getDate() + 1);
      if (same(d, t)) return "明天";
      return `${d.getMonth() + 1}/${d.getDate()}`;
    },
    remain(ms) {
      const s = Math.max(0, Math.round(ms / 1000));
      if (s < 60) return `${s} 秒`;
      const m = Math.round(s / 60);
      if (m < 60) return `${m} 分`;
      return `${Math.floor(m / 60)} 小時 ${m % 60} 分`;
    },
    eta(ms) {
      const s = Math.max(0, Math.round(ms / 1000));
      if (s < 45) return "現在";
      const m = Math.round(s / 60);
      if (m < 60) return `${m} 分鐘後`;
      return `${Math.round(m / 60)} 小時後`;
    },
    /** 只有這一份轉義實作，避免各處各寫一次 */
    esc(v) {
      return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    },
  };

  /* ============================================================
   * 6. AudioEngine（把 AudioContext 生命週期收斂到一個類別）
   * ============================================================ */
  // 使用者手勢是否正在生效：Safari/iOS 要求 AudioContext 的啟動（resume）必須發生在
  // 手勢內。在計時器、visibilitychange 或 pointerdown 以外的時機 resume() 會被拒絕，
  // Safari 甚至會把 context 的 state 打成 interrupted（之後連手勢都要重建才能救）。
  // 沒有 userActivation API 的舊環境回 true —— 維持原本「該試就試」的行為。
  function hasUserActivation() {
    const nav = root.navigator;
    if (!nav || !nav.userActivation) return true;
    return nav.userActivation.isActive === true;
  }

  class AudioEngine {
    #AC;
    #ctx = null;
    #master = null;
    #vol = 0.85;
    #resuming = false;              // 正在等 suspend 後的 resume() 結果
    #listeners = new Set();

    constructor(AudioContextCtor) {
      this.#AC = AudioContextCtor || null;
    }

    get context() { return this.#ctx; }
    get master() { return this.#master; }
    get state() { return this.#ctx ? this.#ctx.state : "none"; }
    get isRunning() { return this.state === "running"; }

    onChange(fn) {
      this.#listeners.add(fn);
      return () => this.#listeners.delete(fn);
    }

    #emit() { for (const fn of [...this.#listeners]) { try { fn(this.state); } catch {} } }

    build(volume = 0.85) {
      if (!this.#AC) return null;
      try { if (this.#ctx) this.#ctx.close(); } catch {}
      this.#vol = volume;
      this.#ctx = new this.#AC();
      this.#master = this.#ctx.createGain();
      this.#master.gain.value = Math.max(0, Math.min(1, volume));
      this.#master.connect(this.#ctx.destination);
      this.#ctx.onstatechange = () => this.#emit();
      return this.#ctx;
    }

    /**
     * MDN 定義的狀態有四種：running / suspended / interrupted / closed。
     * interrupted 是「App 以外的原因」造成的暫停（來電、螢幕鎖定），
     * 只能靠使用者手勢恢復 —— 這就是第二次來電沒聲音的真正原因。
     */
    async ensure(volume) {
      if (!this.#AC) return null;
      if (!this.#ctx || this.#ctx.state === "closed") { this.build(volume); return this.#ctx; }

      if (this.#ctx.state === "running") return this.#ctx;

      // suspended 或 interrupted：先試 resume（需在手勢內）
      try { await this.#ctx.resume(); } catch {}

      if (this.#ctx.state !== "running") {
        this.build(volume);      // 救不回來就重建（在 iOS 上比反覆 resume 可靠）
      }
      this.#emit();
      return this.#ctx;
    }

    /** 真正出聲前的同步版本：狀態不對就重建，不等 Promise。 */
    ensureSync(volume) {
      if (!this.#AC) return null;
      const ctx = this.#ctx;

      if (!ctx || ctx.state === "closed") { this.build(volume); return this.#ctx; }
      if (ctx.state === "running") return ctx;

      const gesturing = hasUserActivation();

      // interrupted 是 App 以外的原因被暫停（來電、鎖定）：只有在手勢內才重建，
      // 手勢外建出來的新 context 一樣拿不到啟動許可（而且會白關掉已經解好的）。
      if (ctx.state === "interrupted") {
        if (gesturing) this.build(volume);
        return this.#ctx;
      }

      // suspended：resume() 的狀態改變是非同步的。同一個手勢內 unlock() 與
      // ensureRunning() 會連續呼叫這裡；以前每次都讀到還沒變的 "suspended" 就重建
      // context，剛解好的自訂鈴聲因此被丟掉、手勢之後才重解一次。
      // 改成：等 resume() 的結果出來再決定，成功就沿用同一個 context。
      // 不在手勢內就不要 resume()：Safari 會拒絕並可能把 state 打成 interrupted，
      // 讓之後真正的手勢也救不回來（預約來電響起時就沒有聲音）。
      if (!gesturing) return ctx;
      if (!this.#resuming) {
        this.#resuming = true;
        let p = null;
        try { p = ctx.resume?.(); } catch {}
        Promise.resolve(p).catch(() => {}).then(() => {
          this.#resuming = false;
          if (this.#ctx !== ctx) return;                    // 等待期間已重建
          if (ctx.state !== "running") this.build(this.#vol); // 真的救不回來才換新的
          this.#emit();
        });
      }
      return ctx;
    }

    /** iOS 需要一次真實播放才算解鎖，靜音 buffer + resume 不足。 */
    unlock() {
      const ctx = this.ensureSync(undefined);
      if (!ctx) return null;
      try {
        const buf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      } catch {}
      return ctx;
    }

    setVolume(v) {
      if (this.#master) this.#master.gain.value = Math.max(0, Math.min(1, v));
    }
  }

  /* ============================================================
   * 7. 純音色合成（不碰 AudioContext，只產生參數，好測）
   * ============================================================ */
  const Tones = {
    line: { period: 2.3, notes: [[987.77, 0, 0.34, 0.30], [783.99, 0.17, 0.34, 0.26], [987.77, 0.52, 0.30, 0.26], [783.99, 0.69, 0.42, 0.22]] },
    bell: { period: 3.0, notes: [[1318.51, 0, 0.30, 0.26], [1046.50, 0.10, 0.28, 0.22], [1318.51, 0.42, 0.30, 0.26], [1046.50, 0.52, 0.28, 0.22]] },
    get: (name) => Tones[name] || Tones.line,
  };

  /* ============================================================
   * 8. 領域動作（reducers）
   * ============================================================ */
  const Actions = {
    setSettings(patch) { return { type: "settings/set", patch }; },
    addSchedule(entry) { return { type: "schedules/add", entry }; },
    removeSchedule(id) { return { type: "schedules/remove", id }; },
    replaceSchedules(list) { return { type: "schedules/replace", list }; },
    addLog(entry) { return { type: "log/add", entry }; },
    clearLog() { return { type: "log/clear" }; },
    upsertContact(contact) { return { type: "contacts/upsert", contact }; },
    deleteContact(id) { return { type: "contacts/delete", id }; },
  };

  function registerDomainReducers(store) {
    store
      .register("settings/set", (state, { patch }) => {
        const allowed = ["name", "ringSecs", "sound", "vibe", "tone", "vol", "voiceName", "ringName", "autoStandby", "wallName"];
        const clean = {};
        for (const k of allowed) if (k in patch) clean[k] = patch[k];
        return clean;
      })
      .register("schedules/add", (state, { entry }) => ({
        schedules: [...state.schedules, entry].sort((a, b) => a.at - b.at),
      }))
      .register("schedules/remove", (state, { id }) => ({
        schedules: state.schedules.filter((s) => s.id !== id),
      }))
      .register("schedules/replace", (state, { list }) => ({
        schedules: [...list].sort((a, b) => a.at - b.at),
      }))
      .register("log/add", (state, { entry }) => ({
        log: [entry, ...state.log].slice(0, 20),
      }))
      .register("log/clear", () => ({ log: [] }))
      .register("contacts/upsert", (state, { contact }) => {
        const exists = state.contacts.some((c) => c.id === contact.id);
        const contacts = exists
          ? state.contacts.map((c) => (c.id === contact.id ? { ...c, ...contact } : c))
          : [...state.contacts, contact];
        const nextCid = contact.__new ? (state.nextCid || 1) + 1 : state.nextCid;
        return { contacts, nextCid };
      })
      .register("contacts/delete", (state, { id }) => ({
        contacts: state.contacts.filter((c) => c.id !== id),
        schedules: state.schedules.filter((s) => s.cid !== id),
      }));
    return store;
  }

  /* ============================================================
   * 匯出（同時支援 node 測試與瀏覽器）
   * ============================================================ */
  const api = {
    CallState, CallEvent, CallSession, InvalidTransitionError, TRANSITIONS,
    Store, Repository, Schedule, Fmt, AudioEngine, Tones,
    Actions, registerDomainReducers, DEFAULTS, VERSION,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LineCallCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
