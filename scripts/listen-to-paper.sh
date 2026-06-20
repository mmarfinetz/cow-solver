#!/bin/bash

# Script to listen to the converted LaTeX paper using macOS text-to-speech

PAPER_FILE="docs/hybrid_ga_mev_arxiv_readable.txt"

# Colors for output
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${GREEN}🎧 Paper Audio Playback${NC}"
echo ""
echo "Choose an option:"
echo "  1) Play entire paper (slow speed)"
echo "  2) Play entire paper (normal speed)"
echo "  3) Play entire paper (fast speed)"
echo "  4) Play specific section only"
echo "  5) Export to audio file (AIFF format)"
echo "  6) Stop current playback"
echo ""

# If no argument, show menu
if [ -z "$1" ]; then
    read -p "Enter choice [1-6]: " choice
else
    choice=$1
fi

case $choice in
    1)
        echo -e "${BLUE}▶ Playing at slow speed (150 words/min)...${NC}"
        say -f "$PAPER_FILE" -r 150
        ;;
    2)
        echo -e "${BLUE}▶ Playing at normal speed (200 words/min)...${NC}"
        say -f "$PAPER_FILE" -r 200
        ;;
    3)
        echo -e "${BLUE}▶ Playing at fast speed (300 words/min)...${NC}"
        say -f "$PAPER_FILE" -r 300
        ;;
    4)
        echo ""
        echo "Available sections:"
        grep -n "=== SECTION:" "$PAPER_FILE" | nl -v 1
        echo ""
        read -p "Enter section number: " section_num
        
        # Extract section
        start_line=$(grep -n "=== SECTION:" "$PAPER_FILE" | sed -n "${section_num}p" | cut -d: -f1)
        next_section=$((section_num + 1))
        end_line=$(grep -n "=== SECTION:" "$PAPER_FILE" | sed -n "${next_section}p" | cut -d: -f1)
        
        if [ -z "$end_line" ]; then
            # Last section - go to end
            sed -n "${start_line},\$p" "$PAPER_FILE" | say -r 200
        else
            # Middle section
            sed -n "${start_line},$((end_line-1))p" "$PAPER_FILE" | say -r 200
        fi
        ;;
    5)
        output_file="docs/hybrid_ga_mev_arxiv_audio.aiff"
        echo -e "${BLUE}🎙️  Generating audio file...${NC}"
        echo "This may take a few minutes..."
        say -f "$PAPER_FILE" -o "$output_file" -r 200
        echo -e "${GREEN}✓ Audio saved to: $output_file${NC}"
        echo "You can convert to MP3 using: ffmpeg -i $output_file ${output_file%.aiff}.mp3"
        ;;
    6)
        echo -e "${BLUE}⏹  Stopping playback...${NC}"
        killall say 2>/dev/null
        echo "Stopped."
        ;;
    *)
        echo "Invalid choice"
        exit 1
        ;;
esac

