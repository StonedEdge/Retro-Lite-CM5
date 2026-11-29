# CM5 Quick Menu

A quick-settings menu for the Retro Lite CM5 running Armbian (Ubuntu 24.04,
GNOME 46 on Wayland). Hold **Select + Start** for half a second and a panel
slides in over whatever is on screen, fullscreen games included; the
controller drives it (D-pad or left stick, A, B, L/R for tabs). It is drawn by
GNOME Shell itself, so it works over every emulator without any support from
them.

Alongside it, a launcher for ES-DE applies per-game settings to the emulators
(Eden, Ryujinx, AetherSX2, PPSSPP, Azahar, melonDS) every time a game starts.

## What it does

**Quick**: brightness, volume (shows and switches the audio output: speakers,
TV, Bluetooth headphones), performance profile, gyro, Wi-Fi, Bluetooth, game
overlay (MangoHud preset), screenshot, on-screen keyboard, quit game.

**Game** (for the game started from ES-DE), saved per game and separately for
docked and handheld play:
- the game's logo or cover from ES-DE's scraped media, play time, average
  power and temperature
- save / load state, restart game (applies "next start" settings)
- performance profile, overlay, resolution, CPU cores for light games, big
  cores only
- Eden: upscaling filter (FSR, SGSR, ...), FSR sharpness, FSR/SGSR output cap
- AetherSX2: renderer; melonDS: renderer (OpenGL through Zink), layout,
  rotation, screen sizes; Azahar: layout, and a dual-screen mode (top screen
  on the TV, bottom screen on the handheld) when docked
- live screen actions (swap screens, rotate) for Azahar and melonDS

**Perf**: profiles (Battery, Balanced, Max, Max+, Custom), GPU and CPU limits,
governors. Max+ uses the 1.3 GHz GPU level, allowed docked, on the charger, or
on battery down to 40%. Profiles also set the memory clock governor.

**Stats**: CPU/GPU load and clocks, fan speed, temperatures, battery (charge,
power, time left, health, cycles), memory and storage.

**Charts**: the last 10 minutes of chip temperature, battery power, GPU clock
and fan speed.

**System**: connected controllers, paired Bluetooth devices (connect or
disconnect), sleep / restart / shut down.

**Notices**: short toasts over games for low battery, the charger, heat,
docking, controllers connecting, saved states and screenshots. GNOME's own
notifications are also made to time out while a controller is in use.

## Pieces

| File | What it is |
|---|---|
| `cm5-menu@retrolite/` | The GNOME Shell extension (the menu). |
| `cm5-menu-input` + `.service` | User service that reads the controllers, opens the menu on Select+Start, and keeps the controller away from the game while the menu is open. Also a virtual keyboard for emulator hotkeys. `cm5-menu-input --list` shows how each controller's buttons are read. |
| `cm5-perf` + `cm5-perf-boot.service` | Root helper for CPU/GPU/memory limits and governors, cores on/off and the gyro service, run by the menu through a sudoers rule. It only accepts frequencies and governors the kernel lists. The boot service applies the GPU cap before the desktop starts. |
| `cm5-launch` | Launcher ES-DE runs games through: applies the game's settings, writes the running game for the menu, puts emulator settings back afterwards, restarts the game on request. Log: `~/.cache/cm5-launch.log`. |
| `cm5-esde-wrap` | Rewrites `~/ES-DE/custom_systems/es_systems.xml` so Switch, PS2, PSP, 3DS and DS commands go through `cm5-launch` (copy kept as `es_systems.xml.pre-cm5`; `--undo` puts it back). |
| `cm5-displays`, `dock-screen` | Screen arrangement while docked (TV only, or TV + handheld screen for the dual-screen mode). `dock-screen` is the docking service: TV only, sound and controllers when docked. |
| `ryujinx-pad`, `cm5-ryujinx-scripts` | Ryujinx: picks player 1's controller (external pad when connected, else the built-in one) and lets the menu set the resolution in the ES-DE start scripts. |
| `wl-no-activation.c` | Preload library for Azahar: hides the xdg-activation protocol, which Qt 6.4 misuses when Azahar's second window is hidden (the Wayland connection is then closed). |
| `install.sh` | Installs all of the above. |

`tools/` holds the related scripts that are run by hand:

| File | What it is |
|---|---|
| `gpu-oc.sh` | Device-tree overlay with the GPU's 1.0 GHz (handheld) and 1.3 GHz (docked) voltage levels; tests the overlay against the boot device tree before installing. |
| `fan-tach.sh` | Overlay that adds the fan tachometer (GPIO4_B3) to the pwm-fan node, so the fan speed is reported. Tested the same way before installing. |
| `fan-test.py` | Fan step test: chip temperature and clocks at each fan level under a fixed load. |
| `eden-pads` | Assigns Eden's players to the connected controllers (docked) or the built-in pad (handheld). |
| `azahar-build.sh`, `azahar-wayland-fix.py` | Builds AzaharPlus from source with a Wayland fix for its Separate Windows layout. |

## Install

On the handheld, from this folder:

```
bash install.sh
```

then log out and back in once so GNOME loads the extension. Running it again
updates everything in place.

## Assumptions

These scripts were written for one handheld and some paths reflect that:
- the SD card is mounted at `/media/retrolite/CM5Handheld`, with ROMs under
  `roms/<system>` and Eden's ES-DE start script `eden-es.sh` there;
- ES-DE's custom systems are in `~/ES-DE/custom_systems/es_systems.xml`;
- emulators live under `~/emulators/...` (see the `EMULATORS` table in
  `cm5-launch`);
- the Switch 2 controller connects through the nso-gc bridge, whose devices
  have a `phys` starting with `ngc/`;
- the Mali Vulkan driver is the g29p1 blob, and the GPU overclock overlay from
  `tools/gpu-oc.sh` is installed for the 1.3 GHz level.
