# 22 - micro:bit radio
#
# The boards can talk to each other. Each one has a small radio in it, and
# controller.py uses it to pass messages round the room: no wifi, no server,
# just the boards.
#
#   send("ana_call")   (if your name is ana) goes down your cable to your board, which shouts it
#                      across the room by radio
#   hit("ana_call")    is then true on every other laptop whose board heard it
#
# FIRST, change the two lines below:
#
#   ME        your own name, in small letters. Everybody in the room shares
#             one set of names, so yours go on the front of everything you
#             send: ana_call, ana_note. Two people with the same name here
#             would be playing each other's parts, so do not leave it as
#             "yourname".
#   FRIENDS   the people you want to hear. Ask them what they put for ME.
#
# What it does:
#
#   every 8 beats     you play a bell and send ME_call; when a friend's call
#                     arrives, you answer it with a quieter, higher bell
#   A                 plays a note chosen by the tilt, and sends ME_note with
#                     the tilt in it; a friend's note plays here on a pluck
#   B                 sends ME_flash and flashes your own board
#
# Every board in the room has to be running a controller.py new enough to have
# the radio in it, and they all need the same GROUP number at the top of it.
# Flash yours again if it was set up before this demo existed:
#
#   https://github.com/forg-lab/rattle/blob/main/microbit/controller.py
#
# then click "micro:bit" in the header above and pick the board.
#
# There is no shared beat. Each laptop keeps its own time, and a message is
# heard on the next pass of the loop that asks for it. So send things that
# happen (a call, a note, a go), and answer them; do not expect two laptops'
# kicks to line up.
#
# Without a micro:bit this still runs. You hear your own bell and the drums,
# the log says once that nobody heard the sends, and no friend ever calls.

ME = "yourname"
FRIENDS = ["ben", "cy"]

use_bpm(100)

notes = scale("d3", "minor_pentatonic", num_octaves=2)


@live_loop("drums")
def drums():
    sample("bd", amp=0.6)
    sleep(1)
    sample("hat", amp=0.2)
    sleep(1)


@live_loop("call", sync="drums")
def call():
    # Your call. One message every 8 beats is nothing to a radio; one every
    # sixteenth from thirty people would be a traffic jam.
    use_synth("pluck")
    play(notes[4], release=1.2, amp=0.5)
    send(ME + "_call")
    sleep(8)


@live_loop("answer", sync="drums")
def answer():
    # Everybody else's calls. Each friend gets a different note, so you can
    # hear who it was.
    use_synth("pluck")
    for i in range(len(FRIENDS)):
        if hit(FRIENDS[i] + "_call"):
            play(notes[5 + i % 4] + 12, release=0.8, amp=0.3)
    sleep(0.25)


@live_loop("mine", sync="drums")
def mine():
    # a fine sleep, so a press lands close to where you pressed it
    if hit("a"):
        use_synth("saw")
        play(notes[int(mb("tilt_x", 0, 7))], release=0.3, amp=0.4, cutoff=90)
        # The tilt goes along as the value, so friends hear the note you
        # played. It never drops to 0: a 0 is not a hit.
        send(ME + "_note", mb("tilt_x", 0.1, 1))
    if hit("b"):
        send(ME + "_flash")
        send("flash")
    sleep(0.125)


@live_loop("theirs", sync="drums")
def theirs():
    use_synth("pluck")
    for friend in FRIENDS:
        if hit(friend + "_note"):
            # the value they sent, turned back into a place in the scale
            play(notes[int(mb(friend + "_note", 0, 7))] + 12, release=0.5, amp=0.35)
    sleep(0.125)


# Something to try: a friend's B sends ben_flash, and nothing here listens for
# it yet. Your board hears it all the same, and passes it up the cable. Flash
# your own board when it comes:
#
#   @live_loop("lights", sync="drums")
#   def lights():
#       for friend in FRIENDS:
#           if hit(friend + "_flash"):
#               send("flash")
#       sleep(0.125)
#
# send("flash") stays on your own board: flash and glow are never passed on.
