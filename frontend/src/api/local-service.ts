import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'

const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) throw new Error(`没有登记名为 ${key} 的业务模块`)
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (!pairs.length) return rows
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const domain = domainFor(key)
  const missing = domain.validate(values)
  if (missing.length) {
    return { ok: false, message: `校验失败：${missing.join('、')}` }
  }
  const crossIssues = domain.validateCrossModule ? domain.validateCrossModule(values) : []
  if (crossIssues.length) {
    const warnings = crossIssues.join('; ')
    if (!warnings.includes('未找到')) {
      return { ok: false, message: `跨模块校验警告：${warnings}` }
    }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  const extraMsg = crossIssues.length ? ` (跨模块提示：${crossIssues.join(', ')})` : ''
  return { ok: true, message: `${meta.entity}已登记${extraMsg}` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const domain = domainFor(key)
  const target = domain.actionTarget(action)
  if (!target) return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  const current = rows[index]
  // 领域守卫：终态隔离、可证实性、状态机前置条件都不允许在共享页面里绕过。
  const guard = typeof domain.guardAction === 'function' ? domain.guardAction(action, current) : null
  if (guard && !guard.ok) return guard
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const pending = typeof domain.isPending === 'function'
    ? domain.isPending(target)
    : target !== meta.statuses[meta.statuses.length - 1] && target !== '已确认'
  const abnormal = typeof domain.isAbnormal === 'function'
    ? domain.isAbnormal(action, target)
    : NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb))
  const updated: EntryRow = {
    ...current,
    status: target,
    pending,
    abnormal,
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)

  // 跨模块联动: 确认剖面后同步更新基线
  if (key === 'profile' && action === '确认剖面') {
    syncBaselineOnProfileConfirm(updated)
  }
  if (key === 'bundle' && action === '确认捆包') {
    syncChunksOnBundleConfirm(updated)
  }
  // 浏览器测量草稿的每个动作都要在原请求/新草稿上留下可追查回执。
  if (key === 'measure') {
    const sideEffect = applyMeasureSideEffect(action, updated, current)
    if (sideEffect && !sideEffect.ok) return sideEffect
  }

  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

function nowStamp(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ')
}

function appendNote(row: EntryRow, receipt: string): EntryRow {
  const prev = String(row['附注'] || '').trim()
  return { ...row, '附注': prev ? `${prev}｜${receipt}` : receipt }
}

/**
 * 测量草稿动作对加载时序的回执编排。
 * 不变量：原请求行的“观测终态”只有在「凭样本办结」时，凭可证实样本改为已观测；
 * 另发测量只把原请求转入“终态缺失”，新测量是独立的新草稿、新图册观察，
 * 绝不回填原请求的终态。
 */
function applyMeasureSideEffect(action: string, draft: EntryRow, previous: EntryRow): ActionResult | null {
  const requestRef = String(draft['关联请求编号'] || '').trim()
  const receiptBase = `回执[${nowStamp()}] 草稿${draft['草稿编号']}（${draft['来源图册']}）${action}`
  const waterfallRows = listRows('waterfall')
  const sourceIndex = waterfallRows.findIndex(
    (row) => String(row['请求编号'] || '').trim() === requestRef || String(row['登记编号'] || '').trim() === requestRef,
  )

  if (action === '恢复草稿') {
    if (sourceIndex < 0) return { ok: false, message: `关联请求${requestRef}不存在，恢复失败` }
    const source = appendNote(
      { ...waterfallRows[sourceIndex], status: '待确认', pending: true, abnormal: true },
      `${receiptBase}：页面在途关闭后恢复，列为时序复查待办，原浏览器仍未见终态`,
    )
    const next = [...waterfallRows]
    next[sourceIndex] = source
    saveRows('waterfall', next)
    return null
  }

  if (action === '领用草稿') {
    if (sourceIndex < 0) return { ok: false, message: `关联请求${requestRef}不存在，领用失败` }
    const source = appendNote(waterfallRows[sourceIndex], `${receiptBase}：复查人领用，领用不代表原请求已结束`)
    const next = [...waterfallRows]
    next[sourceIndex] = source
    saveRows('waterfall', next)
    return null
  }

  if (action === '重开申请') {
    if (sourceIndex < 0) return { ok: false, message: `关联请求${requestRef}不存在，重开失败` }
    const source = appendNote(
      waterfallRows[sourceIndex],
      `${receiptBase}：原申请重开，凭仍可追查的真实样本继续处置`,
    )
    const next = [...waterfallRows]
    next[sourceIndex] = source
    saveRows('waterfall', next)
    return null
  }

  if (action === '凭样本办结') {
    if (sourceIndex < 0) return { ok: false, message: `关联请求${requestRef}不存在，办结失败` }
    // 仅当样本可证实时才允许把原请求标记为已观测终态——依据是重开后追查的真实样本，
    // 而不是新图册里后来成功的那笔并发观察。
    const source = appendNote(
      {
        ...waterfallRows[sourceIndex],
        观测终态: '已观测终态',
        status: '已确认',
        pending: false,
        abnormal: false,
      },
      `${receiptBase}：凭可追查真实样本证实结束并办结，非并发观察代办`,
    )
    const next = [...waterfallRows]
    next[sourceIndex] = source
    saveRows('waterfall', next)
    return null
  }

  if (action === '另发测量') {
    if (sourceIndex >= 0) {
      // 旧首开与未见终态的旧请求保留在清单里，只转入“终态缺失”，不消失。
      const source = appendNote(
        { ...waterfallRows[sourceIndex], status: '终态缺失', pending: true, abnormal: true },
        `${receiptBase}：既有回执确认需另发一次测量，原请求保留为终态缺失`,
      )
      const next = [...waterfallRows]
      next[sourceIndex] = source
      saveRows('waterfall', next)
    }
    // 新发测量是新图册里的独立观察，生成独立草稿，不回填旧请求终态。
    const measureRows = listRows('measure')
    const newId = Math.max(0, ...measureRows.map((row) => Number(row.id) || 0)) + 1
    const seq = newId.toString().padStart(4, '0')
    const followUp: EntryRow = {
      id: newId,
      草稿编号: `MEAS-${seq}`,
      来源图册: 'DOC-NEW-B',
      页面URL: String(draft['页面URL'] || ''),
      请求路径: String(draft['请求路径'] || ''),
      关联请求编号: '',
      首开时刻: nowStamp(),
      观测终态: '未见终态',
      经办人: String(draft['经办人'] || ''),
      附注: `另发测量：针对草稿${draft['草稿编号']}原请求路径重新发起，独立观察，不代办原请求终态`,
      status: '草稿',
      pending: true,
      abnormal: false,
    }
    saveRows('measure', [...measureRows, followUp])
    return null
  }

  if (action === '撤回记录') {
    if (sourceIndex >= 0) {
      const source = appendNote(waterfallRows[sourceIndex], `${receiptBase}：草稿撤回，原请求记录仍保留备查`)
      const next = [...waterfallRows]
      next[sourceIndex] = source
      saveRows('waterfall', next)
    }
    return null
  }
  return null
}

function syncBaselineOnProfileConfirm(profile: EntryRow): void {
  const version = String(profile['生效版本'] || '').trim()
  if (!version) return
  const baselines = listRows('baseline')
  const hasBaseline = baselines.some(row => String(row['基线版本'] || '') === version)
  if (!hasBaseline) {
    const newId = Math.max(0, ...baselines.map(r => Number(r.id) || 0)) + 1
    const baselineEntry: EntryRow = {
      id: newId,
      基线版本: version,
      测量指标: 'profile_confirm_auto',
      基线数值: '0',
      登记编号: `BASE-${String(newId).padStart(4, '0')}`,
      负责人: String(profile['负责人'] || 'system'),
      生效版本: version,
      附注: `由${profile['剖面名称']}确认时自动生成`,
      status: '草稿',
      pending: true,
      abnormal: false,
    }
    saveRows('baseline', [...baselines, baselineEntry])
  }
}

function syncChunksOnBundleConfirm(bundle: EntryRow): void {
  const bundleName = String(bundle['捆包名称'] || '').trim()
  if (!bundleName) return
  const chunks = listRows('chunk')
  const affectedChunks = chunks.filter(row => String(row['所属捆包'] || '').includes(bundleName))
  if (!affectedChunks.length) return
  const updatedChunks = chunks.map(row => {
    if (String(row['所属捆包'] || '').includes(bundleName) && row.status === '草稿') {
      return { ...row, status: '待确认', pending: true }
    }
    return row
  })
  saveRows('chunk', updatedChunks)
}

export function batchCreate(key: string, entries: Record<string, string>[]): { results: ActionResult[]; successCount: number } {
  const results: ActionResult[] = []
  let successCount = 0
  for (const entry of entries) {
    const result = createEntry(key, entry)
    results.push(result)
    if (result.ok) successCount++
  }
  return { results, successCount }
}

export function batchAction(key: string, action: string): { results: ActionResult[]; successCount: number } {
  const rows = listRows(key)
  const results: ActionResult[] = []
  let successCount = 0
  for (const row of rows) {
    if (row.status === '草稿') {
      const result = runAction(key, Number(row.id), action)
      results.push(result)
      if (result.ok) successCount++
    }
  }
  return { results, successCount }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(key: string, filters: Record<string, string> = {}): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => String(row[field] ?? '')), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function exportAllModules(): { filename: string; content: string } {
  const allModuleRows = allRows()
  const lines: string[] = ['module,id,status,']
  for (const [key, rows] of Object.entries(allModuleRows)) {
    const meta = moduleMeta(key)
    if (!lines.length) lines.push(`module,id,${meta.fields.join(',')},status`)
    for (const row of rows) {
      lines.push([key, row.id, ...meta.fields.map(f => String(row[f] ?? '')), row.status].map(csvCell).join(','))
    }
  }
  return { filename: 'all-modules-export.csv', content: `\uFEFF${lines.join('\n')}` }
}

export function exportJSON(key: string, filters: Record<string, string> = {}): string {
  const rows = filterRows(listRows(key), filters)
  return JSON.stringify({ module: key, exportedAt: new Date().toISOString(), count: rows.length, rows }, null, 2)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}

export function crossModuleAnalysis(): { key: string; name: string; crossCheckCount: number }[] {
  const modules = [...MODULE_BY_KEY.values()]
  return modules.map(meta => {
    const rows = listRows(meta.key)
    let crossCheckCount = 0
    const domain = domainFor(meta.key)
    if (domain.validateCrossModule) {
      for (const row of rows) {
        const values: Record<string, string> = {}
        for (const field of meta.fields) {
          values[field] = String(row[field] ?? '')
        }
        const issues = domain.validateCrossModule(values)
        crossCheckCount += issues.length
      }
    }
    return { key: meta.key, name: meta.name, crossCheckCount }
  })
}

export function detectAnomalies(key: string): { rowId: number; message: string }[] {
  const domain = domainFor(key)
  if (domain.detectAnomalies) {
    return domain.detectAnomalies(listRows(key))
  }
  return []
}

export function getAggregations(key: string): Record<string, unknown> | null {
  const domain = domainFor(key)
  if (domain.aggregations) {
    return domain.aggregations(listRows(key))
  }
  return null
}