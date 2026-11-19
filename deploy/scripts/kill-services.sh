#!/usr/bin/env bash
# kill-services.sh — Kill the Aspasia service processes
# Run as root or with sudo

set -euo pipefail

echo "𛁏 Killing Aspasia services..."

# Kill the score-service (node process)
if pkill -f "score-service.js"; then
    echo "✓ score-service killed"
else
    echo "! score-service not running"
fi

# Kill the stream supervisor (node process)
if pkill -f "stream-supervisor.js"; then
    echo "✓ stream-supervisor killed"
else
    echo "! stream-supervisor not running"
fi

# Kill MediaMTX
if pkill -f "mediamtx"; then
    echo "✓ mediamtx killed"
else
    echo "! mediamtx not running"
fi

# Kill any remaining node processes related to this project
# (but NOT the current shell or vscode, etc.)
if pkill -f "node.*aspasia"; then
    echo "✓ remaining node processes killed"
else
    echo "! no remaining node-aspasia processes"
fi

echo "✓ All Aspasia services stopped"
