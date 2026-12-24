# Gateway measurements, 24 December 2026

Compared commit `46b0843` with the revised gateway on one Apple silicon Mac, using Node.js 26.15.0. Each version ran seven times in a fresh process. The order alternated, starting with the older version. Each run used the [same loopback fixture](../lab/README.md#measure-the-gateway-offline) and checked every byte of all 248 responses, including 20 warmups. All 3,472 responses matched.

The table shows medians across runs. Each latency percentile is calculated within a run first. The process includes the scripted backend, gateway and client. CPU and peak resident memory cover that process. These results measure local transport and validation, with no remote model, disk recording, fallback or dashboard subscriber.

| Measurement | 46b0843 | Revised |
| --- | ---: | ---: |
| Sequential · TTFT p50, ms | 1.544 | 1.199 |
| Sequential · TTFT p95, ms | 10.748 | 7.557 |
| Sequential · wall time, ms | 328.662 | 245.044 |
| Sequential · CPU time, ms | 215.151 | 188.086 |
| Sequential · peak RSS, MiB | 107.297 | 99.953 |
| 32 concurrent · TTFT p50, ms | 51.464 | 51.211 |
| 32 concurrent · TTFT p95, ms | 103.797 | 95.860 |
| 32 concurrent · wall time, ms | 315.230 | 274.232 |
| 32 concurrent · CPU time, ms | 196.920 | 167.765 |
| 32 concurrent · peak RSS, MiB | 128.078 | 125.781 |

Sequential TTFT p50 improved in every pair. Concurrent wall time improved in three of seven pairs, with wide variation in both directions. The lower median alone does not establish a consistent concurrent speedup. The process high-water mark includes the preceding sequential phase.

## Individual runs

Times are milliseconds. Each pair is shown in execution order. The sequential phase has 100 requests and the concurrent phase has four waves of 32.

| Pair | Version | Sequential TTFT p50 | p95 | CPU | Concurrent TTFT p50 | p95 | CPU | Concurrent wall |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 46b0843 | 1.59 | 14.796 | 208.114 | 59.688 | 106.447 | 208.021 | 333.218 |
| 1 | Revised | 1.199 | 2.416 | 197.38 | 74.469 | 146.351 | 165.18 | 379.961 |
| 2 | Revised | 1.197 | 7.557 | 181.683 | 51.211 | 95.86 | 145.534 | 267.056 |
| 2 | 46b0843 | 1.423 | 17.305 | 215.151 | 49.926 | 103.797 | 196.92 | 315.23 |
| 3 | 46b0843 | 1.544 | 10.748 | 227.111 | 51.464 | 111.681 | 186.896 | 299.344 |
| 3 | Revised | 1.161 | 2.219 | 175.493 | 40.522 | 70.28 | 164.397 | 257.397 |
| 4 | Revised | 1.178 | 7.755 | 188.086 | 50.449 | 66.637 | 174.198 | 274.232 |
| 4 | 46b0843 | 1.483 | 7.137 | 208.009 | 55.534 | 111.153 | 203.518 | 317.809 |
| 5 | 46b0843 | 1.362 | 6.707 | 199.032 | 68.096 | 80.617 | 183.544 | 341.635 |
| 5 | Revised | 1.315 | 8.583 | 181.539 | 62.162 | 142.312 | 167.765 | 350.012 |
| 6 | Revised | 1.37 | 12.363 | 189.634 | 70.204 | 98.814 | 194.685 | 385.134 |
| 6 | 46b0843 | 1.913 | 15.866 | 221.182 | 40.894 | 57.627 | 225.675 | 209.178 |
| 7 | 46b0843 | 1.734 | 3.299 | 225.642 | 30.819 | 46.568 | 187.371 | 167.984 |
| 7 | Revised | 1.658 | 5.21 | 194.833 | 34.185 | 50.138 | 199.377 | 210.888 |
