// rattle over Bluetooth - a MakeCode program for a micro:bit on a battery pack
//
// controller.py talks to rattle down the USB cable. This does the same job
// with no cable: put it on a board, run the board from batteries, and click
// "bluetooth" in rattle's header. mb(), hit() and send() work exactly as they
// do over the cable.
//
// It is MakeCode, not MicroPython, because MicroPython on the micro:bit
// cannot use Bluetooth. Two things follow from that:
//
//   - a board runs this OR controller.py, not both
//   - Bluetooth and the radio cannot be on together, so a board running this
//     does not hear the other boards in the room
//
// Setting up a board:
//
//   1. Open https://makecode.microbit.org and start a new project.
//   2. Extensions (under the gear, or at the bottom of the block list) ->
//      "bluetooth". It asks to remove "radio": say yes.
//   3. Gear -> Project Settings -> turn on
//      "No Pairing Required: Anyone can connect via Bluetooth" -> Save.
//      Without it the browser cannot connect.
//   4. Switch the editor to JavaScript (top of the page), select everything,
//      and paste this whole file over it.
//   5. Download, and copy the .hex onto the MICROBIT drive.
//
// What it sends, and what it hears, are the same as controller.py:
//
//   tilt_x, tilt_y   tilt left/right and away/toward, 0..1
//   light            how much light falls on the LEDs, 0..1
//   a, b             button A or B was pressed
//   shake            the board was shaken
//
//   send("flash")       the LEDs flash, and fade out by themselves
//   send("glow", 0.5)   the LEDs hold that brightness until told again
//
// One difference: Bluetooth carries far less than a cable, so a reading is
// sent only when it has changed, about ten times a second at most.

let connected = false
let level = 0        // how bright the LEDs are, 0..255
let shown = -1       // what they were last set to
let fading = false   // true after a flash: the level drops by itself
let lastX = -1
let lastY = -1
let lastLight = -1

// Squash a reading into 0..1, which is the range every channel carries,
// rounded to two places so a steady hand sends nothing.
function unit(v: number, lo: number, hi: number): number {
    return Math.round((Math.constrain(v, lo, hi) - lo) / (hi - lo) * 100) / 100
}

// One reading or trigger, as a name,value line.
function say(name: string, value: number) {
    if (connected) {
        bluetooth.uartWriteLine(name + "," + value)
    }
}

bluetooth.startUartService()

bluetooth.onBluetoothConnected(function () {
    connected = true
    // so rattle is told everything once, straight away
    lastX = -1
    lastY = -1
    lastLight = -1
})

bluetooth.onBluetoothDisconnected(function () {
    connected = false
})

// --- things that happen
input.onButtonPressed(Button.A, function () {
    say("a", 1)
})
input.onButtonPressed(Button.B, function () {
    say("b", 1)
})
input.onGesture(Gesture.Shake, function () {
    say("shake", 1)
})

// --- things rattle tells us: send("flash") and send("glow", 0.5)
//
// Add your own names here.
bluetooth.onUartDataReceived(serial.delimiters(Delimiters.NewLine), function () {
    let line = bluetooth.uartReadUntil(serial.delimiters(Delimiters.NewLine))
    let comma = line.indexOf(",")
    if (comma < 1) {
        return
    }
    let name = line.substr(0, comma)
    let value = parseFloat(line.substr(comma + 1))
    if (name == "flash") {
        level = 255
        fading = true
    } else if (name == "glow") {
        level = Math.round(Math.constrain(value, 0, 1) * 255)
        fading = false
    }
})

// every LED on, at brightness 0: after this only the brightness changes
led.setBrightness(0)
for (let x = 0; x < 5; x++) {
    for (let y = 0; y < 5; y++) {
        led.plot(x, y)
    }
}

let pass = 0
basic.forever(function () {
    // --- things that vary: sent when they change, taking turns so no one
    // pass sends more than one line
    pass += 1
    if (pass % 2 == 0) {
        let x = unit(input.acceleration(Dimension.X), -1000, 1000)
        if (x != lastX) {
            say("tilt_x", x)
            lastX = x
        }
    } else if (pass % 10 == 5) {
        // Indoors the sensor rarely gets past 40 of its 255, so 0..40 it is.
        let light = unit(input.lightLevel(), 0, 40)
        if (light != lastLight) {
            say("light", light)
            lastLight = light
        }
    } else {
        let y = unit(input.acceleration(Dimension.Y), -1000, 1000)
        if (y != lastY) {
            say("tilt_y", y)
            lastY = y
        }
    }

    // --- the lights
    if (level != shown) {
        led.setBrightness(level)
        shown = level
    }
    if (fading && level > 0) {
        level = Math.max(0, level - 51)    // a flash is gone in a quarter of a second
    }
    basic.pause(50)
})
