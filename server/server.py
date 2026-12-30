"""UC2 flasher server: the web flasher's UI, with the board on this machine.

Serves the flasher page (index.html, one directory up or WEB_DIR) and a JSON
API on top of ImSwitch's imswitch/imcontrol/model/canbus (the code behind
UC2ConfigController): firmware lookup on the firmware-image-server pallet or a
GitHub release, the verified update of all boards, CAN streaming OTA per node,
esptool flashing over USB, and a serial bridge (rx / serial_send) so the page's
Test, Scan and Configure tabs reach a board plugged into this machine.

    CANBUS_DIR=~/ImSwitch/imswitch/imcontrol/model/canbus python server/server.py

API: GET or POST /api/<name>; arguments as query parameters or a JSON body.
Long jobs (flash, ota, update) start in the background; poll /api/status.

Never run this while ImSwitch holds the same serial port (AGENTS.md §6.6).
"""
import collections
import importlib.util
import json
import logging
import os
import struct
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import requests
import uc2rest

HERE = Path(__file__).resolve().parent
WEB_DIR = Path(os.environ.get("WEB_DIR", HERE.parent))
try:
    import canbus  # copied next to this file in the Docker image
except ImportError:  # outside Docker: an ImSwitch checkout's canbus package
    _pkg = Path(os.environ.get("CANBUS_DIR", "canbus")).expanduser()
    if not (_pkg / "__init__.py").exists():
        sys.exit(f"canbus package not found at {_pkg}: set CANBUS_DIR to "
                 "<ImSwitch>/imswitch/imcontrol/model/canbus")
    _spec = importlib.util.spec_from_file_location("canbus", _pkg / "__init__.py",
                                                   submodule_search_locations=[str(_pkg)])
    canbus = importlib.util.module_from_spec(_spec)
    sys.modules["canbus"] = canbus
    _spec.loader.exec_module(canbus)

FIRMWARE_URL = os.environ.get("FIRMWARE_URL", "http://host.docker.internal/firmware")
FIRMWARE_RELEASE = os.environ.get("FIRMWARE_RELEASE") or None  # "latest" or a tag
IMSWITCH_URL = os.environ.get("IMSWITCH_URL", "http://host.docker.internal:8001")

# ── log ring buffer, shown in the UI ────────────────────────────────────────
LOG = collections.deque(maxlen=1000)
_seq = [0]


class _RingHandler(logging.Handler):
    def emit(self, record):
        _seq[0] += 1
        LOG.append((_seq[0], self.format(record)))


logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
_ring = _RingHandler()
_ring.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%H:%M:%S"))
logging.getLogger().addHandler(_ring)
log = logging.getLogger("uc2-flasher")

# Raw lines from the board, for the page's serial console (seq, text)
RX = collections.deque(maxlen=2000)
_rx_seq = [0]


def _on_rx(line: str):
    _rx_seq[0] += 1
    RX.append((_rx_seq[0], line))


class Link:
    """Our own serial connection to the USB board (the CAN master), as CanNetwork
    needs it: esptool releases it and restores it after flashing."""

    def __init__(self):
        self.esp = None        # the uc2rest client, None without a board that fits
        self.port, self.baud = None, None
        self.misfit = None     # what a board says about itself whose firmware does not fit
        self.session = 0       # counts the connections, so that the page asks again who is there
        self._was_connected = False

    @property
    def has_board(self):
        return self.esp is not None or self.misfit is not None

    def connect(self, port, baud=None):
        """Raises uc2rest.NoAnswer. A board whose firmware does not fit stays "connected": this is
        how it gets a new one."""
        self.disconnect()
        self.port, self.baud = port, baud
        self.session += 1
        try:
            self.esp = uc2rest.UC2Client(port, int(baud or 115200))
            self.esp.serial.setReadCallback(_on_rx)
        except uc2rest.FirmwareMismatch as e:
            log.warning(str(e))
            self.misfit = e.info

    def disconnect(self):
        if self.esp is not None:
            self.esp.close()
        self.esp = self.misfit = None

    def release(self):
        self._was_connected = self.has_board
        self.disconnect()

    def restore(self):
        if self._was_connected:
            self.connect(self.port, self.baud)

    def current_port(self):
        return self.port if self.has_board else None

    def info(self) -> dict:
        """Identity of the connected board (canbus.board_identity)."""
        if not self.has_board:
            return {"connected": False}
        said = self.misfit if self.esp is None else self.esp.serial.info
        return {**canbus.board_identity(said), "connected": self.esp is not None and self.esp.is_connected,
                "serialport": self.port}


link = Link()
net = canbus.CanNetwork(
    client=lambda: link.esp, firmware_url=FIRMWARE_URL, firmware_release=FIRMWARE_RELEASE,
    cache_dir=Path(tempfile.gettempdir()) / "uc2_ota_firmware_cache", link=link,
    hooks=canbus.UpdateHooks(usb_info=link.info, blockers=lambda: imswitch_blockers()),
    logger=log, protocol=uc2rest.PROTOCOL)


def imswitch_blockers() -> list:
    """ImSwitch must not share the serial port with us. Answered = running."""
    if not IMSWITCH_URL:
        return []
    try:
        requests.get(f"{IMSWITCH_URL}/imswitch/api/version", timeout=0.5, verify=False)
    except requests.RequestException:
        return []
    return [f"ImSwitch is running at {IMSWITCH_URL} and may hold the serial port. "
            "Stop it, or use its own firmware page."]


def _background(fn, *args, usb_job=False, **kwargs) -> dict:
    """Refuse while the serial port is in use, else run *fn* in a thread.
    usb_job: reset the USB status first, so pollers do not see the last job's result."""
    busy = net.guard.busy_reasons()
    if busy or net.updater.state.get("state") == "running":
        return {"status": "busy", "message": (busy or ["A firmware update is running."])[0]}
    if usb_job:
        net.usb.status = {"status": "starting", "progress": 0, "message": "Starting…",
                          "details": None}
    threading.Thread(target=fn, args=args, kwargs=kwargs, daemon=True).start()
    return {"status": "started"}


def _not_own_port(port):
    if port and port == link.current_port():
        return {"status": "error", "message": f"{port} is the connected board — disconnect "
                                              "first, or use Check boards / Update."}
    return None


# ── API: name -> handler(**kwargs) ──────────────────────────────────────────

def connect(port, baud=None, force=False):
    reasons = [] if force else imswitch_blockers()
    if reasons:
        return {"status": "refused", "reasons": reasons}
    RX.clear()
    try:
        link.connect(port, baud)
    except uc2rest.UC2Error as e:
        return {"status": "error", "message": str(e)}
    return {"status": "success", "session": link.session, **link.info()}


def disconnect():
    link.disconnect()
    return {"status": "success"}


def ota(can_id, filename=None):
    """One CAN node, optionally with a chosen image instead of its own."""
    def run():
        if net.guard.claim_can():
            return
        try:
            net.ota.upload(int(can_id), filename=filename or None)
        finally:
            net.guard.can.release()
    return _background(run)


def ota_many(can_ids):
    return _background(net.ota.start_many, [int(i) for i in can_ids])


def flash(port=None, firmware_filename=None, chip="auto", erase_flash=False, baud=921600):
    """esptool over USB. The connected board's link is released and restored;
    any other port is flashed without touching it."""
    own = not port or port == link.current_port()
    return _background(net.usb.flash, port=port or link.current_port(),
                       firmware_filename=firmware_filename or None, chip=chip,
                       erase_flash=bool(erase_flash), baud=int(baud),
                       reconnect_after=own, skip_disconnect=not own, usb_job=True)


def nvs_partition(table: bytes):
    """(offset, size) of the NVS partition (type 1, subtype 2) in an ESP-IDF partition
    table, or None. Mirrors parsePartitionTable in js/flasher/erase.js."""
    for i in range(0, len(table) - 31, 32):
        if table[i:i + 2] != b"\xaa\x50":
            break
        if table[i + 2] == 1 and table[i + 3] == 2:
            return struct.unpack_from("<II", table, i + 4)
    return None


def erase(port=None, mode="nvs", chip="auto"):
    """esptool erase on the server. mode "nvs": only the settings partition (node id, role,
    positions), "all": the whole chip (flash a firmware afterwards)."""
    if mode not in ("nvs", "all"):
        return {"status": "error", "message": "mode must be 'nvs' or 'all'"}
    port = port or link.current_port()
    if not port:
        return {"status": "error", "message": "No serial port given."}
    return _background(_erase, port, mode, chip, port == link.current_port(), usb_job=True)


def _erase(port, mode, chip, own):
    usb = net.usb
    if not net.guard.usb.acquire(blocking=False):
        return usb._emit("failed", 0, "A USB flash is already running.")
    try:
        usb.cancel_event.clear()
        if own:
            usb._emit("disconnecting", 5, f"Releasing {port}…")
            link.release()
            time.sleep(0.5)
        if chip in (None, "", "auto"):
            chip = usb.detect_chip(port) or "auto"
        common = ["--port", port, "--chip", chip]
        if mode == "all":
            usb._emit("erasing", 10, "Erasing the whole flash (30–120 s)…")
            ok, output = usb._esptool(common + ["erase-flash"])
        else:
            usb._emit("erasing", 10, "Reading the partition table…")
            with tempfile.TemporaryDirectory() as tmp:
                table = Path(tmp) / "partitions.bin"
                ok, output = usb._esptool(common + ["read-flash", "0x8000", "0xc00", str(table)])
                region = nvs_partition(table.read_bytes()) if ok and table.exists() else None
            if ok and region is None:
                ok, output = False, "No NVS partition in the partition table."
            if ok:
                offset, size = region
                usb._emit("erasing", 50, f"Erasing NVS at {offset:#x} ({size:#x} bytes)…")
                ok, output = usb._esptool(common + ["erase-region", hex(offset), hex(size)])
        if ok:
            usb._emit("success", 100, "Settings erased (node id, role, positions back to the "
                                      "build defaults)" if mode == "nvs"
                      else "Flash erased — flash a firmware next")
        else:
            usb._emit("failed", 0, "Erase failed", output)
    finally:
        if own and mode == "nvs":  # a blank chip has no firmware to talk to
            try:
                link.restore()
            except Exception as e:
                log.warning(f"Reconnecting to {port} after the erase failed: {e}")
        net.guard.usb.release()


def recommend(port=""):
    """Which image fits the board on *port* (the connected one: over the link)."""
    if not port or port == link.current_port():
        identity = link.info()
        if not link.has_board:
            return {"status": "error", "message": "No board connected — pick a port to probe."}
        if identity.get("isMaster") and not identity.get("canId"):
            identity["canId"] = 1
        found = {"status": "success", "port": link.port, "identity": identity,
                 "chip": net.usb.detect_chip(link.port)}
    else:
        found = net.usb.identify(port)
        if found.get("status") != "success":
            return found
    return {**found, **net.server.recommend(found["identity"])}


def send_can_address(port, address=1):
    return _not_own_port(port) or net.usb.send_can_address(port, address=int(address))


def probe(port):
    return _not_own_port(port) or net.usb.probe_state(port)


def serial_send(line):
    """One JSON line to the board, unchanged; the replies arrive through rx."""
    if link.esp is None:
        return {"status": "error", "message": "The firmware of this board is too old: update it first."
                if link.misfit else "not connected"}
    if net.guard.busy_reasons():
        return {"status": "busy", "message": net.guard.busy_reasons()[0]}
    serial = link.esp.serial
    with serial._writing:  # uc2rest would put its own qid in; the page counts its own, from 1e9 on
        serial.serialdevice.write(line.strip().encode() + b"\n")
    return {"status": "success"}


def rx(since=0):
    since = int(since)
    return {"connected": link.has_board, "session": link.session, "port": link.current_port(),
            "lines": [{"seq": s, "line": line} for s, line in list(RX) if s > since]}


def status(since=0):
    since = int(since)
    return {"link": {"port": link.current_port(), "connected": link.has_board},
            "usb": net.usb.status, "ota": dict(net.ota.status), "update": net.updater.state,
            "log": [{"seq": s, "line": line} for s, line in list(LOG) if s > since]}


API = {
    "ports": net.usb.list_ports,
    "connect": connect,
    "disconnect": disconnect,
    "info": link.info,
    "status": status,
    "rx": rx,
    "serial_send": serial_send,
    "imswitch": lambda: {"reasons": imswitch_blockers()},
    # firmware source
    "source": net.server.source,
    "set_server": lambda url=None: net.server.set_url(url or FIRMWARE_URL),
    "set_release": lambda release="latest", repo=None: net.server.set_release(release, repo),
    "releases": lambda repo=None: net.server.releases(repo),
    "files": net.server.files,
    "clear_cache": net.server.clear_cache,
    # all boards
    "check": lambda probe_range=False: net.updater.check(probe_range=bool(probe_range)),
    "update": lambda can_ids=None, include_master=False, only_misfits=False: net.updater.start(
        can_ids=[int(i) for i in can_ids] if can_ids is not None else None,
        include_master=bool(include_master), only_misfits=bool(only_misfits)),
    "update_cancel": net.updater.cancel,
    # CAN
    "scan": lambda probe_range=False: net.bus.scan(probe_range=bool(probe_range)),
    "ota": ota,
    "ota_many": ota_many,
    "ota_cancel": net.ota.cancel,
    "reassign": lambda new_id, mac=None, target=None: net.bus.reassign(
        int(new_id), mac=mac, target=int(target) if target not in (None, "") else None),
    "restart": lambda can_id=0: net.bus.restart(int(can_id)) or {"status": "success"},
    # USB
    "flash": flash,
    "flash_cancel": net.usb.cancel_request,
    "erase": erase,
    "recommend": recommend,
    "send_can_address": send_can_address,
    "probe": probe,
}


def _query_value(text):
    """?probe_range=false -> False, ?can_id=11 -> 11, ?port=/dev/ttyACM0 -> the string."""
    try:
        return json.loads(text)
    except ValueError:
        return text


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt, *args):  # the UI polls /api/status every second
        pass

    def do_GET(self):
        if self.path.startswith("/api/"):
            return self._api()
        if self.path.split("?")[0].endswith((".html", "/")):  # page updates show at once
            self._no_cache = True
        return super().do_GET()

    def end_headers(self):
        if getattr(self, "_no_cache", False):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_POST(self):
        return self._api() if self.path.startswith("/api/") else self.send_error(404)

    def _api(self):
        url = urlsplit(self.path)
        handler = API.get(url.path[len("/api/"):])
        if handler is None:
            return self._json({"status": "error", "message": f"unknown endpoint {url.path}"}, 404)
        kwargs = {k: _query_value(v) for k, v in parse_qsl(url.query)}
        length = int(self.headers.get("Content-Length") or 0)
        try:
            if length:
                kwargs.update(json.loads(self.rfile.read(length)))
            result = handler(**kwargs)
        except TypeError as e:  # wrong / missing arguments
            return self._json({"status": "error", "message": str(e)}, 400)
        except Exception as e:
            log.exception(f"{url.path} failed")
            return self._json({"status": "error", "message": str(e)}, 500)
        self._json(result)

    def _json(self, payload, code=200):
        body = json.dumps(payload, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8004))
    log.info(f"UC2 flasher on http://0.0.0.0:{port} — firmware from "
             f"{FIRMWARE_RELEASE and f'GitHub release {FIRMWARE_RELEASE}' or FIRMWARE_URL}")
    ThreadingHTTPServer(("", port), Handler).serve_forever()
