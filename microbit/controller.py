# rattle controller - flash this onto a micro:bit with python.microbit.org
#
# Setting up a board (once per board; it stays flashed after unplugging):
#
#   1. Plug the micro:bit into the computer with a USB cable. Some cables
#      only charge - if nothing below works, try another cable first.
#   2. In Chrome or Edge, open https://python.microbit.org
#   3. Select everything in its editor, delete it, and paste in this whole
#      file.
#   4. Click "Send to micro:bit" and pick the board when asked. The lights
#      flicker for a few seconds while it flashes.
#   5. In rattle, click "micro:bit" in the header and pick the board again.
#      The panel in the bottom-left corner shows the readings arriving -
#      tilt the board and watch tilt_x and tilt_y move.
#
# rattle needs Chrome or Edge for this too; Safari and Firefox cannot talk
# to the board. Only one tab can hold the board at a time.
#
# What it sends:
#
#   tilt_x, tilt_y   tilt left/right and away/toward, 0..1, all the time
#   light            how much light falls on the LEDs, 0..1, all the time
#   a, b             button A or B was pressed
#   shake            the board was shaken
#   logo             the gold logo on the front was touched
#
# Read them in rattle with mb("tilt_x", lo, hi) and hit("a").
#
# What it hears, when a rattle program calls send():
#
#   send("flash")        the LEDs flash, and fade out by themselves
#   send("glow", 0.5)    the LEDs hold that brightness, 0..1, until told again
#
# Those two are only a start: see the loop over heard() at the bottom, and add
# your own names to it.
#
# What it passes on, by radio, to every other board in the room:
#
#   send("ana_go")       any name the board does not act on itself is shouted
#                        to the room. Every other board that catches it prints
#                        ana_go,1 up its own cable, so hit("ana_go") is true
#                        on that laptop too.
#
# Everybody shares the one set of names, so put your own name on the front of
# yours: ana_go, not go. Only what a program send()s is passed on. The tilt
# and light readings stay on your own cable: thirty boards shouting fifty
# readings a second each would leave no room for anything else.
#
# It sends one reading per line, as
#
#     name,value
#
# where value is 0..1. rattle reads it as mb("name"), and mb("name", lo, hi)
# maps that 0..1 onto whatever range you want - exactly like sine(4, lo, hi).
#
# Change what it sends and rattle picks up the new names straight away. There
# is no list of allowed channels: whatever you print, you can play.

from microbit import *
import radio
import random

# Which room this board is in, 0..255. Boards only hear boards with the same
# number, so a whole class shares one, and the class next door picks another.
GROUP = 7

# The radio is a shout across a room, not a cable: nobody says "got it", and
# two boards shouting at once drown each other out. So every message is sent
# REPEATS times over, a pass or two apart.
REPEATS = 3

PACKET = 64      # the longest radio packet, in bytes; ours are far shorter
WAITING = 8      # how many messages can be part-way through their repeats
KNOWN = 40       # how many other boards to remember; a class is about 30

radio.config(group=GROUP, length=PACKET, queue=WAITING)
radio.on()

# A number to sign our packets with, picked afresh each time the board starts.
# It is how a board tells one sender from another.
ME = random.randrange(1, 1000000)


def say(name):
    """Send a trigger, with enough repeats to survive a dropped character."""
    for _ in range(3):
        print(name + ",1")


_inbox = b""


def heard():
    """What rattle has sent since the last pass, as (name, value) pairs.

    The other direction of the same cable, and the same name,value lines.
    It never waits: if nothing has arrived, the list is empty.
    """
    global _inbox
    got = []
    if uart.any():
        data = uart.read()
        if data:
            _inbox += data
    while b"\n" in _inbox:
        line, _inbox = _inbox.split(b"\n", 1)
        try:
            name, value = str(line, "utf-8").strip().split(",")
            got.append((name, float(value)))
        except ValueError:
            pass    # half a line, or noise on the cable: skip it
    if len(_inbox) > 64:
        _inbox = b""    # a line that never ends is not one of ours
    return got


def good_name(name):
    """True for a name rattle will accept: letters, digits and _, 32 at most."""
    if len(name) < 1 or len(name) > 32 or name[0] in "0123456789":
        return False
    for letter in name:
        if letter not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_":
            return False
    return True


def tell(name, value):
    """Print one message up the cable, for this laptop's hit() and mb()."""
    for _ in range(3):    # three copies, for the same reason as say()
        print(name + "," + str(value))


_count = 0       # the number on the last message we shouted, 0..255
_outbox = []     # messages still owed repeats, as [packet, repeats left]


def shout(name, value):
    """Send one message to every board in the room, by radio.

    A packet is four things with commas between them:

        who sent it, its number, the name, the value      731204,17,ana_go,1.0

    The number goes up by one for each new message. Every repeat of a message
    carries the same number, and that is how the boards that hear it can tell
    a repeat from something new.
    """
    global _count
    if not good_name(name):
        return
    if len(_outbox) >= WAITING:
        return    # a program sending faster than the radio can carry: drop it
    _count = (_count + 1) % 256
    packet = bytes(str(ME) + "," + str(_count) + "," + name + "," + str(value), "utf-8")
    if len(packet) > PACKET:
        return
    radio.send_bytes(packet)    # the first copy leaves now, to stay in time
    if REPEATS > 1:
        _outbox.append([packet, REPEATS - 1])


def shout_again():
    """Send the repeats that are owed. Called once a pass; it never waits."""
    if len(_outbox) == 0:
        return
    # Toss a coin first. If two boards shout at the same instant, their repeats
    # would collide as well, every time. With a coin each, they soon fall out
    # of step and one of the copies gets through.
    if random.randrange(2) == 0:
        return
    for waiting in _outbox:
        radio.send_bytes(waiting[0])
        waiting[1] -= 1
    while len(_outbox) > 0 and _outbox[0][1] <= 0:
        _outbox.pop(0)    # the oldest finishes first, so look at the front


_last = {}       # for each board we have heard: the number on its newest message


def overheard():
    """What other boards have shouted since the last pass, as (name, value) pairs.

    Each message comes back once, however many of its repeats got through. It
    never waits: if the room is quiet, the list is empty.
    """
    global _last
    got = []
    for _ in range(WAITING):    # at most a queue-full, so a busy room cannot stall us
        packet = radio.receive_bytes()
        if packet is None:
            break
        try:
            who, count, name, value = str(packet, "utf-8").split(",")
            who = int(who)
            count = int(count)
            value = float(value)
        except ValueError:
            continue    # not one of ours: some other program on this group
        if who == ME:
            continue    # our own voice
        if count < 0 or count > 255 or not good_name(name):
            continue
        if not -1000000 < value < 1000000:
            continue    # not a number anybody can play
        # Is this a repeat? It is if its number is the newest we have had from
        # that board, or one from just before it. Numbers go round from 255 to
        # 0, so "how far behind" is counted round the same circle.
        if who in _last:
            behind = (_last[who] - count) % 256
            if behind < 2 * WAITING:
                continue
        elif len(_last) >= KNOWN:
            # Too many boards to remember (each restart counts as a new one).
            # Start the list again rather than run out of memory.
            _last = {}
        _last[who] = count
        got.append((name, value))
    return got


def unit(v, lo, hi):
    """Squash a reading into 0..1, which is the range every channel carries."""
    if v < lo:
        v = lo
    if v > hi:
        v = hi
    return (v - lo) / (hi - lo)


level = 0        # how bright the LEDs are, 0..9
shown = -1       # what they were last set to, so they are only redrawn on a change
fading = False   # True after a flash: the level drops by itself

while True:
    # --- things that vary: printed every pass, so rattle always has a value
    print("tilt_x,", unit(accelerometer.get_x(), -1000, 1000))
    print("tilt_y,", unit(accelerometer.get_y(), -1000, 1000))
    # The sensor reads 0..255, but indoors it rarely gets past 40, so 0..255
    # left light stuck near 0. Scaled to 0..40, a lit room reads near 1 and a
    # cupped hand near 0. Raise the 40 if your room is brighter than that.
    print("light,", unit(display.read_light_level(), 0, 40))

    # --- things that happen: printed only when they do, so hit() fires once
    #
    # Sent three times over. A varying channel that loses a line is corrected
    # 20ms later by the next one, but a button press only happens once, and
    # some boards drop the odd character on the way to the host. Three copies
    # arrive inside a single pass of your loop, and hit() is idempotent, so
    # they still count as one press however many of them survive.
    if button_a.was_pressed():
        say("a")
    if button_b.was_pressed():
        say("b")
    if accelerometer.was_gesture("shake"):
        say("shake")
    if pin_logo.is_touched():
        say("logo")

    # --- things rattle tells us: send("flash") and send("glow", 0.5)
    #
    # Add your own here. The name is whatever the program sends, and value is
    # the number that came with it, 0..1 (a bare send("flash") is worth 1).
    shout_again()    # repeats of earlier messages first, then anything new
    for name, value in heard():
        if name == "flash":
            level = 9
            fading = True
        elif name == "glow":
            level = int(unit(value, 0, 1) * 9 + 0.5)
            fading = False
        else:
            # Not a name this board acts on, so it is for the room. flash and
            # glow stay here: they are about this board's own lights.
            shout(name, value)

    # --- things the room tells us: what other boards shouted
    #
    # They go up the cable and nowhere else, so hit("ana_go") is true on this
    # laptop. A message from the room is never shouted again from here; if it
    # were, two boards would pass it back and forth for ever.
    #
    # The room does not touch this board's lights unless you say so. To let it,
    # add names here, just as above. This flashes for anybody's ..._flash:
    #
    #     if name.endswith("_flash"):
    #         level = 9
    #         fading = True
    for name, value in overheard():
        tell(name, value)
    if level != shown:
        display.show(Image(":".join([str(level) * 5] * 5)))
        shown = level
    if fading and level > 0:
        level -= 1    # one step a pass: a flash is gone in about a fifth of a second

    # 20ms is 50 readings a second, which is far finer than any beat you will
    # play. Slower is fine; much faster only floods the cable.
    sleep(20)
