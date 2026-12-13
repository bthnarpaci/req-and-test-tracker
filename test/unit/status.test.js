'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TEST_STATUS,
  REQUIREMENT_STATUS,
  computeTestStatus,
  computeRequirementStatus,
  summarizeRequirements,
} = require('../../src/domain/status');

const pass = (step_id) => ({ step_id, result: 'pass' });
const fail = (step_id) => ({ step_id, result: 'fail' });

test.describe('computeTestStatus', () => {
  test.it('is Passed when every step passed', () => {
    assert.equal(computeTestStatus([1, 2, 3], [pass(1), pass(2), pass(3)]), TEST_STATUS.PASSED);
  });

  test.it('is Failed when any single step failed', () => {
    assert.equal(computeTestStatus([1, 2, 3], [pass(1), fail(2), pass(3)]), TEST_STATUS.FAILED);
    assert.equal(computeTestStatus([1, 2, 3], [fail(1), pass(2), pass(3)]), TEST_STATUS.FAILED);
    assert.equal(computeTestStatus([1, 2, 3], [pass(1), pass(2), fail(3)]), TEST_STATUS.FAILED);
  });

  test.it('is Failed for a partial run that stopped at a failing step', () => {
    assert.equal(computeTestStatus([1, 2, 3], [pass(1), fail(2)]), TEST_STATUS.FAILED);
  });

  test.it('is Not Run when the test was never executed', () => {
    assert.equal(computeTestStatus([1, 2], null), TEST_STATUS.NOT_RUN);
    assert.equal(computeTestStatus([1, 2], undefined), TEST_STATUS.NOT_RUN);
    assert.equal(computeTestStatus([1, 2], []), TEST_STATUS.NOT_RUN);
  });

  test.it('is Not Run (not Passed) when some steps have no result yet', () => {
    assert.equal(computeTestStatus([1, 2, 3], [pass(1), pass(2)]), TEST_STATUS.NOT_RUN);
  });

  test.it('is Not Run when a step was added after the last all-pass run', () => {
    assert.equal(computeTestStatus([1, 2, 4], [pass(1), pass(2)]), TEST_STATUS.NOT_RUN);
  });

  test.it('treats step ids as equal across number/string types', () => {
    assert.equal(computeTestStatus(['1', 2], [pass(1), pass('2')]), TEST_STATUS.PASSED);
  });

  test.it('is Not Run for a test case without steps', () => {
    assert.equal(computeTestStatus([], [pass(1)]), TEST_STATUS.NOT_RUN);
  });
});

test.describe('computeRequirementStatus', () => {
  test.it('is Verified when all linked tests passed', () => {
    assert.equal(
      computeRequirementStatus([TEST_STATUS.PASSED, TEST_STATUS.PASSED]),
      REQUIREMENT_STATUS.VERIFIED,
    );
  });

  test.it('is Failed when any linked test failed', () => {
    assert.equal(
      computeRequirementStatus([TEST_STATUS.PASSED, TEST_STATUS.FAILED]),
      REQUIREMENT_STATUS.FAILED,
    );
  });

  test.it('Failed takes precedence over tests that were not run', () => {
    assert.equal(
      computeRequirementStatus([TEST_STATUS.NOT_RUN, TEST_STATUS.FAILED, TEST_STATUS.PASSED]),
      REQUIREMENT_STATUS.FAILED,
    );
  });

  test.it('is Waiting for Tests when any linked test was not run', () => {
    assert.equal(
      computeRequirementStatus([TEST_STATUS.PASSED, TEST_STATUS.NOT_RUN]),
      REQUIREMENT_STATUS.WAITING_FOR_TESTS,
    );
  });

  test.it('is Waiting for Tests when there are no linked tests', () => {
    assert.equal(computeRequirementStatus([]), REQUIREMENT_STATUS.WAITING_FOR_TESTS);
    assert.equal(computeRequirementStatus(undefined), REQUIREMENT_STATUS.WAITING_FOR_TESTS);
  });

  test.it('composes with computeTestStatus end-to-end', () => {
    const testA = computeTestStatus([1, 2], [pass(1), pass(2)]);
    const testB = computeTestStatus([3, 4], [pass(3), fail(4)]);
    const testC = computeTestStatus([5], null);
    assert.equal(computeRequirementStatus([testA]), REQUIREMENT_STATUS.VERIFIED);
    assert.equal(computeRequirementStatus([testA, testC]), REQUIREMENT_STATUS.WAITING_FOR_TESTS);
    assert.equal(computeRequirementStatus([testA, testB, testC]), REQUIREMENT_STATUS.FAILED);
  });
});

test.describe('summarizeRequirements', () => {
  test.it('counts requirements per status', () => {
    const s = summarizeRequirements([
      REQUIREMENT_STATUS.VERIFIED,
      REQUIREMENT_STATUS.FAILED,
      REQUIREMENT_STATUS.WAITING_FOR_TESTS,
      REQUIREMENT_STATUS.VERIFIED,
    ]);
    assert.equal(s.total, 4);
    assert.equal(s[REQUIREMENT_STATUS.VERIFIED], 2);
    assert.equal(s[REQUIREMENT_STATUS.FAILED], 1);
    assert.equal(s[REQUIREMENT_STATUS.WAITING_FOR_TESTS], 1);
  });
});
