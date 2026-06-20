#!/bin/bash
set -e

echo "➡️ Running coverage with nyc + mocha"
mkdir -p coverage
./node_modules/.bin/nyc --reporter=text-summary --reporter=html \
  ./node_modules/.bin/mocha 'test/**/*.test.ts' --require ts-node/register --timeout 60000 --exit

echo "✔️ Coverage report generated in ./coverage"

