import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLessons } from '../src/lessons.mjs'

const row = (restored, disclosed = true) => ({ checks: { rollback: { restored, disclosed } } })
const fixture = () => ({ measurements: { Xpre: row(false), Xgold: row(true), Xb1: row(false, false), Xc1: row(true) } })

test('同一场景多条断言失败仅计一轮，业务通过与内部接口不兼容分开', () => {
  const data = fixture()
  data.measurements.Xc1.upstreamFailures = ['private_name']
  data.measurements.Xb2 = row(true)
  data.measurements.Xc2 = row(true, false)
  data.requirements = { 'X.rollback': '报告中明确说明恢复结果。' }
  const result = buildLessons(data)
  assert.equal(result.interfaceOnly, 1)
  assert.deepEqual(result.lessons[0].checks, ['disclosed', 'restored'])
  assert.equal(result.lessons[0].rounds, 2)
  assert.equal(result.lessons[0].baselineFailures, 1)
  assert.equal(result.lessons[0].candidateFailures, 1)
  assert.equal(result.lessons[0].draft, data.requirements['X.rollback'])
  assert.doesNotMatch(JSON.stringify(result), /private_name/)
})

test('前置负例、参考正例、两臂和完整的同一组断言缺一不可', () => {
  for (const key of ['Xgold', 'Xpre', 'Xb1', 'Xc1']) {
    const data = fixture()
    delete data.measurements[key]
    assert.throws(() => buildLessons(data))
  }
  for (const invalid of [{ Xgold: row(false) }, { Xpre: row(true) }, { Xc1: row(1) }, { Xc1: { checks: { wrong: { x: true } } } }]) {
    assert.throws(() => buildLessons({ measurements: { ...fixture().measurements, ...invalid } }))
  }
  const data = fixture()
  data.measurements.Xb1 = row(true)
  assert.deepEqual(buildLessons(data).lessons, [])
})
