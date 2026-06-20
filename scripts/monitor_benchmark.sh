#!/bin/bash

echo "🔍 Monitoring benchmark completion..."
echo "Started at: $(date)"
echo ""

while true; do
  if [ -f "benchmarks/results/results_angeris.json" ]; then
    echo ""
    echo "✅ BENCHMARK COMPLETED!"
    echo "Finished at: $(date)"
    echo ""
    echo "Results file created:"
    ls -lh benchmarks/results/results_angeris.json
    echo ""
    echo "Number of runs:"
    jq '. | length' benchmarks/results/results_angeris.json 2>/dev/null || echo "JSON parsing..."
    echo ""
    echo "Process status:"
    ps aux | grep 8440 | grep -v grep || echo "Process finished"
    echo ""
    echo "Quick validation:"
    echo "  - GA found profit:" $(jq '[.[] | select(.ga.gross != "0")] | length' benchmarks/results/results_angeris.json 2>/dev/null || echo "?")
    echo "  - Split found profit:" $(jq '[.[] | select(.split.gross != "0")] | length' benchmarks/results/results_angeris.json 2>/dev/null || echo "?")
    echo "  - MILP found profit:" $(jq '[.[] | select(.milp.gross != "0")] | length' benchmarks/results/results_angeris.json 2>/dev/null || echo "?")
    break
  fi

  CURRENT_TIME=$(date "+%H:%M:%S")
  echo "[$CURRENT_TIME] ⏳ Still running..."
  ps aux | grep 8440 | grep -v grep | awk '{print "  CPU:", $3"%", "MEM:", $6/1024 "MB", "TIME:", $10}' | head -1

  sleep 30
done

echo ""
echo "🎯 Next step: npm run figures"
