# KataGo 網頁棋盤

在本機瀏覽器裡使用 KataGo 分析圍棋的網頁介面，類似 Lizzie，但更好看、功能更適合復盤與觀戰。同時也有與直播棋譜同步功能，不用受限於星陣、絕藝直播的低算力，可以用本地部署的Katago老師狂算。但網頁的美感確實還是差了點，大家可以去自行更正code把網頁設計弄好。另外，分析速度很吃CPU/GPU，用內顯的速度還是差了點，建議用獨立顯卡。

## 功能

- **即時分析**：棋盤上顯示候選手（勝率、計算量），滑鼠移上去預覽變化；左側直立勝率條與目差。
- **兩段式分析**：載入棋譜後先用快速的 b10 把整盤每手算一遍（畫出勝率曲線與對局評價），再用強的 b18 深入分析目前這一手。兩個模型的數據分開保存、不混用。
- **對局評價**：黑白分別統計一選／好手／一般／不佳／惡手比例與平均損失，可依目差或勝率判定，並列出問題手（點擊即跳轉）。
- **棋譜**：開啟／貼上／拖放 SGF（支援變化、讓子、Big5／GB 編碼）、下載 SGF、新對局（9／13／19 路、讓子）。
- **保留分析**：每盤棋連同分析自動存到 `web/data/`，重新開啟同一份 SGF 會自動恢復；「最近的棋譜」可切換。
- **棋盤樣式**：檜木（柾目）、本榧、新榧、桂木、簡約（程式產生的木紋，不需圖片）。
- **星陣直播同步**：搭配瀏覽器腳本，把在星陣網頁觀看的直播棋步同步過來，自動跟隨最新一手並分析。

## 需求

- Windows、Python 3.11 以上（只用標準函式庫）
- [KataGo v1.18.1](https://github.com/lightvector/KataGo/releases/tag/v1.18.1)（OpenCL 版，解壓到 `katago-v1.18.1-opencl/`）
- 神經網路模型（[katagotraining.org](https://katagotraining.org/networks/)）：
  - 主模型：`kata1-b18c384nbt-s9996604416-d4316597426.bin.gz`
  - 初步分析：`b10-s114.txt.gz`（或其他小模型）

## 設定

第一次執行 `啟動KataGo網頁.bat` 時，會自動把 `web/config.example.json` 複製成 `web/config.json`，然後提示你修改。也可以自己先複製一份。`config.json` 含有你電腦上的路徑，不會被 Git 追蹤。

編輯 `web/config.json`：

| 欄位 | 說明 |
|---|---|
| `katago` | `katago.exe` 的完整路徑 |
| `modelsDir` | 放模型檔的資料夾 |
| `defaultModel` | 預設的主模型 |
| `prepassModel` | 初步分析用的快速模型 |
| `searchThreads` | 各模型的搜尋執行緒數（依 `katago benchmark` 結果） |
| `port` | 網頁伺服器的連接埠（預設 8765） |

分析引擎的其他參數在 `web/analysis_web.cfg`。

## 啟動

雙擊 `啟動KataGo網頁.bat`，瀏覽器會自動開啟 <http://127.0.0.1:8765/>。關閉黑色視窗即結束（KataGo 會一併關閉）。

## 星陣直播同步

1. 在 Chrome／Edge 安裝 Tampermonkey，並在擴充功能詳細資料中開啟「允許使用者指令碼」。
2. 啟動本機伺服器後，開啟 <http://127.0.0.1:8765/golaxy-bridge.user.js> 安裝腳本。
3. 用同一個瀏覽器觀看星陣直播，本機棋盤左上角會出現直播提示，按「開啟」即可。

腳本只讀取星陣頁面本來就會收到的棋步資料，不會額外對星陣發出請求，也不會讀取或轉送登入資訊。請僅用於個人觀戰，勿用於自己正在進行的對局，也勿公開轉播同步到的內容。

## 檔案結構

```
啟動KataGo網頁.bat          啟動伺服器並開啟瀏覽器
web/server.py               本機伺服器（KataGo 分析引擎橋接、存檔、直播轉送）
web/config.example.json     設定範例（第一次執行會複製成 config.json）
web/config.json             你的路徑與模型設定（不納入版本控制）
web/analysis_web.cfg        KataGo 分析引擎設定
web/static/                 網頁（index.html、app.js、style.css）
web/static/golaxy-bridge.user.js   星陣直播同步腳本（Tampermonkey）
web/data/                   自動存檔（不納入版本控制）
```

## 授權

本專案以 [MIT License](LICENSE) 授權。KataGo 引擎與神經網路模型不包含在本專案中，請依各自的授權條款另行下載使用。
