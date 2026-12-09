import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get, interpolate } from '../src/jsonpath.js';
import { check } from '../src/assert.js';
import { compare, compareStatus } from '../src/parity.js';
import { redactBody, redactHeaders, scrubText } from '../src/redact.js';
import { validateCase } from '../src/store.js';

const body = { data: { results: { locations: [{ id: 1, serviceType: 'PARKING', listing: { price: 10 } }, { id: 2, serviceType: 'PARKING', listing: { price: 12 } }] } } };

test('jsonpath reads indices and wildcards', () => {
  assert.equal(get(body, 'data.results.locations[1].id'), 2);
  assert.deepEqual(get(body, 'data.results.locations[*].id'), [1, 2]);
  assert.equal(get(body, 'data.nope.x'), undefined);
});

test('interpolate keeps the type of a whole-string var', () => {
  assert.deepEqual(interpolate({ id: '{{lotId}}', path: '/x/{{lotId}}' }, { lotId: 7 }), { id: 7, path: '/x/7' });
});

test('assertions', () => {
  assert.ok(check(body, { path: 'data.results.locations', op: 'minLength', value: 2 }).ok);
  assert.ok(check(body, { path: 'data.results.locations', op: 'every', value: { path: 'serviceType', op: 'equals', value: 'PARKING' } }).ok);
  const bad = check(body, { path: 'data.results.locations[0].listing.price', op: 'gt', value: 50 });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /got 10/);
  assert.ok(check(body, { path: 'data.results', op: 'exists' }).ok);
  assert.ok(check(body, { path: 'data.results.x', op: 'notExists' }).ok);
});

test('shape parity: unwraps the rewrite envelope and finds missing, nulled and type changes', () => {
  const legacy = { apiStatus: 'Success', message: 'ok', listingId: 1, name: 'A', price: 5, tags: ['x'], extra: { a: 1 } };
  const rewrite = { data: { listingId: 1, name: null, price: '5', tags: ['y'], brandNew: true }, metadata: { requestId: 'r' } };
  const r = compare(legacy, rewrite, {});
  assert.equal(r.verdict, 'diff');
  const kinds = Object.fromEntries(r.items.map((i) => [i.legacyPath || i.rewritePath, i.kind]));
  assert.equal(kinds.name, 'nulled');
  assert.equal(kinds.price, 'different');
  assert.equal(kinds.extra, 'missing');
  assert.equal(kinds.brandNew, 'extra');
  assert.equal(kinds['extra.a'], undefined, 'children of a missing object are not reported again');
  assert.equal(kinds.apiStatus, undefined, 'legacy envelope fields are expected to go');
});

test('shape parity: map renames, ignore, and empty rewrite lists are unverified not missing', () => {
  const legacy = { rows: [{ id: 1, firstName: 'x' }], totalRecords: 1 };
  const rewrite = { data: { results: { locations: [] }, totalElements: 0 }, metadata: {} };
  const r = compare(legacy, rewrite, { map: { rows: 'results.locations', totalRecords: 'totalElements' } });
  assert.equal(r.verdict, 'match');
  assert.ok(r.counts.unverified >= 1);
  const r2 = compare({ a: 1, b: 2 }, { a: 1 }, { ignore: ['b'], autoEnvelope: false });
  assert.equal(r2.verdict, 'match');
});

test('a field that is only null on the reference side and absent here is not missing', () => {
  const r = compare({ a: 1, b: null, rows: [{ x: null, y: 1 }] }, { a: 1, rows: [{ y: 2 }] }, { autoEnvelope: false });
  assert.equal(r.verdict, 'match');
  assert.equal(r.counts.omittedNull, 2);
  assert.equal(r.counts.missing, 0);
});

test('values parity compares listed fields', () => {
  const r = compare({ listingId: 1, x: 'a' }, { data: { listingId: 2, x: 'a' }, metadata: {} }, { mode: 'values', fields: ['listingId'] });
  assert.equal(r.verdict, 'diff');
  assert.equal(r.items[0].kind, 'value');
});

test('status parity ignores a broken legacy', () => {
  assert.equal(compareStatus(500, 200).verdict, 'unverified');
  assert.equal(compareStatus(200, 404).verdict, 'diff');
  assert.equal(compareStatus(200, 200).verdict, 'match');
});

test('redaction removes secrets and customer data', () => {
  assert.equal(redactHeaders({ Authorization: 'Bearer abc', Accept: 'x' }).Authorization, '[redacted]');
  const b = redactBody({ email: 'a@b.com', password: 'p', nested: [{ phoneNumber: '555' }], firstName: '[masked]' });
  assert.equal(b.email, '[masked]');
  assert.equal(b.password, '[redacted]');
  assert.equal(b.nested[0].phoneNumber, '[masked]');
  assert.equal(scrubText('auth Bearer abcdefghijklmnopqrstuvwxyz', []), 'auth Bearer [redacted]');
});

test('case validation refuses tokens and bad paths', () => {
  assert.ok(validateCase({ id: 'ok-id', name: 'n', suite: 's', request: { path: '/x' } }).length === 0);
  assert.ok(validateCase({ id: 'ok-id', name: 'n', suite: 's', request: { path: 'x' } }).length);
  assert.ok(validateCase({ id: 'ok-id', name: 'n', suite: 's', request: { path: '/x', headers: { Authorization: 'Bearer z' } } }).length);
  assert.ok(validateCase({ id: 'ok-id', name: 'n', suite: 's', request: { path: '/x', body: { t: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig' } } }).length);
});
