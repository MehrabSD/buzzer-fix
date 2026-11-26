#!/bin/sh
# Quiz Buzzer: run ./start-mac-linux.sh  (add --tunnel for an internet link, --fresh to start over)
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get the LTS version from https://nodejs.org (macOS: brew install node)."
  exit 1
fi

if [ ! -f node_modules/ws/package.json ]; then
  echo "Installing the two small packages the buzzer needs. This happens only once..."
  npm install --omit=dev --no-audit --no-fund || exit 1
fi

exec node server.js --open "$@"
