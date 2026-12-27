#!/bin/bash
export PATH=$PATH:/Users/tubeonai/Library/Android/sdk/platform-tools
ADB="adb -s adb-W49XXSCU5TUWSSLN-44nfnS._adb-tls-connect._tcp"
for i in $(seq 1 10); do
  # Kill any running
  $ADB shell "pkill nodetest 2>&1" >/dev/null
  sleep 1
  START=$(date +%s%N)
  $ADB shell "cd /data/local/tmp && LD_LIBRARY_PATH=/data/local/tmp timeout 5 ./nodetest /data/local/tmp/agent_test.js >/dev/null 2>&1 &" >/dev/null 2>&1
  # Wait a bit for ready
  sleep 3
  END=$(date +%s%N)
  ELAPSED=$(( (END - START) / 1000000 ))
  # Get RSS
  PID=$($ADB shell "ps | grep nodetest | grep -v grep | awk '{print \$2}'" 2>&1 | tr -d '\r\n' | head -1)
  RSS=""
  if [ ! -z "$PID" ]; then
    RSS=$($ADB shell "cat /proc/$PID/status 2>&1 | grep VmRSS" 2>&1 | tr -d '\r\n')
  fi
  echo "RUN$i: ${ELAPSED}ms $RSS"
  $ADB shell "pkill nodetest 2>&1" >/dev/null
  sleep 2
done
