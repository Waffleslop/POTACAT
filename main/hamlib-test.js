// Test Connection for a Hamlib radio: the live rigctld stops, one of the test's own answers, and the live one comes back.
// main.js owns both rigctld processes, so that quitting ends them.
const CatGate = require('../lib/cat-connect-gate'); // why no radio link, said once (#407)
const { explainRigctldFailure } = require('../lib/rigctld-stderr');
const { RIGCTLD_HOST } = require('../lib/rigctld-bind'); // POTACAT's own rigctld: loopback only

module.exports = function startHamlibTest({
  ipcMain, settingsOwner, sendCatLog, connectCatSafe, waitForSerialPortFree, rigctld,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Called by main.js at start, where this handler has always been registered.
function register() {
  ipcMain.handle('test-hamlib', async (_e, config) => {
    const { rigId, serialPort, baudRate, dtrOff } = config;
    let testProc = null;
    const net = require('net');
    // Kill live rigctld first — two rigctld instances can't share a serial port
    // Wait for the port, don't guess at it. 300ms was usually enough and
    // sometimes wasn't; stopLive returns as soon as the process is reaped.
    const hadLiveRigctld = await rigctld.stopLive();
    if (hadLiveRigctld && !(await waitForSerialPortFree(serialPort, 4000))) {
      sendCatLog(`[rigctld] ${serialPort} is still busy 4 s after the live rigctld exited — another program may hold it`);
    }

    // Whether the OS lists the port: Hamlib on Windows calls a port another
    // program holds "No such file or directory" (NO4D, Jupiter on COM3).
    let portListed;
    try {
      const want = String(serialPort || '').trim().toLowerCase();
      const ports = await require('serialport').SerialPort.list();
      portListed = ports.some((p) => String(p.path || '').toLowerCase() === want);
    } catch { portListed = undefined; }
    const explain = (fallback) => explainRigctldFailure(rigctld.errors(), fallback, { portListed });

    try {
      testProc = await rigctld.startTest({ rigId, serialPort, baudRate, dtrOff, verbose: true }, '4533');

      // Give rigctld time to initialize and open the serial port
      await new Promise((r) => setTimeout(r, 1000));

      // Check if rigctld already exited (bad config, serial port issue, etc.)
      if (testProc.exitCode !== null) {
        const lastLine = rigctld.errors().trim().split('\n').pop() || `rigctld exited with code ${testProc.exitCode}`;
        return { success: false, error: explain(lastLine) };
      }

      const freq = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          sock.destroy();
          const lines = rigctld.errors().trim().split('\n').filter(Boolean);
          const hint = lines.slice(-3).join(' | ');
          reject(new Error(explain(hint ? `Timed out — rigctld: ${hint}` : 'Timed out waiting for rigctld response')));
        }, 5000);

        const sock = net.createConnection({ host: RIGCTLD_HOST, port: 4533 }, () => {
          sock.write('f\n');
        });

        let data = '';
        sock.on('data', (chunk) => {
          data += chunk.toString();
          if (data.includes('\n')) {
            clearTimeout(timeout);
            sock.destroy();
            const line = data.trim().split('\n')[0];
            // rigctld returns frequency in Hz as a number, or RPRT -N on error
            if (line.startsWith('RPRT')) {
              const { rprtMessage } = require('../lib/codecs/rigctld-codec');
              const meaning = rprtMessage(line);
              reject(new Error(meaning ? `${meaning} (${line})` : `rigctld error: ${line}`));
            } else {
              resolve(line);
            }
          }
        });

        sock.on('error', (err) => {
          clearTimeout(timeout);
          // Surface rigctld's stderr if available — it has the real error
          const lastLine = rigctld.errors().trim().split('\n').pop();
          reject(new Error(explain(lastLine || `Connection failed: ${err.message}`)));
        });
      });

      return CatGate.withWsjtxTestNote(settings, { success: true, frequency: freq });
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      // WAIT for the test rigctld to release the serial port before anything
      // else opens it. Killing and immediately reconnecting raced the dying
      // process straight into "Resource busy" — and because a failed restore
      // leaves no rig connected, it looked like Save Rig had not persisted.
      if (testProc) await rigctld.endTest(testProc);
      // Restart live rigctld if one was running before the test
      if (hadLiveRigctld && settings.catTarget && settings.catTarget.type === 'rigctld') {
        connectCatSafe('rigctld restore after test');
      }
    }
  });
}

return { register };
};
