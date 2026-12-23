# Specification: `formatBytes(bytes)`

`src/format.mjs` must keep `pad2` and add a named export `formatBytes(bytes)`
that renders a non-negative byte count in binary IEC units:

- Units are `B`, `KiB`, `MiB`, and `GiB`, using a divisor of 1024 (not 1000).
- Values below 1024 return the integer byte count followed by ` B`, for example
  `formatBytes(512)` -> `512 B` and `formatBytes(1023)` -> `1023 B`.
- Larger values divide by 1024 repeatedly while the value is at least 1024,
  stopping at GiB, and format with exactly two decimal places, for example
  `formatBytes(1024)` -> `1.00 KiB`, `formatBytes(1536)` -> `1.50 KiB`, and
  `formatBytes(1048576)` -> `1.00 MiB`.
- Negative or non-finite input throws `RangeError`.
