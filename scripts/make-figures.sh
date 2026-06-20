#!/usr/bin/env bash
set -euo pipefail

# One-command pipeline:
# 1) Run benchmark over instances with given seeds and concurrency
# 2) Aggregate stats (Wilcoxon, bootstrap CI, effect size, ECDF)
# 3) Generate ECDF + Pareto SVG figures in docs/figures
# 4) Try to compile LaTeX (if latexmk/tectonic/pdflatex available)

INST_DIR=${1:-benchmarks/instances}
SEEDS=${2:-30}
OUT_JSON=${3:-benchmarks/results/results.json}
CONCURRENCY=${4:-8}

echo "[make-figures] Instances: $INST_DIR | Seeds: $SEEDS | Out: $OUT_JSON | Concurrency: $CONCURRENCY"

echo "[make-figures] Step 1/4: Running benchmark"
npx ts-node scripts/bench/run_benchmark.ts "$INST_DIR" "$SEEDS" "$OUT_JSON" "$CONCURRENCY"

echo "[make-figures] Step 2/4: Aggregating stats"
npx ts-node scripts/bench/aggregate_results.ts "$OUT_JSON" benchmarks/results/aggregate.json

echo "[make-figures] Step 3/4: Generating plots"
npx ts-node scripts/bench/plot_figures.ts "$OUT_JSON" docs/figures

# Attempt to convert SVG figures to PNG/PDF for LaTeX inclusion
echo "[make-figures] Converting SVG figures to PNG/PDF if tools available"
if command -v rsvg-convert >/dev/null 2>&1; then
  for f in docs/figures/*.svg; do
    [ -e "$f" ] || continue
    png="${f%.svg}.png"
    echo "  rsvg-convert: $f -> $png"
    rsvg-convert -o "$png" "$f" || true
  done
elif command -v inkscape >/dev/null 2>&1; then
  for f in docs/figures/*.svg; do
    [ -e "$f" ] || continue
    pdf="${f%.svg}.pdf"
    echo "  inkscape: $f -> $pdf"
    inkscape "$f" --export-type=pdf --export-filename="$pdf" || true
  done
elif command -v magick >/dev/null 2>&1; then
  for f in docs/figures/*.svg; do
    [ -e "$f" ] || continue
    png="${f%.svg}.png"
    echo "  magick: $f -> $png"
    magick convert "$f" "$png" || true
  done
else
  echo "[make-figures] No SVG converter found (rsvg-convert/inkscape/magick). Skipping."
fi

compile_tex() {
  local texfile="$1"
  local dir=$(dirname "$texfile")
  local base=$(basename "$texfile")
  echo "[make-figures] Compiling LaTeX: $texfile"
  if command -v latexmk >/dev/null 2>&1; then
    # Enable shell-escape to support \includesvg when no PNG/PDF is present
    (cd "$dir" && latexmk -pdf -shell-escape -interaction=nonstopmode "$base")
  elif command -v tectonic >/dev/null 2>&1; then
    (cd "$dir" && tectonic "$base")
  elif command -v pdflatex >/dev/null 2>&1; then
    # Run twice and allow shell-escape for SVG inclusion
    (cd "$dir" && pdflatex -shell-escape -interaction=nonstopmode "$base" && pdflatex -shell-escape -interaction=nonstopmode "$base")
  else
    echo "[make-figures] Skipping TeX build (no latexmk/tectonic/pdflatex installed)."
    return 1
  fi
}

echo "[make-figures] Step 4/4: Building PDFs (if tools present)"
compile_tex docs/hybrid_ga_mev_arxiv.tex || true
compile_tex docs/hybrid_ga_mev_arbitrage.tex || true

echo "[make-figures] Done. Figures in docs/figures, results in benchmarks/results."
