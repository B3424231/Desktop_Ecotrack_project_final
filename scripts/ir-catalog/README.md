# Built-in IR display catalog

IR Studio loads the bundled public/js/ir-code-catalog.js offline. Each of the 18
registered protocols has three generated cooling examples (18, 24 and 28 Celsius,
automatic fan). These are command examples for the displayed model, never captured
remote records. Browsing the catalog does not queue commands or write cloud data.

ESPHome 2026.10.2 supplies TCL112AC, DAIKIN, GREE (generic), MIDEA,
MITSUBISHI_AC, FUJITSU_AC, TOSHIBA_AC (generic), and WHIRLPOOL_AC (DG11J13A).
IRremoteESP8266 2.9.0 supplies the ten remaining exact variants. Every entry links
to its encoder, and sources.json pins the source files with SHA-256 hashes.

The offline recorder runs the original ESPHome transmission methods, replacing
only the hardware output with an in-memory timing recorder. It omits terminal idle
time from ESPHome frames. Generated frames are checked by IRremote's exact protocol
decoder. ESPHome Daikin omits IRremote's five-zero leader, so its original three
packets are instead parsed and verified against their packet boundaries and
checksums. Displayed timing data is not changed to add that leader.

DAIKIN64 and WHIRLPOOL_AC examples leave the power toggle clear and are labeled
power unchanged. Other examples request power ON. These examples do not establish
the measured state of an actual AC, nor verify compatibility with every model.

Regenerate on Windows using Zig 0.15.2 and the installed IRremoteESP8266 2.9.0
source tree (including its test/IRsend_test.h header):

    venv/Scripts/python.exe scripts/generate_ir_catalog.py --compiler C:/path/to/zig.exe --irremote-root C:/path/to/IRremoteESP8266

Add --check to rebuild and compare without replacing the bundle. Compiler outputs
and fetched ESPHome sources stay in the temporary cache. No compiler or network
connection is needed to view the codes in the app.

Upstream sources and licenses:
- ESPHome, MIT: https://github.com/esphome/esphome/tree/2026.10.2
- IRremoteESP8266, LGPL-2.1: https://github.com/crankyoldgit/IRremoteESP8266/tree/v2.9.0

Generator compatibility: Zig's undefined-shift sanitizer is disabled because the
upstream IRremote 64-bit reverseBits routine shifts a consumed zero input by 64.
The encoders and generated waveforms are otherwise unchanged.
