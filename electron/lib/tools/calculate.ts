import { registerTool } from './registry'
import { numberArg, requireObjectArgs, requireStringArg } from './args'
import { runInBackground } from '../../workers/background'
import { formatCalculateResult } from '../../../src/lib/toolResultText'

const TOOL_NAME = 'calculate'

/**
 * Exact math for the model, offline: evaluates an expression with mathjs in
 * a worker thread (see services/calculator.ts). Models are unreliable at
 * arithmetic, so this is where numbers in an answer should come from.
 */
registerTool({
  definition: {
    type: 'function',
    function: {
      name: TOOL_NAME,
      description: 'Evaluate a math expression exactly, offline, with the mathjs expression language. '
        + 'Use it for any arithmetic or numeric result you would otherwise work out in your head, so the numbers in your answer are right. '
        + 'Supports: + - * / ^ % and ! (factorial); functions like sqrt, cbrt, exp, log (natural), log10, log2, sin/cos/tan and their inverses (radians by default; write 30 deg for degrees), abs, round(x, n), floor, ceil, gcd, lcm, combinations, permutations; '
        + 'constants pi, e, i; complex numbers; units and conversions (5 km/h to m/s, 72 degF to degC, 3 ft + 4 inch to cm); '
        + 'matrices [1, 2; 3, 4] with det, inv, transpose, multiply, lusolve (linear systems); statistics mean, median, std, variance, sum, min, max on lists; '
        + 'exact arithmetic with bignumber("0.1") or fraction(1, 3); symbolic simplify("2x + 3x"), derivative("x^3", "x"), rationalize. '
        + 'Several statements may go on separate lines or be separated by ; (a ; hides that line\'s value). Variables and functions can be defined (r = 2; f(x) = x^2; f(r) * pi). '
        + 'The result is the last shown value; "results" lists every shown value when there are several. '
        + 'Not supported: solving equations for an unknown symbolically, integrals. If the result is an error, fix the expression and call again.',
      parameters: {
        type: 'object',
        properties: {
          expression: {
            type: 'string',
            description: 'The expression, e.g. "sqrt(2) * sin(pi / 7)^2" or "loan = 250000; r = 0.065 / 12; loan * r / (1 - (1 + r)^-360)".'
          },
          precision: {
            type: 'integer',
            description: 'Optional: significant digits to show (1 to 64). Defaults to 14 for ordinary numbers and every digit for bignumber() and fraction().'
          }
        },
        required: ['expression']
      }
    }
  },
  parallel: {},
  execute: async (rawArgs) => {
    const args = requireObjectArgs(rawArgs, TOOL_NAME)
    const expression = requireStringArg(args, 'expression', TOOL_NAME)
    const precision = args.precision === undefined || args.precision === null || args.precision === ''
      ? undefined
      : numberArg(args, 'precision', TOOL_NAME, { min: 1, max: 64, integer: true })
    try {
      return await runInBackground('calculate', {
        expression,
        options: precision !== undefined ? { precision } : {}
      })
    } catch (err) {
      // The math thread hit its memory cap and was stopped.
      if (err instanceof Error && /memory limit/i.test(err.message)) {
        throw Object.assign(
          new Error('The calculation needed too much memory and was stopped. Try smaller sizes or a different approach.'),
          { code: 'TOO_LARGE' }
        )
      }
      throw err
    }
  },
  formatForModel: formatCalculateResult
})
