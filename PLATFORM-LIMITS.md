# 平台限制（iPhone PWA）

這份文件記錄「為什麼有些功能不能照直覺做」。每一條後面都有查證來源。
當你覺得某個地方「寫得很繞」，先看這裡，通常不是為了炫技，是被平台逼的。

## 1. 背景不會執行：預約來電有物理上限

**事實**：iOS 的 Home Screen web app 除了 Web Push 之外，**沒有任何背景執行能力**。
沒有 Background Sync、Periodic Background Sync、Background Fetch。
App 切到背景後會收到 `visibilitychange`，不久就被暫停；計時器不會繼續跑。

**因此**：
- `setInterval(tick, 500)` 在背景會被凍結。
- 預約來電只有在「畫面開著」時才會準時。
- 回到前景時才補算 —— 這是唯一能做的。

來源：
- [PWAs on iOS & iPadOS](https://progressivewebapps.com/platforms/ios-safari/)：「There's no background execution except push.」
- [Understanding JavaScript in the Background](https://firt.dev/understanding-js-background/)：Safari 對背景計時器的處理最激進。
- [WebKit: Web Push for Web Apps on iOS and iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)：推播需加入主畫面 + 使用者手勢授權 + 伺服器。

## 2. 「遲到」的預約不能補響（這是設計決策，不是妥協）

舊行為：切回前景時，發現三小時前的預約，直接響鈴，畫面顯示「王經理 來電」。
問題：**使用者會以為對方正在打**，但對方可能早就掛了。這不是「模擬來電」，是「偽造來電」。

**現在的行為**：

| 誤差 | 行為 |
|---|---|
| ≤ 2 分鐘 | 正常響鈴（真的可能還在等） |
| > 2 分鐘 | 不響；記成一筆「未接」，標記 `stale: true`；跳出提示 |

`GRACE_MS = 2 * 60 * 1000` 定義在 `core.js` 的 `Schedule`，並有測試鎖住邊界。

## 3. Wake Lock 在 PWA 裡曾經完全無效

**事實**：`navigator.wakeLock` 在 Safari 16.4 就有了，但在 **Home Screen web app 裡一直到 iOS 18.4 才生效**。
在那之前，PWA 會拿到一個看起來正常的 `WakeLockSentinel`，然後螢幕照樣睡著。

**因此**：`keepAwake()` 不能假設成功。它會：
- 先檢查 `"wakeLock" in navigator`；
- 失敗時靜默（低電量、省電模式本來就會拒絕），不中斷來電流程；
- 記住「我想要螢幕亮著」(`wakeWanted`)，在回到前景且 sentinel 已被系統釋放時重新申請。

來源：
- [WebKit Bug 254545](https://bugs.webkit.org/show_bug.cgi?id=254545)：整個討論串，最後一條（2025-03-31）確認 iOS 18.4 修好。
- [caniuse: Wake Lock](https://caniuse.com/wake-lock)：iOS 16.4–18.3 標為 partial。

## 4. 通知只能走 service worker

**事實**：
- iOS Home Screen web app 裡**沒有 `Notification` 建構子**。`new Notification()` 不存在。
- 唯一能顯示通知的方法是 `registration.showNotification()`。
- Chrome on Android 也會對建構子丟 `TypeError`。
- 權限**必須**在使用者手勢的同步呼叫鏈中申請，否則 iOS 直接回 `denied` 且不顯示對話框。
- 通知權限只在「已加入主畫面」的 App 裡可申請；Safari 分頁裡 `Notification` 是 `undefined`。

**舊程式的問題**：`notify()` 用 `new Notification()` 包在 `try {} catch {}` 裡 ——
在 iPhone 上永遠失敗、永遠靜默。使用者以為通知開著，其實一封都沒出現。

**現在**：`notify()` 依序嘗試 service worker → 建構子 → 回傳 `{ok:false, reason}`，
UI 會在設定頁明確顯示「已開啟 / 已拒絕 / 不支援」，並可送出一則測試通知。

來源：
- [MDN: Notification() constructor](https://developer.mozilla.org/en-US/docs/Web/API/Notification/Notification)：「throws a TypeError when called in nearly all mobile browsers」
- [Progressive Web Apps: Notifications API](https://progressivewebapps.com/background/notifications/)：`new Notification()` 在 iOS Safari 分頁不存在、在 Chrome Android 一定丟錯。
- [OpenPWA: Web Push on iOS](https://openpwa.net/reference/notifications/ios-safari-push/)：權限需手勢、`showNotification()` 是唯一路徑。

## 5. 音訊要「手勢」才啟動，閒置會被 Safari 暫停

**事實**：
- AudioContext 要在「使用者手勢」內呼叫 `resume()`／`start()` 才會進入 `running`。
  Safari 明確認 `touchend`／`click`；`pointerdown` 不保證算（WebKit bug 149367 討論過 touchend 才是正確手勢）。
- 在手勢外呼叫 `resume()` 會被拒絕，**Safari 甚至會把 state 打成 `interrupted`**（實測 Safari 26.5：
  suspended → resume 無效 → interrupted），之後連手勢都要重建 context 才救得回來。
- 頁面安靜閒置約 30 秒後 Safari 會暫停 AudioContext；也有「僵屍」情況：
  state 還是 `running`、`currentTime` 有在走，但喇叭沒有聲音。

**因此**（`core.js` 的 `AudioEngine.ensureSync()` 與 `index.html`）：
- 解鎖掛在 `pointerdown`、`touchend`、`click` 三種事件上：任一種真的點到畫面都會解鎖。
- `ensureSync()` 在**手勢外不 `resume()`、也不重建**（避免把 context 打壞）；手勢內才 resume，
  resume 不成才重建。
- 有待響的預約時，`syncAudioWarm()` 播一個無聲的 loop buffer「保溫」音訊管線，
  避免等待的 1～30 分鐘內被 Safari 當成閒置而暫停。
- 若到點時音訊仍未 `running`（例如這頁從沒被點過、或系統中斷），畫面會顯示
  「🔔 點一下播放鈴聲」——點一下就是手勢，解鎖後立即響鈴。這是 iOS 的硬限制，
  不是「自動播放失敗」的 bug（見第 1 節：時間到的當下沒有手勢可用）。

來源：
- [WebKit Bug 149367](https://bugs.webkit.org/show_bug.cgi?id=149367)：touchend 才是被認可的 gesture、touchstart 不算。
- [WebKit Bug 237878](https://bugs.webkit.org/show_bug.cgi?id=237878)：iOS 背景會暫停 AudioContext。
- [WebAudio spec issue #2251](https://github.com/WebAudio/web-audio-api/issues/2251)：只有手勢內 resume()／start() 能離開 suspended。
- Safari 載入頁面後無手勢 resume() 實測 trace（state 轉 interrupted）：[moq-dev/moq#2357](https://github.com/moq-dev/moq/issues/2357)。

## 6. 這些限制的意義

如果把這個 App 當成「真正的鬧鐘」，它做不到，而且不該假裝做得到。
它現在誠實地說：

- 畫面開著 → 準時響。
- 剛切回來、誤差 2 分鐘內 → 響。
- 超過 2 分鐘 → 記成未接，不騙你。
- 要「關著也能提醒」→ 只能靠 Web Push，而那需要一台伺服器。

頁面上的說明文字與程式行為必須一致。**文件說「會補響」而程式不補響，就是 bug。**
