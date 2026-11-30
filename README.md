# 人声伴奏分离 · 本机 GPU 版（绿色免安装）

> **乐手无需再给 AudioJam 付费。** 基于轻量化的 `htdemucs_6s-27M-v1.0-F16.gguf`，不易爆显存，推理速度快。

把一首歌拆成 **人声 / 鼓 / 贝斯 / 吉他 / 钢琴 / 其他** 六条独立音轨，浏览器里时间轴对齐、任意开关试听、一键导出人声或伴奏。

**双击即用，不用装 Python、不用装任何东西。** 整个文件夹拷到任何一台 Windows 电脑上就能跑。音频全程只在你本机处理，不上传任何服务器。

## ⬇️ 直接下载（推荐）

不想碰 git 的，直接拿走整包：

**[stems-web-gpu.zip（91.5MB）](https://github.com/stems-lab/stem_gpu_for_bands-/releases/download/v1.0/stems-web-gpu.zip)**

下载 → 解压 → 双击 `stems-web.exe`，完事。全部 Releases 见 [Releases 页面](https://github.com/stems-lab/stem_gpu_for_bands-/releases)。

> 本仓库只放源码（`server.py` + 前端 + 说明，约 2.6MB）。推理器、模型权重和 exe 体积大，统一走 Releases 分发，不进 git 历史。


---

## 给乐手：完全免费，不订阅、不按首收费

这东西就是给玩乐器的人做的。不像 AudioJam 那类工具要订阅、按首付费、注册账号、联网才能用——这里**完全免费、开源、不要账号、不用联网、不限歌曲数量**，拖多少首进来就分多少首，全在你自己机器上跑，没有任何收费墙。

拿它能干的事：

- **消人声跟唱 / 练和声**：导出干净伴奏当 backing track，想唱就唱。
- **消掉某件乐器自己顶上**：关掉吉他轨自己弹吉他、关掉贝斯轨自己弹贝斯，其余声部照常走——等于一支不会累、不嫌你错的排练乐队。
- **单轨独奏扒谱 / 练耳**：把鼓、贝斯、吉他单独拎出来听，扒谱、分析编配都更省事。
- **导出分轨做翻唱 /  remix**：勾好想要的轨，一键导出 WAV，直接拖进 DAW 接着做。

> 说句实话：目前吉他是**一条轨**（节奏和主音混在一起）。把**节奏吉他 / 主音吉他**拆成两条独立轨还在攻关，暂时没做到。人声 / 鼓 / 贝斯 / 钢琴 / 其余这五类是稳定的。

---

## 快速开始

1. 把整个文件夹解压 / 拷贝到任意位置（路径有没有中文都行）。
2. 双击 **`stems-web.exe`**（或 `启动.bat`）。
3. 会弹出一个黑色命令行窗口，**别关它**——它就是服务本体，关了网页就断了。浏览器会自动打开页面。
4. 把一首歌拖进网页（支持 WAV / MP3 / FLAC / M4A 等，浏览器会自动解码成 44.1kHz 立体声）。
5. 等几秒，六条音轨 + 原曲就出来了。点轨道按钮开关试听，勾好之后点「导出」下载人声 / 乐器 WAV。

> 第一次跑某首歌时，如果文件夹放在中文路径下，程序会把模型自动缓存到 `C:\stems-web-gpu\`（只拷一次，之后复用）。这是为了绕开底层推理器对中文路径的兼容问题，属正常现象。

---

## 系统要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11，64 位 |
| 显卡 | 有支持 Vulkan 的独显 / 核显就用 GPU 加速；没有自动落 CPU，照样能跑 |
| 内存 | 建议 8GB 以上 |
| 磁盘 | 解压后约 150MB |
| 依赖 | **无**。Python、运行库、模型全部随包附带 |

实测性能（i7-12700H + RTX 3060 Laptop，15 秒音频）：

- **GPU（Vulkan）**：约 3～4 秒出全部六轨
- **CPU（16 线程）**：约 10 秒

---

## 它是怎么工作的

```
浏览器页面（static/）
   │  拖入音频 → 解码成 44.1kHz 立体声 WAV → 本机 HTTP 上传
   ▼
stems-web.exe（本地服务，server.py 冻结而成）
   │  先做 M/S 声道均衡 → 调一次推理器整段跑完
   ▼
bin/stems-split.exe（ggml 推理引擎）+ models/*.gguf（htdemucs_6s 权重）
   │  输出六条 WAV
   ▼
浏览器拿到七条音轨（原曲 + 六轨），采样级时间轴对齐，任意开关实时混音试听
```

- 推理是**整段一次跑完**，不是切片伪实时，结果干净、无接缝。
- 前端用原曲当始终播放的时钟，各轨偏差超过 80ms 自动纠正，保证对齐。
- 导出在本地用 numpy（或纯 Python 回退）按你勾选的轨道和增益混音。

---

## 文件夹结构

```
stems-web-gpu/
├─ stems-web.exe        ← 双击这个（本地服务，已冻结，免 Python）
├─ 启动.bat             ← 或者双击这个
├─ server.py            ← 服务源码（想自己改 / 重新打包时用）
├─ README.md
├─ bin/                 ← 推理器 stems-split.exe + ggml 运行库（含 Vulkan）
├─ models/              ← htdemucs_6s GGUF 权重（约 71MB）
├─ static/              ← 网页前端（index.html / style.css / app.js）
├─ sample/test.wav      ← 15 秒示例音频，拿来试手
├─ licenses/            ← 第三方许可证
└─ 导出/                ← 你导出的 WAV 落在这里（运行后自动生成）
```

---

## 常见问题

**Q：黑窗口能关吗？**
不能。它是服务本体，关了网页就连不上了。用完直接关窗口即可停止服务。

**Q：端口被占用怎么办？**
默认 17311，被占用会自动往后找（17312、17313……最多试 10 个），看黑窗口里打印的实际地址。

**Q：没有独显能用吗？**
能。检测不到 Vulkan 就自动用 CPU，只是慢一些（15 秒音频约 10 秒）。

**Q：能在手机 / Mac / 平板上用吗？**
这个绿色包是 Windows 专用。想要「任何设备打开链接就用、零安装」，用配套的**纯网页版**（ONNX Runtime Web + WASM，模型从 Hugging Face CDN 拉取，首次约 136MB 之后走缓存）——代价是纯 CPU 推理较慢（15 秒音频约 90 秒）。两者互补：本机追求速度用这个 GPU 包，跨设备图方便用网页版。

**Q：杀毒软件报毒？**
PyInstaller 冻结的单文件 exe 偶尔会被启发式误报，属已知现象。介意的话可以用 `server.py` 源码自行重新打包（见下）。

---

## 上传到 GitHub

包内最大单文件是模型权重（约 71MB），低于 GitHub 单文件 100MB 上限，可以直接进仓库。更推荐的做法：

- 仓库里放源码 + 前端 + 说明，**把整个包打成 zip 挂到 Releases**，用户下载解压即用。
- `bin/`、`models/` 这类大二进制如果不想进 git 历史，可用 Git LFS，或只在 Release 里分发。

### 自己重新打包 exe（可选）

```bat
pip install pyinstaller
pyinstaller --onefile --console --name stems-web --add-data "static;static" server.py
```

产物在 `dist/stems-web.exe`，拷回包根目录即可。`bin/`、`models/` 保持随包附带，不打进 exe。

---

## 许可证

- 推理引擎 stems.cpp 及 ggml：MIT（见 `licenses/`）
- cpp-httplib：MIT
- yyjson：MIT
- 模型权重 htdemucs_6s：遵循其原始发布许可（见 `licenses/THIRD_PARTY_NOTICES.md`）

详见 `licenses/` 目录。