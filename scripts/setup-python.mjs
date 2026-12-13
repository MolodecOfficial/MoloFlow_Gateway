// scripts/setup-python.mjs
// Автоматическая установка портативного нативного Python 3.12 + базовых пакетов
// при сборке в Linux-контейнерах без root/Dockerfile (например, Enzonic Node buildpack).
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {pipeline} from 'node:stream/promises'
import {Readable} from 'node:stream'

const ROOT_DIR = process.cwd()
const RUNTIME_DIR = path.join(ROOT_DIR, '.py-runtime')
const PORTABLE_PY = path.join(RUNTIME_DIR, 'python', 'bin', 'python3')
const DOCKER_PY = '/opt/moloflow-py/bin/python'
const REQ_FILE = path.join(ROOT_DIR, 'requirements.base.txt')

const PINNED_RELEASE_TAG = '20261211'
const PINNED_URLS = {
    x64: `https://github.com/astral-sh/python-build-standalone/releases/download/${PINNED_RELEASE_TAG}/cpython-3.12.16%2B${PINNED_RELEASE_TAG}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    arm64: `https://github.com/astral-sh/python-build-standalone/releases/download/${PINNED_RELEASE_TAG}/cpython-3.12.16%2B${PINNED_RELEASE_TAG}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz`,
}

function hasPythonWithAiogram(binPath) {
    if (!binPath || !fs.existsSync(binPath)) return false
    try {
        execFileSync(binPath, ['-c', 'import aiogram, aiohttp, dotenv'], {
            stdio: 'ignore',
            timeout: 10_000,
        })
        return true
    } catch {
        return false
    }
}

async function resolveDownloadUrl(arch) {
    const pinned = PINNED_URLS[arch]
    if (pinned) {
        try {
            const head = await fetch(pinned, {method: 'HEAD', redirect: 'follow'})
            if (head.ok) return pinned
        } catch {
            // fallback to latest GitHub release API
        }
    }

    const gnuArch = arch === 'arm64' ? 'aarch64' : 'x86_64'
    const res = await fetch('https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest', {
        headers: {'User-Agent': 'moloflow-gateway-setup'},
    })
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
    const rel = await res.json()
    const rx = new RegExp(`cpython-3\\.12\\.\\d+.*${gnuArch}-unknown-linux-gnu-install_only_stripped\\.tar\\.gz$`)
    const asset = (rel.assets || []).find((a) => rx.test(a.name))
    if (!asset?.browser_download_url) {
        throw new Error(`Portable Python 3.12 asset for ${gnuArch} not found`)
    }
    return asset.browser_download_url
}

async function main() {
    if (process.platform !== 'linux') {
        console.log('[setup-python] Non-Linux platform — skip portable Python setup')
        return
    }
    if (process.env.SKIP_PORTABLE_PYTHON === '1' || process.env.VERCEL === '1') {
        console.log('[setup-python] Skipped by environment flag')
        return
    }
    if (hasPythonWithAiogram(DOCKER_PY)) {
        console.log(`[setup-python] Docker Python already ready: ${DOCKER_PY}`)
        return
    }
    if (hasPythonWithAiogram(PORTABLE_PY)) {
        console.log(`[setup-python] Portable Python already ready: ${PORTABLE_PY}`)
        return
    }

    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null
    if (!arch) {
        console.warn(`[setup-python] Unsupported Linux arch ${process.arch}, falling back to Pyodide`)
        return
    }

    const tarPath = path.join(ROOT_DIR, '.py-runtime.tar.gz')
    try {
        if (!fs.existsSync(PORTABLE_PY)) {
            const url = await resolveDownloadUrl(arch)
            console.log(`[setup-python] Downloading portable CPython 3.12 (${arch})...`)
            const res = await fetch(url, {redirect: 'follow'})
            if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)

            await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tarPath))
            fs.mkdirSync(RUNTIME_DIR, {recursive: true})
            execFileSync('tar', ['-xzf', tarPath, '-C', RUNTIME_DIR], {stdio: 'inherit'})
            fs.rmSync(tarPath, {force: true})
        }

        if (!fs.existsSync(PORTABLE_PY)) {
            throw new Error(`Extracted python3 binary not found at ${PORTABLE_PY}`)
        }

        if (fs.existsSync(REQ_FILE)) {
            console.log('[setup-python] Pre-installing base Python bot dependencies (requirements.base.txt)...')
            execFileSync(
                PORTABLE_PY,
                ['-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--prefer-binary', '-r', REQ_FILE],
                {stdio: 'inherit'}
            )
        }

        console.log(`[setup-python] Native Python ready: ${PORTABLE_PY}`)
    } catch (err) {
        fs.rmSync(tarPath, {force: true})
        console.warn(`[setup-python] Portable Python setup failed (gateway will fall back to Pyodide): ${err?.message || err}`)
    }
}

await main()
