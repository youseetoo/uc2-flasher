// js/flasher/serial.js
// One shared serial connection for the Test, Scan, Galvo and Configure tabs: WebSerial in this
// browser, or (served by server/server.py) the server's port to a board on the microscope.
// Serial protocol 3 (DOCS/SERIAL_PROTOCOL.md of uc2-esp32): one JSON object per line. A request gets
// one reply ("ok"), a motion later one "end"; an "event" comes unasked. Other lines are log output.

import { newQid, stateGet } from './commands.js';

export const PROTOCOL = 3;           // UC2_PROTOCOL in main/src/serial/Protocol.h of uc2-esp32
const START_MS = 8000;               // opening the port restarts most boards; a CAN master needs about 3 s
const listeners = new Set();
const waiting = new Map();           // qid -> { key: 'ok' | 'end', resolve, reject, timer }
let oldFrames = false;               // the board framed its answer with ++ and --
let problem = '';                    // why the tabs cannot work with this board, '' = they can
let port = null, reader = null, writer = null, readLoop = null;
let bridge = null;   // {since, connected, timer} while connected through the server
let showLogs = true;

// ── Flasher server (same origin; absent on GitHub Pages) ─────────────────
export const server = { available: false, use: false };

export async function api(name, body) {
  const r = await fetch(`api/${name}`, body === undefined ? {} :
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

export async function detectServer() {
  try { server.available = 'lines' in (await api('rx?since=999999999')); }
  catch { server.available = false; }
  server.use = server.available;
  return server.available;
}

// ── Lines (pure, unit-tested in tests/flasher.test.mjs) ──────────────────
export function createLineParser(onMessage, onLog) {
  let buf = '';
  return (chunk) => {
    buf += chunk.replace(/\0/g, '');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let m = null;
      if (line.startsWith('{')) try { m = JSON.parse(line); } catch { /* cut off by a restart */ }
      if (m && ('ok' in m || 'end' in m || 'event' in m)) onMessage(m, line);
      else if (line) onLog(line);
    }
  };
}

// Why these tabs cannot work with a board, '' if they can. info: { uc2, firmware }, null = no answer.
export function problemWith(info) {
  if (!info) {
    return 'The board does not answer. Is the baud rate right (921600 for the HAT+, 115200 for the others)? '
      + 'If there is no UC2 firmware on it yet, flash it in the Flash tab.';
  }
  if (info.uc2 === PROTOCOL) return '';
  if (info.uc2 > PROTOCOL) return `The firmware of this board (${info.firmware}) is newer than this page. Reload the page.`;
  return `The firmware of this board${info.firmware ? ` (${info.firmware})` : ''} is too old for the tabs Test, Scan, Galvo and Configure CAN. `
    + 'Flash a newer one first.';
}

// ── Console ──────────────────────────────────────────────────────────────
export function log(text, type = 'info') {
  const el = document.getElementById('consoleOutput');
  if (!el) return;
  if (type === 'log' && !showLogs) return;
  const line = document.createElement('div');
  line.className = type;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
  el.appendChild(line);
  while (el.childElementCount > 800) el.firstElementChild.remove();
  el.scrollTop = el.scrollHeight;
}
export function clearConsole() {
  const el = document.getElementById('consoleOutput');
  if (el) el.innerHTML = '';
}
export function setShowLogs(v) { showLogs = v; }

// ── Connection ───────────────────────────────────────────────────────────
export const isConnected = () => !!writer || !!bridge?.connected;
export const isReady = () => isConnected() && !problem;      // and the board understands the tabs
export function onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); }

const lineParser = () => createLineParser(
  (m, raw) => {
    log(raw, m.ok === 0 ? 'error' : 'end' in m && m.end !== 'reached' ? 'warning' : 'success');
    if (m.event === 'start') loseAll('the board has started again');
    const w = waiting.get(m.qid);
    if (w && (w.key in m || m.ok === 0)) {
      settle(m.qid);
      if (m.ok === 0) w.reject(new Error(`${m.message || 'the board refused it'} (${m.error})`));
      else w.resolve(m);
    }
    listeners.forEach((fn) => { try { fn(m); } catch (e) { console.error(e); } });
  },
  (line) => { if (line === '++') oldFrames = true; log(line, 'log'); },
);

function settle(qid) {
  clearTimeout(waiting.get(qid)?.timer);
  waiting.delete(qid);
}

// No answer comes any more for what is still open.
function loseAll(why) {
  for (const [qid, w] of waiting) { settle(qid); w.reject(new Error(why)); }
}

// Resolves with the reply to cmd, or with end: true with the end of its motion, for which the board has
// no time limit. Rejects when the board refuses, does not answer or is gone. The board answers one request
// after the other, and one to a CAN node that is not there takes seconds.
export function request(cmd, { end = false, timeout = 15000, write = send } = {}) {
  return new Promise((resolve, reject) => {
    const lose = (why) => { settle(cmd.qid); reject(new Error(why)); };
    waiting.set(cmd.qid, { key: end ? 'end' : 'ok', resolve, reject, timer: end ? 0 : setTimeout(lose, timeout, 'the board did not answer') });
    write(cmd).then((ok) => ok || lose(problem || 'not connected'), (e) => lose(e.message));
  });
}

// Asks the board who it is, and lets the tabs work only with one that fits.
async function identify() {
  oldFrames = false;
  setProblem('The board has not said yet which firmware it has.', 'Connecting…');
  let info = null;
  if (bridge) {
    const i = await api('info');      // the server has asked already
    if (i.pindef) info = { uc2: i.protocol, board: i.pindef, firmware: i.fwVersion };
  } else {
    const giveUp = Date.now() + START_MS;
    await writeLine('');              // ends a line that another program left unfinished
    while (!info && !oldFrames && isConnected() && Date.now() < giveUp) {
      info = await request(stateGet(), { timeout: 700, write: (c) => writeLine(JSON.stringify(c)).then(() => true) }).catch(() => null);
    }
    if (oldFrames) info = { uc2: 1 };
  }
  if (!isConnected()) return;
  const why = problemWith(info);
  setProblem(why, why && (info ? 'Other firmware' : 'No answer'));
  log(why || `${info.board}, firmware ${info.firmware}`, why ? 'warning' : 'info');
}

function setProblem(text, badge) {
  problem = text;
  updateStatus(badge);
  document.getElementById('firmwareNoticeText').textContent = text;
  document.getElementById('firmwareNotice').classList.toggle('hidden', !text || badge === 'Connecting…');
}

// port: the server's serial port (server mode only)
export async function connect(baudRate, serverPort) {
  if (server.use) return connectServer(baudRate, serverPort);
  if (!('serial' in navigator)) throw new Error('WebSerial not supported – use Chrome, Edge or Opera');
  port = await navigator.serial.requestPort();
  await port.open({ baudRate, bufferSize: 8192 });
  const decoder = new TextDecoderStream();
  port.readable.pipeTo(decoder.writable).catch(() => {});
  reader = decoder.readable.getReader();
  const encoder = new TextEncoderStream();
  encoder.readable.pipeTo(port.writable).catch(() => {});
  writer = encoder.writable.getWriter();

  const parse = lineParser();
  readLoop = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) parse(value);
      }
    } catch (e) {
      log(`The connection is gone: ${e.message}`, 'error');
      setTimeout(disconnect);         // after this loop, which disconnect() waits for
    }
  })();
  log(`Connected at ${baudRate} baud. Opening the port usually restarts the board.`, 'info');
  await identify();
}

async function connectServer(baudRate, serverPort, force = false) {
  if (!serverPort) throw new Error('Pick the board\'s serial port on the microscope');
  log(`Connecting to ${serverPort} on the microscope…`, 'info');
  const res = await api('connect', { port: serverPort, baud: baudRate, force });
  if (res.status === 'refused') {
    if (confirm(`${res.reasons.join('\n')}\n\nConnect anyway?`)) return connectServer(baudRate, serverPort, true);
    throw new Error(res.reasons.join(' '));
  }
  if (res.status !== 'success') throw new Error(res.message || 'connect failed');
  const parse = lineParser();
  bridge = { since: 0, connected: true, session: res.session, timer: null };
  const tick = async () => {
    if (!bridge) return;
    try {
      const r = await api(`rx?since=${bridge.since}`);
      for (const l of r.lines) parse(`${l.line}\n`);
      if (r.lines.length) bridge.since = r.lines[r.lines.length - 1].seq;
      if (bridge.connected !== r.connected || bridge.session !== r.session) {   // flashing takes the port for a while
        Object.assign(bridge, { connected: r.connected, session: r.session });
        loseAll('the server has closed the port');
        if (r.connected) await identify(); else setProblem('');
      }
    } catch { /* server restarting */ }
    if (bridge) bridge.timer = setTimeout(tick, 250);
  };
  tick();
  log(`Connected to ${serverPort} on the microscope.`, 'info');
  await identify();
}

export async function disconnect() {
  loseAll('disconnected');
  if (bridge) {
    clearTimeout(bridge.timer);
    bridge = null;
    await api('disconnect').catch(() => {});
    setProblem('');
    log('Disconnected', 'info');
    return;
  }
  try { await reader?.cancel(); } catch { /* device gone */ }
  try { await writer?.close(); } catch { /* device gone */ }
  try { await readLoop; } catch { /* ignore */ }
  try { await port?.close(); } catch { /* device gone */ }
  port = reader = writer = readLoop = null;
  setProblem('');
  log('Disconnected', 'info');
}

// A command of a tab goes only to a board that fits: firmware from before protocol 3 would take the
// position of a move for its length. Text from the console goes to any board; it gets a qid if it has none.
export async function send(cmd) {
  if (!isConnected()) { log('Not connected – click "Connect" first', 'error'); return false; }
  let line = cmd;
  if (typeof cmd !== 'string') {
    if (problem) { log(problem, 'error'); return false; }
    line = JSON.stringify(cmd);
  } else if (line.startsWith('{')) {
    try { line = JSON.stringify({ qid: newQid(), ...JSON.parse(line) }); } catch (e) { log(`Invalid JSON: ${e.message}`, 'error'); return false; }
  }
  try { await writeLine(line); } catch (e) { log(e.message, 'error'); return false; }
  log(`> ${line}`, 'sent');
  return true;
}

async function writeLine(line) {
  if (!bridge) return writer.write(`${line}\n`);
  const res = await api('serial_send', { line });
  if (res.status !== 'success') throw new Error(res.message || 'send failed');
}

export function updateStatus(badge) {
  const on = isConnected();
  document.querySelectorAll('[data-conn-status]').forEach((el) => {
    el.textContent = on ? badge || 'Connected' : 'Disconnected';
    el.className = `badge ${!on ? 'bg-secondary' : badge ? 'bg-warning text-dark' : 'bg-success'}`;
  });
  document.querySelectorAll('[data-conn-btn]').forEach((el) => {
    el.innerHTML = on ? '<i class="bi bi-plug-fill"></i> Disconnect' : '<i class="bi bi-plug"></i> Connect';
  });
  document.querySelectorAll('[data-needs-conn]').forEach((el) => { el.disabled = !isReady(); });
  document.querySelectorAll('[data-needs-port]').forEach((el) => { el.disabled = !on; });     // works with any firmware
}
