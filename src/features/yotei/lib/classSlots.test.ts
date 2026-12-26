import { describe, expect, it } from 'vitest'
import type { EventItem, Job } from '../types'
import {
  DEFAULT_CLASS_SLOTS,
  isAutoShiftTitle,
  saveShift,
  selectionFor,
  shiftBlocks,
  shiftLabelsOf,
  shiftTitle,
  slotLabels,
  splitShifts,
} from './classSlots'
import { shiftPays } from './payroll'

const JOB: Job = {
  id: 'j1',
  name: '明光義塾',
  payType: 'perClass',
  hourlyYen: 0,
  nightRate: 1,
  classSlots: DEFAULT_CLASS_SLOTS,
} as Job

const idsOf = (...labels: string[]) =>
  DEFAULT_CLASS_SLOTS.filter((s) => labels.includes(s.label)).map((s) => s.id)

describe('コマから予定の名前を作る', () => {
  it('コマだけを名前にする（バイトかどうかは色で分かる）', () => {
    expect(shiftTitle(JOB, idsOf('B', 'C', 'D'))).toBe('BCD')
    expect(shiftTitle(JOB, idsOf('X'))).toBe('X')
    // 以前の「バイト BCD」には戻さない
    expect(shiftTitle(JOB, idsOf('B', 'C', 'D'))).not.toContain('バイト')
  })

  it('選んだ順ではなく、時刻の早い順に並べる', () => {
    expect(shiftTitle(JOB, idsOf('D', 'B', 'C'))).toBe('BCD')
  })

  it('長い呼び名は点で区切る', () => {
    const job = {
      ...JOB,
      classSlots: [
        { id: 'a', label: '朝', start: '09:00', end: '12:00' },
        { id: 'b', label: '夜勤', start: '18:00', end: '22:00' },
      ],
    } as Job
    expect(slotLabels(selectionFor(job, ['a', 'b'])!.slots)).toBe('朝・夜勤')
  })

  it('コマを選んでいなければ空（種類の名前がそのまま出る）', () => {
    expect(shiftTitle(JOB, [])).toBe('')
  })
})

describe('自分で書いた名前は書き換えない', () => {
  it('空と「バイト…」は自動とみなす', () => {
    expect(isAutoShiftTitle('')).toBe(true)
    expect(isAutoShiftTitle('バイト')).toBe(true)
    expect(isAutoShiftTitle('バイト BCD')).toBe(true)
    expect(isAutoShiftTitle('明光 テスト対策')).toBe(false)
    expect(isAutoShiftTitle('バイトの面接')).toBe(false)
  })

  it('コマの呼び名だけの名前も自動とみなす（選び直したら書き換わる）', () => {
    expect(isAutoShiftTitle('BCD', JOB)).toBe(true)
    expect(isAutoShiftTitle('X', JOB)).toBe(true)
    // コマにない字が混ざっていれば自分で書いたもの
    expect(isAutoShiftTitle('BC補講', JOB)).toBe(false)
    // コマの一覧を渡さなければ判断しない（書き換えない側に倒す）
    expect(isAutoShiftTitle('BCD')).toBe(false)
  })

  it('長い呼び名は点で区切ったものも自動とみなす', () => {
    const job = {
      ...JOB,
      classSlots: [
        { id: 'a', label: '朝', start: '09:00', end: '12:00' },
        { id: 'b', label: '夜勤', start: '18:00', end: '22:00' },
      ],
    } as Job
    expect(isAutoShiftTitle('朝・夜勤', job)).toBe(true)
    expect(isAutoShiftTitle('朝・保護者面談', job)).toBe(false)
  })
})

describe('古い名前を今の書き方に揃える', () => {
  it('「バイト BCD」からコマだけを取り出す', () => {
    expect(shiftLabelsOf('バイト BCD')).toBe('BCD')
    expect(shiftLabelsOf('バイト　朝・夜勤')).toBe('朝・夜勤')
  })

  it('コマの付いていないものと、自分で書いた名前は触らない', () => {
    expect(shiftLabelsOf('バイト')).toBe(null)
    expect(shiftLabelsOf('BCD')).toBe(null)
    expect(shiftLabelsOf('明光 テスト対策')).toBe(null)
  })
})

describe('間が空いたら勤務を分ける', () => {
  const ev = (patch: Partial<EventItem> = {}): EventItem => ({
    id: 'e',
    title: 'XYABC',
    category: 'baito',
    date: '2027-01-04',
    start: '08:50',
    end: '19:55',
    needsTravel: true,
    jobId: 'j1',
    classSlotIds: idsOf('X', 'Y', 'A', 'B', 'C'),
    classCount: 5,
    ...patch,
  })
  const spans = (list: EventItem[]) => list.map((e) => `${e.title} ${e.start}-${e.end}`)

  it('XYABC は XY と ABC になる', () => {
    expect(spans(splitShifts([ev()], [JOB]))).toEqual(['XY 08:50-12:05', 'ABC 14:55-19:55'])
  })

  it('続きのコマは分けず、途中のコマが抜けたところでは分ける', () => {
    expect(shiftBlocks(JOB, idsOf('A', 'B', 'C', 'D'))).toHaveLength(1)
    expect(shiftBlocks(JOB, idsOf('B', 'D')).map((b) => b.label)).toEqual(['B', 'D'])
  })

  it('直してある入りと上がりは残し、コマと合わない時刻なら分けない', () => {
    expect(spans(splitShifts([ev({ start: '08:30', end: '20:30' })], [JOB]))).toEqual([
      'XY 08:30-12:05',
      'ABC 14:55-20:30',
    ])
    expect(splitShifts([ev({ end: '12:00' })], [JOB])).toHaveLength(1)
  })

  it('何度通しても増えず、自分で書いた名前は残る', () => {
    const once = splitShifts([ev({ title: 'テスト対策' })], [JOB])
    expect(once.map((e) => e.title)).toEqual(['テスト対策', 'テスト対策'])
    expect(splitShifts(once, [JOB])).toEqual(once)
  })

  it('保存し直しても 2 件目を増やさない。別の日へ動かした 2 件目は上書きしない', () => {
    const saved = saveShift([], ev(), [JOB])
    expect(saveShift(saved, ev(), [JOB])).toHaveLength(2)
    const moved = saved.map((e) => (e.id === 'e-2' ? { ...e, date: '2027-01-09' } : e))
    const again = saveShift(moved, ev(), [JOB])
    expect(again).toHaveLength(3)
    expect(again.find((e) => e.id === 'e-2')?.date).toBe('2027-01-09')
  })

  it('前の版で分けた 2 件（12:25 まで / 14:45 から）は、間の側だけ直す', () => {
    const old = [
      ev({ title: 'XY', end: '12:25', classSlotIds: idsOf('X', 'Y') }),
      ev({ id: 'e-2', title: 'ABC', start: '14:45', classSlotIds: idsOf('A', 'B', 'C') }),
    ]
    expect(spans(splitShifts(old, [JOB]))).toEqual(['XY 08:50-12:05', 'ABC 14:55-19:55'])
    // 1 件だけの日は両端とも残る。手で直した時刻にも触らない
    expect(spans(splitShifts([old[0]], [JOB]))).toEqual(['XY 08:50-12:25'])
    const byHand = [{ ...old[0], end: '12:40' }, old[1]]
    expect(spans(splitShifts(byHand, [JOB]))[0]).toBe('XY 08:50-12:40')
  })

  it('日当がカバーする時間は 1 日に 1 回だけ引く', () => {
    const office = (patch: Partial<EventItem>) =>
      shiftPays(splitShifts([ev(patch)], [JOB]), JOB).reduce((sum, p) => sum + p.officeMinutes, 0)
    expect(office({})).toBe(0)
    // ふだんの上がり 19:55 から 20:30 までの 35 分が、そのまま事務になる
    expect(office({ end: '20:30' })).toBe(35)
    // 早く来たぶんも同じ
    expect(office({ start: '08:30' })).toBe(20)
    // 間の空かない日と、2 回切れる日でも同じ数え方になる
    const bc = { classSlotIds: idsOf('B', 'C'), start: '16:20' }
    expect(office({ ...bc, end: '19:55' })).toBe(0)
    expect(office({ ...bc, end: '20:30' })).toBe(35)
    const xad = { classSlotIds: idsOf('X', 'A', 'D') }
    expect(office({ ...xad, end: '21:30' })).toBe(0)
    expect(office({ ...xad, end: '22:05' })).toBe(35)
  })

  it('間は給与に入らず、日当と交通費は 1 日 1 回だけ', () => {
    const job = {
      ...JOB,
      nightStart: '22:00',
      nightEnd: '05:00',
      transportPaid: true,
      transportPerDayYen: 500,
    } as Job
    const pays = shiftPays(splitShifts([ev()], [job]), job)
    expect(pays.map((p) => p.workedMinutes)).toEqual([195, 300])
    expect(pays.map((p) => p.officeMinutes)).toEqual([0, 0])
    expect(pays.map((p) => p.allowanceYen)).toEqual([448, 0])
    expect(pays.map((p) => p.transportYen)).toEqual([500, 0])
    expect(pays.map((p) => p.classCount)).toEqual([2, 3])
  })
})
