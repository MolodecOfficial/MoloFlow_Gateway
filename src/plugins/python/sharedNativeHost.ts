// src/plugins/python/sharedNativeHost.ts
// Единый нативный процесс Python 3 для всех Python-ботов шлюза:
// - Загружает тяжёлые библиотеки (aiogram, pydantic_core, aiohttp, discord.py) в RAM ОДИН раз вместо N копий.
// - Изолирует .env / os.environ, enterpriseId / dbToken, локальные модули (config.py и т.д.), логи и asyncio-задачи каждого бота.
import {type ChildProcessWithoutNullStreams, spawn} from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {env} from '../../config/env.js'
import {MOLOFLOW_DB_PY_SOURCE} from './moloflowDbSource.js'
import {killChildProcessGracefully, readProcessRssMb} from './nativeRunner.js'

export const SHARED_NATIVE_HOST_PY = String.raw`# _molo_shared_host.py
import asyncio
import builtins
import contextvars
import gc
import inspect
import json
import logging
import os
import signal
import socket
import sys
import threading
import time
import traceback

socket.setdefaulttimeout(90)

_REAL_STDOUT = sys.stdout
_REAL_STDERR = sys.stderr
_STDOUT_LOCK = threading.Lock()
_IMPORT_LOCK = threading.RLock()
_IMPORT_DEPTH = 0

_CURRENT_BOT_KEY = contextvars.ContextVar("_CURRENT_BOT_KEY", default="")
_BOT_ENVS = {}
_BOT_ENTERPRISES = {}
_BOT_DB_TOKENS = {}
_BOT_WORK_DIRS = {}
_BOT_DEPS_DIRS = {}
_BOT_LOCAL_NAMES = {}
_BOT_LOADED_MODS = {}
_BOT_TASKS = {}
_ACTIVE_RUN_IDS = {}
_HOST_DIR = os.path.abspath(os.path.dirname(__file__))

if _HOST_DIR not in sys.path:
    sys.path.insert(0, _HOST_DIR)


def _emit_event(payload):
    line = "__MOLO_EVT__:" + json.dumps(payload, ensure_ascii=False, default=str) + "\n"
    with _STDOUT_LOCK:
        try:
            _REAL_STDOUT.write(line)
            _REAL_STDOUT.flush()
        except Exception:
            pass


def _emit_log(bot_key, text):
    if not text:
        return
    clean = str(text).rstrip("\r\n")
    if not clean:
        return
    _emit_event({"event": "log", "botKey": str(bot_key or ""), "line": clean})


class _ScopedEnviron:
    """Изолирует .env и MOLO_* переменные каждого бота по _CURRENT_BOT_KEY."""

    def __init__(self, base):
        self._base = base

    def _bot_env(self):
        bkey = _CURRENT_BOT_KEY.get("")
        return _BOT_ENVS.get(bkey) if bkey else None

    def get(self, key, default=None):
        be = self._bot_env()
        if be is not None and key in be:
            return be[key]
        return self._base.get(key, default)

    def __getitem__(self, key):
        be = self._bot_env()
        if be is not None and key in be:
            return be[key]
        return self._base[key]

    def __setitem__(self, key, value):
        bkey = _CURRENT_BOT_KEY.get("")
        if bkey:
            _BOT_ENVS.setdefault(bkey, {})[str(key)] = str(value)
        else:
            self._base[key] = value

    def __delitem__(self, key):
        be = self._bot_env()
        if be is not None and key in be:
            del be[key]
            return
        del self._base[key]

    def __contains__(self, key):
        be = self._bot_env()
        if be is not None and key in be:
            return True
        return key in self._base

    def __iter__(self):
        be = self._bot_env()
        if be:
            merged = dict(self._base)
            merged.update(be)
            return iter(merged)
        return iter(self._base)

    def __len__(self):
        be = self._bot_env()
        if be:
            return len(set(self._base.keys()) | set(be.keys()))
        return len(self._base)

    def keys(self):
        return list(iter(self))

    def items(self):
        return [(k, self[k]) for k in self]

    def values(self):
        return [self[k] for k in self]

    def setdefault(self, key, default=None):
        if key in self:
            return self[key]
        self[key] = default
        return default

    def update(self, *args, **kwargs):
        for k, v in dict(*args, **kwargs).items():
            self[k] = v

    def pop(self, key, *args):
        be = self._bot_env()
        if be is not None and key in be:
            return be.pop(key)
        return self._base.pop(key, *args)

    def copy(self):
        merged = dict(self._base)
        be = self._bot_env()
        if be:
            merged.update(be)
        return merged

    def __getattr__(self, name):
        return getattr(self._base, name)


os.environ = _ScopedEnviron(os.environ)
os.getenv = lambda key, default=None: os.environ.get(key, default)


class _BotStream:
    def __init__(self):
        self._bufs = {}
        self._lock = threading.Lock()
        self.encoding = "utf-8"

    def write(self, data):
        if not data:
            return 0
        text = str(data)
        bkey = _CURRENT_BOT_KEY.get("")
        with self._lock:
            buf = self._bufs.get(bkey, "") + text
            while "\n" in buf:
                line, buf = buf.split("\n", 1)
                if line.strip():
                    _emit_log(bkey, line)
            self._bufs[bkey] = buf
        return len(text)

    def flush(self):
        bkey = _CURRENT_BOT_KEY.get("")
        with self._lock:
            buf = self._bufs.pop(bkey, "")
            if buf.strip():
                _emit_log(bkey, buf)

    def isatty(self):
        return False


sys.stdout = _BotStream()
sys.stderr = _BotStream()


class _BotLogHandler(logging.Handler):
    def emit(self, record):
        try:
            msg = self.format(record)
            bkey = _CURRENT_BOT_KEY.get("")
            _emit_log(bkey, msg)
        except Exception:
            pass


_root_logger = logging.getLogger()
_root_logger.setLevel(logging.INFO)
_bot_handler = _BotLogHandler()
_bot_handler.setFormatter(logging.Formatter("%(asctime)s | %(levelname)s | %(name)s | %(message)s"))
_root_logger.addHandler(_bot_handler)


def _scan_local_mod_names(work_dir):
    names = set()
    try:
        for entry in os.listdir(work_dir):
            if entry.startswith(".") or entry in ("__pycache__", "_site_packages", "moloflow_db.py", "_molo_runner.py"):
                continue
            full = os.path.join(work_dir, entry)
            if entry.endswith(".py") and os.path.isfile(full):
                names.add(os.path.splitext(entry)[0])
            elif os.path.isdir(full) and os.path.isfile(os.path.join(full, "__init__.py")):
                names.add(entry)
    except Exception:
        pass
    return names


def _is_module_in_dir(mod_obj, target_dir):
    if not mod_obj or not target_dir:
        return False
    mod_file = str(getattr(mod_obj, "__file__", "") or "")
    if mod_file:
        try:
            return os.path.abspath(mod_file).startswith(target_dir)
        except Exception:
            return False
    mod_paths = getattr(mod_obj, "__path__", None)
    if mod_paths:
        for p in mod_paths:
            try:
                if os.path.abspath(str(p)).startswith(target_dir):
                    return True
            except Exception:
                pass
    return False


_ORIG_IMPORT = builtins.__import__


def _scoped_import(name, globals=None, locals=None, fromlist=(), level=0):
    global _IMPORT_DEPTH
    bkey = _CURRENT_BOT_KEY.get("")
    if not bkey or level != 0:
        return _ORIG_IMPORT(name, globals, locals, fromlist, level)

    local_names = _BOT_LOCAL_NAMES.get(bkey)
    if not local_names:
        return _ORIG_IMPORT(name, globals, locals, fromlist, level)

    top = name.split(".", 1)[0]
    if top not in local_names:
        return _ORIG_IMPORT(name, globals, locals, fromlist, level)

    work_dir = _BOT_WORK_DIRS.get(bkey, "")
    loaded_map = _BOT_LOADED_MODS.setdefault(bkey, {})

    with _IMPORT_LOCK:
        # Быстрый путь: модуль уже загружен в приватный кэш этого бота
        if _IMPORT_DEPTH == 0 and name in loaded_map:
            mod = loaded_map[name]
            if not fromlist:
                return loaded_map.get(top, mod)
            all_present = True
            for attr in fromlist:
                if attr == "*" or hasattr(mod, attr):
                    continue
                sub_name = f"{name}.{attr}"
                if sub_name in loaded_map:
                    setattr(mod, attr, loaded_map[sub_name])
                else:
                    all_present = False
                    break
            if all_present:
                return mod

        # Медленный путь: изолируем sys.modules на время импорта локальных файлов этого бота
        is_outer = (_IMPORT_DEPTH == 0)
        _IMPORT_DEPTH += 1
        stashed_global = {}
        inserted_path = False
        try:
            if is_outer:
                # Убираем чужие локальные модули с совпадающими именами и подставляем кэш этого бота
                for mname in list(sys.modules.keys()):
                    mtop = mname.split(".", 1)[0]
                    if mtop in local_names:
                        stashed_global[mname] = sys.modules.pop(mname)
                for mname, mobj in loaded_map.items():
                    sys.modules[mname] = mobj
                if work_dir and (not sys.path or sys.path[0] != work_dir):
                    sys.path.insert(0, work_dir)
                    inserted_path = True

            result = _ORIG_IMPORT(name, globals, locals, fromlist, level)

            if is_outer:
                for mname in list(sys.modules.keys()):
                    mtop = mname.split(".", 1)[0]
                    if mtop in local_names and _is_module_in_dir(sys.modules[mname], work_dir):
                        loaded_map[mname] = sys.modules.pop(mname)
            return result
        finally:
            if is_outer:
                if inserted_path and work_dir in sys.path:
                    try:
                        sys.path.remove(work_dir)
                    except ValueError:
                        pass
                for mname in list(sys.modules.keys()):
                    mtop = mname.split(".", 1)[0]
                    if mtop in local_names:
                        sys.modules.pop(mname, None)
                for mname, mobj in stashed_global.items():
                    sys.modules[mname] = mobj
            _IMPORT_DEPTH -= 1


builtins.__import__ = _scoped_import


def _ensure_deps_path(deps_dir):
    if deps_dir and os.path.isdir(deps_dir):
        if deps_dir not in sys.path:
            sys.path.append(deps_dir)


async def _stop_bot_async(bot_key):
    _ACTIVE_RUN_IDS.pop(bot_key, None)
    main_task = _BOT_TASKS.pop(bot_key, None)

    current = asyncio.current_task()
    to_cancel = []
    if main_task and not main_task.done() and main_task is not current:
        to_cancel.append(main_task)

    for task in list(asyncio.all_tasks()):
        if task is current or task.done() or task in to_cancel:
            continue
        try:
            ctx = task.get_context()
            if ctx.get(_CURRENT_BOT_KEY, "") == bot_key:
                to_cancel.append(task)
        except Exception:
            pass

    for t in to_cancel:
        t.cancel()

    if to_cancel:
        try:
            await asyncio.wait_for(
                asyncio.gather(*to_cancel, return_exceptions=True),
                timeout=3.0,
            )
        except Exception:
            pass

    _BOT_ENVS.pop(bot_key, None)
    _BOT_ENTERPRISES.pop(bot_key, None)
    _BOT_DB_TOKENS.pop(bot_key, None)
    _BOT_WORK_DIRS.pop(bot_key, None)
    _BOT_DEPS_DIRS.pop(bot_key, None)
    _BOT_LOCAL_NAMES.pop(bot_key, None)
    _BOT_LOADED_MODS.pop(bot_key, None)
    gc.collect()
    return True


async def _start_bot_async(cmd):
    bot_key = str(cmd["botKey"])
    run_id = str(cmd["runId"])
    enterprise_id = str(cmd.get("enterpriseId") or "")
    work_dir = os.path.abspath(str(cmd["workDir"]))
    entry_file = str(cmd.get("entryFile") or "main.py")
    deps_dir = str(cmd.get("depsDir") or "")
    db_token = str(cmd.get("dbToken") or "")
    api_url = str(cmd.get("apiUrl") or "http://127.0.0.1:4000")
    bot_env = dict(cmd.get("env") or {})

    await _stop_bot_async(bot_key)

    _ensure_deps_path(deps_dir)
    bot_env["MOLO_ENTERPRISE_ID"] = enterprise_id
    bot_env["MOLO_DB_TOKEN"] = db_token
    bot_env["MOLO_API_URL"] = api_url

    _ACTIVE_RUN_IDS[bot_key] = run_id
    _BOT_ENVS[bot_key] = bot_env
    _BOT_ENTERPRISES[bot_key] = enterprise_id
    _BOT_DB_TOKENS[bot_key] = db_token
    _BOT_WORK_DIRS[bot_key] = work_dir
    _BOT_DEPS_DIRS[bot_key] = deps_dir
    _BOT_LOCAL_NAMES[bot_key] = _scan_local_mod_names(work_dir)
    _BOT_LOADED_MODS[bot_key] = {}

    target_path = os.path.join(work_dir, entry_file)
    if not os.path.isfile(target_path):
        _emit_log(bot_key, f"ERROR: Входной файл «{entry_file}» не найден в {work_dir}")
        _emit_event({"event": "exited", "botKey": bot_key, "runId": run_id, "reason": "no_entry"})
        return False

    with open(target_path, "r", encoding="utf-8") as fh:
        source = fh.read()

    import moloflow_db

    async def _runner():
        _CURRENT_BOT_KEY.set(bot_key)
        exit_reason = "finished"
        try:
            with _IMPORT_LOCK:
                prev_cwd = os.getcwd()
                try:
                    os.chdir(work_dir)
                    namespace = {
                        "__name__": "__molo_runner__",
                        "__file__": target_path,
                        "context": {},
                        "db": moloflow_db.db,
                    }
                    exec(compile(source, target_path, "exec"), namespace)
                finally:
                    try:
                        os.chdir(prev_cwd)
                    except Exception:
                        pass

            entry_fn = namespace.get("main") or namespace.get("handler") or namespace.get("run")
            if entry_fn and callable(entry_fn):
                sig = inspect.signature(entry_fn)
                res = entry_fn({}) if len(sig.parameters) > 0 else entry_fn()
                if inspect.isawaitable(res):
                    await res
            else:
                while _ACTIVE_RUN_IDS.get(bot_key) == run_id:
                    await asyncio.sleep(3600)
        except asyncio.CancelledError:
            exit_reason = "stopped"
        except BaseException as err:
            exit_reason = f"error: {err}"
            _emit_log(bot_key, f"CRITICAL ERROR: {err}\n{traceback.format_exc()}")
        finally:
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            except Exception:
                pass
            if _ACTIVE_RUN_IDS.get(bot_key) == run_id:
                _ACTIVE_RUN_IDS.pop(bot_key, None)
                _BOT_TASKS.pop(bot_key, None)
            _emit_event({"event": "exited", "botKey": bot_key, "runId": run_id, "reason": exit_reason})

    tok = _CURRENT_BOT_KEY.set(bot_key)
    try:
        task = asyncio.create_task(_runner(), name=f"bot:{bot_key}")
        _BOT_TASKS[bot_key] = task
    finally:
        _CURRENT_BOT_KEY.reset(tok)

    return True


def _get_alive_keys():
    alive = []
    for k, t in list(_BOT_TASKS.items()):
        if t and not t.done():
            alive.append(k)
    return alive


async def _periodic_housekeeping():
    while True:
        await asyncio.sleep(20)
        _emit_event({"event": "heartbeat", "alive": _get_alive_keys()})
        if int(time.monotonic()) % 120 < 20:
            gc.collect()


async def _main():
    loop = asyncio.get_running_loop()
    cmd_queue = asyncio.Queue()

    def _stdin_reader():
        while True:
            try:
                line = sys.stdin.readline()
            except Exception:
                break
            if not line:
                loop.call_soon_threadsafe(cmd_queue.put_nowait, None)
                break
            loop.call_soon_threadsafe(cmd_queue.put_nowait, line.strip())

    reader_thread = threading.Thread(target=_stdin_reader, daemon=True)
    reader_thread.start()

    housekeeping = asyncio.create_task(_periodic_housekeeping())
    _emit_event({"event": "ready", "pid": os.getpid()})

    try:
        while True:
            raw = await cmd_queue.get()
            if raw is None:
                break
            if not raw:
                continue
            try:
                cmd = json.loads(raw)
            except Exception:
                continue

            req_id = cmd.get("reqId")
            action = cmd.get("cmd")
            try:
                if action == "start":
                    ok = await _start_bot_async(cmd)
                    _emit_event({"event": "ack", "reqId": req_id, "ok": ok, "alive": _get_alive_keys()})
                elif action == "stop":
                    ok = await _stop_bot_async(str(cmd.get("botKey") or ""))
                    _emit_event({"event": "ack", "reqId": req_id, "ok": ok, "alive": _get_alive_keys()})
                elif action == "gc":
                    gc.collect()
                    _emit_event({"event": "ack", "reqId": req_id, "ok": True, "alive": _get_alive_keys()})
                elif action == "ping":
                    _emit_event({"event": "ack", "reqId": req_id, "ok": True, "alive": _get_alive_keys()})
                elif action == "shutdown":
                    for k in list(_BOT_TASKS.keys()):
                        await _stop_bot_async(k)
                    _emit_event({"event": "ack", "reqId": req_id, "ok": True, "alive": []})
                    break
            except Exception as err:
                _emit_event({"event": "ack", "reqId": req_id, "ok": False, "error": str(err)})
    finally:
        housekeeping.cancel()
        for k in list(_BOT_TASKS.keys()):
            await _stop_bot_async(k)


def _handle_sigterm(_signum, _frame):
    raise KeyboardInterrupt()


if hasattr(signal, "SIGTERM"):
    try:
        signal.signal(signal.SIGTERM, _handle_sigterm)
    except Exception:
        pass


if __name__ == "__main__":
    try:
        asyncio.run(_main())
    except KeyboardInterrupt:
        pass
`

export interface SharedHostStartParams {
    botKey: string
    runId: string
    enterpriseId: string
    workDir: string
    entryFile: string
    depsDir: string
    dbToken: string
    apiUrl: string
    env: Record<string, string>
}

interface PendingReq {
    resolve: (data: any) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
}

interface BotCallbacks {
    runId: string
    onLog: (line: string) => void
    onExit: (runId: string, reason: string) => void
}

let hostProc: ChildProcessWithoutNullStreams | null = null
let hostBootPromise: Promise<ChildProcessWithoutNullStreams> | null = null
let hostPythonBin: string | null = null
let stdoutBuffer = ''
let lastAliveKeys = new Set<string>()
const pendingReqs = new Map<string, PendingReq>()
const botCallbacks = new Map<string, BotCallbacks>()

function rejectAllPending(reason: string) {
    for (const [id, req] of pendingReqs.entries()) {
        clearTimeout(req.timer)
        req.reject(new Error(reason))
        pendingReqs.delete(id)
    }
}

function handleHostEvent(evt: any) {
    if (!evt || typeof evt !== 'object') return

    if (evt.event === 'ack' && evt.reqId) {
        if (Array.isArray(evt.alive)) {
            lastAliveKeys = new Set(evt.alive.map(String))
        }
        const pending = pendingReqs.get(String(evt.reqId))
        if (pending) {
            clearTimeout(pending.timer)
            pendingReqs.delete(String(evt.reqId))
            if (evt.ok === false && evt.error) {
                pending.reject(new Error(String(evt.error)))
            } else {
                pending.resolve(evt)
            }
        }
        return
    }

    if (evt.event === 'heartbeat' && Array.isArray(evt.alive)) {
        lastAliveKeys = new Set(evt.alive.map(String))
        return
    }

    if (evt.event === 'log') {
        const bkey = String(evt.botKey || '')
        const line = String(evt.line || '')
        if (!line) return
        const cb = botCallbacks.get(bkey)
        if (cb) {
            cb.onLog(line)
        }
        return
    }

    if (evt.event === 'exited') {
        const bkey = String(evt.botKey || '')
        const runId = String(evt.runId || '')
        const reason = String(evt.reason || 'finished')
        lastAliveKeys.delete(bkey)
        const cb = botCallbacks.get(bkey)
        if (cb && cb.runId === runId) {
            botCallbacks.delete(bkey)
            cb.onExit(runId, reason)
        }
    }
}

async function ensureHostProcess(pyBin: string): Promise<ChildProcessWithoutNullStreams> {
    if (hostProc && hostProc.exitCode === null && !hostProc.killed && hostPythonBin === pyBin) {
        return hostProc
    }
    if (hostBootPromise) return hostBootPromise

    hostBootPromise = (async () => {
        const hostDir = path.join(os.tmpdir(), 'moloflow_shared_py_host')
        await fs.mkdir(hostDir, {recursive: true})
        const hostScript = path.join(hostDir, '_molo_shared_host.py')
        await fs.writeFile(path.join(hostDir, 'moloflow_db.py'), MOLOFLOW_DB_PY_SOURCE, 'utf8')
        await fs.writeFile(hostScript, SHARED_NATIVE_HOST_PY, 'utf8')

        const child = spawn(pyBin, ['-u', '-O', hostScript], {
            cwd: hostDir,
            env: {
                ...process.env,
                PYTHONUNBUFFERED: '1',
                PYTHONOPTIMIZE: '1',
                PYTHONIOENCODING: 'utf-8',
                MALLOC_ARENA_MAX: '2',
                MOLO_API_URL: `http://127.0.0.1:${env.PORT}`,
            },
            stdio: ['pipe', 'pipe', 'pipe'],
        })

        stdoutBuffer = ''

        const readyPromise = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Shared Python host startup timeout')), 15_000)
            const onReadyCheck = (evt: any) => {
                if (evt?.event === 'ready') {
                    clearTimeout(timeout)
                    resolve()
                }
            }

            child.stdout.on('data', (chunk) => {
                stdoutBuffer += chunk.toString('utf8')
                let idx: number
                while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
                    const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '')
                    stdoutBuffer = stdoutBuffer.slice(idx + 1)
                    if (line.startsWith('__MOLO_EVT__:')) {
                        try {
                            const parsed = JSON.parse(line.slice('__MOLO_EVT__:'.length))
                            onReadyCheck(parsed)
                            handleHostEvent(parsed)
                        } catch {
                            // ignore malformed json
                        }
                    }
                }
            })

            child.stderr.on('data', (chunk) => {
                const text = chunk.toString('utf8').trim()
                if (text) {
                    console.error('[SharedPythonHost stderr]', text)
                }
            })

            child.once('error', (err) => {
                clearTimeout(timeout)
                reject(err)
            })

            child.once('exit', (code, signal) => {
                clearTimeout(timeout)
                if (hostProc === child) {
                    hostProc = null
                    hostPythonBin = null
                }
                lastAliveKeys.clear()
                rejectAllPending(`Shared Python host exited (code=${code}, signal=${signal})`)

                // Уведомляем все активные боты, чтобы pythonManager их автоматически поднял
                const snapshot = [...botCallbacks.entries()]
                botCallbacks.clear()
                for (const [, cb] of snapshot) {
                    cb.onExit(cb.runId, `Shared Python host exited (code=${code}, signal=${signal})`)
                }
            })
        })

        hostProc = child
        hostPythonBin = pyBin
        await readyPromise
        return child
    })().finally(() => {
        hostBootPromise = null
    })

    return hostBootPromise
}

async function sendHostCommand(pyBin: string, payload: Record<string, any>, timeoutMs = 20_000): Promise<any> {
    const proc = await ensureHostProcess(pyBin)
    const reqId = crypto.randomUUID()

    return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingReqs.delete(reqId)
            reject(new Error(`Shared Python host command "${payload.cmd}" timed out`))
        }, timeoutMs)
        timer.unref()

        pendingReqs.set(reqId, {resolve, reject, timer})
        try {
            proc.stdin.write(JSON.stringify({...payload, reqId}) + '\n', 'utf8')
        } catch (err: any) {
            clearTimeout(timer)
            pendingReqs.delete(reqId)
            reject(err instanceof Error ? err : new Error(String(err)))
        }
    })
}

export async function startBotInSharedHost(
    pyBin: string,
    params: SharedHostStartParams,
    callbacks: { onLog: (line: string) => void; onExit: (runId: string, reason: string) => void }
): Promise<{ pid: number; ok: boolean }> {
    botCallbacks.set(params.botKey, {
        runId: params.runId,
        onLog: callbacks.onLog,
        onExit: callbacks.onExit,
    })

    const res = await sendHostCommand(pyBin, {
        cmd: 'start',
        ...params,
    })

    if (!res?.ok) {
        botCallbacks.delete(params.botKey)
    }

    return {
        pid: hostProc?.pid || 0,
        ok: Boolean(res?.ok),
    }
}

export async function stopBotInSharedHost(botKey: string): Promise<void> {
    botCallbacks.delete(botKey)
    lastAliveKeys.delete(botKey)
    if (!hostProc || hostProc.exitCode !== null || hostProc.killed || !hostPythonBin) {
        return
    }
    try {
        await sendHostCommand(hostPythonBin, {cmd: 'stop', botKey}, 8_000)
    } catch {
        // ignore if host already closing
    }
}

export function isSharedHostRunning(): boolean {
    return Boolean(hostProc && hostProc.exitCode === null && !hostProc.killed)
}

export function getSharedHostPid(): number | undefined {
    return isSharedHostRunning() ? hostProc?.pid : undefined
}

export function getSharedHostRssMb(): number | null {
    const pid = getSharedHostPid()
    return pid ? readProcessRssMb(pid) : null
}

export async function pingSharedHostAliveKeys(): Promise<Set<string> | null> {
    if (!isSharedHostRunning() || !hostPythonBin) return null
    try {
        const res = await sendHostCommand(hostPythonBin, {cmd: 'ping'}, 5_000)
        if (Array.isArray(res?.alive)) {
            lastAliveKeys = new Set(res.alive.map(String))
            return new Set(lastAliveKeys)
        }
    } catch {
        return null
    }
    return new Set(lastAliveKeys)
}

export async function triggerSharedHostGc(): Promise<void> {
    if (!isSharedHostRunning() || !hostPythonBin) return
    try {
        await sendHostCommand(hostPythonBin, {cmd: 'gc'}, 5_000)
    } catch {
        // ignore
    }
}

export async function shutdownSharedHost(): Promise<void> {
    botCallbacks.clear()
    lastAliveKeys.clear()
    const proc = hostProc
    const pyBin = hostPythonBin
    if (!proc || proc.exitCode !== null || proc.killed) {
        hostProc = null
        hostPythonBin = null
        return
    }

    if (pyBin) {
        try {
            await sendHostCommand(pyBin, {cmd: 'shutdown'}, 4_000)
        } catch {
            // ignore
        }
    }

    hostProc = null
    hostPythonBin = null
    await killChildProcessGracefully(proc, 3_000)
}
