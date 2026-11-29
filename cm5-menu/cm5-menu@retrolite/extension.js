// CM5 quick menu: a panel that slides in from the right over any window,
// fullscreen games included, because it is drawn by GNOME Shell itself.
//
// The extension never reads the controller. The cm5-menu-input service does:
// it calls Input(action) on com.retrolite.Menu over the session bus ("toggle"
// when Select+Start is held, then "up", "down", "left", "right", "a", "b", "l",
// "r") and keeps the controller away from the game while the reply says the
// menu is open.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import * as InputSources from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'com.retrolite.Menu';
const OBJECT_PATH = '/com/retrolite/Menu';
const IFACE = `<node>
  <interface name="com.retrolite.Menu">
    <method name="Input">
      <arg type="s" direction="in" name="action"/>
      <arg type="b" direction="out" name="open"/>
    </method>
  </interface>
</node>`;

const GPU = '/sys/class/devfreq/fb000000.gpu';
const DMC = '/sys/class/devfreq/dmc';
const CPUFREQ = '/sys/devices/system/cpu/cpufreq';
const BATTERY = '/sys/class/power_supply/battery';
const SD_CARD = '/media/retrolite/CM5Handheld';
const TABS = ['Quick', 'Game', 'Perf', 'Stats', 'Charts', 'System'];
const ANIM_MS = 180;
const HELPER = '/usr/local/bin/cm5-perf';
const GPU_CAP_HANDHELD = 1000e6;
const GPU_CAP_DOCKED = 1300e6;
// Voltage of each GPU table entry set by gpu-oc.sh, shown beside the limit:
// on this chip the GPU's real speed follows the voltage, not the entry's rate.
const GPU_VOLTS = '/etc/cm5-gpu-oc.json';

// Per-game settings. cm5-launch (ES-DE runs games through it) writes the
// running game to GAME_FILE and applies a saved resolution itself; the menu
// applies the saved profile and overlay while the game runs.
const GAME_FILE = `${GLib.get_user_runtime_dir()}/cm5-game.json`;
const GAMES_FILE = `${GLib.get_user_config_dir()}/cm5-menu/games.json`;
const PLAYTIME_FILE = `${GLib.get_user_config_dir()}/cm5-menu/playtime.json`;
const ESDE_MEDIA = `${GLib.get_home_dir()}/ES-DE/downloaded_media`;
// Eden's upscaling filter (its ScalingFilter numbers), FSR sharpness, and the
// patched Eden's FSR/SGSR output cap; all applied at the next start.
const EDEN_FILTERS = [['', 'Eden setting'], ['6', 'FSR'], ['13', 'SGSR'], ['14', 'SGSR (edges)'],
    ['1', 'Bilinear'], ['5', 'ScaleForce'], ['4', 'Lanczos'], ['7', 'Area'], ['0', 'Nearest']];
const EDEN_SHARPNESS = [['', 'Eden setting'], ['0', '0'], ['25', '25'], ['50', '50'], ['75', '75'], ['100', '100']];
const EDEN_SR_CAPS = [['', 'eden-es.sh (720)'], ['540', '540'], ['720', '720'], ['900', '900'], ['1080', '1080']];
// Big cores only, for emulators other than Eden (which places its own threads).
const PIN = [['', 'Any core'], ['big', 'Big cores only (A76)']];
// CPU cores for light games ("<big>+<little>"); fewer cores, less power.
const CORES = [['', 'All 8 (4 big + 4 small)'], ['4+2', '4 big + 2 small'], ['2+4', '2 big + 4 small'],
    ['2+2', '2 big + 2 small']];
const X4 = [['1', '1×'], ['2', '2×'], ['3', '3×'], ['4', '4×']];
const SCALES = {
    eden: [['1/2', '0.5×'], ['11/16', '0.69×'], ['3/4', '0.75×'], ['1/1', '1×'], ['3/2', '1.5×'], ['2/1', '2×']],
    // Ryujinx's --resolution-scale, passed by its start scripts.
    ryujinx: [['0.5', '0.5×'], ['0.6', '0.6×'], ['0.7', '0.7×'], ['0.75', '0.75×'], ['1', '1×'],
        ['1.5', '1.5×'], ['2', '2×']],
    aethersx2: [['1', 'Native'], ['1.5', '1.5×'], ['2', '2×'], ['3', '3×'], ['4', '4×']],
    ppsspp: X4,
    azahar: X4,
    // melonDS's scale only affects its OpenGL renderer (run through Zink by
    // cm5-launch); with the software renderer it does nothing.
    melonds: X4,
};
// Live screen actions: the menu closes and cm5-menu-input presses the
// emulator's own hotkey on its virtual keyboard. Azahar's are its defaults;
// cm5-launch binds melonDS's (Insert, Home, and R2/L2 on the controller).
const SCREEN_ACTIONS = {
    // Azahar's layout is a per-game choice instead of its "Next layout" key.
    azahar: [['Swap screens', 'F9'], ['Rotate', 'F8']],
    melonds: [['Swap screens', 'insert'], ['Swap emphasis', 'home']],
};
// The menu's label for a saved resolution value ("11/16" -> "0.69×").
function scaleLabel(emulator, value) {
    return (SCALES[emulator] ?? []).find(([v]) => v === value)?.[1] ?? `${value}×`;
}

// Save and load state, pressed the same way: each emulator's default keys.
// AetherSX2 and PPSSPP use their current slot, Azahar saves to its oldest slot
// and loads its newest, melonDS uses slot 1. Eden has no save states.
const STATE_KEYS = {
    aethersx2: {save: 'F1', load: 'F3'},
    ppsspp: {save: 'F2', load: 'F4'},
    azahar: {save: 'ctrl+c', load: 'ctrl+v'},
    melonds: {save: 'shift+F1', load: 'F1'},
};
// Azahar layouts (its layout_option values). Separate Windows (4) is left out:
// switching away from it mid-game crashes Azahar here, so only the dual-screen
// mode uses it, for the whole game.
const AZAHAR_LAYOUTS = [['', 'Default'], ['0', 'Standard'], ['1', 'Single screen'], ['2', 'Large screen'],
    ['3', 'Side by side'], ['5', 'Hybrid']];
// Azahar dual-screen mode (docked only): cm5-launch turns the handheld screen
// on next to the TV and starts the game in Separate Windows, and the menu puts
// the top screen's window on the TV and the bottom screen's on the handheld.
const AZAHAR_SCREENS = [['', 'TV only'], ['1', 'Top on TV, bottom on handheld']];
// melonDS screen settings, saved per game and applied when it starts.
const MELONDS_LAYOUTS = [['', 'Default'], ['0', 'Natural'], ['1', 'Vertical'], ['2', 'Horizontal'], ['3', 'Hybrid']];
const MELONDS_ROTATIONS = [['', 'Default'], ['0', '0°'], ['1', '90°'], ['2', '180°'], ['3', '270°']];
const MELONDS_SIZING = [['', 'Default'], ['0', 'Even'], ['1', 'Bigger top'], ['2', 'Bigger bottom'],
    ['3', 'Auto'], ['4', 'Top only'], ['5', 'Bottom only']];
// AetherSX2 renderer per game (its Renderer setting: 12 OpenGL, 14 Vulkan, 13 software).
const AETHER_RENDERERS = [['', 'Default'], ['12', 'OpenGL'], ['14', 'Vulkan'], ['13', 'Software']];
// melonDS renderer per game: 0 software, 1 OpenGL (through Zink, see cm5-launch).
const MELONDS_RENDERERS = [['', 'Default'], ['0', 'Software'], ['1', 'OpenGL (Zink)']];
const KEY_FIFO = `${GLib.get_user_runtime_dir()}/cm5-menu.fifo`;

// Ask cm5-menu-input to press a key (written by a child process, so a
// missing reader could never block the shell).
function pressKey(combo) {
    spawn(['sh', '-c', '[ -p "$2" ] && printf "key %s\\n" "$1" > "$2"', 'sh', combo, KEY_FIFO]);
}

const SYSTEM_NAMES = {switch: 'Switch', ps2: 'PS2', psp: 'PSP', n3ds: '3DS', nds: 'DS'};

// Per-game settings are kept separately for docked and handheld play:
//   {"ps2/Game.iso": {"docked": {"profile": "Max+"}, "handheld": {"profile": "Max"}}}
// Settings saved before that split sit directly in the game's entry and
// count for both modes until one of them is changed (cm5-launch reads the
// file the same way).
const MODES = ['docked', 'handheld'];

function currentMode() {
    return isDocked() ? 'docked' : 'handheld';
}

class Games {
    _load() {
        try {
            return JSON.parse(readText(GAMES_FILE) ?? '{}');
        } catch (e) {
            return {};
        }
    }

    // The settings for the current mode (or `mode`).
    get(key, mode = currentMode()) {
        const g = (key && this._load()[key]) || {};
        const shared = Object.fromEntries(Object.entries(g).filter(([k]) => !MODES.includes(k)));
        return {...shared, ...(g[mode] ?? {})};
    }

    // Saves for the current mode; value null or '' removes the setting there
    // (back to the global one).
    set(key, field, value, mode = currentMode()) {
        const all = this._load();
        const g = all[key] ?? {};
        // A setting from before the split: keep it for the other mode, so
        // changing it here does not change it there.
        if (field in g) {
            for (const m of MODES.filter(x => x !== mode)) {
                g[m] ??= {};
                g[m][field] ??= g[field];
            }
            delete g[field];
        }
        g[mode] ??= {};
        if (value === null || value === '')
            delete g[mode][field];
        else
            g[mode][field] = value;
        for (const m of MODES) {
            if (g[m] && !Object.keys(g[m]).length)
                delete g[m];
        }
        if (Object.keys(g).length)
            all[key] = g;
        else
            delete all[key];
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(GAMES_FILE), 0o755);
            GLib.file_set_contents(GAMES_FILE, JSON.stringify(all, null, 1));
        } catch (e) {
            console.warn(`cm5-menu: saving game settings: ${e.message}`);
        }
    }
}

// MangoHud shows the first preset of the "preset=" list in its config and
// reloads the file by itself when it changes, in running games too.
const MANGOHUD_CONF = `${GLib.get_home_dir()}/.config/MangoHud/MangoHud.conf`;
const MANGOHUD_PRESETS = [['0', 'Off'], ['1', 'FPS'], ['2', 'Compact'], ['3', 'Detailed'], ['4', 'Full']];

function mangohudPreset() {
    const m = (readText(MANGOHUD_CONF) ?? '').match(/^preset=\s*([^,\s]+)/m);
    return m ? m[1] : null;
}

// Put `id` first in the preset list, keeping the others in order after it.
function setMangohudPreset(id) {
    const text = readText(MANGOHUD_CONF);
    if (text === null)
        return;
    const lines = text.split('\n');
    const i = lines.findIndex(l => l.startsWith('preset='));
    if (i < 0)
        return;
    const list = lines[i].slice(7).split(',').map(x => x.trim()).filter(x => x);
    const at = list.indexOf(id);
    if (at < 0)
        return;
    lines[i] = `preset=${[...list.slice(at), ...list.slice(0, at)].join(',')}`;
    // Rewritten in place, not replaced by a new file: MangoHud watches this
    // very file, and a new one would not be seen.
    // Write first, then cut off what is left: truncating first would let
    // MangoHud catch an empty file mid-write and reload nothing.
    try {
        const bytes = new TextEncoder().encode(`${lines.join('\n').replace(/\n*$/, '')}\n`);
        const io = Gio.File.new_for_path(MANGOHUD_CONF).open_readwrite(null);
        io.seek(0, GLib.SeekType.SET, null);
        io.get_output_stream().write_all(bytes, null);
        io.truncate(bytes.length, null);
        io.close(null);
    } catch (e) {
        console.warn(`cm5-menu: MangoHud preset: ${e.message}`);
    }
}
const CPU_GOVERNORS = ['schedutil', 'performance', 'ondemand', 'conservative', 'powersave'];
const GPU_GOVERNORS = ['simple_ondemand', 'performance', 'powersave'];

// Limits per profile. CPU values are kHz and GPU values Hz; each is lowered
// to the nearest frequency the hardware has, and the GPU also to the
// handheld/docked cap (the helper enforces that cap as well). Max is the
// setup games were tuned with so far: everything at full speed.
// memgov is the memory controller's (DMC) governor: Max and Max+ hold the
// memory at its top clock (2112 MHz), the others let it follow the load
// (528-2112 MHz) to save battery.
const PROFILES = {
    'Battery': {big: 1608000, little: 1200000, gpu: 600e6, cpugov: 'schedutil', gpugov: 'simple_ondemand',
        memgov: 'dmc_ondemand'},
    'Balanced': {big: 2016000, little: 1608000, gpu: 800e6, cpugov: 'schedutil', gpugov: 'simple_ondemand',
        memgov: 'dmc_ondemand'},
    'Max': {big: 2400000, little: 1800000, gpu: GPU_CAP_HANDHELD, cpugov: 'performance', gpugov: 'performance',
        memgov: 'performance'},
    'Max+': {big: 2400000, little: 1800000, gpu: GPU_CAP_DOCKED, cpugov: 'performance', gpugov: 'performance',
        memgov: 'performance'},
};
const PROFILE_NAMES = Object.keys(PROFILES);

// ---------------------------------------------------------------- helpers --

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes).trim() : null;
    } catch (e) {
        return null;
    }
}

function readInt(path) {
    const n = parseInt(readText(path) ?? '', 10);
    return Number.isNaN(n) ? null : n;
}

function listDir(path) {
    const names = [];
    try {
        const dir = GLib.Dir.open(path, 0);
        let name;
        while ((name = dir.read_name()) !== null)
            names.push(name);
        dir.close();
    } catch (e) {
        // Missing directory: no entries.
    }
    return names;
}

function spawn(argv) {
    try {
        Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    } catch (e) {
        console.warn(`cm5-menu: could not run ${argv[0]}: ${e.message}`);
    }
}

function spawnRead(argv, callback) {
    try {
        const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, out] = p.communicate_utf8_finish(res);
                callback(out ?? '');
            } catch (e) {
                callback('');
            }
        });
    } catch (e) {
        callback('');
    }
}

// A short name for an audio output: the handheld's speakers (the wm8960
// codec), the TV (HDMI) or monitor (DisplayPort), or the device's own name
// for anything else (Bluetooth headphones, USB audio).
function sinkName(sink) {
    if (!sink)
        return '–';
    const name = sink.get_name() ?? '';
    const desc = sink.get_description() ?? '';
    let out;
    if (/wm8960/.test(name))
        out = 'Speakers';
    else if (/hdmi/i.test(name))
        out = 'TV';
    else if (/dp\d|displayport/i.test(name))
        out = 'Monitor';
    else
        out = desc || name || 'Audio';
    return out.length > 18 ? `${out.slice(0, 17)}…` : out;
}

// Docked means an HDMI or DP screen is connected: the same rule eden-pads uses.
function isDocked() {
    for (const name of listDir('/sys/class/drm')) {
        const conn = name.split('-').slice(1).join('-');
        if ((conn.startsWith('HDMI') || conn.startsWith('DP')) &&
            readText(`/sys/class/drm/${name}/status`) === 'connected')
            return true;
    }
    return false;
}

// GPU boost (the 1.3 GHz entry) is allowed docked, on the charger, or on
// battery down to BOOST_MIN_BATTERY percent; cm5-perf applies the same rule.
const BOOST_MIN_BATTERY = 40;
const POWER_DIR = '/sys/class/power_supply';

function chargerOnline() {
    return listDir(POWER_DIR).some(p => readText(`${POWER_DIR}/${p}/type`) !== 'Battery' &&
        readText(`${POWER_DIR}/${p}/online`) === '1');
}

function boostAllowed() {
    if (isDocked() || chargerOnline())
        return true;
    const pct = readInt(`${BATTERY}/capacity`);
    return pct !== null && pct >= BOOST_MIN_BATTERY;
}

// Mutter can hand a fullscreen game straight to the display, skipping the
// compositor, and then nothing drawn by the shell would show over it. Turn
// that off while the menu is visible.
function setUnredirect(enabled) {
    try {
        const c = global.compositor;
        if (c && typeof c.disable_unredirect === 'function') {
            if (enabled)
                c.enable_unredirect();
            else
                c.disable_unredirect();
            return;
        }
        if (enabled)
            Meta.enable_unredirect_for_display(global.display);
        else
            Meta.disable_unredirect_for_display(global.display);
    } catch (e) {
        console.warn(`cm5-menu: unredirect: ${e.message}`);
    }
}

function ghz(khzOrHz, unit) {
    if (khzOrHz === null)
        return '–';
    const g = unit === 'hz' ? khzOrHz / 1e9 : khzOrHz / 1e6;
    return `${g.toFixed(2)} GHz`;
}

function gb(bytes) {
    return `${(bytes / 1e9).toFixed(1)} GB`;
}

function freqList(path) {
    return (readText(path) ?? '').split(/\s+/).map(Number).filter(n => n > 0).sort((a, b) => a - b);
}

// Highest entry of an ascending list at or below `limit` (the lowest if none).
function atOrBelow(list, limit) {
    const ok = list.filter(f => f <= limit);
    return ok.length ? ok[ok.length - 1] : list[0];
}

// --------------------------------------------------------- performance --
// Keeps the chosen profile (or custom limits) in ~/.config/cm5-menu/state.json,
// applies it through the root helper at login and after docking, and reads the
// current limits back from sysfs.

class Perf {
    constructor() {
        this._dir = `${GLib.get_user_config_dir()}/cm5-menu`;
        this._file = `${this._dir}/state.json`;
        try {
            this.state = JSON.parse(readText(this._file) ?? '{}');
        } catch (e) {
            this.state = {};
        }
    }

    _save() {
        try {
            GLib.mkdir_with_parents(this._dir, 0o755);
            GLib.file_set_contents(this._file, JSON.stringify(this.state));
        } catch (e) {
            console.warn(`cm5-menu: saving state: ${e.message}`);
        }
    }

    get profile() {
        return this.state.profile ?? null;
    }

    gpuCap() {
        return boostAllowed() ? GPU_CAP_DOCKED : GPU_CAP_HANDHELD;
    }

    gpuFreqs() {
        const cap = this.gpuCap();
        return freqList(`${GPU}/available_frequencies`).filter(f => f <= cap);
    }

    cpuFreqs(cluster) {
        return freqList(`${CPUFREQ}/${cluster === 'big' ? 'policy4' : 'policy0'}/scaling_available_frequencies`);
    }

    current() {
        return {
            big: readInt(`${CPUFREQ}/policy4/scaling_max_freq`),
            little: readInt(`${CPUFREQ}/policy0/scaling_max_freq`),
            gpu: readInt(`${GPU}/max_freq`),
            cpugov: readText(`${CPUFREQ}/policy4/scaling_governor`),
            gpugov: readText(`${GPU}/governor`),
        };
    }

    // Run the helper through sudo; done(ok) afterwards.
    helper(args, done = null) {
        try {
            const proc = Gio.Subprocess.new(['sudo', '-n', HELPER, ...args],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                let ok = false;
                try {
                    const [, , err] = p.communicate_utf8_finish(res);
                    ok = p.get_successful();
                    if (!ok)
                        console.warn(`cm5-menu: cm5-perf ${args.join(' ')}: ${err}`);
                } catch (e) {
                    console.warn(`cm5-menu: cm5-perf: ${e.message}`);
                }
                done?.(ok);
            });
        } catch (e) {
            console.warn(`cm5-menu: cm5-perf: ${e.message}`);
            done?.(false);
        }
    }

    _args(values) {
        const avail = (list, v) => (list.length ? atOrBelow(list, v) : v);
        const out = [];
        if (values.big)
            out.push(`big=${avail(this.cpuFreqs('big'), values.big)}`);
        if (values.little)
            out.push(`little=${avail(this.cpuFreqs('little'), values.little)}`);
        if (values.cpugov)
            out.push(`cpugov=${values.cpugov}`);
        if (values.gpugov)
            out.push(`gpugov=${values.gpugov}`);
        if (values.memgov && (readText(`${DMC}/available_governors`) ?? '').split(/\s+/).includes(values.memgov))
            out.push(`memgov=${values.memgov}`);
        if (values.gpu)
            out.push(`gpu=${Math.round(values.gpu)}`);
        return out;
    }

    // A game's own profile: applied, but not saved as the global choice.
    applyProfileOnly(name, done) {
        this.helper(['apply', ...this._args(PROFILES[name])], done);
    }

    applyProfile(name, done) {
        this.state = {profile: name};
        this._save();
        this.helper(['apply', ...this._args(PROFILES[name])], done);
    }

    // A manual change: the profile becomes Custom, remembering every limit.
    applyCustom(changes, done) {
        this.state = {profile: 'Custom', custom: {...this.current(), ...this.state.custom, ...changes}};
        this._save();
        this.helper(['apply', ...this._args(changes)], done);
    }

    // At login: put back what was chosen last time (nothing if never chosen).
    restore(done = null) {
        if (PROFILES[this.profile])
            this.helper(['apply', ...this._args(PROFILES[this.profile])], done);
        else if (this.profile === 'Custom' && this.state.custom)
            this.helper(['apply', ...this._args(this.state.custom)], done);
        else
            done?.();
    }

    // Screens, charger or battery level changed: lower the GPU to the normal
    // cap when boost is no longer allowed, and give Max+ (or a custom limit
    // above the normal cap) its speed back when it is allowed again.
    screensChanged(done = null) {
        this.helper(['clamp'], () => {
            if (!boostAllowed()) {
                done?.();
                return;
            }
            if (this.profile === 'Max+')
                this.helper(['apply', ...this._args({gpu: PROFILES['Max+'].gpu})], () => done?.());
            else if (this.profile === 'Custom' && this.state.custom?.gpu > GPU_CAP_HANDHELD)
                this.helper(['apply', ...this._args({gpu: this.state.custom.gpu})], () => done?.());
            else
                done?.();
        });
    }
}

// ------------------------------------------------------ on-screen keyboard --
// Typed with the controller: keys go out through cm5-menu-input's virtual
// keyboard to whichever window has focus, as if typed on a real keyboard.
// Letters and digits are the same keys on US and Japanese keyboards; symbols
// are not, so each symbol has its keys for both layouts.

const KB_LETTERS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '-'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '/'],
];
const KB_SYMBOLS = [
    ['!', '@', '#', '$', '%', '&', '*', '(', ')', '?'],
    ['-', '_', '=', '+', ':', ';', "'", '"', '/', '\\'],
    ['[', ']', '{', '}', '<', '>', '^', '~', '`', '|'],
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
];
const SYMBOL_KEYS = {
    us: {
        '!': 'shift+1', '@': 'shift+2', '#': 'shift+3', '$': 'shift+4', '%': 'shift+5', '^': 'shift+6',
        '&': 'shift+7', '*': 'shift+8', '(': 'shift+9', ')': 'shift+0', '-': 'minus', '_': 'shift+minus',
        '=': 'equal', '+': 'shift+equal', '[': 'leftbrace', ']': 'rightbrace', '{': 'shift+leftbrace',
        '}': 'shift+rightbrace', ';': 'semicolon', ':': 'shift+semicolon', "'": 'apostrophe',
        '"': 'shift+apostrophe', '`': 'grave', '~': 'shift+grave', '\\': 'backslash', '|': 'shift+backslash',
        ',': 'comma', '<': 'shift+comma', '.': 'dot', '>': 'shift+dot', '/': 'slash', '?': 'shift+slash',
    },
    jp: {
        '!': 'shift+1', '"': 'shift+2', '#': 'shift+3', '$': 'shift+4', '%': 'shift+5', '&': 'shift+6',
        "'": 'shift+7', '(': 'shift+8', ')': 'shift+9', '-': 'minus', '=': 'shift+minus', '^': 'equal',
        '~': 'shift+equal', '@': 'leftbrace', '`': 'shift+leftbrace', '[': 'rightbrace', '{': 'shift+rightbrace',
        ';': 'semicolon', '+': 'shift+semicolon', ':': 'apostrophe', '*': 'shift+apostrophe',
        ']': 'backslash', '}': 'shift+backslash', '\\': 'ro', '_': 'shift+ro', '|': 'shift+yen',
        ',': 'comma', '<': 'shift+comma', '.': 'dot', '>': 'shift+dot', '/': 'slash', '?': 'shift+slash',
    },
};
// Bottom row: [label, what it does].
const KB_BOTTOM = [['#+=', 'symbols'], ['⇧', 'shift'], ['Space', 'space'], ['⌫', 'backspace'],
    ['⏎', 'enter'], ['Done', 'close']];

// The keyboard layout GNOME types with now: Japanese or (anything else) US.
function keyboardLayout() {
    try {
        const src = InputSources.getInputSourceManager().currentSource;
        const id = `${src?.id ?? ''}`.toLowerCase();
        return /^jp|mozc|anthy|kkc/.test(id) ? 'jp' : 'us';
    } catch (e) {
        return 'us';
    }
}

class OnScreenKeyboard {
    constructor() {
        this._symbols = false;
        this._shift = 0;          // 0 off, 1 next key, 2 caps lock
        this._focus = [1, 0];
        this._layout = keyboardLayout();

        const mon = Main.layoutManager.primaryMonitor;
        const s = mon.height / 720;
        const fs = Math.round(16 * s);
        const keyW = Math.round(46 * s), gap = Math.round(6 * s);
        const width = 10 * keyW + 9 * gap + 2 * Math.round(14 * s);
        this._root = new St.BoxLayout({
            vertical: true, style_class: 'cm5-kb',
            style: `font-size: ${fs}px; padding: ${Math.round(12 * s)}px ${Math.round(14 * s)}px; spacing: ${gap}px;`,
            x: mon.x + Math.round((mon.width - width) / 2), y: mon.y + mon.height - Math.round(270 * s),
            width,
        });
        this._rowBoxes = [];
        this._cells = [];
        for (let r = 0; r < 5; r++) {
            const box = new St.BoxLayout({style: `spacing: ${gap}px;`});
            const n = r < 4 ? 10 : KB_BOTTOM.length;
            const cells = [];
            for (let c = 0; c < n; c++) {
                // Space is four keys wide, the other bottom keys one and a bit.
                const w = r < 4 ? keyW : (KB_BOTTOM[c][1] === 'space'
                    ? 4 * keyW + 3 * gap : Math.floor((6 * keyW + 5 * gap - 4 * gap) / 5));
                // Centred by the stylesheet (text-align and padding).
                const cell = new St.Label({style_class: 'cm5-key', width: w});
                box.add_child(cell);
                cells.push(cell);
            }
            this._root.add_child(box);
            this._cells.push(cells);
        }
        this._hint = new St.Label({style_class: 'cm5-hint',
            text: 'A type · B close · X ⌫ · Y space · L shift · R symbols'});
        this._root.add_child(this._hint);
        Main.layoutManager.addTopChrome(this._root, {affectsInputRegion: false});
        setUnredirect(false);
        this._draw();
    }

    destroy() {
        if (!this._root)
            return;
        Main.layoutManager.removeChrome(this._root);
        this._root.destroy();
        this._root = null;
        setUnredirect(true);
    }

    _rows() {
        return this._symbols ? KB_SYMBOLS : KB_LETTERS;
    }

    _draw() {
        const rows = this._rows();
        for (let r = 0; r < 5; r++) {
            this._cells[r].forEach((cell, c) => {
                let text;
                if (r < 4)
                    text = this._shift && !this._symbols ? rows[r][c].toUpperCase() : rows[r][c];
                else
                    text = KB_BOTTOM[c][1] === 'symbols' ? (this._symbols ? 'abc' : '#+=')
                        : KB_BOTTOM[c][1] === 'shift' ? (this._shift === 2 ? '⇪' : '⇧') : KB_BOTTOM[c][0];
                cell.text = text;
                const on = (r === 4 && KB_BOTTOM[c][1] === 'shift' && this._shift) ||
                    (r === 4 && KB_BOTTOM[c][1] === 'symbols' && this._symbols);
                cell.style_class = `cm5-key${on ? ' cm5-key-on' : ''}${
                    this._focus[0] === r && this._focus[1] === c ? ' cm5-key-focus' : ''}`;
            });
        }
    }

    _press(combo) {
        pressKey(combo);
    }

    _type(ch) {
        if (/^[a-z]$/.test(ch)) {
            this._press(this._shift ? `shift+${ch}` : ch);
            if (this._shift === 1)
                this._shift = 0;
        } else if (/^[0-9]$/.test(ch)) {
            this._press(ch);
        } else {
            const combo = SYMBOL_KEYS[this._layout][ch] ?? SYMBOL_KEYS.us[ch];
            if (combo)
                this._press(combo);
        }
    }

    _do(what) {
        switch (what) {
        case 'symbols':
            this._symbols = !this._symbols;
            break;
        case 'shift':
            this._shift = (this._shift + 1) % 3;
            break;
        case 'space':
        case 'backspace':
        case 'enter':
            this._press(what);
            break;
        case 'close':
            return false;
        }
        return true;
    }

    // One controller action; false when the keyboard should close.
    input(action) {
        let [r, c] = this._focus;
        let keep = true;
        switch (action) {
        case 'up':
        case 'down': {
            const nr = (r + (action === 'up' ? -1 : 1) + 5) % 5;
            const from = this._cells[r].length, to = this._cells[nr].length;
            // Keep roughly the same place across rows of different lengths.
            c = from === to ? c : Math.round(c * (to - 1) / (from - 1));
            r = nr;
            break;
        }
        case 'left':
        case 'right': {
            const n = this._cells[r].length;
            c = (c + (action === 'left' ? -1 : 1) + n) % n;
            break;
        }
        case 'a':
            if (r < 4)
                this._type(this._rows()[r][c]);
            else
                keep = this._do(KB_BOTTOM[c][1]);
            break;
        case 'b':
            keep = false;
            break;
        case 'x':
            this._press('backspace');
            break;
        case 'y':
            this._press('space');
            break;
        case 'l':
            this._do('shift');
            break;
        case 'r':
            this._do('symbols');
            break;
        }
        this._focus = [r, c];
        if (keep)
            this._draw();
        return keep;
    }
}

// ------------------------------------------------------- history / charts --

// The last 10 minutes of a few readings, one sample every 5 s, kept from the
// moment the extension starts so the charts have data as soon as they open.
const SAMPLE_S = 5;
const SAMPLES = 120;
const CHARTS = [
    // key, title, unit, colour (r, g, b)
    ['temp', 'Chip temperature', '°C', [0.94, 0.70, 0.36]],
    ['power', 'Battery power', 'W', [0.24, 0.86, 0.77]],
    ['gpu', 'GPU clock', 'MHz', [0.55, 0.62, 0.98]],
    ['fan', 'Fan', 'rpm', [0.80, 0.80, 0.85]],
];

class Sampler {
    constructor() {
        this.data = Object.fromEntries(CHARTS.map(([k]) => [k, []]));
        this._fan = listDir('/sys/class/hwmon').map(h => `/sys/class/hwmon/${h}`)
            .find(d => readText(`${d}/name`) === 'pwmfan') ?? null;
        this._soc = null;
        for (const z of listDir('/sys/class/thermal').filter(n => n.startsWith('thermal_zone'))) {
            if (readText(`/sys/class/thermal/${z}/type`) === 'soc-thermal')
                this._soc = `/sys/class/thermal/${z}/temp`;
        }
        this._sample();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SAMPLE_S, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
    }

    // Battery power in W (charging or discharging), or null.
    static power() {
        const uv = readInt(`${BATTERY}/voltage_now`), ua = readInt(`${BATTERY}/current_now`);
        return uv === null || ua === null ? null : uv * Math.abs(ua) / 1e12;
    }

    _sample() {
        const push = (k, v) => {
            const a = this.data[k];
            a.push(v);
            if (a.length > SAMPLES)
                a.shift();
        };
        const t = this._soc ? readInt(this._soc) : null;
        push('temp', t === null ? null : t / 1000);
        push('power', Sampler.power());
        const g = readInt(`${GPU}/cur_freq`);
        push('gpu', g === null ? null : g / 1e6);
        push('fan', this._fan ? readInt(`${this._fan}/fan1_input`) : null);
    }
}

// Play time and average power and temperature per game, kept across sessions
// in playtime.json: {"<key>": {"seconds", "sessions", "last", "watt_s",
// "battery_s", "temp_s", "temp_n"}}. Power counts only time on battery: on
// the charger the battery current is the charging current, not what the
// handheld uses.
class History {
    _load() {
        try {
            return JSON.parse(readText(PLAYTIME_FILE) ?? '{}');
        } catch (e) {
            return {};
        }
    }

    get(key) {
        return (key && this._load()[key]) || null;
    }

    start(key) {
        this._key = key;
        this._run = {seconds: 0, watt_s: 0, battery_s: 0, temp_s: 0, temp_n: 0};
        this._unsaved = 0;
        const all = this._load();
        const h = all[key] ?? {seconds: 0, sessions: 0, watt_s: 0, battery_s: 0, temp_s: 0, temp_n: 0};
        h.sessions += 1;
        h.last = Math.floor(Date.now() / 1000);
        all[key] = h;
        this._save(all);
    }

    // Called once a second while the game runs.
    tick(temp, power, onBattery) {
        if (!this._run)
            return;
        this._run.seconds += 1;
        if (onBattery && power !== null) {
            this._run.watt_s += power;
            this._run.battery_s += 1;
        }
        if (temp !== null) {
            this._run.temp_s += temp;
            this._run.temp_n += 1;
        }
        if (++this._unsaved >= 60)
            this.flush();
    }

    // Adds what was counted since the last flush to the file.
    flush() {
        if (!this._run || !this._run.seconds)
            return;
        const all = this._load();
        const h = all[this._key] ?? {seconds: 0, sessions: 1, watt_s: 0, battery_s: 0, temp_s: 0, temp_n: 0};
        for (const k of ['seconds', 'watt_s', 'battery_s', 'temp_s', 'temp_n'])
            h[k] = (h[k] ?? 0) + this._run[k];
        h.last = Math.floor(Date.now() / 1000);
        all[this._key] = h;
        this._save(all);
        this._run = {seconds: 0, watt_s: 0, battery_s: 0, temp_s: 0, temp_n: 0};
        this._unsaved = 0;
    }

    end() {
        this.flush();
        this._run = null;
    }

    // "Played 14h 20m · 9 times · 7.9 W · 71°C" (what is known so far).
    describe(key) {
        const h = this.get(key);
        if (!h)
            return '';
        const run = key === this._key && this._run ? this._run : {seconds: 0, watt_s: 0, battery_s: 0, temp_s: 0, temp_n: 0};
        const secs = h.seconds + run.seconds;
        const bat = h.battery_s + run.battery_s, ws = h.watt_s + run.watt_s;
        const tn = h.temp_n + run.temp_n, ts = h.temp_s + run.temp_s;
        const parts = [`Played ${shortDuration(secs)}`, `${h.sessions}×`];
        if (bat >= 60)
            parts.push(`${(ws / bat).toFixed(1)} W`);
        if (tn >= 60)
            parts.push(`${Math.round(ts / tn)}°C`);
        return parts.join(' · ');
    }

    _save(all) {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(PLAYTIME_FILE), 0o755);
            GLib.file_set_contents(PLAYTIME_FILE, JSON.stringify(all, null, 1));
        } catch (e) {
            console.warn(`cm5-menu: saving play time: ${e.message}`);
        }
    }
}

// ES-DE's scraped picture for a game: its logo (marquee/wheel) if there is
// one, else the cover, the 3D box or the screenshot. ES-DE keeps them as
// downloaded_media/<system>/<type>/<path of the ROM without extension>.<ext>.
function gameArt(key) {
    const m = key?.match(/^([^/]+)\/(.+?)(\.[^./]+)?$/);
    if (!m)
        return null;
    const [, system, stem] = m;
    for (const type of ['marquees', 'covers', '3dboxes', 'screenshots']) {
        for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            const path = `${ESDE_MEDIA}/${system}/${type}/${stem}.${ext}`;
            if (GLib.file_test(path, GLib.FileTest.EXISTS))
                return {path, type};
        }
    }
    return null;
}

// A line chart of `values` (null = no reading) in a St.DrawingArea.
function drawChart(area, values, [r, g, b]) {
    const cr = area.get_context();
    const [w, h] = area.get_surface_size();
    const pts = values.map((v, i) => [i, v]).filter(([, v]) => v !== null);
    // Faint midline, so a flat chart still reads as a chart.
    cr.setSourceRGBA(1, 1, 1, 0.07);
    cr.setLineWidth(1);
    cr.moveTo(0, h / 2);
    cr.lineTo(w, h / 2);
    cr.stroke();
    if (pts.length >= 2) {
        let lo = Math.min(...pts.map(p => p[1])), hi = Math.max(...pts.map(p => p[1]));
        if (hi - lo < 1e-6) {
            lo -= 1;
            hi += 1;
        }
        const pad = Math.max(2, h * 0.08);
        const x = i => (w - 1) * i / (SAMPLES - 1) + (SAMPLES - values.length) * (w - 1) / (SAMPLES - 1);
        const y = v => pad + (h - 2 * pad) * (1 - (v - lo) / (hi - lo));
        cr.moveTo(x(pts[0][0]), h);
        for (const [i, v] of pts)
            cr.lineTo(x(i), y(v));
        cr.lineTo(x(pts[pts.length - 1][0]), h);
        cr.closePath();
        cr.setSourceRGBA(r, g, b, 0.15);
        cr.fill();
        cr.moveTo(x(pts[0][0]), y(pts[0][1]));
        for (const [i, v] of pts)
            cr.lineTo(x(i), y(v));
        cr.setSourceRGBA(r, g, b, 0.95);
        cr.setLineWidth(Math.max(1.5, h / 40));
        cr.stroke();
    }
    cr.$dispose();
}

// ------------------------------------------------------------------ toasts --
// Short notices at the top of the main screen. Drawn by the shell like the
// menu, so they show over fullscreen games (GNOME's own banners are held back
// there), and they go away after a few seconds whether or not GNOME thinks
// someone is using the device: controller input never reaches GNOME, so to it
// a player is idle, and its banners wait for activity before timing out.

const TOAST_MS = 3500;
const TOAST_WARN_MS = 6000;

class Toasts {
    constructor() {
        this._queue = [];
        this._actor = null;
        this._timer = 0;
    }

    // kind: 'info' or 'warn' (longer, amber).
    show(text, icon = 'dialog-information-symbolic', kind = 'info') {
        // The same notice twice in a row is shown once.
        if (this._current?.text === text || this._queue.some(t => t.text === text))
            return;
        this._queue.push({text, icon, kind});
        if (!this._actor)
            this._next();
    }

    dismiss() {
        this._queue = [];
        this._hide();
    }

    _next() {
        const t = this._queue.shift();
        if (!t) {
            this._current = null;
            return;
        }
        this._current = t;
        const mon = Main.layoutManager.primaryMonitor;
        const s = mon.height / 720;
        this._actor = new St.BoxLayout({
            style_class: `cm5-toast${t.kind === 'warn' ? ' cm5-toast-warn' : ''}`,
            style: `font-size: ${Math.round(15 * s)}px; spacing: ${Math.round(10 * s)}px;`,
        });
        this._actor.add_child(new St.Icon({icon_name: t.icon, style_class: 'cm5-toast-icon',
            icon_size: Math.round(20 * s), y_align: Clutter.ActorAlign.CENTER}));
        this._actor.add_child(new St.Label({text: t.text, y_align: Clutter.ActorAlign.CENTER}));
        Main.layoutManager.addTopChrome(this._actor, {affectsInputRegion: false});
        setUnredirect(false);
        const [, natW] = this._actor.get_preferred_width(-1);
        this._actor.set_position(mon.x + Math.round((mon.width - natW) / 2), mon.y + Math.round(18 * s));
        this._actor.opacity = 0;
        this._actor.translation_y = -Math.round(20 * s);
        this._actor.ease({opacity: 255, translation_y: 0, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, t.kind === 'warn' ? TOAST_WARN_MS : TOAST_MS, () => {
            this._timer = 0;
            this._hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hide() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        const actor = this._actor;
        if (!actor)
            return;
        this._actor = null;
        actor.ease({
            opacity: 0, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                Main.layoutManager.removeChrome(actor);
                actor.destroy();
                setUnredirect(true);
                this._next();
            },
        });
    }

    destroy() {
        this._queue = [];
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        if (this._actor) {
            Main.layoutManager.removeChrome(this._actor);
            this._actor.destroy();
            this._actor = null;
            setUnredirect(true);
        }
    }
}

// Watches for things worth a toast: battery levels, the charger, heat,
// controllers coming and going. Checked every 2 s; each warning fires once
// per crossing and is re-armed when the value is back on the safe side.
const HOT_C = 85;          // the GPU driver drops to 800 MHz above this
const HOT_REARM_C = 80;
const BATTERY_WARN = [20, 10];

class Watcher {
    // onBoost(allowed) is called when GPU boost becomes allowed or not.
    constructor(toasts, onBoost) {
        this._toasts = toasts;
        this._onBoost = onBoost;
        this._boost = boostAllowed();
        this._charger = chargerOnline();
        this._warned = new Set();
        this._hot = false;
        this._pads = this._gamepads();
        this._zones = {};
        for (const z of listDir('/sys/class/thermal').filter(n => n.startsWith('thermal_zone')))
            this._zones[readText(`/sys/class/thermal/${z}/type`)] = `/sys/class/thermal/${z}/temp`;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            try {
                this._check();
            } catch (e) {
                console.warn(`cm5-menu: watcher: ${e.message}`);
            }
            return GLib.SOURCE_CONTINUE;
        });
        // Controllers: new or removed event devices under /dev/input.
        try {
            this._inputMon = Gio.File.new_for_path('/dev/input').monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._inputId = this._inputMon.connect('changed', () => this._padsChangedSoon());
        } catch (e) {
            this._inputMon = null;
        }
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        if (this._padTimer)
            GLib.source_remove(this._padTimer);
        if (this._inputMon) {
            this._inputMon.disconnect(this._inputId);
            this._inputMon.cancel();
        }
    }

    _check() {
        const cap = readInt(`${BATTERY}/capacity`);
        const charger = chargerOnline();
        if (charger !== this._charger) {
            this._charger = charger;
            this._toasts.show(charger ? `Charging · ${cap ?? '?'}%` : `On battery · ${cap ?? '?'}%`,
                charger ? 'battery-level-80-charging-symbolic' : 'battery-level-80-symbolic');
        }
        const boost = boostAllowed();
        if (boost !== this._boost) {
            this._boost = boost;
            this._onBoost(boost, cap);
        }
        if (cap !== null) {
            for (const level of BATTERY_WARN) {
                if (!charger && cap <= level && !this._warned.has(level)) {
                    // Only the lowest level crossed is shown.
                    BATTERY_WARN.filter(l => l >= level).forEach(l => this._warned.add(l));
                    const left = readInt(`${BATTERY}/time_to_empty_now`);
                    this._toasts.show(`Battery ${cap}%${left ? ` · about ${formatDuration(left)} left` : ''}`,
                        'battery-level-10-symbolic', 'warn');
                }
                if (charger || cap > level + 2)
                    this._warned.delete(level);
            }
        }
        let hottest = null, where = '';
        for (const [name, path] of Object.entries(this._zones)) {
            const t = readInt(path);
            if (t !== null && (hottest === null || t > hottest)) {
                hottest = t;
                where = name;
            }
        }
        if (hottest !== null) {
            const c = hottest / 1000;
            if (!this._hot && c >= HOT_C) {
                this._hot = true;
                this._toasts.show(`Running hot: ${zoneName(where)} ${Math.round(c)}°C · the GPU slows down above ${HOT_C}°C`,
                    'temperature-symbolic', 'warn');
            } else if (this._hot && c < HOT_REARM_C) {
                this._hot = false;
            }
        }
    }

    // Gamepads by event device: anything with a south face button and Start,
    // except the gyro/IMU halves of controllers.
    _gamepads() {
        const pads = new Map();
        for (const ev of listDir('/sys/class/input').filter(n => n.startsWith('event'))) {
            const dev = `/sys/class/input/${ev}/device`;
            const name = readText(`${dev}/name`) ?? '';
            if (/IMU|Motion Sensors/.test(name))
                continue;
            const key = (readText(`${dev}/capabilities/key`) ?? '').split(/\s+/).filter(Boolean);
            // The bitmap is written in 64-bit words, highest first.
            const bit = code => {
                const word = key[key.length - 1 - Math.floor(code / 64)];
                return word ? (BigInt(`0x${word}`) >> BigInt(code % 64)) & 1n : 0n;
            };
            if (bit(304) && bit(315))
                pads.set(ev, padName(name, readText(`${dev}/id/vendor`)));
        }
        return pads;
    }

    _padsChangedSoon() {
        // A new device's details appear a moment after its node.
        if (this._padTimer)
            GLib.source_remove(this._padTimer);
        this._padTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._padTimer = 0;
            const now = this._gamepads();
            for (const [ev, name] of now) {
                if (!this._pads.has(ev))
                    this._toasts.show(`Controller connected: ${name}`, 'input-gaming-symbolic');
            }
            for (const [ev, name] of this._pads) {
                if (!now.has(ev))
                    this._toasts.show(`Controller disconnected: ${name}`, 'input-gaming-symbolic', 'warn');
            }
            this._pads = now;
            return GLib.SOURCE_REMOVE;
        });
    }
}

function formatDuration(seconds) {
    const m = Math.round(seconds / 60);
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

// "4h 54m": for the narrow stats cards.
function shortDuration(seconds) {
    const m = Math.round(seconds / 60);
    return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
}

function zoneName(type) {
    return {
        'gpu-thermal': 'GPU', 'bigcore0-thermal': 'CPU', 'bigcore1-thermal': 'CPU', 'littlecore-thermal': 'CPU',
        'soc-thermal': 'chip', 'center-thermal': 'chip', 'npu-thermal': 'NPU', battery: 'battery',
    }[type] ?? type.replace(/-thermal$/, '');
}

// The built-in pad is USB id cafe:5005; dock-screen switches it off when
// docking and on again when undocking, so it comes and goes too.
function padName(name, vendor) {
    if (vendor === 'cafe')
        return 'built-in controls';
    return name.replace(/\s*\(.*\)\s*$/, '') || 'controller';
}

// --------------------------------------------------------------- the menu --

class QuickMenu {
    constructor() {
        this._open = false;
        this._tab = 0;
        this._focus = TABS.map(() => [0, 0]);
        this._confirm = null;
        this._root = null;
        this._timer = 0;
        this._statusTimer = 0;
        this._cpuPrev = null;
        this._wifi = null;

        // Brightness and the Bluetooth switch go through GNOME's own
        // services, so the top bar and the menu always agree.
        this._brightness = null;
        this._rfkill = null;
        this._makeProxy('org.gnome.SettingsDaemon.Power', '/org/gnome/SettingsDaemon/Power',
            'org.gnome.SettingsDaemon.Power.Screen', p => (this._brightness = p));
        this._makeProxy('org.gnome.SettingsDaemon.Rfkill', '/org/gnome/SettingsDaemon/Rfkill',
            'org.gnome.SettingsDaemon.Rfkill', p => (this._rfkill = p));
        this._mixer = Volume.getMixerControl();

        this._gyro = null;
        this._kb = null;
        this.toasts = new Toasts();
        this.sampler = new Sampler();
        this.history = new History();
        this._bt = [];   // paired Bluetooth devices: {mac, name, connected}
        this._watcher = new Watcher(this.toasts, (boost, cap) => {
            // Docking has its own notice; this one is for the battery level
            // and the charger.
            this.perf.screensChanged(() => this._applyGameMode());
            if (isDocked())
                return;
            const wants = [this.perf.profile, this._game && this.games.get(this._game.key).profile].includes('Max+');
            if (!boost && wants)
                this.toasts.show(`Battery ${cap}%: GPU boost off to save power`, 'battery-level-40-symbolic', 'warn');
            else if (boost && wants)
                this.toasts.show('GPU boost back on', 'battery-level-80-charging-symbolic');
        });
        this._lastDocked = isDocked();
        this.perf = new Perf();
        this.games = new Games();
        this._game = null;
        this._presetBefore = null;
        this._gameTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._pollGame();
            return GLib.SOURCE_CONTINUE;
        });
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this.close();
            this._closeKeyboard();
            // Docking or undocking mid-game: the game's settings for the new
            // mode replace those of the old one.
            this.perf.screensChanged(() => {
                this._applyGameMode();
                const docked = isDocked();
                if (docked !== this._lastDocked) {
                    this._lastDocked = docked;
                    this.toasts.show(this._modeSummary(docked), docked ? 'video-display-symbolic' : 'phone-symbolic');
                }
            });
        });
        // Give the session a moment, then put back the last profile.
        this._restoreId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._restoreId = 0;
            this.perf.restore();
            this.perf.screensChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    // GNOME's own "volume changed" click, as its volume keys play it, at the
    // new level on the current output. Held left/right repeats a step about
    // every 80 ms, so the click plays at most every 150 ms.
    _volumeTick() {
        const now = GLib.get_monotonic_time();
        if (now - (this._lastTick ?? 0) < 150000)
            return;
        this._lastTick = now;
        try {
            global.display.get_sound_player().play_from_theme('audio-volume-change', 'Volume changed', null);
        } catch (e) {
            console.warn(`cm5-menu: volume sound: ${e.message}`);
        }
    }

    _makeProxy(name, path, iface, done) {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            name, path, iface, null, (o, res) => {
                try {
                    done(Gio.DBusProxy.new_for_bus_finish(res));
                } catch (e) {
                    console.warn(`cm5-menu: ${name}: ${e.message}`);
                }
            });
    }

    _setProperty(proxy, iface, prop, variant) {
        proxy?.call('org.freedesktop.DBus.Properties.Set',
            new GLib.Variant('(ssv)', [iface, prop, variant]),
            Gio.DBusCallFlags.NONE, -1, null, null);
    }

    destroy() {
        Main.layoutManager.disconnect(this._monitorsId);
        this._watcher.destroy();
        this.toasts.destroy();
        this.sampler.destroy();
        this.history.end();
        if (this._gameTimer)
            GLib.source_remove(this._gameTimer);
        if (this._restoreId)
            GLib.source_remove(this._restoreId);
        this._stopTimers();
        if (this._open)
            setUnredirect(true);
        this._closeKeyboard();
        this._destroyRoot();
    }

    // ---- D-Bus entry point: one controller action, returns whether open --

    // While the on-screen keyboard is up it takes every action (Select+Start
    // closes it) and counts as open, so cm5-menu-input keeps the controller
    // away from the game meanwhile.
    Input(action) {
        try {
            if (this._kb) {
                if (action === 'toggle' || !this._kb.input(action))
                    this._closeKeyboard();
            } else {
                this._input(action);
            }
        } catch (e) {
            console.error(`cm5-menu: ${action}: ${e.message}\n${e.stack}`);
        }
        return this._open || !!this._kb;
    }

    _openKeyboard() {
        this.close();
        this._closeKeyboard();
        this._kb = new OnScreenKeyboard();
    }

    _closeKeyboard() {
        this._kb?.destroy();
        this._kb = null;
    }

    _input(action) {
        if (action === 'toggle') {
            this.toasts.dismiss();
            if (this._open)
                this.close();
            else
                this.open();
            return;
        }
        if (!this._open)
            return;
        const rows = this._pages[this._tab].rows;
        if (rows.length && !rows[this._focus[this._tab][0]])
            this._focus[this._tab] = [0, 0];
        const [r, c] = this._focus[this._tab];
        const item = rows.length ? rows[r][c] : null;

        switch (action) {
        case 'l':
        case 'r':
            this._showTab((this._tab + (action === 'l' ? -1 : 1) + TABS.length) % TABS.length);
            break;
        case 'up':
        case 'down':
            this._moveFocus(action === 'up' ? -1 : 1, 0);
            break;
        case 'left':
        case 'right': {
            const d = action === 'left' ? -1 : 1;
            if (rows.length && rows[r].length > 1)
                this._moveFocus(0, d);
            else if (item?.adjust)
                item.adjust(d);
            break;
        }
        case 'a':
            item?.activate?.();
            break;
        case 'b':
            if (this._confirm)
                this._cancelConfirm();
            else
                this.close();
            break;
        }
    }

    // ---- open / close --------------------------------------------------

    open() {
        if (this._open)
            return;
        this._open = true;
        this._build();
        setUnredirect(false);
        this._panel.translation_x = this._panelW;
        this._scrim.opacity = 0;
        this._root.show();
        this._panel.ease({translation_x: 0, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._scrim.ease({opacity: 255, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        this._readWifi();
        this._readGyro();
        this._refresh();
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    close() {
        if (!this._open)
            return;
        this._open = false;
        this._cancelConfirm();
        this._stopTimers();
        const root = this._root;
        this._scrim.ease({opacity: 0, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_IN_QUAD});
        this._panel.ease({
            translation_x: this._panelW, duration: ANIM_MS, mode: Clutter.AnimationMode.EASE_IN_QUAD,
            // onStopped also runs when the slide is cut short (the panel
            // rebuilt by a quick reopen), so every disable is matched.
            onStopped: () => {
                if (root === this._root && !this._open)
                    root.hide();
                setUnredirect(true);
            },
        });
    }

    _stopTimers() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._statusTimer) {
            GLib.source_remove(this._statusTimer);
            this._statusTimer = 0;
        }
    }

    _destroyRoot() {
        if (!this._root)
            return;
        Main.layoutManager.removeChrome(this._root);
        this._root.destroy();
        this._root = null;
    }

    // ---- building the panel ---------------------------------------------

    // Rebuilt on every open so it fits whichever screen is primary: the
    // handheld's own 1280x720 panel or the TV when docked.
    _build() {
        this._destroyRoot();
        const mon = Main.layoutManager.primaryMonitor;
        const s = mon.height / 720;
        this._s = s;
        this._fs = Math.round(14 * s);
        this._panelW = Math.round(440 * s);
        const padX = Math.round(20 * s);
        const padY = Math.round(18 * s);
        this._contentW = this._panelW - 2 * padX;
        this._gap = Math.round(0.6 * this._fs);
        this._trackW = this._contentW - 2 * this._fs - 4;
        this._trackH = Math.max(4, Math.round(6 * s));
        this._docked = isDocked();

        this._root = new St.Widget({x: mon.x, y: mon.y, width: mon.width, height: mon.height, reactive: false});
        this._scrim = new St.Widget({style_class: 'cm5-scrim', width: mon.width, height: mon.height});
        this._panel = new St.BoxLayout({
            vertical: true, style_class: 'cm5-panel',
            x: mon.width - this._panelW, y: 0, width: this._panelW, height: mon.height,
            style: `font-size: ${this._fs}px; padding: ${padY}px ${padX}px;`,
        });
        this._root.add_child(this._scrim);
        this._root.add_child(this._panel);

        this._panel.add_child(this._buildHeader());
        this._panel.add_child(this._buildTabs());

        this._pages = [this._buildQuick(), this._buildGame(), this._buildPerformance(), this._buildStats(),
            this._buildCharts(), this._buildSystem()];
        // Each tab scrolls when it is taller than the screen (the Game tab
        // with all of an emulator's options); the focused row is kept in view.
        const stack = new St.BoxLayout({vertical: true, y_expand: true});
        for (const page of this._pages) {
            const scroll = new St.ScrollView({
                style_class: 'cm5-scroll', x_expand: true, y_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
                overlay_scrollbars: true,
            });
            if (scroll.set_child)
                scroll.set_child(page.box);
            else
                scroll.add_actor(page.box);
            page.scroll = scroll;
            stack.add_child(scroll);
        }
        this._panel.add_child(stack);
        this._panel.add_child(this._buildFooter());

        Main.layoutManager.addTopChrome(this._root, {affectsInputRegion: false});
        this._root.hide();
        this._showTab(this._tab);
    }

    _buildHeader() {
        const box = new St.BoxLayout({style_class: 'cm5-header'});
        this._time = new St.Label({style_class: 'cm5-time', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._time);
        box.add_child(new St.Widget({x_expand: true}));
        const chip = new St.Label({
            text: this._docked ? 'Docked' : 'Handheld',
            style_class: this._docked ? 'cm5-chip cm5-chip-docked' : 'cm5-chip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(chip);
        const bat = new St.BoxLayout({style_class: 'cm5-battery', y_align: Clutter.ActorAlign.CENTER});
        this._batIcon = new St.Icon({style_class: 'cm5-battery-icon', icon_name: 'battery-level-100-symbolic'});
        this._batText = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        bat.add_child(this._batIcon);
        bat.add_child(this._batText);
        box.add_child(bat);
        return box;
    }

    _buildTabs() {
        const box = new St.BoxLayout({style_class: 'cm5-tabs'});
        box.add_child(new St.Label({text: 'L', style_class: 'cm5-badge', y_align: Clutter.ActorAlign.CENTER}));
        this._tabLabels = TABS.map(name => {
            const l = new St.Label({text: name, style_class: 'cm5-tab', y_align: Clutter.ActorAlign.CENTER});
            box.add_child(l);
            return l;
        });
        box.add_child(new St.Widget({x_expand: true}));
        box.add_child(new St.Label({text: 'R', style_class: 'cm5-badge', y_align: Clutter.ActorAlign.CENTER}));
        return box;
    }

    _buildFooter() {
        const box = new St.BoxLayout({style_class: 'cm5-footer'});
        for (const t of ['↑↓ move', '←→ adjust', 'A select', 'B close'])
            box.add_child(new St.Label({text: t, style_class: 'cm5-hint'}));
        this._status = new St.Label({style_class: 'cm5-status', x_expand: true, x_align: Clutter.ActorAlign.END});
        box.add_child(this._status);
        return box;
    }

    _flash(text) {
        if (!this._status)
            return;
        this._status.text = text;
        if (this._statusTimer)
            GLib.source_remove(this._statusTimer);
        this._statusTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
            this._statusTimer = 0;
            if (this._status)
                this._status.text = '';
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- row widgets ----------------------------------------------------
    // Every focusable item is {actor, refresh(), and adjust(dir) or activate()}.

    _slider(iconName, name, get, set, describe) {
        const row = new St.BoxLayout({vertical: true, style_class: 'cm5-row'});
        const head = new St.BoxLayout({style: 'spacing: 0.7em;'});
        head.add_child(new St.Icon({icon_name: iconName, style_class: 'cm5-icon', y_align: Clutter.ActorAlign.CENTER}));
        head.add_child(new St.Label({text: name, style_class: 'cm5-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        const value = new St.Label({style_class: 'cm5-value', y_align: Clutter.ActorAlign.CENTER});
        head.add_child(value);
        const track = new St.Widget({style_class: 'cm5-track', width: this._trackW, height: this._trackH});
        const fill = new St.Widget({style_class: 'cm5-fill', height: this._trackH});
        const k = Math.round(16 * this._s);
        const knob = new St.Widget({style_class: 'cm5-knob', width: k, height: k});
        track.add_child(fill);
        track.add_child(knob);
        row.add_child(head);
        row.add_child(track);
        const item = {
            actor: row,
            valueLabel: value,
            refresh: () => {
                const v = get();
                value.text = describe(v);
                const w = v === null ? 0 : Math.round(this._trackW * Math.min(1, Math.max(0, v)));
                fill.width = w;
                knob.visible = v !== null;
                knob.set_position(Math.min(this._trackW - k, Math.max(0, w - k / 2)), Math.round((this._trackH - k) / 2));
            },
            adjust: dir => {
                set(dir);
                item.refresh();
            },
        };
        return item;
    }

    _toggle(name, get, flip) {
        const row = new St.BoxLayout({style_class: 'cm5-row'});
        row.add_child(new St.Label({text: name, style_class: 'cm5-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        const w = Math.round(38 * this._s), h = Math.round(22 * this._s), d = Math.round(16 * this._s);
        const pad = Math.round((h - d) / 2);
        const sw = new St.Widget({style_class: 'cm5-switch', width: w, height: h, y_align: Clutter.ActorAlign.CENTER});
        const dot = new St.Widget({style_class: 'cm5-switch-dot', width: d, height: d});
        sw.add_child(dot);
        row.add_child(sw);
        const item = {
            actor: row,
            refresh: () => {
                const on = get();
                if (on)
                    sw.add_style_class_name('cm5-on');
                else
                    sw.remove_style_class_name('cm5-on');
                sw.opacity = on === null ? 110 : 255;
                dot.set_position(on ? w - d - pad : pad, pad);
            },
            activate: () => {
                flip();
                item.refresh();
            },
        };
        return item;
    }

    // A button. With confirmText set, the first A only arms it and a second
    // A within three seconds runs it (for restart and shut down).
    _button(text, run, {danger = false, confirmText = null} = {}) {
        const row = new St.BoxLayout({style_class: danger ? 'cm5-row cm5-danger' : 'cm5-row'});
        const label = new St.Label({
            text, style_class: 'cm5-button-label', x_expand: true,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(label);
        const item = {
            actor: row,
            label, text,
            refresh: () => {},
            activate: () => {
                if (!confirmText) {
                    run();
                    return;
                }
                if (this._confirm?.item === item) {
                    this._cancelConfirm();
                    run();
                    return;
                }
                this._cancelConfirm();
                label.text = confirmText;
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                    if (this._confirm?.id === id)
                        this._confirm.id = 0;
                    this._cancelConfirm();
                    return GLib.SOURCE_REMOVE;
                });
                this._confirm = {item, id};
            },
        };
        return item;
    }

    _cancelConfirm() {
        if (!this._confirm)
            return;
        const {item, id} = this._confirm;
        if (id)
            GLib.source_remove(id);
        item.label.text = item.text;
        this._confirm = null;
    }

    // Several items side by side, sharing the content width equally.
    _gridRow(items) {
        const box = new St.BoxLayout({style_class: 'cm5-grid'});
        const w = Math.floor((this._contentW - this._gap * (items.length - 1)) / items.length);
        for (const it of items) {
            it.actor.width = w;
            box.add_child(it.actor);
        }
        return box;
    }

    // A card of "name ... value" lines; returns the card and its value labels.
    _card(title, names, width = null) {
        const card = new St.BoxLayout({vertical: true, style_class: 'cm5-row', style: 'spacing: 0.35em;'});
        if (width)
            card.width = width;
        if (title)
            card.add_child(new St.Label({text: title.toUpperCase(), style_class: 'cm5-section'}));
        const values = {};
        for (const n of names) {
            const line = new St.BoxLayout({style_class: 'cm5-line'});
            line.add_child(new St.Label({text: n, style_class: 'cm5-label', x_expand: true}));
            const v = new St.Label({text: '–', style_class: 'cm5-value'});
            line.add_child(v);
            card.add_child(line);
            values[n] = v;
        }
        return [card, values];
    }

    _page() {
        return new St.BoxLayout({vertical: true, style_class: 'cm5-page'});
    }

    // ---- tabs -------------------------------------------------------------

    _buildQuick() {
        const box = this._page();
        const brightness = this._slider('display-brightness-symbolic', 'Brightness',
            () => {
                const b = this._brightness?.get_cached_property('Brightness')?.unpack();
                return b === undefined || b < 0 ? null : b / 100;
            },
            dir => {
                const b = this._brightness?.get_cached_property('Brightness')?.unpack();
                if (b === undefined || b < 0)
                    return;
                // Never below 5%: a black screen would hide the menu too.
                const v = Math.max(5, Math.min(100, Math.round((b + 5 * dir) / 5) * 5));
                this._brightness.set_cached_property('Brightness', new GLib.Variant('i', v));
                this._setProperty(this._brightness, 'org.gnome.SettingsDaemon.Power.Screen', 'Brightness',
                    new GLib.Variant('i', v));
            },
            v => (v === null ? (this._docked ? 'TV' : '–') : `${Math.round(v * 100)}%`));

        const volume = this._slider('audio-volume-medium-symbolic', 'Volume',
            () => {
                const sink = this._mixer.get_default_sink();
                if (!sink)
                    return null;
                return sink.is_muted ? 0 : sink.volume / this._mixer.get_vol_max_norm();
            },
            dir => {
                const sink = this._mixer.get_default_sink();
                if (!sink)
                    return;
                const max = this._mixer.get_vol_max_norm();
                const cur = sink.is_muted ? 0 : sink.volume / max;
                const v = Math.max(0, Math.min(1, Math.round((cur + 0.05 * dir) * 20) / 20));
                sink.volume = v * max;
                sink.push_volume();
                if (sink.is_muted && v > 0)
                    sink.change_is_muted(false);
                this._volumeTick();
            },
            v => {
                if (v === null)
                    return '–';
                return `${Math.round(v * 100)}% · ${sinkName(this._mixer.get_default_sink())}`;
            });
        // A on the volume row: the next audio output (speakers, the TV or
        // monitor, Bluetooth headphones ...). Playing sound moves with it.
        volume.activate = () => {
            const sinks = this._mixer.get_sinks();
            if (sinks.length < 2) {
                this._flash('Only one audio output');
                return;
            }
            const cur = this._mixer.get_default_sink();
            const next = sinks[(sinks.findIndex(x => x.get_id() === cur?.get_id()) + 1) % sinks.length];
            this._mixer.set_default_sink(next);
            this._flash(`Audio: ${sinkName(next)}`);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                this._refresh();
                return GLib.SOURCE_REMOVE;
            });
        };

        const wifi = this._toggle('Wi-Fi', () => this._wifi, () => {
            if (this._wifi === null)
                return;
            this._wifi = !this._wifi;
            spawn(['nmcli', 'radio', 'wifi', this._wifi ? 'on' : 'off']);
        });

        const bluetooth = this._toggle('Bluetooth',
            () => {
                const off = this._rfkill?.get_cached_property('BluetoothAirplaneMode')?.unpack();
                return off === undefined ? null : !off;
            },
            () => {
                const off = this._rfkill?.get_cached_property('BluetoothAirplaneMode')?.unpack();
                if (off === undefined)
                    return;
                this._rfkill.set_cached_property('BluetoothAirplaneMode', new GLib.Variant('b', !off));
                this._setProperty(this._rfkill, 'org.gnome.SettingsDaemon.Rfkill', 'BluetoothAirplaneMode',
                    new GLib.Variant('b', !off));
            });

        const gyro = this._toggle('Gyro', () => this._gyro, () => {
            if (this._gyro === null)
                return;
            this._gyro = !this._gyro;
            this.perf.helper(['gyro', this._gyro ? 'on' : 'off'], () => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                    this._readGyro();
                    return GLib.SOURCE_REMOVE;
                });
            });
        });

        const profile = this._profileRow();
        const overlay = this._choice('Game overlay', MANGOHUD_PRESETS,
            () => mangohudPreset(), id => setMangohudPreset(id));
        const quit = this._button('Quit game', () => this._quitGame(), {danger: true});
        const shot = this._button('Screenshot', () => this._screenshot());
        const keyboard = this._button('Keyboard', () => this._openKeyboard());

        box.add_child(brightness.actor);
        box.add_child(volume.actor);
        box.add_child(profile.actor);
        box.add_child(this._gridRow([gyro, wifi]));
        box.add_child(this._gridRow([bluetooth, overlay]));
        box.add_child(this._gridRow([shot, keyboard, quit]));
        const items = [brightness, volume, profile, gyro, wifi, bluetooth, overlay, shot, keyboard, quit];
        return {box, rows: [[brightness], [volume], [profile], [gyro, wifi], [bluetooth, overlay], [shot, keyboard, quit]],
            refresh: () => items.forEach(i => i.refresh())};
    }

    // Battery / Balanced / Max / Max+ picker: left and right switch profile at
    // once. Max+ can only be picked while docked.
    _profileRow() {
        const row = new St.BoxLayout({vertical: true, style_class: 'cm5-row'});
        const head = new St.BoxLayout();
        head.add_child(new St.Label({text: 'Performance profile', style_class: 'cm5-label', x_expand: true}));
        const value = new St.Label({style_class: 'cm5-value'});
        head.add_child(value);
        const segs = new St.BoxLayout({style: 'spacing: 0.4em;'});
        const segW = Math.floor((this._trackW - 3 * Math.round(0.4 * this._fs)) / 4);
        const labels = PROFILE_NAMES.map(n => {
            const l = new St.Label({text: n, style_class: 'cm5-seg', width: segW});
            segs.add_child(l);
            return l;
        });
        row.add_child(head);
        row.add_child(segs);
        const allowed = () => PROFILE_NAMES.filter(n => n !== 'Max+' || boostAllowed());
        const item = {
            actor: row,
            refresh: () => {
                const cur = this.perf.profile;
                const boost = boostAllowed();
                value.text = cur === 'Max+' && !boost ? `Max+ (off below ${BOOST_MIN_BATTERY}%)` : cur ?? 'Not set';
                labels.forEach((l, i) => {
                    const name = PROFILE_NAMES[i];
                    l.style_class = name === cur ? 'cm5-seg cm5-seg-on'
                        : name === 'Max+' && !boost ? 'cm5-seg cm5-seg-off' : 'cm5-seg';
                });
            },
            adjust: dir => {
                const list = allowed();
                let i = list.indexOf(this.perf.profile);
                if (i < 0)
                    i = dir > 0 ? -1 : list.length;
                const next = list[Math.max(0, Math.min(list.length - 1, i + dir))];
                if (next === this.perf.profile)
                    return;
                this.perf.applyProfile(next, () => this._refresh());
                item.refresh();
            },
        };
        return item;
    }

    // ---- the running game ------------------------------------------------

    _pollGame() {
        let game = null;
        const text = readText(GAME_FILE);
        if (text) {
            try {
                game = JSON.parse(text);
            } catch (e) {
                game = null;
            }
        }
        if (game?.dual)
            this._placeDual();
        if ((game?.key ?? null) === (this._game?.key ?? null)) {
            if (game) {
                const temps = this.sampler.data.temp;
                this.history.tick(temps[temps.length - 1] ?? null, Sampler.power(), !chargerOnline());
            }
            return;
        }
        if (this._game)
            this._gameEnded();
        this._game = game;
        if (game)
            this._gameStarted();
        if (this._open)
            this._showTab(this._tab);
    }

    // Dual-screen mode: Azahar's two windows, fullscreen, the first (the main
    // window, top screen) on the TV and the second (bottom screen) on the
    // handheld screen. cm5-displays makes the TV the primary monitor. Checked
    // every second, so a window that opens late or leaves full screen is put
    // back; nothing is done while both are already in place.
    _placeDual() {
        const monitors = Main.layoutManager.monitors;
        const tv = Main.layoutManager.primaryIndex;
        const hand = monitors.findIndex((m, i) => i !== tv);
        if (monitors.length < 2 || hand < 0)
            return;
        const wins = global.display.list_all_windows()
            .filter(w => w.get_window_type() === Meta.WindowType.NORMAL &&
                readText(`/proc/${w.get_pid()}/comm`) === 'azahar')
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        if (wins.length < 2)
            return;
        // At most a few tries per window, so a window GNOME will not move is
        // not pushed (and focus not taken) every second for the whole game.
        this._dualTries ??= new Map();
        const place = (w, index) => {
            if (w.get_monitor() === index && w.is_fullscreen())
                return false;
            const seq = w.get_stable_sequence();
            const tries = this._dualTries.get(seq) ?? 0;
            if (tries >= 5)
                return false;
            this._dualTries.set(seq, tries + 1);
            if (w.is_fullscreen())
                w.unmake_fullscreen();
            w.move_to_monitor(index);
            w.make_fullscreen();
            return true;
        };
        const movedTop = place(wins[0], tv);
        const movedBottom = place(wins[1], hand);
        // Keyboard focus (hotkeys from the menu) stays on the main window.
        if (movedTop || movedBottom)
            Main.activateWindow(wins[0]);
    }

    _gameStarted() {
        this.history.start(this._game.key);
        this._presetBefore = mangohudPreset();
        this._gameApplied = {};
        this._applyGameMode();
        const s = this.games.get(this._game.key);
        const parts = [s.profile && `${s.profile} profile`, s.scale && `${scaleLabel(this._game.emulator, s.scale)} resolution`]
            .filter(Boolean);
        if (parts.length)
            this.toasts.show(`${this._game.title ?? 'Game'}: ${parts.join(' · ')}`, 'input-gaming-symbolic');
    }

    // "Docked · Max+ profile" (the running game's setting for the mode, else
    // the global profile).
    _modeSummary(docked) {
        const s = this._game ? this.games.get(this._game.key) : {};
        const profile = s.profile || this.perf.profile;
        const extra = this._game && s.scale ? ` · ${scaleLabel(this._game.emulator, s.scale)} from the next start` : '';
        return `${docked ? 'Docked' : 'Handheld'}${profile ? ` · ${profile}` : ''}${extra}`;
    }

    // The running game's profile and overlay for the current mode (docked or
    // handheld); a mode without its own falls back to the global ones.
    _applyGameMode(done = null) {
        if (!this._game) {
            done?.();
            return;
        }
        const s = this.games.get(this._game.key);
        const was = this._gameApplied ?? {};
        if (PROFILES[s.profile])
            this.perf.applyProfileOnly(s.profile, () => done?.());
        else if (was.profile)
            this.perf.restore(() => done?.());
        else
            done?.();
        if (s.overlay)
            setMangohudPreset(s.overlay);
        else if (was.overlay && this._presetBefore)
            setMangohudPreset(this._presetBefore);
        if (s.cores !== was.cores) {
            const [big, little] = (s.cores || '4+4').split('+');
            this.perf.helper(['cores', `big=${big}`, `little=${little}`]);
        }
        this._gameApplied = {profile: s.profile, overlay: s.overlay, cores: s.cores};
    }

    _gameEnded() {
        this._dualTries = null;
        this.history.end();
        const was = this._gameApplied ?? {};
        if (was.cores)
            this.perf.helper(['cores', 'big=4', 'little=4']);
        if (was.profile)
            this.perf.restore();
        if (was.overlay && this._presetBefore)
            setMangohudPreset(this._presetBefore);
        this._gameApplied = null;
    }

    _buildGame() {
        const box = this._page();
        // The game's logo from ES-DE (or its cover), shown above the title.
        const artH = Math.round(64 * this._s);
        const art = new St.Widget({width: this._contentW, height: artH, style_class: 'cm5-art'});
        box.add_child(art);
        let artPath = null;
        const title = new St.Label({style_class: 'cm5-time', style: 'font-size: 1.5em;', width: this._contentW});
        title.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
        const sub = new St.Label({style_class: 'cm5-note'});
        const played = new St.Label({style_class: 'cm5-note'});
        box.add_child(title);
        box.add_child(sub);
        box.add_child(played);

        const key = () => this._game?.key;
        const cur = field => this.games.get(key())[field] ?? '';

        const profile = this._choice('Performance profile for this game',
            [['', 'Same as now (global)'], ...PROFILE_NAMES.map(n => [n, n])],
            () => cur('profile'),
            v => {
                this.games.set(key(), 'profile', v);
                this._applyGameMode(() => this._refresh());
            });
        const overlay = this._choice('Game overlay for this game',
            [['', 'Same as now (global)'], ...MANGOHUD_PRESETS],
            () => cur('overlay'),
            v => {
                this.games.set(key(), 'overlay', v);
                this._applyGameMode();
            });
        const scale = this._choice('Resolution (applies next time the game starts)',
            () => {
                const s = SCALES[this._game?.emulator];
                // Eden's default is whatever eden-es.sh sets for the game
                // (MK8 0.69×, for example), not Eden's own setting.
                const def = {eden: 'eden-es.sh default', ryujinx: 'Start script default'}[this._game?.emulator] ?? 'Emulator default';
                return s ? [['', def], ...s] : [];
            },
            () => cur('scale'),
            v => this.games.set(key(), 'scale', v));

        // Close the menu, then press the emulator's own key. The panel slides
        // away first; the game keeps keyboard focus throughout.
        const pressAfterClose = combo => {
            this.close();
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANIM_MS + 100, () => {
                pressKey(combo);
                return GLib.SOURCE_REMOVE;
            });
        };
        // Live screen actions, one button set per emulator.
        const actionRows = {};
        for (const [emu, list] of Object.entries(SCREEN_ACTIONS)) {
            const items = list.map(([label, combo]) => this._button(label, () => pressAfterClose(combo)));
            actionRows[emu] = {items, box: this._gridRow(items)};
        }
        // Save / load state. Loading asks for a second A: it throws away
        // everything since the last save.
        const stateRows = {};
        for (const [emu, k] of Object.entries(STATE_KEYS)) {
            const items = [
                this._button('Save state', () => {
                    pressAfterClose(k.save);
                    this.toasts.show('Saving state', 'document-save-symbolic');
                }),
                this._button('Load state', () => {
                    pressAfterClose(k.load);
                    this.toasts.show('Loading state', 'document-open-symbolic');
                }, {confirmText: 'A again to load'}),
            ];
            stateRows[emu] = {items, box: this._gridRow(items)};
        }
        // Restart: cm5-launch ends the game and starts it again with the
        // settings saved now ("next start" ones included); ES-DE keeps waiting.
        const restartGame = this._button('Restart game', () => {
            const pid = this._game?.pid;
            if (!pid)
                return;
            this.close();
            spawn(['kill', '-USR1', `${pid}`]);
            this.toasts.show(`Restarting ${this._game.title ?? 'the game'}`, 'view-refresh-symbolic');
        }, {confirmText: 'A again · unsaved progress is lost'});
        const mds = (name, list, field) => this._choice(name, list, () => cur(field),
            v => this.games.set(key(), field, v));
        const mLayout = mds('Layout (next start)', MELONDS_LAYOUTS, 'layout');
        const mRotation = mds('Rotation (next start)', MELONDS_ROTATIONS, 'rotation');
        const mSizing = mds('Screen sizes (next start)', MELONDS_SIZING, 'sizing');
        const mRenderer = mds('Renderer (next start; resolution needs OpenGL)', MELONDS_RENDERERS, 'renderer');
        const mGrid = this._gridRow([mLayout, mRotation]);
        const aLayout = mds('Screen layout (next start)', AZAHAR_LAYOUTS, 'layout');
        const aDual = mds('Screens when docked (next start)', AZAHAR_SCREENS, 'dual');
        const renderer = this._choice('Renderer (next start)', AETHER_RENDERERS, () => cur('renderer'),
            v => this.games.set(key(), 'renderer', v));
        const eFilter = mds('Upscaling filter (next start)', EDEN_FILTERS, 'filter');
        const eSharp = mds('FSR sharpness', EDEN_SHARPNESS, 'sharpness');
        const eCap = mds('FSR/SGSR output height', EDEN_SR_CAPS, 'srcap');
        const eGrid = this._gridRow([eSharp, eCap]);
        const pin = mds('Run on (next start)', PIN, 'pin');
        // Fewer cores for light games: changes at once, and every start.
        const cores = this._choice('CPU cores (fewer save power in light games)', CORES, () => cur('cores'),
            v => {
                this.games.set(key(), 'cores', v);
                this._applyGameMode();
            });

        for (const r of Object.values(stateRows))
            box.add_child(r.box);
        box.add_child(restartGame.actor);
        box.add_child(profile.actor);
        box.add_child(overlay.actor);
        box.add_child(scale.actor);
        box.add_child(cores.actor);
        box.add_child(pin.actor);
        box.add_child(eFilter.actor);
        box.add_child(eGrid);
        box.add_child(renderer.actor);
        const screensTitle = new St.Label({text: 'SCREENS NOW', style_class: 'cm5-section'});
        box.add_child(screensTitle);
        for (const r of Object.values(actionRows))
            box.add_child(r.box);
        box.add_child(aDual.actor);
        box.add_child(aLayout.actor);
        box.add_child(mRenderer.actor);
        box.add_child(mGrid);
        box.add_child(mSizing.actor);
        const note = new St.Label({style_class: 'cm5-note', width: this._contentW});
        note.clutter_text.line_wrap = true;
        box.add_child(note);

        return {
            box,
            get rows() {
                return this._rows();
            },
            _rows: () => {
                if (!this._game)
                    return [];
                const emu = this._game.emulator;
                const rows = stateRows[emu] ? [stateRows[emu].items] : [];
                rows.push([restartGame]);
                rows.push(...(SCALES[emu] ? [[profile], [overlay], [scale]] : [[profile], [overlay]]), [cores]);
                if (emu === 'eden')
                    rows.push([eFilter], [eSharp, eCap]);
                else
                    rows.push([pin]);
                if (actionRows[emu])
                    rows.push(actionRows[emu].items);
                if (emu === 'melonds')
                    rows.push([mRenderer], [mLayout, mRotation], [mSizing]);
                if (emu === 'aethersx2')
                    rows.push([renderer]);
                if (emu === 'azahar')
                    rows.push([aDual], [aLayout]);
                return rows;
            },
            refresh: () => {
                const g = this._game;
                title.text = g ? g.title : 'No game running';
                const found = g ? gameArt(g.key) : null;
                art.visible = !!found;
                if (found && found.path !== artPath) {
                    artPath = found.path;
                    // Logos are shown whole (centred); covers and screenshots
                    // fill the strip, cropped.
                    const fit = found.type === 'marquees' ? 'contain' : 'cover';
                    art.style = `background-image: url("file://${encodeURI(found.path)}"); background-size: ${fit};`;
                }
                played.text = g ? this.history.describe(g.key) : '';
                played.visible = !!played.text;
                sub.text = g
                    ? `${SYSTEM_NAMES[g.system] ?? g.system}${g.emulator ? ` · ${g.emulator}` : ''} · ${this._docked ? 'docked' : 'handheld'} settings`
                    : 'Start a game from ES-DE to save settings for it.';
                profile.actor.visible = overlay.actor.visible = cores.actor.visible = !!g;
                eFilter.actor.visible = eGrid.visible = g?.emulator === 'eden';
                restartGame.actor.visible = !!g?.pid;
                pin.actor.visible = !!g && g.emulator !== 'eden';
                scale.actor.visible = !!(g && SCALES[g.emulator]);
                const emu = g?.emulator;
                for (const [e, r] of Object.entries(stateRows))
                    r.box.visible = e === emu;
                screensTitle.visible = !!actionRows[emu];
                for (const [e, r] of Object.entries(actionRows))
                    r.box.visible = e === emu;
                mGrid.visible = mSizing.actor.visible = mRenderer.actor.visible = emu === 'melonds';
                renderer.actor.visible = emu === 'aethersx2';
                aLayout.actor.visible = aDual.actor.visible = emu === 'azahar';
                note.visible = !!g;
                note.text = !g ? ''
                    : g.dual ? 'Dual screen: top on the TV, bottom on the handheld. The layout stays like this until the game is closed.'
                        : `Saved for ${this._docked ? 'docked' : 'handheld'} play only, and applied every time this game starts from ES-DE that way.`;
                [profile, overlay, scale, cores, pin, eFilter, eSharp, eCap, mLayout, mRotation, mSizing, mRenderer, renderer, aLayout, aDual].forEach(i => i.refresh());
            },
        };
    }

    _buildPerformance() {
        const box = this._page();
        const profile = this._profileRow();

        // A limit slider steps through the hardware's own frequencies.
        const limit = (iconName, name, list, key, unit) => this._slider(iconName, name,
            () => {
                const l = list();
                const cur = this.perf.current()[key];
                if (!l.length || cur === null)
                    return null;
                const i = l.indexOf(atOrBelow(l, cur));
                return l.length > 1 ? i / (l.length - 1) : 1;
            },
            dir => {
                const l = list();
                const cur = this.perf.current()[key];
                if (!l.length || cur === null)
                    return;
                const i = Math.max(0, Math.min(l.length - 1, l.indexOf(atOrBelow(l, cur)) + dir));
                if (l[i] !== cur)
                    this.perf.applyCustom({[key]: l[i]}, () => this._refresh());
            },
            () => {
                const cur = this.perf.current()[key];
                const l = list();
                return cur === null ? '–' : ghz(l.length ? atOrBelow(l, cur) : cur, unit);
            });
        const gpu = limit('video-display-symbolic', 'GPU limit', () => this.perf.gpuFreqs(), 'gpu', 'hz');
        // The top entries are voltage levels: name them by mode and voltage.
        let volts = {};
        try {
            volts = JSON.parse(readText(GPU_VOLTS) ?? '{}');
        } catch (e) {
            volts = {};
        }
        const gpuDescribe = () => {
            const cur = this.perf.current().gpu;
            const l = this.perf.gpuFreqs();
            const f = l.length && cur !== null ? atOrBelow(l, cur) : cur;
            const uv = volts[String(f)];
            if (!uv)
                return ghz(f, 'hz');
            const mode = f >= GPU_CAP_DOCKED ? 'Boost' : 'Normal';
            return `${mode} max · ${(uv / 1e6).toFixed(3)} V`;
        };
        const gpuRefresh = gpu.refresh;
        gpu.refresh = () => {
            gpuRefresh();
            gpu.valueLabel.text = gpuDescribe();
        };
        const big = limit('computer-symbolic', 'CPU big cores (A76)', () => this.perf.cpuFreqs('big'), 'big');
        const little = limit('computer-symbolic', 'CPU small cores (A55)', () => this.perf.cpuFreqs('little'), 'little');

        const cpugov = this._selector('CPU governor', CPU_GOVERNORS,
            () => this.perf.current().cpugov,
            g => this.perf.applyCustom({cpugov: g}, () => this._refresh()),
            `${CPUFREQ}/policy4/scaling_available_governors`);
        const gpugov = this._selector('GPU governor', GPU_GOVERNORS,
            () => this.perf.current().gpugov,
            g => this.perf.applyCustom({gpugov: g}, () => this._refresh()),
            `${GPU}/available_governors`);

        const [now, v] = this._card(null, ['GPU running at', 'CPU big cores at', 'SoC temperature']);

        box.add_child(profile.actor);
        box.add_child(gpu.actor);
        box.add_child(big.actor);
        box.add_child(little.actor);
        box.add_child(this._gridRow([cpugov, gpugov]));
        box.add_child(now);

        const zone = listDir('/sys/class/thermal').find(z => readText(`/sys/class/thermal/${z}/type`) === 'soc-thermal');
        const reg = listDir('/sys/class/regulator').find(r => readText(`/sys/class/regulator/${r}/name`) === 'vdd_gpu_s0');
        const items = [profile, gpu, big, little, cpugov, gpugov];
        return {
            box, rows: [[profile], [gpu], [big], [little], [cpugov, gpugov]],
            refresh: () => {
                items.forEach(i => i.refresh());
                const g = readInt(`${GPU}/cur_freq`);
                const b = readInt(`${CPUFREQ}/policy4/scaling_cur_freq`);
                const uv = reg ? readInt(`/sys/class/regulator/${reg}/microvolts`) : null;
                v['GPU running at'].text = `${ghz(g, 'hz')}${uv ? ` · ${(uv / 1e6).toFixed(3)} V` : ''}`;
                v['CPU big cores at'].text = ghz(b);
                const t = zone ? readInt(`/sys/class/thermal/${zone}/temp`) : null;
                v['SoC temperature'].text = t === null ? '–' : `${Math.round(t / 1000)}°C`;
            },
        };
    }

    // Left and right cycle through the options the kernel offers.
    // Left and right step through fixed [id, label] options.
    _choice(name, options, get, set) {
        const row = new St.BoxLayout({vertical: true, style_class: 'cm5-row', style: 'spacing: 0.15em;'});
        row.add_child(new St.Label({text: name, style_class: 'cm5-section'}));
        const value = new St.Label({style_class: 'cm5-value'});
        row.add_child(value);
        const opts = () => (typeof options === 'function' ? options() : options);
        const label = id => opts().find(o => o[0] === id)?.[1] ?? '–';
        const item = {
            actor: row,
            refresh: () => (value.text = `‹ ${label(get())} ›`),
            // In a two-column row left and right move between the columns,
            // so A steps to the next option.
            activate: () => item.adjust(1),
            adjust: dir => {
                const list = opts();
                if (!list.length)
                    return;
                const i = list.findIndex(o => o[0] === get());
                const next = list[(Math.max(0, i) + dir + list.length) % list.length][0];
                set(next);
                value.text = `‹ ${label(next)} ›`;
            },
        };
        return item;
    }

    _selector(name, preferred, get, set, availablePath) {
        const row = new St.BoxLayout({vertical: true, style_class: 'cm5-row', style: 'spacing: 0.3em;'});
        row.add_child(new St.Label({text: name, style_class: 'cm5-section'}));
        const value = new St.Label({style_class: 'cm5-value'});
        row.add_child(value);
        const options = () => {
            const avail = (readText(availablePath) ?? '').split(/\s+/);
            return preferred.filter(g => avail.includes(g));
        };
        const item = {
            actor: row,
            refresh: () => (value.text = `‹ ${get() ?? '–'} ›`),
            activate: () => item.adjust(1),
            adjust: dir => {
                const list = options();
                if (!list.length)
                    return;
                const i = list.indexOf(get());
                const next = list[(i + dir + list.length) % list.length];
                set(next);
                value.text = `‹ ${next} ›`;
            },
        };
        return item;
    }

    _buildStats() {
        const box = this._page();
        const half = Math.floor((this._contentW - this._gap) / 2);
        const [load, L] = this._card('Load', ['GPU', 'CPU big (A76)', 'CPU small (A55)', 'Fan']);
        // The pwm-fan driver's hwmon: pwm1 is the duty (0-255), fan1_input
        // the speed counted from the tach on GPIO4_B3 (fan-tach overlay).
        const fanDir = listDir('/sys/class/hwmon').map(h => `/sys/class/hwmon/${h}`)
            .find(d => readText(`${d}/name`) === 'pwmfan') ?? null;
        const [temp, T] = this._card('Temperature', ['CPU big', 'CPU small', 'GPU', 'Battery'], half);
        const [bat, B] = this._card('Battery', ['Charge', 'Power', 'Time left', 'Health', 'Cycles'], half);
        // The fuel gauge's cycle count: Maxim gauges (max17042 driver) count
        // in hundredths of a cycle.
        const gaugeDriver = (() => {
            try {
                return GLib.path_get_basename(GLib.file_read_link(`${BATTERY}/device/driver`));
            } catch (e) {
                return '';
            }
        })();
        const [mem, M] = this._card('Memory', ['RAM used', 'Swap', 'Clock'], half);
        const [disk, D] = this._card('Storage free', ['Internal', 'SD card'], half);
        box.add_child(load);
        const g1 = new St.BoxLayout({style_class: 'cm5-grid'});
        g1.add_child(temp);
        g1.add_child(bat);
        const g2 = new St.BoxLayout({style_class: 'cm5-grid'});
        g2.add_child(mem);
        g2.add_child(disk);
        box.add_child(g1);
        box.add_child(g2);

        const zones = {};
        for (const z of listDir('/sys/class/thermal').filter(n => n.startsWith('thermal_zone')))
            zones[readText(`/sys/class/thermal/${z}/type`)] = `/sys/class/thermal/${z}/temp`;
        const temp1 = (...types) => {
            const t = types.map(n => (zones[n] ? readInt(zones[n]) : null)).filter(x => x !== null);
            return t.length ? `${Math.round(Math.max(...t) / 1000)}°C` : '–';
        };

        return {
            box, rows: [],
            refresh: () => {
                const gpuLoad = readText(`${GPU}/load`);
                const gpuPct = gpuLoad ? parseInt(gpuLoad, 10) : NaN;
                L['GPU'].text = `${Number.isNaN(gpuPct) ? '–' : `${gpuPct}%`} · ${ghz(readInt(`${GPU}/cur_freq`), 'hz')}`;
                const cpu = this._cpuLoad();
                L['CPU big (A76)'].text = `${cpu.big}% · ${ghz(readInt(`${CPUFREQ}/policy4/scaling_cur_freq`))}`;
                L['CPU small (A55)'].text = `${cpu.small}% · ${ghz(readInt(`${CPUFREQ}/policy0/scaling_cur_freq`))}`;
                const duty = fanDir ? readInt(`${fanDir}/pwm1`) : null;
                const rpm = fanDir ? readInt(`${fanDir}/fan1_input`) : null;
                L['Fan'].text = duty === null ? '–'
                    : `${rpm === null ? '' : `${rpm} rpm · `}${Math.round(duty / 2.55)}%`;

                T['CPU big'].text = temp1('bigcore0-thermal', 'bigcore1-thermal');
                T['CPU small'].text = temp1('littlecore-thermal');
                T['GPU'].text = temp1('gpu-thermal');
                T['Battery'].text = temp1('battery');

                const cap = readInt(`${BATTERY}/capacity`);
                const uv = readInt(`${BATTERY}/voltage_now`);
                const ua = readInt(`${BATTERY}/current_now`);
                // The battery card is half the panel wide: values stay short.
                const status = readText(`${BATTERY}/status`);
                B['Charge'].text = cap === null ? '–' : `${cap}%${status === 'Charging' ? ' ⚡' : status === 'Full' ? ' full' : ''}`;
                B['Power'].text = uv === null || ua === null ? '–' : `${(uv * Math.abs(ua) / 1e12).toFixed(1)} W`;
                const full = readInt(`${BATTERY}/charge_full`), design = readInt(`${BATTERY}/charge_full_design`);
                // What the battery holds when full now, against what it
                // held new (the fuel gauge's design capacity).
                B['Health'].text = full && design ? `${Math.round(100 * full / design)}% · ${(full / 1e6).toFixed(2)}Ah` : '–';
                const cycles = readInt(`${BATTERY}/cycle_count`);
                B['Cycles'].text = cycles === null ? '–'
                    : /max17/.test(gaugeDriver) || cycles > 2000 ? `${(cycles / 100).toFixed(0)}` : `${cycles}`;
                // The gauge's own estimates, averaged over its window, so they
                // do not jump with every frame the way the current does.
                const toEmpty = readInt(`${BATTERY}/time_to_empty_now`) ?? readInt(`${BATTERY}/time_to_empty_avg`);
                const toFull = readInt(`${BATTERY}/time_to_full_now`) ?? readInt(`${BATTERY}/time_to_full_avg`);
                B['Time left'].text = status === 'Charging' ? (toFull ? `⚡ ${shortDuration(toFull)}` : '⚡')
                    : status === 'Full' ? '–' : toEmpty ? shortDuration(toEmpty) : '–';

                const mi = {};
                for (const line of (readText('/proc/meminfo') ?? '').split('\n')) {
                    const m = line.match(/^(\w+):\s+(\d+)/);
                    if (m)
                        mi[m[1]] = parseInt(m[2], 10) * 1024;
                }
                M['RAM used'].text = mi.MemTotal ? `${gb(mi.MemTotal - mi.MemAvailable)} / ${gb(mi.MemTotal)}` : '–';
                M['Swap'].text = mi.SwapTotal ? gb(mi.SwapTotal - mi.SwapFree) : 'none';
                const dmc = readInt(`${DMC}/cur_freq`);
                M['Clock'].text = dmc ? `${Math.round(dmc / 1e6)} MHz` : '–';

                D['Internal'].text = this._free('/');
                D['SD card'].text = GLib.file_test(SD_CARD, GLib.FileTest.IS_DIR) ? this._free(SD_CARD) : 'not in';
            },
        };
    }

    // The last 10 minutes of temperature, battery power, GPU clock and fan
    // speed (Sampler), one chart each with its latest value and range.
    _buildCharts() {
        const box = this._page();
        const h = Math.round(46 * this._s);
        const charts = CHARTS.map(([k, name, unit, colour]) => {
            const card = new St.BoxLayout({vertical: true, style_class: 'cm5-row', style: 'spacing: 0.3em;'});
            const head = new St.BoxLayout({style_class: 'cm5-line'});
            head.add_child(new St.Label({text: name.toUpperCase(), style_class: 'cm5-section', x_expand: true}));
            const range = new St.Label({style_class: 'cm5-note', y_align: Clutter.ActorAlign.CENTER});
            head.add_child(range);
            const now = new St.Label({style_class: 'cm5-value', style: 'margin-left: 0.8em;', y_align: Clutter.ActorAlign.CENTER});
            head.add_child(now);
            card.add_child(head);
            const area = new St.DrawingArea({width: this._contentW - Math.round(2 * this._fs), height: h});
            area.connect('repaint', a => {
                try {
                    drawChart(a, this.sampler.data[k], colour);
                } catch (e) {
                    console.warn(`cm5-menu: chart ${k}: ${e.message}`);
                }
            });
            card.add_child(area);
            box.add_child(card);
            const fmt = v => (v === null || v === undefined ? '–'
                : unit === 'W' ? `${v.toFixed(1)} ${unit}` : `${Math.round(v)} ${unit}`);
            return {k, area, range, now, fmt};
        });
        box.add_child(new St.Label({text: `Last 10 minutes, a reading every ${SAMPLE_S} s.`, style_class: 'cm5-note'}));
        return {
            box, rows: [],
            refresh: () => {
                for (const c of charts) {
                    const vals = this.sampler.data[c.k].filter(v => v !== null);
                    c.now.text = c.fmt(vals[vals.length - 1]);
                    c.range.text = vals.length > 1 ? `${c.fmt(Math.min(...vals))} – ${c.fmt(Math.max(...vals))}` : '';
                    c.area.queue_repaint();
                }
            },
        };
    }

    _free(path) {
        try {
            const info = Gio.File.new_for_path(path).query_filesystem_info('filesystem::size,filesystem::free', null);
            return gb(info.get_attribute_uint64('filesystem::free'));
        } catch (e) {
            return '–';
        }
    }

    // Busy share of each cluster since the last refresh, from /proc/stat.
    // cpu0-3 are the A55 cores, cpu4-7 the A76 cores.
    _cpuLoad() {
        const now = {};
        for (const line of (readText('/proc/stat') ?? '').split('\n')) {
            const m = line.match(/^cpu(\d+)\s+(.*)$/);
            if (!m)
                continue;
            const f = m[2].split(/\s+/).map(Number);
            const total = f.slice(0, 8).reduce((a, b) => a + b, 0);
            now[m[1]] = {total, idle: f[3] + f[4]};
        }
        const prev = this._cpuPrev;
        this._cpuPrev = now;
        const pct = cpus => {
            if (!prev)
                return 0;
            let busy = 0, total = 0;
            for (const c of cpus) {
                if (!now[c] || !prev[c])
                    continue;
                const dt = now[c].total - prev[c].total;
                total += dt;
                busy += dt - (now[c].idle - prev[c].idle);
            }
            return total > 0 ? Math.round(100 * busy / total) : 0;
        };
        return {small: pct([0, 1, 2, 3]), big: pct([4, 5, 6, 7])};
    }

    _buildSystem() {
        const box = this._page();
        box.add_child(new St.Label({text: 'CONTROLLERS', style_class: 'cm5-section'}));
        const [pads, P] = this._card(null, ['P1', 'P2', 'P3', 'P4']);
        box.add_child(pads);

        // Paired Bluetooth devices: A connects or disconnects one.
        box.add_child(new St.Label({text: 'BLUETOOTH DEVICES', style_class: 'cm5-section'}));
        // Two per row (four at most), so the tab still fits the handheld's
        // screen; a dot marks the connected ones.
        const btItems = [0, 1, 2, 3].map(i => {
            const item = this._button('', () => this._btToggle(i));
            item.label.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
            item.actor.visible = false;
            return item;
        });
        const btRows = [this._gridRow(btItems.slice(0, 2)), this._gridRow(btItems.slice(2, 4))];
        btRows.forEach(r => box.add_child(r));
        const btNone = new St.Label({style_class: 'cm5-note', text: 'No paired devices (or Bluetooth is off).'});
        box.add_child(btNone);

        box.add_child(new St.Label({text: 'POWER', style_class: 'cm5-section'}));
        const sleep = this._button('Sleep', () => {
            this.close();
            spawn(['systemctl', 'suspend']);
        });
        const restart = this._button('Restart', () => spawn(['systemctl', 'reboot']), {confirmText: 'Press A again'});
        const off = this._button('Shut down', () => spawn(['systemctl', 'poweroff']),
            {danger: true, confirmText: 'Press A again'});
        box.add_child(this._gridRow([sleep, restart, off]));

        // About, on one line.
        const os = (readText('/etc/os-release') ?? '').match(/^PRETTY_NAME="?([^"\n]*)/m);
        const about = new St.Label({style_class: 'cm5-note', width: this._contentW,
            text: `Retro Lite CM5 · RK3588 · Mali-G610 · ${os ? os[1] : 'Linux'} · ${readText('/proc/sys/kernel/osrelease') ?? ''}`});
        about.clutter_text.line_wrap = true;
        box.add_child(about);

        const page = {
            box,
            get rows() {
                const pairs = [btItems.slice(0, 2), btItems.slice(2, 4)]
                    .map(pair => pair.filter(it => it.actor.visible)).filter(pair => pair.length);
                return [...pairs, [sleep, restart, off]];
            },
            refresh: () => {
                const names = this._controllers();
                ['P1', 'P2', 'P3', 'P4'].forEach((p, i) => (P[p].text = names[i] ?? '–'));
                btItems.forEach((it, i) => {
                    const d = this._bt[i];
                    it.actor.visible = !!d;
                    if (d) {
                        it.text = `${d.busy ? '… ' : d.connected ? '● ' : ''}${d.name}`;
                        if (this._confirm?.item !== it)
                            it.label.text = it.text;
                    }
                });
                btNone.visible = !this._bt.length;
                btRows[0].visible = !!this._bt.length;
                btRows[1].visible = this._bt.length > 2;
            },
        };
        this._readBluetooth();
        return page;
    }

    // Paired devices and which are connected, from bluetoothctl.
    _readBluetooth() {
        spawnRead(['bluetoothctl', 'devices', 'Paired'], paired => {
            spawnRead(['bluetoothctl', 'devices', 'Connected'], connected => {
                const parse = out => out.split('\n').map(l => l.match(/^Device ([0-9A-F:]{17}) (.*)$/i)).filter(Boolean);
                const on = new Set(parse(connected).map(m => m[1]));
                const busy = new Set(this._bt.filter(d => d.busy).map(d => d.mac));
                this._bt = parse(paired).slice(0, 4).map(m => ({mac: m[1], name: m[2], connected: on.has(m[1]),
                    busy: busy.has(m[1])}));
                if (this._open && this._tab === TABS.indexOf('System')) {
                    this._pages[this._tab].refresh();
                    this._applyFocus();
                }
            });
        });
    }

    _btToggle(i) {
        const d = this._bt[i];
        if (!d || d.busy)
            return;
        d.busy = true;
        this._pages[this._tab].refresh();
        const verb = d.connected ? 'disconnect' : 'connect';
        spawnRead(['timeout', '20', 'bluetoothctl', verb, d.mac], out => {
            d.busy = false;
            const ok = /successful|Successful/.test(out);
            this.toasts.show(ok ? `${d.name} ${verb === 'connect' ? 'connected' : 'disconnected'}`
                : `Could not ${verb} ${d.name}`, 'bluetooth-active-symbolic', ok ? 'info' : 'warn');
            this._readBluetooth();
        });
    }

    // Gamepads in the order they connected (input numbers only go up).
    _controllers() {
        const found = [];
        for (const dev of listDir('/sys/class/input')) {
            const m = dev.match(/^input(\d+)$/);
            if (!m)
                continue;
            const path = `/sys/class/input/${dev}`;
            if (!listDir(path).some(n => n.startsWith('js')))
                continue;
            const name = readText(`${path}/name`) ?? '';
            if (/IMU|Motion/.test(name))
                continue;
            found.push([parseInt(m[1], 10), name.replace(/ \(P\d\)$/, '')]);
        }
        return found.sort((a, b) => a[0] - b[0]).map(f => f[1]);
    }

    // ---- actions ------------------------------------------------------

    // The process group cm5-launch started for the running game (the
    // emulator and anything its start script runs beside it), or null.
    _gameGroup() {
        const launcher = this._game?.pid;
        if (!launcher)
            return null;
        for (const pid of listDir('/proc')) {
            if (!/^\d+$/.test(pid))
                continue;
            const stat = readText(`/proc/${pid}/stat`);
            // Fields after the ")" of the command name: state, ppid, pgrp.
            const f = stat?.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (f && Number(f[1]) === launcher)
                return Number(f[2]);
        }
        return null;
    }

    _quitGame() {
        this.close();
        // A game started from ES-DE: stop its whole process group (SIGTERM,
        // then SIGKILL if anything is left after a few seconds). This never
        // touches ES-DE, and SIGTERM skips the emulators' "stop emulation?"
        // questions that closing the window would bring up.
        const group = this._gameGroup();
        if (group) {
            spawn(['kill', '-TERM', '--', `-${group}`]);
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
                spawn(['kill', '-KILL', '--', `-${group}`]);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        // Started some other way: the window in front, unless it is ES-DE.
        const win = global.display.focus_window;
        const pid = win?.get_pid() ?? 0;
        const comm = pid > 0 ? (readText(`/proc/${pid}/comm`) ?? '') : '';
        if (!win || pid <= 0 || /es-de|emulationstation/i.test(`${comm} ${win.get_wm_class() ?? ''}`)) {
            this.toasts.show('No game running', 'dialog-information-symbolic');
            return;
        }
        spawn(['kill', '-TERM', `${pid}`]);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
            if (GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS))
                spawn(['kill', '-KILL', `${pid}`]);
            return GLib.SOURCE_REMOVE;
        });
    }

    _screenshot() {
        this.close();
        // Wait for the panel to slide away so it is not in the picture.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANIM_MS + 250, () => {
            try {
                const dir = `${GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) ?? GLib.get_home_dir()}/Screenshots`;
                GLib.mkdir_with_parents(dir, 0o755);
                const name = GLib.DateTime.new_now_local().format('CM5 %Y-%m-%d %H-%M-%S.png');
                const file = Gio.File.new_for_path(`${dir}/${name}`);
                const stream = file.create(Gio.FileCreateFlags.NONE, null);
                new Shell.Screenshot().screenshot(false, stream, (shooter, res) => {
                    try {
                        shooter.screenshot_finish(res);
                        this.toasts.show(`Screenshot saved · ${name}`, 'camera-photo-symbolic');
                    } catch (e) {
                        console.warn(`cm5-menu: screenshot: ${e.message}`);
                        this.toasts.show('Screenshot failed', 'dialog-warning-symbolic', 'warn');
                    }
                    stream.close(null);
                });
            } catch (e) {
                console.warn(`cm5-menu: screenshot: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // The built-in gyro is served by evdevhook2; on means it is running.
    _readGyro() {
        let running = false;
        for (const pid of listDir('/proc')) {
            if (/^\d+$/.test(pid) && readText(`/proc/${pid}/comm`) === 'evdevhook2') {
                running = true;
                break;
            }
        }
        this._gyro = running;
        if (this._open)
            this._pages[0].refresh();
    }

    _readWifi() {
        spawnRead(['nmcli', 'radio', 'wifi'], out => {
            const t = out.trim();
            this._wifi = t === 'enabled' ? true : t === 'disabled' ? false : null;
            if (this._open)
                this._pages[0].refresh();
        });
    }

    // ---- focus, tabs and refresh ----------------------------------------

    _showTab(i) {
        this._cancelConfirm();
        this._tab = i;
        this._pages.forEach((p, j) => (p.scroll.visible = j === i));
        const adj = this._vadjustment(this._pages[i]);
        if (adj)
            adj.value = 0;
        this._tabLabels.forEach((l, j) => {
            if (j === i)
                l.add_style_class_name('cm5-tab-on');
            else
                l.remove_style_class_name('cm5-tab-on');
        });
        this._applyFocus();
        this._pages[i].refresh();
    }

    _moveFocus(dr, dc) {
        const rows = this._pages[this._tab].rows;
        if (!rows.length)
            return;
        this._cancelConfirm();
        let [r, c] = this._focus[this._tab];
        r = Math.max(0, Math.min(rows.length - 1, r + dr));
        c = Math.max(0, Math.min(rows[r].length - 1, dr ? c : c + dc));
        this._focus[this._tab] = [r, c];
        this._applyFocus();
    }

    _applyFocus() {
        let focused = null;
        this._pages.forEach((p, t) => {
            const [fr, fc] = this._focus[t];
            p.rows.forEach((row, r) => row.forEach((it, c) => {
                if (t === this._tab && r === fr && c === fc) {
                    it.actor.add_style_class_name('cm5-focus');
                    focused = it.actor;
                } else {
                    it.actor.remove_style_class_name('cm5-focus');
                }
            }));
        });
        if (focused)
            this._scrollTo(this._pages[this._tab], focused, this._focus[this._tab][0] === 0);
    }

    _vadjustment(page) {
        const sv = page?.scroll;
        if (!sv)
            return null;
        return sv.vadjustment ?? sv.get_vscroll_bar?.()?.get_adjustment() ?? null;
    }

    // Scrolls the page just enough to show `actor` (to the very top for the
    // first row, so the title and art above it show too).
    _scrollTo(page, actor, first) {
        const adj = this._vadjustment(page);
        if (!adj)
            return;
        // Positions are only known once laid out; wait for that if needed.
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!page.box.get_stage())
                return GLib.SOURCE_REMOVE;
            if (first) {
                adj.value = 0;
                return GLib.SOURCE_REMOVE;
            }
            const [, ay] = actor.get_transformed_position();
            const [, by] = page.box.get_transformed_position();
            const top = ay - by, bottom = top + actor.height;
            const margin = Math.round(12 * this._s);
            if (top - margin < adj.value)
                adj.value = Math.max(0, top - margin);
            else if (bottom + margin > adj.value + adj.page_size)
                adj.value = Math.min(adj.upper - adj.page_size, bottom + margin - adj.page_size);
            return GLib.SOURCE_REMOVE;
        });
    }

    _refresh() {
        if (!this._root)
            return;
        this._time.text = GLib.DateTime.new_now_local().format('%H:%M');
        const cap = readInt(`${BATTERY}/capacity`);
        const status = readText(`${BATTERY}/status`);
        if (cap !== null) {
            const level = Math.min(100, Math.round(cap / 10) * 10);
            this._batIcon.icon_name = status === 'Full'
                ? 'battery-level-100-charged-symbolic'
                : `battery-level-${level}${status === 'Charging' ? '-charging' : ''}-symbolic`;
            this._batText.text = `${cap}%`;
        }
        this._pages[this._tab].refresh();
    }
}

// GNOME's banners start their countdown only once GNOME sees user activity
// (MessageTray._showNotification records whether the user was active and
// otherwise waits for an idle watch). Controller input never reaches GNOME,
// so while someone plays, banners stay up until the screen or a key is
// touched. This makes every banner count as seen by an active user, so the
// normal timeout runs. It uses GNOME Shell 46 internals
// (_userActiveWhileNotificationShown, _onIdleMonitorBecameActive) and does
// nothing if they are not there.
function patchBannerTimeout() {
    const tray = Main.messageTray;
    const orig = tray?._showNotification;
    if (typeof orig !== 'function' || typeof tray._onIdleMonitorBecameActive !== 'function')
        return null;
    tray._showNotification = function (...args) {
        const ret = orig.apply(this, args);
        if (this._notification && !this._userActiveWhileNotificationShown)
            this._onIdleMonitorBecameActive();
        return ret;
    };
    return () => {
        tray._showNotification = orig;
    };
}

export default class CM5MenuExtension extends Extension {
    enable() {
        this._unpatchBanners = patchBannerTimeout();
        this._menu = new QuickMenu();
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this._menu);
        this._dbus.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME,
            Gio.BusNameOwnerFlags.REPLACE, null, null);
    }

    disable() {
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        this._dbus?.unexport();
        this._dbus = null;
        this._menu?.destroy();
        this._menu = null;
        this._unpatchBanners?.();
        this._unpatchBanners = null;
    }
}
