import type { ActionResult, EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'

export const MODULE = 'waterfall'
export const ENTITY = '加载时序'
export const NAME = '加载时序'
export const OPERATION_TERM = '记录时序'
export const FIELDS = ['请求编号', '资源路径', '耗时毫秒', '来源图册', '观测终态', '登记编号', '负责人', '生效版本', '附注']
export const REQUIRED_FIELDS = ['请求编号', '资源路径', '耗时毫秒']
export const STATUS_ORDER = ['草稿', '待确认', '已确认', '终态缺失', '已撤回']
export const ACTION_RULES: Record<string, string> = { 记录时序: '已确认', 提交确认: '待确认', 撤回记录: '已撤回' }

// 浏览器实际观测到结束（成功/失败）才允许写“已观测终态”；在途关闭只能是“未见终态”。
export const TERMINAL_OBSERVED = '已观测终态'
export const TERMINAL_MISSING = '未见终态'
const TERMINAL_VALUES = [TERMINAL_OBSERVED, TERMINAL_MISSING]

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

/**
 * 加载时序动作守卫。
 * 关键不变量：观测终态为“未见终态”的原请求，既不能被直接记录成已结束，
 * 也不能被撤回消失——它只能经浏览器测量草稿的重开流程凭样本办结，
 * 或在另发测量后转入“终态缺失”留痕。后来成功的并发观察没有权限代办它的结束。
 */
export function guardAction(action: string, row: EntryRow): ActionResult | null {
  const observed = String(row['观测终态'] || '').trim()
  const requestId = String(row['请求编号'] || '').trim()
  if (observed !== TERMINAL_MISSING) return null
  if (action === '记录时序') {
    return {
      ok: false,
      message: `请求${requestId}关闭页面时未见终态，不能直接记为已结束；请在浏览器测量草稿中重开申请，凭可证实样本办结或另发测量`,
    }
  }
  if (action === '撤回记录') {
    return {
      ok: false,
      message: `请求${requestId}是已证实首开但未见终态的原请求，撤回会让记录消失，已被禁止；只能办结留痕或转终态缺失`,
    }
  }
  return null
}

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  const warnings: string[] = []
  const requestId = (values['请求编号'] || '').trim()
  if (requestId && !/^WATE-\d{4}$/.test(requestId)) {
    warnings.push('请求编号格式应为WATE-XXXX')
  }
  const cost = parseInt((values['耗时毫秒'] || '').trim(), 10)
  if (isNaN(cost) || cost < 0) {
    warnings.push('耗时毫秒必须为非负整数')
  }
  if (cost > 60000) {
    warnings.push('单请求耗时超过60秒，请确认是否为长轮询或慢请求')
  }
  const terminal = (values['观测终态'] || '').trim()
  if (terminal && !TERMINAL_VALUES.includes(terminal)) {
    warnings.push(`观测终态只允许填写「${TERMINAL_OBSERVED}」或「${TERMINAL_MISSING}」`)
  }
  const album = (values['来源图册'] || '').trim()
  if (album && !/^DOC-[A-Z0-9-]+$/.test(album)) {
    warnings.push('来源图册格式应为DOC-XXXX（如DOC-PROD-A）')
  }
  const registeredId = (values['登记编号'] || '').trim()
  const waterfalls = listRows(MODULE)
  if (registeredId && waterfalls.some((row) => row['登记编号'] === registeredId)) {
    warnings.push(`登记编号 ${registeredId} 已被使用`)
  }
  return missing.length ? missing : warnings
}

export function validateCrossModule(values: Record<string, string>): string[] {
  const issues: string[] = []
  const resourcePath = (values['资源路径'] || '').trim()
  if (resourcePath) {
    const caches = listRows('cache')
    if (caches.length && !caches.some((row) => String(row['资源路径'] || '').includes(resourcePath))) {
      issues.push('未找到与该资源路径匹配的缓存策略')
    }
  }
  return issues
}

export function aggregations(rows: EntryRow[]) {
  const totalCost = rows.reduce((sum, row) => {
    const cost = parseInt(String(row['耗时毫秒'] || '0'), 10)
    return sum + (isNaN(cost) ? 0 : cost)
  }, 0)
  const confirmed = rows.filter((row) => row.status === '已确认').length
  const slowRequests = rows.filter((row) => {
    const cost = parseInt(String(row['耗时毫秒'] || '0'), 10)
    return !isNaN(cost) && cost > 5000
  }).length
  const terminalMissing = rows.filter((row) => String(row['观测终态']) === TERMINAL_MISSING).length
  const resourceTypes = categorizeResources(rows)
  return {
    totalCostMs: totalCost,
    totalCostSec: Math.round((totalCost / 1000) * 100) / 100,
    avgCostMs: rows.length ? Math.round(totalCost / rows.length) : 0,
    slowRequests,
    confirmedTimelines: confirmed,
    terminalMissingRequests: terminalMissing,
    resourceTypes,
    p50: calcPercentile(rows, 50),
    p90: calcPercentile(rows, 90),
    p99: calcPercentile(rows, 99),
    waterfallScore: calcWaterfallHealth(rows),
  }
}

function categorizeResources(rows: EntryRow[]): Record<string, number> {
  const cats: Record<string, number> = {}
  for (const row of rows) {
    const path = String(row['资源路径'] || '')
    let category = 'other'
    if (/\.(js|mjs)($|\?)/i.test(path)) category = 'js'
    else if (/\.(css)($|\?)/i.test(path)) category = 'css'
    else if (/\.(png|jpg|jpeg|gif|svg|webp|avif)($|\?)/i.test(path)) category = 'image'
    else if (/\.(woff2?|ttf|otf|eot)($|\?)/i.test(path)) category = 'font'
    else if (/\.(json|xml)($|\?)/i.test(path)) category = 'data'
    else if (/\/api\//i.test(path)) category = 'api'
    cats[category] = (cats[category] || 0) + 1
  }
  return cats
}

function calcPercentile(rows: EntryRow[], p: number): number {
  if (!rows.length) return 0
  const costs = rows
    .map((row) => {
      const cost = parseInt(String(row['耗时毫秒'] || '0'), 10)
      return isNaN(cost) ? 0 : cost
    })
    .sort((a, b) => a - b)
  const idx = Math.ceil((p / 100) * costs.length) - 1
  return costs[Math.max(0, Math.min(idx, costs.length - 1))]
}

function calcWaterfallHealth(rows: EntryRow[]): number {
  if (!rows.length) return 0
  const avg = parseInt(
    String(
      rows.reduce((s, r) => {
        const c = parseInt(String(r['耗时毫秒'] || '0'), 10)
        return s + (isNaN(c) ? 0 : c)
      }, 0) / rows.length,
    ),
  )
  const confirmed = rows.filter((row) => row.status === '已确认').length
  const perfScore = Math.max(0, 100 - Math.min(avg / 10, 100))
  const statusScore = (confirmed / rows.length) * 100
  return Math.round(perfScore * 0.6 + statusScore * 0.4)
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}聚合快照`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
    aggregations: aggregations(rows),
  }
}

export function detectAnomalies(rows: EntryRow[]): { rowId: number; message: string }[] {
  const anomalies: { rowId: number; message: string }[] = []
  // 同一路径在不同图册文档里各有一笔观察：并发观察必须按来源图册分开核对，
  // 任何一笔的成功都不能改写另一笔（尤其是原浏览器未见终态那笔）的终态。
  const byPath = new Map<string, EntryRow[]>()
  for (const row of rows) {
    const path = String(row['资源路径'] || '').trim()
    if (!path) continue
    const bucket = byPath.get(path) ?? []
    bucket.push(row)
    byPath.set(path, bucket)
  }
  for (const [path, bucket] of byPath) {
    const albums = new Set(bucket.map((row) => String(row['来源图册'] || '').trim()).filter(Boolean))
    if (bucket.length > 1 && albums.size > 1) {
      for (const row of bucket) {
        anomalies.push({
          rowId: Number(row.id),
          message: `路径${path}存在跨图册并发观察（${[...albums].join('、')}），各笔终态按来源图册独立判定，不得互相代办结束`,
        })
      }
    }
  }
  for (const row of rows) {
    const cost = parseInt(String(row['耗时毫秒'] || '0'), 10)
    if (!isNaN(cost) && cost > 30000) {
      anomalies.push({ rowId: Number(row.id), message: `请求${row['请求编号']}耗时${cost}ms，超过30秒` })
    }
    if (!isNaN(cost) && cost === 0) {
      anomalies.push({ rowId: Number(row.id), message: `请求${row['请求编号']}耗时为0，可能为缓存命中` })
    }
    if (String(row['观测终态'] || '') === TERMINAL_MISSING && row.status !== '终态缺失') {
      anomalies.push({
        rowId: Number(row.id),
        message: `请求${row['请求编号']}已证实首开但浏览器未见终态，待测量草稿重开处置；在处置完成前不得记为已结束`,
      })
    }
  }
  return anomalies
}
