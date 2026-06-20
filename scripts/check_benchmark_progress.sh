#!/bin/bash
echo "=== BENCHMARK PROGRESS ==="
echo ""
echo "Process status:"
ps aux | grep "run_benchmark.ts" | grep -v grep || echo "  No benchmark process running"
echo ""
echo "Latest log entries:"
tail -n 30 benchmarks/results/benchmark.log 2>/dev/null || echo "  No log file yet"
echo ""
echo "Results file:"
if [ -f "benchmarks/results/results_angeris.json" ]; then
  RUNS=$(jq '. | length' benchmarks/results/results_angeris.json 2>/dev/null || echo "0")
  echo "  Completed runs: $RUNS / 12600 ($(echo "scale=1; $RUNS * 100 / 12600" | bc)%)"
  echo "  File size: $(du -h benchmarks/results/results_angeris.json | cut -f1)"
else
  echo "  Not created yet"
fi
echo ""
echo "Expected completion: 4-8 hours from start"
