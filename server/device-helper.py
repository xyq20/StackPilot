#!/usr/bin/env python3
"""StackPilot 设备上报助手。需要 Python 3.8 或更高版本。"""

import argparse
import base64
import csv
import datetime
import fnmatch
import getpass
import hashlib
import hmac
import http.client
import json
import os
import platform
import plistlib
import re
import shutil
import socket
import sqlite3
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
import uuid
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit


VERSION = "1.4.0"
TASK_NAME = "StackPilot Device Reporter"
MAC_LABEL = "local.stackpilot.device-reporter"
SCRIPT_NAME = "StackPilot-Device.py"
SYSTEM = platform.system()
SYSTEM_NAME = {"Darwin": "macOS"}.get(SYSTEM, SYSTEM)
APP_IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
TASK_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\Z")
MAX_SUMMARY_LENGTH = 400
PERMANENT_ERRORS = {400, 403, 404, 410, 413, 422}
LOG_BYTES = 128 * 1024
LOG_LINES = 160
LOG_REFRESH_SECONDS = 120
RUN_HISTORY_LIMIT = 20
RUN_HISTORY_BYTES = 100 * 1024
RUN_ID = re.compile(r"[a-f0-9]{32}\Z")
AUTO_LOG_DEPTH = 8
AUTO_LOG_SUFFIX = re.compile(r"\.log(?:\.\d+)?$", re.IGNORECASE)
AUTO_LOG_NAME = re.compile(r"(?:^|[._-])(?:logs?|stdout|stderr|console|trace)(?:[._-]|$)|日志", re.IGNORECASE)
AUTO_LOG_TEXT_SUFFIXES = (".txt", ".jsonl", ".ndjson", ".out", ".err")
AUTO_LOG_SKIP_DIRS = {
    ".git", ".svn", ".hg", "node_modules", "vendor", ".venv", "venv",
    "__pycache__", ".cache", ".next", ".pytest_cache", ".mypy_cache",
}
AUTO_LOG_PRIVATE_NAME = re.compile(
    r"(?:^|[._-])(?:auth|cookies?|credentials?|secrets?|tokens?|chrome[-_]?profile)(?:[._-]|$)",
    re.IGNORECASE,
)
LOG_PATTERN = re.compile(r"[^/:\\\x00-\x1f\x7f]{1,120}\Z")
LOG_SECRET = re.compile(
    r"""(?ix)
    (?:"|')?\b(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|
    (?:access|refresh)[_.-]?token|api[_.-]?key|session[_.-]?id|token|client[_.-]?secret)\b
    (?:"|')?\s*[:=]\s*
    (?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:bearer|basic)\s+[^\s,;]+|[^\s,;]+)
    """
)
LOG_AUTH = re.compile(r"(?i)\b(?:bearer|basic)\s+[A-Za-z0-9+/_=.-]{12,}")
LOG_COOKIE = re.compile(r"""(?i)(?:"|')?\b(?:set-cookie|cookie)\b(?:"|')?\s*[:=].*$""")
LOG_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


class ReporterError(Exception):
    pass


class Rejected(ReporterError):
    def __init__(self, status, message):
        super().__init__(f"HTTP {status} · {message}")
        self.status = status


def state_folder():
    override = os.environ.get("STACKPILOT_DEVICE_HOME")
    if override:
        return Path(override).expanduser().resolve()
    if SYSTEM == "Darwin":
        return Path.home() / "Library/Application Support/StackPilot Device"
    if SYSTEM == "Windows":
        local = os.environ.get("LOCALAPPDATA")
        return (Path(local) if local else Path.home() / "AppData/Local") / "StackPilot Device"
    xdg = os.environ.get("XDG_STATE_HOME")
    return (Path(xdg) if xdg else Path.home() / ".local/state") / "stackpilot-device"


def timestamp():
    return time.time_ns() // 1_000_000


@contextmanager
def use_database():
    folder = state_folder()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    # The enclosing directory protects SQLite and its journal on POSIX systems.
    db_path = folder / "device.sqlite"
    handle = os.open(db_path, os.O_CREAT | os.O_WRONLY, 0o600)
    os.close(handle)
    db = sqlite3.connect(db_path, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        with db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY, value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS outgoing (
                    device_id TEXT NOT NULL, app_id TEXT NOT NULL,
                    task_key TEXT NOT NULL, event_id TEXT NOT NULL,
                    payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                    next_at INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY (device_id, app_id, task_key, event_id)
                );
                CREATE INDEX IF NOT EXISTS outgoing_retry ON outgoing(device_id,next_at);
                CREATE TABLE IF NOT EXISTS log_watches (
                    device_id TEXT NOT NULL, app_id TEXT NOT NULL,
                    folder TEXT NOT NULL, pattern TEXT NOT NULL,
                    PRIMARY KEY (device_id, app_id)
                );
            """)
            yield db
    finally:
        db.close()


def get_setting(key, default=None):
    with use_database() as db:
        entry = db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return json.loads(entry["value"]) if entry else default


def set_settings(**settings):
    with use_database() as db:
        db.executemany(
            "INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)",
            [(key, json.dumps(value, ensure_ascii=False)) for key, value in settings.items()],
        )


def read_code(code):
    if len(code) > 4096 or not code.startswith("SP1."):
        raise ReporterError("配对码无效，请完整复制以 SP1. 开头的配对码。")
    try:
        encoded = code[4:]
        data = json.loads(base64.b64decode(encoded + "=" * (-len(encoded) % 4), altchars=b"-_", validate=True))
        if not isinstance(data, dict):
            raise ValueError
        address = urlsplit(data["url"])
        if (
            address.scheme != "https" or not address.hostname or not address.port
            or address.username is not None or address.password is not None
            or address.path not in ("", "/") or address.query or address.fragment
        ):
            raise ValueError
        if not re.fullmatch(r"[0-9a-f]{64}", data["fingerprint"], flags=re.IGNORECASE):
            raise ValueError
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", data["token"]):
            raise ValueError
    except (KeyError, TypeError, ValueError) as error:
        raise ReporterError("无法解析配对码，请在工作台重新生成。") from error
    return {"url": data["url"], "fingerprint": data["fingerprint"].lower(), "token": data["token"]}


def post(config, pathname, payload, credential=None):
    address = urlsplit(config["url"])
    # A device pins the specific self-signed certificate from its pairing code.
    # Make the TLS connection and check the pin before sending any HTTP data.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    connection = http.client.HTTPSConnection(address.hostname, address.port, timeout=5, context=context)
    try:
        connection.connect()
        cert = connection.sock.getpeercert(binary_form=True)
        fingerprint = hashlib.sha256(cert).hexdigest()
        if not hmac.compare_digest(fingerprint, config["fingerprint"]):
            raise ReporterError("上报服务的证书已变化，请在工作台核实服务并重新配对。")
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if credential:
            headers["Authorization"] = "Bearer " + credential
        connection.request("POST", pathname, json.dumps(payload, ensure_ascii=False).encode("utf-8"), headers)
        response = connection.getresponse()
        raw = response.read(262_145)
        if len(raw) > 262_144:
            raise ReporterError("上报服务返回的数据超出限制。")
        try:
            data = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            data = None
        if not 200 <= response.status < 300:
            reason = (data.get("error") or data.get("message")) if isinstance(data, dict) else None
            raise Rejected(response.status, reason if isinstance(reason, str) else "上报服务拒绝请求")
        if not isinstance(data, dict):
            raise ReporterError("上报服务返回了无法识别的数据。")
        return data
    except (OSError, http.client.HTTPException) as error:
        raise ReporterError(f"无法连接上报服务 {config['url']} · {error}") from error
    finally:
        connection.close()


def paired_config():
    config = get_setting("config")
    if not config:
        raise ReporterError("这台电脑尚未配对。请先运行助手的 pair 命令。")
    return config


def sync(config):
    result = post(config, "/v1/sync", {"version": VERSION}, config["credential"])
    if result.get("deviceId") != config["deviceId"] or not isinstance(result.get("links"), list):
        raise ReporterError("收到的设备绑定信息无效。")
    set_settings(links=result["links"], synced_at=timestamp(), connection_error="")
    return result


def pair():
    previous = get_setting("config")
    if previous and input("这台电脑已配对。更换配对后，旧设备凭据会被替换。继续？[y/N] ").lower() != "y":
        return
    print("请在 StackPilot 的「接入管理 → 添加设备」生成一次性配对码。")
    code = getpass.getpass("粘贴配对码：") if sys.stdin.isatty() else sys.stdin.readline()
    config = read_code(code.strip())
    hostname = socket.gethostname()[:60]
    name = input(f"设备名称 [{hostname}]：").strip() or hostname
    if len(name.encode("utf-16-le")) // 2 > 80:
        raise ReporterError("设备名称最多 80 个字符。")
    token = config.pop("token")
    result = post(config, "/v1/pair", {
        "token": token, "name": name, "platform": SYSTEM_NAME, "version": VERSION,
    })
    if not all(isinstance(result.get(key), str) and result[key] for key in ("deviceId", "credential")):
        raise ReporterError("上报服务没有返回设备凭据。")
    config.update(deviceId=result["deviceId"], credential=result["credential"], name=name)
    set_settings(config=config, links=[], connection_error="", synced_at=None)
    print("配对成功。回到工作台选择这台设备并关联项目。")
    try:
        sync(config)
    except ReporterError as error:
        set_settings(connection_error=str(error))
        print(f"首次同步未完成 · {error}")
    if SYSTEM in ("Darwin", "Windows") and interactive_answer("安装助手并在登录时自动启动？[y/N] ") == "y":
        install()


def interactive_answer(prompt):
    try:
        return input(prompt).strip().lower()
    except EOFError:
        return ""


def enqueue(config, payload):
    key = (config["deviceId"], payload["appId"], payload["taskKey"], payload["eventId"])
    with use_database() as db:
        db.execute(
            "INSERT OR IGNORE INTO outgoing(device_id,app_id,task_key,event_id,payload,next_at) VALUES(?,?,?,?,?,0)",
            (*key, json.dumps(payload, ensure_ascii=False)),
        )
    return key


def flush(config, key=None):
    where_event = "WHERE device_id=? AND app_id=? AND task_key=? AND event_id=?"
    with use_database() as db:
        if key:
            rows = db.execute("SELECT * FROM outgoing " + where_event, key).fetchall()
        else:
            rows = db.execute(
                "SELECT * FROM outgoing WHERE device_id=? AND next_at<=? ORDER BY next_at,rowid LIMIT 25",
                (config["deviceId"], timestamp()),
            ).fetchall()
    sent = 0
    for row in rows:
        row_key = tuple(row[field] for field in ("device_id", "app_id", "task_key", "event_id"))
        try:
            result = post(config, "/v1/runs", json.loads(row["payload"]), config["credential"])
            if not isinstance(result.get("id"), str):
                raise ReporterError("接收端未确认保存结果。")
        except ReporterError as error:
            permanent = isinstance(error, Rejected) and error.status in PERMANENT_ERRORS
            delay = 600 if permanent else min(300, 10 * 2 ** min(row["attempts"], 5))
            with use_database() as db:
                db.execute(
                    "UPDATE outgoing SET attempts=attempts+1,next_at=?,error=? " + where_event,
                    (timestamp() + delay * 1000, str(error)[:500], *row_key),
                )
            if not permanent or key:
                raise
            continue
        with use_database() as db:
            db.execute("DELETE FROM outgoing " + where_event, row_key)
        sent += 1
    return sent


def queue_result(app_id, task_key, status, duration, finished_at, message, event_id=None):
    config = paired_config()
    if not APP_IDENTIFIER.fullmatch(app_id):
        raise ReporterError("项目 ID 格式无效。")
    if not TASK_IDENTIFIER.fullmatch(task_key):
        raise ReporterError("任务标识格式无效。请使用工作台显示的任务标识。")
    message_length = len(message.encode("utf-16-le")) // 2
    if not 0 <= duration <= 31_536_000_000 or not 0 < finished_at <= timestamp() + 300_000 or message_length > MAX_SUMMARY_LENGTH:
        raise ReporterError("耗时、完成时间或摘要超出上报范围。")
    event_id = event_id or str(uuid.uuid4())
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", event_id):
        raise ReporterError("事件 ID 格式无效。")
    queued = enqueue(config, {
        "appId": app_id, "taskKey": task_key, "eventId": event_id,
        "status": status, "duration": duration, "finishedAt": finished_at, "message": message,
    })
    try:
        flush(config, queued)
    except ReporterError as error:
        print(f"运行结果已保存在本机，助手会重试上报 · {error}", file=sys.stderr)
        return
    print("运行结果已上报。", file=sys.stderr)


def run_task(args):
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        raise ReporterError("请在 -- 后填写任务的原启动命令。")
    started = time.monotonic()
    try:
        code = subprocess.run(command, check=False).returncode
    except KeyboardInterrupt:
        code = 130
        message = "程序被中断"
    except OSError as error:
        code = 127 if isinstance(error, FileNotFoundError) else 126
        print(f"无法启动任务 · {error}", file=sys.stderr)
        message = "无法启动程序"
    else:
        if code < 0:
            code = 128 - code
        message = f"程序退出码 {code}" if code else ""
    try:
        queue_result(args.app_id, args.task_key, "failed" if code else "success",
                     round((time.monotonic() - started) * 1000), timestamp(), message)
    except (ReporterError, sqlite3.Error, OSError) as error:
        print(f"无法保存上报结果 · {error}", file=sys.stderr)
    return code


def status():
    config = paired_config()
    print(f"设备：{config['name']} · {config['deviceId']}")
    print(f"上报地址：{config['url']}")
    online = True
    try:
        links = sync(config)["links"]
        flush(config)
        print("连接正常，已同步项目关联。")
    except ReporterError as error:
        online = False
        links = get_setting("links", [])
        set_settings(connection_error=str(error))
        print(f"连接检查失败 · {error}")
    synced_at = get_setting("synced_at")
    if synced_at:
        last_sync = datetime.datetime.fromtimestamp(synced_at / 1000).strftime("%Y-%m-%d %H:%M:%S")
        print(f"最近同步：{last_sync}")
    with use_database() as db:
        rows = db.execute("SELECT device_id,error FROM outgoing ORDER BY rowid").fetchall()
    pending = [row["error"] for row in rows if row["device_id"] == config["deviceId"]]
    print(f"待上报结果：{len(pending)} 条")
    first_error = next((error for error in pending if error), "")
    if first_error:
        print(f"待上报原因：{first_error}")
    old = len(rows) - len(pending)
    if old:
        print(f"来自之前配对的待上报结果：{old} 条，已保留在本机。")
    if not links:
        print("尚无项目关联，请在工作台选择该设备并关联项目。")
    for link in links:
        print(f"- {link['name']} · {link['appId']}")
        for task in link.get("tasks", []):
            print(f"  - {task['title']} · {task['key']}")
    for watch in log_watches(config):
        if watch["folder"]:
            print(f"- 日志预览 · {watch['app_id']} · {watch['folder']} / {watch['pattern']}")
    return 0 if online else 1


def log_watches(config, app_id=None):
    with use_database() as db:
        if app_id:
            return db.execute(
                "SELECT * FROM log_watches WHERE device_id=? AND app_id=?",
                (config["deviceId"], app_id),
            ).fetchall()
        return db.execute(
            "SELECT * FROM log_watches WHERE device_id=? ORDER BY app_id",
            (config["deviceId"],),
        ).fetchall()


def save_log_watch(config, app_id, folder, pattern):
    with use_database() as db:
        db.execute(
            "INSERT OR REPLACE INTO log_watches(device_id,app_id,folder,pattern) VALUES(?,?,?,?)",
            (config["deviceId"], app_id, folder, pattern),
        )


def valid_log_pattern(pattern):
    parts = pattern.split("/")
    if (
        len(parts) > 2 or "**" in pattern or not parts[-1].lower().endswith(".log")
        or any(part in (".", "..") or not LOG_PATTERN.fullmatch(part) for part in parts)
    ):
        raise ReporterError("日志匹配只支持文件名或一层子目录，例如 run.log、*.log 或 */run.log。")
    return parts


def choose_project_folder(selected=None):
    if selected:
        return Path(selected).expanduser().resolve(strict=True)
    if SYSTEM != "Darwin":
        raise ReporterError("请在 --auto 后填写项目目录。")
    prompt = 'POSIX path of (choose folder with prompt "请选择要自动识别日志的项目文件夹")'
    selection = subprocess.run(["osascript", "-e", prompt], capture_output=True, text=True, check=False)
    if selection.returncode or not selection.stdout.strip():
        raise ReporterError("未选择项目目录。")
    return Path(selection.stdout.rstrip("\n")).resolve(strict=True)


def discover_project_artifacts(folder):
    latest = None
    jobs = []
    denied = False

    def record_error(error):
        nonlocal denied
        if isinstance(error, PermissionError):
            denied = True
        elif not isinstance(error, (FileNotFoundError, NotADirectoryError)):
            raise error

    for directory, subdirs, files in os.walk(folder, onerror=record_error, followlinks=False):
        directory = Path(directory)
        components = directory.relative_to(folder).parts
        subdirs[:] = [
            name for name in subdirs
            if len(components) < AUTO_LOG_DEPTH
            and name.lower() not in AUTO_LOG_SKIP_DIRS
            and not AUTO_LOG_PRIVATE_NAME.search(name)
        ]
        log_folder = any(AUTO_LOG_NAME.search(part) for part in components)
        for name in files:
            if name == "job.json" and RUN_ID.fullmatch(directory.name):
                try:
                    info = os.stat(directory / name, follow_symlinks=False)
                except (FileNotFoundError, NotADirectoryError, PermissionError) as error:
                    record_error(error)
                else:
                    if stat.S_ISREG(info.st_mode):
                        jobs.append((info.st_mtime_ns, directory / name))
            if AUTO_LOG_PRIVATE_NAME.search(name):
                continue
            if not (
                AUTO_LOG_SUFFIX.search(name)
                or (name.lower().endswith(AUTO_LOG_TEXT_SUFFIXES) and (log_folder or AUTO_LOG_NAME.search(name)))
            ):
                continue
            candidate = directory / name
            try:
                info = os.stat(candidate, follow_symlinks=False)
            except (FileNotFoundError, NotADirectoryError, PermissionError) as error:
                record_error(error)
                continue
            if stat.S_ISREG(info.st_mode) and info.st_size:
                if latest is None or (info.st_mtime_ns, candidate) > (latest[1].st_mtime_ns, latest[0]):
                    latest = candidate, info
    if latest is None and not jobs and denied:
        raise ReporterError("助手无法读取项目中的部分目录，请检查目标电脑上的目录访问权限。")
    return latest, jobs


def latest_log(folder, pattern):
    if folder.resolve(strict=True) != folder or not folder.is_dir():
        raise ReporterError("日志目录已更改，请在来源电脑重新设置。")
    if pattern == "auto":
        return discover_project_artifacts(folder)[0]
    parts = valid_log_pattern(pattern)

    def matching_paths(directory, name_pattern):
        # A literal name can be looked up directly even if a run directory
        # contains thousands of unrelated screenshots and artifacts.
        if not any(marker in name_pattern for marker in "*?["):
            yield directory / name_pattern
            return
        with os.scandir(directory) as entries:
            for entry in entries:
                if fnmatch.fnmatchcase(entry.name, name_pattern):
                    yield Path(entry.path)

    folders = (
        matching_paths(folder, parts[0])
        if len(parts) == 2 else (folder,)
    )
    latest = None
    for directory in folders:
        try:
            if len(parts) == 2 and not stat.S_ISDIR(os.stat(directory, follow_symlinks=False).st_mode):
                continue
            for candidate in matching_paths(directory, parts[-1]):
                try:
                    info = os.stat(candidate, follow_symlinks=False)
                except (FileNotFoundError, PermissionError):
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                if latest is None or (info.st_mtime_ns, candidate) > (latest[1].st_mtime_ns, latest[0]):
                    latest = candidate, info
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            if directory == folder:
                raise
    return latest


def clean_log_text(value, limit):
    if not isinstance(value, str):
        return ""
    value = LOG_COOKIE.sub("Cookie=[已隐去]", value)
    value = LOG_AUTH.sub("[已隐去]", LOG_SECRET.sub("[已隐去]", value))
    return LOG_CONTROL.sub("", value).encode("utf-16-le")[:limit * 2].decode("utf-16-le", errors="ignore")


def read_log_tail(folder, file, expected, byte_limit=LOG_BYTES, line_limit=LOG_LINES):
    if file.resolve(strict=True) != file:
        raise ReporterError("日志文件已更改，等待下次同步。")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    with os.fdopen(os.open(file, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or (info.st_dev, info.st_ino) != (expected.st_dev, expected.st_ino):
            raise ReporterError("日志文件已更改，等待下次同步。")
        offset = max(0, info.st_size - byte_limit)
        stream.seek(offset)
        raw = stream.read(byte_limit)
    if offset and b"\n" in raw:
        raw = raw.split(b"\n", 1)[1]
    def safe_label(part):
        label = "".join(
            "_" if char in ":\\" or unicodedata.category(char).startswith("C") else char
            for char in part
        ).strip() or "_"
        return label.encode("utf-16-le")[:236].decode("utf-16-le", errors="ignore")

    source = "/".join(safe_label(part) for part in file.relative_to(folder).parts[-2:])
    lines = []
    remaining = byte_limit
    for raw_line in reversed(raw.decode("utf-8", errors="replace").splitlines()[-line_limit:]):
        line = clean_log_text(raw_line, 1000)
        remaining -= len(json.dumps(line, ensure_ascii=False).encode("utf-8")) + 2
        if remaining < 0:
            break
        lines.append(line)
    return source, max(1, info.st_mtime_ns // 1_000_000), list(reversed(lines))


def read_run_artifact(project, path, limit):
    try:
        if project not in path.parents or path.resolve(strict=True) != path:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        flags |= getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            raw = stream.read(limit + 1)
        return json.loads(raw) if len(raw) <= limit else None
    except (OSError, ValueError):
        return None


def run_history(project, job_paths):
    def array(value):
        return value if isinstance(value, list) else []

    def fields(data, limits):
        return {key: clean_log_text(data.get(key), size) for key, size in limits.items()}

    def count(value):
        return value if type(value) is int and 0 <= value <= 1_000_000 else None

    records = []
    known_ids = set()
    for _, path in sorted(job_paths, reverse=True):
        job = read_run_artifact(project, path, 32 * 1024)
        if not isinstance(job, dict) or job.get("id") != path.parent.name or job["id"] in known_ids:
            continue
        platforms = [name for name in array(job.get("platforms"))[:20] if isinstance(name, str)]
        if not platforms or not isinstance(job.get("created_at"), str) or len(job["created_at"]) > 50:
            continue
        try:
            created = datetime.datetime.fromisoformat(job["created_at"].replace("Z", "+00:00"))
        except ValueError:
            continue
        if created.tzinfo is None:
            continue
        known_ids.add(job["id"])
        records.append((created, job, path, platforms))
        if len(records) >= RUN_HISTORY_LIMIT * 2:
            break

    history = []
    used = 0
    for _, job, path, platforms in sorted(records, key=lambda entry: entry[0], reverse=True)[:RUN_HISTORY_LIMIT]:
        receipt = read_run_artifact(project, path.with_name("result.json"), 32 * 1024)
        receipt = receipt if isinstance(receipt, dict) else {}
        status = job.get("status")
        if status in ("running", "waiting_review", "stopping") and type(receipt.get("exit_code")) is int:
            status = "stopped" if receipt.get("cancelled") or job.get("stop_requested") else (
                "completed" if receipt["exit_code"] == 0 else "failed"
            )
        output = None
        if isinstance(job.get("output_dir"), str):
            try:
                output = Path(job["output_dir"]).resolve(strict=True)
            except (OSError, RuntimeError, ValueError):
                pass
        receipts = read_run_artifact(project, output / "all-platform-result.json", 512 * 1024) if output else None
        report = read_run_artifact(project, output / "model-judgments.json", 1024 * 1024) if output else None
        report = report if isinstance(report, dict) else {}
        stages = {row["platform"]: row for row in array(receipts)
                  if isinstance(row, dict) and isinstance(row.get("platform"), str)}
        source_decisions = array(report.get("decisions"))
        decisions = []
        for row in source_decisions[:12]:
            if not isinstance(row, dict):
                continue
            decision = fields(row, {
                "platform_id": 48, "field_label": 100, "excel_value": 140, "reason": 640,
                "status": 48, "readback_status": 48, "model": 100, "treatment_reason": 240,
            })
            for name in ("selected_labels", "readback_values"):
                decision[name] = [clean_log_text(value, 100) for value in array(row.get(name))[:8]
                                  if isinstance(value, str)]
            decisions.append(decision)
        summary = report.get("summary")
        summary = summary if isinstance(summary, dict) else {}
        run = {
            **fields(job, {"id": 32, "style_code": 80, "title": 240, "created_at": 50, "mode": 40}),
            "finished_at": clean_log_text(receipt.get("finished_at") or job.get("finished_at"), 50),
            "status": clean_log_text(status, 48),
            "stages": [{
                "platform": clean_log_text(name, 48),
                "status": clean_log_text(stages.get(name, {}).get("status"), 48)
                          or ("success" if status == "completed" else ""),
                "error": clean_log_text(stages.get(name, {}).get("error"), 300),
            } for name in platforms],
            "model": {
                **{key: count(summary.get(key)) for key in (
                    "api_call_count", "adopted_count", "review_count", "unavailable_count", "rejected_count",
                )},
                **fields(summary, {"stop_reason": 420, "not_called_reason": 420}),
                "decisions": decisions,
                "decision_count": len(source_decisions),
            },
            "lines": [],
        }
        log = path.with_name("run.log")
        try:
            if stat.S_ISREG((info := os.stat(log, follow_symlinks=False)).st_mode):
                run["lines"] = read_log_tail(project, log, info, 4096, 50)[2]
        except (OSError, ReporterError):
            pass
        size = len(json.dumps(run, ensure_ascii=False).encode("utf-8"))
        while used + size > RUN_HISTORY_BYTES and (run["lines"] or decisions):
            if run["lines"]:
                run["lines"] = []
            else:
                decisions.pop()
            size = len(json.dumps(run, ensure_ascii=False).encode("utf-8"))
        if used + size > RUN_HISTORY_BYTES:
            break
        history.append(run)
        used += size
    return history


def log_snapshot(watch):
    payload = {"appId": watch["app_id"], "source": "", "modifiedAt": None, "lines": []}
    if not watch["folder"]:
        return {**payload, "error": "来源电脑已停用日志预览。"}
    folder = Path(watch["folder"])
    try:
        if watch["pattern"] == "auto" and folder.resolve(strict=True) == folder:
            latest, jobs = discover_project_artifacts(folder)
            if jobs:
                payload["history"] = run_history(folder, jobs)
        else:
            latest = latest_log(folder, watch["pattern"])
        if latest is None:
            if payload.get("history"):
                return payload
            detail = "项目目录还未发现可预览的日志，助手会继续检测。" if watch["pattern"] == "auto" else "日志目录里还没有匹配的文件。"
            return {**payload, "error": detail}
        source, modified_at, lines = read_log_tail(folder, *latest)
        return {**payload, "source": source, "modifiedAt": modified_at, "lines": lines}
    except ReporterError as error:
        return {**payload, "error": str(error)}
    except FileNotFoundError:
        return {**payload, "error": "等待日志目录或日志文件生成。"}
    except OSError:
        return {**payload, "error": "来源电脑无法读取日志，请检查目录权限。"}


def push_logs(config, synced, sent, app_id=None):
    allowed = {link["appId"] for link in synced["links"]}
    for watch in log_watches(config, app_id):
        key = watch["app_id"]
        if key not in allowed:
            continue
        payload = log_snapshot(watch)
        payload_id = (synced.get("logsRevision"), hashlib.sha256(
            json.dumps(payload, ensure_ascii=False).encode("utf-8")
        ).hexdigest())
        previous = sent.get(key)
        now = time.monotonic()
        if previous and previous[0] == payload_id and now - previous[1] < LOG_REFRESH_SECONDS:
            continue
        try:
            post(config, "/v1/logs", payload, config["credential"])
        except Rejected as error:
            if app_id or error.status == 401:
                raise
            continue
        sent[key] = (payload_id, now)
        if not watch["folder"]:
            with use_database() as db:
                db.execute("DELETE FROM log_watches WHERE device_id=? AND app_id=? AND folder=''",
                           (config["deviceId"], key))
        if app_id:
            return payload


def configure_logs(args):
    config = paired_config()
    if not APP_IDENTIFIER.fullmatch(args.app_id):
        raise ReporterError("项目 ID 格式无效，请使用工作台生成的命令。")
    if args.disable:
        save_log_watch(config, args.app_id, "", "")
    else:
        if args.auto is not None:
            folder = choose_project_folder(args.auto)
            if not folder.is_dir() or folder in (Path(folder.anchor), Path.home().resolve()):
                raise ReporterError("请选择具体的项目文件夹。")
            pattern = "auto"
        else:
            valid_log_pattern(args.pattern)
            folder = Path(args.folder).expanduser().resolve(strict=True)
            if not folder.is_dir():
                raise ReporterError("请指定日志所在的文件夹。")
            pattern = args.pattern
        save_log_watch(config, args.app_id, str(folder), pattern)
    try:
        synced = sync(config)
        if args.app_id not in {link["appId"] for link in synced["links"]}:
            print("工作台尚未将此项目关联到本设备。关联后助手会自动同步日志设置。")
            return
        snapshot = push_logs(config, synced, {}, args.app_id)
    except ReporterError as error:
        print(f"日志设置已保存，后台助手会继续同步 · {error}")
        return
    if args.disable:
        print("已停用此项目的日志预览。")
    elif snapshot and snapshot.get("error"):
        print(f"日志设置已保存 · {snapshot['error']}")
    else:
        print("日志预览已接入，请在工作台打开「查看日志」。")


def daemon():
    sent = {}
    while True:
        config = paired_config()
        try:
            synced = sync(config)
        except ReporterError as error:
            set_settings(connection_error=str(error))
        else:
            try:
                flush(config)
            except ReporterError as error:
                set_settings(connection_error=str(error))
            try:
                push_logs(config, synced, sent)
            except (ReporterError, OSError, sqlite3.Error) as error:
                set_settings(connection_error=str(error))
        time.sleep(30)


def installed_script():
    return state_folder() / SCRIPT_NAME


def mac_service(script, start):
    agent = Path.home() / "Library/LaunchAgents" / (MAC_LABEL + ".plist")
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{MAC_LABEL}"], capture_output=True, check=False)
    if not start:
        agent.unlink(missing_ok=True)
        return
    agent.parent.mkdir(parents=True, exist_ok=True)
    contents = {
        "Label": MAC_LABEL,
        "ProgramArguments": [sys.executable, str(script), "daemon"],
        "EnvironmentVariables": {"STACKPILOT_DEVICE_HOME": str(state_folder())},
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
    }
    with agent.open("wb") as file:
        plistlib.dump(contents, file)
    subprocess.run(["launchctl", "bootstrap", domain, str(agent)], check=True)


def windows_task_definition(script, sid):
    task = ET.Element("Task", {"version": "1.2", "xmlns": "http://schemas.microsoft.com/windows/2004/02/mit/task"})
    trigger = ET.SubElement(ET.SubElement(task, "Triggers"), "LogonTrigger")
    ET.SubElement(trigger, "UserId").text = sid
    principal = ET.SubElement(ET.SubElement(task, "Principals"), "Principal", {"id": "CurrentUser"})
    ET.SubElement(principal, "UserId").text = sid
    ET.SubElement(principal, "LogonType").text = "InteractiveToken"
    ET.SubElement(principal, "RunLevel").text = "LeastPrivilege"
    settings = ET.SubElement(task, "Settings")
    ET.SubElement(settings, "MultipleInstancesPolicy").text = "IgnoreNew"
    ET.SubElement(settings, "DisallowStartIfOnBatteries").text = "false"
    ET.SubElement(settings, "StopIfGoingOnBatteries").text = "false"
    ET.SubElement(settings, "ExecutionTimeLimit").text = "PT0S"
    restart = ET.SubElement(settings, "RestartOnFailure")
    ET.SubElement(restart, "Interval").text = "PT1M"
    ET.SubElement(restart, "Count").text = "3"
    command = ET.SubElement(ET.SubElement(task, "Actions", {"Context": "CurrentUser"}), "Exec")
    python = Path(sys.executable)
    pythonw = python.with_name("pythonw.exe")
    ET.SubElement(command, "Command").text = str(pythonw if pythonw.is_file() else python)
    ET.SubElement(command, "Arguments").text = subprocess.list2cmdline(
        [str(script), "--state-dir", str(state_folder()), "daemon"],
    )
    return ET.ElementTree(task)


def windows_service(script, start):
    subprocess.run(["schtasks", "/End", "/TN", TASK_NAME], capture_output=True, check=False)
    if not start:
        subprocess.run(["schtasks", "/Delete", "/TN", TASK_NAME, "/F"], check=True)
        return
    identity = subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"])
    sid = next(csv.reader(identity.decode("ascii", errors="ignore").strip().splitlines()))[-1]
    if not re.fullmatch(r"S-\d+(?:-\d+)+", sid):
        raise ReporterError("无法读取 Windows 登录用户标识。")
    with tempfile.TemporaryDirectory() as temporary:
        xml = Path(temporary) / "task.xml"
        windows_task_definition(script, sid).write(xml, encoding="utf-16", xml_declaration=True)
        subprocess.run(["schtasks", "/Create", "/TN", TASK_NAME, "/XML", str(xml), "/F"], check=True)
    subprocess.run(["schtasks", "/Run", "/TN", TASK_NAME], check=True)


def autostart(script, start):
    if SYSTEM == "Darwin":
        mac_service(script, start)
    elif SYSTEM == "Windows":
        windows_service(script, start)
    else:
        raise ReporterError("当前系统请用 daemon 命令启动助手。")


def install_script(source):
    if SYSTEM not in ("Darwin", "Windows"):
        raise ReporterError("当前系统请用 daemon 命令启动助手。")
    target = installed_script()
    if source == target:
        autostart(target, True)
    else:
        with tempfile.TemporaryDirectory(dir=state_folder()) as staging:
            previous = Path(staging) / "previous.py"
            temporary = Path(staging) / SCRIPT_NAME
            if target.is_file():
                shutil.copyfile(target, previous)
            shutil.copyfile(source, temporary)
            temporary.replace(target)
            try:
                autostart(target, True)
            except (ReporterError, OSError, subprocess.SubprocessError) as error:
                if previous.exists():
                    previous.replace(target)
                    try:
                        autostart(target, True)
                    except (ReporterError, OSError, subprocess.SubprocessError) as restore_error:
                        raise ReporterError(f"已还原原文件，启动助手失败 · {restore_error}") from error
                    raise ReporterError("更新后的助手启动失败，已恢复之前的版本。") from error
                target.unlink(missing_ok=True)
                raise
    return target


def install():
    paired_config()
    target = install_script(Path(__file__).resolve())
    print(f"已安装并启动上报助手：{target}")


def update():
    config = paired_config()
    payload = post(config, "/v1/helper", {}, config["credential"])
    version = payload.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d{1,4}\.\d{1,4}\.\d{1,4}", version):
        raise ReporterError("收到了无效的助手版本。")
    if tuple(map(int, version.split("."))) <= tuple(map(int, VERSION.split("."))):
        print(f"当前助手 {VERSION} 已是最新版本。")
        return
    try:
        content = base64.b64decode(payload["content"], validate=True)
        if not hmac.compare_digest(hashlib.sha256(content).hexdigest(), payload["sha256"]):
            raise ValueError
        compile(content, SCRIPT_NAME, "exec")
    except (KeyError, TypeError, ValueError, SyntaxError) as error:
        raise ReporterError("新版助手文件校验失败，已取消更新。") from error
    with tempfile.TemporaryDirectory(dir=state_folder()) as staging:
        temporary = Path(staging) / SCRIPT_NAME
        temporary.write_bytes(content)
        install_script(temporary)
    print(f"已更新到 {version}，助手已重新启动。")


def uninstall():
    autostart(installed_script(), False)
    print("已停用助手自动启动，设备配对和待上报结果仍保存在本机。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", help=argparse.SUPPRESS)
    commands = parser.add_subparsers(dest="action")
    commands.add_parser("pair", help="用工作台配对码接入这台电脑")
    commands.add_parser("status", help="检查连接、项目关联和待上报结果")
    commands.add_parser("install", help="启动助手并设为登录后自动运行")
    commands.add_parser("update", help="通过已配对工作台在线更新助手")
    commands.add_parser("uninstall", help="停用助手自动启动")
    commands.add_parser("daemon", help="在后台同步并补报任务结果")
    logs = commands.add_parser("logs", help="启用或停用指定项目的日志预览")
    logs.add_argument("app_id")
    source = logs.add_mutually_exclusive_group(required=True)
    source.add_argument("--folder", help="日志所在文件夹")
    source.add_argument("--auto", "--kuaimai", nargs="?", const="", help="自动识别项目日志，macOS 可打开目录选择窗口")
    source.add_argument("--disable", action="store_true", help="停用日志预览")
    logs.add_argument("--pattern", default="*/run.log", help="日志文件名匹配，默认 */run.log")
    run = commands.add_parser("run", help="执行原有命令并上报其退出结果")
    run.add_argument("app_id")
    run.add_argument("task_key")
    run.add_argument("command", nargs=argparse.REMAINDER)
    report = commands.add_parser("report", help="程序主动上报业务运行结果")
    report.add_argument("app_id")
    report.add_argument("task_key")
    report.add_argument("--status", required=True, choices=("success", "failed"))
    report.add_argument("--duration", type=int, default=0, help="耗时，单位为毫秒")
    report.add_argument("--finished-at", type=int, help="实际完成时间，Unix 毫秒")
    report.add_argument("--event-id", help="为同一次运行重试时使用的固定事件 ID")
    report.add_argument("--message", default="", help=f"简短任务摘要，最多 {MAX_SUMMARY_LENGTH} 字符")
    args = parser.parse_args()
    if args.state_dir:
        os.environ["STACKPILOT_DEVICE_HOME"] = args.state_dir
    try:
        if args.action is None:
            return status() if get_setting("config") else pair()
        if args.action == "run":
            return run_task(args)
        if args.action == "logs":
            return configure_logs(args)
        if args.action == "report":
            return queue_result(args.app_id, args.task_key, args.status, args.duration,
                                args.finished_at if args.finished_at is not None else timestamp(),
                                args.message, args.event_id)
        handlers = {
            "pair": pair, "status": status, "install": install, "update": update,
            "uninstall": uninstall, "daemon": daemon,
        }
        return handlers[args.action]()
    except (ReporterError, sqlite3.Error, OSError, subprocess.SubprocessError, EOFError) as error:
        print(f"StackPilot · {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
