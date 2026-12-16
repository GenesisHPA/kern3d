#!/usr/bin/env python3
"""Load a FluidNC config into the controller from the machine station.

Usage on the station:  python3 fluidnc_config.py kern3d.yaml [port]   (default: the USB serial adapter)

The station page holds the serial port, so the kiosk is restarted and the port taken before Chromium
comes back; the file goes over XModem into the config slot not in use (<name>_a / <name>_b), is read back
and compared, and only then becomes the config the board starts with;
the board restarts and its boot messages are shown (errors, axes). Then the kiosk restarts once more
and the page connects again. The factory config.yaml is never touched.
"""
import fcntl
import glob
import os
import subprocess
import sys
import termios
import time

import serial

SOH, EOT, ACK, NAK, CAN, CRC = 0x01, 0x04, 0x06, 0x15, 0x18, ord("C")


def crc16(data: bytes) -> int:
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) if crc & 0x8000 else crc << 1
            crc &= 0xFFFF
    return crc


def wait_byte(s, wanted, timeout=10.0):
    end = time.time() + timeout
    while time.time() < end:
        b = s.read(1)
        if b and b[0] in wanted:
            return b[0]
    raise TimeoutError(f"no {wanted} from the board")


def read_for(s, seconds):
    end, out = time.time() + seconds, b""
    while time.time() < end:
        out += s.read(65536)
    return out.decode(errors="replace")


def holders(dev):
    """Processes with the port open (the old Chromium lives on a moment after cage is gone)."""
    real = os.path.realpath(dev)
    found = []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            for fd in os.listdir(f"/proc/{pid}/fd"):
                if os.path.realpath(f"/proc/{pid}/fd/{fd}") == real:
                    found.append(pid)
                    break
        except OSError:
            pass
    return found


def open_port(dev):
    s = serial.Serial(dev, 115200, timeout=0.2, exclusive=True, dsrdtr=False, rtscts=False)
    # pyserial's «exclusive» is only flock, which Chromium does not look at; TIOCEXCL is what
    # Chromium itself uses: with it the new page cannot open the port under us
    fcntl.ioctl(s.fd, termios.TIOCEXCL)
    s.dtr = False
    s.rts = False
    return s


def take_port(dev):
    """Restarts the kiosk and opens the port (exclusive) once the old page let it go and before
    the new one takes it — two writers on the line would break the transfer."""
    subprocess.run(["pkill", "-x", "cage"], check=False)
    end = time.time() + 15
    while time.time() < end:
        if holders(dev):
            time.sleep(0.02)
            continue
        try:
            return open_port(dev)
        except serial.SerialException:
            time.sleep(0.05)
    raise RuntimeError(f"{dev}: could not take the port")


def xmodem_send(s, data: bytes, remote: str):
    s.read(65536)
    # «\n» only: with «\r\n» the «\n» lands in the receiver as the first byte of the transfer
    s.write(f"$Xmodem/Receive={remote}\n".encode())
    # the echo and messages may hold a «C» too: drop them, the receiver repeats «C» every second
    time.sleep(0.15)
    s.reset_input_buffer()
    wait_byte(s, (CRC,))
    if os.environ.get("XDEBUG"):
        print("got C")
    blocks = [data[i : i + 128] for i in range(0, len(data), 128)]
    for n, block in enumerate(blocks, start=1):
        block = block.ljust(128, b"\x1a")
        c = crc16(block)
        frame = bytes([SOH, n & 0xFF, 0xFF - (n & 0xFF)]) + block + bytes([c >> 8, c & 0xFF])
        for _ in range(10):
            s.reset_input_buffer()  # a late answer to an earlier try must not count for this one
            # in small pieces with a breath between: a whole frame at once overruns the board's
            # receiver (it worked from Windows, whose driver paces the bytes, not from Linux)
            for i in range(0, len(frame), 16):
                s.write(frame[i : i + 16])
                s.flush()
                time.sleep(0.003)
            try:
                # writing to the board's flash can take seconds (SPIFFS clears space): wait long
                r = wait_byte(s, (ACK, NAK, CAN), timeout=20.0)
            except TimeoutError:
                continue  # no answer: send the block again (the receiver ACKs a repeat)
            if r == ACK:
                break
            if r == CAN:
                raise RuntimeError("board cancelled the transfer")
        else:
            raise RuntimeError(f"block {n} of {len(blocks)}: no ACK after 10 tries")
    for _ in range(5):
        s.write(bytes([EOT]))
        try:
            if wait_byte(s, (ACK, NAK), timeout=2.0) == ACK:
                break
        except TimeoutError:
            pass
    # the board closes the file and reports it («Received N bytes … ok») a while later: wait for
    # that, or the next command is lost
    end, out = time.time() + 20, b""
    while time.time() < end:
        out += s.read(4096)
        if b"Received" in out and out.rstrip().endswith(b"ok"):
            break
    text = out.decode(errors="replace")
    if f"Received {len(data)} bytes" not in text:
        raise RuntimeError(f"the board did not confirm {len(data)} bytes: {text.strip()[:120]}")
    return text


def command(s, line, seconds=1.0):
    s.reset_input_buffer()
    s.write(f"{line}\n".encode())
    return read_for(s, seconds)


def command_ok(s, line, timeout=15.0):
    """A command whose answer is long (a file shown): read until its closing «ok»."""
    s.reset_input_buffer()
    s.write(f"{line}\n".encode())
    # done when it ends with «ok» and has been quiet a while (a late «ok» of an earlier command
    # must not end it before the file comes)
    end, out, last = time.time() + timeout, b"", time.time()
    while time.time() < end:
        chunk = s.read(65536)
        if chunk:
            out += chunk
            last = time.time()
        elif out.rstrip().endswith(b"ok") and time.time() - last > 0.6:
            break
    return out.decode(errors="replace")


def shown(text: str) -> str:
    """A file as `$LocalFS/Show` prints it, reduced to what can be compared with the local one."""
    # only the lines that set something: the head of the answer (the file's first comment lines)
    # is sometimes lost right after a transfer, and comments do not change the config
    lines = [l.rstrip() for l in text.replace("\r", "").split("\n")]
    keep = [l for l in lines if l.strip() and not l.lstrip().startswith("#")]
    return "\n".join(l for l in keep if not l.startswith(("<", "[MSG", "[FILE")) and l != "ok")


def main():
    local = sys.argv[1]
    # the stable name: ttyUSB0 becomes ttyUSB1 after a replug while the old one is still held
    found = sorted(glob.glob("/dev/serial/by-id/*"))
    dev = sys.argv[2] if len(sys.argv) > 2 else (found[0] if found else "/dev/ttyUSB0")
    print(f"port {dev}")
    base = os.path.splitext(os.path.basename(local))[0]
    data = open(local, "rb").read()
    s = take_port(dev)
    try:
        # opening the port may restart the ESP32: let it boot and go quiet
        read_for(s, 3)
        while s.read(4096):
            pass
        # only when idle (or in alarm): $ commands are refused while moving or held
        s.write(b"?")
        st = read_for(s, 0.5)
        if "<Idle" not in st and "<Alarm" not in st:
            raise RuntimeError(f"the controller is not idle: {st.strip()[:80]}")
        # two slots: the new file goes into the one not in use, so a failed load never breaks the
        # config the board starts with
        answer = command(s, "$Config/Filename")
        current = answer.split("=", 1)[1].split()[0] if "=" in answer else ""
        remote = f"{base}_b.yaml" if current == f"{base}_a.yaml" else f"{base}_a.yaml"
        print(f"in use: {current or '?'} → loading into {remote}")
        print(xmodem_send(s, data, remote).strip())
        back = shown(command_ok(s, f"$LocalFS/Show={remote}"))
        if back != shown(data.decode("utf-8")):
            with open("/tmp/fluidnc_readback.txt", "w") as dump:
                dump.write(back + "\n")
            raise RuntimeError(f"{remote} on the board differs from {local}: the board keeps {current}")
        print(f"{remote}: {len(data)} bytes, read back and identical")
        command(s, f"$Config/Filename={remote}", 0.8)
        s.write(b"$Bye\n")
        read_for(s, 1)
        # reopening restarts the board too (DTR): read its boot messages from the start
        s.close()
        s = open_port(dev)
        boot = read_for(s, 8)
        keep = ("ERR", "WARN", "Configuration file", "Machine", "Axis count", "Grbl", "Probe", "Toolsetter")
        print("\n".join(l for l in boot.splitlines() if any(k in l for k in keep)))
        print("\n".join(l for l in command(s, "$$", 1.5).splitlines() if l.startswith(("$10", "$11", "$12", "$13", "$22"))))
    finally:
        s.close()
        subprocess.run(["pkill", "-x", "cage"], check=False)


if __name__ == "__main__":
    main()
