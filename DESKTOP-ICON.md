# Desktop icon: creation record

Created: 2026-12-04, on the GX10 (Ubuntu, GNOME). Purpose: double-click to start
Smart Voice Terminal, without opening a terminal.

## Files (all outside this repo)

| File | Role |
|---|---|
| `~/Desktop/smart-voice-terminal.desktop` | The icon on the Desktop |
| `~/.local/share/applications/smart-voice-terminal.desktop` | Same entry, for the apps menu |
| `~/.local/share/smart-voice-terminal/launch.sh` | Launcher: runs `scripts/smart-voice.sh` without a terminal |
| `~/.local/share/smart-voice-terminal/icon.svg` | Icon picture |
| `~/.cache/smart-voice-terminal/desktop-launch.log` | Output of the last icon launch |

## How it works

Icon -> `launch.sh` -> `scripts/smart-voice.sh` -> app (detached).

- `launch.sh` adds `~/.local/bin` and `~/.cargo/bin` to PATH (the desktop session's PATH has no cargo, which rebuilds need).
- Script still running after 5 s: "Preparing a new version" notification.
- Start failed: error window with the last 20 log lines. Warnings: notification.
- Each double-click starts another instance, same as the command.

## Tested

- Done: started through `gtk-launch smart-voice-terminal`; the app ran. Desktop file validated and marked trusted.
- Not tested: a real double-click, the rebuild path, and the pop-ups.

## Maintenance

- Icon does not start: right-click it -> Allow Launching.
- Project folder moved: update the path in `launch.sh`.
- Home folder changed: update `Exec=` and `Icon=` in both `.desktop` files.
- Recreate: restore the files below, copy the `.desktop` file to both places, then
  `chmod +x` `launch.sh` and the Desktop copy, and run
  `gio set ~/Desktop/smart-voice-terminal.desktop metadata::trusted true`
- Remove: delete the two `.desktop` files and `~/.local/share/smart-voice-terminal/`.

## File contents

### smart-voice-terminal.desktop

```ini
[Desktop Entry]
Version=1.0
Type=Application
Name=Smart Voice Terminal
Comment=Start the voice key-in helper
Exec=/home/casper/.local/share/smart-voice-terminal/launch.sh
Icon=/home/casper/.local/share/smart-voice-terminal/icon.svg
Terminal=false
Categories=Utility;
```

### launch.sh

```bash
#!/usr/bin/env bash
# Desktop icon launcher: runs smart-voice.sh without a terminal, problems shown as pop-ups.
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
TITLE="Smart Voice Terminal"
OUT="$HOME/.cache/smart-voice-terminal/desktop-launch.log"
mkdir -p "$(dirname "$OUT")"
# Still working after 5 s means a rebuild is running
( sleep 5; notify-send -i "$(dirname "$0")/icon.svg" "$TITLE" "Preparing a new version; this can take a few minutes..." ) >/dev/null 2>&1 &
timer=$!
"$HOME/proj_smart_voice_terminal/scripts/smart-voice.sh" >"$OUT" 2>&1
rc=$?
kill "$timer" 2>/dev/null
if (( rc != 0 )); then
    zenity --error --no-markup --width=600 --title="$TITLE" --text="Could not start.

$(tail -20 "$OUT")"
elif grep -q '⚠️' "$OUT"; then
    notify-send -i "$(dirname "$0")/icon.svg" "$TITLE" "$(grep '⚠️' "$OUT")"
fi
exit "$rc"
```

### icon.svg

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect x="4" y="4" width="120" height="120" rx="26" fill="#17324d"/><rect x="48" y="20" width="32" height="54" rx="16" fill="#ffc131"/><path d="M34 60a30 30 0 0 0 60 0M64 90v16M46 106h36" fill="none" stroke="#24c8db" stroke-width="8" stroke-linecap="round"/></svg>
```
