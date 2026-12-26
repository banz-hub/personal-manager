/**
 * コマの選択から、シフトの時刻とコマ数を決める。
 *
 * 塾のシフトは「B と C を担当」のように、コマ単位で決まることが多い。
 * コマを選べば在校時間（授業の前後を含む）が自動で入るようにして、
 * 毎回 16:20 と 19:55 を打ち直さなくてよくする。
 */

import type { ClassSlot, EventItem, Job } from '../types'
import { fromMinutes, toMinutes } from './date'
import { newId } from './id'

/** 授業の前後にどれだけ在校するか（未設定なら個別指導塾でよくある値） */
export function attendPadding(job: Job): { before: number; after: number } {
  return {
    before: job.attendBeforeMinutes ?? 10,
    after: job.attendAfterMinutes ?? 20,
  }
}

export interface SlotSelection {
  /** 選んだコマ（時刻順） */
  slots: ClassSlot[]
  /** 授業の開始・終了 */
  classStart: string
  classEnd: string
  /** 在校時間（授業の前後を含む） */
  start: string
  end: string
  /** 授業として拘束される時間 */
  classSpanMinutes: number
  /** 在校時間 */
  stayMinutes: number
}

/** 選んだコマから、在校時間とコマ数を割り出す。1つも選ばれていなければ null */
export function selectionFor(job: Job, slotIds: string[]): SlotSelection | null {
  const all = job.classSlots ?? []
  const slots = all
    .filter((s) => slotIds.includes(s.id))
    .sort((a, b) => toMinutes(a.start) - toMinutes(b.start))
  if (slots.length === 0) return null

  const classStartMin = toMinutes(slots[0].start)
  const classEndMin = Math.max(...slots.map((s) => toMinutes(s.end)))
  const { before, after } = attendPadding(job)

  return {
    slots,
    classStart: slots[0].start,
    classEnd: fromMinutes(classEndMin),
    start: fromMinutes(classStartMin - before),
    end: fromMinutes(classEndMin + after),
    classSpanMinutes: classEndMin - classStartMin,
    stayMinutes: classEndMin + after - (classStartMin - before),
  }
}

export interface ShiftBlock {
  slotIds: string[]
  /** このまとまりの名前（「XY」） */
  label: string
  start: string
  end: string
}

/**
 * 選んだコマを、続けて働くまとまりに分ける（XYABC → XY と ABC）。
 *
 * **間が空いたところは休憩で、勤務ではない**（2026-12-26 に本人の指定）。
 * 前のまとまりの在校が終わってから次の在校が始まるまでに間があれば、そこで切る。
 * 5 分の休み時間のように在校時間が重なる並びは切らない。
 *
 * 授業の前後の在校（10 分と 20 分）が付くのは**その日の両端だけ。**
 * 間の側は授業の終わりと始まりちょうどで切る（XY は 12:05 まで、ABC は 14:55 から）。
 *
 * start / end を渡すと、その日の実際の入りと上がりを両端に使う。
 * 時刻を手で直してあってコマと合わないときは、分けずに 1 つのまま返す。
 */
export function shiftBlocks(
  job: Job,
  slotIds: string[],
  start?: string,
  end?: string,
): ShiftBlock[] {
  const all = selectionFor(job, slotIds)
  if (!all) return []
  const { before, after } = attendPadding(job)

  const groups: ClassSlot[][] = []
  let lastEnd = -Infinity
  for (const slot of all.slots) {
    const from = toMinutes(slot.start)
    if (groups.length === 0 || from - before > lastEnd + after) groups.push([slot])
    else groups[groups.length - 1].push(slot)
    lastEnd = Math.max(lastEnd, toMinutes(slot.end))
  }

  const blocks = groups.map((slots) => {
    const ids = slots.map((s) => s.id)
    const part = selectionFor(job, ids) as SlotSelection
    return { slotIds: ids, label: slotLabels(slots), start: part.classStart, end: part.classEnd }
  })
  const first = blocks[0]
  const last = blocks[blocks.length - 1]
  const from = start ?? all.start
  const to = end ?? all.end
  if (
    blocks.length > 1 &&
    (toMinutes(from) >= toMinutes(first.end) || toMinutes(to) <= toMinutes(last.start))
  ) {
    return [{ slotIds: all.slots.map((s) => s.id), label: slotLabels(all.slots), start: from, end: to }]
  }
  first.start = from
  last.end = to
  return blocks
}

/**
 * 間の空いたバイトの予定を、まとまりごとの予定に分ける。分けるところが無ければそのまま返す。
 *
 * 2 件目からの id は元の id から作る。読むたびに同じ id になるので、何度通しても増えない。
 */
export function splitShift(event: EventItem, jobs: Job[]): EventItem[] {
  const job = event.category === 'baito' ? jobs.find((j) => j.id === event.jobId) : undefined
  if (!job || !event.classSlotIds?.length) return [event]
  const blocks = shiftBlocks(job, event.classSlotIds, event.start, event.end)
  if (blocks.length < 2) return [event]

  const auto = isAutoShiftTitle(event.title, job)
  return blocks.map((b, i) => ({
    ...event,
    id: i === 0 ? event.id : `${event.id}-${i + 1}`,
    title: auto ? b.label : event.title,
    start: b.start,
    end: b.end,
    classSlotIds: b.slotIds,
    classCount: b.slotIds.length,
    // 間の時間はもう勤務に入っていないので、休憩としては引かない
    breakMinutes: undefined,
    ...(event.sourceUid && i > 0 ? { sourceUid: `${event.sourceUid}/${i + 1}` } : {}),
  }))
}

/**
 * 同じ日に同じバイトが 2 件以上あるとき、間の側に付いた前後の在校を外す。
 * 自動で入った時刻（授業の 10 分前・20 分後）だけを直し、手で直した時刻には触らない。
 */
function trimInnerEdges(events: EventItem[], jobs: Job[]): EventItem[] {
  const days = new Map<string, EventItem[]>()
  for (const e of events) {
    if (e.category !== 'baito' || !e.jobId || !e.classSlotIds?.length) continue
    const key = `${e.date}|${e.jobId}`
    days.set(key, [...(days.get(key) ?? []), e])
  }
  const changed = new Map<string, EventItem>()
  for (const list of days.values()) {
    const job = jobs.find((j) => j.id === list[0].jobId)
    if (!job || list.length < 2) continue
    list.sort((a, b) => toMinutes(a.start) - toMinutes(b.start))
    list.forEach((e, i) => {
      const s = selectionFor(job, e.classSlotIds ?? [])
      if (!s) return
      const start = i > 0 && e.start === s.start ? s.classStart : e.start
      const end = i < list.length - 1 && e.end === s.end ? s.classEnd : e.end
      if (start !== e.start || end !== e.end) changed.set(e.id, { ...e, start, end })
    })
  }
  return events.map((e) => changed.get(e.id) ?? e)
}

/** 予定の一覧まるごと。すでに分けた 2 件目があれば、それを残して二重にしない */
export function splitShifts(events: EventItem[], jobs: Job[]): EventItem[] {
  const ids = new Set(events.map((e) => e.id))
  return trimInnerEdges(
    events.flatMap((e) => splitShift(e, jobs).filter((p) => p.id === e.id || !ids.has(p.id))),
    jobs,
  )
}

/**
 * 予定を 1 件保存する。間の空いたバイトは、まとまりごとに分けて入れる。
 * 前に分けた 2 件目が同じ日に残っていれば、増やさずに置き換える。
 */
export function saveShift(events: EventItem[], event: EventItem, jobs: Job[]): EventItem[] {
  const parts = splitShift(event, jobs).map((p) => {
    // 前の 2 件目を別の日へ動かしてあったら、それは別の勤務なので上書きしない
    const old = events.find((e) => e.id === p.id)
    return p.id !== event.id && old && old.date !== p.date ? { ...p, id: newId('ev') } : p
  })
  const next = new Map(parts.map((p) => [p.id, p]))
  const kept = events.map((e) => {
    const p = next.get(e.id)
    next.delete(e.id)
    return p ?? e
  })
  return trimInnerEdges([...kept, ...next.values()], jobs)
}

/** コマの並びから、次のコマを作るときの初期値（前のコマの終わりから5分後に90分） */
export function nextSlotDraft(slots: ClassSlot[]): ClassSlot {
  const last = [...slots].sort((a, b) => toMinutes(a.start) - toMinutes(b.start)).pop()
  const startMin = last ? toMinutes(last.end) + 5 : 9 * 60
  return {
    id: newId('cs'),
    label: '',
    start: fromMinutes(startMin),
    end: fromMinutes(startMin + 90),
  }
}

/**
 * 個別指導塾でよくあるコマ割りのひな型（利用者に確認済みの実例）。
 * 90分授業のあいだに5分の間隔が入る並びで、A(16:25終) と B(16:30始) がつながる。
 */
export const DEFAULT_CLASS_SLOTS: ClassSlot[] = [
  { id: 'slot-x', label: 'X', start: '09:00', end: '10:30' },
  { id: 'slot-y', label: 'Y', start: '10:35', end: '12:05' },
  { id: 'slot-a', label: 'A', start: '14:55', end: '16:25' },
  { id: 'slot-b', label: 'B', start: '16:30', end: '18:00' },
  { id: 'slot-c', label: 'C', start: '18:05', end: '19:35' },
  { id: 'slot-d', label: 'D', start: '19:40', end: '21:10' },
]

/**
 * 選んだコマの呼び名を並べる。
 * 1 文字ずつの呼び名（A/B/C…）なら「BCD」とつなげ、長い呼び名なら「朝・夜」と点で区切る。
 */
export function slotLabels(slots: ClassSlot[]): string {
  const labels = slots.map((s) => s.label.trim()).filter(Boolean)
  if (labels.length === 0) return ''
  return labels.every((l) => [...l].length === 1) ? labels.join('') : labels.join('・')
}

/**
 * コマから予定の名前を作る（「BCD」）。
 *
 * **何コマ目に出るかを、予定の名前だけで分かるようにするため。**
 * カレンダーでは名前しか見えないので、開かないと分からないと意味がない。
 * はじめは「バイト BCD」と付けていたが、**バイトかどうかは色で分かる**ので
 * コマだけにした（2026-10-27 に本人の指定）。名前の場所は狭いので、要らない字を置かない。
 * コマを 1 つも選んでいなければ空（種類の名前「バイト」がそのまま出る）。
 */
export function shiftTitle(job: Job, slotIds: string[]): string {
  const picked = selectionFor(job, slotIds)
  return picked ? slotLabels(picked.slots) : ''
}

/** 以前の書き方「バイト BCD」から、コマだけを取り出す。古い書き方でなければ null */
export function shiftLabelsOf(title: string): string | null {
  const m = title.trim().match(/^バイト[\s　]+(.+)$/)
  return m ? m[1].trim() : null
}

/**
 * その名前を、こちらが自動で付けたものとみなしてよいか。
 * 自分で書いた名前（「明光 テスト対策」など）は書き換えない。
 *
 * コマの呼び名だけでできた名前（「BCD」「朝・夜勤」）も自動とみなす。
 * そうしないと、コマを選び直したときに名前が古いまま残る。
 */
export function isAutoShiftTitle(title: string, job?: Job): boolean {
  const t = title.trim()
  if (t === '') return true
  // 以前は「バイト BCD」と付けていた
  if (/^バイト(\s|　|$)/.test(t)) return true
  if (!job) return false
  const labels = (job.classSlots ?? []).map((s) => s.label.trim()).filter(Boolean)
  if (labels.length === 0) return false
  const parts = t.includes('・') ? t.split('・') : [...t]
  return parts.every((p) => labels.includes(p.trim()))
}
