# NDT Microwave Scanner (webapp)

Substitui o app Tkinter antigo. Backend em Python (FastAPI) e interface no navegador.
Detalhes do hardware e da calibração: [../HARDWARE.md](../HARDWARE.md).

## Como rodar

No PC do laboratório: atalho **NDT Microwave Scanner** na área de trabalho
(ou `iniciar_scanner.bat` na pasta do projeto). Em outro PC:

```bash
pip install fastapi "uvicorn[standard]" plotly pyserial numpy matplotlib
cd "<pasta do projeto>\app"
python server.py
```

A pasta do projeto fica no Google Drive do grupo:
`1 - MicroondasEnd - ALUNOS\ndtms`. Os scans ficam em `ndtms\dados\` e são sincronizados.

O navegador abre em http://localhost:8000. Em **Conexão**, deixe as portas em "auto" e clique em **Conectar**.
A opção **Simulador** roda tudo sem hardware (mesa e VNA virtuais), útil para treinar ou desenvolver.

## Uso típico

1. **Conectar.** A mesa liga em `Alarm`; isso é normal.
2. **Referenciar XY** (uma vez por conexão). A mesa procura as chaves +X e +Y e define (0, 0) a
   2 mm delas. A partir daí **jog, "Ir para" e scan** são recusados se saírem da faixa segura
   (X −26…0, Y −41…0 mm a partir desse ponto).
   **"Origem aqui"** (em Avançado) pode ser usado à vontade depois disso: muda só o zero das
   coordenadas, e a faixa segura acompanha (o painel mostra a faixa já nas coordenadas novas).
   Sem referenciar, nada é validado e só a vigia dos fins de curso protege a mesa.
3. **Ajustar o Z manualmente** (botões "Z ↑ sobe" e "Z ↓ desce"). O Z **nunca** se move sozinho.
4. **Configurar o scan** (área, passo, faixa de frequência, pontos) e clicar em **Iniciar scan**.
   O C-scan aparece linha a linha; clique em qualquer ponto para ver o A-scan e o B-scan dele.
5. Cada scan é salvo automaticamente em `ndtms\dados\` (`.npz`), e pode ser reaberto em
   "Abrir scan salvo…". Use **CSV** para exportar o mapa exibido e **NPZ** para os dados completos.

**PARAR** (botão vermelho) interrompe o scan e o movimento na hora.

## Modos de scan

- **Contínuo** (padrão): a mesa percorre cada linha ao longo de Y em velocidade constante,
  enquanto o VNA varre sem parar. A posição de cada ponto de frequência vem do histórico de
  posições do GRBL (consultado 20×/s), cruzado com o instante em que aquele ponto foi medido.
  Velocidade automática = 1 passo por varredura (com 101 pontos, ~3 mm/s).
- **Passo a passo**: move, espera parar e mede, em serpentina. É mais lento; útil para comparar
  ou quando é preciso a antena parada.

## Visualização e processamento

- |S11|, |S11| em dB, fase, parte real e parte imaginária
- **Subtrair fundo**: remove a média complexa de todas as posições, em cada frequência,
  e realça o que difere do material de base
- **Todas as freq.**: integra o módulo em toda a faixa (bom para localizar defeitos)
- **Interpolar**: suavização no mapa
- Processamento extra pode ser feito em Python a partir do `.npz`:

```python
import numpy as np, json
d = np.load(r"...\ndtms\dados\ARQUIVO.npz")
S = d["S11"]            # (nx, ny, nf) complexo
xs, ys, f = d["xs"], d["ys"], d["freqs"]
meta = json.loads(str(d["meta"]))
# modo contínuo: medidas brutas antes da interpolação na grade
# d["raw_s"] (m, nf), d["raw_y"] (m, nf), d["raw_line"] (m,)
```

As funções de mapa estão em `processing.py`, que pode ser importado nos seus scripts.

## Arquivos

| Arquivo | Função |
|---|---|
| `server.py` | Servidor HTTP e API |
| `grbl.py` | Driver do GRBL 0.9j (status em thread, alarmes, referenciamento) e mesa simulada |
| `vna.py` | Leitura do NanoVNA V2 com a ordem real de medição dos pontos, e VNA simulado |
| `scan.py` | Motor de scan (contínuo e passo a passo), salvar e abrir |
| `processing.py` | C-scan, B-scan, A-scan e subtração de fundo |
| `static/` | Interface web |
| `test_api.py` | Teste de ponta a ponta pela API (`python test_api.py sim` ou `real`) |

## Particularidades do hardware tratadas no software

- **Fins de curso:** o hard limit do firmware fica desligado (`$21=0`), porque dispara falso com o
  ruído dos motores. O app lê as chaves no status 20×/s e, ao ver uma acionada, faz reset na hora
  (corta os motores sem desacelerar; passa menos de 2 mm da chave). Depois de um disparo é preciso
  **Destravar**, **Afastar da chave** e **Referenciar XY** de novo.
  Uma versão anterior parava com feed hold, que desacelera por 2–3 mm, e isso causou um choque no Y.

- Depois de um hard limit, o GRBL 0.9j **não aceita soft reset**. O app faz reset de hardware
  (pulso no DTR), que zera a posição; por isso a referência precisa ser refeita.
- Com a chave já pressionada, o hard limit não dispara de novo. Por isso o app bloqueia jog e scan
  nesse estado e pede **Afastar da chave** (em Avançado).
- `$H` fica bloqueado: o firmware atual faria homing do Z, que não tem chave.
- O NanoVNA V2 entrega a varredura começando de um ponto qualquer; `vna.py` registra a ordem
  real para saber o instante de cada frequência.
- O VNA é encontrado pelo hwid `VID_04B4&PID_0008` (o pyserial não reporta o VID dele).
- Os dados do VNA são **brutos, sem calibração** (como no app antigo).
