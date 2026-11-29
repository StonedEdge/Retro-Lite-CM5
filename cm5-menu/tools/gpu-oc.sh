#!/bin/bash
# GPU overclock overlay for the Retro Lite CM5.
#
# On this chip the GPU's real speed follows its voltage: the firmware clock
# stays at 1.0 GHz, and the PVTPLL clock source then runs as fast as the
# silicon allows at the voltage it gets (0.925 V reads 1.14 GHz, 1.000 V
# reads 1.25 GHz). The firmware also refuses rates above 1.0 GHz, so the
# kernel always lands on the lowest table entry above 1.0 GHz; only one such
# entry can ever be used. So the table gets two top levels:
#   1.0 GHz entry   handheld   voltage --handheld (default 0.900 V, ~1.1 GHz real)
#   1.3 GHz entry   docked     voltage --docked   (default 1.050 V, ~1.3 GHz real)
# The quick menu switches between them live; changing a voltage needs a reboot.
# Nothing can ask the GPU regulator for more than 1.15 V.
#
#   bash gpu-oc.sh [--handheld V] [--docked V]            check only; changes nothing
#   bash gpu-oc.sh [--handheld V] [--docked V] --install  install for the next boot
#   bash gpu-oc.sh --remove                               back to the stock GPU table
#
# Before installing, the overlay is applied offline to the real boot device
# tree together with every overlay already in armbianEnv.txt, the way U-Boot
# will do it. If U-Boot fails to apply an overlay it boots without any of
# them, which on this handheld would also drop the display and USB overlays,
# so nothing is installed unless that test passes.
set -e
NAME=gpu-oc-1300
ENV=/boot/armbianEnv.txt
# /proc/device-tree is a symlink, which find would not enter.
DT=$(readlink -f /proc/device-tree)
OUT=/tmp/$NAME
mkdir -p "$OUT"

REG_MAX=1150000
HANDHELD_UV=900000
DOCKED_UV=1050000
MODE=check
uv() {  # "1.05" -> 1050000, in 12.5 mV steps the PMIC can make
    python3 -c "import sys; v=round(float(sys.argv[1])*1e6); assert v % 12500 == 0, 'use 12.5 mV steps'; print(v)" "$1"
}
while [ $# -gt 0 ]; do
    case "$1" in
        --handheld) HANDHELD_UV=$(uv "$2"); shift 2 ;;
        --docked) DOCKED_UV=$(uv "$2"); shift 2 ;;
        --install) MODE=install; shift ;;
        --remove) MODE=remove; shift ;;
        *) echo "unknown option $1"; exit 1 ;;
    esac
done
[ "$HANDHELD_UV" -ge 850000 ] && [ "$HANDHELD_UV" -le 1025000 ] || { echo "handheld voltage must be 0.850-1.025 V"; exit 1; }
[ "$DOCKED_UV" -ge 925000 ] && [ "$DOCKED_UV" -le 1150000 ] || { echo "docked voltage must be 0.925-1.150 V"; exit 1; }

if [ "$MODE" = remove ]; then
    sudo cp "$ENV" "$ENV.pre-gpuoc-remove"
    sudo sed -i -E "s/^(user_overlays=.*)\b$NAME\b ?/\1/; s/ +$//" "$ENV"
    sudo rm -f /etc/cm5-gpu-oc.json
    grep -n user_overlays "$ENV"
    echo "removed from $ENV; reboot to go back to the stock GPU table"
    exit 0
fi

for t in dtc fdtoverlay fdtget; do
    command -v $t >/dev/null || { echo "missing $t (package device-tree-compiler)"; exit 1; }
done

be32() { od -An -tu4 --endian=big "$1" | tr -s ' \n' ' ' | sed 's/^ //; s/ $//'; }

# ---- 1. what the running device tree looks like
sym() { [ -f "$DT/__symbols__/$1" ] && tr -d '\0' < "$DT/__symbols__/$1"; }
OPP_PATH=$(sym gpu_opp_table) || { echo "no gpu_opp_table label in the device tree"; exit 1; }
GPU_NODE=$(ls -d $DT/gpu@* 2>/dev/null | head -1)
echo "== GPU node: ${GPU_NODE#$DT}   OPP table: $OPP_PATH"
echo "   OPP table properties: $(ls $DT$OPP_PATH | grep -v '^opp-[0-9]' | tr '\n' ' ')"
echo "   entries now: $(ls $DT$OPP_PATH | grep '^opp-[0-9]' | tr '\n' ' ')"
cells=$(be32 $DT$OPP_PATH/opp-1000000000/opp-microvolt | wc -w)
supplies=$((cells / 3))
echo "   1.0 GHz entry: opp-microvolt = $(be32 $DT$OPP_PATH/opp-1000000000/opp-microvolt)  ($supplies supplies)"

# The supplies' regulator nodes, found through the GPU node's phandles, and
# their labels (an overlay can only reach a node through a label).
label_for_phandle() {
    local ph=$1 path
    for n in $(find $DT -name phandle 2>/dev/null); do
        [ "$(be32 $n)" = "$ph" ] || continue
        path=${n%/phandle}; path=${path#$DT}
        for s in $DT/__symbols__/*; do
            [ "$(tr -d '\0' < $s)" = "$path" ] && { echo "$(basename $s) $path"; return 0; }
        done
        echo "- $path"; return 0
    done
    return 1
}
REG_LABELS=()
for supply in mali-supply mem-supply; do
    [ -f "$GPU_NODE/$supply" ] || continue
    found=$(label_for_phandle "$(be32 $GPU_NODE/$supply)") || { echo "$supply: regulator node not found"; exit 1; }
    read -r label path <<< "$found"
    name=$(tr -d '\0' < "$DT$path/regulator-name" 2>/dev/null)
    echo "== $supply: $name  label=$label  min $(be32 $DT$path/regulator-min-microvolt) max $(be32 $DT$path/regulator-max-microvolt)"
    [ -z "$label" ] || [ "$label" = "-" ] && { echo "   no label for $path: cannot raise its limit with an overlay"; exit 1; }
    [[ " ${REG_LABELS[*]} " == *" $label "* ]] || REG_LABELS+=("$label")
done
[ ${#REG_LABELS[@]} -gt 0 ] || { echo "no mali-supply/mem-supply on the GPU node"; exit 1; }

# ---- 2. write and build the overlay
{
    echo '/dts-v1/;'
    echo '/plugin/;'
    echo '/ {'
    echo '    fragment@0 {'
    echo '        target = <&gpu_opp_table>;'
    echo '        __overlay__ {'
    for entry in "1000000000 $HANDHELD_UV" "1300000000 $DOCKED_UV"; do
        set -- $entry; hz=$1; v=$2
        triplets=$(for i in $(seq $supplies); do printf '<%s %s %s>' $v $v $REG_MAX; if [ $i -lt $supplies ]; then printf ', '; fi; done)
        echo "            opp-$hz {"
        echo '                opp-supported-hw = <0xff 0xffff>;'
        echo "                opp-hz = /bits/ 64 <$hz>;"
        echo "                opp-microvolt = $triplets;"
        echo '            };'
    done
    echo '        };'
    echo '    };'
    n=1
    for label in "${REG_LABELS[@]}"; do
        echo "    fragment@$n {"
        echo "        target = <&$label>;"
        echo "        __overlay__ { regulator-max-microvolt = <$REG_MAX>; };"
        echo '    };'
        n=$((n + 1))
    done
    echo '};'
} > "$OUT/$NAME.dts"
echo "== overlay source: $OUT/$NAME.dts"
cat "$OUT/$NAME.dts"
dtc -q -@ -I dts -O dtb -o "$OUT/$NAME.dtbo" "$OUT/$NAME.dts"

# ---- 3. apply it offline to the boot device tree with all current overlays
fdtfile=$(sed -n 's/^fdtfile=//p' $ENV)
prefix=$(sed -n 's/^overlay_prefix=//p' $ENV)
base=/boot/dtb/$fdtfile
[ -f "$base" ] || { echo "boot device tree $base not found"; exit 1; }
list=()
for o in $(sed -n 's/^overlays=//p' $ENV); do list+=("/boot/dtb/rockchip/overlay/$prefix-$o.dtbo"); done
for o in $(sed -n 's/^user_overlays=//p' $ENV); do
    [ "$o" = "$NAME" ] && continue
    list+=("/boot/overlay-user/$o.dtbo")
done
list+=("$OUT/$NAME.dtbo")
echo "== test-applying to $base:"
printf '   %s\n' "${list[@]}"
fdtoverlay -i "$base" -o "$OUT/test.dtb" "${list[@]}"
echo "   applied OK. In the result:"
for hz in 1000000000 1300000000; do
    echo "   opp-$hz microvolt: $(fdtget -t u "$OUT/test.dtb" "$OPP_PATH/opp-$hz" opp-microvolt)"
done

if [ "$MODE" != install ]; then
    echo
    echo "test passed, nothing installed. To install for the next boot, run the same command with --install"
    exit 0
fi

# ---- 4. install
sudo cp "$ENV" "$ENV.pre-gpuoc"
sudo install -m644 "$OUT/$NAME.dtbo" /boot/overlay-user/$NAME.dtbo
grep -qw "$NAME" <(sed -n 's/^user_overlays=//p' $ENV) || sudo sed -i -E "s/^(user_overlays=.*)$/\1 $NAME/" $ENV
grep -n user_overlays $ENV
# The quick menu shows these next to the GPU limits.
printf '{"1000000000": %s, "1300000000": %s}\n' $HANDHELD_UV $DOCKED_UV | sudo tee /etc/cm5-gpu-oc.json >/dev/null
# The GPU starts at its top speed on boot; hold it to the handheld limit
# before the desktop starts drawing.
sudo mkdir -p /etc/systemd/system/cm5-perf-boot.service.d
printf '[Unit]\nBefore=display-manager.service\n' | sudo tee /etc/systemd/system/cm5-perf-boot.service.d/before-desktop.conf >/dev/null
sudo systemctl daemon-reload
echo "installed. Backup of the old settings: $ENV.pre-gpuoc. Reboot to use it."
