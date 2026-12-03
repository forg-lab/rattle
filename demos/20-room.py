# 20 - room
#
# For when the address has ?room in it and other people are at the same one.
# Three calls, and two of them you know from the micro:bit:
#
#   send("name", 0.7)   publish a channel to the room
#   mb("name", lo, hi)  read one - yours or anybody's - mapped onto a range
#   hit("name")         True once, each time somebody sends it
#
# The tempo comes from the room, and so does the downbeat: press Run and it
# waits for the room's next bar line, so everyone's bar 1 is the same bar 1.
# every() and seq() count the room's beats too, which is why the chord below
# changes for all of you at once without a single message being sent.
#
# What you send is heard ONE BEAT LATER - by everyone, you included, and on
# the same beat. A message needs time to cross the room, so a send is for the
# next beat rather than this one, and nobody gets it early: not even you.
# send("go", delay=4) gives four beats' notice instead; delay=0 gives none,
# and then you hear it now and the room hears it late. Try it and listen.
#
# Alone, or with no ?room, it still plays: send() reaches your own loops at
# once, and a channel nobody has sent reads 0 - the bottom of every range.

# one chord every 8 beats; the whole room is on the same one
roots = seq([45, 41, 48, 43], 8)


@live_loop("me")
def me():
    # CHANGE "bright" to a name of your own, or share it and fight over it.
    # The slider is yours; what it sets is everybody's.
    send("bright", slider(0.35, 0, 1, label="bright"))
    # Once every 4 bars, say so - on the LAST beat of the four, because it
    # lands a beat later: that puts the bell on the bar line, for the room.
    if every(16, 15):
        send("go")
    sleep(0.5)


@live_loop("pad", sync="me")
def pad():
    use_synth("tri")
    root = roots(beat())
    # whoever sent "bright" last is holding this filter
    play([root, root + 7, root + 15], release=3.5, amp=0.16,
         cutoff=mb("bright", 55, 100), room=0.6)
    sleep(4)


@live_loop("pulse", sync="me")
def pulse():
    use_synth("pluck")
    root = roots(beat())
    play(root + 12 + choose([0, 3, 7, 10]), release=0.3, amp=0.22,
         cutoff=mb("bright", 70, 115), pan=rrand(-0.5, 0.5))
    sleep(0.5)


@live_loop("bell", sync="me")
def bell():
    # True on the beat the send was for, on every machine at once. If two
    # of you send "go" for the same beat, that is still one bell each.
    if hit("go"):
        sample("cowbell", amp=0.25)
        circle(r=0.05, vr=0.6, life=2, fill=0, hue=0.12)
    sleep(0.25)
