#!/bin/bash
# Installs the CM5 quick menu: the GNOME Shell extension, the controller
# service and its systemd user unit. Run from the unpacked folder:
#   bash install.sh
set -e
here="$(cd "$(dirname "$0")" && pwd)"
uuid=cm5-menu@retrolite

mkdir -p ~/.local/share/gnome-shell/extensions ~/bin ~/.config/systemd/user
rm -rf ~/.local/share/gnome-shell/extensions/$uuid
cp -r "$here/$uuid" ~/.local/share/gnome-shell/extensions/
install -m755 "$here/cm5-menu-input" ~/bin/cm5-menu-input
install -m755 "$here/cm5-launch" ~/bin/cm5-launch
install -m755 "$here/cm5-esde-wrap" ~/bin/cm5-esde-wrap
install -m755 "$here/cm5-displays" ~/bin/cm5-displays
install -m755 "$here/ryujinx-pad" ~/bin/ryujinx-pad
install -m755 "$here/cm5-ryujinx-scripts" ~/bin/cm5-ryujinx-scripts
# Ryujinx start scripts: controller from ryujinx-pad, resolution from the menu.
python3 ~/bin/cm5-ryujinx-scripts

# dock-screen learns the dual-screen mode (leaves the handheld screen on while
# cm5-displays says so). The version before this is kept once.
[ -f ~/bin/dock-screen ] && [ ! -f ~/bin/dock-screen.pre-dual ] && cp -p ~/bin/dock-screen ~/bin/dock-screen.pre-dual
install -m755 "$here/dock-screen" ~/bin/dock-screen
systemctl --user restart dock-screen.service || true

# Azahar on Wayland: hides the xdg-activation protocol from it (see the source).
mkdir -p ~/.local/lib
gcc -O2 -shared -fPIC -Wl,-z,lazy -o ~/.local/lib/wl-no-activation.so "$here/wl-no-activation.c"

# ES-DE: Switch, PS2, PSP, 3DS and DS games start through cm5-launch, which
# applies per-game settings (copy of the old file: es_systems.xml.pre-cm5;
# undo with: cm5-esde-wrap --undo).
python3 ~/bin/cm5-esde-wrap
# The Eden launcher sets a fixed resolution for some games; let a per-game
# setting from the menu win, keeping the launcher's value as the fallback.
e=/media/retrolite/CM5Handheld/eden-es.sh
[ -f "$e" ] && sed -i 's|export EDEN_RES_SCALE=\([0-9/]\+\)|export EDEN_RES_SCALE=${EDEN_RES_SCALE:-\1}|' "$e"
# The FSR/SGSR output cap, likewise: the script's value stays the default.
[ -f "$e" ] && sed -i 's|export EDEN_MALI_SR_MAX_HEIGHT=\([0-9]\+\)|export EDEN_MALI_SR_MAX_HEIGHT=${EDEN_MALI_SR_MAX_HEIGHT:-\1}|' "$e"
grep -n "EDEN_RES_SCALE\|EDEN_MALI_SR_MAX_HEIGHT" "$e" 2>/dev/null || true
cp "$here/cm5-menu-input.service" ~/.config/systemd/user/

# Add the extension to GNOME's enabled list. A new extension is only picked
# up at the next log in on Wayland, so the list is edited directly.
gsettings set org.gnome.shell disable-user-extensions false
current="$(gsettings get org.gnome.shell enabled-extensions)"
updated="$(python3 - "$current" "$uuid" <<'EOF'
import ast, sys
raw, uuid = sys.argv[1], sys.argv[2]
items = ast.literal_eval(raw.replace('@as ', '', 1))
if uuid not in items:
    items.append(uuid)
print(str(items))
EOF
)"
gsettings set org.gnome.shell enabled-extensions "$updated"

# The Guide button no longer cycles MangoHud's layouts: the menu's "Game
# overlay" row picks one instead. Its login entry is switched off (not
# deleted), so setting it back to true restores the old behaviour.
a=~/.config/autostart/guide-mangohud.desktop
if [ -f "$a" ]; then
    sed -i 's/^X-GNOME-Autostart-enabled=true/X-GNOME-Autostart-enabled=false/' "$a"
    grep -q '^Hidden=' "$a" || echo 'Hidden=true' >> "$a"
fi
pkill -f guide-mangohud.py || true

systemctl --user daemon-reload
systemctl --user enable --now cm5-menu-input.service
systemctl --user restart cm5-menu-input.service

# Root helper for CPU/GPU limits and the gyro. Owned by root so only root can
# change it, and the sudoers rule lets the menu run exactly this program.
sudo install -m755 -o root -g root "$here/cm5-perf" /usr/local/bin/cm5-perf
echo "$USER ALL=(root) NOPASSWD: /usr/local/bin/cm5-perf" | sudo tee /etc/sudoers.d/cm5-perf >/dev/null
sudo chmod 440 /etc/sudoers.d/cm5-perf
sudo visudo -cf /etc/sudoers.d/cm5-perf
sudo install -m644 "$here/cm5-perf-boot.service" /etc/systemd/system/cm5-perf-boot.service
sudo systemctl daemon-reload
sudo systemctl enable cm5-perf-boot.service
sudo -n /usr/local/bin/cm5-perf status
echo "installed. Log out and back in (or reboot) once so GNOME loads the extension."
