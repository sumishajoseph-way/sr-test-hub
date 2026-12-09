import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';

/**
 * Android device for the live view and for App cases (the real Way app): an emulator or a phone over adb.
 *
 * Safety: a physical phone is used only when ANDROID_SERIAL names it. Without that, only emulators (emulator-*)
 * are picked, so a phone plugged in for something else is never touched.
 */

const SDK = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(process.env.LOCALAPPDATA || os.homedir(), 'Android', 'Sdk');
const exe = (p) => (process.platform === 'win32' ? `${p}.exe` : p);
const ADB = fs.existsSync(path.join(SDK, 'platform-tools', exe('adb'))) ? path.join(SDK, 'platform-tools', exe('adb')) : 'adb';
const EMULATOR = path.join(SDK, 'emulator', exe('emulator'));
const AVD = process.env.ANDROID_AVD || 'srhub_pixel7';
const MIN_FREE_GB = 8; // the emulator's data partition plus room for the OS: never fill the disk

function run(cmd, args, { timeout = 15_000, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

const adb = (serial, args, opts) => run(ADB, serial ? ['-s', serial, ...args] : args, opts);
export const adbRun = adb;
export const adbPath = () => ADB;

/** Devices adb sees, marked usable or not under the safety rule above. */
export async function listDevices() {
  let out;
  try { out = await adb(null, ['devices', '-l'], { timeout: 8000 }); } catch (e) { return { adb: false, error: `adb not found or not running (${ADB})`, devices: [] }; }
  const devices = out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [serial, state, ...rest] = l.split(/\s+/);
    const model = rest.find((r) => r.startsWith('model:'))?.slice(6) || '';
    const emulator = serial.startsWith('emulator-');
    const allowed = emulator || serial === process.env.ANDROID_SERIAL;
    return { serial, state, model: model.replace(/_/g, ' '), emulator, allowed };
  });
  return { adb: true, devices };
}

/** The device the hub drives, or null (with the reason). */
export async function pickDevice() {
  const { adb: ok, error, devices } = await listDevices();
  if (!ok) return { device: null, reason: error };
  const wanted = process.env.ANDROID_SERIAL;
  const d = wanted ? devices.find((x) => x.serial === wanted) : devices.find((x) => x.emulator && x.state === 'device');
  if (d?.state === 'device') return { device: d };
  const phones = devices.filter((x) => !x.allowed);
  const reason = wanted ? `ANDROID_SERIAL=${wanted} is not connected`
    : phones.length ? `no emulator running (${phones.length} phone${phones.length > 1 ? 's' : ''} connected: set ANDROID_SERIAL to use one)`
      : 'no emulator running';
  return { device: null, reason };
}

export function freeDiskGb(dir = path.join(os.homedir(), '.android')) {
  try { const s = fs.statfsSync(fs.existsSync(dir) ? dir : os.homedir()); return (s.bavail * s.bsize) / 1024 ** 3; } catch { return null; }
}

export function avdInfo() {
  const ini = path.join(os.homedir(), '.android', 'avd', `${AVD}.ini`);
  return { name: AVD, exists: fs.existsSync(ini), emulator: fs.existsSync(EMULATOR) };
}

let emulatorProc = null;
/** Starts the configured AVD headless (no window: its screen is shown in the dashboard). */
export async function startEmulator() {
  const info = avdInfo();
  if (!info.emulator) throw new Error(`Android emulator not found under ${SDK}`);
  if (!info.exists) throw new Error(`AVD "${AVD}" does not exist: create it with avdmanager, or set ANDROID_AVD`);
  const free = freeDiskGb();
  if (free !== null && free < MIN_FREE_GB) throw new Error(`only ${free.toFixed(1)} GB free on the disk: the emulator needs about ${MIN_FREE_GB} GB. Free some space, or connect a phone and set ANDROID_SERIAL`);
  if (emulatorProc && emulatorProc.exitCode === null) return { started: false, note: 'already starting' };
  emulatorProc = spawn(EMULATOR, ['-avd', AVD, '-no-window', '-no-audio', '-no-boot-anim', '-gpu', 'swiftshader_indirect', '-no-snapshot-save'], { detached: false, windowsHide: true, stdio: 'ignore' });
  return { started: true };
}

export async function stopEmulator() {
  const { device } = await pickDevice();
  if (device?.emulator) await adb(device.serial, ['emu', 'kill']).catch(() => {});
  emulatorProc?.kill();
  emulatorProc = null;
}

/** Live screen: one capture loop per device, shared by every viewer, running only while someone watches. */
const viewers = new Set();
let latest = null; // { png, at, serial }
let looping = false;

async function captureLoop() {
  if (looping) return;
  looping = true;
  try {
    while (viewers.size) {
      const t0 = Date.now();
      const { device } = await pickDevice();
      if (!device) { latest = null; await sleep(2000); continue; }
      const png = await adb(device.serial, ['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 8000 }).catch(() => null);
      if (png?.length > 100) {
        latest = { png, at: Date.now(), serial: device.serial };
        for (const v of viewers) v(latest);
      }
      await sleep(Math.max(0, 300 - (Date.now() - t0)));
    }
  } finally { looping = false; }
}

/**
 * Live video of the device screen: the phone's own H.264 encoder (screenrecord), sent as-is to the browser, which
 * decodes it with WebCodecs. Full resolution at the screen's frame rate, far sharper and faster than screenshots.
 * screenrecord stops after 3 minutes, so it is restarted on the same response (each start sends a fresh key frame).
 */
export function streamVideo(req, res) {
  let proc = null;
  let closed = false;
  const start = async () => {
    if (closed) return;
    const { device } = await pickDevice();
    if (!device) return setTimeout(start, 2000);
    await wake(device.serial);
    proc = spawn(ADB, ['-s', device.serial, 'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', '12000000', '-'], { windowsHide: true });
    proc.stdout.pipe(res, { end: false });
    proc.on('close', () => { proc = null; if (!closed) setTimeout(start, 150); });
    proc.on('error', () => {});
  };
  req.on('close', () => { closed = true; proc?.kill(); });
  start();
}

/** Turns the screen on if it went to sleep (does not change any device setting). */
export async function wake(serial) {
  const s = serial || (await pickDevice()).device?.serial;
  if (s) await adb(s, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']).catch(() => {});
}

/** Adds a viewer; returns its unsubscribe function. */
export function watchScreen(onFrame) {
  viewers.add(onFrame);
  if (latest) onFrame(latest);
  captureLoop();
  return () => viewers.delete(onFrame);
}

/** Taps/typing from the dashboard (lets a person take over the device). Coordinates are in device pixels. */
export async function input(kind, a = {}) {
  const { device } = await pickDevice();
  if (!device) throw new Error('no device');
  const n = (v) => String(Math.max(0, Math.round(Number(v) || 0)));
  if (kind === 'tap') return adb(device.serial, ['shell', 'input', 'tap', n(a.x), n(a.y)]);
  if (kind === 'swipe') return adb(device.serial, ['shell', 'input', 'swipe', n(a.x1), n(a.y1), n(a.x2), n(a.y2), n(a.ms || 250)]);
  if (kind === 'key') {
    const keys = { back: 'KEYCODE_BACK', home: 'KEYCODE_HOME', recents: 'KEYCODE_APP_SWITCH', enter: 'KEYCODE_ENTER' };
    if (!keys[a.key]) throw new Error('unknown key');
    return adb(device.serial, ['shell', 'input', 'keyevent', keys[a.key]]);
  }
  throw new Error('unknown input');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
