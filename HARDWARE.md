# Hardware do NDT Microwave Scanner

Levantamento feito em 17/11/2026, direto na máquina.

## Controlador de movimento (GRBL)

- Arduino Uno no **COM4**, VID:PID `2341:0043`, 115200 baud
- Firmware **GRBL 0.9j** (build 20160726)
- Liga em `Alarm` (homing habilitado): precisa de `$X` antes de mover. **Não usar `$H`** (ver Z abaixo)

### Calibração dos eixos (medida com régua)

| Eixo | `$10x` (passos/mm) | Verificação | Sentido + | Fim de curso |
|---|---|---|---|---|
| X | 100 | 20 mm comandados = 20 mm | — | Sim, **nas duas pontas (+X e −X), no mesmo pino**, NA. Curso entre chaves ≈ **30 mm** (±2, conferido na mesa) |
| Y | 100 | 20 mm comandados = 20 mm | — | Sim, **nas duas pontas (+Y e −Y), no mesmo pino**, NA. Curso entre chaves ≈ **45 mm** (±2, conferido na mesa) |

Área útil de scan entre as chaves: **≈ 30 × 45 mm (X × Y)**. Os cursos foram estimados pelo tempo de movimento a F200;
dá para medir com precisão depois do homing (GRBL 1.1).

Como cada eixo tem um só pino para as duas chaves, o alarme de hard limit **não diz qual ponta foi acionada**. O software
deduz pelo sentido do movimento e precisa afastar o eixo da chave −X/−Y antes de um homing (que procura sempre o lado +).
| Z | 100 | 10 mm comandados = 10 mm | **+Z sobe** (afasta a antena da peça), após `$3=4` | **Não tem**. Z é sempre manual |

Antes era `$100–102=250`, e o app antigo compensava dividindo o passo por 2,5. Os dois erros se anulavam:
o app antigo movia corretamente, com o campo "Passo (cm)" valendo na prática **mm** (validado na medição).
O app antigo foi descontinuado; a configuração correta (100) fica valendo.

### Configuração alterada em 17/11/2026

| Parâmetro | Antes | Agora | Motivo |
|---|---|---|---|
| `$21` hard limits | 1 | **0** | O webapp grava ao conectar. Os fins de curso **disparam falso com o ruído dos motores** (2 alarmes no meio do curso, com as chaves soltas); o app vigia as chaves pelo status (20×/s) e para com reset imediato (passa < 2 mm da chave; o feed hold usado antes desacelerava 2–3 mm e causou um choque no Y). Solução definitiva: filtro RC (ex.: 10 kΩ + 100 nF) ou cabo blindado nas chaves |
| `$10` status report mask | 3 | **19** | O webapp grava ao conectar: o status passa a incluir o estado das chaves (`Lim:`) |
| `$3` dir port invert mask | 0 | **4** | Inverte o Z: +Z passa a subir (convenção CNC). Verificado |
| `$5` limit pins invert | 1 | **0** | As chaves são NA; com 1, a lógica ficava invertida |
| `$100` X passos/mm | 250 | **100** | Medido |
| `$101` Y passos/mm | 250 | **100** | Medido |
| `$102` Z passos/mm | 250 | **100** | Medido |

Inalterados: `$20=0` (soft limits off), `$22=1` (homing on), `$23=0` (homing em +),
`$110–112=500` mm/min, `$120–122=10` mm/s², `$130–132=200` mm (padrão, curso real ainda não medido).

### Comportamentos do GRBL 0.9j a considerar no software

- Depois de um hard limit, o GRBL bloqueia e **para de responder ao `?`**. Ele **também não atende o
  soft reset (`0x18`)** (verificado); só o reset de hardware (pulso no DTR) destrava, e zera a posição.
- Com a chave **já pressionada**, um movimento em direção a ela não dispara o alarme (o 0.9j só reage
  à mudança do pino). O webapp lê o estado das chaves (`$10=19`, campo `Lim:` na ordem Z,Y,X) e
  bloqueia jog/scan nessa situação.
- O alarme dispara na **mudança** de estado da chave, inclusive ao soltar. Para sair de cima da chave é preciso
  desligar os hard limits (`$21=0`), afastar o eixo e religar (`$21=1`).
- O homing padrão do 0.9j faz Z primeiro. Como o Z não tem chave, **`$H` levaria o Z ao batente**.
  É preciso regravar o firmware com homing só de X e Y.
- Abrir a porta serial reinicia o Arduino (DTR): a posição se perde e o GRBL volta para `Alarm`.

## VNA

- NanoVNA V2 no **COM3**, driver em `nanovna.py` (classe `NanoVNAV2`)
- O Windows o enumera como `PORTS\VID_04B4&PID_0008`, e o `pyserial` reporta VID/PID = 0.
  **O `getport()` do driver não o encontra**; o software novo deve procurar `VID_04B4&PID_0008` no `hwid`
  (ou testar o protocolo só nas portas que não são o Arduino)
- O driver entrega `refl/fwd` **bruto, sem calibração**
- O driver usa `logger` sem defini-lo (dá `NameError` em leitura incompleta)

### Desempenho medido (3–4 GHz, 10 repetições)

| Pontos | Tempo por varredura | Taxa | Ruído entre varreduras |
|---|---|---|---|
| 11 | 45 ms | 244 pts/s | 0,010 dB / 0,12° |
| 51 | 179 ms | 285 pts/s | 0,008 dB / 0,14° |
| 101 | **338 ms** | 298 pts/s | 0,008 dB / 0,16° |
| 201 | 675 ms | 298 pts/s | 0,007 dB / 0,14° |
| 255 | 852 ms | 299 pts/s | 0,006 dB / 0,13° |
| CW (1 pt, 3,5 GHz) | 21,7 ms | 46 leituras/s | 0,003 dB / 0,10° |

- Taxa praticamente constante de **~300 pontos de frequência por segundo**; o custo fixo é de ~20 ms por leitura
- O driver lê no máximo **255 pontos** por vez (contador de 1 byte no comando de leitura da FIFO)
- O ruído é muito baixo: dá para usar poucas médias

## Pendências

- [x] Inverter o sentido do Z (`$3=4`) para +Z subir
- [x] Medir o curso útil de X e Y: ≈ 30 e 45 mm
- [ ] Soft limits (`$20=1`, `$130≈28`, `$131≈43`): só funcionam com homing, então ficam para depois do firmware novo
- [ ] Regravar o firmware (GRBL 1.1h, homing só X e Y). Não é mais urgente: o webapp faz o referenciamento por software
- [ ] Filtro RC ou cabo blindado nas chaves (ruído dos motores dispara falsos alarmes)
- [ ] Altura do Z: durante a calibração, a antena subiu ~8,5 mm em relação à posição em que estava (2,5 mm para baixo, depois 10 + 1 mm para cima). Reajustar manualmente antes dos ensaios
- [x] Medir o tempo de varredura do NanoVNA V2: ~300 pts/s
