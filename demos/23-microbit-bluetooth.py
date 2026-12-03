# 23 - micro:bit bluetooth
#
# No cable. The board runs from a battery pack and talks to rattle over
# Bluetooth, so you can stand up, walk about, and shake it properly.
#
#   tilt left/right   moves the melody up and down the scale
#   tilt away/toward  makes it brighter
#   shake             a crash, and the board's LEDs flash
#   A                 a clap
#   B                 a cowbell
#
# The board needs a different program for this: not controller.py, which
# cannot use Bluetooth, but the one here, with its steps at the top:
#
#   https://github.com/forg-lab/rattle/blob/main/microbit/bluetooth/main.ts
#
# then click "bluetooth" in the header above and pick the board from the list.
# This needs Chrome or Edge on a laptop, Chromebook or Android phone.
#
# The same mb(), hit() and send() are used as over the cable, so every other
# micro:bit demo works over Bluetooth too. Bluetooth is slower: the tilt
# arrives about ten times a second, and sends should be a few a second at
# most, not one on every sixteenth note.
#
# Without a micro:bit this still runs: every channel reads 0, so the melody
# sits at the bottom of the scale.

use_bpm(104)

notes = scale("d3", "major_pentatonic", num_octaves=2)


@live_loop("drums")
def drums():
    sample("bd", amp=0.8)
    sleep(1)
    sample("sn", amp=0.4)
    sleep(1)


@live_loop("hats", sync="drums")
def hats():
    sample("hat", amp=0.2)
    sleep(0.5)


@live_loop("melody", sync="drums")
def melody():
    use_synth("pluck")
    # walk about and tilt: where you hold the board is where the tune sits
    here = int(mb("tilt_x", 0, 6))
    bright = mb("tilt_y", 65, 115)
    for step in (0, 2, 1, 3):
        play(notes[here + step], release=0.5, amp=0.45, cutoff=bright, room=0.3)
        sleep(0.5)


@live_loop("hits", sync="drums")
def hits():
    if hit("shake"):
        sample("crash", amp=0.35)
        # one send for one shake: well within what Bluetooth can carry
        send("flash")
    if hit("a"):
        sample("clap", amp=0.6)
    if hit("b"):
        sample("cowbell", amp=0.4)
    sleep(0.125)


@live_loop("pulse", sync="drums")
def pulse():
    # the board glows with the bar: brightest on beat 1, fading across it.
    # Four sends a bar is gentle enough for Bluetooth.
    send("glow", seq([1, 0.5, 0.25, 0.1], 1))
    sleep(1)


@live_loop("look", sync="drums")
def look():
    trails(0.9)
    glow(1)
    circle(x=mb("tilt_x", -0.8, 0.8), y=mb("tilt_y", -0.6, 0.6),
           r=0.06, vr=0.3, hue=mb("tilt_x", 0.5, 0.75), life=1.5, fill=0, width=0.015)
    sleep(0.5)
