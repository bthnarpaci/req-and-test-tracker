'use strict';

/**
 * Status rules (single source of truth — the API and the board both use these).
 *
 * Test case (based on its LATEST run only; older runs are history):
 *   - no run yet, or the latest run has no recorded step results  -> NOT_RUN
 *   - any step result in the latest run is FAIL                    -> FAILED
 *   - every current step has a PASS result in the latest run       -> PASSED
 *   - otherwise (run incomplete / steps added after the run)       -> NOT_RUN
 *
 * Requirement (based on the statuses of its linked test cases):
 *   - any linked test FAILED                       -> FAILED   (takes precedence)
 *   - any linked test NOT_RUN, or no tests at all  -> WAITING_FOR_TESTS
 *   - all linked tests PASSED                      -> VERIFIED
 */

const TEST_STATUS = Object.freeze({
  NOT_RUN: 'Not Run',
  PASSED: 'Passed',
  FAILED: 'Failed',
});

const REQUIREMENT_STATUS = Object.freeze({
  WAITING_FOR_TESTS: 'Waiting for Tests',
  VERIFIED: 'Verified',
  FAILED: 'Failed',
});

const STEP_RESULT = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
});

/**
 * @param {Array<number|string>} stepIds ids of the test case's current steps
 * @param {Array<{step_id:number|string, result:string}>|null} latestRunResults
 *        step results of the latest run, or null/undefined when never run
 */
function computeTestStatus(stepIds, latestRunResults) {
  if (!Array.isArray(latestRunResults) || latestRunResults.length === 0) {
    return TEST_STATUS.NOT_RUN;
  }
  if (latestRunResults.some((r) => r.result === STEP_RESULT.FAIL)) {
    return TEST_STATUS.FAILED;
  }
  const ids = Array.isArray(stepIds) ? stepIds : [];
  if (ids.length === 0) {
    return TEST_STATUS.NOT_RUN;
  }
  const passed = new Set(
    latestRunResults
      .filter((r) => r.result === STEP_RESULT.PASS)
      .map((r) => String(r.step_id)),
  );
  return ids.every((id) => passed.has(String(id))) ? TEST_STATUS.PASSED : TEST_STATUS.NOT_RUN;
}

/**
 * @param {string[]} testStatuses statuses of the requirement's linked test cases
 */
function computeRequirementStatus(testStatuses) {
  const list = Array.isArray(testStatuses) ? testStatuses : [];
  if (list.includes(TEST_STATUS.FAILED)) return REQUIREMENT_STATUS.FAILED;
  if (list.length === 0 || list.includes(TEST_STATUS.NOT_RUN)) {
    return REQUIREMENT_STATUS.WAITING_FOR_TESTS;
  }
  return list.every((s) => s === TEST_STATUS.PASSED)
    ? REQUIREMENT_STATUS.VERIFIED
    : REQUIREMENT_STATUS.WAITING_FOR_TESTS;
}

/**
 * Status of a single run, from the results it recorded and the steps it was run against.
 * Used for test history rows.
 */
function computeRunStatus(stepIds, runResults) {
  return computeTestStatus(stepIds, runResults);
}

/** Counts requirement statuses for a sprint board summary. */
function summarizeRequirements(requirementStatuses) {
  const summary = {
    total: 0,
    [REQUIREMENT_STATUS.WAITING_FOR_TESTS]: 0,
    [REQUIREMENT_STATUS.VERIFIED]: 0,
    [REQUIREMENT_STATUS.FAILED]: 0,
  };
  for (const s of requirementStatuses || []) {
    summary.total += 1;
    if (s in summary) summary[s] += 1;
  }
  return summary;
}

module.exports = {
  TEST_STATUS,
  REQUIREMENT_STATUS,
  STEP_RESULT,
  computeTestStatus,
  computeRequirementStatus,
  computeRunStatus,
  summarizeRequirements,
};
