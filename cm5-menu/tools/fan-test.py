#!/usr/bin/env python3
"""Fan step test: how hot the chip settles, and whether it throttles, at each
fan level under the same load.

  sudo python3 fan-test.py [--minutes 3] [--cpu N] its own load (default)
  sudo python3 fan-test.py --game [--wait 60] &    load from a game you play

By default it makes its own load for the whole test (6 steps x --minutes,
~20 min): a busy loop on every CPU core, and a GPU benchmark (glmark2 or
vkmark, if installed) running in a loop. With --game, start a demanding game
within --wait seconds and keep playing the same kind of scene instead.
The fan is held at each level in turn, fastest first. Every second it records
the temperatures, the fan speed and the CPU/GPU clocks; for each level it
reports the last minute's averages. A level where the clocks fall below their
limits is throttling. The log goes to ~/fan-test-HHMM.txt.

Safety: if any temperature reaches 90 C the test stops at once and the fan
goes back to automatic control. It also goes back when the test ends or is
stopped (Ctrl+C, or kill).
"""
import argparse, glob, multiprocessing, os, pwd, shutil, signal, statistics, subprocess, sys, time

LEVELS = [255, 215, 175, 135, 95, 55]   # pwm-fan's cooling-levels, fastest first
LIMIT_C = 90
GPU = '/sys/class/devfreq/fb000000.gpu'
BIG = '/sys/devices/system/cpu/cpufreq/policy4'


def read(path, default=None):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


def num(path):
    v = read(path)
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def burn():
    """One CPU core's worth of work, until killed. Signals get their default
    action here: the test's own handler is for the main process only."""
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    x = 0
    while True:
        x = (x * 1103515245 + 12345) & 0x7fffffff


# GPU load, first one installed wins. Run as the logged-in user, in their
# Wayland session; glmark2 renders off screen, so no window appears.
GPU_LOADS = [
    ('glmark2-es2-wayland', ['--off-screen', '--run-forever', '-b', 'terrain']),
    ('glmark2-wayland', ['--off-screen', '--run-forever', '-b', 'terrain']),
    ('glmark2-es2', ['--off-screen', '--run-forever', '-b', 'terrain']),
    ('vkmark', ['--run-forever']),
]


def start_gpu_load(user):
    for name, args in GPU_LOADS:
        exe = shutil.which(name)
        if not exe:
            continue
        pw = pwd.getpwnam(user)
        env = dict(os.environ, XDG_RUNTIME_DIR=f'/run/user/{pw.pw_uid}', WAYLAND_DISPLAY='wayland-0',
                   HOME=pw.pw_dir, USER=user)
        proc = subprocess.Popen(['sudo', '-u', user, '--preserve-env=XDG_RUNTIME_DIR,WAYLAND_DISPLAY,HOME',
                                 exe, *args], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)
        return name, proc
    return None, None


def gpu_load():
    """GPU busy percentage; devfreq writes it as "45@1000000000Hz"."""
    v = read(f'{GPU}/load', '') or ''
    try:
        return int(v.split('@')[0])
    except ValueError:
        return 0


def zones():
    out = {}
    for z in glob.glob('/sys/class/thermal/thermal_zone*'):
        out[read(f'{z}/type', z)] = f'{z}/temp'
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--minutes', type=float, default=3)
    ap.add_argument('--wait', type=int, default=60)
    ap.add_argument('--cool', type=int, default=120,
                    help='seconds at full fan with no load before the test, so every run starts from the same temperature')
    ap.add_argument('--game', action='store_true', help='load from a game instead of the built-in stress')
    ap.add_argument('--cpu', type=int, default=None,
                    help='CPU busy loops (default: every core); games keep about 3-4 cores busy')
    a = ap.parse_args()
    if os.geteuid() != 0:
        sys.exit('run with sudo (it sets the fan speed)')
    fan = next((os.path.dirname(n) for n in glob.glob('/sys/class/hwmon/hwmon*/name') if read(n) == 'pwmfan'), None)
    if not fan:
        sys.exit('no pwmfan hwmon device')
    user = os.environ.get('SUDO_USER') or 'root'
    home = os.path.expanduser(f'~{user}')
    path = f'{home}/fan-test-{time.strftime("%H%M")}.txt'
    log = open(path, 'w', buffering=1)

    def say(*x):
        line = ' '.join(str(v) for v in x)
        print(line, flush=True)
        log.write(line + '\n')

    old = read(f'{fan}/pwm1')
    burners, gpu_proc = [], None

    def stop_load():
        for b in burners:
            b.terminate()
        if gpu_proc and gpu_proc.poll() is None:
            try:
                os.killpg(gpu_proc.pid, signal.SIGTERM)
            except OSError:
                pass

    def restore(*_):
        stop_load()
        try:
            with open(f'{fan}/pwm1', 'w') as f:
                f.write(old)
        except OSError:
            pass
        say('fan back to automatic control')
        sys.exit(0)

    signal.signal(signal.SIGTERM, restore)
    signal.signal(signal.SIGINT, restore)
    z = zones()
    soc = z.get('soc-thermal') or next(iter(z.values()))
    gpu_max, big_max = num(f'{GPU}/max_freq'), num(f'{BIG}/scaling_max_freq')
    wait = a.wait if a.game else 5
    say(f'fan test: {len(LEVELS)} levels x {a.minutes:g} min, starting in {wait} s; log {path}')
    say(f'limits now: GPU {gpu_max / 1e6:.0f} MHz, CPU big {big_max / 1e3:.0f} MHz; '
        f'docked {any(read(s) == "connected" for s in glob.glob("/sys/class/drm/card*-[DH]*/status"))}')
    if a.cool and not a.game:
        # Same starting point for every run: cool down at full fan first.
        say(f'cooling down for {a.cool} s at full fan (soc now {(num(soc) or 0) / 1000:.0f} C)')
        end = time.monotonic() + a.cool
        while time.monotonic() < end:
            if read(f'{fan}/pwm1') != '255':
                with open(f'{fan}/pwm1', 'w') as f:
                    f.write('255')
            time.sleep(0.25)
        say(f'soc {(num(soc) or 0) / 1000:.0f} C; starting the load')
    time.sleep(wait)
    if not a.game:
        burners = [multiprocessing.Process(target=burn, daemon=True) for _ in range(a.cpu if a.cpu is not None else (os.cpu_count() or 8))]
        for b in burners:
            b.start()
        name, gpu_proc = start_gpu_load(user)
        time.sleep(3)
        if gpu_proc and gpu_proc.poll() is not None:
            name, gpu_proc = None, None
        say(f'load: {len(burners)} CPU busy loops, GPU: '
            + (name or 'none (no glmark2 or vkmark installed, or it would not start); CPU load only'))

    results = []
    try:
        for duty in LEVELS:
            end = time.monotonic() + a.minutes * 60
            samples = []
            next_sample = 0
            while time.monotonic() < end:
                # The kernel's fan control keeps setting its own level; put
                # ours back (checked four times a second).
                if read(f'{fan}/pwm1') != str(duty):
                    with open(f'{fan}/pwm1', 'w') as f:
                        f.write(str(duty))
                now = time.monotonic()
                if now >= next_sample:
                    next_sample = now + 1
                    named = {k: (num(p) or 0) / 1000 for k, p in z.items()}
                    temps = list(named.values())
                    samples.append(dict(t=now, soc=(num(soc) or 0) / 1000, hot=max(temps),
                                        zone=max(named, key=named.get), zones=named,
                                        rpm=num(f'{fan}/fan1_input') or 0, gpu=num(f'{GPU}/cur_freq') or 0,
                                        load=gpu_load(), big=num(f'{BIG}/scaling_cur_freq') or 0))
                    if max(temps) >= LIMIT_C:
                        say(f'STOPPED: {max(temps):.0f} C at fan level {duty}; too hot to go lower')
                        results.append((duty, samples))
                        raise StopIteration
                time.sleep(0.25)
            results.append((duty, samples))
            last = [s for s in samples if s['t'] >= end - 60]
            say(f'level {duty:3d}: {statistics.mean(s["soc"] for s in last):.1f} C soc, '
                f'{max(s["hot"] for s in last):.1f} C hottest ({max(last, key=lambda s: s["hot"])["zone"]}), '
                f'{statistics.mean(s["rpm"] for s in last):.0f} rpm, '
                f'GPU {statistics.mean(s["gpu"] for s in last) / 1e6:.0f} MHz')
    except StopIteration:
        pass
    finally:
        say('')
        if results:
            say('per zone, last minute of each level (C):')
            names = sorted(results[0][1][-1]['zones'])
            say('level  ' + '  '.join(f'{n.replace("-thermal", ""):>10}' for n in names))
            for duty, samples in results:
                last = [s for s in samples if s['t'] >= samples[-1]['t'] - 60] or samples
                say(f'{duty:5d}  ' + '  '.join(f'{statistics.mean(s["zones"].get(n, 0) for s in last):10.1f}' for n in names))
            say('')
        say('level   rpm  soc avg  hottest  GPU avg/min MHz  CPU big min MHz  GPU load')
        for duty, samples in results:
            last = [s for s in samples if s['t'] >= samples[-1]['t'] - 60] or samples
            gavg = statistics.mean(s['gpu'] for s in last) / 1e6
            gmin = min(s['gpu'] for s in last) / 1e6
            bmin = min(s['big'] for s in last) / 1e3
            # The GPU's real clock follows its voltage and drifts a little with
            # temperature, so only a clear drop (the driver's 800 MHz above
            # 85 C) or a CPU below its limit counts as throttling.
            throttled = gmin < 850 or (big_max and bmin < big_max / 1e3 - 1)
            say(f'{duty:5d}  {statistics.mean(s["rpm"] for s in last):4.0f}  '
                f'{statistics.mean(s["soc"] for s in last):7.1f}  {max(s["hot"] for s in last):7.1f}  '
                f'{gavg:8.0f}/{gmin:<6.0f}  {bmin:15.0f}  {statistics.mean(s["load"] for s in last):6.0f}%'
                f'{"   THROTTLING" if throttled else ""}')
        restore()


if __name__ == '__main__':
    main()
