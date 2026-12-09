import type { ActionResult, EntryRow } from '@/data/types'

import * as profile from './profile'
import * as bundle from './bundle'
import * as chunk from './chunk'
import * as waterfall from './waterfall'
import * as measure from './measure'
import * as scriptcost from './scriptcost'
import * as layout from './layout'
import * as paint from './paint'
import * as cache from './cache'
import * as prefetch from './prefetch'
import * as font from './font'
import * as image from './image'
import * as thirdparty from './thirdparty'
import * as dom from './dom'
import * as lazy from './lazy'
import * as tree from './tree'
import * as report from './report'
import * as baseline from './baseline'
import * as compare from './compare'

/**
 * 各业务领域模块统一实现的接口。核心六项必选；
 * 跨模块校验、动作守卫与自定义状态判定为可选，由 local-service 按存在性调用。
 */
export interface DomainModule {
  validate(values: Record<string, string>): string[]
  actionTarget(action: string): string | undefined
  aggregations(rows: EntryRow[]): Record<string, unknown>
  domainSnapshot(rows: EntryRow[]): unknown
  detectAnomalies(rows: EntryRow[]): { rowId: number; message: string }[]
  validateCrossModule?(values: Record<string, string>): string[]
  guardAction?(action: string, row: EntryRow): ActionResult | null
  isPending?(targetStatus: string): boolean
  isAbnormal?(action: string, targetStatus: string): boolean
}

const DOMAINS: Record<string, DomainModule> = {
  profile,
  bundle,
  chunk,
  waterfall,
  measure,
  scriptcost,
  layout,
  paint,
  cache,
  prefetch,
  font,
  image,
  thirdparty,
  dom,
  lazy,
  tree,
  report,
  baseline,
  compare,
}

export function domainFor(key: string): DomainModule {
  const domain = DOMAINS[key]
  if (!domain) throw new Error(`没有登记名为 ${key} 的本地领域模块`)
  return domain
}
