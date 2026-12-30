import assert from 'node:assert/strict'
import test from 'node:test'
import { draftProgressLabel, draftTiming } from '../src/lib/draft-timing.ts'
import type { DraftSchedule } from '../src/lib/draft-schedule.ts'

test('reconnecting never sends a ready draft back to the finding phase', () => {
  const status = { ready: false, priority: undefined, hasRequests: false }
  assert.equal(draftProgressLabel(status, false), 'Finding a valid draft')
  assert.equal(draftProgressLabel({ ...status, ready: true, priority: 'initial_feasibility' }, false), 'Valid draft found')
  assert.equal(draftProgressLabel(null, true), 'Reconnecting to draft progress…')
  assert.equal(draftProgressLabel(status, true), 'Valid draft found')
  assert.equal(draftProgressLabel({ ...status, priority: 'capacity_overflow' }, true), 'Balancing capacity')
})

test('older drafts need no diagnostics and nested smaller-model time is not counted twice', () => {
  assert.deepEqual(draftTiming({} as DraftSchedule), [])
  const draft = { optimisation_stages: [{ priority: 'monthly_medicine_neurology_ratio', status: 'optimal', wall_time_seconds: 12, ratio_relaxation: { wall_time_seconds: 2 } }] }
  const stages = draftTiming(draft as DraftSchedule)
  assert.equal(stages.length, 1)
  assert.equal(stages[0].seconds, 12)
})
