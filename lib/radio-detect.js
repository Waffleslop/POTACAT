// Find my radio, by looking only: which radio is plugged in or on the network,
// from the names the computer already has. The first run's "which radio" screen
// (renderer/first-run-radio.js) shows the result.
//
//   detect(input)          USB serial ports + FlexRadio announcements -> findings
//   view(findings, hidden) what the screen shows, in order
//   describe(finding)      the words and buttons for one finding
//   summary(view, state)   the one sentence for the whole screen
//   savedFrom(settings, exceptRigId)  ports and Flex addresses already in use
//   createWatcher(deps)    looks again every 2 seconds until stopped
//
// Nothing here opens a port, sends anything to a radio or transmits. The input
// is the system's own port list (lib/cat.js listSerialPorts) and what
// FlexRadios announce about themselves (main.js discoverFlexRadios).
//
// Three kinds of finding, because "found" is never said for a guess:
//   found  the device gave its own model name
//   looks  the name fits one maker's radios, the model is not known
//   maybe  a USB serial port whose name says nothing about a radio
//
// What each name is based on:
//   Icom     The USB serial number starts with the model. Linux by-id names from
//            real radios: usb-Icom_Inc._IC-7300MK2_IC-7300MK2_12003113-if00
//            (lib/cat.js) and usb-Icom_Inc._IC-705_IC-705_...-if00;
//            usb-Silicon_Labs_CP2102_USB_to_UART_Bridge+_Controller_IC-7300_...
//            (an owner's post, tlf-devel list, May 2022).
//   Icom A/B "IC-7300MK2 Serial Port A (CI-V)" and "IC-7300MK2 Serial Port B":
//            IC-7300MK2 Basic Manual rev 2c, USB SEND/Keying and USB (B)
//            Function: "Virtual COM port A is used for CI-V operation".
//            Icoms with two CP210x chips (IC-7100, IC-7851): Icom's "Tips for
//            the USB port settings" v1.0, 3-1: the device instance path ends in
//            A for USB 1, the port remote control uses, and in B for USB 2.
//   CP2105   "Silicon Labs Dual CP2105 USB to UART Bridge: Enhanced COM Port".
//            Enhanced carries CAT: FTDX10 CAT Operation Reference 2308-F and
//            lib/rig-setup-notes.js. It is interface 0 (docs/linux-cw-keying.md).
//            The TS-890S has an Enhanced and a Standard port too, so the maker
//            is likely, not certain, and the words say "on a Yaesu".
//   QRP Labs usb-QRP_Labs_QMX_Transceiver-if05 (test/cw-key-port-route-test.js).
//            The first port is the CAT port (docs/remote-cw-setup.md).
//   Flex     The model in the radio's own discovery packet.
//
// Device names are untrusted text: clean() them here, and the screen writes
// them with textContent only.
//
// Pure. Dual-mode: require() in Node, window.RadioDetect in the renderer (after
// rig-quick-setup.js).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rig-quick-setup'));
  else root.RadioDetect = factory(root.RigQuickSetup);
})(typeof self !== 'undefined' ? self : this, function (RigQuickSetup) {
  'use strict';

  const PORT_POLL_MS = 2000; // between the end of one port list and the next
  const FLEX_GAP_MS = 2000;  // between two listens (each about 3 s, main.js)
  const FLEX_MISSES = 2;     // listens in a row without a radio before it is gone

  /** A name from a device, safe to show: no control or direction characters, no long tail. */
  function clean(s, max) {
    const t = String(s == null ? '' : s)
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ')
      .replace(/\s+/g, ' ').trim();
    const n = max || 60;
    return t.length > n ? t.slice(0, n - 3).trimEnd() + '...' : t;
  }

  // --- One serial port ----------------------------------------------------------

  const BY_ID = '/dev/serial/by-id/';

  /**
   * The ports as RigQuickSetup.radioPorts shows them (no Mac tty. twin, no
   * Linux device listed twice), each with what the system knows about the
   * device. A by-id name is only a path, so it takes the details of the device
   * it points at.
   */
  function portInfo(ports) {
    const list = (ports || []).filter((p) => p && typeof p.path === 'string' && p.path);
    const byPath = new Map(list.map((p) => [p.path, p]));
    const seen = new Set();
    const out = [];
    for (const p of RigQuickSetup.radioPorts(list)) {
      const alias = p.path.startsWith(BY_ID);
      const m = alias && /\((\w+)\)\s*$/.exec(p.friendlyName || '');
      const node = m ? '/dev/' + m[1] : p.path;
      const d = (m && byPath.get(node)) || p;
      const s = (k) => String(d[k] == null ? '' : d[k]);
      const info = {
        path: p.path,
        node,
        manufacturer: s('manufacturer'),
        serial: s('serialNumber'),
        pnpId: s('pnpId'),
        vid: s('vendorId').toLowerCase(),
        pid: s('productId').toLowerCase(),
        friendly: alias ? p.path.slice(BY_ID.length) : s('friendlyName'),
        byId: alias ? p.path.slice(BY_ID.length) : (p.path.startsWith('/dev/') ? s('pnpId') : ''),
      };
      info.text = [info.path, info.friendly, info.manufacturer, info.serial, info.pnpId].join(' ');
      if (/bluetooth|bthenum|rfcomm|debug-console/i.test(info.text) || !isUsb(info)) continue;
      // Windows can list one COM number twice (a real port and a virtual one).
      if (seen.has(node)) continue;
      seen.add(node);
      out.push(info);
    }
    return out;
  }

  // A cable, not a motherboard port, a program's virtual port (SmartSDR's
  // "FlexRadio Virtual Serial Port") or a management port. Those exist with
  // nothing plugged in, so they are never evidence of a radio.
  function isUsb(i) {
    if (i.vid) return true;
    if (/^(USB|FTDIBUS)\\/i.test(i.pnpId)) return true;
    if (/^\/dev\/tty(USB|ACM)\d/.test(i.node)) return true;
    if (/^\/dev\/(cu|tty)\.(usb|SLAB_USB|wchusb)/i.test(i.path)) return true;
    return !i.pnpId && /\bUSB\b|CP210|CH340/i.test(i.friendly) && !/virtual/i.test(i.friendly);
  }

  /** The USB interface the port is, 0 for the device's first, or null when the name does not say. */
  function interfaceOf(i) {
    let m = /&MI_([0-9a-f]{2})\\/i.exec(i.pnpId);
    if (m) return parseInt(m[1], 16);
    m = /-if([0-9a-f]{2})(?:-port\d+)?$/i.exec(i.byId);
    if (m) return parseInt(m[1], 16);
    // macOS names a CP2105 port "cu.usbserial-<serial><interface>", with 0 and 1.
    if (isCp2105(i) && i.serial) {
      const tail = i.path.split(i.serial)[1];
      if (/^\d$/.test(tail || '')) return Number(tail);
    }
    return null;
  }

  function isCp2105(i) {
    return /CP2105|(Enhanced|Standard) COM Port/i.test(i.text) || (i.vid === '10c4' && i.pid === 'ea70');
  }

  /** The Icom model a port's names give, as the radio writes it: { token: 'IC-7300MK2', unit: '12003113', letter: 'A'|'B'|'' }. */
  function icomName(i) {
    let token = '', unit = '';
    for (const t of [i.serial, i.friendly, i.pnpId]) {
      const m = /(?:^|[\s_\\])(IC-\d{3,4}[A-Z0-9]*)(?=[\s_-]|$)(?:[\s_]+(\d{5,}))?/i.exec(t);
      if (!m) continue;
      token = token || m[1].toUpperCase();
      unit = unit || m[2] || '';
    }
    if (!token) return null;
    // The port's own letter: "Serial Port A", or a serial number that ends in it.
    const l = /Serial Port ([AB])\b/i.exec(i.friendly) || /\d{4,}[\s_]?([AB])$/i.exec(i.serial) || /\d{4,}[\s_]?([AB])$/i.exec(i.pnpId);
    return { token, unit, letter: l ? l[1].toUpperCase() : '' };
  }

  /** Ports with the same key are one radio's (one USB device). */
  function deviceKey(i, icom) {
    if (icom && icom.unit) return 'icom|' + icom.token + '|' + icom.unit;
    // Windows: the instance name of a composite device's port is its parent's plus the port's number.
    const w = /^(USB\\[^\\]+)&MI_[0-9a-f]{2}[^\\]*\\(.+)&[0-9a-f]+$/i.exec(i.pnpId);
    if (w) return ('win|' + w[1] + '|' + w[2]).toLowerCase();
    if (i.byId) return 'byid|' + i.byId.replace(/-if[0-9a-f]{2}(-port\d+)?$/i, '');
    // A short serial number ("0001") is a chip's default, the same on every cable.
    if (i.serial.length >= 6 && !i.serial.includes('&')) return ['sn', i.vid, i.pid, i.serial].join('|');
    return 'port|' + i.path;
  }

  // --- Models -----------------------------------------------------------------

  function norm(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/MKII$/, 'MK2'); }

  /** POTACAT's name for an Icom model as the radio writes it, or '' when it is not in the model table. */
  function icomModel(groups, token) {
    const g = (groups || []).find((x) => x && x.brand === 'Icom');
    return (g && g.models.find((m) => norm(m) === norm(token))) || '';
  }

  /** POTACAT's name for a FlexRadio's announced model ("FLEX-6400M" -> "FLEX-6400/6400M"), or ''. */
  function flexModel(groups, announced) {
    const g = (groups || []).find((x) => x && x.brand === 'FlexRadio');
    if (!g) return '';
    const want = norm(announced);
    // An Aurora announces itself as AU-510 or AU-520.
    if (/^AU5\d\dM?$/.test(want)) return g.models.find((m) => /aurora/i.test(m)) || '';
    return g.models.find((m) => {
      const first = m.split('/')[0];
      return m.split('/').some((part) => norm(/^FLEX/i.test(part) ? part : first.replace(/\d.*$/, '') + part) === want);
    }) || '';
  }

  // --- Findings -----------------------------------------------------------------

  // The device's port for control: the one marked first. '' when the names do not say.
  function firstPort(list, isFirst) {
    const a = list.filter(isFirst);
    return a.length === 1 ? a[0].path : '';
  }

  function usbFinding(key, list, groups) {
    const names = list.map(icomName);
    const icom = names.find(Boolean);
    const f = {
      id: 'usb|' + key, via: 'usb', brand: '', model: '', name: '', host: '', device: '', search: '',
      port: '', ports: list.map((i) => i.path),
      labels: Object.fromEntries(list.map((i) => [i.path, clean(i.node, 40)])), // how each port is said
    };
    if (icom || list.some((i) => /^Icom\b/i.test(i.manufacturer))) {
      f.brand = 'Icom';
      f.model = icom ? icomModel(groups, icom.token) : '';
      f.kind = f.model ? 'found' : 'looks';
      f.name = 'Icom ' + (f.model || (icom ? clean(icom.token, 20) : 'radio'));
      f.search = f.model || 'Icom';
      // Port A is the CI-V port. Its letter when it has one, else the first interface.
      f.port = firstPort(list, (i) => {
        const n = icomName(i);
        if (/\(CI-V\)/i.test(i.friendly)) return true;
        if (n && n.letter) return n.letter === 'A';
        const at = interfaceOf(i);
        return at === null ? list.length === 1 : at === 0;
      });
      return f;
    }
    if (list.some(isCp2105)) {
      f.kind = 'looks';
      f.name = 'Yaesu radio';
      f.brand = 'Yaesu';
      f.search = 'Yaesu';
      f.device = 'cp2105';
      f.port = firstPort(list, (i) => /Enhanced COM Port/i.test(i.friendly)) ||
        firstPort(list, (i) => !/Standard COM Port/i.test(i.friendly) && interfaceOf(i) === 0);
      return f;
    }
    if (list.some((i) => /QRP[ _]Labs/i.test(i.text))) {
      const qmx = list.some((i) => /QMX/i.test(i.text));
      f.kind = 'looks';
      f.brand = 'QRP Labs';
      f.name = qmx ? 'QRP Labs QMX' : 'QRP Labs radio';
      f.search = qmx ? 'QMX' : 'QRP Labs';
      f.port = list.length === 1 ? list[0].path : firstPort(list, (i) => interfaceOf(i) === 0);
      return f;
    }
    f.kind = 'maybe';
    f.port = list.length === 1 ? list[0].path : '';
    // "USB-SERIAL CH340 (COM24)" without the port, which is said already.
    const said = list[0].friendly.replace(/\s*\(COM\d+\)\s*$/i, '');
    f.device = said && !said.startsWith('/dev/') ? clean(said, 60) : '';
    return f;
  }

  function flexFinding(r, groups) {
    const announced = clean(r.model, 24);
    const model = flexModel(groups, announced);
    const plain = !announced || /^flexradio$/i.test(announced);
    return {
      id: 'flex|' + (r.serial || r.ip), kind: 'found', via: 'network', brand: 'FlexRadio', model,
      name: plain ? 'FlexRadio' : 'FlexRadio ' + announced,
      nickname: clean(r.nickname, 32), port: '', ports: [], labels: {}, host: r.ip, device: '', search: 'Flex',
    };
  }

  // The same port under its other names: \\.\COM5, a Mac's tty./cu. pair.
  function portKey(p) {
    const s = String(p || '').trim().replace(/^\\\\\.\\/, '').replace(/^\/dev\/tty\./, '/dev/cu.');
    return /^com\d+$/i.test(s) ? s.toUpperCase() : s;
  }

  /**
   * What is already in use, so it is not offered as new: every saved radio's
   * ports and Flex address, and the ports of the keyer and the rotor.
   * exceptRigId: the radio this first run saved, which saving again replaces.
   */
  function savedFrom(settings, exceptRigId) {
    const s = settings || {};
    const ports = [s.winKeyerPort, s.rotorPort];
    const hosts = [];
    for (const r of Array.isArray(s.rigs) ? s.rigs : []) {
      if (!r || (exceptRigId && r.id === exceptRigId)) continue;
      const t = r.catTarget || {};
      ports.push(t.path, t.serialPort, t.pttPort, r.cwKeyPort);
      hosts.push(r.flexApiHost);
    }
    const some = (l) => l.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    return { ports: some(ports), hosts: some(hosts) };
  }

  const KIND_ORDER = { found: 0, looks: 1, maybe: 2 };

  /**
   * @param {{ports: object[], flex: object[], groups: object[], saved: {ports: string[], hosts: string[]}}} input
   * @returns {{findings: object[], savedPorts: string[]}} savedPorts: ports
   *   showing now that a saved radio uses, as they are said on the screen.
   */
  function detect(input) {
    const o = input || {};
    const saved = o.saved || {};
    const usedPorts = new Set((saved.ports || []).map(portKey));
    const usedHosts = new Set(saved.hosts || []);
    const devices = new Map();
    for (const i of portInfo(o.ports)) {
      const key = deviceKey(i, icomName(i));
      if (!devices.has(key)) devices.set(key, []);
      devices.get(key).push(i);
    }
    const findings = [];
    const savedPorts = [];
    for (const [key, list] of devices) {
      // One port in use: the whole radio is (its second port is not a new radio).
      const used = list.filter((i) => usedPorts.has(portKey(i.path)) || usedPorts.has(portKey(i.node)));
      if (used.length) { savedPorts.push(...used.map((i) => clean(i.node, 40))); continue; }
      findings.push(usbFinding(key, list, o.groups));
    }
    for (const r of o.flex || []) {
      if (!r || !r.ip || usedHosts.has(r.ip)) continue;
      const f = flexFinding(r, o.groups);
      if (!findings.some((x) => x.id === f.id)) findings.push(f);
    }
    // The Standard half of a two-port radio whose Enhanced half is listed as a
    // device of its own: the same radio, not another one.
    const half = (f, re) => f.device === 'cp2105' && f.ports.length === 1 &&
      re.test((portInfo(o.ports).find((i) => i.path === f.ports[0]) || {}).friendly || '');
    const enhanced = findings.filter((f) => half(f, /Enhanced COM Port/i)).length;
    let drop = enhanced;
    const kept = findings.filter((f) => !(drop > 0 && half(f, /Standard COM Port/i) && drop--));
    kept.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
    return { findings: kept, savedPorts };
  }

  /**
   * What the screen shows. hidden: ids the operator said "Not this one" to.
   * A port that only might be a radio is left out while a real one is showing;
   * it is still in the port list.
   */
  function view(findings, hidden) {
    const left = (findings || []).filter((f) => !(hidden && hidden.has(f.id)));
    const sure = left.filter((f) => f.kind !== 'maybe');
    return sure.length ? sure : left;
  }

  // --- Words ----------------------------------------------------------------------

  function an(name) { return (/^[AEIOU]/i.test(name) ? 'an ' : 'a ') + name; }
  /** A port as the screen says it. A Linux by-id path is 80 characters long, so it is said as /dev/ttyUSB0. */
  function portLabel(f, path) { return (f.labels && f.labels[path]) || clean(path, 40); }
  function both(l) {
    return l.length < 2 ? l.join('') : l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1];
  }

  /**
   * The words for one finding. action, the first button:
   *   connect      model and port (or address) are known
   *   choose-port  the model is known, which of its ports is not
   *   pick         the operator picks the model; the port is kept for it
   * @returns {{title: string, where: string, note: string, action: string, label: string, aria: string}}
   */
  function describe(f) {
    const port = f.port ? portLabel(f, f.port) : '';
    const ports = both(f.ports.map((p) => portLabel(f, p)));
    const at = f.via === 'network' ? 'at ' + f.host : f.port ? 'on ' + port : 'on ' + ports;
    if (f.kind === 'found') {
      const title = 'Found: ' + f.name;
      if (f.via === 'network') {
        const where = 'On your network' + (f.nickname ? ', named "' + f.nickname + '"' : '') + ' (' + f.host + ').';
        return f.model
          ? { title, where, note: '', action: 'connect', label: 'Connect it', aria: 'Connect ' + f.name + ' ' + at }
          : { title, where, note: 'POTACAT does not know this model by name yet. Pick the nearest one.', action: 'pick', label: 'Pick my radio', aria: 'Pick my radio, for the ' + f.name + ' ' + at };
      }
      if (f.port) return { title, where: 'Plugged in by USB (' + port + ').', note: '', action: 'connect', label: 'Connect it', aria: 'Connect ' + f.name + ' ' + at };
      return {
        title,
        where: 'Plugged in by USB (' + ports + ').',
        note: f.ports.length > 1
          ? 'This radio has ' + f.ports.length + ' ports, and their names do not say which one controls it.'
          : 'The port that controls it is not showing, only its other one.',
        action: 'choose-port', label: 'Choose its port', aria: 'Choose the port for ' + f.name,
      };
    }
    const pick = { action: 'pick', label: 'Pick my radio', aria: 'Pick my radio, ' + at };
    if (f.kind === 'looks') {
      let note = '';
      if (f.device === 'cp2105') {
        note = 'Many Yaesu radios, and a few others, show up with this pair of ports. ' +
          (f.port ? 'On a Yaesu, ' + port + ' is the one that controls the radio. ' : '') + 'Pick your model and POTACAT fills in the rest.';
      } else {
        note = 'Pick your model and POTACAT fills in the rest.';
      }
      return { title: 'This looks like ' + an(f.name), where: 'Plugged in by USB (' + (f.port ? port : ports) + ').', note, ...pick };
    }
    return {
      title: 'Something that could be a radio is ' + at,
      where: f.device ? 'The computer calls it "' + f.device + '".' : '',
      note: 'Its name does not say which radio it is. If it is yours, pick your model.',
      ...pick,
    };
  }

  /**
   * The sentence for the screen as a whole, also read out by a screen reader.
   * state: { ready: false until the first look is done, savedPorts }
   */
  function summary(shown, state) {
    const st = state || {};
    if (!shown.length) {
      if (!st.ready) return 'Looking for your radio...';
      const used = st.savedPorts || [];
      return used.length
        ? 'No other radio found yet. The one on ' + both(used) + ' is already set up.'
        : 'No radio found yet. Plug in the USB cable and turn the radio on.';
    }
    if (shown.length === 1) {
      const d = describe(shown[0]);
      return (d.title + '. ' + d.where).trim();
    }
    const found = shown.filter((f) => f.kind === 'found').length;
    if (found === shown.length) return found + ' radios found. Which one is yours?';
    return shown.length + (found ? ' possible radios.' : ' things that could be a radio.') + ' Which one is yours?';
  }

  // --- Watching ---------------------------------------------------------------------

  /**
   * Looks for as long as the screen is open. Each look starts only after the
   * last one ended, so a slow computer never has two at once. After stop()
   * nothing more is asked and a late answer is dropped.
   * deps: { listPorts, discoverFlex, groups, saved, onChange(result), setTimer, clearTimer }
   * onChange gets detect()'s result, first when the first port list is in and
   * then only when something changed.
   */
  function createWatcher(deps) {
    const setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimer || ((t) => clearTimeout(t));
    let run = 0; // 0 = stopped
    let runs = 0;
    let timers = new Set();
    let ports = null;
    let flex = new Map(); // key -> { radio, misses }
    let last = '';

    function later(me, fn, ms) {
      const t = setTimer(() => { timers.delete(t); if (run === me) fn(me); }, ms);
      timers.add(t);
    }
    function report() {
      if (!ports) return;
      const r = detect({ ports, flex: [...flex.values()].map((x) => x.radio), groups: deps.groups, saved: deps.saved });
      const sig = JSON.stringify(r);
      if (sig === last) return;
      last = sig;
      deps.onChange(r);
    }
    async function lookPorts(me) {
      let list = null;
      try { list = await deps.listPorts(); } catch { list = null; }
      if (run !== me) return;
      // A list that failed says nothing about what is plugged in: keep the last one.
      if (Array.isArray(list)) ports = list;
      else if (!ports) ports = [];
      report();
      later(me, lookPorts, PORT_POLL_MS);
    }
    async function lookFlex(me) {
      let heard = [];
      try { heard = (await deps.discoverFlex()) || []; } catch { heard = []; }
      if (run !== me) return;
      const now = new Set();
      for (const radio of heard) {
        if (!radio || !radio.ip) continue;
        const k = radio.serial || radio.ip;
        now.add(k);
        flex.set(k, { radio, misses: 0 });
      }
      for (const [k, x] of flex) if (!now.has(k) && ++x.misses >= FLEX_MISSES) flex.delete(k);
      report();
      later(me, lookFlex, FLEX_GAP_MS);
    }
    return {
      start() {
        if (run) return;
        run = ++runs;
        ports = null;
        flex = new Map();
        last = '';
        lookPorts(run);
        lookFlex(run);
      },
      stop() {
        run = 0;
        for (const t of timers) clearTimer(t);
        timers = new Set();
      },
      running: () => run !== 0,
    };
  }

  return { PORT_POLL_MS, FLEX_GAP_MS, FLEX_MISSES, clean, detect, view, describe, summary, savedFrom, portLabel, createWatcher };
});
