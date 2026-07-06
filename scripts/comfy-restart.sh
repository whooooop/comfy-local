#!/bin/bash
# comfy-restart: ensure ComfyUI is alive on port 8000.
# Exit codes: 0 = up, 1 = failed to bring up.
set -u

COMFY_PORT="${COMFY_PORT:-8000}"
COMFY_URL="http://127.0.0.1:${COMFY_PORT}/system_stats"
COMFY_EXE="/c/Users/Who/AppData/Local/Programs/@comfyorgcomfyui-electron/ComfyUI.exe"
WAIT_SEC=180

ping_comfy() {
  curl -fsS --max-time 3 "$COMFY_URL" >/dev/null 2>&1
}

echo "[comfy-restart] probing $COMFY_URL ..."
if ping_comfy; then
  echo "[comfy-restart] alive, no action needed"
  exit 0
fi

echo "[comfy-restart] not responding — checking processes"
LIVE_LIST=$(tasklist 2>/dev/null | grep -iE "^ComfyUI\.exe|^python\.exe" || true)
if [ -n "$LIVE_LIST" ]; then
  echo "[comfy-restart] killing stale processes:"
  echo "$LIVE_LIST"
  taskkill //F //IM ComfyUI.exe //T 2>/dev/null || true
  # Kill only python on port 8000 (don't murder unrelated python)
  PID_ON_PORT=$(netstat -ano 2>/dev/null | grep "LISTENING" | grep ":${COMFY_PORT} " | awk '{print $NF}' | head -1)
  if [ -n "$PID_ON_PORT" ]; then
    echo "[comfy-restart] killing python on :$COMFY_PORT pid=$PID_ON_PORT"
    taskkill //F //PID "$PID_ON_PORT" 2>/dev/null || true
  fi
  sleep 2
fi

if [ ! -f "$COMFY_EXE" ]; then
  echo "[comfy-restart] ERROR: ComfyUI.exe not found at $COMFY_EXE" >&2
  exit 1
fi

echo "[comfy-restart] launching ComfyUI Electron via schtasks (interactive session)..."
# Convert MSYS path to Windows path
COMFY_EXE_WIN=$(echo "$COMFY_EXE" | sed 's|^/c/|C:/|; s|^/d/|D:/|' | tr '/' '\\')
# Register a one-shot scheduled task running NOW in the user's interactive session,
# then run it. This survives detach because Task Scheduler binds it to the user logon.
TASK_NAME="ComfyUIRestartOneShot_$$"
schtasks //Create //SC ONCE //TN "$TASK_NAME" //TR "\"$COMFY_EXE_WIN\"" //ST 23:59 //IT //F >/dev/null 2>&1
schtasks //Run //TN "$TASK_NAME" >/dev/null 2>&1
sleep 2
schtasks //Delete //TN "$TASK_NAME" //F >/dev/null 2>&1 || true

echo -n "[comfy-restart] waiting up to ${WAIT_SEC}s for $COMFY_URL "
for i in $(seq 1 $((WAIT_SEC / 3))); do
  sleep 3
  if ping_comfy; then
    echo ""
    echo "[comfy-restart] up after $((i * 3))s"
    exit 0
  fi
  echo -n "."
done
echo ""
echo "[comfy-restart] FAILED — no response after ${WAIT_SEC}s" >&2
exit 1
