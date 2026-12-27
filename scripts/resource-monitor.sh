#!/usr/bin/env bash
set -euo pipefail

echo "=========================================="
echo " Tomato Live — Resource Monitor (macOS)"
echo " Timestamp: $(date -Iseconds)"
echo "=========================================="

echo ""
echo "--- 1. Host System Memory ---"
if [[ "$(uname -s)" == "Darwin" ]]; then
  TOTAL_BYTES=$(sysctl -n hw.memsize)
  TOTAL_MIB=$((TOTAL_BYTES / 1024 / 1024))
  PAGE_SIZE=$(sysctl -n hw.pagesize)
  VM_OUT=$(vm_stat)

  FREE_PAGES=$(echo "$VM_OUT" | awk '/Pages free:/ {gsub(/\./,"",$NF); print $NF}')
  INACTIVE_PAGES=$(echo "$VM_OUT" | awk '/Pages inactive:/ {gsub(/\./,"",$NF); print $NF}')
  PURGEABLE_PAGES=$(echo "$VM_OUT" | awk '/Pages purgeable:/ {gsub(/\./,"",$NF); print $NF}')
  ACTIVE_PAGES=$(echo "$VM_OUT" | awk '/Pages active:/ {gsub(/\./,"",$NF); print $NF}')
  WIRED_PAGES=$(echo "$VM_OUT" | awk '/Pages wired down:/ {gsub(/\./,"",$NF); print $NF}')
  COMPRESSED_PAGES=$(echo "$VM_OUT" | awk '/Pages occupied by compressor:/ {gsub(/\./,"",$NF); print $NF}')

  FREE_PAGES=${FREE_PAGES:-0}
  INACTIVE_PAGES=${INACTIVE_PAGES:-0}
  PURGEABLE_PAGES=${PURGEABLE_PAGES:-0}
  ACTIVE_PAGES=${ACTIVE_PAGES:-0}
  WIRED_PAGES=${WIRED_PAGES:-0}
  COMPRESSED_PAGES=${COMPRESSED_PAGES:-0}

  AVAIL_MIB=$(( (FREE_PAGES + INACTIVE_PAGES + PURGEABLE_PAGES) * PAGE_SIZE / 1024 / 1024 ))
  USED_MIB=$(( (ACTIVE_PAGES + WIRED_PAGES + COMPRESSED_PAGES) * PAGE_SIZE / 1024 / 1024 ))

  echo "Total System RAM:     ${TOTAL_MIB} MiB"
  echo "Used (Act+Wir+Cmp):   ${USED_MIB} MiB"
  echo "Reclaimable+Free:     ${AVAIL_MIB} MiB"
  sysctl vm.swapusage || true
  memory_pressure 2>/dev/null | grep -E "System-wide memory free percentage|Pages" || true
else
  free -m || true
fi

echo ""
echo "--- 2. Host Disk Space & Project Size ---"
df -h .
echo "Project directory size (du -sh .):"
du -sh . 2>/dev/null || true
if [ -d "node_modules" ]; then
  echo "node_modules size (du -sh node_modules):"
  du -sh node_modules 2>/dev/null || true
else
  echo "node_modules size: not installed"
fi
if [ -d "dist" ]; then
  echo "dist size (du -sh dist):"
  du -sh dist 2>/dev/null || true
fi

echo ""
echo "--- 3. Docker Container Memory & CPU ---"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  CONTAINERS=$(docker ps -q)
  if [ -n "$CONTAINERS" ]; then
    docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.PIDs}}"
  else
    echo "No running Docker containers."
  fi

  echo ""
  echo "--- 4. Docker Images, Containers & Volumes Disk ---"
  docker system df
  echo ""
  echo "--- 5. Project Docker Volumes ---"
  docker volume ls --filter "name=hackothon" --format "table {{.Name}}\t{{.Driver}}" || true
  docker system df -v 2>/dev/null | awk '/VOLUME NAME/,/^$/' | head -n 20 || true
else
  echo "Docker daemon is not running or inaccessible."
fi
