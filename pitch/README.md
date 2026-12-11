# Pitch

`bollard-pitch.pdf` is printed from `deck.html` (16:9 pages, 1600 × 900 px).
To print it again after editing the HTML (fonts load from Google Fonts, so
this needs a network connection):

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
  --no-pdf-header-footer --virtual-time-budget=10000 \
  --print-to-pdf=bollard-pitch.pdf "file://$PWD/deck.html"
```

On Linux, replace the Chrome path with `google-chrome` or `chromium`.

The transaction fees on the unit-economics page were measured by building each
transaction with the Bollard client against the real scripts (see
`off-chain/src/lifecycle.test.ts` for the same flows). Costs, fee level and
volumes on the profitability page are planning assumptions.
