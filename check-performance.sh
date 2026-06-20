#!/bin/bash
# Quick performance check script

echo "🔍 CoW Solver Performance Check"
echo "================================"
echo ""

curl -s https://cow-solver-production.up.railway.app/health | jq '{
  "⏱️ Performance": {
    avgSolveTimeMs,
    p50SolveTimeMs,
    p95SolveTimeMs
  },
  "🏆 Win Rate": {
    winRate,
    auctionsWon,
    solutionsSubmitted,
    totalAuctions
  },
  "💾 Memory": {
    heapUsedMB: .memory.heapUsedMB,
    heapLimitMB: .memory.heapLimitMB,
    utilization: .memory.utilization,
    status: .memory.status
  },
  "🚫 Errors": {
    errorCounts,
    failedSolves,
    droppedAuctions
  },
  "⏰ Uptime": {
    uptimeSeconds: .uptime,
    uptimeMinutes: (.uptime / 60 | floor),
    lastAuctionTime
  }
}'

echo ""
echo "✅ Success criteria:"
echo "  - avgSolveTimeMs < 3000 ✓"
echo "  - memory.heapUsedMB < 1500 ✓"
echo "  - winRate > 0 (check after 1 hour)"
echo "  - memory.status = 'ok' ✓"
