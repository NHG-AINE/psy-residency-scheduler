import assert from 'node:assert/strict'
import test from 'node:test'
import type { PointerEvent } from 'react'
import { dragMonthRange, gripMonthAt, gripRange, nearestMonth } from '../src/lib/month-range-drag.ts'

test('snaps through brush gaps and stays on the nearest end when overshooting', () => {
  const points = [
    { month: 'Jul', x: 20, y: 20 }, { month: 'Aug', x: 64, y: 20 },
    { month: 'Jan', x: 20, y: 66 }, { month: 'Feb', x: 64, y: 66 },
  ]
  assert.equal(nearestMonth(points, 45, 43), 'Aug')
  assert.equal(nearestMonth(points, 45, 44), 'Feb')
  assert.equal(nearestMonth(points, -40, 130), 'Jan')
  assert.equal(nearestMonth(points, 140, 0), 'Aug')
})

test('crossing either grip holds the opposite boundary even across a year change', () => {
  const dates = ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05']
  const [nov, dec, jan, , mar, apr, may] = dates
  assert.deepEqual([mar, jan, dec, nov, mar].map(month => gripRange(dates, 'last', jan, month)),
    [[jan, mar], [jan, jan], [dec, dec], [nov, dec], [jan, mar]])
  assert.deepEqual([jan, mar, apr, may, jan].map(month => gripRange(dates, 'first', mar, month)),
    [[jan, mar], [mar, mar], [apr, apr], [apr, may], [jan, mar]])

  const points = ['Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'].map((month, index) => ({ month, x: index * 40 }))
  assert.equal(gripMonthAt(points, 'last', points[5], points[3], 220, 30), 'Nov')
  assert.equal(gripMonthAt(points, 'first', points[3], points[5], 100, 290), 'May')
  assert.equal(gripMonthAt(points, 'last', points[5], points[3], 220, 180), 'Feb')
  assert.equal(gripMonthAt(points, 'first', points[3], points[3], 143, 143), 'Jan')
})

test('a grip stays put on press and commits the release point even before the next frame', t => {
  let callback: FrameRequestCallback | undefined
  const frames = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  t.after(() => Object.assign(globalThis, frames))
  globalThis.requestAnimationFrame = next => { callback = next; return 1 }
  globalThis.cancelAnimationFrame = () => { callback = undefined }

  class CaptureTarget extends EventTarget {
    captured: number | undefined
    ownerDocument = { defaultView: new EventTarget() }
    setPointerCapture(pointer: number) { this.captured = pointer }
  }
  const capture = new CaptureTarget()
  const updated: string[] = []
  const dragging: boolean[] = []
  let interrupted = 0
  const emit = (type: string, x: number) => capture.dispatchEvent(Object.assign(new Event(type), {
    clientX: x, clientY: 0, pointerId: 7,
  }))
  const start = () => dragMonthRange({ button: 0, isPrimary: true, pointerId: 7, preventDefault() {} } as PointerEvent<HTMLElement>,
    capture as unknown as HTMLElement, {
      monthAt: x => x < 50 ? 'Jul' : x < 100 ? 'Aug' : 'Sep',
      update: month => updated.push(month), onDrag: active => dragging.push(active),
      onCancel: () => { interrupted++ },
    })
  start()
  assert.equal(capture.captured, 7)
  assert.deepEqual(updated, [])
  emit('pointermove', 50)
  emit('pointermove', 80)
  callback?.(16)
  emit('pointermove', 90)
  callback?.(32)
  emit('pointerup', 110)
  assert.deepEqual(updated, ['Aug', 'Sep'])
  assert.deepEqual(dragging, [true, false])
  assert.equal(callback, undefined)

  for (const interrupt of [
    () => emit('pointercancel', 0),
    () => emit('lostpointercapture', 0),
    () => capture.ownerDocument.defaultView.dispatchEvent(new Event('blur')),
    () => {
      const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })
      capture.ownerDocument.defaultView.dispatchEvent(escape)
      assert.equal(escape.defaultPrevented, true)
    },
    (stop?: () => void) => stop?.(),
  ]) {
    const stop = start()
    emit('pointermove', 0)
    interrupt(stop)
    assert.equal(callback, undefined)
    assert.deepEqual(updated, ['Aug', 'Sep'])
    assert.deepEqual(dragging.slice(-2), [true, false])
  }
  assert.equal(interrupted, 5)
})
