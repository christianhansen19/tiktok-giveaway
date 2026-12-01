#!/bin/sh
# Render each promo page to a 1080x1350 PNG with headless Chrome.
cd "$(dirname "$0")"
for f in discord-promo giveaway-promo livefest-promo; do
  [ -f "$f.html" ] || continue
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --hide-scrollbars --force-device-scale-factor=1 \
    --virtual-time-budget=4000 --window-size=1080,1350 --screenshot="$f.png" "file://$PWD/$f.html" >/dev/null 2>&1
  echo "rendered $f.png"
done
