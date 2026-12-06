import {
  matchRtdbExpression,
  type RtdbAstBinaryOperator,
  type RtdbAstNode,
} from '../../rules/src/rtdb/expression-engine.ts';
import type { AnalyzeResult } from './rules-language-analyzer.ts';

const RTDB_BINDINGS = new Set(['auth', 'data', 'newData', 'root', 'now', 'query']);
const RTDB_QUERY_FIELDS = new Set([
  'orderByChild', 'orderByKey', 'orderByValue', 'orderByPriority',
  'equalTo', 'startAt', 'endAt', 'limitToFirst', 'limitToLast',
]);
/** The fields Firebase Authentication sets on every ID token; any other
 *  `auth.token` member is a custom claim. */
const RTDB_STANDARD_TOKEN_FIELDS = new Set([
  'aud', 'auth_time', 'email', 'email_verified', 'exp', 'firebase', 'iat', 'iss',
  'name', 'phone_number', 'picture', 'sub', 'user_id',
]);
const RTDB_SNAPSHOT_METHODS = new Set([
  'val', 'child', 'parent', 'hasChild', 'hasChildren', 'exists', 'getPriority', 'isNumber', 'isString', 'isBoolean',
]);
const RTDB_STRING_METHODS = new Set([
  'contains', 'beginsWith', 'endsWith', 'matches', 'replace', 'toLowerCase', 'toUpperCase',
]);
const RTDB_BINARY_OP: Record<RtdbAstBinaryOperator, string> = {
  '===': 'strictEq',
  '!==': 'strictNeq',
  '==': 'looseEq',
  '!=': 'looseNeq',
  '>=': 'gte',
  '<=': 'lte',
  '>': 'gt',
  '<': 'lt',
  '+': 'add',
  '-': 'sub',
  '*': 'mul',
  '/': 'div',
  '%': 'mod',
};

function collectInto(root: RtdbAstNode, source: string, acc: AnalyzeResult): void {
  const stack: RtdbAstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    switch (node.type) {
      case 'paren':
        stack.push(node.expression);
        break;
      case 'ternary':
        acc.ids.add('rtdb.operator.ternary');
        stack.push(node.alternate, node.consequent, node.test);
        break;
      case 'logical':
        acc.ids.add(node.operator === '&&' ? 'rtdb.operator.and' : 'rtdb.operator.or');
        for (let i = node.terms.length - 1; i >= 0; i--) {
          stack.push(node.terms[i]!);
        }
        break;
      case 'binary':
        acc.ids.add(`rtdb.operator.${RTDB_BINARY_OP[node.operator]}`);
        stack.push(node.right, node.left);
        break;
      case 'unary':
        acc.ids.add(node.operator === '!' ? 'rtdb.operator.not' : 'rtdb.operator.neg');
        stack.push(node.argument);
        break;
      case 'call': {
        const m = node.method;
        if (RTDB_SNAPSHOT_METHODS.has(m)) acc.ids.add(`rtdb.method.snapshot.${m}`);
        else if (RTDB_STRING_METHODS.has(m)) acc.ids.add(`rtdb.method.string.${m}`);
        else acc.unresolved.push({ what: `method:${m}`, reason: 'rtdb: unknown method' });
        for (let i = node.args.length - 1; i >= 0; i--) {
          stack.push(node.args[i]!);
        }
        stack.push(node.receiver);
        break;
      }
      case 'member': {
        acc.ids.add('rtdb.operator.member');
        const member = node.property;
        const recvSrc = source.slice(node.object.start, node.object.end);
        if (recvSrc === 'auth' && (member === 'uid' || member === 'token')) {
          acc.ids.add(`rtdb.binding.auth.${member}`);
        } else if (recvSrc === 'auth.token' && !RTDB_STANDARD_TOKEN_FIELDS.has(member)) {
          acc.ids.add('rtdb.binding.auth.token.custom-claim');
        } else if (recvSrc === 'query' && RTDB_QUERY_FIELDS.has(member)) {
          acc.ids.add(`rtdb.binding.query.${member}`);
        } else if (member === 'length') {
          acc.ids.add('rtdb.method.string.length');
        }
        stack.push(node.object);
        break;
      }
      case 'index':
        acc.ids.add('rtdb.operator.index');
        stack.push(node.index, node.object);
        break;
      case 'array':
        for (let i = node.elements.length - 1; i >= 0; i--) {
          stack.push(node.elements[i]!);
        }
        break;
      case 'regex':
        acc.ids.add('rtdb.semantic.regex-literal');
        break;
      case 'identifier':
        if (node.isPathVariable) acc.ids.add('rtdb.binding.path-variable');
        else if (RTDB_BINDINGS.has(node.name)) acc.ids.add(`rtdb.binding.${node.name}`);
        break;
      case 'string':
      case 'number':
      case 'boolean':
      case 'null':
        break;
    }
  }
}

function rtdbWalkExpr(raw: string, out: AnalyzeResult): void {
  const matched = matchRtdbExpression(raw);
  if (!matched.ok) {
    out.unresolved.push({ what: 'expr', reason: `rtdb expression failed to parse: ${raw}` });
    return;
  }
  collectInto(matched.ast.root, matched.ast.source, out);
}

function rtdbWalkTree(node: unknown, out: AnalyzeResult): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === '.read') {
      out.ids.add('rtdb.rule-kind.read');
      if (typeof value === 'string') rtdbWalkExpr(value, out);
    } else if (key === '.write') {
      out.ids.add('rtdb.rule-kind.write');
      if (typeof value === 'string') rtdbWalkExpr(value, out);
    } else if (key === '.validate') {
      out.ids.add('rtdb.rule-kind.validate');
      if (typeof value === 'string') rtdbWalkExpr(value, out);
    } else if (key === '.indexOn') {
      out.ids.add('rtdb.rule-kind.indexOn');
    } else if (key.startsWith('$')) {
      out.ids.add('rtdb.rule-kind.location-wildcard');
      rtdbWalkTree(value, out);
    } else {
      rtdbWalkTree(value, out);
    }
  }
}

/** `rulesJson` is a JSON string of the rules subtree (matching the RTDB corpus
 *  `rules` field). Accepts either a bare subtree or a `{ "rules": {...} }`
 *  wrapper. */
export function analyzeRtdb(rulesJson: string): AnalyzeResult {
  const out: AnalyzeResult = { ids: new Set(), unresolved: [] };
  let tree: unknown;
  try {
    tree = JSON.parse(rulesJson);
  } catch (err) {
    throw new Error(`rtdb rules JSON parse failed: ${(err as Error).message}`);
  }
  if (tree && typeof tree === 'object' && 'rules' in (tree as Record<string, unknown>)) {
    tree = (tree as Record<string, unknown>).rules;
  }
  rtdbWalkTree(tree, out);
  return out;
}
