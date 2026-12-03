# Driving rattle from a micro:bit

A micro:bit is a slider that moves itself. It sends readings up the USB cable,
rattle reads them at the moment it emits a note, and they land in the music the
same way a dragged slider does.

## Flashing the board

A brand-new micro:bit has no MicroPython on it and sends nothing, so this step
is not optional — until it is done, rattle will connect happily and then sit
there receiving nothing.

1. Plug the micro:bit in over USB.
2. Open <https://python.microbit.org> in Chrome or Edge.
3. Paste in the contents of [`controller.py`](controller.py), replacing what is
   already in the editor.
4. Click **Send to micro:bit**, and choose the board in the picker that appears.
   The first time it also asks to pair — say yes.
5. The board's lights flicker for a few seconds. That is it.

This flashes over **WebUSB**, using the same debug interface the board exposes
for programming, so the `MICROBIT` drive does not need to appear in Finder or
Explorer. If yours does appear, dragging a `.hex` onto it works too, but the
website is the path that always works.

Then in rattle, click **micro:bit** in the header and pick the board. One click
per session. Needs Chrome or Edge — Web Serial does not exist in Safari or
Firefox, though it does work on ChromeOS.

### One port, one owner

A serial port can only be open in one place at a time. If rattle has the board
connected, a second rattle tab cannot also have it, and neither can
`listen.py`. Disconnect in one before connecting in the other.

Flashing at python.microbit.org uses a different interface from the one rattle
reads, so in principle they coexist — but if a flash fails, disconnecting
rattle first is the thing to try.

## The protocol

One reading per line:

    name,value

- `name` is letters, digits and underscores. No spaces.
- `value` is a number from **0 to 1**.
- A bare `name` on its own means 1, so `print("clap")` is a trigger.
- Blank lines and lines starting with `#` are ignored.

Anything else is reported in rattle's log, by name, rather than silently
dropped — if a channel never seems to arrive, the log will say why.

## Why 0..1

Every varying thing in rattle carries 0..1 and is mapped where it is used:

```python
sine(4, 50, 110)        # a sweep,  mapped to 50..110
mb("tilt_x", 50, 110)   # a board,  mapped to 50..110
```

So scale on the board, not in the music. `unit()` in `controller.py` does it in
one line, and the accelerometer's raw ±1000 is exactly what it is for.

## Using it

`mb()` is for things that **vary**, `hit()` for things that **happen**.

```python
@live_loop("pad")
def pad():
    if hit("a"):
        sample("clap")
    if hit("shake"):
        sample("crash")
    sleep(0.25)
```

### Talking back to the board

The cable runs both ways. `send()` in a program writes a line to the board, in
the same `name,value` form the board uses, and `controller.py` acts on two
names out of the box:

```python
@live_loop("drums")
def drums():
    sample("bd")
    send("flash")              # the LEDs flash with the kick, and fade
    sleep(1)

@live_loop("swell")
def swell():
    send("glow", sine(8))      # ...or hold a brightness, 0..1
    sleep(0.25)
```

The line is written when the note beside it is heard, so the flash lands on
the kick. Use `flash` or `glow` in one piece, not both: each replaces what the
other set.

On the board, `heard()` returns what has arrived since the last pass as
`(name, value)` pairs, and never waits. The loop at the bottom of
`controller.py` is where to add your own names: a tone on `beep`, a servo on a
pin, a different picture. The log shows the first three lines sent, so "the
board does nothing" can be told apart from "nothing was sent".

A `send()` still reaches your own loops (`hit("flash")` is true). `flash` and
`glow` stop at your own board. Any other name is passed on by radio to every
other board in the room, which is the next section.

### Talking to the rest of the room

Every micro:bit has a short-range radio in it (the board's own broadcast
radio, not Bluetooth and not wifi), and `controller.py` uses it as a relay
between its laptop and the room. There is no server and nothing to join:

1. A program calls `send("ana_go")`, and rattle writes the line down the cable.
2. Ana's board does not act on that name itself, so it broadcasts it.
3. Every other board that hears it prints `ana_go,1.0` up its own cable, so
   `hit("ana_go")` is true, and `mb("ana_go")` reads the value, on that laptop.

```python
@live_loop("call")
def call():
    send("ana_go")             # on Ana's laptop
    sleep(8)

@live_loop("answer")
def answer():
    if hit("ana_go"):          # on everybody else's
        sample("clap")
    sleep(0.25)
```

`demos/22-microbit-radio.py` is the whole thing, sending and answering.

What to know before putting thirty of them in a room:

- **Every board needs flashing again** with this `controller.py`. A board
  with an older copy neither sends nor hears, and nothing says so: it simply
  never joins in.
- **The group number.** `GROUP` near the top of `controller.py` is 7. Boards
  only hear boards with the same number, so a class shares one, and a class
  within earshot (next door, or the floor above) should pick another, 0 to
  255, before flashing. It is not a password. Anybody who sets the same number
  hears and can send.
- **Names carry the sender.** The whole room shares one set of names, so a
  message is named for who sent it: `ana_go`, `ben_note`. Nothing enforces
  that. Two students who both send `go` will each set off the other's
  listeners, which is a quick way to learn the convention. Names are letters,
  digits and underscores, 32 characters at most, as everywhere in rattle;
  the board drops anything else.
- **Only what a program sends is passed on.** Tilt, light, buttons and shakes
  stay on their own cable. To share a button, send it:
  `if hit("a"): send("ana_a")`. Thirty boards broadcasting fifty readings a
  second each would leave the channel no room for anything.
- **Send things that happen, not things that vary.** One channel is shared by
  the whole room, and two boards transmitting at the same instant lose both
  packets. A call every few beats from everyone is fine. `send()` in a
  `sleep(0.125)` loop from everyone is not: messages start going missing, for
  everybody. A board also refuses to have more than eight messages on the go
  at once, and drops the rest.
- **It lands on the next loop pass, and there is no shared beat.** A message
  takes a few hundredths of a second to cross the room, then waits for the
  listening loop to come round, exactly as a button press does. Each laptop
  keeps its own tempo and its own bar line; nothing here lines them up. Two
  laptops both at 120 bpm will not have their kicks together, and a message
  cannot make them. So write call and answer, cues and hand-offs, not parts
  that have to lock.
- **The radio can drop a message.** Nobody acknowledges anything. Each
  message is transmitted three times, a pass or two apart, and each copy
  carries the same number so that a board hearing two of them passes on one.
  That makes a lost message rare in a classroom, not impossible. Across a
  hall, or with a body between two boards, expect more.
- **A message from the room goes up the cable and nowhere else.** It does not
  flash the listening board's lights, even if it is called `flash`, and a
  board never broadcasts something it heard by radio. To let the room drive a
  board's lights there is a commented place in the loop at the bottom of
  `controller.py`; or do it from the program, where it is one line:
  `if hit("ana_go"): send("flash")`.
- **A board with no laptop relays nothing.** A board on a battery pack is
  running the same program, but nothing is sending it lines and nothing is
  reading what it prints.

The packet, for anyone extending it, is text: `sender,number,name,value`, for
example `731204,17,ana_go,1.0`. `sender` is a number the board picks at random
each time it starts, and `number` counts that board's messages from 0 to 255
and round again.

### Make the tilt play, not just turn a knob

The obvious thing is to hang tilt off a cutoff. It works, and it is dull: the
music is the same music, slightly brighter. The board feels like a knob because
it *is* a knob.

The better move is to let tilt choose **where in a scale** a figure sits:

```python
notes = scale("e2", "minor_pentatonic", num_octaves=3)

@live_loop("lead")
def lead():
    use_synth("pluck")
    here = int(mb("tilt_x", 0, 7))     # tilt walks up and down the scale
    spread = int(mb("tilt_y", 1, 4))   # ...and stretches the figure apart
    for step in (0, spread, spread * 2, spread):
        play(notes[here + step], release=0.45, cutoff=mb("tilt_y", 60, 112))
        sleep(0.25)
```

Two things make this work in a room full of people. Holding the board still
still produces movement, because the arpeggio runs on its own — so nobody is
ever standing there in silence. And it is **pentatonic**, so no tilt can play a
wrong note. A scale that cannot be wrong is worth more than any amount of
cleverness when thirty people are waving boards about.

The whole thing is `demos/14-microbit.py`.

### Ranges can run backwards

`mb(name, lo, hi)` does not mind `lo` being bigger than `hi`:

```python
room=mb("light", 0.55, 0.0)     # cup your hands over it and it floods
```

Covering the board sends `light` toward 0, which is the *top* of that range.

`hit(name)` is true when a new non-zero reading arrived since this loop last
slept. It is a question about the beat, not a counter — asking twice in one
pass answers the same both times — so it behaves like `every()` rather than
like something you have to remember to advance.

## Without the cable: Bluetooth

A board on a battery pack can talk to rattle over Bluetooth, so a student can
stand up and move with it. `mb()`, `hit()` and `send()` are unchanged; click
**bluetooth** in rattle's header instead of **micro:bit**.

It needs a different program on the board. MicroPython on the micro:bit cannot
use Bluetooth, so `controller.py` will not do: the Bluetooth program is
MakeCode, in [`bluetooth/main.ts`](bluetooth/main.ts), with the steps for
putting it on a board at the top of the file. The step people miss is turning
on **No Pairing Required** in the MakeCode project settings; without it the
browser cannot connect.

What to know before choosing it:

- **One or the other.** A board runs the Bluetooth program or `controller.py`.
  Bluetooth and the radio cannot be on together, so a Bluetooth board does not
  hear the rest of the room.
- **It is slower.** A reading is sent only when it changes, about ten times a
  second at most, and `send()` should be a few a second, not one on every
  sixteenth note. rattle drops sends it cannot get out in time and says so
  once in the log.
- **Chrome or Edge**, on a laptop, Chromebook or Android. Not iPhone or iPad.
- **The board program is not Python.** Students can read it and add names to
  it, but it is MakeCode's JavaScript, with different function names.
- **No logo touch.** The program leaves it out so one file works on V1 and V2.

If the picker shows no board, the board is not advertising: check it has power
and is running the Bluetooth program. If rattle says the board "is not running
the rattle Bluetooth program", it found a micro:bit with something else on it.

## If it seems to do nothing

Click **micro:bit** and watch the log and the panel in the bottom-left corner.
They answer the question in order:

| what you see | what it means |
|---|---|
| nothing in the port picker | the board is not in DAPLink mode, or the cable is charge-only. Try another cable first — that is the usual one. |
| `micro:bit connected · listening` then silence, then `the board has sent nothing` | the cable is fine and the port is open, but no program is printing. Flash `controller.py` and press the reset button on the back. |
| `micro:bit sent: "..."` lines | data is arriving. Read the names in those lines and check they are the names your rattle code asks for — `mb("tiltx")` will never match a board printing `tilt_x`. |
| the panel shows channels, values move | it is all working. If the music still does not change, the channel is probably mapped into a range too narrow to hear: try `mb("tilt_x", 40, 120)` on a cutoff. |
| a channel sits at `1.00` and never moves | the board is sending values above 1. The log will have said so once. Scale on the board. |

The panel's `×N` is how many readings that channel has sent. If it climbs while
you tilt the board, the whole path is working and the question is a musical one.

## If the log fills with "not a channel name"

Some boards drop the odd character on the way to the host. You will see it as a
steady trickle of complaints about lines like `tilt_x 0.84` or `ligh, 0.0` —
the reading is right, a character just went missing in transit.

It is a fault in the board's interface firmware, not in your code, and it shows
up two ways at once: **the MICROBIT drive also fails to appear** when you plug
the board in. If you have both symptoms, that is the one to fix.

The fix is to update the board's interface firmware:

1. Unplug the micro:bit.
2. Hold down the **reset button on the back** and plug the USB cable in while
   still holding it.
3. A drive called **MAINTENANCE** appears instead of MICROBIT.
4. Drop the latest firmware from
   <https://microbit.org/get-started/user-guide/firmware/> onto it.
5. It reboots itself. Re-flash `controller.py` afterwards.

Until then it is mostly survivable. A varying channel that loses a line is
corrected 20ms later by the next one, so tilt and light still feel smooth. A
button press only happens once, which is why `say()` in `controller.py` prints
each trigger three times: they all arrive inside a single pass of your loop and
`hit()` is idempotent, so however many survive, it still counts as one press.
On a board dropping a third of its lines that takes a press from about 60% to
about 95% reliable. Raise the repeat count if yours is worse.

## Things worth knowing before a lesson

- **Triggers land on the next loop pass, not instantly.** rattle runs 250ms
  ahead of what you hear, so a button press is quantised to your loop's grid.
  With `sleep(0.25)` a press lands within a sixteenth of where you pressed,
  which sounds deliberate rather than late. Use a finer `sleep` for a tighter
  feel. Continuous channels do not have this problem in any audible way.
- **Send triggers only when they happen.** `was_pressed()` rather than
  `is_pressed()`, or `hit()` will fire for as long as a button is held.
- **Unplugging is not a crash.** Channels keep their last value and the music
  keeps playing; the log says the board went away.
- **A channel nobody has sent reads 0**, so a piece written for a board still
  runs without one — quietly, at the bottom of every range.
