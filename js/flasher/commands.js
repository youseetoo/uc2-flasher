// js/flasher/commands.js
// Builders for the UC2 serial JSON commands (firmware uc2-esp32, serial protocol 3).
// Reference: https://docs.openuc2.com/dev/sw/interface/reference/serial-commands
// Pure functions: return plain objects, no I/O.

// The board names the qid of a request in its reply and its end. It counts on from the time, so that
// the end of a move from before a page reload fits no request; uc2rest on the server stays below 1e9.
let nextQid = 1e9 + (Math.floor(Date.now() / 1000) % 1e9);
export const newQid = () => (nextQid += 1);
const request = (task, fields) => ({ task, qid: newQid(), ...fields });

export const AXES = { A: 0, X: 1, Y: 2, Z: 3 };
// Extra logical axes on a CAN master, e.g. the four axes of a standalone v4 satellite
export const AXES_EXT = { B: 4, C: 5, D: 6, E: 7 };

// ── Motor ────────────────────────────────────────────────────────────────
// targets: {stepperid: position}, absolute steps. The axes start together.
export function motorMove(targets, { speed = 20000, acceleration = 0 } = {}) {
  const steppers = Object.entries(targets).map(([id, position]) => {
    const s = { stepperid: Number(id), position, speed };
    if (acceleration > 0) s.acceleration = acceleration;   // without it: as in the move before
    return s;
  });
  return request('/motor_act', { motor: { steppers } });
}
export const motorJog = (stepperid, speed) => request('/motor_act', { motor: { steppers: [{ stepperid, isforever: 1, speed }] } });
export const motorStop = (stepperid) => request('/motor_act', { motor: { steppers: [{ stepperid, isStop: 1 }] } });
export const motorEnable = (on, auto) => request('/motor_act', { isen: on ? 1 : 0, ...(auto !== undefined && { isenauto: auto ? 1 : 0 }) });
export const motorGet = () => request('/motor_get');
// steppers: from the reply to motorGet or the end of a motion
export function positionOf(steppers, stepperid) {
  const position = steppers.find((s) => s.stepperid === stepperid)?.position;
  if (typeof position !== 'number') throw new Error(`axis ${stepperid} has no position: its motor board is missing or needs new firmware`);
  return position;
}

// offset: steps to go away from the switch afterwards. endstoppolarity: level of the pressed switch, -1 = the stored one.
export function home(stepperid, { timeout = 20000, speed = 15000, direction = -1, endstoppolarity = -1, offset = 0, hardhome = false } = {}) {
  const s = { stepperid, timeout, speed, direction };
  if (endstoppolarity >= 0) s.endstoppolarity = endstoppolarity;
  if (offset) s.endoffset = -direction * Math.abs(offset);
  if (hardhome) s.hardhome = 1;                            // must be a number
  return request('/home_act', { home: { steppers: [s] } });
}

// ── Laser / LED ──────────────────────────────────────────────────────────
export const laser = (LASERid, LASERval) => request('/laser_act', { LASERid, LASERval });
export const ledFill = (r, g, b) => request('/ledarr_act', { led: { action: 'fill', r, g, b } });
export const ledOff = () => request('/ledarr_act', { led: { action: 'off' } });
export const ledHalves = (region, r, g, b) => request('/ledarr_act', { led: { action: 'halves', region, r, g, b } });
export const ledRings = (radius, r, g, b) => request('/ledarr_act', { led: { action: 'rings', radius, r, g, b } });
export const ledSingle = (ledIndex, r, g, b) => request('/ledarr_act', { led: { action: 'single', ledIndex, r, g, b } });

// ── Galvo scanner (/galvo_act, /galvo_get) ───────────────────────────────
export const GALVO_TRIGGER_MODES = ['AUTO', 'HIGH', 'LOW', 'CONTINUOUS'];
export const GALVO_MAX_POINTS = 256;   // SCANNER_MAX_ARBITRARY_POINTS in the firmware
const assertDac = (v, what) => {
  if (!Number.isInteger(v) || v < 0 || v > 4095) throw new Error(`${what} must be a whole number 0–4095 (12-bit DAC)`);
};
// Starts a raster scan. cfg = the firmware's ScanConfig keys (nx, ny, x_min … hw_pixel_clock).
// bidirectional must be a JSON bool: the board's local parser tests cJSON_IsTrue, a 1 is ignored.
export const galvoScan = (cfg) => request('/galvo_act', { config: { ...cfg, bidirectional: !!cfg.bidirectional } });
export const galvoStop = () => request('/galvo_act', { stop: true });
// Stops the scan and parks the beam at a fixed DAC position.
export function galvoGoto(x, y) {
  assertDac(x, 'x'); assertDac(y, 'y');
  return request('/galvo_act', { galvo: { x, y } });
}
// Loops over the points until stopped. The board reads x, y and dwell_us only.
export function galvoPoints(points, trigger = 'AUTO') {
  if (!GALVO_TRIGGER_MODES.includes(trigger)) throw new Error(`trigger must be one of ${GALVO_TRIGGER_MODES.join(', ')}`);
  if (!points.length || points.length > GALVO_MAX_POINTS) throw new Error(`1–${GALVO_MAX_POINTS} points`);
  points.forEach((p, i) => {
    assertDac(p.x, `point ${i + 1} x`); assertDac(p.y, `point ${i + 1} y`);
    if (!Number.isInteger(p.dwell_us) || p.dwell_us < 0) throw new Error(`point ${i + 1}: dwell must be a whole number of µs`);
  });
  return request('/galvo_act', { laser_trigger: trigger, points: points.map(({ x, y, dwell_us }) => ({ x, y, dwell_us })) });
}
export function galvoTrigger(mode) {
  if (!GALVO_TRIGGER_MODES.includes(mode)) throw new Error(`mode must be one of ${GALVO_TRIGGER_MODES.join(', ')}`);
  return request('/galvo_act', { laser_trigger: mode });
}
export const galvoGet = () => request('/galvo_get');

// ── TMC2209 ──────────────────────────────────────────────────────────────
export function tmcSet(axis, values) {
  const cmd = request('/tmc_act', { axis });
  for (const k of ['msteps', 'rms_current', 'sgthrs', 'semin', 'semax', 'blank_time', 'toff']) {
    if (Number.isFinite(values[k]) && values[k] > 0) cmd[k] = values[k];   // 0 = keep
  }
  return cmd;
}
export const tmcGet = (axis) => request('/tmc_get', { axis });   // only on the port of the board that has the driver

// ── State / system ───────────────────────────────────────────────────────
export const stateGet = () => request('/state_get');
export const modulesGet = () => request('/modules_get');
export const busPower = (on) => request('/state_act', { power: on ? 1 : 0 });
export const restart = () => request('/state_act', { restart: 1 });
export const btScan = () => request('/bt_scan');

// ── CAN (CANopen builds) ─────────────────────────────────────────────────
export const canGet = () => request('/can_get');
// probeRange false: only the nodes that a route names
export const canScan = (probeRange = true) => request('/can_act', { scan: true, probeRange });
export function setOwnNodeId(nodeId) {
  assertNode(nodeId);
  return request('/can_act', { nodeId });
}
export function setRemoteNodeId(target, newId) {
  assertNode(target); assertNode(newId);
  return request('/can_act', { setRemoteNodeId: newId, target });
}
export const rebootNode = (nodeId) => request('/can_act', { restart: nodeId });   // 0 = the board itself
export const routeGet = () => request('/route_get');
export const ROUTE_TYPES = ['MOTOR', 'LASER', 'LED', 'GALVO', 'HOME', 'TMC'];
// MOTOR also sets HOME and TMC of that axis (firmware). subAxis = axis/channel on the node.
export function routeSet(type, id, where, nodeId = 0, subAxis = id, persist = false) {
  if (!ROUTE_TYPES.includes(type)) throw new Error(`type must be one of ${ROUTE_TYPES.join(', ')}`);
  if (!Number.isInteger(id) || id < 0 || id > 63) throw new Error('id must be 0–63');
  const c = request('/route_set', { type, id, where });
  if (where === 'REMOTE') {
    assertNode(nodeId);
    if (!Number.isInteger(subAxis) || subAxis < 0 || subAxis > 3) throw new Error('subAxis must be 0–3');
    c.nodeId = nodeId; c.subAxis = subAxis;
  }
  if (persist) c.persist = 1;
  return c;
}
export const routeReset = () => request('/route_set', { reset: 1 });
// Routes for a multi-axis satellite (standalone v4): motors motorBase..+3 -> axes 0-3,
// lasers laserBase..+2 -> its laser channels 1-3.
export function multiAxisRoutes(nodeId, motorBase = 4, laserBase = 5) {
  const cmds = [];
  for (let k = 0; k < 4; k++) cmds.push(routeSet('MOTOR', motorBase + k, 'REMOTE', nodeId, k, true));
  for (let k = 0; k < 3; k++) cmds.push(routeSet('LASER', laserBase + k, 'REMOTE', nodeId, k + 1, true));
  return cmds;
}

// ── Runtime config (NVS, needs a reboot) ─────────────────────────────────
export function setRole(role, nodeId) {   // 0 standalone, 1 master, 2 satellite
  const c = request('/config_set', { canRole: role });
  if (nodeId !== undefined) { assertNode(nodeId); c.canNodeId = nodeId; }
  return c;
}

const SDO_TYPES = ['u8', 'u16', 'u32', 'i32'];
export function sdo(node, index, sub, type, op = 'r', value) {
  assertNode(node);
  if (!SDO_TYPES.includes(type)) throw new Error(`type must be one of ${SDO_TYPES.join(', ')}`);
  const s = { node, index, sub, op, type };   // index is sent as a decimal number
  if (op === 'w') s.value = value;
  return request('/can_act', { sdo: s });
}

function assertNode(n) {
  if (!Number.isInteger(n) || n < 1 || n > 127) throw new Error('CANopen node ID must be 1–127');
}

// Parse "0x2001" or "8193" into a number
export function parseIndex(text) {
  const t = String(text).trim();
  const n = /^0x/i.test(t) ? parseInt(t, 16) : parseInt(t, 10);
  if (!Number.isFinite(n) || n < 0 || n > 0xffff) throw new Error('OD index must be 0x0000–0xFFFF');
  return n;
}
