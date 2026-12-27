// PocketAgents embedded Node launcher.
//
// Why this exists: Android 10+ (API 29+) refuses to execute binaries that live in
// app-writable storage, so the only executable location is
// `Context.applicationInfo.nativeLibraryDir` (packaged under jniLibs/<abi>/lib*.so
// and extracted by the package manager). nodejs-mobile ships `libnode.so` as a
// plain shared object (ET_DYN, e_entry = 0, no JNI glue), so it cannot be exec'd
// directly. This shim is the small PIE executable we package next to it: it
// dlopen()s the sibling `libnode.so` and calls `node::Start(argc, argv)`, which is
// exactly what the node CLI entry point does.
//
// Built by scripts/fetch-node-runtime.sh with the Android NDK and packaged as
// jniLibs/arm64-v8a/libnode_bin.so.

#include <dlfcn.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

namespace {
using NodeStartFn = int (*)(int, char**);

// `int node::Start(int argc, char** argv)` — exported by the nodejs-mobile libnode.so.
constexpr const char* kNodeStartSymbol = "_ZN4node5StartEiPPc";
}  // namespace

int main(int argc, char** argv) {
  // Bind launcher lifecycle to parent (:agent) process: if :agent dies or is killed
  // by Android OOM, the kernel immediately delivers SIGKILL so no orphan process remains.
  prctl(PR_SET_PDEATHSIG, SIGKILL);
  char exe[PATH_MAX];
  const ssize_t len = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
  if (len <= 0) {
    fprintf(stderr, "node_launcher: cannot resolve /proc/self/exe\n");
    return 127;
  }
  exe[len] = '\0';

  char* slash = strrchr(exe, '/');
  if (slash == nullptr) {
    fprintf(stderr, "node_launcher: unexpected executable path: %s\n", exe);
    return 127;
  }
  *slash = '\0';

  char cxxPath[PATH_MAX];
  snprintf(cxxPath, sizeof(cxxPath), "%s/libc++_shared.so", exe);
  void* cxxHandle = dlopen(cxxPath, RTLD_NOW | RTLD_GLOBAL);
  if (cxxHandle == nullptr) {
    fprintf(stderr, "node_launcher: dlopen(%s) warning: %s\n", cxxPath, dlerror());
  }

  char libPath[PATH_MAX];
  const int written = snprintf(libPath, sizeof(libPath), "%s/libnode.so", exe);
  if (written <= 0 || static_cast<size_t>(written) >= sizeof(libPath)) {
    fprintf(stderr, "node_launcher: libnode.so path too long\n");
    return 127;
  }

  void* handle = dlopen(libPath, RTLD_NOW | RTLD_GLOBAL);
  if (handle == nullptr) {
    fprintf(stderr, "node_launcher: dlopen(%s) failed: %s\n", libPath, dlerror());
    return 127;
  }

  auto start = reinterpret_cast<NodeStartFn>(dlsym(handle, kNodeStartSymbol));
  if (start == nullptr) {
    fprintf(stderr, "node_launcher: %s missing from %s: %s\n", kNodeStartSymbol, libPath,
            dlerror());
    return 127;
  }

  return start(argc, argv);
}
