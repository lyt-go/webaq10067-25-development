import type { ActionResult, EntryRow } from '@/data/types'
import { listRows } from '@/data/local-store'

export const MODULE = 'measure'
export const ENTITY = '浏览器测量草稿'
export const NAME = '浏览器测量草稿'
export const OPERATION_TERM = '恢复草稿'
export const FIELDS = ['草稿编号', '来源图册', '页面URL', '请求路径', '关联请求编号', '首开时刻', '观测终态', '经办人', '附注']
export const REQUIRED_FIELDS = ['草稿编号', '来源图册', '页面URL', '请求路径', '首开时刻']
export const STATUS_ORDER = ['草稿', '已恢复', '已领用', '已重开', '待补测', '已办结', '已撤回']
export const ACTION_RULES: Record<string, string> = {
  恢复草稿: '已恢复',
  领用草稿: '已领用',
  重开申请: '已重开',
  凭样本办结: '已办结',
  另发测量: '待补测',
  撤回记录: '已撤回',
}

// 原请求被浏览器重新观测到的终态之外，关闭页面时能证实的只有“未见终态”。
export const TERMINAL_OBSERVED = '已观测终态'
export const TERMINAL_MISSING = '未见终态'
const TERMINAL_VALUES = [TERMINAL_OBSERVED, TERMINAL_MISSING]

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

// 终态之外的状态都仍需经办人/复查人继续处理。
export function isPending(status: string): boolean {
  return status !== '已办结' && status !== '已撤回'
}

// 待补测与撤回属于异常关注项；“未见终态”本身通过加载时序异常检测体现。
export function isAbnormal(action: string, _target: string): boolean {
  return action === '另发测量' || action.startsWith('撤回')
}

/** 按关联请求编号找到可证实的原始加载时序请求。 */
export function findSourceRequest(requestRef: string): EntryRow | undefined {
  const ref = requestRef.trim()
  if (!ref) return undefined
  return listRows('waterfall').find(
    (row) => String(row['请求编号'] || '').trim() === ref || String(row['登记编号'] || '').trim() === ref,
  )
}

/**
 * 动作前置守卫。核心约束：
 * - 恢复/领用只接受可证实、且浏览器未观测到终态的原请求；
 * - 重开只针对已领用草稿；办结只针对已重开且样本仍可追查的草稿；
 * - 另发测量同样只允许发生在未见终态的原请求上；
 * - 已办结/已撤回是留痕终态，不再改写。
 */
export function guardAction(action: string, row: EntryRow): ActionResult | null {
  const status = String(row.status)
  const requestRef = String(row['关联请求编号'] || '').trim()
  const observed = String(row['观测终态'] || '').trim()

  if (status === '已办结' || status === '已撤回') {
    return { ok: false, message: `草稿${row['草稿编号']}已处于「${status}」，已证实的首开与请求记录不能消失或改写` }
  }

  switch (action) {
    case '恢复草稿': {
      if (status !== '草稿') {
        return { ok: false, message: `只有「草稿」状态的测量草稿可以恢复，当前为「${status}」` }
      }
      if (!requestRef) {
        return { ok: false, message: '恢复需要先填写可证实的关联请求编号，人工记录无法直接恢复' }
      }
      const source = findSourceRequest(requestRef)
      if (!source) {
        return { ok: false, message: `关联请求${requestRef}在加载时序中不存在，经办人只能从可证实的原请求中选择` }
      }
      if (String(source['观测终态'] || '').trim() === TERMINAL_OBSERVED) {
        return { ok: false, message: `原请求${requestRef}已有浏览器观测到的终态，按常规复查流程处理，无需恢复草稿` }
      }
      return null
    }
    case '领用草稿': {
      if (status !== '已恢复') {
        return { ok: false, message: `只有「已恢复」的草稿可以领用，当前为「${status}」` }
      }
      const source = findSourceRequest(requestRef)
      if (!source) {
        return { ok: false, message: `关联请求${requestRef}已无法在加载时序中追查，不能领用` }
      }
      if (String(source['观测终态'] || '').trim() === TERMINAL_OBSERVED) {
        // 后来被浏览器观测到的终态属于新观察，不能替原浏览器办成已结束。
        return { ok: false, message: `原请求${requestRef}的终态是后来才被浏览器观测到的，不能据此把原浏览器的请求办成已结束` }
      }
      return null
    }
    case '重开申请': {
      if (status !== '已领用') {
        return { ok: false, message: `只有「已领用」的草稿可以重开原申请，当前为「${status}」` }
      }
      if (!findSourceRequest(requestRef)) {
        return { ok: false, message: `关联请求${requestRef}已无法追查，缺少重开所需的真实样本` }
      }
      return null
    }
    case '凭样本办结': {
      if (status !== '已重开') {
        return { ok: false, message: `只有「已重开」的申请可以凭可证实样本办结，当前为「${status}」` }
      }
      const source = findSourceRequest(requestRef)
      if (!source) {
        return { ok: false, message: `关联请求${requestRef}已无法追查，不能凭样本办结；如仍需结果请改走另发测量` }
      }
      return null
    }
    case '另发测量': {
      if (status !== '已领用' && status !== '已重开') {
        return { ok: false, message: `只有「已领用」或「已重开」的草稿可以另发测量，当前为「${status}」` }
      }
      const source = findSourceRequest(requestRef)
      if (source && String(source['观测终态'] || '').trim() === TERMINAL_OBSERVED) {
        return { ok: false, message: `原请求${requestRef}已被浏览器观测到终态，无需另发测量` }
      }
      return null
    }
    case '撤回记录': {
      if (status !== '草稿') {
        return { ok: false, message: `已恢复或已领用的草稿含有可证实的首开与原请求记录，不能撤回；只能办结或另发测量留痕` }
      }
      return null
    }
    default:
      return null
  }}

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  const warnings: string[] = []
  const draftId = (values['草稿编号'] || '').trim()
  if (draftId && !/^MEAS-\d{4}$/.test(draftId)) {
    warnings.push('草稿编号格式应为MEAS-XXXX')
  }
  const drafts = listRows(MODULE)
  if (draftId && drafts.some((row) => row['草稿编号'] === draftId)) {
    warnings.push(`草稿编号 ${draftId} 已被使用`)
  }
  const url = (values['页面URL'] || '').trim()
  if (url && !/^https?:\/\/.+/.test(url)) {
    warnings.push('页面URL应以http://或https://开头')
  }
  const terminal = (values['观测终态'] || '').trim()
  if (terminal && !TERMINAL_VALUES.includes(terminal)) {
    warnings.push(`观测终态只允许填写「${TERMINAL_OBSERVED}」或「${TERMINAL_MISSING}」`)
  }
  const requestRef = (values['关联请求编号'] || '').trim()
  if (requestRef) {
    if (!/^WATE-\d{4}$/.test(requestRef)) {
      warnings.push('关联请求编号格式应为WATE-XXXX')
    } else if (!findSourceRequest(requestRef)) {
      warnings.push(`关联请求${requestRef}在加载时序中不存在，恢复与领用将被拦截`)
    }
  }
  return missing.length ? missing : warnings
}

export function aggregations(rows: EntryRow[]) {
  const byStatus = Object.fromEntries(STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]))
  const awaitingReview = rows.filter((row) => ['已恢复', '已领用', '已重开'].includes(String(row.status))).length
  const unresolvedTerminal = rows.filter((row) => String(row['观测终态']) === TERMINAL_MISSING && row.status !== '已办结').length
  const reopened = rows.filter((row) => row.status === '已重开').length
  const remeasured = rows.filter((row) => row.status === '待补测').length
  const closed = rows.filter((row) => row.status === '已办结').length
  return {
    totalDrafts: rows.length,
    byStatus,
    awaitingReview,
    unresolvedTerminal,
    reopenedApplications: reopened,
    remeasureIssued: remeasured,
    closedDrafts: closed,
  }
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
  for (const row of rows) {
    if (String(row['观测终态'] || '') === TERMINAL_MISSING && row.status !== '已办结') {
      anomalies.push({
        rowId: Number(row.id),
        message: `草稿${row['草稿编号']}关联的原请求${row['关联请求编号'] || '(未填)'}始终未见浏览器终态，需重开处置或另发测量`,
      })
    }
    const requestRef = String(row['关联请求编号'] || '').trim()
    if (requestRef && !findSourceRequest(requestRef)) {
      anomalies.push({ rowId: Number(row.id), message: `草稿${row['草稿编号']}的关联请求${requestRef}无法在加载时序中追查` })
    }
  }
  return anomalies
}
