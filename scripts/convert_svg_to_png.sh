#!/bin/bash

cd arxiv_submission/figures || exit 1

for f in *.svg; do
  [ -e "$f" ] || continue
  png="${f%.svg}.png"

  if command -v rsvg-convert >/dev/null 2>&1; then
    rsvg-convert -o "$png" "$f" && echo "✓ $f -> $png"
  elif command -v magick >/dev/null 2>&1; then
    magick convert "$f" "$png" && echo "✓ $f -> $png"
  elif command -v inkscape >/dev/null 2>&1; then
    inkscape "$f" --export-type=png --export-filename="$png" && echo "✓ $f -> $png"
  else
    echo "❌ No SVG converter found (need rsvg-convert, magick, or inkscape)"
    exit 1
  fi
done

echo ""
echo "Conversion complete!"
ls -lh *.png | tail -10
