# Publish the app to Vercel against preprod: build here, upload the result.
#
# The page reads the chain through api/blockfrost.js, which needs a provider
# key in the Vercel project: DEMETER_API_KEY (a Demeter Blockfrost port on
# preprod) or BLOCKFROST_PROJECT_ID. Add it once, as a secret, from this
# directory:
#   vercel env add DEMETER_API_KEY --environment production --sensitive
# Without one the app asks each visitor for a key.
#
# Invoked via `sh scripts/deploy-vercel.sh` from frontend/.
set -eu

if ! command -v vercel >/dev/null 2>&1; then
  echo "✗ The Vercel CLI is not installed: npm install -g vercel, then vercel login."
  exit 1
fi
if [ ! -f ../deployments/preprod.json ]; then
  echo "• No deployments/preprod.json yet (run just deploy first): the app will"
  echo "  show its overview, but no facilities."
fi

[ -f .vercel/project.json ] || vercel link --yes --project "${VERCEL_PROJECT:-bollard-cardano}"
vercel pull --yes --environment=production >/dev/null
vercel build --prod

# A provider key must never ship in the page. The build command blanks the
# VITE_* keys; make sure none of the keys this machine holds made it in anyway.
keys=""
for file in ../off-chain/.env.local .env.local .env .vercel/.env.production.local; do
  [ -f "$file" ] || continue
  keys="$keys $(grep -E '^(VITE_)?(BLOCKFROST_PROJECT_ID|KOIOS_API_KEY|DEMETER_API_KEY)=' "$file" | cut -d= -f2- | tr -d "\"' " || true)"
done
for key in $keys; do
  [ "${#key}" -ge 8 ] || continue
  if grep -rqF -- "$key" .vercel/output/static; then
    echo "✗ A provider key held on this machine is in the built page. Not deploying."
    exit 1
  fi
done

# The page must render: load the exact files about to go up in Chromium and
# fail on any script error (a bundling fault once shipped a blank page).
if ! BOLLARD_APP_DIR=.vercel/output/static npx playwright test e2e/smoke.spec.ts; then
  echo "✗ The built app did not render (or Chromium is missing: npx playwright install chromium). Not deploying."
  exit 1
fi

vercel deploy --prebuilt --prod
