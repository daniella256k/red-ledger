import { all, create, type MathJsInstance } from 'mathjs'
import { PathJailError } from './pathJail'

/**
 * The calculate tool's math: evaluates an expression with mathjs, offline.
 * Pure Node, no Electron, so it runs in a worker thread (see
 * backgroundTasks), where a time limit can stop a calculation that never
 * ends (factorial(1e9)) and a memory limit one that grows too big.
 *
 * mathjs parses expressions itself and never runs them as JavaScript, so an
 * expression can only call math functions. Each calculation still gets a
 * fresh instance: an expression can call config() (number type, precision),
 * and that must not carry over into later calculations. import and
 * createUnit, which add or replace functions, are switched off.
 */

/** Longest expression accepted. */
export const MAX_EXPRESSION_CHARS = 10_000
/** Longest result returned; a bigger one (a huge matrix) is an error, not a flood of context. */
export const MAX_RESULT_CHARS = 20_000
/** Significant digits for plain numbers: hides float noise like 0.30000000000000004. */
const DEFAULT_NUMBER_PRECISION = 14

export interface CalculateOptions {
  /** Significant digits to show; left out, plain numbers get 14 and big numbers all of theirs. */
  precision?: number
}

export interface CalculateResult {
  expression: string
  /** The value of the last line that shows one, formatted. */
  result: string
  /** What kind of value it is: number, BigNumber, Fraction, Complex, Unit, Matrix, boolean, string, expression, function. */
  type: string
  /** Every shown value, when the expression has more than one line or statement that shows one. */
  results?: string[]
}

function invalid(message: string): never {
  throw new PathJailError('INVALID_INPUT', message)
}

function disabled(name: string) {
  return () => { throw new Error(`${name} is not available in calculate`) }
}

function freshInstance(): MathJsInstance {
  const math = create(all)
  math.import({ import: disabled('import'), createUnit: disabled('createUnit') }, { override: true })
  return math
}

function describeType(math: MathJsInstance, value: unknown): string {
  const type = math.typeOf(value)
  if (type.endsWith('Node')) return 'expression'
  if (type === 'DenseMatrix' || type === 'SparseMatrix' || type === 'Array') return 'Matrix'
  if (type === 'Function') return 'function'
  return type
}

function format(math: MathJsInstance, value: unknown, expression: string, options: CalculateOptions): string {
  let precision = options.precision
  if (precision === undefined) {
    // Big numbers and fractions were asked for to be exact: show every digit.
    const exact = /\b(bignumber|fraction)\s*\(/i.test(expression)
    const type = math.typeOf(value)
    if (!exact && type !== 'BigNumber' && type !== 'Fraction') precision = DEFAULT_NUMBER_PRECISION
  }
  const text = typeof value === 'function'
    ? (value as { syntax?: string }).syntax ?? (value.name ? `${value.name}(...)` : 'function')
    : math.format(value, precision !== undefined ? { precision } : {})
  if (text.length > MAX_RESULT_CHARS) {
    throw new PathJailError(
      'RESULT_TOO_LARGE',
      `The result is ${text.length} characters, more than the ${MAX_RESULT_CHARS} allowed. Summarize it instead (e.g. size(), sum(), max()) or end the line with ; to hide it.`
    )
  }
  return text
}

export function calculate(expression: string, options: CalculateOptions = {}): CalculateResult {
  const source = expression.trim()
  if (!source) invalid('calculate requires a non-empty "expression"')
  if (source.length > MAX_EXPRESSION_CHARS) {
    invalid(`The expression is longer than ${MAX_EXPRESSION_CHARS} characters.`)
  }

  const math = freshInstance()
  let value: unknown
  try {
    value = math.evaluate(source, new Map())
  } catch (err) {
    throw new PathJailError('MATH_ERROR', err instanceof Error ? err.message : String(err))
  }

  // Several lines or statements give a ResultSet of the values not hidden by ;.
  const values: unknown[] = math.typeOf(value) === 'ResultSet'
    ? (value as { entries: unknown[] }).entries
    : [value]
  if (values.length === 0 || values[values.length - 1] === undefined) {
    throw new PathJailError('MATH_ERROR', 'The expression shows no value: leave the ; off the last line.')
  }

  const last = values[values.length - 1]
  const formatted = values.map((entry) => format(math, entry, source, options))
  return {
    expression: source,
    result: formatted[formatted.length - 1],
    type: describeType(math, last),
    ...(formatted.length > 1 ? { results: formatted } : {})
  }
}
