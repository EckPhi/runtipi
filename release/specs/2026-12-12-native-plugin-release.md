# Native plugin release builds

Approved design: build AMD64 and ARM64 in parallel on native GitHub runners,
cache Docker layers separately per architecture, and merge both immutable
digests into the requested release tag. Keep the existing test gates, resolved
source SHA, version checks, fork namespace, build arguments and draft release.

The previous run completed the AMD64 bundle in 21.2 seconds but the emulated
ARM64 frontend stopped logging after `transforming...` until cancellation
roughly 54 minutes later. Native runners remove QEMU from this build path.

Publish the version tag only after both builds succeed. Missing digest artifacts
must fail the merge. Cache export failure must not invalidate a good image.
