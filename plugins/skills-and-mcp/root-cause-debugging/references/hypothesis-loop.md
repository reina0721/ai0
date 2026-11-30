# Hypothesis loop

Write a prediction before testing. A useful prediction names the relevant observable and states what should differ when one input, dependency, or timing condition changes.

1. Keep one failing fixture or trace as a baseline.
2. Instrument the narrowest boundary that would distinguish the two most plausible causes.
3. Run the same fixture. Record which predictions matched and discard incompatible hypotheses.
4. When transient behavior matters, repeat enough times to account for the observed failure rate and record the samples.
5. Remove temporary instrumentation after verification. Preserve a regression test when existing tests cannot catch the bug.
