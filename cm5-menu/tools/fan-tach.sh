#!/bin/bash
# Adds the fan's tachometer (GPIO4_B3) to the existing pwm-fan node, so the
# kernel's pwm-fan driver counts its pulses and reports the speed as
# fan1_input (RPM) next to pwm1.
#
#   bash fan-tach.sh            check, build and test only (changes nothing)
#   bash fan-tach.sh --install  the same, then install as a user overlay
#   bash fan-tach.sh --remove   take the overlay out of the boot config
#
# The overlay is tested with fdtoverlay on the boot device tree together with
# every overlay already in use before it is installed: if one overlay fails
# at boot, U-Boot drops all of them (DisplayPort, GPU overclock ...).
set -e
NAME=fan-tach
PIN_BANK=4      # GPIO4
PIN=11          # B3 = 8 + 3
EDGE=1          # IRQ_TYPE_EDGE_RISING
PULSES=2        # pulses per revolution (most PC-style fans)
ENV=/boot/armbianEnv.txt
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

if [ "$1" = --remove ]; then
    sudo sed -i -E "s/^(user_overlays=.*)\b$NAME\b ?/\1/; s/ +$//" "$ENV"
    grep '^user_overlays=' "$ENV"
    echo "removed from the boot config; reboot to take effect"
    exit 0
fi

fan=/proc/device-tree/pwm-fan
[ -d "$fan" ] || { echo "no /pwm-fan node in the running device tree"; exit 1; }
for sym in gpio4; do
    [ -e /proc/device-tree/__symbols__/$sym ] || { echo "label '$sym' not in the device tree; cannot build the overlay"; exit 1; }
done
echo "pin GPIO4_B3 (gpio $((PIN_BANK * 32 + PIN))) now:"
sudo grep -E "^pin $((PIN_BANK * 32 + PIN)) " /sys/kernel/debug/pinctrl/*/pinmux-pins 2>/dev/null || echo "  (pinmux not readable)"

cat > "$WORK/$NAME.dts" <<EOF
/dts-v1/;
/plugin/;

/ {
	/* The board pulls the tach line up itself (measured: 301 rising edges
	   in 2 s at full speed with the pin's own bias left alone), so only
	   the interrupt is added. */
	fragment@0 {
		target-path = "/pwm-fan";
		__overlay__ {
			interrupt-parent = <&gpio4>;
			interrupts = <$PIN $EDGE>;
			pulses-per-revolution = <$PULSES>;
		};
	};
};
EOF
dtc -@ -q -I dts -O dtb -o "$WORK/$NAME.dtbo" "$WORK/$NAME.dts"
echo "built $NAME.dtbo"

# Test: the boot device tree + every overlay in use now + this one.
fdtfile=$(sed -n 's/^fdtfile=//p' "$ENV")
base=/boot/dtb/$fdtfile
[ -f "$base" ] || { echo "boot device tree $base not found"; exit 1; }
overlays=()
prefix=$(sed -n 's/^overlay_prefix=//p' "$ENV")
for o in $(sed -n 's/^overlays=//p' "$ENV"); do overlays+=("/boot/dtb/rockchip/overlay/$prefix-$o.dtbo"); done
for o in $(sed -n 's/^user_overlays=//p' "$ENV"); do
    [ "$o" = "$NAME" ] && continue
    overlays+=("/boot/overlay-user/$o.dtbo")
done
fdtoverlay -i "$base" -o "$WORK/test.dtb" "${overlays[@]}" "$WORK/$NAME.dtbo"
fdtget "$WORK/test.dtb" /pwm-fan pulses-per-revolution >/dev/null
echo "test: $fdtfile + ${#overlays[@]} overlays in use + $NAME applies cleanly"

if [ "$1" != --install ]; then
    echo "nothing installed; run with --install to add it to the boot config"
    exit 0
fi
sudo mkdir -p /boot/overlay-user
sudo cp "$WORK/$NAME.dtbo" /boot/overlay-user/
cp "$WORK/$NAME.dts" ~/armbian-overlays/$NAME.dts 2>/dev/null || true
if ! grep -qE "^user_overlays=.*\b$NAME\b" "$ENV"; then
    sudo cp -p "$ENV" "$ENV.pre-$NAME"
    sudo sed -i -E "s/^(user_overlays=.*)$/\1 $NAME/" "$ENV"
fi
grep '^user_overlays=' "$ENV"
echo "installed; reboot, then: cat /sys/class/hwmon/hwmon*/fan1_input"
