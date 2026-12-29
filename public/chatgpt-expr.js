const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'caller', 'callee', 'arguments']);

const SAFE_METHODS = new Set([
  'toFixed', 'toPrecision', 'toLocaleString', 'toString', 'valueOf',
  'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf',
  'slice', 'substring', 'substr', 'split', 'trim', 'trimStart', 'trimEnd',
  'toUpperCase', 'toLowerCase', 'replace', 'replaceAll', 'padStart', 'padEnd',
  'repeat', 'charAt', 'at', 'join', 'concat', 'flat', 'map', 'filter', 'find',
  'some', 'every', 'reduce', 'reverse', 'sort', 'keys', 'values', 'entries',
]);

const SAFE_MATH = {
  abs: Math.abs, ceil: Math.ceil, floor: Math.floor, round: Math.round,
  max: Math.max, min: Math.min, pow: Math.pow, sqrt: Math.sqrt, exp: Math.exp,
  log: Math.log, log10: Math.log10, sin: Math.sin, cos: Math.cos, tan: Math.tan,
  PI: Math.PI,
};

function decodeString(raw, quote) {
  if (quote === '"') {
    try { return JSON.parse(raw); } catch {}
  }
  const body = raw.slice(1, -1);
  return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, esc) => {
    if (esc[0] === 'u' || esc[0] === 'x') return String.fromCharCode(parseInt(esc.slice(1), 16));
    if (esc === 'n') return '\n';
    if (esc === 'r') return '\r';
    if (esc === 't') return '\t';
    if (esc === 'b') return '\b';
    if (esc === 'f') return '\f';
    return esc;
  });
}

function findTemplateExprEnd(source, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tokenize(source) {
  const tokens = [];
  let i = 0;
  const push = (t, v) => tokens.push({ t, v });
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] || ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
      push('num', Number(m[0]));
      i += m[0].length;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j++; break; }
        j++;
      }
      const raw = source.slice(i, j);
      push('str', decodeString(raw, quote));
      i = j;
      continue;
    }
    if (ch === '`') {
      const parts = [];
      let j = i + 1;
      let text = '';
      while (j < source.length) {
        if (source[j] === '\\') { text += source[j] + (source[j + 1] || ''); j += 2; continue; }
        if (source[j] === '`') { j++; break; }
        if (source[j] === '$' && source[j + 1] === '{') {
          if (text) { parts.push({ type: 'str', value: decodeString('`' + text + '`', '`') }); text = ''; }
          const end = findTemplateExprEnd(source, j + 1);
          if (end < 0) { j = source.length; break; }
          parts.push({ type: 'expr', src: source.slice(j + 2, end) });
          j = end + 1;
          continue;
        }
        text += source[j];
        j++;
      }
      if (text) parts.push({ type: 'str', value: decodeString('`' + text + '`', '`') });
      push('tmpl', parts);
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
      push('id', m[0]);
      i += m[0].length;
      continue;
    }
    const multi = ['===', '!==', '**', '&&', '||', '??', '=>', '==', '!=', '<=', '>='].find(op => source.startsWith(op, i));
    if (multi) { push('op', multi); i += multi.length; continue; }
    if ('+-*/%!?:.,()[]{}<>='.includes(ch)) { push('op', ch); i++; continue; }
    i++;
  }
  push('eof', '');
  return tokens;
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.i = 0;
  }

  peek(offset = 0) { return this.tokens[this.i + offset] || { t: 'eof', v: '' }; }
  next() { return this.tokens[this.i++] || { t: 'eof', v: '' }; }
  isOp(value) { const token = this.peek(); return token.t === 'op' && token.v === value; }
  match(value) {
    if (!this.isOp(value)) return false;
    this.i++;
    return true;
  }
  expect(value) {
    if (!this.match(value)) throw new Error(`Expected ${value}`);
  }

  parse() {
    const value = this.parseConditional();
    if (this.peek().t !== 'eof') throw new Error('Unexpected token');
    return value;
  }

  parseArrowParams() {
    if (this.peek().t === 'id' && this.peek(1).t === 'op' && this.peek(1).v === '=>') {
      return [this.next().v];
    }
    if (!this.isOp('(')) return null;
    let j = this.i + 1;
    const params = [];
    if (this.tokens[j]?.t === 'op' && this.tokens[j].v === ')') {
      j++;
    } else {
      while (j < this.tokens.length) {
        const token = this.tokens[j];
        if (token.t !== 'id') return null;
        params.push(token.v);
        j++;
        if (this.tokens[j]?.t === 'op' && this.tokens[j].v === ',') { j++; continue; }
        if (this.tokens[j]?.t === 'op' && this.tokens[j].v === ')') { j++; break; }
        return null;
      }
    }
    if (!(this.tokens[j]?.t === 'op' && this.tokens[j].v === '=>')) return null;
    return params;
  }

  parseConditional() {
    const test = this.parseNullish();
    if (!this.match('?')) return test;
    const consequent = this.parseConditional();
    this.expect(':');
    const alternate = this.parseConditional();
    return { type: 'cond', test, consequent, alternate };
  }

  parseBinaryLevel(nextFn, operators) {
    let left = nextFn.call(this);
    while (this.peek().t === 'op' && operators.includes(this.peek().v)) {
      const op = this.next().v;
      const right = nextFn.call(this);
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  parseNullish() { return this.parseBinaryLevel(this.parseOr, ['??']); }
  parseOr() { return this.parseBinaryLevel(this.parseAnd, ['||']); }
  parseAnd() { return this.parseBinaryLevel(this.parseEquality, ['&&']); }
  parseEquality() { return this.parseBinaryLevel(this.parseComparison, ['===', '!==', '==', '!=']); }
  parseComparison() { return this.parseBinaryLevel(this.parseAdditive, ['<', '>', '<=', '>=']); }
  parseAdditive() { return this.parseBinaryLevel(this.parseMultiplicative, ['+', '-']); }
  parseMultiplicative() { return this.parseBinaryLevel(this.parseExponent, ['*', '/', '%']); }

  parseExponent() {
    const left = this.parseUnary();
    if (this.match('**')) {
      const right = this.parseExponent();
      return { type: 'binary', op: '**', left, right };
    }
    return left;
  }

  parseUnary() {
    if (this.peek().t === 'op' && ['!', '-', '+'].includes(this.peek().v)) {
      const op = this.next().v;
      return { type: 'unary', op, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let value = this.parsePrimary();
    while (true) {
      if (this.match('.')) {
        const prop = this.next();
        if (prop.t !== 'id') throw new Error('Expected property');
        value = { type: 'member', object: value, property: prop.v, computed: false };
        continue;
      }
      if (this.match('[')) {
        const property = this.parseConditional();
        this.expect(']');
        value = { type: 'member', object: value, property, computed: true };
        continue;
      }
      if (this.match('(')) {
        const args = [];
        if (!this.match(')')) {
          while (true) {
            args.push(this.parseConditional());
            if (this.match(',')) {
              if (this.match(')')) break;
              continue;
            }
            this.expect(')');
            break;
          }
        }
        value = { type: 'call', callee: value, args };
        continue;
      }
      break;
    }
    return value;
  }

  parsePrimary() {
    const token = this.peek();
    if (token.t === 'num' || token.t === 'str') {
      this.next();
      return { type: 'lit', value: token.v };
    }
    if (token.t === 'tmpl') {
      this.next();
      return {
        type: 'template',
        parts: token.v.map(part => part.type === 'expr'
          ? { type: 'expr', ast: parseExpression(part.src) }
          : part),
      };
    }
    if (token.t === 'id') {
      if (this.peek(1).t === 'op' && this.peek(1).v === '=>') {
        this.next();
        this.next();
        return { type: 'arrow', params: [token.v], body: this.parseConditional() };
      }
      this.next();
      if (token.v === 'true') return { type: 'lit', value: true };
      if (token.v === 'false') return { type: 'lit', value: false };
      if (token.v === 'null') return { type: 'lit', value: null };
      if (token.v === 'undefined') return { type: 'lit', value: undefined };
      return { type: 'id', name: token.v };
    }
    if (this.isOp('(')) {
      const params = this.parseArrowParams();
      if (params) {
        this.next();
        for (const param of params) {
          if (param === this.peek().v) this.next();
          if (!this.match(',')) break;
        }
        this.expect(')');
        this.expect('=>');
        return { type: 'arrow', params, body: this.parseConditional() };
      }
      this.next();
      const value = this.parseConditional();
      this.expect(')');
      return value;
    }
    if (this.match('[')) {
      const items = [];
      if (!this.match(']')) {
        while (true) {
          items.push(this.parseConditional());
          if (this.match(',')) {
            if (this.match(']')) break;
            continue;
          }
          this.expect(']');
          break;
        }
      }
      return { type: 'array', items };
    }
    if (this.match('{')) {
      const props = [];
      if (!this.match('}')) {
        while (true) {
          const keyToken = this.next();
          if (keyToken.t !== 'id' && keyToken.t !== 'str' && keyToken.t !== 'num') throw new Error('Expected object key');
          const key = String(keyToken.v);
          let value;
          if (this.match(':')) value = this.parseConditional();
          else value = { type: 'id', name: key };
          props.push({ key, value });
          if (this.match(',')) {
            if (this.match('}')) break;
            continue;
          }
          this.expect('}');
          break;
        }
      }
      return { type: 'object', props };
    }
    throw new Error('Unexpected token');
  }
}

function parseExpression(source) {
  return new Parser(tokenize(String(source || ''))).parse();
}

export function createScope(parent = null) {
  return Object.create(parent);
}

function makeArrow(fn) {
  return { __safeArrow: true, fn };
}

function makeNoop() {
  return makeArrow(() => undefined);
}

const BUILTINS = {
  Math: SAFE_MATH,
  Number,
  String,
  Boolean,
  parseInt,
  parseFloat,
  DIL: {
    useState(initial) {
      return [initial, makeNoop()];
    },
  },
};

function getIdentifier(name, scope) {
  if (BLOCKED_KEYS.has(name)) return undefined;
  if (scope && name in scope) return scope[name];
  if (name === 'Array') return { from: Array.from, isArray: Array.isArray };
  return BUILTINS[name];
}

function getMember(object, property) {
  if (object === null || object === undefined) return undefined;
  const key = String(property);
  if (BLOCKED_KEYS.has(key)) return undefined;
  if (typeof object === 'string' && key === 'length') return object.length;
  return object[key];
}

function arrayFrom(args) {
  const [source, mapper] = args;
  if (typeof source === 'string') {
    return [...source].map((value, index) => mapper?.__safeArrow ? mapper.fn(value, index) : value);
  }
  if (Array.isArray(source)) {
    return source.map((value, index) => mapper?.__safeArrow ? mapper.fn(value, index) : value);
  }
  if (source && typeof source === 'object' && Number.isFinite(Number(source.length))) {
    const length = Math.max(0, Math.floor(Number(source.length)));
    const out = [];
    for (let i = 0; i < length; i++) out.push(mapper?.__safeArrow ? mapper.fn(undefined, i) : undefined);
    return out;
  }
  return [];
}

function evalNode(node, scope) {
  if (!node) return undefined;
  switch (node.type) {
    case 'lit': return node.value;
    case 'id': return getIdentifier(node.name, scope);
    case 'array': return node.items.map(item => evalNode(item, scope));
    case 'object': {
      const out = {};
      for (const prop of node.props) out[prop.key] = evalNode(prop.value, scope);
      return out;
    }
    case 'template':
      return node.parts.map(part => part.type === 'expr' ? stringify(evalNode(part.ast, scope)) : part.value).join('');
    case 'member': {
      const object = evalNode(node.object, scope);
      const property = node.computed ? evalNode(node.property, scope) : node.property;
      return getMember(object, property);
    }
    case 'call': {
      const { callee, args } = node;
      const values = args.map(arg => evalNode(arg, scope));
      if (callee.type === 'member' && callee.object.type === 'id' && callee.object.name === 'Array' && callee.property === 'from') {
        return arrayFrom(values);
      }
      if (callee.type === 'member' && callee.object.type === 'id' && callee.object.name === 'DIL' && callee.property === 'useState') {
        return [values[0], makeNoop()];
      }
      if (callee.type === 'member') {
        const object = evalNode(callee.object, scope);
        const property = callee.computed ? evalNode(callee.property, scope) : callee.property;
        if (BLOCKED_KEYS.has(String(property))) return undefined;
        if (object === SAFE_MATH) {
          const fn = SAFE_MATH[property];
          return typeof fn === 'function' ? fn(...values) : fn;
        }
        if (property === 'from' && callee.object.type === 'id' && callee.object.name === 'Array') return arrayFrom(values);
        if (typeof object?.[property] === 'function' && SAFE_METHODS.has(String(property))) {
          return object[property](...values);
        }
        return undefined;
      }
      const fn = evalNode(callee, scope);
      if (fn && fn.__safeArrow) return fn.fn(...values);
      if (typeof fn === 'function') return fn(...values);
      return undefined;
    }
    case 'arrow': return makeArrow((...args) => {
      const child = createScope(scope);
      node.params.forEach((param, index) => { child[param] = args[index]; });
      return evalNode(node.body, child);
    });
    case 'unary': {
      const value = evalNode(node.arg, scope);
      if (node.op === '!') return !value;
      if (node.op === '-') return -value;
      if (node.op === '+') return +value;
      return undefined;
    }
    case 'binary': {
      if (node.op === '&&') return evalNode(node.left, scope) && evalNode(node.right, scope);
      if (node.op === '||') return evalNode(node.left, scope) || evalNode(node.right, scope);
      if (node.op === '??') {
        const left = evalNode(node.left, scope);
        return left === null || left === undefined ? evalNode(node.right, scope) : left;
      }
      const left = evalNode(node.left, scope);
      const right = evalNode(node.right, scope);
      switch (node.op) {
        case '+': return left + right;
        case '-': return left - right;
        case '*': return left * right;
        case '/': return left / right;
        case '%': return left % right;
        case '**': return left ** right;
        case '===': return left === right;
        case '!==': return left !== right;
        case '==': return left == right;
        case '!=': return left != right;
        case '<': return left < right;
        case '>': return left > right;
        case '<=': return left <= right;
        case '>=': return left >= right;
        default: return undefined;
      }
    }
    case 'cond': return evalNode(node.test, scope) ? evalNode(node.consequent, scope) : evalNode(node.alternate, scope);
    default: return undefined;
  }
}

function stringify(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return ''; }
}

export function evaluateExpression(source, scope) {
  try {
    return evalNode(parseExpression(source), scope || createScope(null));
  } catch {
    return undefined;
  }
}

function splitStatements(source) {
  const out = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && (ch === ';' || ch === '\n')) {
      out.push(source.slice(start, i));
      start = i + 1;
    }
  }
  out.push(source.slice(start));
  return out.map(item => item.trim()).filter(Boolean);
}

export function evaluateStatements(source, scope) {
  for (let statement of splitStatements(String(source || ''))) {
    statement = statement.replace(/^(?:const|let|var)\s+/, '').trim();
    if (!statement) continue;
    const arrayDestructure = /^\[([^\]]+)\]\s*=\s*([\s\S]+)$/.exec(statement);
    if (arrayDestructure) {
      const value = evaluateExpression(arrayDestructure[2], scope);
      const names = arrayDestructure[1].split(',').map(name => name.trim()).filter(Boolean);
      if (Array.isArray(value)) names.forEach((name, index) => { scope[name] = value[index]; });
      continue;
    }
    const objectDestructure = /^\{([^}]+)\}\s*=\s*([\s\S]+)$/.exec(statement);
    if (objectDestructure) {
      const value = evaluateExpression(objectDestructure[2], scope);
      const names = objectDestructure[1].split(',').map(name => name.trim().split(':')[0].trim()).filter(Boolean);
      if (value && typeof value === 'object') names.forEach(name => { scope[name] = value[name]; });
      continue;
    }
    const assignment = /^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(statement);
    if (assignment) scope[assignment[1]] = evaluateExpression(assignment[2], scope);
  }
}
