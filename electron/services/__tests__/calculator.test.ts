import { describe, it, expect } from 'vitest'
import { calculate, MAX_EXPRESSION_CHARS } from '../calculator'
import { formatToolResultForModel, dispatchTool } from '../../lib/tools/registry'
import '../../lib/tools/calculate'

function errorOf(fn: () => unknown): { code?: string; message: string } {
  try {
    fn()
  } catch (err) {
    return err as { code?: string; message: string }
  }
  throw new Error('expected an error')
}

describe('calculate', () => {
  it('evaluates arithmetic without float noise', () => {
    expect(calculate('0.1 + 0.2')).toEqual({ expression: '0.1 + 0.2', result: '0.3', type: 'number' })
    expect(calculate('2 * (3 + 4) ^ 2').result).toBe('98')
  })

  it('handles functions, complex numbers, units and matrices', () => {
    expect(calculate('sin(30 deg)').result).toBe('0.5')
    expect(calculate('sqrt(-4)')).toMatchObject({ result: '2i', type: 'Complex' })
    expect(calculate('5 km/h to m/s')).toMatchObject({ result: '1.3888888888889 m / s', type: 'Unit' })
    expect(calculate('det([1, 2; 3, 4])').result).toBe('-2')
    expect(calculate('[1, 2, 3] * 2')).toMatchObject({ result: '[2, 4, 6]', type: 'Matrix' })
    expect(calculate('mean([1, 2, 3, 4])').result).toBe('2.5')
  })

  it('keeps every digit of exact arithmetic', () => {
    expect(calculate('bignumber("0.1") + bignumber("0.2")').result).toBe('0.3')
    expect(calculate('bignumber(1) / 3').result).toBe(`0.${'3'.repeat(64)}`)
    expect(calculate('fraction(1, 3) + fraction(1, 6)')).toMatchObject({ result: '1/2', type: 'Fraction' })
  })

  it('honours an explicit precision', () => {
    expect(calculate('pi', { precision: 4 }).result).toBe('3.142')
  })

  it('does symbolic simplify and derivative', () => {
    expect(calculate('simplify("2x + 3x")')).toMatchObject({ result: '5 * x', type: 'expression' })
    expect(calculate('derivative("x^2", "x").evaluate({x: 3})').result).toBe('6')
  })

  it('returns the last shown value and lists all of them', () => {
    expect(calculate('r = 2; f(x) = x^2; f(r) * pi')).toMatchObject({ result: '12.566370614359', type: 'number' })
    expect(calculate('a = 3\nb = a * 2')).toMatchObject({ result: '6', results: ['3', '6'] })
  })

  it('fails clearly when nothing is shown or the expression is wrong', () => {
    expect(errorOf(() => calculate('a = 1;')).code).toBe('MATH_ERROR')
    expect(errorOf(() => calculate('x + 1'))).toMatchObject({ code: 'MATH_ERROR', message: 'Undefined symbol x' })
    expect(errorOf(() => calculate('   ')).code).toBe('INVALID_INPUT')
    expect(errorOf(() => calculate('1'.repeat(MAX_EXPRESSION_CHARS + 1))).code).toBe('INVALID_INPUT')
  })

  it('refuses results too big to send', () => {
    expect(errorOf(() => calculate('ones(200, 200)')).code).toBe('RESULT_TOO_LARGE')
    // Hidden with ; and summarized, it is fine.
    expect(calculate('m = ones(200, 200); sum(m)').result).toBe('40000')
  })

  it('cannot add functions or run JavaScript', () => {
    expect(errorOf(() => calculate('import({ a: 1 })')).message).toMatch(/not available/)
    expect(errorOf(() => calculate('createUnit("foo")')).message).toMatch(/not available/)
    expect(errorOf(() => calculate('cos.constructor("return process")()')).code).toBe('MATH_ERROR')
  })

  it('does not carry settings or variables over between calls', () => {
    calculate('config({ number: "BigNumber" }); x = 5; 1')
    expect(calculate('123456789012345678')).toMatchObject({ type: 'number' })
    expect(errorOf(() => calculate('x')).message).toBe('Undefined symbol x')
  })
})

describe('calculate tool', () => {
  it('runs through the registry and formats for the model', async () => {
    const result = await dispatchTool(
      { id: 'c1', name: 'calculate', arguments: { expression: 'a = 3\nb = a * 2' } },
      {} as never
    )
    expect(formatToolResultForModel('calculate', result)).toBe('[1] 3\n[2] 6\nresult: 6\n(type: number)')
  })

  it('passes precision through', async () => {
    const result = await dispatchTool(
      { id: 'c2', name: 'calculate', arguments: { expression: 'pi', precision: 3 } },
      {} as never
    )
    expect(formatToolResultForModel('calculate', result)).toBe('3.14\n(type: number)')
  })
})
