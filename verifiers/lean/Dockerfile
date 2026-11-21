# syntax=docker/dockerfile:1
# The Lean verifier (F-004): leanvfy's verification pipeline behind the F-003
# verifier contract. See README.md for how to build and run it.
#
# Stages:
#   system     Ubuntu plus the few system tools the scripts need
#   toolchain  the Lean release and the verifier binaries from toolchain.lock,
#              each checked against its sha256 (scripts/provision-toolchain.sh)
#   mathlib    the Mathlib release from mathlib.lock, compiled from source with
#              that toolchain (verifier/build-mathlib.sh)
#   final      system + toolchain + mathlib + the verifier scripts
#
# Only the final stage ends up in the image; build tools and network access
# during the build never reach a run.

ARG UBUNTU=ubuntu:24.04@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289

FROM ${UBUNTU} AS system
# bubblewrap: the jails; git: fetching and Lake's revision checks; jq: JSON;
# curl + ca-certificates: provisioning; zstd: the Lean tarball.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap git jq curl ca-certificates zstd \
    && rm -rf /var/lib/apt/lists/*

FROM system AS toolchain
COPY toolchain.lock /opt/leanvfy/toolchain.lock
COPY scripts/provision-toolchain.sh /opt/leanvfy/scripts/provision-toolchain.sh
# provision-toolchain.sh is used unchanged and calls sudo; the build already
# runs as root, so a pass-through shim stands in for it in this stage only.
RUN printf '#!/bin/sh\nexec "$@"\n' >/usr/local/bin/sudo && chmod 0755 /usr/local/bin/sudo \
    && bash /opt/leanvfy/scripts/provision-toolchain.sh /opt/leanvfy/toolchain.lock \
    && rm /usr/local/bin/sudo

FROM toolchain AS mathlib
COPY mathlib.lock /opt/leanvfy/mathlib.lock
COPY verifier/build-mathlib.sh /opt/leanvfy/verifier/build-mathlib.sh
# Concurrent `lean` processes of the build (Lake follows LEAN_NUM_THREADS); empty
# means one per CPU. Lower it on machines with little memory. It cannot change
# what is built, only how many files are compiled at once.
ARG MATHLIB_BUILD_THREADS=
ENV MATHLIB=/opt/leanvfy/verifier/build-mathlib.sh MATHLIB_LOCK=/opt/leanvfy/mathlib.lock
RUN bash $MATHLIB $MATHLIB_LOCK /opt/mathlib clone
# Milestones in separate layers, so an interrupted build resumes after the last one.
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build \
    Batteries Aesop Qq Plausible ProofWidgets ImportGraph LeanSearchClient Mathlib.Tactic
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build \
    Mathlib.Algebra.Ring.Basic Mathlib.Order.CompleteLattice.Basic Mathlib.Data.Nat.Prime.Basic
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build \
    Mathlib.Topology.Algebra.Module.Basic Mathlib.LinearAlgebra.Matrix.Determinant.Basic
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build \
    Mathlib.Analysis.SpecialFunctions.Pow.Real Mathlib.NumberTheory.Padics.PadicNumbers
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build \
    Mathlib.MeasureTheory.Integral.Bochner.Basic Mathlib.AlgebraicGeometry.Scheme
RUN LEAN_NUM_THREADS=$MATHLIB_BUILD_THREADS bash $MATHLIB $MATHLIB_LOCK /opt/mathlib build Mathlib
RUN bash $MATHLIB $MATHLIB_LOCK /opt/mathlib seal

# Test-only: the Mathlib sources and manifest without the build, so that tests
# not involving Mathlib can run against a fresh image in minutes (test/README in
# README.md). Never published: it has no prebuilt Mathlib.
FROM toolchain AS mathlib-sources
COPY mathlib.lock /opt/leanvfy/mathlib.lock
COPY verifier/build-mathlib.sh /opt/leanvfy/verifier/build-mathlib.sh
RUN bash /opt/leanvfy/verifier/build-mathlib.sh /opt/leanvfy/mathlib.lock /opt/mathlib clone >/dev/null \
    && chown -R root:root /opt/mathlib && chmod -R a-w /opt/mathlib

FROM system AS runtime
COPY --from=toolchain /opt/lean /opt/lean
COPY --from=toolchain /opt/bin /opt/bin
COPY toolchain.lock mathlib.lock /opt/leanvfy/
COPY patches /opt/leanvfy/patches
COPY scripts /opt/leanvfy/scripts
COPY verifier /opt/leanvfy/verifier
# versions.json is what verdict.json reports as `versions`, derived from the two
# lock files, so the image states exactly what judged a submission.
# packages.txt records the Ubuntu packages the image was built with.
RUN bash /opt/leanvfy/verifier/verifier.sh versions >/opt/leanvfy/versions.json \
    && cat /opt/leanvfy/versions.json \
    && dpkg-query -W -f '${Package} ${Version}\n' >/opt/leanvfy/packages.txt \
    && chown -R root:root /opt/leanvfy && chmod -R a-w,a+rX /opt/leanvfy
# Root, on purpose: see README.md, "Docker flags". Every jail drops to an
# unprivileged uid without capabilities (verifier/bwrap).
USER root
ENTRYPOINT ["/opt/leanvfy/verifier/verifier.sh"]

FROM runtime AS core
COPY --from=mathlib-sources /opt/mathlib /opt/mathlib

# The image: the runtime plus the prebuilt Mathlib.
FROM runtime AS final
COPY --from=mathlib /opt/mathlib /opt/mathlib
