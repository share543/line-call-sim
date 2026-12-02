# 架構說明

這個 App 刻意不用框架，但不等於沒有架構。分層的目的是：**讓錯誤在測試裡爆炸，而不是在手機上靜音。**

## 分層

```
index.html          視圖層（View）：只讀 state、發 action、畫 DOM
core.js             領域層（Domain）：狀態機、Store、規則、音訊生命週期
tests/*.test.js     驗證層：不需要瀏覽器
```

`core.js` 完全不知道 DOM、`window`、`localStorage` 的存在 —— 它只接收注入的依賴。這是能在 Node 裡測 37 個案例的原因。

## 五個具體原則

### 1. 單一資料來源（Single Source of Truth）

所有可變狀態集中在一個 `Store`。UI 讀 `store.state`，不另外存副本。

```js
const repo = new Core.Repository(localStorage, LS_KEY);
const store = Core.registerDomainReducers(new Core.Store(repo.load()));
```

散落的 `let db = {...}` 會導致「畫面和資料不同步」，而且每個地方都要記得 `save()`。
現在只有一個訂閱點負責存檔（含 120ms 防抖，連續操作只寫一次）。

### 2. 單向資料流（Unidirectional Data Flow）

```
使用者操作 → action → reducer → 新 state → 通知 → 重繪
```

UI 永遠不直接改 state。要改，就發 action：

```js
store.dispatch(Core.Actions.addSchedule(Core.Schedule.make(at, cid, db.contacts)));
```

好處是「誰改了預約」只有一個答案。舊版有 27 處直接寫 `db.xxx`，出問題時無法追。

### 3. 不可變更新（Immutability）

reducer 回傳 patch，Store 產生**新物件**：

```js
store.register("schedules/add", (state, { entry }) => ({
  schedules: [...state.schedules, entry].sort((a, b) => a.at - b.at),
}));
```

持有舊 snapshot 的程式碼不會被偷偷改掉，也讓「比對前後狀態」變得可能。

### 4. 狀態機（State Machine）取代布林值

通話生命週期不是 `isRinging` / `isAnswered` / `isEnded` 三個 boolean（會出現矛盾組合），
而是一組**合法轉移**：

```
IDLE --RING--> RINGING --ANSWER--> ANSWERED --HANGUP--> ENDED
                   └--DECLINE/MISS--> ENDED
```

```js
if (!call.can(Core.CallEvent.ANSWER)) return;   // 狀態機說了算
call.transition(Core.CallEvent.ANSWER);
```

非法轉移會拋 `InvalidTransitionError`。這直接消滅了「接聽後再接聽」造成的重複按鈕、
以及「重複掛斷」造成的重複紀錄 —— 這兩個都是實際發生過的 bug。

### 5. Repository：把儲存細節擋在外面

domain 不知道資料存在哪裡。要換成 IndexedDB 或遠端 API，只換 `Repository` 實作：

```js
class Repository {
  load() { /* 讀取 + 版本遷移 + 修復損壞資料 */ }
  save(state) { /* 寫入；失敗回傳 false，不拋錯 */ }
}
```

它同時負責**版本遷移**（`standby` → `autoStandby`、`sbWall` → `wallName`），
舊資料升級後不會消失，也不會讓 App 崩潰。

## 為什麼要能測

重構前，這些 bug 全部是「在 iPhone 上才會出現」：

| Bug | 以前的樣子 | 現在被什麼擋住 |
|---|---|---|
| 第二次來電沒聲音 | iOS 把 context 打成 `interrupted`，程式只認 `suspended` | `AudioEngine.ensureSync()` + 狀態機測試 |
| 首次開啟用內建鈴聲 | 音檔解碼是 async，UI 沒等 | `ensureRingReady()` + 競態測試 |
| 桌布不顯示 | 先載入圖再存檔名，載入函式提前 return | Repository 順序測試 |
| 接聽後殘留接聽鈕 | `hidden` 被 `display:flex` 蓋掉 | 狀態機拒絕重複 ANSWER |
| 重複掛斷產生兩筆紀錄 | 沒有狀態保護 | `can(HANGUP)` 測試 |

跑測試：

```bash
npm test          # 37 passing
```

## 已知的取捨

- **沒有引入框架**：這個 App 只有一個畫面，框架帶來的體積與建置步驟不划算。
- **`db` 是 Proxy**：為了讓既有 2000 行 UI 逐步遷移而存在的相容層。新程式碼請直接用 `store`。
  直接對 `db.schedules` 賦值會在 console 警告。
- **UI 仍在 `index.html` 內**：下一步應該拆成 `views/`，但目前單檔仍可維護（每個 render 函式只負責一塊）。
- **`core.js` 用 IIFE 而非 ES module**：Service Worker 與 `file://` 測試都比較簡單，代價是沒有 tree-shaking。
  若之後要拆分，改成 `export` 即可，測試端用動態 `import()`。

## 參考

- Flux 的單向資料流：<https://github.com/facebook/flux/blob/main/docs/In-Depth-Overview.md>
- Redux 的 state 與不可變性：<https://redux.js.org/tutorials/fundamentals/part-2-concepts-data-flow>
- `AudioContext.state` 的四種狀態（含 `interrupted`）：<https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state>
- AudioContext interrupted state 提案：<https://microsoftedge.github.io/MSEdgeExplainers/AudioContextInterruptedState/explainer.html>
