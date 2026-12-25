#!/usr/bin/env bash
# The compiler on the three programs of Allegro's milestone 4, which are in the standard language. The
# engine that reads it is not copied here, so this makes a copy of Allegro at the pinned commit, puts our
# kernel and compiler in it, and runs the corpus check on m4 alone, against both kernels, and the programs
# themselves on the machine calling compiled code. Each program is run apart for each of the three, as many
# at a time as there are processors: one run after another in one process hides what goes wrong only in a
# process just started.
#
# Allegro first makes records of its standard language, which takes minutes. They are kept in dist/, which
# git ignores, by the pinned commit and the kernel that made them, so that only the first run makes them.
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
cp "$here"/next/kernel/{machine,values,core,create}.ts next/kernel/
rm -rf compile && cp -r "$here/compile" compile
rm -rf next/corpus/allegretto/m[1-3]

records="$here/dist/m4-$({ echo "$pin"; cat next/kernel/{machine,values,core}.ts; } | git hash-object --stdin)"
if [ -d "$records" ]; then mkdir -p dist && cp -r "$records" dist/next-built
else
  echo "making the records of the standard language, which takes minutes"
  node --import tsx next/tools/build-records.ts
  mkdir -p "$here/dist" && cp -r dist/next-built "$records.$$" && mv "$records.$$" "$records"
fi

check() { # a program and a kernel
  local log="$work/$2-$(basename "$1").log"
  if CORPUS_PROGRAM="/$1" node --import tsx --test --test-reporter=tap --test-timeout=200000 \
    --test-name-pattern "every (call|program).*by the $2 kernel" compile/corpus.test.ts > "$log" 2>&1
  then echo "ok: $1, by the $2 kernel"
  else echo "FAILED: $1, by the $2 kernel"; cat "$log"; return 1
  fi
}
export -f check
export work
programs="$(cd next/corpus/allegretto && ls -d m4/*.alg)"
for kernel in machine reference compiled; do for program in $programs; do echo "$program $kernel"; done; done |
  xargs -P "$(node -p "os.availableParallelism()")" -L 1 bash -c 'check "$@"' check

# The answers given by compiled code: 1,916 and 2,048 since types that hold methods are compiled once.
for kernel in machine reference; do
  answers="$(cat "$work/$kernel"-*.log | sed -n 's/.*"numbers": \([0-9]*\).*/\1/p' | awk '{ n += $1 } END { print n + 0 }')"
  echo "$kernel: $answers answered by compiled code"
  [ "$answers" -ge 1850 ]
done
cat "$work"/compiled-*.log | grep -E '"(asked|answered)"'
