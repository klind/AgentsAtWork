# Testing

- Every behaviour a change adds or fixes has a test that fails without the change.
- Test through the public surface of a module, not its private functions.
- Do not write tautological tests.
- One reason to fail per test, and a name that says what is expected.
- No test depends on another test, on the order tests run in, or on the clock.
- A flaky test is a failing test. Fix it or delete it; never retry it into passing.

<!-- Fill in: your test framework, where tests live, what is mocked and what never is, and the
     coverage your team expects beyond the teampack's coverage_target. -->
