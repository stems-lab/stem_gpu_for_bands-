#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
人声伴奏分离 · 本机 GPU 版 · 便携服务

双击 stems-web.exe（或 python server.py）→ 自动开浏览器 → 拖歌 → 分离 → 混音导出。
推理走随包附带的 stems-split.exe（ggml / GGUF），有 Vulkan 显卡用 GPU，没有落 CPU。

便携化要点：
  * 所有资源相对 exe 所在目录（bin/ models/ static/），整个文件夹随便搬。
  * stems-split.exe 按 ANSI 读命令行路径，中文/日文目录会打不开文件 ——
    因此工作目录与模型缓存自动落到纯 ASCII 位置（包目录是 ASCII 就直接用，
    否则退到 系统盘:\\stems-web-gpu，再退到 ASCII 的 TEMP）。
  * 端口被占用时自动往后找（17311→17320）。
  * 冻结成 exe 后静态页面从打包资源里读。
"""
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FROZEN = getattr(sys, "frozen", False)
HERE = os.path.dirname(os.path.abspath(sys.executable if FROZEN else __file__))
BUNDLE = getattr(sys, "_MEIPASS", HERE)

STATIC = os.path.join(HERE, "static")
if not os.path.isdir(STATIC):
    STATIC = os.path.join(BUNDLE, "static")
EXPORT_DIR = os.path.join(HERE, "导出")
os.makedirs(EXPORT_DIR, exist_ok=True)

STEMS_DIR = HERE
SPLIT_EXE = os.path.join(STEMS_DIR, "bin", "stems-split.exe")
MODEL_SRC = os.path.join(STEMS_DIR, "models", "htdemucs_6s-27M-v1.0-F16.gguf")
DEVICE = "gpu" if os.path.isfile(os.path.join(STEMS_DIR, "bin", "stems-ggml-vulkan.dll")) else "cpu"
THREADS = os.environ.get("STEMS_THREADS", str(min(16, os.cpu_count() or 8)))
WEB_PORT = int(os.environ.get("WEB_PORT", "17311"))


def _is_ascii(s):
    try:
        s.encode("ascii")
        return True
    except Exception:
        return False


def _pick_ascii_base():
    """给推理器找一个纯 ASCII 的可写目录（exe 按 ANSI 读路径）。"""
    candidates = []
    if _is_ascii(HERE):
        candidates.append(HERE)
    candidates.append(os.path.join(os.environ.get("SystemDrive", "C:"), os.sep, "stems-web-gpu"))
    tmp = os.environ.get("TEMP", "")
    if tmp and _is_ascii(tmp):
        candidates.append(os.path.join(tmp, "stems-web-gpu"))
    for base in candidates:
        try:
            os.makedirs(base, exist_ok=True)
            probe = os.path.join(base, ".write_test")
            with open(probe, "w") as f:
                f.write("ok")
            os.remove(probe)
            return base
        except Exception:
            continue
    raise RuntimeError("找不到可写的 ASCII 工作目录")


ASCII_BASE = _pick_ascii_base()
WORK_ROOT = os.path.join(ASCII_BASE, "_work")

# 模型路径也必须是 ASCII：包目录非 ASCII 时把模型缓存到 ASCII_BASE（只拷一次）
if _is_ascii(MODEL_SRC):
    MODEL = MODEL_SRC
else:
    MODEL = os.path.join(ASCII_BASE, "htdemucs_6s-27M-v1.0-F16.gguf")
    if not os.path.isfile(MODEL) or os.path.getsize(MODEL) != os.path.getsize(MODEL_SRC):
        shutil.copyfile(MODEL_SRC, MODEL)

TRACKS = [
    ("vocals", "人声"), ("drums", "鼓"), ("bass", "贝斯"),
    ("guitar", "吉他"), ("piano", "钢琴"), ("other", "其他"),
]
LABEL = dict(TRACKS)

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wav": "audio/wav",
    ".json": "application/json; charset=utf-8",
}

JOBS = {}
JOB_LOCK = threading.Lock()
SPLIT_LOCK = threading.Lock()          # 一次只跑一个推理


# ------------------------------------------------------------------ 推理作业
def _split_worker(job_id, src_wav, out_dir, log_path):
    cmd = [SPLIT_EXE, "--model", MODEL, "--input", src_wav, "--out", out_dir,
           "--device", DEVICE, "--threads", str(THREADS)]
    t0 = time.time()
    with open(log_path, "wb") as logf:
        proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT)
        code = proc.wait()
    el = time.time() - t0
    tracks = []
    err = None
    if code != 0:
        err = "stems-split 退出码 %d" % code
        try:
            with open(log_path, "rb") as f:
                tail = f.read()[-800:].decode("utf-8", "replace")
            err += "：" + tail.strip()
        except Exception:
            pass
    else:
        # 原曲也留在 out 目录：前端拿它当时间轴基准（同时也能 A/B 对听）
        try:
            shutil.copyfile(src_wav, os.path.join(out_dir, "original.wav"))
            tracks.append(_track_info(job_id, "original", "原曲", os.path.join(out_dir, "original.wav")))
        except Exception:
            pass
        for name, label in TRACKS:
            p = os.path.join(out_dir, name + ".wav")
            if not os.path.isfile(p):
                err = err or ("缺少输出轨 %s" % name)
                continue
            tracks.append(_track_info(job_id, name, label, p))
    with JOB_LOCK:
        j = JOBS.get(job_id)
        if j is not None:
            j.update({"status": "done" if not err else "error", "error": err,
                      "tracks": tracks, "elapsed": round(el, 2), "finished": time.time()})


def _track_info(job_id, name, label, path):
    try:
        with wave.open(path, "rb") as w:
            n, sr = w.getnframes(), w.getframerate()
    except Exception:
        n, sr = 0, 44100
    return {
        "name": name, "label": label,
        "url": "/stems/%s/%s.wav" % (job_id, name),
        "seconds": round(n / float(sr or 44100), 2),
        "bytes": os.path.getsize(path),
    }


# ------------------------------------------------------------------ 混音导出
def _mix(job_dir, selections, out_path):
    """selections: [(stem, gain)]，把这几轨按增益相加写成 WAV。"""
    readers = []
    params = None
    for stem, gain in selections:
        p = os.path.join(job_dir, stem + ".wav")
        if not os.path.isfile(p):
            continue
        w = wave.open(p, "rb")
        if params is None:
            params = w.getparams()
        readers.append((w, float(gain)))
    if not readers:
        raise RuntimeError("没有可混合的轨道")

    nch, sw, sr, nframes = params.nchannels, params.sampwidth, params.framerate, params.nframes
    out = wave.open(out_path, "wb")
    out.setnchannels(nch)
    out.setsampwidth(sw)
    out.setframerate(sr)

    try:
        import numpy as np
        have_np = True
    except Exception:
        have_np = False

    block = 1 << 16
    done = 0
    while done < nframes:
        m = min(block, nframes - done)
        if have_np:
            acc = None
            for r, gain in readers:
                a = np.frombuffer(r.readframes(m), dtype=np.int16).astype(np.float32) * gain
                acc = a if acc is None else acc + a
            acc = np.clip(acc, -32768, 32767).astype(np.int16)
            out.writeframes(acc.tobytes())
        else:
            import array
            acc = array.array("i", bytes(4 * m * nch))
            for r, gain in readers:
                buf = r.readframes(m)
                if not buf:
                    continue
                a = array.array("h")
                a.frombytes(buf)
                for i, v in enumerate(a):
                    acc[i] += int(v * gain)
            o = array.array("h", bytes(2 * m * nch))
            for i, v in enumerate(acc):
                o[i] = 32767 if v > 32767 else (-32768 if v < -32768 else v)
            out.writeframes(o.tobytes())
        done += m
    for r, _ in readers:
        r.close()
    out.close()
    return {"seconds": round(nframes / float(sr), 2), "bytes": os.path.getsize(out_path)}


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "StemWebUI/3.0"

    def _send(self, code, body=b"", ctype="application/json; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n > 0 else b""

    def log_message(self, fmt, *args):
        if os.environ.get("STEMS_WEB_QUIET") != "1":
            sys.stderr.write("[web] %s\n" % (fmt % args))

    # ---------------- GET ----------------
    def do_GET(self):
        path = self.path.split("?")[0]
        try:
            if path.startswith("/api/job/"):
                return self._job_status(path[len("/api/job/"):])
            if path.startswith("/stems/"):
                return self._serve_stem(path)
            if path.startswith("/files/"):
                return self._serve_file(path, EXPORT_DIR)
            return self._serve_static(path)
        except Exception as e:
            self._json(500, {"error": "%s: %s" % (type(e).__name__, e)})

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            if path == "/api/split":
                return self._split()
            if path == "/api/export":
                return self._export()
            self._json(404, {"error": "not found"})
        except Exception as e:
            self._json(500, {"error": "%s: %s" % (type(e).__name__, e)})

    # ---------------- 静态 ----------------
    def _serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        fp = os.path.normpath(os.path.join(STATIC, path.lstrip("/")))
        if not fp.startswith(STATIC) or not os.path.isfile(fp):
            return self._send(404, "not found: " + path, "text/plain; charset=utf-8")
        with open(fp, "rb") as f:
            self._send(200, f.read(), MIME.get(os.path.splitext(fp)[1].lower(), "application/octet-stream"))

    def _serve_file(self, path, root):
        rel = urllib.parse.unquote(path[len("/files/"):])
        fp = os.path.normpath(os.path.join(root, rel))
        if not fp.startswith(root) or not os.path.isfile(fp):
            return self._send(404, "no such file", "text/plain; charset=utf-8")
        with open(fp, "rb") as f:
            data = f.read()
        self._send(200, data, MIME.get(os.path.splitext(fp)[1].lower(), "application/octet-stream"),
                   {"Content-Disposition": "attachment; filename*=UTF-8''%s" % urllib.parse.quote(os.path.basename(fp))})

    def _serve_stem(self, path):
        parts = path.strip("/").split("/")          # stems/<job>/<file>
        if len(parts) != 3:
            return self._send(404, "bad path", "text/plain; charset=utf-8")
        job, fn = parts[1], parts[2]
        if not job.startswith("job_") or not job[4:].isdigit() or "/" in fn or "\\" in fn:
            return self._send(403, "forbidden", "text/plain; charset=utf-8")
        root = os.path.join(WORK_ROOT, job, "out")
        fp = os.path.normpath(os.path.join(root, fn))
        if not fp.startswith(root) or not os.path.isfile(fp):
            return self._send(404, "no such stem", "text/plain; charset=utf-8")
        size = os.path.getsize(fp)
        rng = self.headers.get("Range")
        if rng and rng.startswith("bytes="):
            try:
                s, e = rng[6:].split("-")
                start = int(s) if s else 0
                end = int(e) if e else size - 1
                end = min(end, size - 1)
                start = max(0, start)
            except Exception:
                start, end = 0, size - 1
            with open(fp, "rb") as f:
                f.seek(start)
                data = f.read(end - start + 1)
            self.send_response(206)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        with open(fp, "rb") as f:
            data = f.read()
        self._send(200, data, "audio/wav", {"Accept-Ranges": "bytes"})

    # ---------------- 推理 ----------------
    def _split(self):
        name = "输出"
        if "?" in self.path:
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1])
            name = qs.get("name", ["输出"])[0]
        name = "".join(c for c in name if c not in '\\/:*?"<>|').strip()[:60] or "输出"
        data = self._body()
        if len(data) < 1000:
            return self._json(400, {"error": "没收到音频数据"})
        if not os.path.isfile(SPLIT_EXE):
            return self._json(500, {"error": "找不到推理器: %s" % SPLIT_EXE})
        if not os.path.isfile(MODEL):
            return self._json(500, {"error": "找不到模型: %s" % MODEL})

        with SPLIT_LOCK:
            job_id = "job_%d" % int(time.time() * 1000)
            job_dir = os.path.join(WORK_ROOT, job_id)
            out_dir = os.path.join(job_dir, "out")
            os.makedirs(out_dir, exist_ok=True)
            src = os.path.join(job_dir, "in.wav")
            with open(src, "wb") as f:
                f.write(data)
            job = {"id": job_id, "name": name, "status": "running", "t0": time.time(),
                   "elapsed": 0, "tracks": [], "error": None, "device": DEVICE}
            with JOB_LOCK:
                JOBS[job_id] = job
            threading.Thread(target=_split_worker,
                             args=(job_id, src, out_dir, os.path.join(job_dir, "split.log")),
                             daemon=True).start()
        return self._json(200, {"job": job_id, "name": name, "device": DEVICE})

    def _job_status(self, job_id):
        with JOB_LOCK:
            j = JOBS.get(job_id)
        if not j:
            return self._json(404, {"error": "no such job"})
        return self._json(200, {
            "job": j["id"], "name": j["name"], "status": j["status"],
            "elapsed": round(time.time() - j["t0"], 1) if j["status"] == "running" else j["elapsed"],
            "tracks": j["tracks"], "error": j["error"], "device": j["device"],
        })

    # ---------------- 导出 ----------------
    def _export(self):
        body = json.loads(self._body() or b"{}")
        job_id = body.get("job")
        if not job_id or not job_id.startswith("job_") or not job_id[4:].isdigit():
            return self._json(400, {"error": "bad job"})
        job_dir = os.path.join(WORK_ROOT, job_id, "out")
        if not os.path.isdir(job_dir):
            return self._json(404, {"error": "job 已清理"})
        name = "".join(c for c in (body.get("name") or "输出") if c not in '\\/:*?"<>|')[:60] or "输出"
        on = body.get("on") or {}
        gain = body.get("gain") or {}

        vocals = [("vocals", float(gain.get("vocals", 1)))] if on.get("vocals", True) else []
        inst = [(t, float(gain.get(t, 1))) for t, _ in TRACKS if t != "vocals" and on.get(t, False)]

        res = {"job": job_id}
        try:
            if vocals:
                p = os.path.join(EXPORT_DIR, "%s_人声.wav" % name)
                res["vocals"] = "/files/" + urllib.parse.quote(os.path.basename(p))
                res["vocalsInfo"] = _mix(job_dir, vocals, p)
            if inst:
                p = os.path.join(EXPORT_DIR, "%s_乐器.wav" % name)
                res["inst"] = "/files/" + urllib.parse.quote(os.path.basename(p))
                res["instInfo"] = _mix(job_dir, inst, p)
        except Exception as e:
            return self._json(500, {"error": "混音失败: %s" % e})
        if not res.get("vocals") and not res.get("inst"):
            return self._json(400, {"error": "一轨都没勾"})
        return self._json(200, res)


def _clean_old_jobs():
    if not os.path.isdir(WORK_ROOT):
        return
    for d in os.listdir(WORK_ROOT):
        if d.startswith("job_"):
            shutil.rmtree(os.path.join(WORK_ROOT, d), ignore_errors=True)


def _bind(port):
    """端口被占就往后找，最多试 10 个。"""
    last = None
    for p in range(port, port + 10):
        try:
            srv = ThreadingHTTPServer(("127.0.0.1", p), Handler)
            srv.daemon_threads = True
            return srv, p
        except OSError as e:
            last = e
    raise last


def main():
    os.makedirs(WORK_ROOT, exist_ok=True)
    _clean_old_jobs()
    srv, port = _bind(WEB_PORT)
    url = "http://127.0.0.1:%d/" % port
    print("=" * 62)
    print(" 人声伴奏分离 · 本机 GPU 版（整段一次推理）")
    print(" 页面: %s" % url)
    print(" 推理器: %s" % SPLIT_EXE)
    print(" 模型: %s" % MODEL)
    print(" 设备: %s   线程: %s" % (DEVICE, THREADS))
    print(" 工作目录: %s" % WORK_ROOT)
    print(" 导出: %s" % EXPORT_DIR)
    print(" 这个黑窗口是服务本体，关掉它网页就断了。")
    print("=" * 62)
    try:
        if os.environ.get("STEMS_WEB_NOBROWSER") != "1":
            threading.Timer(1.0, lambda: webbrowser.open(url)).start()
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n[web] 停止")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
