"""Driver do GRBL 0.9j (Arduino Uno) e simulador com a mesma interface.

Um thread leitor separa as mensagens do GRBL (status, ok/error, alarmes) e um thread
consulta o status ('?') periodicamente, guardando um histórico (tempo, posição) usado
pelo scan contínuo para saber onde a antena estava em cada medida.
"""
import collections
import queue
import re
import threading
import time

import numpy as np
import serial
import serial.tools.list_ports

STATUS_RE = re.compile(r"<([A-Za-z]+)(.*)>")


class GrblError(Exception):
    pass


class LimitHit(GrblError):
    """Um fim de curso foi acionado (hard limit)."""


def find_grbl_port():
    for p in serial.tools.list_ports.comports():
        if p.vid == 0x2341 or p.vid == 0x1A86 or "Arduino" in (p.description or ""):
            return p.device
    return None


class _Base:
    """Partes comuns ao driver real e ao simulador."""

    AXES = "XYZ"

    def __init__(self):
        self.state = "Desconectado"
        self.wpos = np.zeros(3)
        self.mpos = np.zeros(3)
        self.status_time = 0.0
        self.alarm = None  # texto do último alarme, ou None
        self.referenced = {"X": False, "Y": False}
        self.limits = {"X": False, "Y": False, "Z": False}  # chave pressionada agora
        self.guard = False  # vigia de fim de curso por software
        self.ref_mpos = None  # posição de máquina do ponto de referência
        self.history = collections.deque(maxlen=20000)  # (t, x, y, z) em WPos
        self.lock = threading.RLock()  # serializa operações de movimento

    def position_at(self, t):
        """Posição de trabalho interpolada no instante t (perf_counter)."""
        h = list(self.history)
        if not h:
            return self.wpos.copy()
        a = np.array(h)
        return np.array([np.interp(t, a[:, 0], a[:, k]) for k in (1, 2, 3)])

    def history_array(self, t0=None):
        a = np.array(list(self.history)) if self.history else np.zeros((0, 4))
        if t0 is not None and len(a):
            a = a[a[:, 0] >= t0]
        return a

    def info(self):
        return {
            "state": self.state,
            "wpos": [round(float(v), 3) for v in self.wpos],
            "mpos": [round(float(v), 3) for v in self.mpos],
            "alarm": self.alarm,
            "referenced": dict(self.referenced),
            "limits": dict(self.limits),
        }

    # ---- operações de alto nível (usam as primitivas de cada classe) ----
    def _alarm_exc(self):
        a = self.alarm or "ALARM"
        return LimitHit(a) if ("limit" in a.lower() or "Fim de curso" in a) else GrblError(a)

    def enable_guard(self):
        """Desliga o hard limit do firmware, que dispara falso com o ruído dos motores
        (verificado na máquina), e passa a vigiar as chaves pelo status, com filtro de
        2 leituras seguidas. Fica ativo enquanto o app estiver conectado."""
        self.send("$21=0")
        self.guard = True

    def move_to(self, x=None, y=None, z=None, feed=300, wait=True):
        parts = [f"{a}{v:.3f}" for a, v in zip("XYZ", (x, y, z)) if v is not None]
        if not parts:
            return
        self.send(f"G90 G1 {' '.join(parts)} F{feed:.0f}")
        if wait:
            self.wait_idle()

    def move_rel(self, axis, dist, feed=300, wait=True):
        self.send(f"G91 G1 {axis}{dist:.3f} F{feed:.0f}")
        self.send("G90")
        if wait:
            self.wait_idle()

    def set_origin(self, axes="XY"):
        self.send("G10 L20 P1 " + " ".join(f"{a}0" for a in axes))

    def pull_off(self, axis, dist, feed=200):
        """Afasta o eixo de uma chave acionada (a vigia fica suspensa durante o afastamento,
        porque a chave começa pressionada)."""
        guard, self.guard = self.guard, False
        try:
            self.unlock()
            self.move_rel(axis, dist, feed)
            time.sleep(0.2)
            if self.limits.get(axis):
                raise GrblError(f"A chave de {axis} continua pressionada após afastar {dist} mm")
        finally:
            self.guard = guard

    def reference(self, axes="XY", seek=80.0, feed=200, pull=2.0):
        """Homing por software: procura a chave do lado + de cada eixo, afasta `pull` mm e
        define essa posição como 0. (O $H do 0.9j também faz o Z, que não tem chave.)

        A origem é gravada só no fim, quando todos os eixos já estão na posição final
        (se alguma batida exigir reset de hardware, a posição de máquina é zerada)."""
        with self.lock:
            if self.alarm or self.state == "Alarm":
                self.reset()
                self.unlock()
            time.sleep(0.3)
            pressed = [a for a in axes if self.limits.get(a)]
            if pressed:
                raise GrblError(f"Chave de {', '.join(pressed)} pressionada: use 'Afastar da chave' antes")
            for axis in axes:
                self.unlock()
                try:
                    self.move_rel(axis, seek, feed)
                except LimitHit:
                    pass
                else:
                    raise GrblError(f"A chave +{axis} não foi encontrada em {seek} mm")
                self.reset()
                self.pull_off(axis, -pull)
            self.set_origin(axes)
            time.sleep(0.3)  # espera um status novo
            self.ref_mpos = self.mpos.copy()  # referência em coordenadas de máquina
            for a in axes:
                self.referenced[a] = True

    def safe_range(self, safe):
        """Faixa segura {eixo: (min, max)} em coordenadas de trabalho atuais, ou None se a
        mesa não estiver referenciada. `safe` é dada em relação ao ponto de referência,
        guardado em coordenadas de máquina; por isso sobrevive a 'Origem aqui'."""
        if not all(self.referenced.values()) or self.ref_mpos is None:
            return None
        off = self.mpos - self.wpos  # WPos = MPos - off
        return {a: (self.ref_mpos[i] + lo - off[i], self.ref_mpos[i] + hi - off[i])
                for i, a in enumerate("XY") for lo, hi in [safe[a]]}


class Grbl(_Base):
    def __init__(self, port=None, baud=115200, poll_interval=0.05):
        super().__init__()
        self.port = port or find_grbl_port()
        if not self.port:
            raise GrblError("Arduino/GRBL não encontrado")
        self.baud = baud
        self.poll_interval = poll_interval
        self.ser = None
        self.wlock = threading.Lock()
        self.responses = queue.Queue()
        self.banner = threading.Event()
        self.running = False
        self.log = collections.deque(maxlen=200)

    # ---- conexão ----
    def connect(self):
        self.ser = serial.Serial(self.port, self.baud, timeout=0.1)
        self.running = True
        self.banner.clear()
        threading.Thread(target=self._reader, daemon=True).start()
        if not self.banner.wait(3.0):  # sem reset ao abrir: pede status
            self._write(b"\r\n")
        threading.Thread(target=self._poller, daemon=True).start()
        time.sleep(0.3)
        self._drain()
        self.send("$10=19")  # status com MPos, WPos e estado das chaves (Lim)
        self.enable_guard()

    def close(self):
        self.running = False
        time.sleep(0.2)
        if self.ser:
            self.ser.close()
        self.state = "Desconectado"

    # ---- E/S ----
    def _write(self, b):
        with self.wlock:
            self.ser.write(b)

    def _drain(self):
        while not self.responses.empty():
            self.responses.get_nowait()

    def _reader(self):
        buf = b""
        while self.running:
            try:
                buf += self.ser.read(256)
            except Exception:
                self.state = "Erro serial"
                break
            while b"\n" in buf:
                raw, buf = buf.split(b"\n", 1)
                line = raw.decode(errors="replace").strip()
                if line:
                    self._handle(line)

    def _handle(self, line):
        t = time.perf_counter()
        if line.startswith("<"):
            m = STATUS_RE.match(line)
            if not m:
                return
            self.state = m.group(1)
            lim = re.search(r"Lim:([01]{3})", m.group(2))
            if lim:  # o 0.9j imprime na ordem Z, Y, X
                z, y, x = (c == "1" for c in lim.group(1))
                self.limits = {"X": x, "Y": y, "Z": z}
                # vigia por software: o status é amostrado num instante (bem menos sensível ao
                # ruído que a interrupção do firmware), então basta 1 leitura. A parada é por
                # reset, que corta os motores na hora; um feed hold desaceleraria por 2–3 mm
                # além da chave (houve choque no Y assim).
                if self.guard and (x or y) and not self.alarm:
                    self._write(b"\x18")
                    self.alarm = "ALARM: Fim de curso (vigia de software)"
                    self.referenced = {"X": False, "Y": False}
                    self.log.append(self.alarm)
            fields = dict(re.findall(r"(MPos|WPos):([-\d.]+,[-\d.]+,[-\d.]+)", m.group(2)))
            if "MPos" in fields:
                self.mpos = np.array([float(v) for v in fields["MPos"].split(",")])
            if "WPos" in fields:
                self.wpos = np.array([float(v) for v in fields["WPos"].split(",")])
            self.status_time = t
            self.history.append((t, *self.wpos))
            return
        self.log.append(line)
        if line.startswith("Grbl"):
            self.banner.set()
            return
        if line.startswith("ALARM"):
            if not (self.alarm and "Fim de curso" in self.alarm):  # mantém o motivo original
                self.alarm = line
            if "Abort" in line:  # reset durante movimento: posição não é mais confiável
                self.referenced = {"X": False, "Y": False}
            self.state = "Alarm"
            self.responses.put(line)
            return
        if "Reset to continue" in line:
            self.alarm = self.alarm or "ALARM"
            return
        self.responses.put(line)

    def _poller(self):
        while self.running:
            try:
                if not self.alarm:  # após hard limit o 0.9j não responde até o reset
                    self._write(b"?")
            except Exception:
                pass
            time.sleep(self.poll_interval)

    # ---- primitivas ----
    def send(self, cmd, timeout=5.0):
        """Envia uma linha e espera 'ok'. Retorna as linhas de dados recebidas."""
        if self.alarm and not cmd.startswith("$"):
            raise self._alarm_exc()
        with self.lock:
            self._drain()
            self._write((cmd.strip() + "\n").encode())
            data, t0 = [], time.time()
            while time.time() - t0 < timeout:
                try:
                    line = self.responses.get(timeout=0.1)
                except queue.Empty:
                    continue
                if line == "ok":
                    return data
                if line.startswith("error"):
                    raise GrblError(f"{cmd}: {line}")
                if line.startswith("ALARM"):
                    raise LimitHit(line) if "limit" in line.lower() else GrblError(line)
                data.append(line)
            raise GrblError(f"Sem resposta do GRBL para '{cmd}'")

    def wait_idle(self, timeout=300.0):
        t_cmd = time.perf_counter()
        t0 = time.time()
        while time.time() - t0 < timeout:
            if self.alarm:
                raise self._alarm_exc()
            if self.state == "Idle" and self.status_time > t_cmd + 0.12:
                return
            time.sleep(0.02)
        raise GrblError("Tempo esgotado esperando o movimento terminar")

    def hold(self):
        self._write(b"!")

    def resume(self):
        self._write(b"~")

    def reset(self):
        """Para tudo e descarta a fila.

        Tenta o soft reset (Ctrl-X), que mantém a posição. Depois de um hard limit o 0.9j
        não atende o Ctrl-X (verificado na máquina), então faz reset de hardware pelo DTR,
        que reinicia o Arduino e zera a posição de máquina (a referência se perde)."""
        hard_limit = bool(self.alarm) and "Hard limit" in self.alarm
        self.banner.clear()
        if not hard_limit:
            self._write(b"\x18")
            if self.banner.wait(1.5):
                time.sleep(0.2)
                self.alarm = None
                self._drain()
                return
        with self.wlock:
            self.ser.dtr = False
            time.sleep(0.1)
            self.ser.dtr = True
        if not self.banner.wait(5.0):
            raise GrblError("O GRBL não reiniciou após o reset")
        time.sleep(0.3)
        self.alarm = None
        self.referenced = {"X": False, "Y": False}
        self._drain()

    def unlock(self):
        self.alarm = None
        self.send("$X")


class SimGrbl(_Base):
    """Mesa simulada: movimento linear no tempo e chaves nas duas pontas de X e Y
    (posições de máquina medidas na mesa real)."""

    LIMITS = {"X": (-28.0, 2.0), "Y": (-43.0, 2.0)}  # em MPos, chave + em +2 mm

    def __init__(self, *a, **k):
        super().__init__()
        self.port = "SIMULADOR"
        self.seg = None  # (t0, p0, p1, duração)
        self.offset = np.zeros(3)  # WPos = MPos - offset
        self.mpos = np.array([-12.0, -20.0, 0.0])
        self.held = False
        self.running = False
        self.log = collections.deque(maxlen=200)

    def connect(self):
        self.running = True
        self.state = "Alarm"
        self.alarm = None
        threading.Thread(target=self._tick, daemon=True).start()

    def close(self):
        self.running = False
        self.state = "Desconectado"

    def _pos(self, t):
        if not self.seg:
            return self.mpos
        t0, p0, p1, dur = self.seg
        f = 1.0 if dur <= 0 else min(max((t - t0) / dur, 0.0), 1.0)
        return p0 + (p1 - p0) * f

    def _tick(self):
        while self.running:
            t = time.perf_counter()
            if self.seg:
                p = self._pos(t)
                for i, ax in enumerate("XY"):
                    lo, hi = self.LIMITS[ax]
                    p0 = self.seg[1][i]
                    if self.hard_limits and (p[i] >= hi > p0 or p[i] <= lo < p0):
                        self.mpos = p
                        self.seg = None
                        self.alarm = "ALARM: Hard limit"
                        self.state = "Alarm"
                        break
                else:
                    self.mpos = p
                    if t >= self.seg[0] + self.seg[3]:
                        self.seg = None
                        self.state = "Idle"
            self.wpos = self.mpos - self.offset
            self.status_time = t
            self.history.append((t, *self.wpos))
            time.sleep(0.02)

    hard_limits = True

    def send(self, cmd, timeout=5.0):
        cmd = cmd.strip().upper()
        if cmd == "$X":
            self.alarm = None
            self.state = "Idle"
            return []
        if cmd.startswith("$21="):
            self.hard_limits = cmd.endswith("1")
            return []
        if cmd.startswith("$"):
            return []
        if self.alarm:
            raise LimitHit(self.alarm)
        if self.state == "Alarm":
            raise GrblError("error: Alarm lock")
        words = dict(re.findall(r"([A-Z])([-\d.]+)", cmd))
        if cmd.startswith("G10"):
            for i, a in enumerate("XYZ"):
                if a in words:
                    self.offset[i] = self.mpos[i] - float(words[a])
            return []
        self._mode = getattr(self, "_mode", "G90")
        if "G91" in cmd:
            self._mode = "G91"
        if "G90" in cmd:
            self._mode = "G90"
        target = self.mpos.copy()
        moved = False
        for i, a in enumerate("XYZ"):
            if a in words:
                v = float(words[a])
                target[i] = self.mpos[i] + v if self._mode == "G91" else v + self.offset[i]
                moved = True
        if moved:
            feed = float(words.get("F", 300)) / 60.0
            dur = float(np.linalg.norm(target - self.mpos)) / feed
            self.seg = (time.perf_counter(), self.mpos.copy(), target, dur)
            self.state = "Run"
        return []

    def wait_idle(self, timeout=300.0):
        t0 = time.time()
        time.sleep(0.03)
        while time.time() - t0 < timeout:
            if self.alarm:
                raise LimitHit(self.alarm)
            if self.state == "Idle" and not self.seg:
                return
            time.sleep(0.02)
        raise GrblError("timeout")

    def hold(self):
        if self.seg:
            self.mpos = self._pos(time.perf_counter())
            self.seg = None
            self.state = "Idle"

    def resume(self):
        pass

    def reset(self):
        self.hold()
        self.alarm = None
        self.state = "Alarm"

    def unlock(self):
        self.send("$X")
