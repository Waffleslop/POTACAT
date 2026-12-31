'use strict';

// Rig setup notes — the menu settings a radio needs before POTACAT can drive
// it, shown in the rig editor behind "Setup instructions".
//
// Why a table: every one of these was a support thread first. The radio
// accepts CAT fine and then silently ignores the thing that matters (an
// FTDX10 whose PC KEYING doesn't name the line POTACAT drives sends no CW; an
// Icom addressed on the wrong CI-V address answers nothing; a generic "Yaesu"
// model sends a CW command the radio rejects). Nothing in the log says so, so
// the answer has to be in front of the operator while they set the rig up.
//
// Rules for entries:
//   - Only what a real station confirmed, or what POTACAT itself decides.
//     Each note names where it came from (`source`).
//   - A value POTACAT chooses is never typed into the text. Write a
//     {placeholder} and let resolveSetupNotes() fill it from the same
//     resolver the keying code uses, so the note cannot disagree with what
//     POTACAT actually drives — and it follows the dropdown when the
//     operator changes it.
//   - Scope tightly (models / brands / radio types / platform). An
//     IC-7300 owner must never be shown a Flex note (the rig-scoped UI rule).
//
// Placeholders: {mainKeyLine} {keyPortLine} {civAddr} {model} {linuxUser} {icomCivMenu}
//
// Pure: no Electron, no I/O. main.js supplies the model table entry and the
// platform; test/rig-setup-notes-test.js checks every entry.

const { resolveCwKeyPins, resolveKeyPortPins, keyLineLabel } = require('./cw-key-line');
const { familyFromCatTarget } = require('./rig-family');

const LEVELS = ['required', 'recommended', 'tip'];

// Rig-editor radio types (renderer/index.html input[name="radio-type"]).
const SERIAL_TYPES = ['serialcat', 'icom', 'hamlib'];
// The CI-V address note is for the paths where POTACAT sends to the address
// it was given. Not 'icom-network': over the LAN the radio announces its own
// CI-V address at login and POTACAT uses it, so any address works there.
const ICOM_CIV_TYPES = ['icom', 'civ-tcp'];

// Where an Icom keeps its CI-V items ({icomCivMenu}). Most Icoms reach them
// from MENU; the IC-7100 has no MENU > SET: SET is its own key on the
// controller. Each path read in the maker's manual:
//   IC-7100: Full Manual rev 5, PDF p.311 [17-2] (push SET on the controller
//     to enter the Set mode) and PDF p.334 [17-25] (Connectors > CI-V >
//     CI-V Address, default 88h).
//   Default, checked on: IC-7610 Basic Manual rev 10 PDF p.59 [8-7] and
//     IC-7300 MK II Basic Manual rev 2c PDF p.58, both MENU > SET >
//     Connectors > CI-V. A model not listed keeps the default.
const ICOM_CIV_MENU_DEFAULT = 'MENU → SET → Connectors → CI-V';
const ICOM_CIV_MENU_PATHS = {
  'IC-7100': 'push SET on the controller → Connectors → CI-V',
};
function icomCivMenuPath(model) {
  return ICOM_CIV_MENU_PATHS[String(model || '')] || ICOM_CIV_MENU_DEFAULT;
}

const NOTES = [
  {
    id: 'ftdx10-pc-keying',
    level: 'required',
    feature: 'CW',
    applies: { models: ['FTDX10'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Set PC KEYING to the line POTACAT keys',
    steps: [
      'On the radio: MENU → CW SETTING → PC KEYING → {keyPortLine}.',
      'In POTACAT: set CW Key Port (Settings → ECHOCAT) to the radio\'s second USB COM port — the "Standard" port, not the "Enhanced" CAT port.',
    ],
    why: 'POTACAT keys CW by switching {keyPortLine} on that port. If PC KEYING names a different line, the radio ignores it and no CW goes out.',
    source: 'Operator report, September 2026',
  },
  {
    id: 'ftx1-pc-keying',
    level: 'required',
    feature: 'CW',
    applies: { models: ['FTX-1 Field', 'FTX-1 Optima'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Set PC KEYING and use the Standard COM port for CW',
    steps: [
      'On the radio: MENU → CW SETTING → MODE CW → PC KEYING → {keyPortLine} (it is OFF from the factory).',
      'In POTACAT: set CW Key Port (Settings → ECHOCAT) to the radio\'s "Standard COM Port" (CAT-2), not the "Enhanced COM Port" that carries CAT.',
    ],
    why: 'The FTX-1 takes CW keying on the Standard COM port, and only on the line PC KEYING names. With PC KEYING off, or the line switched on the CAT port, no CW goes out.',
    source: 'FTX-1 CAT Operation Reference Manual 2508-C p.2',
  },
  {
    id: 'ft710-pc-keying',
    level: 'required',
    feature: 'CW',
    applies: { models: ['FT-710'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Set PC KEYING and use the Standard COM port for CW',
    steps: [
      'On the radio: MENU → CW SETTING → MODE CW → PC KEYING → {keyPortLine} (it is OFF from the factory).',
      'In POTACAT: set CW Key Port (Settings → ECHOCAT) to the radio\'s "Standard COM Port" (CAT-2), not the "Enhanced COM Port" (CAT-1) that carries CAT. Keep PTT on CAT: Transmit (PTT) "Over CAT" on serial CAT, PTT Port "-- none (PTT via CAT) --" on Hamlib.',
    ],
    why: 'The FT-710 takes CW keying on the Standard COM port, and only on the line PC KEYING names. With PC KEYING off, or the CW Key Port on the Enhanced port, no CW goes out.',
    source: 'FT-710 Operation Manual EH080H201 (2307N) p.74; FT-710 CAT Operation Manual 2306-C p.2',
  },
  {
    id: 'ft891-pc-keying',
    level: 'required',
    feature: 'CW',
    applies: { models: ['FT-891'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Set PC KEYING and use the second USB port for CW',
    steps: [
      'On the radio: menu 07-12 PC KEYING → {keyPortLine}. Turn BK-IN on.',
      'In POTACAT: set CW Key Port (Settings → ECHOCAT) to the radio\'s second USB port ("Standard"; on Linux the one ending if01-port0).',
    ],
    why: 'The FT-891 sends typed CW through the key port. The CAT port only carries rig control.',
    source: 'KM4CFT, July 2026',
  },
  {
    id: 'icom-usb-keying-cw',
    level: 'required',
    feature: 'CW',
    applies: { models: ['IC-7300', 'IC-7300 MK II', 'IC-705', 'IC-7610'], radioTypes: ['icom'] },
    title: 'Match USB Keying (CW) to POTACAT',
    steps: [
      'On the radio: MENU → SET → Connectors → USB SEND/Keying → USB Keying (CW) → {mainKeyLine}.',
    ],
    why: 'POTACAT keys CW by switching {mainKeyLine} on the USB port. Change "CW keying line" below if your radio is set to the other one.',
    source: 'KQ3Q and KM4CFT, April 2026',
  },
  {
    // #221: over Icom Network (RS-BA1) the transmit audio arrives on the LAN.
    // With DATA MOD left on USB or MIC the radio keys with 0 W. Only the MK II
    // is listed: its path is the reporter's; add a model once its menu is confirmed.
    // Icom IC-7300MK2 CI-V Reference Guide rev 0 p.9 agrees: DATA MOD sits
    // under SET > Connectors > MOD Input and has a LAN value (00 85, 05=LAN).
    id: 'icom-network-data-mod-lan',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['IC-7300 MK II'], radioTypes: ['icom-network'] },
    title: 'Set DATA MOD to LAN for transmit audio over the network',
    steps: [
      'On the radio: MENU → SET → Connectors → MOD Input → DATA MOD → LAN.',
    ],
    why: 'Over the network the transmit audio reaches the radio on the LAN. With DATA MOD on any other input, the radio keys with 0 W out.',
    source: 'KJ5CHK, November 2026',
  },
  // --- Data-mode transmit audio over the radio's USB cable ----------------
  // FT8/FT4 (JTCAT), Winlink ARDOP and SSTV put an Icom in its DATA mode
  // (USB-D, or FM-D for packet), and a Yaesu FT-857/817/818 in DIG (or PKT
  // for packet): lib/codecs/civ-codec.js, lib/codecs/yaesu-legacy-codec.js.
  // Every path and factory value below was read in the maker's manual; the
  // page is the PDF page.
  {
    // Icom IC-7300 Full Manual rev 12b p.126 (DATA MOD, default ACC; options
    // MIC, ACC, MIC,ACC, USB, MIC,USB; applies to all three data modes) and
    // p.125 (USB MOD Level, 0-100%, default 50%). Icom IC-7300 Basic Manual
    // rev 12 p.64 (same items, menu MENU > SET > Connectors). No "MOD Input"
    // level on the original IC-7300: DATA MOD sits directly under Connectors.
    id: 'ic7300-data-mod-usb',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['IC-7300'], radioTypes: ['icom', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA MOD to USB for FT8, Winlink and SSTV',
    steps: [
      'On the radio: MENU → SET → Connectors → DATA MOD → USB. From the factory it is ACC.',
      'MENU → SET → Connectors → USB MOD Level sets how strong that audio is (factory 50%). Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
    ],
    why: 'POTACAT sends FT8, Winlink and SSTV in the DATA modes (USB-D, FM-D). In a DATA mode the IC-7300 takes its transmit audio from the input DATA MOD names, which is the rear ACC socket out of the box, so audio over the USB cable never reaches the transmitter and the radio keys with 0 W. If your interface is on the ACC socket instead (a SignaLink, for example), leave DATA MOD on ACC.',
    source: 'Icom IC-7300 Full Manual rev 12b p.125-126; Basic Manual rev 12 p.64',
  },
  {
    // Icom IC-7300MK2 CI-V Reference Guide rev 0 p.9: set-mode group
    // "SET > Connectors > MOD Input" holds USB MOD Level (00 81), DATA OFF MOD
    // (00 84) and DATA MOD (00 85, values MIC, USB, ACC, MIC,USB, MIC,ACC,
    // LAN). The same page confirms the LAN option the network note uses. The
    // guide gives no factory value, so this note does not state one.
    id: 'ic7300mk2-data-mod-usb',
    level: 'recommended',
    feature: 'Audio',
    applies: { models: ['IC-7300 MK II'], radioTypes: ['icom', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA MOD to USB for FT8, Winlink and SSTV',
    steps: [
      'On the radio: MENU → SET → Connectors → MOD Input → DATA MOD → USB.',
      'In the same MOD Input menu, USB MOD Level sets how strong that audio is. Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
    ],
    why: 'POTACAT sends FT8, Winlink and SSTV in the DATA modes. In a DATA mode the radio takes its transmit audio from the input DATA MOD names; on any input but USB, audio over the USB cable never reaches the transmitter and the radio keys with 0 W.',
    source: 'Icom IC-7300MK2 CI-V Reference Guide rev 0 p.9',
  },
  {
    // Icom IC-7100 Full Manual rev 5 p.333: Connectors > USB MOD Level
    // (default 50%), DATA MOD (default ACC; MIC, ACC, MIC,ACC, USB), DATA OFF
    // MOD (default MIC,ACC). p.56: Mode icon > SSB/AM/FM > DATA selects the
    // data modes. p.343: packet runs in a data mode. p.344: 9600 bps in FM
    // data only from pin 3 of [DATA2], with Connectors > 9600bps Mode ON.
    // Set mode is entered with SET on the controller (p.344 steps).
    id: 'ic7100-data-mod-usb',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['IC-7100'], radioTypes: ['icom', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA MOD to USB for FT8, Winlink and SSTV',
    steps: [
      'On the controller push SET, then: Connectors → DATA MOD → USB. From the factory it is ACC.',
      'Connectors → USB MOD Level sets how strong that audio is (factory 50%). Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
      'Winlink packet over the USB cable runs at 1200 bps. The radio sends 9600 bps only through pin 3 of its DATA2 socket, with Connectors → 9600bps Mode set to ON.',
    ],
    why: 'POTACAT sends FT8, Winlink and SSTV in the DATA modes (USB-D, FM-D). In a DATA mode the IC-7100 takes its transmit audio from the input DATA MOD names, which is the ACC socket out of the box, so audio over the USB cable never reaches the transmitter and the radio keys with 0 W.',
    source: 'Icom IC-7100 Full Manual rev 5 p.56, p.333, p.343-344',
  },
  {
    // Icom IC-7610 Basic Manual rev 10 p.57-58: MENU > SET > Connectors >
    // MOD Input: USB MOD Level and LAN MOD Level default 50%; DATA1 MOD
    // default ACC, DATA2 MOD default USB, DATA3 MOD default MIC, USB. p.57:
    // USB AF/IF Output > Output Select default AF. POTACAT selects DATA1 (cmd
    // 1A 06 01) unless the radio has reported DATA2/3 (civ-codec _dataByte).
    // Over Icom Network POTACAT switches DATA1 MOD to LAN itself
    // (ICOM_NETWORK_DATA_MOD_SPECS in main.js), so this note is USB-only.
    id: 'ic7610-data1-mod-usb',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['IC-7610'], radioTypes: ['icom', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA1 MOD to USB for FT8, Winlink and SSTV',
    steps: [
      'On the radio: MENU → SET → Connectors → MOD Input → DATA1 MOD → USB. From the factory it is ACC.',
      'POTACAT puts the radio in DATA1. If you run it in DATA2 or DATA3 yourself, set that item instead (factory: DATA2 MOD is USB, DATA3 MOD is MIC, USB).',
      'In the same MOD Input menu, USB MOD Level sets how strong that audio is (factory 50%). Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
      'For receive audio, leave MENU → SET → Connectors → USB AF/IF Output → Output Select on AF (the factory setting).',
    ],
    why: 'In a DATA mode the IC-7610 takes its transmit audio from the input that mode\'s DATA MOD item names. DATA1 takes the ACC socket out of the box, so FT8, Winlink and SSTV audio over the USB cable never reaches the transmitter and the radio keys with 0 W.',
    source: 'Icom IC-7610 Basic Manual rev 10 p.57-58',
  },
  {
    // #892: Icom IC-9700 Advanced Manual rev 3 p.4-4 (MENU > SET > Connectors >
    // MOD Input > DATA OFF MOD) and p.7-8 (DATA MOD, USB MOD Level among the
    // preset items). Icom IC-9700 CI-V Reference Guide rev 4 p.7: MOD Input
    // holds USB MOD Level (01 13), DATA OFF MOD (01 15) and DATA MOD (01 16,
    // values MIC, ACC, MIC,ACC, USB, MIC,USB, LAN). Neither gives a factory
    // value, so this note does not state one. Over Icom Network POTACAT sets
    // DATA MOD to LAN itself (lib/icom-network-data-mod.js), so USB-only.
    id: 'ic9700-data-mod-usb',
    level: 'recommended',
    feature: 'Audio',
    applies: { models: ['IC-9700'], radioTypes: ['icom', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA MOD to USB for FT8, Winlink, APRS and SSTV',
    steps: [
      'On the radio: MENU → SET → Connectors → MOD Input → DATA MOD → USB.',
      'In the same MOD Input menu, USB MOD Level sets how strong that audio is. Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
    ],
    why: 'POTACAT sends FT8, Winlink, APRS and SSTV in the DATA modes (USB-D, FM-D). In a DATA mode the IC-9700 takes its transmit audio from the input DATA MOD names; on any input but USB, audio over the USB cable never reaches the transmitter and the radio keys with 0 W. If your interface is on the ACC socket instead (a SignaLink, for example), leave DATA MOD on ACC.',
    source: 'Icom IC-9700 Advanced Manual rev 3 p.4-4, p.7-8; CI-V Reference Guide rev 4 p.7',
  },
  {
    // Yaesu FT-857D Operating Manual EH007M108 p.107: No-038 DIG MODE,
    // RTTY-L/RTTY-U/PSK31-L/PSK31-U/USER-L/USER-U, default RTTY-L. p.106:
    // No-037 DIG GAIN, 0-100, default 50. p.113: No-071 PKT1200 (default 50),
    // No-073 PKT RATE (1200/9600, default 1200). p.67-68: menu entry by
    // holding FUNC one second, No-001 EXT MENU ON first, and USER-U for
    // USB-side digital work. Only the FT-857 model: the FT-897 manual has not
    // been checked.
    id: 'ft857-dig-mode-user-u',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['FT-857'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DIG MODE to USER-U for FT8, Winlink and SSTV',
    steps: [
      'Hold FUNC for one second to open the menu. If the menu stops before No-038, first set No-001 EXT MENU to ON.',
      'Menu No-038 DIG MODE → USER-U. From the factory it is RTTY-L, which transmits on the lower sideband.',
      'Menu No-037 DIG GAIN sets the level of the audio coming in for DIG (factory 50). Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
      'For Winlink packet with "Packet mode on the radio" set to FM data, POTACAT uses PKT mode: Menu No-073 PKT RATE must match the packet speed in Settings > Station > Winlink (factory 1200 on both), and No-071 PKT1200 sets the 1200 bps input level (factory 50).',
      'Hold FUNC for one second to save and leave the menu.',
    ],
    why: 'POTACAT puts the FT-857 in DIG for FT8, Winlink ARDOP and SSTV, and DIG follows the DIG MODE menu. On the factory RTTY-L it transmits on the lower sideband, so FT8 goes out upside down and nobody decodes it. USER-U is plain upper sideband.',
    source: 'Yaesu FT-857D Operating Manual EH007M108 p.67-68, p.106-107, p.113',
  },
  {
    // Yaesu FT-818ND Operating Manual E13772004 2003u-ES-1 p.59 (also table
    // p.55): Menu #26 DIG MODE, RTTY/PSK31-L/PSK31-U/USER-L/USER-U, default
    // RTTY (LSB); #25 DIG MIC, 0-100, default 50. p.62: #39 PKT MIC (1200 bps
    // input level, default 50), #40 PKT RATE (1200/9600, default 1200).
    // p.38: USER-U for USB-side digital. The menu key is a glyph in the PDF,
    // so this note names no key. FT-817 numbers are not checked against an
    // FT-817 manual, so the note says they are the FT-818's.
    id: 'ft818-dig-mode-user-u',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['FT-817/818'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DIG MODE to USER-U for FT8, Winlink and SSTV',
    steps: [
      'These menu numbers are from the FT-818ND manual. On an FT-817 check the number against its own manual.',
      'Menu #26 DIG MODE → USER-U. From the factory it is RTTY, which transmits on the lower sideband.',
      'Menu #25 DIG MIC sets the level of the audio coming in for DIG (factory 50). Adjust it, or POTACAT\'s transmit level, so the ALC meter just moves.',
      'For Winlink packet with "Packet mode on the radio" set to FM data, POTACAT uses PKT mode: Menu #40 PKT RATE must match the packet speed in Settings > Station > Winlink (factory 1200 on both), and #39 PKT MIC sets the 1200 bps input level (factory 50).',
    ],
    why: 'POTACAT puts the radio in DIG for FT8, Winlink ARDOP and SSTV, and DIG follows the DIG MODE menu. On the factory RTTY setting it transmits on the lower sideband, so FT8 goes out upside down and nobody decodes it. USER-U is plain upper sideband.',
    source: 'Yaesu FT-818ND Operating Manual E13772004 p.38, p.55, p.59, p.62',
  },
  {
    // FT-891 Operating Manual 1611A, PDF p.55 (menu table): 08-12 DATA BFO,
    // USB/LSB, default LSB. FT-891 CAT reference 1909-C, PDF p.9: EX0812 DATA
    // BFO 0: USB 1: LSB; PDF p.12: MD codes 8 and C are DATA, sideband per
    // menu 0812. POTACAT sends MD0C for DIGU (lib/cat.js), so the radio picks
    // the side from this menu.
    id: 'ft891-data-bfo-usb',
    level: 'required',
    feature: 'Digital modes',
    applies: { models: ['FT-891'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set DATA BFO to USB',
    steps: [
      'On the radio: menu 08-12 DATA BFO, set it to USB.',
    ],
    why: 'The FT-891 takes the DATA mode\'s sideband from menu 08-12, and the factory setting is LSB. POTACAT asks for DATA and the radio picks the side, so FT8 and Winlink go out on LSB until this is changed.',
    source: 'FT-891 Operating Manual 1611A, PDF p.55; FT-891 CAT reference 1909-C, PDF p.9 and p.12',
  },
  {
    id: 'icom-civ-address',
    level: 'recommended',
    feature: 'CAT',
    applies: { brands: ['Icom'], radioTypes: ICOM_CIV_TYPES, requiresCivAddr: true },
    title: 'Leave the CI-V address at {civAddr}',
    steps: [
      'On the radio: {icomCivMenu} → CI-V Address → {civAddr} (the {model} default).',
    ],
    why: 'An Icom ignores every command addressed to a different CI-V address. The connection looks healthy and the radio does nothing.',
    source: 'K3FZT and W3AOK, IC-7760, September 2026',
  },
  {
    // Icom IC-7300 Full Manual rev 12b p.12-10, 12-11 (PDF p.126-127): two baud
    // items under MENU > SET > Connectors > CI-V. "CI-V Baud Rate" stops at
    // 19200. "CI-V USB Baud Rate" (default Auto) goes to 115200 and is valid
    // only when "CI-V USB Port" is "Unlink from [REMOTE]" (the default) (#1356).
    id: 'icom-scope-baud',
    level: 'recommended',
    feature: 'Band scope',
    applies: { models: ['IC-7300'], radioTypes: ['icom'] },
    title: 'For the band scope, use 115200 baud',
    steps: [
      'On the radio: MENU → SET → Connectors → CI-V → CI-V USB Port → Unlink from [REMOTE] (the factory setting).',
      'Then, in the same menu: CI-V USB Baud Rate → 115200 (not CI-V Baud Rate, which stops at 19200).',
      'In POTACAT: set Baud rate above to 115200 as well.',
    ],
    why: 'Over USB the IC-7300 sends its scope only at 115200. At 19200 it refuses, and the band scope stays empty while tuning still works. The CI-V USB Baud Rate item only works while CI-V USB Port is set to Unlink from [REMOTE].',
    source: 'Icom IC-7300 Full Manual rev 12b p.12-10, 12-11; W0EGR, IC-7300, October 2026',
  },
  {
    // Icom IC-7610 Basic Manual rev 10 p.8-7 (PDF p.59): MENU > SET >
    // Connectors > CI-V. "CI-V USB Baud Rate" (default Auto) is valid only
    // when "CI-V USB Port" is "Unlink from [REMOTE]" (the default). Linked to
    // [REMOTE], the USB port runs at the plain CI-V Baud Rate, which stops at
    // 19200 (straido, IC-7610, November 2026).
    id: 'ic7610-scope-baud',
    level: 'recommended',
    feature: 'Band scope',
    applies: { models: ['IC-7610'], radioTypes: ['icom'] },
    title: 'For the band scope, use 115200 baud',
    steps: [
      'On the radio: MENU → SET → Connectors → CI-V → CI-V USB Port → Unlink from [REMOTE] (the factory setting).',
      'Then, in the same menu: CI-V USB Baud Rate → 115200.',
      'In POTACAT: set Baud rate above to 115200 as well.',
    ],
    why: 'The scope needs 115200 over USB. The CI-V USB Baud Rate item only works while CI-V USB Port is set to Unlink from [REMOTE]; linked, the USB port follows the plain CI-V Baud Rate, which tops out at 19200, and POTACAT at 115200 cannot reach the radio.',
    source: 'Icom IC-7610 Basic Manual rev 10 p.8-7; straido, IC-7610, November 2026',
  },
  {
    id: 'pick-exact-model',
    level: 'recommended',
    feature: 'CAT',
    applies: { noModel: true, radioTypes: ['serialcat', 'icom', 'tcpcat'] },
    title: 'Choose your exact radio model',
    steps: [
      'Pick your radio in "Radio Model" above rather than leaving it unset.',
    ],
    why: 'Without a model POTACAT uses generic commands. Some radios reject them silently. An FT-891 on the generic Yaesu setting keyed the transmitter and sent no CW.',
    source: 'KM4CFT, FT-891, July 2026',
  },
  {
    id: 'cat-rate-matches',
    level: 'tip',
    feature: 'CAT',
    applies: { brands: ['Yaesu', 'Kenwood', 'Elecraft'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Radio CAT rate must equal the Baud rate here',
    steps: [
      'Find CAT RATE (Yaesu) or the COM/USB baud setting in the radio\'s menu and set the same value in POTACAT\'s Baud rate field.',
    ],
    why: 'A mismatch looks like a radio that never answers.',
    source: 'POTACAT support threads',
  },
  {
    id: 'ts2000-interface-ptt',
    level: 'recommended',
    feature: 'Digital modes',
    applies: { models: ['TS-2000'], radioTypes: ['serialcat', 'flrig', 'rigctldnet'] },
    title: 'With a SignaLink on ACC2, let the interface key the radio',
    steps: [
      'In POTACAT, set Transmit (PTT) to "The audio interface keys it (SignaLink, the radio\'s VOX)".',
      'Keep the SignaLink\'s own PTT cable to the radio connected; CAT still tunes and changes mode.',
    ],
    why: 'A CAT transmit command on the TS-2000 sends the front microphone, so the SignaLink\'s audio on the rear ACC2 jack never goes out and the mic is live during FT8.',
    source: 'AI4BN (#106) and WX4MWA, TS-2000 with a SignaLink USB',
  },
  {
    id: 'ft991-cat-rts',
    level: 'required',
    feature: 'CAT',
    applies: { models: ['FT-991/991A'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Set CAT RTS to DISABLE',
    steps: [
      "On Windows, first install the Silicon Labs CP210x USB to UART Bridge (VCP) driver, from Yaesu's FT-991A product page (Files tab) or Silicon Labs' VCP driver page. Without it no COM port appears for the radio.",
      'On the radio: MENU → 033 CAT RTS → DISABLE.',
      'In POTACAT, pick the "Enhanced COM Port" (Silicon Labs Dual CP2105), not the "Standard" one.',
      'On the radio: MENU → 031 CAT RATE must equal POTACAT\'s Baud rate (factory 4800).',
    ],
    why: 'On ENABLE (the factory setting) the radio ignores every CAT command unless the computer holds RTS high, and Test Connection says "No response from radio" on a port that opens fine.',
    source: 'KF0TDB, FT-991A, October 2026',
  },
  {
    // #1084: picking the X6100 selects FLRig (lib/rig-model-connection.js);
    // this says why, and warns an operator who chose Serial CAT by hand.
    id: 'x6100-through-flrig',
    level: 'recommended',
    feature: 'CAT',
    applies: { models: ['X6100'], radioTypes: ['serialcat', 'flrig'] },
    title: 'Connect the X6100 through FLRig',
    steps: [
      'Run FLRig and connect it to the X6100.',
      'In POTACAT, choose FLRig (a shared radio): host 127.0.0.1 when FLRig runs on this computer, port 12345 (FLRig\'s default).',
    ],
    why: 'The X6100 does not answer Serial CAT (Kenwood / Yaesu). FLRig is the path X6100 owners have proven; pointing Hamlib straight at its serial port has been slow or failed to change frequency for some.',
    source: 'POTACAT user guide, Xiegu X6100 / X6200 section',
  },
  {
    // Same CP2105 USB bridge as the FT-991A (Casey Q&A 2026-11-04): Windows
    // shows no COM port at all until the Silicon Labs driver is installed.
    id: 'yaesu-cp210x-driver',
    level: 'recommended',   // a radio that already connects has it; no red badge for them
    feature: 'CAT',
    applies: { models: ['FT-891', 'FT-710', 'FTDX10'], platforms: ['win32'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Install the Silicon Labs CP210x driver',
    steps: [
      "Install the Silicon Labs CP210x USB to UART Bridge (VCP) driver, from the radio's product page on Yaesu's site (Files tab) or Silicon Labs' VCP driver page.",
      `Plug the radio's USB cable in again. Two ports appear, "Enhanced" and "Standard": pick the Enhanced one for CAT.`,
    ],
    why: "The radio's USB port is a Silicon Labs CP2105 bridge. Without its driver Windows shows no COM port for the radio at all, so there is nothing for POTACAT to pick.",
    source: 'FT-991A and CP2105 Yaesus, November 2026',
  },
  {
    id: 'pebble-vox-audio',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['Pebble HF'], radioTypes: ['nocat'] },
    title: 'Turn VOX on and feed the Pebble from a USB sound card',
    steps: [
      'On the radio: turn VOX on (it is how the Pebble transmits digital modes — there is no PTT line and no CAT).',
      'Connect a USB sound card between this computer and the Pebble\'s audio in/out, and choose that card as the audio Input and Output below.',
      'Set the card\'s output level so the VOX trips when POTACAT sends, and no higher — a 5 W kit overdriven splatters badly. The Station Setup checklist has a 3-second tune tone for this.',
      'The Pebble HF is a 20 m radio: set it to the band and frequency POTACAT shows, by hand.',
    ],
    why: 'POTACAT cannot see or key this radio. Everything it does goes out as audio, and the radio decides to transmit from that audio alone.',
    source: 'N4FFF (pebblehf.com), October 2026',
  },
  {
    id: 'g90-voice-data-port',
    level: 'tip',
    feature: 'Audio',
    applies: { models: ['G90'], radioTypes: ['hamlib', 'serialcat', 'icom', 'rigctldnet', 'flrig'] },
    title: 'For voice over ECHOCAT, tick Voice in DATA mode',
    steps: [
      'The G90\'s rear data port carries audio only in USB-D and LSB-D. In plain USB and LSB a Digirig on that port hears nothing.',
      'Tick "Voice in DATA mode (USB-D / LSB-D)" below and POTACAT keeps the radio in USB-D or LSB-D for voice, so receive audio reaches the Digirig and ECHOCAT. Contacts are still logged as SSB.',
      'The G90\'s own microphone is off in those modes. If you also talk into the hand mic at the radio, leave the box clear and take receive audio from the speaker jack instead.',
    ],
    why: 'The G90 switches its data audio line off in the voice modes, so in plain USB a remote operator gets silence.',
    source: 'GitHub #24 (gamegoofs2, prof7bit), 2026',
  },
  {
    id: 'ftm510-data-jack',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['FTM-510D'], radioTypes: ['nocat'] },
    title: 'Connect the FTM-510D through its DATA jack',
    steps: [
      'Plug your interface into the DATA jack on the back of the main body (the 10-pin round jack). Its pins are PKD (audio into the radio), RX 1200 / RX 9600 (audio out of the radio), PKS (PTT) and PK SQL; a Digirig Mobile or Digirig Lite cable for the Yaesu FTM mini-DIN fits it. The radio has no CAT, so POTACAT cannot read or set its frequency.',
      'In this rig\'s settings choose the interface as the audio Input and Output, and under Transmit (PTT) pick how it keys: a Digirig Mobile keys on its serial port\'s RTS line, a Digirig Lite through the sound card (CM108).',
      'On the radio, press and hold the FUNC knob, then 70 DATA BAND > DATA, and choose the band the DATA jack follows (MAIN BAND, SUB BAND, THIS BAND or OTHER BAND). Set the frequency POTACAT shows on that band, by hand.',
      'Press and hold the FUNC knob, then 71 DATA SPEED > DATA: 1200 bps gives the normal voice-bandwidth audio that FT8, SSTV and the ECHOCAT audio link want (9600 bps is the raw discriminator output for 9600-baud packet).',
      'The FTM-510D is a 2 m / 70 cm radio: HF spots cannot be worked on it, and POTACAT says so when you click one.',
    ],
    why: 'Everything POTACAT does with this radio goes in and out of the DATA jack as audio and a PTT line; the radio\'s menus decide which band that jack is on and what audio it carries.',
    source: 'FTM-510DR/DE Advance Manual (DATA jack pin assignment, menus 70-72), October 2026',
  },
  {
    // Yaesu FTM-100DR/DE Advance Manual (1808-A), "Using the transceiver for
    // packet communications", printed pp.50-53 (PDF pp.53-56): the 10-pin
    // DATA jack pins (CT-167 cable), Setup > 9 DATA > 1 COM PORT SETTING,
    // 2 DATA SPEED (default 1200 bps), 3 DATA SQUELCH (default 1 TX:ON), and
    // step 18: "Rotate VOL. Sets the output level to the TNC from the
    // transceiver." Operating Manual EH048M204 p.11 (DISP SETUP held over one
    // second opens the Setup menu) and p.32 (HIGH 50 W, MID 20 W, LOW 5 W).
    id: 'ftm100-data-jack',
    level: 'required',
    feature: 'Audio',
    applies: { models: ['FTM-100D'], radioTypes: ['nocat'] },
    title: 'Connect the FTM-100D through its DATA jack',
    steps: [
      'Plug your interface into the DATA jack on the back of the radio (10-pin). Its pins are 1 PKD (audio into the radio), 3 PSK (PTT), 5 RX 1200 (audio out of the radio, voice bandwidth), 4 RX 9600 and 6 PK SQL, with 2 GND; the Yaesu CT-164 cable carries just these. The radio has no CAT, so POTACAT cannot read or set its frequency.',
      'In the settings for this rig, choose the interface as the audio Input and Output, and under Transmit (PTT) pick how it keys the PSK pin: a serial PTT line (RTS or DTR on the serial port of the interface) or the sound card itself (CM108).',
      'On the radio, press and hold DISP SETUP for over a second (the Setup menu), then 9 DATA > 2 DATA SPEED > DATA: 1200 bps (the factory setting) gives the voice-bandwidth audio FT8, SSTV and the ECHOCAT audio link want.',
      'In the same 9 DATA menu, 3 DATA SQUELCH decides whether the squelch of the radio holds off transmitting; the factory setting is 1 TX:ON.',
      'The VOL knob sets the audio level the DATA jack sends to your interface. Set it so the receive level in POTACAT sits in the middle, then leave it.',
      'Select the band and set the frequency POTACAT shows on the radio, by hand.',
      'The FTM-100D is a 2 m / 70 cm radio: HF spots cannot be worked on it, and POTACAT says so when you click one.',
    ],
    why: 'Everything POTACAT does with this radio goes in and out of the DATA jack as audio and a PTT line; the DATA menu of the radio decides what audio that jack carries, and its VOL knob how loud.',
    source: 'Yaesu FTM-100DR/DE Advance Manual 1808-A, pp.50-53; Operating Manual EH048M204, pp.11 and 32',
  },
  {
    // #128, #1464: Automatic puts these radios in PKT for packet, the mode their
    // manuals name for the DATA jack. No menu path here: none has been checked against the manual.
    // #300: behind Hamlib (rigctld) too: PKTFM reaches the radio as PKT, and
    // the radio reports FM there as well (lib/packet-rig-mode.js).
    id: 'yaesu-legacy-packet-pkt',
    level: 'tip',
    feature: 'Winlink packet',
    applies: { models: ['FT-817/818', 'FT-857', 'FT-897'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet'] },
    title: 'Packet on this radio uses its PKT mode, through the DATA jack',
    steps: [
      'POTACAT puts the radio in its PKT mode for Winlink packet and for APRS on 2 m, and back in the mode it was in afterwards.',
      'Look at the radio during the session: it should show PKT. POTACAT cannot confirm it, because the radio reports PKT as FM.',
      'If the radio has a packet speed setting (1200 or 9600), it must match the packet speed in Settings > Station > Winlink, which is 1200 unless you changed it. The radio\'s manual says where that setting is; POTACAT cannot read or set it.',
      'If your interface is on the microphone jack, set "Packet mode on the radio" below to FM (voice) (shown once Winlink is turned on), or say above that the interface is on the microphone jack: the radio then stays in FM.',
    ],
    why: 'An FT-857D keyed at full power in FM and the gateway never answered; its operator reports that the manual names PKT for packet. This has not yet carried a finished exchange with POTACAT.',
    source: 'Yaesu FT-818ND manual p. 37 and FT-857D manual p. 67 (PKT for packet on the DATA jack); N5XHI, FT-857D (GitHub #128), November 2026; the PKT mode byte is in lib/codecs/yaesu-legacy-codec.js',
  },
  {
    id: 'qmx-winlink-usb',
    level: 'tip',
    feature: 'Winlink',
    applies: { models: ['QMX'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'For Winlink over the radio, the QMX needs SSB firmware and USB audio in SSB',
    steps: [
      'POTACAT runs ARDOP and VARA on the QMX in USB, not in Digi mode: Digi mode sends one tone at a time, and ARDOP and VARA send several at once.',
      'USB needs SSB firmware on the QMX, version 1_02_000 or later.',
      'On the QMX, set SSB menu, Input to USB or Auto, so the transmit audio comes from the computer. Auto takes the computer\'s audio whenever POTACAT keys the radio.',
      'A flashing E beside the frequency means the QMX is not getting enough audio from the computer.',
    ],
    why: 'In Digi mode the QMX measures one audio tone and transmits it, so a multi-tone modem sends a short carrier and nothing else.',
    source: 'QRP Labs QMX operating manual, firmware 1_04_003: p. 3 and p. 88 (USB for multi-tone modes), p. 39 (SSB menu, Input), p. 93 (the flashing E), p. 134 (1_02_000 first SSB version); wb9qdl, November 2026',
  },
  {
    // #300: FM-D asked over Hamlib left the IC-7100 in FM; the same radio on
    // the CI-V connection type switched to FM-D.
    id: 'ic7100-packet-civ',
    level: 'tip',
    feature: 'Winlink packet',
    applies: { models: ['IC-7100'], radioTypes: ['hamlib', 'rigctldnet'] },
    title: 'For Winlink packet in FM-D, connect as Icom (CI-V)',
    steps: [
      'Change this rig\'s connection type from Other Rig (Hamlib) to Icom (CI-V), with the same COM port and baud rate.',
      'POTACAT then puts the radio in FM-D for a packet session. Over Hamlib this radio stayed in plain FM when asked.',
    ],
    why: 'In FM-D the radio takes the modem\'s audio from its data input, so the microphone setting for voice FM can stay as it is.',
    source: 'NA4DQ, IC-7100 (GitHub #300), November 2026',
  },
  {
    id: 'dxlab-commander-tcp',
    level: 'required',
    feature: 'Rig control',
    applies: { radioTypes: ['dxlab-commander'] },
    title: 'Keep Commander running and check its TCP port',
    steps: [
      'Start DXLab Commander and get it controlling your radio first; POTACAT talks to Commander, not to the radio.',
      'In Commander, click Net Serv (Configuration > General > Radio) and read the TCP Network Service Base Port. Commander listens on that port plus 2: the default Base Port 52000 means POTACAT\'s port is 52002.',
      'If you change the Base Port in Commander, click its Restart button, then set the same port plus 2 here.',
      'Click Test Connection: it says whether nothing is listening on that port, Commander answered without a radio (.000), or it shows the radio\'s frequency and mode.',
      'Commander\'s TCP commands cover frequency, mode, split, PTT and CW text. For noise blanker, noise reduction, auto-notch, compressor, ATU tune and power, build a command sequence in Commander and put its name in the matching box below (on/off controls and Power need both).',
    ],
    why: 'Commander only accepts TCP commands on that one port. A wrong port, or Commander not running, looks like a radio that never answers.',
    source: 'DXLab Commander TCP/IP Messages reference and Network Service help (dxlabsuite.com)',
  },
  {
    id: 'linux-dialout',
    level: 'required',
    feature: 'CAT',
    applies: { platforms: ['linux'], radioTypes: SERIAL_TYPES },
    title: 'Give your user access to serial ports',
    steps: [
      // {linuxUser} is this computer's login name, filled in by POTACAT — a
      // guide that says "$USER" means the same thing, and one operator typed
      // the words "instead of user" into it (Douglas, Discord 2026-10-20).
      'In a terminal, type exactly: sudo usermod -aG dialout {linuxUser}',
      'Log out and back in (or reboot) so the new group applies.',
    ],
    why: 'Without it Linux refuses to open /dev/ttyUSB0 and the connection fails with "permission denied".',
    source: 'docs/linux-cw-keying.md',
  },
  {
    id: 'ft710-scope-linux-udev',
    level: 'recommended',
    feature: 'Band scope',
    applies: { models: ['FT-710'], platforms: ['linux'], radioTypes: ['serialcat', 'hamlib'] },
    title: 'Let your user open the FT-710\'s scope bridge (FT4222)',
    steps: [
      'Install FTDI\'s LibFT4222 Linux package following its 00_README.txt, then run: sudo ldconfig',
      'As root, create /etc/udev/rules.d/99-ftdi.rules containing: SUBSYSTEM=="usb", ATTR{idVendor}=="0403", ATTR{idProduct}=="601c", MODE="0666"',
      'Reload the rules (sudo udevadm control --reload-rules && sudo udevadm trigger) or replug the radio\'s USB cable.',
    ],
    why: 'Without the rule only root can open the FT4222 USB device, and the Band Scope reports "No FT4222 device" even though FTDI\'s own example program, run with sudo, finds it.',
    source: 'Scott, FT-710 on Linux Mint, September 2026 (wfview FT-710 setup manual)',
  },
  {
    id: 'ft710-scu-lan10-ssb-mod-source',
    level: 'required',
    feature: 'Transmit audio over the LAN',
    applies: { models: ['FT-710'], radioTypes: ['yaesu-lan'] },
    title: 'Let the radio take its transmit audio from the SCU-LAN10',
    steps: [
      'In the radio\'s menu set SSB MOD SOURCE to AUTO or USB.',
    ],
    why: 'POTACAT keys the radio in USB/LSB for every transmission over the LAN (voice, voice macros, JTCAT, Tune and SSTV). With the mic as the SSB source the radio keys and sends a carrier with none of that audio.',
    source: 'DA2PK, FT-710, 2026-11-11',
  },
  {
    id: 'ftdx10-scu-lan10-ssb-mod-source',
    level: 'required',
    feature: 'Transmit audio over the LAN',
    applies: { models: ['FTDX10'], radioTypes: ['yaesu-lan'] },
    title: 'Let the radio take its transmit audio from the SCU-LAN10',
    steps: [
      'In the radio\'s menu, RADIO SETTING > MODE SSB: set SSB MOD SOURCE to REAR and REAR SELECT to USB.',
    ],
    why: 'POTACAT keys the radio in USB/LSB for every transmission over the LAN (voice, voice macros, JTCAT, Tune and SSTV). With the mic as the SSB source the radio keys and sends a carrier with none of that audio.',
    source: 'VK4KTW, FTDX10, 2026-11-13',
  },
  {
    id: 'macos-cu-port',
    level: 'tip',
    feature: 'CAT',
    applies: { platforms: ['darwin'], radioTypes: SERIAL_TYPES },
    title: 'Pick the /dev/cu.* port',
    steps: [
      'Choose the port that starts with /dev/cu. rather than /dev/tty.',
    ],
    why: 'On macOS the tty. device waits for a modem signal and reports "Resource busy". POTACAT retries the cu. twin on its own, but starting on it avoids the wait.',
    source: 'POTACAT 1.10.13 fix',
  },
  {
    id: 'windows-named-audio',
    level: 'recommended',
    feature: 'Audio',
    applies: { platforms: ['win32'], radioTypes: ['serialcat', 'icom', 'hamlib', 'tcpcat', 'civ-tcp', 'rigctldnet', 'flrig', 'dxlab-commander'] },
    title: 'Pick the radio\'s own sound device',
    steps: [
      'Set Audio Input and Output to the radio\'s USB audio device by name (for example "USB Audio CODEC"), not "Default" or "Communications".',
    ],
    why: 'Windows moves "Default" around. FT8 then plays to the wrong device: the radio keys with 0 W out.',
    source: 'KQ4MHD, FT-710, July 2026',
  },
  {
    // #1226. Two FT-710 owners on macOS, 2026-12-06: the radio's USB sound
    // device would not start (Listen fails with NotReadableError; the transmit
    // test keys with no power, CAT and PTT fine). One confirmed that setting
    // the device to 44,100 Hz in Audio MIDI Setup (it was on 48,000 Hz) fixed
    // it. Audio MIDI Setup is macOS's own utility, not a radio menu.
    id: 'ft710-macos-sample-rate',
    level: 'recommended',
    feature: 'Audio',
    applies: { models: ['FT-710'], platforms: ['darwin'], radioTypes: ['serialcat', 'hamlib', 'rigctldnet', 'flrig'] },
    title: 'Set the radio\'s USB sound device to 44,100 Hz',
    steps: [
      'Quit POTACAT.',
      'Open Audio MIDI Setup (Applications > Utilities).',
      'Select the radio\'s USB audio device in the list on the left.',
      'Set Format to 44,100 Hz on both the Input and the Output tab.',
      'Start POTACAT again and run the listen test.',
    ],
    why: 'On a Mac the FT-710\'s USB sound device can refuse to start at 48,000 Hz. The listen test then fails and transmit keys the radio with no power, while CAT and PTT work.',
    source: 'Two FT-710 owners on macOS, December 2026 (one confirmed the fix)',
  },
  {
    id: 'tci-server-on',
    level: 'required',
    feature: 'CAT',
    applies: { radioTypes: ['tci'] },
    title: 'Turn on the TCI server in Zeus or Thetis',
    steps: [
      'Start Zeus or Thetis and connect it to your radio.',
      'Enable TCI in that program. Use host 127.0.0.1 when it runs on this computer.',
      'Enter the same TCI port here, then press Test connection.',
    ],
    why: 'POTACAT drives a Zeus or Thetis radio through its TCI server. With TCI off, or a different port, the test fails and nothing tunes.',
    source: 'w5lee, Zeus with a Hermes-Lite 2, November 2026 (#632)',
  },
];

// Rig-editor radio type for a SAVED catTarget — the same mapping
// populateRadioSection() applies when the editor opens a rig.
const TARGET_TYPE_TO_RADIO_TYPE = {
  'k4-network': 'k4network', serial: 'serialcat', icom: 'icom', 'civ-tcp': 'civ-tcp',
  'icom-network': 'icom-network', rigctld: 'hamlib', rigctldnet: 'rigctldnet', flrig: 'flrig',
  'dxlab-commander': 'dxlab-commander', 'yaesu-lan': 'yaesu-lan', tci: 'tci',
};
function radioTypeFromCatTarget(t) {
  if (!t || !t.type) return 'flex';
  if (t.type === 'none') return 'nocat'; // No CAT control (VOX): rig editor value
  if (t.type === 'tcp') return familyFromCatTarget(t) === 'flex' ? 'flex' : 'tcpcat';
  return TARGET_TYPE_TO_RADIO_TYPE[t.type] || 'flex';
}

function _fill(text, values) {
  return String(text).replace(/\{(\w+)\}/g, (m, k) => (values[k] != null ? String(values[k]) : m));
}

/**
 * The notes that apply to one rig, with every placeholder filled.
 *
 * @param {object} o
 * @param {string} [o.model]        rig.model, or the Icom picker's civModel
 * @param {object} [o.modelInfo]    RIG_MODELS entry for that model (or null)
 * @param {string} [o.radioType]    rig-editor radio type
 * @param {string} [o.cwKeyLine]    rig.cwKeyLine ('auto' | 'dtr' | 'rts' | 'both')
 * @param {string} [o.platform]     process.platform
 * @param {string[]} [o.done]       note ids the operator ticked for this rig
 * @returns {Array<object>} required first, then recommended, then tips
 */
function resolveSetupNotes(o) {
  o = o || {};
  const model = String(o.model || '').trim();
  const info = o.modelInfo || null;
  const brand = info ? info.brand : '';
  const radioType = String(o.radioType || '');
  const platform = String(o.platform || '');
  const done = new Set(Array.isArray(o.done) ? o.done : []);
  const pins = (info && info.cw && info.cw.dtrPins) || null;
  const values = {
    model: model || 'this radio',
    mainKeyLine: keyLineLabel(resolveCwKeyPins({ modelPins: pins, cwKeyLine: o.cwKeyLine })),
    keyPortLine: keyLineLabel(resolveKeyPortPins({ modelPins: pins, cwKeyLine: o.cwKeyLine })),
    // Icom menus show the address as "94h".
    civAddr: info && info.civAddr != null ? Number(info.civAddr).toString(16).toUpperCase().padStart(2, '0') + 'h' : null,
    // The login name on this computer (main passes os.userInfo().username).
    // Unknown → the shell's own "$USER", which the terminal fills in.
    linuxUser: String(o.linuxUser || '').trim() || '"$USER"',
    icomCivMenu: icomCivMenuPath(model),
  };
  const out = [];
  for (const n of NOTES) {
    const a = n.applies || {};
    if (a.radioTypes && !a.radioTypes.includes(radioType)) continue;
    if (a.platforms && !a.platforms.includes(platform)) continue;
    if (a.noModel && model) continue;
    if (a.models && !a.models.includes(model)) continue;
    if (a.brands && !a.brands.includes(brand)) continue;
    if (a.requiresCivAddr && values.civAddr == null) continue;
    out.push({
      id: n.id,
      level: n.level,
      feature: n.feature,
      title: _fill(n.title, values),
      steps: n.steps.map((s) => _fill(s, values)),
      why: _fill(n.why, values),
      source: n.source,
      done: done.has(n.id),
    });
  }
  out.sort((x, y) => LEVELS.indexOf(x.level) - LEVELS.indexOf(y.level));
  return out;
}

// The voice-transmit hint (lib/voice-tx-check.js) names the menu item that
// picks the radio's modulation input. Paths per model, each read in the
// maker's manual; a model not listed gets the item names with no path.
//   IC-7300: Full Manual rev 12b p.126, DATA OFF MOD and DATA MOD sit directly
//     under MENU > SET > Connectors (there is no "MOD Input" level).
//   IC-7300 MK II: CI-V Reference Guide rev 0 p.9, SET > Connectors > MOD Input.
//   IC-7610: Basic Manual rev 10 p.57-58, MENU > SET > Connectors > MOD Input;
//     the data item is DATA1 MOD (POTACAT selects DATA1).
//   IC-7100: Full Manual rev 5 p.333, SET on the controller, then Connectors.
// voice: what DATA OFF MOD (voice in USB/LSB) is set to. MIC,USB keeps the
// handset working beside the USB audio (#1329); only where the manual lists it:
//   IC-7300 Full Manual rev 12b p.126; IC-7300 MK II Basic Manual rev 2c
//   (its default); IC-7610 CI-V Reference rev 4 (DATA OFF MOD 04 = MIC,USB).
//   The IC-7100 manual does not list it, so it stays USB.
const ICOM_MOD_INPUT_PATHS = {
  'IC-7300': { prefix: 'MENU > SET > Connectors > ', data: 'DATA MOD', voice: 'MIC,USB' },
  'IC-7300 MK II': { prefix: 'MENU > SET > Connectors > MOD Input > ', data: 'DATA MOD', voice: 'MIC,USB' },
  'IC-7610': { prefix: 'MENU > SET > Connectors > MOD Input > ', data: 'DATA1 MOD', voice: 'MIC,USB' },
  'IC-7100': { prefix: 'push SET on the controller, then Connectors > ', data: 'DATA MOD' },
};

/**
 * The radio-side half of the Icom voice-transmit hint.
 * @param {string} model  POTACAT model name ('IC-7300', ...)
 * @param {boolean} data  true when the radio was in a DATA mode
 * @returns {string} e.g. 'On the radio: MENU > SET > Connectors > DATA OFF MOD = USB'
 */
function icomModInputStep(model, data) {
  const p = ICOM_MOD_INPUT_PATHS[String(model || '')];
  if (p) return 'On the radio: ' + p.prefix + (data ? p.data + ' = USB' : 'DATA OFF MOD = ' + (p.voice || 'USB'));
  return 'On the radio, in the Connectors settings, set ' + (data ? 'DATA MOD' : 'DATA OFF MOD') + ' to USB';
}

// The Yaesu half of the voice-transmit hint (#911). The item that picks the
// SSB transmit audio input differs by model, and the old one-size text
// (MOD SOURCE = REAR, REAR SELECT = USB) is wrong on the FT-710, where REAR is
// the RTTY/DATA jack and there is no REAR SELECT. Each path read in the manual:
//   FT-710: Operation Manual EH080H201 (2307N) printed p.78, RADIO SETTING >
//     MODE SSB > MOD SOURCE: MIC / USB / REAR / AUTO, default AUTO. USB is the
//     rear USB jack, REAR the RTTY/DATA jack, AUTO takes USB when POTACAT keys
//     over CAT. Matches DA2PK's FT-710 report (2026-11-11).
//   FTDX10: Operation Manual EH076H202 (2307A) printed p.87, RADIO SETTING >
//     MODE SSB > SSB MOD SOURCE: MIC / REAR, then REAR SELECT: DATA / USB.
//     Matches VK4KTW's FTDX10 report (2026-11-13).
//   FT-991A: Operating Manual EH067M205 (2111A) menu table printed
//     p.125-127, items printed p.135 (074 FM MIC SELECT MIC/REAR, default MIC;
//     077 FM PKT PORT SELECT DATA/USB, default DATA), p.137 (106 SSB MIC
//     SELECT MIC/REAR, default MIC) and p.138 (109 SSB PORT SELECT DATA/USB,
//     default DATA). REAR turns the front mic off; the PORT SELECT picks the
//     rear USB jack or the RTTY/DATA jack. POTACAT can set these itself
//     (lib/yaesu-tx-audio-input.js, the rig's Transmit audio input).
//   FT-991 (original): CAT Operation Manual 1612-D0 printed p.8 (PDF p.9):
//     108 SSB MIC SELECT MIC/REAR, 111 SSB PORT SELECT DATA/USB; 074 and 077
//     are the same items as on the FT-991A. POTACAT sets SSB only on a
//     confirmed FT-991A, so the FT-991 owner sets 108/111 on the radio.
//   FTX-1 Field / Optima (#1458): CAT Operation Reference Manual 2508-C,
//     menu table (PDF p.11-12), RADIO SETTING > MODE SSB / FM / DATA > MOD SOURCE:
//     MIC / USB / Bluetooth / AUTO, and USB MOD GAIN 0-100. Advance Manual p.30-31,
//     40, 52: hold [FUNC] for the menu, AUTO and 50 are the factory settings, AUTO
//     takes USB when POTACAT keys over CAT. The USB jack is on the field head.
// A model not listed gets a plain step with no menu path.
const ftx1ModSource = (mode, also) => 'On the radio, hold [FUNC], then RADIO SETTING > ' + mode + ' > MOD SOURCE = AUTO or USB, and USB MOD GAIN = 50 (the factory setting)' + also + '. The USB cable goes in the jack on the side of the field head';
const FTX1_VOICE = ftx1ModSource('MODE SSB', '; for FM, the same two items under MODE FM');
const YAESU_DATA_MOD_SOURCE_STEPS = { 'FTX-1 Field': ftx1ModSource('MODE DATA', ''), 'FTX-1 Optima': ftx1ModSource('MODE DATA', '') };
const YAESU_SSB_MOD_SOURCE_STEPS = {
  'FT-710': 'On the radio: RADIO SETTING > MODE SSB > MOD SOURCE = AUTO or USB (not REAR, which is the RTTY/DATA jack)',
  'FTX-1 Field': FTX1_VOICE,
  'FTX-1 Optima': FTX1_VOICE,
  'FTDX10': 'On the radio: RADIO SETTING > MODE SSB > SSB MOD SOURCE = REAR, then REAR SELECT = USB',
  'FT-991/991A': 'On the radio, FT-991A: MENU > 106 SSB MIC SELECT = REAR, then 109 SSB PORT SELECT = USB; original FT-991: MENU > 108 SSB MIC SELECT = REAR, then 111 SSB PORT SELECT = USB (in FM, both: 074 FM MIC SELECT = REAR, 077 FM PKT PORT SELECT = USB). While it is connected POTACAT sets the FM menus itself, and the SSB ones too on an FT-991A: Settings > Radio, Edit the rig, Transmit audio input = Rear USB jack (the default)',
};

/**
 * The radio-side half of the Yaesu voice-transmit hint.
 * @param {string} model  POTACAT model name ('FT-710', ...)
 * @param {boolean} data  true when the radio was in a DATA mode
 * @returns {string}
 */
function yaesuModSourceStep(model, data) {
  const step = (data ? YAESU_DATA_MOD_SOURCE_STEPS : YAESU_SSB_MOD_SOURCE_STEPS)[String(model || '')];
  if (step) return step;
  return 'On the radio, check that the ' + (data ? 'DATA' : 'SSB') + ' transmit audio input is set to the USB jack on the back';
}

// What the band-scope diagnosis tells the operator to do when the link is too
// slow for the scope. The IC-7610 and the IC-7300 need one more step first
// (IC-7610 Basic Manual rev 10 p.8-7, IC-7300 Full Manual rev 12b p.12-10 and
// 12-11: CI-V USB Baud Rate applies only with CI-V USB Port on "Unlink from
// [REMOTE]"). The IC-7300 MK II has no USB baud item at all
// (#821): per Icom's IC-7300MK2 CI-V Reference Guide rev 0, PDF p.3, its
// baud setting is needed only for the rear [REMOTE] jack, and the CI-V menu
// list on PDF p.9 has no USB baud item. The IC-7300MK2 Basic Manual rev 2c
// agrees: PDF p.58 (CI-V Baud Rate is for the [REMOTE] jack only) and PDF p.77
// (USB serial port). Over USB only POTACAT's speed matters. Station Setup uses
// this too (#1194).
// Other Icoms keep the one-step text.
function icomScopeBaudAction(model) {
  const pc = ' In POTACAT: Settings > Radio, Edit the rig, Baud Rate 115200.';
  if (String(model || '') === 'IC-7300 MK II') {
    return 'In POTACAT: Settings > Radio, Edit the rig, Baud Rate 115200. Over USB there is nothing to set on the radio; its CI-V baud setting is only for the [REMOTE] jack on the back.';
  }
  if (['IC-7610', 'IC-7300'].includes(String(model || ''))) {
    return 'On the radio: MENU > SET > Connectors > CI-V > CI-V USB Port, choose Unlink from [REMOTE]; then CI-V USB Baud Rate, choose 115200.' + pc;
  }
  return 'On the radio: MENU > SET > Connectors > CI-V > CI-V USB Baud Rate, choose 115200.' + pc;
}

module.exports = { NOTES, LEVELS, resolveSetupNotes, icomCivMenuPath, ICOM_CIV_MENU_PATHS, radioTypeFromCatTarget, icomModInputStep, ICOM_MOD_INPUT_PATHS, icomScopeBaudAction, yaesuModSourceStep, YAESU_SSB_MOD_SOURCE_STEPS };
