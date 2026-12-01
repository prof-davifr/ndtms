# NDT Microwave Scanner (versão só no navegador)

Mesma interface e mesmo funcionamento do app em [`../app`](../app/README.md), mas sem Python: o navegador fala
direto com a mesa (GRBL) e com o NanoVNA V2 pela **Web Serial API**. Funciona no **Chrome** ou no **Edge**
no computador. Os gráficos usam o Plotly do CDN, então a página precisa de internet para mostrá-los.

## Como rodar

A página precisa ser servida por HTTP (módulos JavaScript e Web Serial não funcionam em `file://`).
Em qualquer PC com Python:

```bash
cd web
python -m http.server 8000
```

e abra http://localhost:8000.

Também está publicada no GitHub Pages: **https://prof-davifr.github.io/ndtms/**. O workflow
`.github/workflows/pages.yml` publica a pasta `web/` a cada push no `main`.

## Diferenças em relação ao app em Python

- **Portas seriais.** O navegador só acessa portas que o usuário autorizou. Na primeira vez, clique em
  **Autorizar…** ao lado de "Mesa" e escolha a porta do Arduino; depois faça o mesmo para o VNA. O navegador
  lembra as portas autorizadas, e "auto" escolhe pelo fabricante USB (Arduino/CH340/FTDI/CP210x para a mesa,
  `04b4` para o VNA).
- **Pasta de dados.** Em **Pasta de dados → Escolher pasta…**, escolha a pasta `ndtms\dados` do Drive do grupo.
  Os scans são gravados nela e aparecem em "Abrir scan salvo…". O navegador lembra a pasta, mas pede a permissão
  de novo a cada sessão (**Autorizar pasta**, ou automaticamente ao clicar em **Iniciar scan**). Sem pasta, cada
  scan vira um download. **Abrir arquivo…** abre um `.npz` de qualquer lugar.
- **Referência obrigatória para o scan.** Quando o GRBL liga, o (0, 0) fica onde a mesa parou, e a área do
  scan pode passar dos limites. Por isso, o scan só começa com a mesa referenciada. Sem referência, **Iniciar
  scan** pergunta se o app deve referenciar XY agora; com OK, a mesa referencia e o scan começa. No modo
  Tubulação, o app só referencia: alinhe a antena sobre o tubo de novo e clique em **Iniciar scan**.
- **Não feche nem recarregue a aba** durante um scan: a conexão com a mesa e o VNA é da aba. A página avisa
  antes de fechar. Deixar a aba em segundo plano não atrapalha (os timers rodam num Web Worker).

## Modo Tubulação (giro manual)

Para corpos de prova tubulares, sem motor para girar o tubo. Só a versão do navegador tem este modo.

1. Clique em **Referenciar XY** (se a mesa ainda não tem referência). Depois, com o jog, alinhe a antena sobre o
   tubo. A mesa fica neste X durante todo o scan.
2. Em **Tipo de CP**, escolha **Tubulação**. Preencha **Posições do tubo** (pontos em X, incluindo a posição
   inicial), **Passo X** (mm de arco na superfície do tubo), Y início, Y fim e **Passo Y**. O **Modo** (contínuo
   ou passo a passo) vale para cada linha em Y.
3. Clique em **Iniciar scan**. O app mede a primeira linha em Y e espera: a página dá um bipe e mostra
   **Continuar (tubo girado)**.
4. Gire o tubo de um passo X e clique em **Continuar**. Repita até a última posição. **Parar scan** ou **PARAR**
   também funcionam durante a espera (o scan fica incompleto e é gravado).

No `.npz`, `xs` é a posição em mm de arco a partir da posição inicial (0, passo X, 2·passo X, …), e o
`meta.params` tem `specimen = "tube"`, `tube_n`, `tube_step` e `tube_x` (o X da mesa). A estimativa de tempo
e o tempo restante não contam o tempo dos giros.

Os arquivos `.npz` são os mesmos do app em Python (mesmos campos, incluindo `meta` e as medidas brutas do modo
contínuo): um abre os scans do outro, e o `np.load` lê os dois.

## Arquivos

| Arquivo | Função |
|---|---|
| `index.html`, `style.css` | Interface |
| `js/app.js` | Lógica da interface |
| `js/machine.js` | Estado da máquina e validações (o que o `server.py` faz) |
| `js/grbl.js` | Driver do GRBL 0.9j e mesa simulada |
| `js/vna.js` | Driver do NanoVNA V2 e VNA simulado |
| `js/scan.js` | Motor de scan, leitura e gravação dos `.npz`, CSV |
| `js/processing.js` | C-scan, B-scan, A-scan e subtração de fundo |
| `js/npz.js` | Formato `.npz`/`.npy` do numpy |
| `js/storage.js` | Pasta de dados (File System Access API) e downloads |
| `js/serial.js`, `js/timer.js`, `js/util.js` | Web Serial, relógio em Web Worker, utilitários |
| `test/sim.test.mjs` | Testes com o simulador e com o numpy (`npm test`, Node 22) |

As particularidades do hardware (vigia dos fins de curso, reset pelo DTR, `$H` bloqueado, ordem dos pontos
do V2) são tratadas como no app em Python; ver [`../app/README.md`](../app/README.md) e
[`../HARDWARE.md`](../HARDWARE.md).
