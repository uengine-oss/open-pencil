import { defineTool } from './schema'

/**
 * 식 평가기를 쓰지 않는다 (2026-10-21 · ISS-56).
 *
 * ⚠ 전에는 `expr-eval` 을 썼다. 그 꾸러미는 **2.0.2 가 최신인데 2019년에 멈췄고**
 * 코드 주입 치명(CVE-2026-12866) · 코드 주입(CVE-2025-12735) · 프로토타입 오염
 * (CVE-2025-13204)이 `<=2.0.2` 전 범위에 걸려 있다. 고친 판이 나올 데가 없다.
 *
 * 그런데 이 도구가 필요로 하는 것은 **사칙연산과 함수 여덟 개**뿐이다(아래 설명
 * 문구에 그 목록이 그대로 적혀 있다). 임의의 식을 평가할 수 있는 일반 평가기는
 * 애초에 과한 도구였다. 그래서 **꾸러미를 바꾸는 대신 안 쓴다** — 아래 파서는
 * 숫자·연산자·허용된 함수 이름 말고는 **토큰 단계에서 거부**하므로, 식에서
 * 코드로 넘어갈 자리가 없다.
 */

const FUNCS: Record<string, { arity: number | 'variadic'; fn: (...a: number[]) => number }> = {
  min: { arity: 'variadic', fn: Math.min },
  max: { arity: 'variadic', fn: Math.max },
  floor: { arity: 1, fn: Math.floor },
  ceil: { arity: 1, fn: Math.ceil },
  round: { arity: 1, fn: Math.round },
  abs: { arity: 1, fn: Math.abs },
  sqrt: { arity: 1, fn: Math.sqrt },
  pow: { arity: 2, fn: Math.pow }
}

type Token = { kind: 'num'; value: number } | { kind: 'name'; value: string } | { kind: 'op'; value: string }

function tokenize(src: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i += 1
      continue
    }
    if (c >= '0' && c <= '9') {
      let j = i
      while (j < src.length && src[j] >= '0' && src[j] <= '9') j += 1
      if (src[j] === '.') {
        j += 1
        while (j < src.length && src[j] >= '0' && src[j] <= '9') j += 1
      }
      out.push({ kind: 'num', value: Number(src.slice(i, j)) })
      i = j
      continue
    }
    if (c === '.' && src[i + 1] >= '0' && src[i + 1] <= '9') {
      let j = i + 1
      while (j < src.length && src[j] >= '0' && src[j] <= '9') j += 1
      out.push({ kind: 'num', value: Number(src.slice(i, j)) })
      i = j
      continue
    }
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
      let j = i
      while (j < src.length && /[a-zA-Z]/.test(src[j])) j += 1
      const name = src.slice(i, j).toLowerCase()
      // ⚠ 허용 목록에 없으면 **여기서 끝낸다**. 식별자를 통과시키면 그 순간
      //   값·속성으로 가는 길이 열린다. 그 길을 아예 만들지 않는다.
      if (!Object.prototype.hasOwnProperty.call(FUNCS, name)) {
        throw new Error(`Unknown name: ${src.slice(i, j)}`)
      }
      out.push({ kind: 'name', value: name })
      i = j
      continue
    }
    if (c === '*' && src[i + 1] === '*') {
      out.push({ kind: 'op', value: '**' })
      i += 2
      continue
    }
    if ('+-*/%(),'.includes(c)) {
      out.push({ kind: 'op', value: c })
      i += 1
      continue
    }
    throw new Error(`Unexpected character: ${c}`)
  }
  return out
}

function parse(tokens: Token[]): number {
  let pos = 0

  const peek = (): Token | undefined => tokens[pos]
  const eatOp = (value: string): boolean => {
    const t = tokens[pos]
    if (t && t.kind === 'op' && t.value === value) {
      pos += 1
      return true
    }
    return false
  }
  const expectOp = (value: string): void => {
    if (!eatOp(value)) throw new Error(`Expected ${value}`)
  }

  // addsub := muldiv (('+'|'-') muldiv)*
  const addsub = (): number => {
    let left = muldiv()
    for (;;) {
      if (eatOp('+')) left += muldiv()
      else if (eatOp('-')) left -= muldiv()
      else return left
    }
  }

  // muldiv := unary (('*'|'/'|'%') unary)*
  const muldiv = (): number => {
    let left = unary()
    for (;;) {
      if (eatOp('*')) left *= unary()
      else if (eatOp('/')) left /= unary()
      else if (eatOp('%')) left %= unary()
      else return left
    }
  }

  // unary := ('-'|'+') unary | power     — `-2 ** 2` 는 JS 처럼 -4 다
  const unary = (): number => {
    if (eatOp('-')) return -unary()
    if (eatOp('+')) return unary()
    return power()
  }

  // power := primary ('**' unary)?       — 오른쪽 결합
  const power = (): number => {
    const base = primary()
    if (eatOp('**')) return Math.pow(base, unary())
    return base
  }

  const primary = (): number => {
    const t = peek()
    if (!t) throw new Error('Unexpected end of expression')
    if (t.kind === 'num') {
      pos += 1
      return t.value
    }
    if (t.kind === 'name') {
      pos += 1
      const spec = FUNCS[t.value]
      expectOp('(')
      const args: number[] = []
      if (!eatOp(')')) {
        args.push(addsub())
        while (eatOp(',')) args.push(addsub())
        expectOp(')')
      }
      if (spec.arity === 'variadic') {
        if (args.length === 0) throw new Error(`${t.value}() needs at least one argument`)
      } else if (args.length !== spec.arity) {
        throw new Error(`${t.value}() takes ${spec.arity} argument(s), got ${args.length}`)
      }
      return spec.fn(...args)
    }
    if (t.kind === 'op' && t.value === '(') {
      pos += 1
      const value = addsub()
      expectOp(')')
      return value
    }
    throw new Error(`Unexpected token: ${t.value}`)
  }

  const value = addsub()
  if (pos !== tokens.length) throw new Error('Unexpected trailing input')
  return value
}

function evalExpr(
  expr: string
): { expr: string; result: number } | { expr: string; error: string } {
  try {
    const result = parse(tokenize(expr))
    if (!Number.isFinite(result)) {
      return { expr, error: `Produced ${String(result)}` }
    }
    return { expr, result }
  } catch (e) {
    return { expr, error: e instanceof Error ? e.message : String(e) }
  }
}

export const calc = defineTool({
  name: 'calc',
  description:
    'Arithmetic calculator. ALWAYS use instead of mental math. ' +
    'Pass one expression or a JSON array of expressions — all evaluated in one call. ' +
    'Supports: + - * / % ** ( ) min max floor ceil round abs sqrt pow. ' +
    'Examples: "844 - 56 - 96 - 82", \'["1440 * 8 / 12", "(952 - 16) / 2", "floor(390 * 0.6)"]\'',
  params: {
    expr: {
      type: 'string',
      description: 'Single expression or JSON array of expressions',
      required: true
    }
  },
  execute: (_figma, { expr }) => {
    let exprs: string[]
    try {
      const parsed = JSON.parse(expr)
      exprs = Array.isArray(parsed) ? parsed : [expr]
    } catch {
      exprs = [expr]
    }

    if (exprs.length === 1) {
      return evalExpr(exprs[0])
    }

    return { results: exprs.map(evalExpr) }
  }
})
