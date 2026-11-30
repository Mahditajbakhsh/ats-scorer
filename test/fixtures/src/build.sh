#!/bin/sh
# Builds the synthetic test CVs in ../ from the HTML sources here. Needs Google Chrome and Python with Pillow.
# All people, companies and contact details in these files are fictional.
set -e
cd "$(dirname "$0")"
for f in single twocol table headerfooter complex; do
  google-chrome --headless --no-sandbox --disable-gpu --no-pdf-header-footer --print-to-pdf="../$f.pdf" "$f.html" 2>/dev/null
done
# Scanned CV: the single-column CV as a picture only, no text layer.
pdftoppm -r 100 -png -singlefile ../single.pdf /tmp/scan_page
python3 -c "from PIL import Image; Image.open('/tmp/scan_page.png').convert('RGB').save('../scanned.pdf', resolution=100)"
