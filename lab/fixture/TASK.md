Fix the schedule merge bug in this repository. Overlapping or touching windows
must merge without losing any covered time. The input can be unsorted and
contain nested windows. Callers reuse the original arrays, so the operation
must not modify them or share mutable windows with its output.

Investigate the failure, fix the implementation, add a regression test for
input preservation, and run the test suite. Keep the public API and existing
tests. Do not add dependencies or commit. Report what you actually ran.
