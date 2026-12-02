# 福岡 3–5 月彈性機加酒比價追蹤 Dashboard

追蹤桃園（TPE）直飛福岡（FUK）2027 年 3–5 月彈性日期機加酒價格、兩人同行／單人獨住雙模式成本結構，以及每日歷史最低價走勢。

## 專案結構

```text
.
├── index.html                                # 純前端互動儀表板（Tailwind CSS + Chart.js CDN）
├── data/
│   ├── prices.json                           # 基準價、最新 5 組低價組合與每日歷史紀錄
│   └── update.log                            # 自動更新紀錄與錯誤日誌（發生異常時不覆蓋原資料）
├── config/
│   └── search-windows.json                   # 追蹤日期區間、飯店條件與降價提醒門檻設定
├── scripts/
│   └── update-prices.mjs                     # 零相依 Node.js 22 自動比價與 JSON 驗證腳本
├── .github/workflows/
│   └── daily-price-update.yml                # GitHub Actions 每日 09:00（台北時間）自動排程
└── .nojekyll                                 # 確保 GitHub Pages 直接提供靜態檔
```

## 5 分鐘上線設定（手機隨時開啟 + 每日 09:00 自動更新）

### 步驟 1：線上網頁與程式碼位置
- **線上 Dashboard（手機直接開啟）**：https://scott7825.github.io/fukuoka-tracker/
- **GitHub Repository**：https://github.com/scott7825/fukuoka-tracker

### 步驟 2：開啟／確認 GitHub Pages
1. 進入 GitHub Repository → **Settings** → **Pages**
2. **Build and deployment** → Source 選擇 **Deploy from a branch**
3. Branch 選擇 `main`、資料夾選擇 `/ (root)`，確認已啟用
4. 手機直接開啟：`https://scott7825.github.io/fukuoka-tracker/`

### 步驟 3：設定每日自動比價 API Key（免費方案即可）
為避免直接爬蟲觸發 Google CAPTCHA 驗證碼，自動排程改串接官方結構化的 **SerpApi（Google Flights & Google Hotels API）**：
1. 至 [SerpApi](https://serpapi.com/) 免費註冊並複製您的 `API Key`。
2. 進入 GitHub Repository → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**：
   - Name：`SERPAPI_API_KEY`
   - Secret：貼上您的 SerpApi API Key
3. （選用）若希望最低每人價低於門檻（預設 NT\$16,000）時收到 Discord / Slack 推播通知，可再新增 Secret `WEBHOOK_URL`。

### 步驟 4：手動測試一次
1. 進入 GitHub Repository → **Actions** → **Daily Fukuoka Price Update**
2. 點擊 **Run workflow**，即可立即測試抓取最新價格並自動推送更新。
3. 之後系統會於 **每日台北時間 09:00（`01:00 UTC`）** 自動執行；若遇到網路或 API 異常，腳本會**保留原本 `data/prices.json`** 並將原因記錄於 `data/update.log`。

## 節省 API 額度設計
- 在 `config/search-windows.json` 中預設 `hotel.refreshIntervalDays: 2`（機票每日更新、飯店每 2 天重查一次），每月約使用 ~200 次查詢，可直接落於免費額度內。
- 隨時可編輯 `config/search-windows.json` 的 `windows` 陣列，增減您想追蹤的 3–5 月出發／回程日期組合。

## 本機指令測試

```bash
# 驗證 data/prices.json 格式是否正確
node scripts/update-prices.mjs --validate

# 模擬完整流程（不消耗 API 額度、不修改檔案）
node scripts/update-prices.mjs --dry-run

# 本機啟動預覽伺服器
python3 -m http.server 8080
```
