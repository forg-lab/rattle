# 21 - micro:bit lights
#
# The cable runs both ways. In 14 the board plays the music. Here it still
# does, and the music answers: the board's LEDs flash on every kick.
#
#   tilt left/right   moves the bass riff up and down the scale
#   tilt away/toward  opens the filter on it
#   A                 a clap, and a flash with it
#   B                 a cowbell
#   shake             a crash, and a flash with it
#
# send("flash") is the line doing it. It writes a message down the cable, and
# the program on the board (controller.py) flashes its LEDs when it hears one.
# The board has to be running a controller.py new enough to listen; flash it
# again if yours was set up before send() existed:
#
#   https://github.com/forg-lab/rattle/blob/main/microbit/controller.py
#
# then click "micro:bit" in the header above and pick the board.
#
# Without a micro:bit this still runs. Every channel reads 0, so the riff sits
# at the bottom of the scale, and the log says once that nobody heard the sends.

use_bpm(120)

notes = scale("a1", "minor_pentatonic", num_octaves=3)


@live_loop("drums")
def drums():
    sample("bd", amp=0.9)
    # The message goes out with the kick, and is written to the cable when
    # the kick is heard, so the light and the sound land together.
    send("flash")
    sleep(0.5)
    sample("hat", amp=0.25)
    sleep(0.5)


@live_loop("snare", sync="drums")
def snare():
    sleep(1)
    sample("sn", amp=0.5)
    sleep(1)


@live_loop("bass", sync="drums")
def bass():
    use_synth("saw")
    # tilt chooses where the riff sits; the riff itself is always the same shape
    here = int(mb("tilt_x", 0, 6))
    bright = mb("tilt_y", 50, 105)
    for step in (0, 0, 3, 2, 0, 4, 3, 2):
        play(notes[here + step], release=0.2, amp=0.5, cutoff=bright)
        sleep(0.25)


@live_loop("hits", sync="drums")
def hits():
    # a fine sleep, so a press lands close to where you pressed it
    if hit("a"):
        sample("clap", amp=0.6)
        send("flash")
    if hit("b"):
        sample("cowbell", amp=0.4)
    if hit("shake"):
        sample("crash", amp=0.35)
        send("flash")
    sleep(0.125)


# Something to try: take send("flash") out of the drums, and let the board
# breathe with the music instead. glow holds a brightness until told again,
# so this fades the LEDs up and down over eight beats:
#
#   @live_loop("breathe", sync="drums")
#   def breathe():
#       send("glow", sine(8, 0, 1))
#       sleep(0.25)


@live_loop("look", sync="drums")
def look():
    # the same flash, on the screen
    trails(0.85)
    glow(1)
    circle(x=mb("tilt_x", -0.8, 0.8), y=0, r=0.12, vr=0.5,
           hue=mb("tilt_x", 0.02, 0.18), life=1, fill=0, width=0.02)
    sleep(1)
