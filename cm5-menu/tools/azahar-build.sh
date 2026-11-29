#!/bin/bash
# Builds the latest AzaharPlus with the Wayland "Separate Windows" fix
# (azahar-wayland-fix.py, next to this script).
#
#   nohup bash azahar-build.sh > ~/azahar-build.log 2>&1 &
#
# Source goes to ~/AzaharPlus (where the previous build came from), the build
# to ~/AzaharPlus/build. The build options are taken from the previous build's
# CMakeCache.txt. Nothing that is installed now is replaced: the last line
# printed is the new program, to switch to after trying it.
set -e
SRC=~/AzaharPlus
OLD=~/emulators/3ds/AzaharPlus/build/CMakeCache.txt
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ -d "$SRC/.git" ]; then
    git -C "$SRC" pull --ff-only
    git -C "$SRC" submodule update --init --recursive
else
    git clone --recursive https://github.com/AzaharPlus/AzaharPlus.git "$SRC"
fi
git -C "$SRC" log -1 --format="== building %h from %cd: %s" --date=short

python3 "$HERE/azahar-wayland-fix.py" "$SRC"

# The same feature switches as the previous build (ENABLE_*, USE_*, ...).
opts=$(grep -E "^(ENABLE|USE|CITRA|AZAHAR)_[A-Z0-9_]*:BOOL=" "$OLD" 2>/dev/null | sed 's/:BOOL//; s/^/-D/' | tr '\n' ' ')
echo "== options from the previous build: $opts"
gen=; command -v ninja >/dev/null && gen="-G Ninja"
cache=; command -v ccache >/dev/null && cache="-DCMAKE_C_COMPILER_LAUNCHER=ccache -DCMAKE_CXX_COMPILER_LAUNCHER=ccache"

# FFmpeg is only used for video dumping now (AAC audio uses the bundled faad2),
# and upstream requires exactly FFmpeg 7, while Ubuntu 24.04 ships 6. So it is
# switched off. The cache of a run that stopped at that check would keep the
# old FFmpeg result, so a build folder without a finished build starts fresh.
[ -e "$SRC/build/build.ninja" ] || [ -e "$SRC/build/Makefile" ] || rm -rf "$SRC/build"
cmake -S "$SRC" -B "$SRC/build" $gen -DCMAKE_BUILD_TYPE=Release $cache $opts -DENABLE_FFMPEG=OFF
time cmake --build "$SRC/build" -j6
echo "== done; the new program:"
find "$SRC/build" -maxdepth 3 -type f -name azahar -perm -u+x
