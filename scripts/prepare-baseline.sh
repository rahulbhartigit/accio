#!/bin/sh
# Historical baselines share the installed, audited dependency tree.
set -eu
ref=$1
baseline=$2
git archive "$ref" | tar -x -C "$baseline"
ln -s "$PWD/node_modules" "$baseline/node_modules"
# Zod 4 requires the key schema for the two admin response dictionaries.
routes="$baseline/src/modules/support-ai/routes.ts"
sed -e 's/z.record(z.unknown())/z.record(z.string(), z.unknown())/' \
    -e 's/z.record(z.number().int().nonnegative())/z.record(z.string(), z.number().int().nonnegative())/' \
    "$routes" > "$routes.new"
mv "$routes.new" "$routes"
