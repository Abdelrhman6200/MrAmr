import crypto from 'node:crypto';

// An "operator key" lets an assistant (Claude, when you ask it to manage people) work on
// the people side of TaskFlow without anyone signing in for it. It is off unless the
// deployment's settings contain OPERATOR_KEY (32 or more random characters), and it is
// sent in the x-operator-key header.
//
// What it can do is deliberately small:
//  - manage people like an Operations Manager and read the activity and audit logs;
//  - on a Head-of-Company account only rename, move or deactivate it (to remove a
//    duplicate, say). Its email, role, admin rights and password stay with the Head of
//    Company (see routes/users.js), and the last Head of Company can't be deactivated;
//  - nothing else: no tasks, projects, backups or sample data.
// Every change it makes is logged as "Claude (operator key)". Delete OPERATOR_KEY from the
// settings to switch it off.
export const OPERATOR_HEADER = 'x-operator-key';
export const OPERATOR_NAME = 'Claude (operator key)';
export const OPERATOR_DEVICE = 'Operator key';
const MIN_KEY_LENGTH = 32;

// Who an operator request acts as. Not a row in `users`: nobody can sign in as it and it
// never appears in people lists.
export const OPERATOR = Object.freeze({
  id: null,
  name: OPERATOR_NAME,
  email: '',
  title: '',
  role: 'ops_manager',
  is_admin: 1,
  active: 1,
  language: 'en',
  operator: true,
});

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();

export function isOperatorKey(value, env = process.env) {
  const key = env.OPERATOR_KEY;
  if (typeof value !== 'string' || !key || key.length < MIN_KEY_LENGTH) return false;
  return crypto.timingSafeEqual(digest(value), digest(key));
}

const PEOPLE = /^\/users(\/|$)/;
const READ_ONLY = /^\/admin\/(usage|audit)(\/|$)/;

// `req.path` is relative to the API, e.g. "/users/12".
export const operatorMayCall = (req) => PEOPLE.test(req.path) || (req.method === 'GET' && READ_ONLY.test(req.path));
