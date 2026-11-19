# NDT Microwave Scanner

Scanner de ensaio não destrutivo por micro-ondas: uma mesa XY com GRBL move a antena
sobre a peça e um NanoVNA V2 mede o S11 em cada ponto. O app roda no navegador, com
backend em Python (FastAPI), e substitui o app Tkinter antigo.

## Como rodar

```bash
pip install -r requirements.txt
cd app
python server.py
```

O navegador abre em http://localhost:8000. A opção **Simulador** roda tudo sem hardware.
No Windows, `iniciar_scanner.bat` faz o mesmo.

## Documentação

- [app/README.md](app/README.md): uso do app, modos de scan, formato dos arquivos `.npz`
- [HARDWARE.md](HARDWARE.md): configuração do GRBL, calibração dos eixos e desempenho do VNA

## Estrutura

| Caminho | Conteúdo |
|---|---|
| `app/` | Servidor, drivers, motor de scan, processamento e interface web |
| `nanovna.py` | Driver do NanoVNA usado pelo laboratório (classe `NanoVNAV2`) |
| `iniciar_scanner.bat` | Atalho para iniciar o app no Windows |
| `dados/` | Scans salvos (fora do git) |

## Licença

GPL-3.0 (ver [LICENSE](LICENSE)). O `nanovna.py` deriva do driver do projeto NanoVNA,
que é GPL-3.0, e o app importa esse driver.
