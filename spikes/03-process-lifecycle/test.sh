#!/bin/bash
export PATH=$PATH:/Users/tubeonai/Library/Android/sdk/platform-tools
ADB="adb -s adb-W49XXSCU5TUWSSLN-44nfnS._adb-tls-connect._tcp"
SUCCESS=0
for i in $(seq 1 50); do
  # Start
  $ADB shell "cd /data/local/tmp && LD_LIBRARY_PATH=/data/local/tmp nohup ./nodetest /data/local/tmp/agent_test.js >/dev/null 2>&1 &" >/dev/null 2>&1
  sleep 2
  # Check if running
  RUNNING=$($ADB shell "ps | grep nodetest | grep -v grep | wc -l" 2>&1 | tr -d '\r\n')
  if [ "$RUNNING" -ge 1 ]; then
    SUCCESS=$((SUCCESS + 1))
  fi
  # Kill all nodetest
  $ADB shell "pkill -f 'nodetest /data/local/tmp/agent_test.js' 2>&1; pkill nodetest 2>&1" >/dev/null
  sleep 1
done
echo "SUCCESS:$SUCCESS/50"
