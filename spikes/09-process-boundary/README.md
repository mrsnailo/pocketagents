# S09 — Supervisor/agent process split and boot recovery

**Status:** pending (partial checks done)  
**Device:** Xiaomi Redmi Note 10S (M2101K7BG), Android 16 (API 36), arm64-v8a

## Checks done
- No `node` or `agent` processes running currently: `adb shell ps -A | grep -i node/agent` returned none
- Page size: 4096 (4KB). Device does not use 16KB pages currently; need to test/document 16KB compatibility separately if possible
- Device connected via wireless adb

## Plan
1. Start both supervisor and agent processes via test harness
2. Verify process isolation
3. Sleep runtime and verify it exits (no orphans)
4. Reboot device and verify supervisor/alarms restore within 2 minutes
5. Test 16KB page compatibility on compatible target if available

## Evidence to collect
- Process listings before/during/after
- Boot timestamps and restoration
- Native library inspection
- 16KB page test results (or explicit note if unverified)
