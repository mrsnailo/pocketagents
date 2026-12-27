# Emulator ANR observed during swipe verification

At 2026-11-02 22:35:50, Android reported an input dispatch timeout for `[Gesture Monitor] swipe-up (server)` while automated swipes were scrolling Agent. Verification stopped rather than accepting the system dialog as app evidence. The app thread dump below shows the main thread polling its message queue when sampled; it does not show a blocked app operation. The emulator reported CPU pressure `some avg10=91.34` and `avg60=71.71` during collection. These observations are consistent with emulator/system scheduling pressure, but do not prove a complete cause or rule out an app contribution.

After attempting Wait, the app was restarted and navigation was verified again with slower gestures. This event is retained as a validation caveat; screenshots and unit test success alone do not establish ANR-free performance.

A later launch attempt also exited with Android `INITIALIZATION FAILURE / start timeout` before app initialization; retrying `am start -W` succeeded (reported activity launch time 2,186ms). No new Java fatal exception was recorded for those attempts. These observations are additional emulator-run caveats, not a cold-start benchmark.

Excerpt from Android DropBox `data_app_anr` for the foreground PocketAgents process:

```text
"main" prio=5 tid=1 Native
  | group="main" sCount=1 ucsCount=0 flags=1 obj=0x7245e9b8 self=0xb40000786509c010
  | sysTid=22506 nice=-10 cgrp=top-app sched=0/0 handle=0x7adf3b1d20
  | state=S schedstat=( 14981096317 26308071639 2343 ) utm=1376 stm=121 core=1 HZ=100
  | stack=0x7fd3aad000-0x7fd3aaf000 stackSize=8188KB
  | held mutexes=
  native: #00 pc 000be988  /apex/com.android.runtime/lib64/bionic/libc.so (__epoll_pwait+8) (BuildId: 1b9fecf834d610f77e641f026ca7269b)
  native: #01 pc 00012f7c  /system/lib64/libutils.so (android::Looper::pollOnce+212) (BuildId: eb16d925d301dcbe28e761592a8de52d)
  native: #02 pc 00183bb8  /system/lib64/libandroid_runtime.so (android::android_os_MessageQueue_nativePollOnce+44) (BuildId: 7e2a886b7a4523debea27d91258da727)
  native: #03 pc 0041e4dc  [anon_shmem:dalvik-jit-code-cache] (offset 2000000) (art_jni_trampoline+140)
  native: #04 pc 0006798c  [anon_shmem:dalvik-jit-code-cache] (offset 2000000) (android.os.MessageQueue.next+332)
  native: #05 pc 00066d94  [anon_shmem:dalvik-jit-code-cache] (offset 2000000) (android.os.Looper.loopOnce+164)
  native: #06 pc 0063dc80  [anon_shmem:dalvik-jit-code-cache] (offset 2000000) (android.os.Looper.loop+288)
  native: #07 pc 00362ad0  /apex/com.android.art/lib64/libart.so (art_quick_osr_stub+64) (BuildId: dcb9fe2b5c99aa3f1a682a6008427d08)
  native: #08 pc 0034caf8  /apex/com.android.art/lib64/libart.so (art::jit::Jit::MaybeDoOnStackReplacement+492) (BuildId: dcb9fe2b5c99aa3f1a682a600
```
