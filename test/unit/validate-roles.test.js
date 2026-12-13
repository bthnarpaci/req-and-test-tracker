'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validate, parseId, ValidationError } = require('../../src/domain/validate');
const { parseRole, can } = require('../../src/domain/roles');

test.describe('validate', () => {
  const rules = {
    title: { type: 'string', required: true, max: 5 },
    priority: { type: 'string', enum: ['low', 'high'] },
    count: { type: 'int' },
  };

  test.it('trims strings and drops unknown fields', () => {
    assert.deepEqual(validate({ title: '  ab ', evil: 'x' }, rules), { title: 'ab' });
  });

  test.it('rejects missing, empty, too long and out-of-enum values', () => {
    assert.throws(() => validate({}, rules), ValidationError);
    assert.throws(() => validate({ title: '   ' }, rules), ValidationError);
    assert.throws(() => validate({ title: 'toolong' }, rules), ValidationError);
    assert.throws(() => validate({ title: 'ok', priority: 'urgent' }, rules), ValidationError);
    assert.throws(() => validate({ title: 'ok', count: 0 }, rules), ValidationError);
  });

  test.it('ignores required fields for partial updates', () => {
    assert.deepEqual(validate({ priority: 'low' }, rules, { partial: true }), { priority: 'low' });
  });

  test.it('accepts real calendar days and rejects impossible or malformed dates', () => {
    const dateRules = { d: { type: 'date', nullable: true } };
    for (const good of ['2026-12-08', '2028-02-29', '2026-01-31']) {
      assert.deepEqual(validate({ d: good }, dateRules), { d: good }, good);
    }
    for (const bad of ['2026-02-31', '2026-02-29', '2026-13-01', '2026-00-10', '2026-12-8', '08.12.2026', '2026-12-08T00:00:00Z', 20261208]) {
      assert.throws(() => validate({ d: bad }, dateRules), ValidationError, String(bad));
    }
    assert.deepEqual(validate({ d: null }, dateRules), { d: null });
    assert.deepEqual(validate({}, dateRules), {});
  });

  test.it('parses ids strictly', () => {
    assert.equal(parseId('42'), 42);
    for (const bad of ['0', '-1', '1.5', 'abc', '1;DROP', '99999999999']) {
      assert.throws(() => parseId(bad), ValidationError, bad);
    }
  });
});

test.describe('roles', () => {
  test.it('parses known roles only', () => {
    assert.equal(parseRole('PM'), 'pm');
    assert.equal(parseRole('admin'), null);
    assert.equal(parseRole(undefined), null);
  });

  test.it('maps each role to its responsibilities', () => {
    assert.ok(can('pm', 'project:write') && can('pm', 'epic:write') && can('pm', 'sprint:scope'));
    assert.ok(can('ba', 'requirement:write'));
    assert.ok(can('qa', 'testcase:write') && can('qa', 'testrun:write'));
    assert.ok(!can('ba', 'project:write'));
    assert.ok(!can('qa', 'requirement:write'));
    assert.ok(!can('pm', 'testrun:write'));
    assert.ok(!can(null, 'project:write'));
  });
});
