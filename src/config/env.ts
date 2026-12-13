import dotenv from 'dotenv'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const envPath = path.resolve(currentDir, '../../.env')

dotenv.config({
    path: envPath,
    override: false,
})

// Корректный парсер булевых ENV (избегает бага z.coerce.boolean(), где "false" === true)
const boolFromEnv = (defaultVal: boolean) =>
    z.preprocess((val) => {
        if (val === undefined || val === null || val === '') return defaultVal
        if (typeof val === 'boolean') return val
        const s = String(val).trim().toLowerCase()
        if (['1', 'true', 'yes', 'on', 'cluster'].includes(s)) return true
        if (['0', 'false', 'no', 'off', 'single', 'standalone'].includes(s)) return false
        return defaultVal
    }, z.boolean())

const optionalUrlFromEnv = z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().url().optional()
)

const csvListFromEnv = z.preprocess((val) => {
    if (!val) return []
    if (Array.isArray(val)) return val.map(v => String(v).trim().toLowerCase()).filter(Boolean)
    return String(val)
        .split(',')
        .map(v => v.trim().toLowerCase())
        .filter(Boolean)
}, z.array(z.string()))

const defaultCacheDir = path.join(os.tmpdir(), 'moloflow_gateway_cache')

const schema = z.object({
    PORT: z.coerce.number().int().positive().default(4000),
    HOST: z.string().default('0.0.0.0'),
    MONGODB_URI: z.string().min(1),
    GATEWAY_PUBLISH_KEY: z.string().min(32),
    GATEWAY_PUBLIC_URL: optionalUrlFromEnv,
    GATEWAY_INSTANCE_NAME: z.string().optional().default(''),

    // Кластер и лидерство (false = standalone для 1 контейнера Enzonic)
    GATEWAY_CLUSTER_MODE: boolFromEnv(false),
    GATEWAY_PRIORITY: z.coerce.number().int().default(100),
    GATEWAY_LEASE_TTL_SEC: z.coerce.number().int().min(15).max(300).default(45),
    GATEWAY_BOTS_ENABLED: boolFromEnv(true),

    // Шардирование ботов между отдельными сервисами/потоками Enzonic
    GATEWAY_BOT_SLUGS: csvListFromEnv.default([]),
    GATEWAY_EXCLUDE_SLUGS: csvListFromEnv.default([]),
    GATEWAY_ENTERPRISE_IDS: csvListFromEnv.default([]),

    // Движок, кэш зависимостей и память (0 = автоопределение лимита из cgroup)
    GATEWAY_PYTHON_ENGINE: z.enum(['auto', 'native', 'pyodide']).default('auto'),
    // true = все Python-боты работают в 1 общем нативном процессе (экономия ~160 МБ RAM на каждого бота)
    GATEWAY_PYTHON_SHARED_HOST: boolFromEnv(true),
    GATEWAY_CACHE_DIR: z.string().trim().min(1).default(defaultCacheDir),
    GATEWAY_PREBAKED_NPM_DIR: z.string().trim().default('/opt/moloflow-npm'),
    GATEWAY_MEMORY_LIMIT_MB: z.coerce.number().int().min(0).default(0),
    // 0 = без жёсткого лимита на отдельного бота (ориентируемся на реальный cgroup контейнера)
    BOT_MAX_MEMORY_MB: z.coerce.number().int().min(0).default(0),
    GATEWAY_EXIT_ON_MEMORY: boolFromEnv(false),

    // Watchdog и восстановление ботов
    GATEWAY_BOT_STALL_TIMEOUT_SEC: z.coerce.number().int().min(30).default(180),
    GATEWAY_BOT_MAX_RESTARTS_WINDOW: z.coerce.number().int().min(1).default(5),
    GATEWAY_HOT_RELOAD_INTERVAL_MS: z.coerce.number().int().min(5000).default(20_000),
    GATEWAY_ENABLE_SELF_PING: boolFromEnv(false),

    // Логи в БД и алерты Telegram (используются в logger.ts)
    GATEWAY_DB_EVENT_LOGS: boolFromEnv(true),
    GATEWAY_ALERT_TG_TOKEN: z.string().optional().default(''),
    GATEWAY_ALERT_TG_CHAT: z.string().optional().default(''),
    GATEWAY_ALERT_TG_API_BASE: z.string().default('https://api.telegram.org'),
})

const result = schema.safeParse(process.env)

if (!result.success) {
    console.error('Invalid environment configuration:')
    console.error(result.error.flatten().fieldErrors)
    process.exit(1)
}

export const env = result.data

const onlySlugsSet = new Set(env.GATEWAY_BOT_SLUGS)
const excludeSlugsSet = new Set(env.GATEWAY_EXCLUDE_SLUGS)
const onlyEnterprisesSet = new Set(env.GATEWAY_ENTERPRISE_IDS)

export function shouldRunBotOnThisInstance(enterpriseId: string, slug: string): boolean {
    if (!env.GATEWAY_BOTS_ENABLED) return false
    const cleanEnt = String(enterpriseId || '').trim().toLowerCase()
    const cleanSlug = String(slug || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '')

    if (onlyEnterprisesSet.size > 0 && !onlyEnterprisesSet.has(cleanEnt)) {
        return false
    }
    if (onlySlugsSet.size > 0 && !onlySlugsSet.has(cleanSlug)) {
        return false
    }
    if (excludeSlugsSet.size > 0 && excludeSlugsSet.has(cleanSlug)) {
        return false
    }
    return true
}
// 123
export function getBotFilterSummary() {
    return {
        onlySlugs: env.GATEWAY_BOT_SLUGS,
        excludeSlugs: env.GATEWAY_EXCLUDE_SLUGS,
        onlyEnterprises: env.GATEWAY_ENTERPRISE_IDS,
    }
} 
