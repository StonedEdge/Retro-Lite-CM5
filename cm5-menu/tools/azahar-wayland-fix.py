#!/usr/bin/env python3
"""Fix: Azahar exits ("The Wayland connection experienced a fatal error") when
the screen layout is switched into Separate Windows a second time on Wayland.

GMainWindow::UpdateSecondaryWindowVisibility() shows or hides the second
window and then makes the main (or render) window the active one. On Wayland,
Qt turns that activation into an xdg-activation request naming the window that
currently has focus; right after the second window has been hidden that is a
window without a surface, Qt sends set_surface(NULL), and the compositor
closes the connection ("null value passed for arg 0", then exit code 1).

On Wayland the compositor decides focus anyway, so the activation is skipped
there; other platforms behave as before.

Usage: python3 azahar-wayland-fix.py PATH/TO/AZAHAR-SOURCE
Prints the changed lines. Running it again changes nothing.
"""
import pathlib, re, sys

GUARD = 'QGuiApplication::platformName() != QStringLiteral("wayland")'

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else '.')
files = [p for p in root.rglob('*.cpp') if 'UpdateSecondaryWindowVisibility()' in p.read_text(errors='ignore')
         and 'void GMainWindow::UpdateSecondaryWindowVisibility' in p.read_text(errors='ignore')]
if not files:
    sys.exit('GMainWindow::UpdateSecondaryWindowVisibility not found under ' + str(root))
path = files[0]
text = path.read_text()
start = text.index('void GMainWindow::UpdateSecondaryWindowVisibility')
end = text.index('\n}\n', start) + 3
body = text[start:end]
if GUARD in body:
    print(f'{path}: already patched')
    sys.exit(0)

# Every statement in the function that activates a window.
pattern = re.compile(r'^(?P<ind>[ \t]*)(?P<stmt>[^\n;]*(activateWindow\s*\(|setActiveWindow\s*\()[^\n;]*;)[ \t]*$', re.M)
found = list(pattern.finditer(body))
if not found:
    print(body)
    sys.exit('no activateWindow/setActiveWindow call in the function above; send it over')

new_body = pattern.sub(lambda m: f'{m["ind"]}if ({GUARD}) {{\n{m["ind"]}    {m["stmt"].strip()}\n{m["ind"]}}}', body)
text = text[:start] + new_body + text[end:]
if '#include <QGuiApplication>' not in text:
    first_include = text.index('#include')
    text = text[:first_include] + '#include <QGuiApplication>\n' + text[first_include:]
path.write_text(text)
print(f'{path}: patched {len(found)} call(s):')
for m in found:
    print('   was:', m['stmt'].strip())
print(new_body)
