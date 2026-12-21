#!/usr/bin/env bash
# The compiler on the three programs of Allegro's milestone 4, which are in the standard language. The
# engine that reads it is not copied here, so this makes a copy of Allegro at the pinned commit, puts our
# kernel and compiler in it, and runs the corpus check on m4 alone, against both kernels.
#
#   bash compile/m4.sh [an Allegro repository: a path or a URL]
#
# The repository is only read. The copy goes in a new temporary folder, which is removed at the end.
set -euo pipefail
from="${1:-https://github.com/majodali/allegro.git}"
pin=e3f8088e31de304732ae7d1f92b304212858e356
here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --no-checkout "$from" "$work/allegro"
cd "$work/allegro"
git checkout --quiet --detach "$pin"
ln -s "$here/node_modules" node_modules
# The files of the kernel that are changed here (UPSTREAM.md).
cp "$here"/next/kernel/{machine,values,core}.ts next/kernel/
rm -rf compile && cp -r "$here/compile" compile
rm -rf next/corpus/allegretto/m[1-3]
# The check asks for 1,000 answers by compiled code, which three programs do not make.
sed -i 's/by.numbers >= 1_000/by.numbers >= 800/' compile/corpus.test.ts
node --import tsx --test --test-timeout=500000 --test-name-pattern "every call" compile/corpus.test.ts
